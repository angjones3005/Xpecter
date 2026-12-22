package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"xpecter/backend/atomicfile"
	"xpecter/backend/config"
	"xpecter/backend/fswatch"
	"xpecter/backend/idgen"
	"xpecter/backend/nettools"
	"xpecter/backend/pty"
	"xpecter/backend/rdpclient"
	"xpecter/backend/secret"
	"xpecter/backend/serialclient"
	"xpecter/backend/sftpclient"
	"xpecter/backend/sshclient"
	"xpecter/backend/vncclient"

	"github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/crypto/pbkdf2"
)

// Every live thing the frontend can name by id. These are registries
// rather than maps because Wails calls each bound method on its own
// goroutine; see livemap.go for what a plain map costs here.
type App struct {
	ctx      context.Context
	sessions *liveMap[*sshclient.Session]
	locals   *liveMap[*pty.LocalTerminal]
	serials  *liveMap[*serialclient.Session]
	// Remote Desktop clients this app launched, by session id. Each is
	// an external process; see backend/rdpclient for why the desktop is
	// not drawn here.
	rdps *liveMap[*rdpclient.Session]
	// VNC viewers this app launched, by session id — the same external
	// process model as rdps.
	vncs *liveMap[*vncclient.Session]
	// Local port forwards, each bound to the SSH session it tunnels
	// through so they can go when it does.
	forwards *liveMap[localForward]
	// startupDir (SPE-86): a directory passed on the command line at
	// launch, from Windows Explorer's "Open in Xpecter" context menu.
	// Read once by the frontend via GetStartupDir() during its own
	// startup sequence, empty when Xpecter was launched normally.
	startupDir string
	logMu      sync.Mutex
	// SPE-105 follow-up: one watcher for every editor workspace tree on
	// screen, created on first use because a session that never opens a
	// folder should never hold a watch handle. Guarded by its own mutex
	// since WatchLocalDirs is reachable from the frontend at any time.
	fsWatch   *fswatch.Watcher
	fsWatchMu sync.Mutex
	// The release CheckForUpdate last offered, which is the only one
	// DownloadAndInstallUpdate will install. See update.go.
	updateMu sync.Mutex
	update   updateOffer
	// closeGuard is how the window asks the frontend whether it may
	// close, so an unsaved buffer gets its prompt. See closeguard.go.
	closeGuard closeGuard
	// notificationsReady is whether the platform's notification service
	// came up at startup; NotifyBell does nothing otherwise.
	notificationsReady bool
	// externalEdits are remote files being edited in another
	// application and uploaded back on save. See remoteedit.go.
	externalEdits externalEditor
}

// localForward is one bound local port and the session it forwards
// through. The session id is what lets CloseSSH, and an unexpected
// drop, take every forward down with the connection rather than leaving
// a listener that accepts and then refuses everything.
type localForward struct {
	listener  net.Listener
	sessionID string
	// kind is "local", "dynamic" (a SOCKS5 proxy) or "remote" (a port
	// the host listens on). See forwards.go for the last two.
	kind string
}

func NewApp(startupDir string) *App {
	return &App{
		sessions:   newLiveMap[*sshclient.Session](),
		locals:     newLiveMap[*pty.LocalTerminal](),
		serials:    newLiveMap[*serialclient.Session](),
		rdps:       newLiveMap[*rdpclient.Session](),
		vncs:       newLiveMap[*vncclient.Session](),
		forwards:   newLiveMap[localForward](),
		startupDir: startupDir,
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	initAppLog()
	logf("app", "Xpecter %s starting", Version)
	_ = registerContextMenu()
	cleanupStaleRemoteFiles()
	cleanupStaleRDPFiles(rdpclient.TempDir())
	// Best-effort: a platform whose notification service will not come
	// up (a Linux session with no D-Bus, say) still runs, it just does
	// not get toast notifications for terminal bells.
	if err := runtime.InitializeNotifications(ctx); err == nil {
		a.notificationsReady = true
	}
	// SPE-87: best-effort, fire-and-forget. A slow disk or a failed
	// write should never delay or block app startup, and there's no
	// user-visible feedback needed on success, it's a silent safety net.
	go func() {
		_ = config.BackupIfDue()
	}()
}

// staleTempAge is how long a temporary directory or file is left alone
// before a launch sweeps it: long enough that the external application
// it was handed to has certainly finished opening it.
const staleTempAge = 24 * time.Hour

func cleanupStaleRemoteFiles() {
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-staleTempAge)
	for _, entry := range entries {
		name := entry.Name()
		// Both remote-file prefixes: a temp dir left behind by a
		// pre-rename build would otherwise never be swept up by
		// anything. Update downloads are the same shape: an installer
		// that has run, or an archive that has been extracted, is of no
		// use a day later and was never removed by anything either.
		swept := strings.HasPrefix(name, "xpecter-remote-file-") ||
			strings.HasPrefix(name, "specter-remote-file-") ||
			strings.HasPrefix(name, "xpecter-external-edit-") ||
			strings.HasPrefix(name, "xpecter-update-")
		if !entry.IsDir() || !swept {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.RemoveAll(filepath.Join(os.TempDir(), entry.Name()))
	}
}

// cleanupStaleRDPFiles removes the .rdp files of Remote Desktop clients
// that were still running when Xpecter last quit. shutdown deliberately
// leaves those clients open, so nothing was left to remove their files
// when they eventually closed, and each one names a host and a user.
func cleanupStaleRDPFiles(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-staleTempAge)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".rdp") {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

func (a *App) shutdown(ctx context.Context) {
	for _, s := range a.sessions.drain() {
		_ = s.Close()
	}
	for _, l := range a.locals.drain() {
		_ = l.Close()
	}
	for _, sc := range a.serials.drain() {
		_ = sc.Close()
	}
	// Deliberately NOT closed: the Remote Desktop window is the user's
	// session with that machine, and Xpecter quitting is no reason to
	// pull it out from under them mid-task. The .rdp file each one was
	// started from is removed by its own exit handler when the client
	// eventually goes, and by the next launch's cleanupStaleRDPFiles
	// sweep if it never does. VNC viewers are left running for the same
	// reason.
	for _, fwd := range a.forwards.drain() {
		_ = fwd.listener.Close()
	}
	a.fsWatchMu.Lock()
	if a.fsWatch != nil {
		_ = a.fsWatch.Close()
		a.fsWatch = nil
	}
	a.fsWatchMu.Unlock()
	if a.notificationsReady {
		runtime.CleanupNotifications(ctx)
	}
	a.externalEdits.close()
	logf("app", "shutting down")
	closeAppLog()
}

// NotifyBell shows an operating-system notification for a terminal
// whose bell rang while it was not on screen: another tab, or the
// window in the background. The frontend decides when that is; this
// only knows how to put a notification up.
func (a *App) NotifyBell(title string, body string) error {
	if !a.notificationsReady || a.ctx == nil {
		return errors.New("notifications are not available")
	}
	// macOS asks once; everywhere else this answers yes without asking.
	if ok, _ := runtime.CheckNotificationAuthorization(a.ctx); !ok {
		if granted, err := runtime.RequestNotificationAuthorization(a.ctx); err != nil || !granted {
			return errors.New("notifications are not permitted")
		}
	}
	return runtime.SendNotification(a.ctx, runtime.NotificationOptions{
		ID:    idgen.New(),
		Title: title,
		Body:  body,
	})
}

// SessionClosedEvent is emitted as "ssh:closed:<id>" / "serial:closed:<id>"
// whenever a session's read loop stops unexpectedly (SPE-59). Deliberate
// closes (the user closing the tab) never reach the frontend as an event,
// since there's nothing useful to tell them at that point.
type SessionClosedEvent struct {
	EOF     bool   `json:"eof"`
	Message string `json:"message"`
}

// --- Local terminals (one per tab) ---

// StartLocalTerminal spawns a new local shell PTY and returns its ID.
// Output streams to the frontend via the "local:data:<id>" event, matching
// the "ssh:data:<id>" pattern already used for SSH sessions.
func (a *App) StartLocalTerminal(shell string, dir string, cols int, rows int) (string, error) {
	id := idgen.New()
	lt, err := pty.New(func(data []byte) {
		runtime.EventsEmit(a.ctx, "local:data:"+id, string(data))
	}, shell, dir, cols, rows)
	if err != nil {
		return "", err
	}
	a.locals.put(id, lt)
	return id, nil
}

func (a *App) WriteLocalTerminal(id string, data string) error {
	lt, ok := a.locals.get(id)
	if !ok {
		return fmt.Errorf("no such local terminal: %s", id)
	}
	return lt.Write([]byte(data))
}

func (a *App) ResizeLocalTerminal(id string, cols, rows int) error {
	lt, ok := a.locals.get(id)
	if !ok {
		return fmt.Errorf("no such local terminal: %s", id)
	}
	return lt.Resize(cols, rows)
}

func (a *App) CloseLocalTerminal(id string) error {
	lt, ok := a.locals.take(id)
	if !ok {
		return nil
	}
	return lt.Close()
}

// --- Serial/COM port console (direct hardware console access) ---

// ConnectSerial opens a serial port at the given baud rate (8N1, no flow
// control) and returns a session ID, following the same one-per-tab
// pattern as StartLocalTerminal.
func (a *App) ConnectSerial(portName string, baud int) (string, error) {
	id := idgen.New()
	sc, err := serialclient.Open(portName, baud, func(data []byte) {
		runtime.EventsEmit(a.ctx, "serial:data:"+id, string(data))
	}, func(reason serialclient.CloseReason) {
		if reason.Deliberate {
			return
		}
		runtime.EventsEmit(a.ctx, "serial:closed:"+id, SessionClosedEvent{
			EOF:     reason.EOF,
			Message: closeErrorMessage(reason.Err),
		})
	})
	if err != nil {
		return "", err
	}
	a.serials.put(id, sc)
	return id, nil
}

func (a *App) WriteSerial(id string, data string) error {
	sc, ok := a.serials.get(id)
	if !ok {
		return fmt.Errorf("no such serial session: %s", id)
	}
	return sc.Write([]byte(data))
}

// RDPLaunch is what the frontend gets back for a Remote Desktop session:
// the id its pane is keyed by, the name of the client that was started,
// and whether the process is the client itself. It is not on macOS,
// where `open` returns as soon as it has handed the file to Windows App,
// so the pane there says "handed over" rather than watching for an exit
// that would mean nothing.
type RDPLaunch struct {
	ID      string `json:"id"`
	Client  string `json:"client"`
	Tracked bool   `json:"tracked"`
}

// LaunchRDP starts the platform's Remote Desktop client for a saved (or
// just-typed) session. Options come in as a SessionProfile rather than a
// separate request type so the Sessions panel, the picker and the editor
// all hand over the same object they already hold.
func (a *App) LaunchRDP(profile config.SessionProfile) (RDPLaunch, error) {
	id := idgen.New()
	opts := rdpclient.Options{
		Host:         profile.Host,
		Port:         profile.Port,
		User:         profile.User,
		Domain:       profile.Domain,
		Fullscreen:   profile.Fullscreen,
		Width:        profile.Width,
		Height:       profile.Height,
		AdminSession: profile.AdminSession,
	}
	// Launched inside the map's create so the exit callback, which
	// can fire within milliseconds when the client refuses its
	// arguments, cannot delete the entry before it has been stored.
	var session *rdpclient.Session
	err := a.rdps.create(id, func() (*rdpclient.Session, error) {
		var launchErr error
		session, launchErr = rdpclient.Launch(opts, rdpclient.TempDir(), func(exitErr error, deliberate bool) {
			a.rdps.take(id)
			if deliberate || a.ctx == nil {
				return
			}
			// A clean exit is the user closing the Remote Desktop window,
			// which is the ordinary way an RDP session ends and is reported
			// as such rather than as a failure.
			message := "Remote Desktop window closed"
			if exitErr != nil {
				message = "Remote Desktop client exited: " + exitErr.Error()
			}
			runtime.EventsEmit(a.ctx, "rdp:closed:"+id, SessionClosedEvent{EOF: exitErr == nil, Message: message})
		})
		return session, launchErr
	})
	if err != nil {
		return RDPLaunch{}, err
	}
	return RDPLaunch{ID: id, Client: session.Client, Tracked: session.Tracked}, nil
}

// CloseRDP ends the client Xpecter launched for id, which closes the
// Remote Desktop window. A deliberate close, so no rdp:closed event
// follows it; the frontend draws the stopped state itself, the same
// contract CloseSSH and CloseSerial keep.
func (a *App) CloseRDP(id string) error {
	session, ok := a.rdps.take(id)
	if !ok {
		return nil
	}
	return session.Close()
}

// VNCLaunch mirrors RDPLaunch: the pane's id, the viewer that was
// started, and whether that process is the viewer itself (false on
// macOS, where `open` hands off to Screen Sharing and returns).
type VNCLaunch struct {
	ID      string `json:"id"`
	Client  string `json:"client"`
	Tracked bool   `json:"tracked"`
}

// LaunchVNC starts the platform's VNC viewer for a saved (or just-typed)
// session and tracks it. A VNC session reuses the profile's Host and
// Port; no password is passed, the viewer asks.
func (a *App) LaunchVNC(profile config.SessionProfile) (VNCLaunch, error) {
	id := idgen.New()
	var session *vncclient.Session
	err := a.vncs.create(id, func() (*vncclient.Session, error) {
		var launchErr error
		session, launchErr = vncclient.Launch(vncclient.Options{Host: profile.Host, Port: profile.Port}, func(exitErr error, deliberate bool) {
			a.vncs.take(id)
			if deliberate || a.ctx == nil {
				return
			}
			message := "VNC viewer closed"
			if exitErr != nil {
				message = "VNC viewer exited: " + exitErr.Error()
			}
			runtime.EventsEmit(a.ctx, "vnc:closed:"+id, SessionClosedEvent{EOF: exitErr == nil, Message: message})
		})
		return session, launchErr
	})
	if err != nil {
		return VNCLaunch{}, err
	}
	return VNCLaunch{ID: id, Client: session.Client, Tracked: session.Tracked}, nil
}

// CloseVNC ends the viewer Xpecter launched for id. Deliberate, so no
// vnc:closed event follows; the frontend draws the stopped state itself.
func (a *App) CloseVNC(id string) error {
	session, ok := a.vncs.take(id)
	if !ok {
		return nil
	}
	return session.Close()
}

func (a *App) CloseSerial(id string) error {
	sc, ok := a.serials.take(id)
	if !ok {
		return nil
	}
	return sc.Close()
}

// SetSerialSignals drives a console's DTR and RTS lines; some devices
// keep their console silent until one is raised.
func (a *App) SetSerialSignals(id string, dtr bool, rts bool) error {
	sc, ok := a.serials.get(id)
	if !ok {
		return fmt.Errorf("no such serial session: %s", id)
	}
	if err := sc.SetDTR(dtr); err != nil {
		return err
	}
	return sc.SetRTS(rts)
}

// SendSerialBreak holds the line in break for a quarter second, the
// way a console server interrupts a boot.
func (a *App) SendSerialBreak(id string) error {
	sc, ok := a.serials.get(id)
	if !ok {
		return fmt.Errorf("no such serial session: %s", id)
	}
	return sc.SendBreak(250 * time.Millisecond)
}

// --- Named layouts ---
// A layout is a saved tab set; see backend/config/layouts.go.

func (a *App) ListLayouts() ([]config.Layout, error) {
	return config.LoadLayouts()
}

func layoutID(l config.Layout) string { return l.ID }

func (a *App) SaveLayout(layout config.Layout) (config.Layout, error) {
	layouts, err := config.LoadLayouts()
	if err != nil {
		return config.Layout{}, err
	}
	if layout.ID == "" {
		layout.ID = idgen.New()
	}
	if strings.TrimSpace(layout.Name) == "" {
		return config.Layout{}, errors.New("a layout needs a name")
	}
	if len(layout.Snapshot) == 0 {
		return config.Layout{}, errors.New("a layout needs at least one tab")
	}
	layout.SavedAt = time.Now().UTC().Format(time.RFC3339)
	if err := config.SaveLayouts(config.UpsertByID(layouts, layout, layoutID)); err != nil {
		return config.Layout{}, err
	}
	return layout, nil
}

func (a *App) DeleteLayout(id string) error {
	layouts, err := config.LoadLayouts()
	if err != nil {
		return err
	}
	return config.SaveLayouts(config.RemoveByID(layouts, id, layoutID))
}

// ImportPuTTYSessions reads PuTTY's saved sessions from the registry
// and adds them as saved sessions. See putty.go.
func (a *App) ImportPuTTYSessions() (MobaImportResult, error) {
	profiles, err := readPuTTYSessions()
	if err != nil {
		return MobaImportResult{}, err
	}
	if len(profiles) == 0 {
		return MobaImportResult{}, fmt.Errorf("no importable PuTTY sessions found")
	}
	existing, err := config.LoadSessions()
	if err != nil {
		return MobaImportResult{}, err
	}
	existing = append(existing, profiles...)
	if err := config.SaveSessions(existing); err != nil {
		return MobaImportResult{}, err
	}
	logf("import", "imported %d PuTTY sessions", len(profiles))
	return MobaImportResult{Path: "PuTTY", Count: len(profiles)}, nil
}

// ListSerialPorts returns available serial port device paths for a
// future port-picker UI (manual entry is used for now).
func (a *App) ListSerialPorts() ([]string, error) {
	return serialclient.ListPorts()
}

// --- SSH sessions ---

type ConnectRequest struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	User          string `json:"user"`
	Password      string `json:"password,omitempty"`
	KeyPath       string `json:"keyPath,omitempty"`
	Passphrase    string `json:"passphrase,omitempty"`
	UseAgent      bool   `json:"useAgent,omitempty"`
	InternalAgent bool   `json:"internalAgent,omitempty"`
	X11           bool   `json:"x11,omitempty"`
	// ForwardAgent asks the host to forward this machine's SSH agent
	// (ssh's -A). Only meaningful with UseAgent.
	ForwardAgent bool `json:"forwardAgent,omitempty"`
	// JumpHost tunnels this connection through a bastion ("[user@]host[:port]").
	JumpHost string `json:"jumpHost,omitempty"`
	// TerminalSpeed sets the PTY baud (ispeed/ospeed); 0 is the default.
	TerminalSpeed int `json:"terminalSpeed,omitempty"`
	// IgnoreKeyPermWarning: user already saw and accepted the SPE-65
	// KeyPermissionWarning once for this attempt, skip the check.
	IgnoreKeyPermWarning bool `json:"ignoreKeyPermWarning,omitempty"`
}

type ConnectResult struct {
	SessionID         string `json:"sessionId,omitempty"`
	ConnectDurationMs int64  `json:"connectDurationMs,omitempty"`
	NeedsTrust        bool   `json:"needsTrust,omitempty"`
	Changed           bool   `json:"changed,omitempty"`
	Host              string `json:"host,omitempty"`
	Fingerprint       string `json:"fingerprint,omitempty"`
	KeyType           string `json:"keyType,omitempty"`
	NeedsPassphrase   bool   `json:"needsPassphrase,omitempty"`
	// NeedsKeyPermConfirm (SPE-65): the selected key file is
	// group/world-readable. Soft warning, not a hard block, retry with
	// IgnoreKeyPermWarning once the user's explicitly acknowledged it.
	NeedsKeyPermConfirm bool   `json:"needsKeyPermConfirm,omitempty"`
	KeyPermPath         string `json:"keyPermPath,omitempty"`
	KeyPermMode         string `json:"keyPermMode,omitempty"`
	// LegacyCompat (SPE-99): true if this connection only succeeded by
	// automatically falling back to the widened algorithm set, an older
	// device that doesn't support Xpecter's normal secure defaults. Not
	// something the person requests, an honest after-the-fact notice
	// about reduced security for this specific connection.
	LegacyCompat bool `json:"legacyCompat,omitempty"`
}

func (a *App) Connect(req ConnectRequest) (ConnectResult, error) {
	// Loaded fresh per-connect rather than cached, GetSettings/SaveSettings
	// don't cache anything on App either, matches the existing pattern.
	// A load failure isn't fatal to connecting, defaults to keepalive
	// enabled (the safe default) rather than blocking the connection.
	settings, _ := config.LoadSettings()
	startedAt := time.Now()
	sess, err := sshclient.Dial(sshclient.Config{
		Host: req.Host, Port: req.Port, User: req.User,
		Password: req.Password, KeyPath: expandLeadingHome(req.KeyPath), Passphrase: req.Passphrase,
		UseAgent:             req.UseAgent,
		InternalAgent:        req.InternalAgent,
		ForwardAgent:         req.ForwardAgent,
		X11:                  req.X11,
		JumpHost:             req.JumpHost,
		TerminalSpeed:        req.TerminalSpeed,
		IgnoreKeyPermWarning: req.IgnoreKeyPermWarning,
		DisableKeepalive:     settings.SSHKeepaliveDisabled,
	})
	if err != nil {
		if errors.Is(err, sshclient.ErrPassphraseRequired) {
			return ConnectResult{NeedsPassphrase: true}, nil
		}
		var permWarning *sshclient.KeyPermissionWarning
		if errors.As(err, &permWarning) {
			return ConnectResult{
				NeedsKeyPermConfirm: true,
				KeyPermPath:         permWarning.Path,
				KeyPermMode:         fmt.Sprintf("%04o", permWarning.Mode.Perm()),
			}, nil
		}
		var unknown *sshclient.HostKeyUnknownError
		if errors.As(err, &unknown) {
			return ConnectResult{
				NeedsTrust: true, Changed: false,
				Host: unknown.Host, Fingerprint: unknown.Fingerprint, KeyType: unknown.KeyType,
			}, nil
		}
		var changed *sshclient.HostKeyChangedError
		if errors.As(err, &changed) {
			return ConnectResult{
				NeedsTrust: true, Changed: true,
				Host: changed.Host, Fingerprint: changed.NewFingerprint, KeyType: changed.KeyType,
			}, nil
		}
		logf("ssh", "connect to %s@%s:%d failed: %v", req.User, req.Host, req.Port, err)
		return ConnectResult{}, err
	}

	id := sess.ID()
	a.sessions.put(id, sess)
	logf("ssh", "connected to %s@%s:%d in %s (session %s)", req.User, req.Host, req.Port, time.Since(startedAt).Round(time.Millisecond), id)

	// SPE-126: authenticated, but deliberately no shell yet.
	// StartShellSSH below opens it, once the frontend has a real
	// terminal on screen and can say how big it actually is.
	return ConnectResult{SessionID: id, LegacyCompat: sess.UsedLegacyCompat(), ConnectDurationMs: time.Since(startedAt).Milliseconds()}, nil
}

// StartShellSSH opens the interactive shell on a session Connect has
// already authenticated, with the PTY sized from the real terminal.
//
// SPE-126: this was the tail of Connect, which forced the PTY to be
// requested before any terminal existed, from a hardcoded guess. See
// sshclient.StartShell for why that guess is what made wide output
// wrap in anything but a maximised window.
//
// Splitting the call also closes a race that was always here: the
// frontend can only subscribe to ssh:data:<id> once Connect has told it
// the id, so whatever the remote sent before that (a banner, the first
// prompt) was emitted to nobody. The listener is attached before this.
//
// x11 comes back in as an argument rather than being remembered from
// the ConnectRequest: EnableX11 acts on the ssh.Session that StartShell
// creates, so it can only run here, and one parameter beats a map of
// pending flags to keep clean.
func (a *App) StartShellSSH(id string, cols int, rows int, x11 bool) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	if err := sess.StartShell(cols, rows, func(data []byte) {
		runtime.EventsEmit(a.ctx, "ssh:data:"+id, string(data))
	}, func(reason sshclient.CloseReason) {
		if reason.Deliberate {
			return
		}
		// The transport is gone, so nothing behind this id can answer
		// again. Release what it still holds (an agent socket, a bastion
		// connection) and its forwards now, rather than when the tab is
		// closed: CloseSSH on an id that is no longer here is a no-op,
		// which is what lets a tab whose connection already died still
		// be closed.
		if dead, ok := a.sessions.take(id); ok {
			_ = dead.Close()
		}
		a.closeForwardsFor(id)
		a.stopExternalEditsFor(id)
		logf("ssh", "session %s dropped: %s", id, closeErrorMessage(reason.Err))
		runtime.EventsEmit(a.ctx, "ssh:closed:"+id, SessionClosedEvent{
			EOF:     reason.EOF,
			Message: closeErrorMessage(reason.Err),
		})
	}); err != nil {
		logf("ssh", "shell on session %s failed: %v", id, err)
		return err
	}
	if note := sess.AgentForwardNote(); note != "" {
		logf("ssh", "session %s: %s", id, note)
		runtime.EventsEmit(a.ctx, "ssh:notice:"+id, note)
	}
	if x11 {
		if err := sess.EnableX11(); err != nil {
			a.sessions.take(id)
			_ = sess.Close()
			return err
		}
	}
	return nil
}

// session looks up a live SSH session by the id Connect handed out.
func (a *App) session(id string) (*sshclient.Session, error) {
	sess, ok := a.sessions.get(id)
	if !ok {
		return nil, fmt.Errorf("no such session: %s", id)
	}
	return sess, nil
}

// closeErrorMessage renders a CloseReason's error for display, matching
// MobaXterm's "Remote side unexpectedly closed network connection"
// framing for the clean-EOF case.
func closeErrorMessage(err error) string {
	if err == nil {
		return "Session ended"
	}
	if errors.Is(err, io.EOF) {
		return "Remote side closed the connection"
	}
	if errors.Is(err, os.ErrClosed) {
		return "Session ended"
	}
	return err.Error()
}

func (a *App) TrustHost(host string) error {
	return sshclient.TrustHost(host)
}

func (a *App) TrustHostDespiteChange(host string) error {
	return sshclient.TrustHostDespiteChange(host)
}

// GetPlatform returns "windows", "darwin", or "linux", used by the
// frontend Tools menu to show Command Prompt/PowerShell only on Windows.
func (a *App) GetPlatform() string {
	return runtime.Environment(a.ctx).Platform
}

// GetStartupDir returns the directory Xpecter was launched with (SPE-86,
// Windows Explorer's "Open in Xpecter" context menu), or "" for a normal
// launch. The frontend calls this once during its own startup sequence
// and opens a local shell tab rooted there when non-empty. Consumed
// exactly once per launch; the value doesn't change during the session,
// so there's no corresponding "clear" call needed.
func (a *App) GetStartupDir() string {
	return a.startupDir
}

// OpenNewWindow launches a second Xpecter (SPE-105). Wails v2 is one
// window per process, so this genuinely starts another process rather
// than opening a second window on this one. Both read and write the
// same config files, which is exactly why this is a deliberate menu
// action and not something the app ever does on its own.
//
// Launched with no arguments on purpose: the startup-directory argument
// (SPE-86, Explorer's "Open in Xpecter") belongs to the invocation that
// carried it, not to every window opened from it afterwards.
func (a *App) OpenNewWindow() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	// Nothing here ever waits on the child, and an un-released process
	// handle lingers as a zombie on Unix once it exits.
	return cmd.Process.Release()
}

// GetClipboardText reads the OS clipboard via Wails' native runtime,
// bypassing the browser Clipboard API entirely. Some WebKitGTK builds
// deny navigator.clipboard.readText() when triggered from a contextmenu
// (right-click) event, even though the identical API call succeeds from
// a keypress, this sidesteps that permission quirk completely.
func (a *App) GetClipboardText() (string, error) {
	return runtime.ClipboardGetText(a.ctx)
}

// GetOSUsername pre-fills the New Session username field (SPE-83),
// matching MobaXterm's "same as Windows login" default. Empty return on
// error is fine, the frontend just skips pre-filling, not worth failing
// anything over.
func (a *App) GetOSUsername() string {
	u, err := user.Current()
	if err != nil {
		return ""
	}
	// Windows returns "COMPUTERNAME\username" or "DOMAIN\username", not
	// just the bare name, confirmed real os/user behavior, not assumed.
	// An SSH username has no domain prefix, strip it if present.
	name := u.Username
	if idx := strings.LastIndex(name, `\`); idx != -1 {
		name = name[idx+1:]
	}
	return name
}

func (a *App) SelectKeyFile() (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Select SSH Private Key",
	})
}

// SelectImageFile prompts for an image file, used by the wallpaper
// pickers (SPE-61). The title is a parameter because there are two of
// them now, terminal and editor, and a dialog that names the wrong
// surface is worse than one that names none. Returns "" (no error) if
// the user cancels.
func (a *App) SelectImageFile(title string) (string, error) {
	if title == "" {
		title = "Select Wallpaper"
	}
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: title,
		Filters: []runtime.FileFilter{
			{DisplayName: "Images (*.png;*.jpg;*.jpeg;*.gif;*.webp)", Pattern: "*.png;*.jpg;*.jpeg;*.gif;*.webp"},
		},
	})
}

// SelectAnyFile prompts for any local file to open in the editor
// (SPE-78's local file support), unlike SelectKeyFile/SelectImageFile
// above, deliberately no filter, since editor content isn't restricted
// to one file type. Returns "" (no error) if the user cancels.
func (a *App) SelectAnyFile() (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Open File",
	})
}

// SelectDirectory prompts for a folder, used for choosing a local
// shell's starting directory. Returns "" (no error) if the user
// cancels.
func (a *App) SelectDirectory() (string, error) {
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Choose Starting Directory",
	})
}

// SelectFolder prompts for a folder to open in the editor as a
// workspace (SPE-105). Distinct from SelectDirectory above only in its
// title: that one asks where a shell should start, this one asks what
// the editor's file tree should show.
func (a *App) SelectFolder() (string, error) {
	return runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Open Folder",
	})
}

// SelectFileIn is SelectAnyFile with a starting directory, so Open File
// from inside an editor workspace lands in that workspace rather than
// wherever the OS dialog happened to be last. An empty defaultDir is
// the OS default, same as SelectAnyFile.
func (a *App) SelectFileIn(defaultDir string) (string, error) {
	return runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            "Open File",
		DefaultDirectory: defaultDir,
	})
}

// ReadLocalFile and WriteLocalFile (SPE-78) round out local file
// support in the editor pane, alongside the existing remote
// (ReadRemoteFile/WriteRemoteFile) and SaveTextFile (used here for
// local Save As, prompts for a destination) paths.
// The editor opens anything it is pointed at, which means it also has to
// be able to say no. Two things it cannot usefully show:
//
//   - A file that is not text. Reading one as a string hands Monaco a
//     screenful of replacement characters, and saving that back would
//     write the mojibake over the original. UTF-16 lands here too: it
//     is real text, but Go's []byte-to-string conversion cannot decode
//     it, so the honest answer is the same one VS Code gives — binary,
//     or an encoding this editor does not read.
//   - A file large enough that loading it is the problem. Monaco starts
//     struggling well below this; the cap is here to stop a stray click
//     on a multi-gigabyte capture from taking the window with it.
const maxEditableFileBytes = 50 << 20 // 50 MiB

// looksBinary uses git's heuristic: a NUL byte anywhere near the front.
// It is not exact and does not need to be — every real text file lacks
// one, and every format that has them (executables, archives, images,
// UTF-16) is one this editor cannot show either way.
func looksBinary(data []byte) bool {
	head := data
	if len(head) > 8000 {
		head = head[:8000]
	}
	return bytes.IndexByte(head, 0) >= 0
}

// ClassifyLocalFile answers what the editor should do with a path before
// it commits to reading the whole thing: "text" to open it, "binary" to
// offer the system application instead, "large" to say why not.
//
// A separate call rather than an error out of ReadLocalFile because the
// frontend acts differently on each answer, and telling them apart by
// matching on the text of an error message is the kind of thing that
// works until someone rewords it.
func (a *App) ClassifyLocalFile(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", fmt.Errorf("%s is a directory", filepath.Base(path))
	}
	if info.Size() > maxEditableFileBytes {
		return "large", nil
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	head := make([]byte, 8000)
	n, err := f.Read(head)
	// io.EOF with n == 0 is an empty file, which is text as far as this
	// is concerned: there is nothing in it to be binary.
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if looksBinary(head[:n]) {
		return "binary", nil
	}
	return "text", nil
}

// A viewer holds the whole file in memory, base64-encodes it to cross
// the Wails bridge, and decodes it again on the other side, so the peak
// cost of opening one is several times its size. 64 MiB is far above
// any PDF anyone opens on purpose and far below the point where that
// arithmetic becomes a problem.
const maxViewableFileBytes = 64 << 20 // 64 MiB

// ReadLocalFileBase64 returns a file's raw bytes, base64-encoded. The
// editor's ReadLocalFile cannot serve this: it converts to a string,
// which is exactly right for text and destroys everything else. Used by
// the PDF viewer, which needs the bytes intact.
func (a *App) ReadLocalFileBase64(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if info.Size() > maxViewableFileBytes {
		return "", fmt.Errorf("%s is too large to open in Xpecter (%d MB, limit %d MB)",
			filepath.Base(path), info.Size()>>20, maxViewableFileBytes>>20)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

// ReadRemoteFileBase64 is the same thing over SFTP, so a PDF on a host
// opens in the same viewer as one on this machine rather than having to
// be downloaded first. Sized before it is fetched: the point of the
// limit is not to pull 400 MB across an SSH connection to find out.
func (a *App) ReadRemoteFileBase64(id string, path string) (string, error) {
	sess, err := a.session(id)
	if err != nil {
		return "", err
	}
	size, err := sftpclient.StatFile(sess.SSHClient(), path)
	if err != nil {
		return "", err
	}
	if size > maxViewableFileBytes {
		return "", fmt.Errorf("%s is too large to open in Xpecter (%d MB, limit %d MB)",
			path, size>>20, maxViewableFileBytes>>20)
	}
	data, err := sftpclient.ReadFileBytes(sess.SSHClient(), path)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

// OpenLocalPathExternally hands a local path to the operating system's
// default handler, the local counterpart of OpenRemoteFile's last step.
// This is how a file the editor cannot show still opens from the tree,
// and how the editor's Run button opens an HTML file in a browser.
func (a *App) OpenLocalPathExternally(path string) error {
	if _, err := os.Stat(path); err != nil {
		return err
	}
	return openExternalPath(path)
}

// RevealInFileManager opens the operating system's file manager on a
// local path: a folder opens as itself, a file opens its folder with
// the file selected where the platform can do that. The workspace tree
// is a view of a directory that is open in Explorer or Finder half the
// time as well, and getting from one to the other used to mean
// retyping the path.
func (a *App) RevealInFileManager(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	return revealInFileManager(path, info.IsDir())
}

func (a *App) ReadLocalFile(path string) (string, error) {
	// Checked here as well as in ClassifyLocalFile, because this is
	// reached by Reload From Disk too, and a file that has turned into
	// something unreadable since it was opened must not be allowed to
	// replace the buffer holding the last good copy of it.
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if info.Size() > maxEditableFileBytes {
		return "", fmt.Errorf("%s is too large to open in the editor (%d MB, limit %d MB)",
			filepath.Base(path), info.Size()>>20, maxEditableFileBytes>>20)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	if looksBinary(data) {
		return "", fmt.Errorf("%s is a binary file, or uses a text encoding Xpecter cannot read", filepath.Base(path))
	}
	return string(data), nil
}

// WriteLocalFile saves an editor buffer. Atomically, so a crash or a
// full disk mid-save leaves the file as it was rather than empty. The
// one fallback is a directory the temporary file cannot be created in:
// the file itself may still be writable there, and refusing to save a
// buffer whose only copy is on screen is the worse failure.
func (a *App) WriteLocalFile(path string, content string) error {
	err := atomicfile.Write(path, []byte(content), 0o644)
	if errors.Is(err, atomicfile.ErrTempFile) {
		return os.WriteFile(path, []byte(content), 0o644)
	}
	return err
}

// CreateLocalFile and CreateLocalDir back New File and New Folder in
// the editor's workspace tree (SPE-121). The existing local write paths
// both start from an OS dialog, which answers "where should this buffer
// go"; neither answers "add something to the folder I already have
// open", and that is the whole of what a tree needs.
//
// Both take the parent and the new name separately rather than one
// joined path, so the name can be checked as a name.
func validLocalName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("name cannot be empty")
	}
	if name == "." || name == ".." {
		return "", fmt.Errorf("%q is not a name", name)
	}
	// A separator would let a name typed into a tree rooted at one
	// folder create something outside it, and neither caller has any
	// reason to. Both separators are rejected on every platform:
	// Windows accepts either, and a name carrying the other one is a
	// mistake wherever it was typed.
	if strings.ContainsAny(name, `/\`) {
		return "", errors.New("a name cannot contain a path separator: create the folder first, then create inside it")
	}
	return name, nil
}

func (a *App) CreateLocalFile(dir string, name string) (string, error) {
	name, err := validLocalName(name)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, name)
	// O_EXCL: a name already taken is an error the user should see, not
	// a file silently truncated to nothing. This is "add a file", and
	// it is never allowed to become "replace one".
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return path, nil
}

func (a *App) CreateLocalDir(dir string, name string) (string, error) {
	name, err := validLocalName(name)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, name)
	// Mkdir rather than MkdirAll: MkdirAll succeeds silently on a
	// directory that already exists, and New Folder appearing to do
	// nothing reads as a bug rather than as a name already taken.
	if err := os.Mkdir(path, 0o755); err != nil {
		return "", err
	}
	return path, nil
}

// WatchLocalDirs makes the watched set exactly dirs and emits
// "fs:changed" with the directories whose listings change. The frontend
// passes every directory its workspace trees are currently drawing, so
// a folder that gains a file shows it without waiting for a poll.
//
// The whole set arrives on every call rather than add/remove deltas:
// the frontend derives it from what is on screen, which it already has,
// and a delta protocol would need both sides to agree on state that
// only one of them owns. Passing an empty slice drops every watch.
func (a *App) WatchLocalDirs(dirs []string) error {
	a.fsWatchMu.Lock()
	defer a.fsWatchMu.Unlock()

	if a.fsWatch == nil {
		// Nothing to watch and nothing watching: don't create a watcher
		// (and its goroutine and kernel handle) just to be told so.
		if len(dirs) == 0 {
			return nil
		}
		w, err := fswatch.New(func(changed []string) {
			// The watcher outlives a single call and runs on its own
			// goroutine, so it can fire before startup has handed us a
			// context or after shutdown has torn one down.
			if a.ctx == nil {
				return
			}
			runtime.EventsEmit(a.ctx, "fs:changed", changed)
		})
		if err != nil {
			return err
		}
		a.fsWatch = w
	}
	a.fsWatch.SetDirs(dirs)
	return nil
}

// RenameLocalEntry renames a file or folder in place, the local
// counterpart to RenameRemoteEntry. It takes a name rather than a
// destination path, so a rename can never turn into a move.
func (a *App) RenameLocalEntry(oldPath string, newName string) (string, error) {
	newName, err := validLocalName(newName)
	if err != nil {
		return "", err
	}
	target := filepath.Join(filepath.Dir(oldPath), newName)
	if target == oldPath {
		return oldPath, nil
	}
	// Checked rather than left to os.Rename, which on Windows resolves to
	// MoveFileEx with MOVEFILE_REPLACE_EXISTING and would silently
	// destroy the file being renamed over. The same reasoning as the
	// remote side's choice of SSH_FXP_RENAME over PosixRename: losing a
	// file to a typo in a rename box is not a recoverable mistake.
	//
	// A case-only rename on a case-insensitive filesystem is the one
	// place this would refuse something legitimate, since the target
	// "exists" as the source itself. Allowed through by comparing the
	// resolved identity rather than the string.
	if existing, err := os.Stat(target); err == nil {
		current, statErr := os.Stat(oldPath)
		if statErr != nil || !os.SameFile(existing, current) {
			return "", fmt.Errorf("%s already exists", newName)
		}
	}
	if err := os.Rename(oldPath, target); err != nil {
		return "", err
	}
	return target, nil
}

// deletableLocalPath refuses the handful of paths that a delete button
// should never be able to reach, whatever the frontend asks for. None
// of these are things the tree can offer today: it only ever lists
// entries inside an opened folder, and the workspace root itself has no
// row. They are checked here anyway because this is the layer that
// actually removes files, and a guard that lives in the caller is one
// refactor away from not existing.
func deletableLocalPath(target string) (string, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		return "", errors.New("nothing to delete")
	}
	clean := filepath.Clean(target)
	// A filesystem root is its own parent: "/" on Unix, `C:\` on
	// Windows. Nothing good is on the other side of deleting one.
	if filepath.Dir(clean) == clean {
		return "", fmt.Errorf("%s is a filesystem root", clean)
	}
	if home, err := os.UserHomeDir(); err == nil && filepath.Clean(home) == clean {
		return "", errors.New("that is your home directory")
	}
	return clean, nil
}

// DeleteLocalEntry removes a file, or a directory. Recursive is passed
// rather than inferred so that "delete this folder" and "delete this
// folder and the 200 files in it" are two different questions, asked
// separately: the caller counts the directory first and puts the number
// in front of the user, and this only walks a tree once that has been
// answered. There is no undo and, deliberately, no trash: an OS recycle
// bin is a per-platform API this app does not otherwise touch, and a
// half-supported one would be worse than none, because it would read as
// a safety net on the platforms where it silently isn't one.
func (a *App) DeleteLocalEntry(target string, recursive bool) error {
	clean, err := deletableLocalPath(target)
	if err != nil {
		return err
	}
	// Lstat, not Stat: a symlink to a directory answers Stat as a
	// directory, and the recursive branch would then empty what it
	// points at instead of removing the link itself.
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	if info.IsDir() && recursive {
		return os.RemoveAll(clean)
	}
	// os.Remove on a non-empty directory fails, which is the answer
	// wanted for the non-recursive case, and unlinks a symlink without
	// following it.
	return os.Remove(clean)
}

// LocalFile mirrors RemoteFile for the local filesystem, so the
// editor's workspace tree and the SFTP browser are the same shape on
// the frontend.
type LocalFile struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// ListLocalDir backs the editor's folder tree (SPE-105). Directories
// sort ahead of files and then by name, case-insensitively: the order a
// file tree is expected to be in, decided here rather than in the
// frontend so the remote browser can adopt the same ordering later
// without a second implementation of it.
func (a *App) ListLocalDir(dir string) ([]LocalFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	files := make([]LocalFile, 0, len(entries))
	for _, entry := range entries {
		var size int64
		// A file that vanished between ReadDir and Info is worth
		// listing without a size, not worth failing the whole listing.
		if info, err := entry.Info(); err == nil {
			size = info.Size()
		}
		files = append(files, LocalFile{
			Name:  entry.Name(),
			Path:  filepath.Join(dir, entry.Name()),
			IsDir: entry.IsDir(),
			Size:  size,
		})
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].IsDir != files[j].IsDir {
			return files[i].IsDir
		}
		return strings.ToLower(files[i].Name) < strings.ToLower(files[j].Name)
	})
	return files, nil
}

// How far FindLocalFiles is willing to look. A vault of notes is a few
// thousand entries; a home directory with a node_modules in it is not,
// and the point of the cap is that a wikilink click never turns into a
// full-disk walk.
const maxFindEntries = 50000
const maxFindMatches = 20

// FindLocalFiles returns every file under root whose name equals name,
// case-insensitively, shallowest first. It backs the reading view's
// wikilinks: [[Note]] in Obsidian means "the note called Note anywhere
// in the vault", so the folder open in the editor is searched the same
// way rather than only the note's own directory. Dot-directories and
// node_modules are skipped, since nothing anyone links to lives there.
func (a *App) FindLocalFiles(root string, name string) ([]string, error) {
	if root == "" || name == "" {
		return nil, fmt.Errorf("a folder and a file name are both required")
	}
	if info, err := os.Stat(root); err != nil {
		return nil, err
	} else if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", root)
	}
	type match struct {
		path  string
		depth int
	}
	var matches []match
	visited := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			// An unreadable subfolder is skipped, not fatal: the note
			// being looked for is almost certainly somewhere else.
			if d != nil && d.IsDir() && path != root {
				return filepath.SkipDir
			}
			return nil
		}
		visited++
		if visited > maxFindEntries {
			return filepath.SkipAll
		}
		if d.IsDir() {
			if path != root && (strings.HasPrefix(d.Name(), ".") || d.Name() == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.EqualFold(d.Name(), name) {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		matches = append(matches, match{path: path, depth: strings.Count(rel, string(filepath.Separator))})
		if len(matches) >= maxFindMatches {
			return filepath.SkipAll
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.SliceStable(matches, func(i, j int) bool {
		if matches[i].depth != matches[j].depth {
			return matches[i].depth < matches[j].depth
		}
		return strings.ToLower(matches[i].path) < strings.ToLower(matches[j].path)
	})
	paths := make([]string, 0, len(matches))
	for _, m := range matches {
		paths = append(paths, m.path)
	}
	return paths, nil
}

// AppendSessionLog appends raw terminal output to one file per session.
// The directory is user-selected and the filename is sanitized so
// neither the label nor the id can escape it. A per-App mutex keeps
// concurrent output chunks ordered.
func (a *App) AppendSessionLog(directory, sessionID, label, content string) error {
	if directory == "" || content == "" {
		return nil
	}
	name := sanitizeLogName(label)
	if name == "" {
		name = "session"
	}
	id := sanitizeLogName(sessionID)
	if id == "" {
		id = "unknown"
	}
	path := filepath.Join(directory, name+"-"+id+".log")
	a.logMu.Lock()
	defer a.logMu.Unlock()
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(content)
	return err
}

func sanitizeLogName(label string) string {
	var b strings.Builder
	for _, r := range label {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return strings.Trim(b.String(), "._")
}

// ReadImageFile reads an arbitrary local image path and returns it as a
// data: URL, since the webview can't load arbitrary file:// paths
// directly for security reasons. Used to render the wallpaper (SPE-61),
// referenced by path in Settings rather than embedded there.
func (a *App) ReadImageFile(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	mimeType := mime.TypeByExtension(filepath.Ext(path))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	return "data:" + mimeType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

// SaveTextFile prompts for a destination path and writes content to it,
// used by the disconnected-session panel's "Save output to file" action
// (SPE-59, matching MobaXterm's "S" option). Returns "" (no error) if the
// user cancels the dialog.
func (a *App) SaveTextFile(defaultFilename string, content string) (string, error) {
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Save Terminal Output",
		DefaultFilename: defaultFilename,
	})
	if err != nil {
		return "", err
	}
	if path == "" {
		return "", nil
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return "", err
	}
	return path, nil
}

// SaveTextFileIn is SaveTextFile with a starting directory and a title
// that fits an editor (SPE-105), so Save As inside a workspace opens in
// that workspace instead of wherever the last "Save Terminal Output"
// went. Kept separate rather than widening SaveTextFile, which the
// session-output save still uses with its own title.
func (a *App) SaveTextFileIn(defaultDir string, defaultFilename string, content string) (string, error) {
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:            "Save File",
		DefaultDirectory: defaultDir,
		DefaultFilename:  defaultFilename,
	})
	if err != nil {
		return "", err
	}
	if path == "" {
		return "", nil
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return "", err
	}
	return path, nil
}

// --- Terminal personalization (SPE-61) ---

func (a *App) GetSettings() (config.Settings, error) {
	return config.LoadSettings()
}

func (a *App) SaveSettings(s config.Settings) error {
	return config.SaveSettings(s)
}

// --- Saved sessions ---

func (a *App) ListSessions() ([]config.SessionProfile, error) {
	return config.LoadSessions()
}

func sessionID(s config.SessionProfile) string { return s.ID }

func (a *App) SaveSession(profile config.SessionProfile) error {
	sessions, err := config.LoadSessions()
	if err != nil {
		return err
	}
	if profile.ID == "" {
		profile.ID = idgen.New()
	}
	return config.SaveSessions(config.UpsertByID(sessions, profile, sessionID))
}

// DeleteSession removes a saved session and, with it, any password the
// OS keychain was holding for it. The two go together here, in the one
// place a session is removed, rather than being left to each caller:
// the sidebar's delete button and its context menu already disagreed
// about it, and a password filed under an id that no longer exists is
// unreachable from the app but still sitting in the keychain.
func (a *App) DeleteSession(id string) error {
	sessions, err := config.LoadSessions()
	if err != nil {
		return err
	}
	if err := config.SaveSessions(config.RemoveByID(sessions, id, sessionID)); err != nil {
		return err
	}
	_ = a.DeleteSessionPassword(id)
	return nil
}

// forgetOrphanedPasswords removes the stored password of every session
// in before that is no longer saved. Called after the operations that
// replace the session list wholesale (a replace-mode import, a backup
// restore, a reset), which otherwise leave passwords in the keychain
// under ids nothing will ever look up again. Best-effort: a keychain
// that refuses is not a reason to report the import as failed.
func (a *App) forgetOrphanedPasswords(before []config.SessionProfile) {
	after, err := config.LoadSessions()
	if err != nil {
		return
	}
	still := make(map[string]bool, len(after))
	for _, s := range after {
		still[s.ID] = true
	}
	for _, s := range before {
		if !still[s.ID] {
			_ = a.DeleteSessionPassword(s.ID)
		}
	}
}

// --- Local shell profiles (SPE-102) ---

func (a *App) ListLocalShellProfiles() ([]config.LocalShellProfile, error) {
	return config.LoadLocalShellProfiles()
}

func localShellProfileID(p config.LocalShellProfile) string { return p.ID }

func (a *App) SaveLocalShellProfile(profile config.LocalShellProfile) error {
	profiles, err := config.LoadLocalShellProfiles()
	if err != nil {
		return err
	}
	if profile.ID == "" {
		profile.ID = idgen.New()
	}
	return config.SaveLocalShellProfiles(config.UpsertByID(profiles, profile, localShellProfileID))
}

func (a *App) DeleteLocalShellProfile(id string) error {
	profiles, err := config.LoadLocalShellProfiles()
	if err != nil {
		return err
	}
	return config.SaveLocalShellProfiles(config.RemoveByID(profiles, id, localShellProfileID))
}

// --- Pinned folders (SPE-106) ---
// Same shape as the local shell profiles above: a list the sidebar
// renders, added to and removed from one entry at a time.

func (a *App) ListFolders() ([]config.Folder, error) {
	return config.LoadFolders()
}

func folderID(f config.Folder) string { return f.ID }

func (a *App) SaveFolder(folder config.Folder) error {
	folders, err := config.LoadFolders()
	if err != nil {
		return err
	}
	if folder.ID == "" {
		folder.ID = idgen.New()
	}
	return config.SaveFolders(config.UpsertByID(folders, folder, folderID))
}

func (a *App) DeleteFolder(id string) error {
	folders, err := config.LoadFolders()
	if err != nil {
		return err
	}
	return config.SaveFolders(config.RemoveByID(folders, id, folderID))
}

// --- Reordering the sidebar's lists ---
// Each list is stored as an array and shown in array order, so a drag
// in the sidebar is saved as a new order of ids. Anything not listed
// keeps its place after the listed ones (config.ReorderByID).

func (a *App) ReorderSessions(ids []string) error {
	sessions, err := config.LoadSessions()
	if err != nil {
		return err
	}
	return config.SaveSessions(config.ReorderByID(sessions, ids, sessionID))
}

func (a *App) ReorderGroups(ids []string) error {
	groups, err := config.LoadGroups()
	if err != nil {
		return err
	}
	return config.SaveGroups(config.ReorderByID(groups, ids, groupID))
}

func (a *App) ReorderFolders(ids []string) error {
	folders, err := config.LoadFolders()
	if err != nil {
		return err
	}
	return config.SaveFolders(config.ReorderByID(folders, ids, folderID))
}

func (a *App) ReorderLocalShellProfiles(ids []string) error {
	profiles, err := config.LoadLocalShellProfiles()
	if err != nil {
		return err
	}
	return config.SaveLocalShellProfiles(config.ReorderByID(profiles, ids, localShellProfileID))
}

// --- Session groups (folders) ---

func (a *App) ListGroups() ([]config.SessionGroup, error) {
	return config.LoadGroups()
}

func groupID(g config.SessionGroup) string { return g.ID }

// SaveGroup creates a new group, or updates one with a matching ID.
func (a *App) SaveGroup(group config.SessionGroup) error {
	groups, err := config.LoadGroups()
	if err != nil {
		return err
	}
	if group.ID == "" {
		group.ID = idgen.New()
	}
	return config.SaveGroups(config.UpsertByID(groups, group, groupID))
}

// DeleteGroup removes a group and ungroups any sessions inside it
// (sets their GroupID back to empty) rather than deleting those sessions.
func (a *App) DeleteGroup(id string) error {
	groups, err := config.LoadGroups()
	if err != nil {
		return err
	}
	if err := config.SaveGroups(config.RemoveByID(groups, id, groupID)); err != nil {
		return err
	}

	sessions, err := config.LoadSessions()
	if err != nil {
		return err
	}
	changed := false
	for i, s := range sessions {
		if s.GroupID == id {
			sessions[i].GroupID = ""
			changed = true
		}
	}
	if changed {
		return config.SaveSessions(sessions)
	}
	return nil
}

// --- Config import/export (SPE-93) ---

// ExportConfigFile prompts for a destination and writes the current
// Settings, Sessions, Groups, and LocalShellProfiles to it as a single
// portable JSON file (see config.ExportBundle for exactly what's
// included, notably no passwords or known_hosts). Returns "" (no
// error) if the user cancels the dialog.
func (a *App) ExportConfigFile() (string, error) {
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Export Xpecter Configuration",
		DefaultFilename: "xpecter-config.json",
	})
	if err != nil {
		return "", err
	}
	if path == "" {
		return "", nil
	}
	bundle, err := config.ExportBundle()
	if err != nil {
		return "", err
	}
	data, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

// ImportConfigFile prompts for a previously exported file and applies
// it. replace picks between config.ImportMerge (add alongside what is
// here) and config.ImportReplace (make this machine match the file).
// Returns "" (no error) if the user cancels the dialog.
func (a *App) ImportConfigFile(replace bool) (string, error) {
	path, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title: "Import Xpecter Configuration",
		Filters: []runtime.FileFilter{
			{DisplayName: "Xpecter Config (*.json)", Pattern: "*.json"},
		},
	})
	if err != nil {
		return "", err
	}
	if path == "" {
		return "", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	bundle, err := config.ParseBundle(data)
	if err != nil {
		return "", err
	}
	before, _ := config.LoadSessions()
	if err := config.ImportBundle(bundle, importMode(replace)); err != nil {
		return "", err
	}
	a.forgetOrphanedPasswords(before)
	return path, nil
}

// importMode keeps the bool-to-mode translation in one place: the two
// import entry points below both take a bool over the Wails bridge,
// which has no notion of the Go enum.
func importMode(replace bool) config.ImportMode {
	if replace {
		return config.ImportReplace
	}
	return config.ImportMerge
}

// ResetConfiguration clears everything an export captures and returns
// the filename of the backup taken immediately beforehand, so the UI
// can tell the user exactly what to restore from if they change their
// mind. See config.ResetAll.
func (a *App) ResetConfiguration() (string, error) {
	before, _ := config.LoadSessions()
	backup, err := config.ResetAll()
	if err != nil {
		return backup, err
	}
	a.forgetOrphanedPasswords(before)
	return backup, nil
}

// MobaImportResult is a struct rather than a (path, count, error)
// triple because Wails marshals a bound method returning at most one
// value plus an error: internal/binding.BoundMethod.Call switches on the
// output count and handles only 1 and 2. With three returns it matched
// neither case, so the frontend received null and every error, including
// "no importable MobaXterm sessions found", was dropped on the floor.
// The import itself had already run and saved by then, so the sessions
// landed while the UI reported a TypeError and never refreshed the list.
type MobaImportResult struct {
	Path  string `json:"path"`
	Count int    `json:"count"`
}

// ImportMobaXtermSessions imports simple INI-style MobaXterm session files.
// Password-like fields are deliberately ignored.
func (a *App) ImportMobaXtermSessions() (MobaImportResult, error) {
	path, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:   "Import MobaXterm Sessions",
		Filters: []runtime.FileFilter{{DisplayName: "MobaXterm files (*.mxtsessions;*.ini)", Pattern: "*.mxtsessions;*.ini"}},
	})
	if err != nil || path == "" {
		return MobaImportResult{Path: path}, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return MobaImportResult{}, err
	}
	profiles := parseMobaSessions(string(data))
	if len(profiles) == 0 {
		return MobaImportResult{}, fmt.Errorf("no importable MobaXterm sessions found")
	}
	existing, err := config.LoadSessions()
	if err != nil {
		return MobaImportResult{}, err
	}
	existing = append(existing, profiles...)
	if err := config.SaveSessions(existing); err != nil {
		return MobaImportResult{}, err
	}
	return MobaImportResult{Path: path, Count: len(profiles)}, nil
}

// ImportSSHConfig reads an OpenSSH client config (~/.ssh/config and the
// like) and turns each concrete Host entry into a saved SSH session,
// carrying across HostName, User, Port, IdentityFile and ProxyJump — the
// last mapping straight onto Xpecter's own jump-host support. Password
// material never appears in an SSH config, so there is nothing to ignore.
func (a *App) ImportSSHConfig() (MobaImportResult, error) {
	def := ""
	if home, err := os.UserHomeDir(); err == nil {
		def = filepath.Join(home, ".ssh")
	}
	path, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{
		Title:            "Import SSH config",
		DefaultDirectory: def,
	})
	if err != nil || path == "" {
		return MobaImportResult{Path: path}, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return MobaImportResult{}, err
	}
	profiles := parseSSHConfig(string(data))
	if len(profiles) == 0 {
		return MobaImportResult{}, fmt.Errorf("no host entries found in that SSH config")
	}
	existing, err := config.LoadSessions()
	if err != nil {
		return MobaImportResult{}, err
	}
	existing = append(existing, profiles...)
	if err := config.SaveSessions(existing); err != nil {
		return MobaImportResult{}, err
	}
	return MobaImportResult{Path: path, Count: len(profiles)}, nil
}

// parseSSHConfig turns an OpenSSH client config into session profiles.
// A Host block whose only patterns are wildcards (Host *) is a rule that
// applies to other hosts rather than a host of its own, so it is skipped;
// a block that lists several patterns is named by its first concrete one.
// Directives are matched case-insensitively, and both "Key value" and
// "Key=value" spellings are accepted, matching ssh(1).
func parseSSHConfig(data string) []config.SessionProfile {
	var profiles []config.SessionProfile
	var current *config.SessionProfile
	flush := func() {
		if current != nil && current.Host != "" {
			if current.Port == 0 {
				current.Port = 22
			}
			current.ID = idgen.New()
			profiles = append(profiles, *current)
		}
		current = nil
	}
	for _, raw := range strings.Split(data, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(raw, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value := splitSSHConfigLine(line)
		switch strings.ToLower(key) {
		case "host":
			flush()
			name := firstConcreteHostPattern(value)
			if name == "" {
				continue // a wildcard-only block, not a host of its own
			}
			// Host defaults to the alias; a later HostName overrides it.
			current = &config.SessionProfile{Name: name, Host: name, Type: "ssh"}
		case "hostname":
			if current != nil {
				current.Host = value
			}
		case "user":
			if current != nil {
				current.User = value
			}
		case "port":
			if current != nil {
				if p, err := strconv.Atoi(value); err == nil {
					current.Port = p
				}
			}
		case "identityfile":
			if current != nil {
				current.KeyPath = expandLeadingHome(value)
			}
		case "proxyjump":
			if current != nil && value != "" && !strings.EqualFold(value, "none") {
				current.JumpHost = value
			}
		}
	}
	flush()
	return profiles
}

// splitSSHConfigLine splits a config line into its keyword and value,
// accepting either whitespace or a single '=' as the separator.
func splitSSHConfigLine(line string) (key, value string) {
	if i := strings.IndexAny(line, " \t="); i >= 0 {
		return line[:i], strings.TrimSpace(strings.TrimLeft(line[i:], " \t="))
	}
	return line, ""
}

// firstConcreteHostPattern returns the first Host pattern that is a real
// name rather than a wildcard or negation, or "" when every pattern is
// one of those.
func firstConcreteHostPattern(value string) string {
	for _, pat := range strings.Fields(value) {
		if pat == "" || strings.ContainsAny(pat, "*?") || strings.HasPrefix(pat, "!") {
			continue
		}
		return strings.Trim(pat, `"`)
	}
	return ""
}

// expandLeadingHome turns a leading ~ into the user's home directory, the
// one path shorthand an SSH config commonly uses for IdentityFile.
func expandLeadingHome(p string) string {
	p = strings.Trim(strings.TrimSpace(p), `"`)
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(p[1:], "/"))
		}
	}
	return p
}

func parseMobaSessions(data string) []config.SessionProfile {
	var profiles []config.SessionProfile
	var current config.SessionProfile
	flush := func() {
		if current.Host != "" {
			if current.Name == "" {
				current.Name = current.User + "@" + current.Host
			}
			if current.Port == 0 {
				current.Port = 22
			}
			current.ID = idgen.New()
			profiles = append(profiles, current)
		}
		current = config.SessionProfile{}
	}
	for _, raw := range strings.Split(data, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(raw, "\r"))
		if line == "" || strings.HasPrefix(line, ";") || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			flush()
			section := strings.Trim(line, "[]")
			current.Name = section[strings.LastIndex(section, "\\")+1:]
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(parts[0]))
		value := strings.TrimSpace(parts[1])
		switch key {
		case "name", "sessionname", "session":
			if current.Name == "" {
				current.Name = value
			}
		case "host", "hostname", "ip", "address", "remotehost":
			current.Host = value
		case "user", "username", "remoteuser":
			current.User = value
		case "port", "remoteport":
			if n, err := strconv.Atoi(value); err == nil {
				current.Port = n
			}
		case "keypath", "privatekey", "privatekeypath":
			current.KeyPath = value
		}
	}
	flush()
	return profiles
}

type encryptedConfigBundle struct {
	Version int    `json:"version"`
	Salt    string `json:"salt"`
	Nonce   string `json:"nonce"`
	Data    string `json:"data"`
}

func deriveBundleKey(passphrase string, salt []byte) []byte {
	return pbkdf2.Key([]byte(passphrase), salt, 310000, 32, sha256.New)
}

// ExportEncryptedConfigFile writes a passphrase-protected portable bundle.
// The encrypted file is suitable for user-managed cloud storage; Xpecter
// never uploads it or receives the passphrase.
func (a *App) ExportEncryptedConfigFile(passphrase string) (string, error) {
	if passphrase == "" {
		return "", fmt.Errorf("passphrase cannot be empty")
	}
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:           "Export Encrypted Xpecter Configuration",
		DefaultFilename: "xpecter-config.enc.json",
	})
	if err != nil || path == "" {
		return path, err
	}
	bundle, err := config.ExportBundle()
	if err != nil {
		return "", err
	}
	plain, err := json.Marshal(bundle)
	if err != nil {
		return "", err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	block, err := aes.NewCipher(deriveBundleKey(passphrase, salt))
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	envelope := encryptedConfigBundle{Version: 1, Salt: base64.StdEncoding.EncodeToString(salt), Nonce: base64.StdEncoding.EncodeToString(nonce), Data: base64.StdEncoding.EncodeToString(gcm.Seal(nil, nonce, plain, nil))}
	data, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		return "", err
	}
	return path, os.WriteFile(path, data, 0o600)
}

// ImportEncryptedConfigFile decrypts and imports a user-managed encrypted
// bundle. A wrong passphrase fails authentication before any config changes.
func (a *App) ImportEncryptedConfigFile(passphrase string, replace bool) (string, error) {
	if passphrase == "" {
		return "", fmt.Errorf("passphrase cannot be empty")
	}
	path, err := runtime.OpenFileDialog(a.ctx, runtime.OpenDialogOptions{Title: "Import Encrypted Xpecter Configuration"})
	if err != nil || path == "" {
		return path, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	var envelope encryptedConfigBundle
	if err := json.Unmarshal(data, &envelope); err != nil {
		return "", fmt.Errorf("not a valid encrypted Xpecter config: %w", err)
	}
	salt, err := base64.StdEncoding.DecodeString(envelope.Salt)
	if err != nil {
		return "", fmt.Errorf("invalid encrypted config salt: %w", err)
	}
	nonce, err := base64.StdEncoding.DecodeString(envelope.Nonce)
	if err != nil {
		return "", fmt.Errorf("invalid encrypted config nonce: %w", err)
	}
	ciphertext, err := base64.StdEncoding.DecodeString(envelope.Data)
	if err != nil {
		return "", fmt.Errorf("invalid encrypted config data: %w", err)
	}
	block, err := aes.NewCipher(deriveBundleKey(passphrase, salt))
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	plain, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return "", fmt.Errorf("wrong passphrase or corrupted encrypted config")
	}
	bundle, err := config.ParseBundle(plain)
	if err != nil {
		return "", fmt.Errorf("decrypted config is invalid: %w", err)
	}
	before, _ := config.LoadSessions()
	if err := config.ImportBundle(bundle, importMode(replace)); err != nil {
		return "", err
	}
	a.forgetOrphanedPasswords(before)
	return path, nil
}

// --- Auto-backup (SPE-87) ---

// ListBackups returns available automatic backup filenames, newest
// first, for a Restore from Backup UI to present.
func (a *App) ListBackups() ([]string, error) {
	return config.ListBackups()
}

// RestoreBackup replaces current Settings/Sessions/Groups/
// LocalShellProfiles with the given backup (see config.RestoreBackup:
// this REPLACES outright, it does not merge like ImportConfigFile
// above).
func (a *App) RestoreBackup(filename string) error {
	before, _ := config.LoadSessions()
	if err := config.RestoreBackup(filename); err != nil {
		return err
	}
	a.forgetOrphanedPasswords(before)
	return nil
}

func (a *App) WriteSSH(id string, data string) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	return sess.Write([]byte(data))
}

func (a *App) ResizeSSH(id string, cols, rows int) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	return sess.Resize(cols, rows)
}

// CloseSSH ends a session the user is done with, and every local
// forward running through it. An id that is not here is not an error:
// a session whose connection already dropped was removed when the drop
// was reported, and the tab it belonged to still has to be closable.
func (a *App) CloseSSH(id string) error {
	a.closeForwardsFor(id)
	a.stopExternalEditsFor(id)
	sess, ok := a.sessions.take(id)
	if !ok {
		return nil
	}
	logf("ssh", "session %s closed", id)
	return sess.Close()
}

// --- Saved passwords, in the OS credential store (opt-in) ---
//
// A saved SSH session can remember its password in the operating
// system's own keychain, off by default and only when the user turns it
// on. The account is the session's stable id, so a password follows the
// session it belongs to and nothing else. See backend/secret for why
// this is the only password Xpecter stores and where it goes.

func sessionSecretAccount(profileID string) string {
	return "session:" + profileID
}

// SetSessionPassword remembers a password for a saved session. Requires
// a session id: an unsaved, just-typed connection has nothing stable to
// file the password under, and remembering one for it would strand it in
// the keychain with no session to reach it.
func (a *App) SetSessionPassword(profileID string, password string) error {
	if strings.TrimSpace(profileID) == "" {
		return errors.New("only a saved session can remember its password")
	}
	return secret.Set(sessionSecretAccount(profileID), password)
}

// GetSessionPassword returns a saved session's remembered password, or
// "" when none is stored.
func (a *App) GetSessionPassword(profileID string) (string, error) {
	if strings.TrimSpace(profileID) == "" {
		return "", nil
	}
	return secret.Get(sessionSecretAccount(profileID))
}

// HasSessionPassword reports whether a password is stored for a session,
// for the UI to show a saved-password affordance without handing the
// secret itself back to do it.
func (a *App) HasSessionPassword(profileID string) bool {
	value, err := a.GetSessionPassword(profileID)
	return err == nil && value != ""
}

// DeleteSessionPassword forgets a saved session's password. Forgetting
// one that was never saved is not an error.
func (a *App) DeleteSessionPassword(profileID string) error {
	if strings.TrimSpace(profileID) == "" {
		return nil
	}
	return secret.Delete(sessionSecretAccount(profileID))
}

// WakeOnLAN sends a Wake-on-LAN magic packet to a MAC address. broadcast
// is optional: empty uses the limited broadcast 255.255.255.255, which
// reaches the local segment; a subnet's directed broadcast reaches
// further. No live session is involved.
func (a *App) WakeOnLAN(mac string, broadcast string) error {
	return nettools.SendMagicPacket(mac, broadcast)
}

// ScanPorts reports which of the given TCP ports on host are open. The
// caller supplies the explicit list (the frontend expands a range into
// it and caps the count), so a scan can never be told to probe more than
// was asked for. A fixed short timeout keeps a closed host from hanging.
func (a *App) ScanPorts(host string, ports []int) ([]int, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("a host is required")
	}
	if len(ports) == 0 {
		return nil, errors.New("no ports to scan")
	}
	if len(ports) > 4096 {
		return nil, fmt.Errorf("too many ports at once (%d); scan 4096 or fewer", len(ports))
	}
	return nettools.ScanPorts(host, ports, 800*time.Millisecond), nil
}

// StartLocalForward binds a local TCP port and forwards each connection
// through an existing SSH session to remoteHost:remotePort.
func (a *App) StartLocalForward(sessionID string, localPort int, remoteHost string, remotePort int) (string, error) {
	sess, err := a.session(sessionID)
	if err != nil {
		return "", err
	}
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", localPort))
	if err != nil {
		return "", err
	}
	forwardID := idgen.New()
	a.forwards.put(forwardID, localForward{listener: listener, sessionID: sessionID, kind: "local"})
	go func() {
		for {
			local, err := listener.Accept()
			if err != nil {
				return
			}
			remote, err := sess.SSHClient().Dial("tcp", net.JoinHostPort(remoteHost, fmt.Sprintf("%d", remotePort)))
			if err != nil {
				local.Close()
				continue
			}
			go proxyTCP(local, remote)
		}
	}()
	return forwardID, nil
}

// closeForwardsFor tears down every forward bound to a session. Without
// this a forward outlived its session: the local port stayed bound,
// every connection to it was accepted and then dropped when the dial
// through the dead client failed, and re-adding the same forward after
// reconnecting failed with "address already in use".
func (a *App) closeForwardsFor(sessionID string) {
	for _, fwd := range a.forwards.takeWhere(func(_ string, f localForward) bool { return f.sessionID == sessionID }) {
		_ = fwd.listener.Close()
	}
}

// ListForwardsFor reports the forward ids still running through a
// session, so the frontend's manager can drop entries the backend has
// already closed.
func (a *App) ListForwardsFor(sessionID string) []string {
	ids := []string{}
	for id, fwd := range a.forwards.snapshot() {
		if fwd.sessionID == sessionID {
			ids = append(ids, id)
		}
	}
	return ids
}

func proxyTCP(left, right net.Conn) {
	defer left.Close()
	defer right.Close()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(left, right); done <- struct{}{} }()
	go func() { _, _ = io.Copy(right, left); done <- struct{}{} }()
	<-done
}

func (a *App) StopForward(id string) error {
	fwd, ok := a.forwards.take(id)
	if !ok {
		return nil
	}
	return fwd.listener.Close()
}

// --- SFTP / remote file editing ---

type RemoteFile struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

func (a *App) ListRemoteDir(id string, path string) ([]RemoteFile, error) {
	sess, err := a.session(id)
	if err != nil {
		return nil, err
	}
	entries, err := sftpclient.ListDir(sess.SSHClient(), path)
	if err != nil {
		return nil, err
	}
	out := make([]RemoteFile, 0, len(entries))
	for _, e := range entries {
		out = append(out, RemoteFile{Name: e.Name, Path: e.Path, IsDir: e.IsDir, Size: e.Size})
	}
	return out, nil
}

// validRemoteName is validLocalName's counterpart for the remote
// browser. It is deliberately not the same function: remote paths are
// POSIX, where "/" is the only separator and a backslash is an ordinary
// character that a legitimate file is allowed to contain. Rejecting "\"
// here, as the local rule does, would refuse to rename files that exist
// perfectly happily on the host.
func validRemoteName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("name cannot be empty")
	}
	if name == "." || name == ".." {
		return "", fmt.Errorf("%q is not a name", name)
	}
	if strings.Contains(name, "/") {
		return "", errors.New("a name cannot contain \"/\": create the folder first, then create inside it")
	}
	return name, nil
}

// CreateRemoteFile, CreateRemoteDir and RenameRemoteEntry give the
// remote browser the same three actions the editor's workspace tree
// already has. Each takes the parent and the new name separately so the
// name can be checked as a name, matching the local pair.
func (a *App) CreateRemoteFile(id string, dir string, name string) (string, error) {
	sess, err := a.session(id)
	if err != nil {
		return "", err
	}
	name, err = validRemoteName(name)
	if err != nil {
		return "", err
	}
	return sftpclient.CreateFile(sess.SSHClient(), dir, name)
}

func (a *App) CreateRemoteDir(id string, dir string, name string) (string, error) {
	sess, err := a.session(id)
	if err != nil {
		return "", err
	}
	name, err = validRemoteName(name)
	if err != nil {
		return "", err
	}
	return sftpclient.CreateDir(sess.SSHClient(), dir, name)
}

// RenameRemoteEntry renames in place: it takes a new name, not a new
// path, so a rename can never turn into a move to somewhere the user
// can't see.
func (a *App) RenameRemoteEntry(id string, oldPath string, newName string) (string, error) {
	sess, err := a.session(id)
	if err != nil {
		return "", err
	}
	newName, err = validRemoteName(newName)
	if err != nil {
		return "", err
	}
	return sftpclient.Rename(sess.SSHClient(), oldPath, newName)
}

// DeleteRemoteEntry is DeleteLocalEntry's counterpart on the host, and
// splits recursion the same way and for the same reason. The guard list
// is shorter because a remote home directory is not something this can
// identify without another round trip, and the browser cannot navigate
// above the login directory to offer one anyway.
func (a *App) DeleteRemoteEntry(id string, target string, recursive bool) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	target = strings.TrimSpace(target)
	// "." is how the browser spells the directory it opened in, so it
	// arrives as a real path rather than as an obvious mistake.
	if target == "" || target == "." || target == ".." {
		return errors.New("nothing to delete")
	}
	if target == "/" {
		return errors.New("/ is the root of the remote filesystem")
	}
	return sftpclient.Remove(sess.SSHClient(), target, recursive)
}

func (a *App) ReadRemoteFile(id string, path string) (string, error) {
	sess, err := a.session(id)
	if err != nil {
		return "", err
	}
	return sftpclient.ReadFile(sess.SSHClient(), path)
}

// OpenRemoteFile downloads a remote file to a private temporary directory
// and opens it with the operating system's default application. The temp
// copy remains available after Xpecter returns so the external application
// can finish opening it.
func (a *App) OpenRemoteFile(id string, remotePath string) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}

	tmpDir, err := os.MkdirTemp("", "xpecter-remote-file-*")
	if err != nil {
		return err
	}
	localPath := remoteTempFilePath(tmpDir, remotePath)
	if err := sftpclient.DownloadFile(sess.SSHClient(), remotePath, localPath); err != nil {
		_ = os.RemoveAll(tmpDir)
		return err
	}
	if err := openExternalPath(localPath); err != nil {
		_ = os.RemoveAll(tmpDir)
		return err
	}
	return nil
}

func remoteTempFilePath(tmpDir, remotePath string) string {
	name := filepath.Base(filepath.FromSlash(remotePath))
	if name == "." || name == string(filepath.Separator) || name == "" {
		name = "remote-file"
	}
	return filepath.Join(tmpDir, name)
}

func (a *App) WriteRemoteFile(id string, path string, content string) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	return sftpclient.WriteFile(sess.SSHClient(), path, content)
}

// UploadRemoteFile writes a base64-encoded file to a remote path. Base64
// is used because Wails bindings serialize over JSON, which requires
// valid UTF-8 strings, arbitrary binary data (images, executables, etc.)
// is not valid UTF-8 and would be corrupted if sent as a raw string.
func (a *App) UploadRemoteFile(id string, path string, base64Content string, modifiedAt int64) error {
	sess, err := a.session(id)
	if err != nil {
		return err
	}
	data, err := base64.StdEncoding.DecodeString(base64Content)
	if err != nil {
		return fmt.Errorf("invalid base64 upload payload: %w", err)
	}
	var modTime time.Time
	if modifiedAt > 0 {
		modTime = time.UnixMilli(modifiedAt)
	}
	return sftpclient.UploadFile(sess.SSHClient(), path, data, modTime)
}
