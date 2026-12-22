import { Terminal } from '@xterm/xterm';
import type { ILink } from '@xterm/xterm';
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
// Vite emits the worker as its own asset and hands back the URL it was
// emitted at. PDF.js parses and rasterises off the main thread, and
// without a worker it falls back to doing all of that on it, which
// stalls the whole window on every page of a large document.
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import * as monaco from 'monaco-editor';
import DOMPurify, { type Config as PurifyConfig } from 'dompurify';
import { renderMarkdown, headingSlug, taskMarkerAt, countWords, type FrontMatter } from './markdown';
import { sgrLeavesColorActive } from './ansi';
import { quoteForShell } from './shellquote';
import { chunkPasteLines, countPasteLines, normalizePasteNewlines } from './paste';
import { describeWorkspace, parseWorkspaceSnapshot, WORKSPACE_STORAGE_KEY, type PaneSpec, type TabSpec, type WorkspaceSnapshot } from './workspace';
import { SearchAddon } from '@xterm/addon-search';
import { isGuarded, normaliseTag, parseTagStyles, serializeTagStyles, tagStyleFor, TAG_STYLES_STORAGE_KEY, type TagStyles } from './tags';
import { compileCustomRule, parseCustomRules, CUSTOM_RULE_CATEGORIES, HIGHLIGHT_RULES_STORAGE_KEY, type CustomHighlightRule } from './highlightrules';
import { hexDump, parseOsc7 } from './osc';
import { dropSide, reorderIds, wouldNest, type DropSide } from './reorder';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import '@xterm/xterm/css/xterm.css';
// SPE-61: bundle real font files for the 3 open-source coding fonts so
// they render identically everywhere, rather than depending on the
// host OS having them installed. Consolas/Menlo/Courier New stay
// OS-dependent, they're proprietary (Microsoft/Apple), can't be
// bundled, Windows/Mac generally have them, stock Linux generally
// doesn't.
import '@fontsource/fira-code/400.css';
import '@fontsource/fira-code/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/cascadia-code/400.css';
import '@fontsource/cascadia-code/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/700.css';
import '@fontsource/source-code-pro/400.css';
import '@fontsource/source-code-pro/700.css';
import '@fontsource/inconsolata/400.css';
import '@fontsource/inconsolata/700.css';
import '@fontsource/victor-mono/400.css';
import '@fontsource/victor-mono/700.css';
import '@fontsource/ubuntu-mono/400.css';
import '@fontsource/ubuntu-mono/700.css';
import type { RemoteFile, LocalFile, Folder, ConnectRequest, SessionProfile, SessionGroup, SessionClosedEvent, Settings, UpdateInfo, LocalShellProfile, RDPLaunch, VNCLaunch, TransferProgress, SavedForward, Layout as SavedLayout, SearchResult, SearchHit } from '../wailsjs.d.ts';


// The app was renamed from Specter to Xpecter, and every localStorage
// key it uses is namespaced with that name. Renaming the keys without
// moving the existing values across would silently reset an upgrading
// user's theme, shortcuts, snippets, collapsed sections and the rest
// back to defaults. One-time: the old keys are removed as they're
// read, so later launches find nothing left to move.
//
// Position matters. Several preferences below are read at module
// level, as the module evaluates, so this has to run before any of
// them rather than from an init function called later.
(function migrateRenamedStorageKeys(): void {
  const legacyPrefix = 'specter-';
  try {
    // Object.keys snapshots up front, so removing inside the loop is safe.
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(legacyPrefix)) continue;
      const value = localStorage.getItem(key);
      const renamed = `xpecter-${key.slice(legacyPrefix.length)}`;
      // Never clobber a value already written under the new name: if
      // both exist, the new one is the more recent truth.
      if (value !== null && localStorage.getItem(renamed) === null) {
        localStorage.setItem(renamed, value);
      }
      localStorage.removeItem(key);
    }
  } catch {
    // Storage can throw outright (private mode, quota, blocked site
    // data). Losing preferences is bad, failing to start is worse.
  }
})();

type ThemeName = 'dark' | 'light';

const XTERM_THEMES: Record<ThemeName, Record<string, string>> = {
  dark: {
    background: '#1e1e1e', foreground: '#dddddd', cursor: '#dddddd',
    black: '#1e1e1e', red: '#e5484d', green: '#2ea043', yellow: '#d29922',
    blue: '#3178c6', magenta: '#bc7cf0', cyan: '#39c5cf', white: '#dddddd',
    brightBlack: '#666666', brightRed: '#ff6b6b', brightGreen: '#3fb950',
    brightYellow: '#e3b341', brightBlue: '#58a6ff', brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd', brightWhite: '#ffffff',
  },
  light: {
    background: '#ffffff', foreground: '#1e1e1e', cursor: '#1e1e1e',
    black: '#1e1e1e', red: '#cf3d3e', green: '#1f8a3d', yellow: '#a06800',
    blue: '#3178c6', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
    brightBlack: '#57606a', brightRed: '#e5484d', brightGreen: '#2ea043',
    brightYellow: '#d29922', brightBlue: '#4184e4', brightMagenta: '#a475f9',
    brightCyan: '#3192aa', brightWhite: '#1e1e1e',
  },
};

// SPE-61: curated terminal color-scheme presets, separate from the
// dark/light UI chrome toggle above. A full 16-color ANSI palette each,
// same shape as XTERM_THEMES. 'dark'/'light' here alias the existing UI
// themes so picking neither preserves old behavior exactly.
type ColorScheme = ThemeName | 'dracula' | 'nord' | 'solarized-dark' | 'solarized-light' | 'gruvbox-dark' | 'one-dark' | 'tokyo-night';

const TERMINAL_COLOR_SCHEMES: Record<ColorScheme, Record<string, string>> = {
  ...XTERM_THEMES,
  dracula: {
    background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2',
    black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c',
    blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
    brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94',
    brightYellow: '#ffffa5', brightBlue: '#d6acff', brightMagenta: '#ff92df',
    brightCyan: '#a4ffff', brightWhite: '#ffffff',
  },
  nord: {
    background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9',
    black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b',
    blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb', brightWhite: '#eceff4',
  },
  'solarized-dark': {
    background: '#002b36', foreground: '#839496', cursor: '#839496',
    black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900',
    blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75',
    brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
  },
  'solarized-light': {
    background: '#fdf6e3', foreground: '#657b83', cursor: '#657b83',
    black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900',
    blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75',
    brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
  },
  'gruvbox-dark': {
    background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2',
    black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921',
    blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
    brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26',
    brightYellow: '#fabd2f', brightBlue: '#83a598', brightMagenta: '#d3869b',
    brightCyan: '#8ec07c', brightWhite: '#ebdbb2',
  },
  'one-dark': {
    background: '#282c34', foreground: '#abb2bf', cursor: '#abb2bf',
    black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
    blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
    brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379',
    brightYellow: '#e5c07b', brightBlue: '#61afef', brightMagenta: '#c678dd',
    brightCyan: '#56b6c2', brightWhite: '#ffffff',
  },
  'tokyo-night': {
    background: '#16161e', foreground: '#c0caf5', cursor: '#c0caf5',
    black: '#15161e', red: '#f7768e', green: '#41a6b5', yellow: '#e0af68',
    blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
    brightBlack: '#414868', brightRed: '#ff899d', brightGreen: '#73daca',
    brightYellow: '#ff9e64', brightBlue: '#8db0ff', brightMagenta: '#c7a9ff',
    brightCyan: '#a4daff', brightWhite: '#c0caf5',
  },
};

// SPE-61: curated font list, not free text, so a user can't select a
// font that doesn't exist. Most of these are real bundled font files
// (imported above via @fontsource, actual .woff2s in the build output),
// guaranteed to render identically everywhere regardless of host OS.
// Menlo, Consolas, and Courier New are the exception: proprietary
// (Apple/Microsoft), can't be legally bundled, fall back to the OS's
// copy if present (Windows/Mac generally have them, stock Linux
// generally doesn't, so those 3 may look unchanged on Linux).
const FONT_OPTIONS: { value: string; stack: string }[] = [
  { value: 'menlo', stack: 'Menlo, Consolas, monospace' },
  { value: 'consolas', stack: 'Consolas, Menlo, monospace' },
  { value: 'cascadia', stack: '"Cascadia Code", Consolas, monospace' },
  { value: 'fira', stack: '"Fira Code", Consolas, monospace' },
  { value: 'jetbrains', stack: '"JetBrains Mono", Consolas, monospace' },
  { value: 'courier', stack: '"Courier New", Courier, monospace' },
  { value: 'ibmplex', stack: '"IBM Plex Mono", Consolas, monospace' },
  { value: 'sourcecodepro', stack: '"Source Code Pro", Consolas, monospace' },
  { value: 'inconsolata', stack: 'Inconsolata, Consolas, monospace' },
  { value: 'victor', stack: '"Victor Mono", Consolas, monospace' },
  { value: 'ubuntumono', stack: '"Ubuntu Mono", Consolas, monospace' },
];

function fontStack(fontId: string): string {
  return FONT_OPTIONS.find((f) => f.value === fontId)?.stack ?? FONT_OPTIONS[0].stack;
}

// SPE-103: custom themes rather than plain vs-dark/vs, so the editor's
// own chrome (gutter, current-line highlight, widgets) sits in
// Xpecter's palette instead of VS Code's inside a Xpecter window. The
// syntax colors themselves are inherited, there's no reason to
// re-invent those.
// Colours for the plain-text tokenizer registered further down, which
// reads a .txt or .log file with the same vocabulary the terminal
// highlighter uses. Kept in the same relationships as the terminal's
// palette (outcomes in green/red/amber, addresses violet, interfaces
// teal, log tags and URLs cyan, paths blue, timestamps grey) so a
// colour means the same thing whichever pane it is in, but picked
// against an editor background rather than a terminal one.
//
// Strings and numbers are deliberately absent: the base theme already
// colours those, and borrowing its answer keeps a log file looking like
// the rest of the editor rather than like a second application.
function textTokenRules(dark: boolean): monaco.editor.ITokenThemeRule[] {
  const palette = dark
    ? { good: '3fb950', bad: 'f85149', warn: 'd29922', iface: '2aa198', addr: 'd2a8ff', meta: '56d4dd', path: '79c0ff', time: '8b949e', config: '569cd6' }
    : { good: '1a7f37', bad: 'cf222e', warn: '9a6700', iface: '1b7c83', addr: '8250df', meta: '0e7490', path: '0550ae', time: '6e7781', config: '0000c0' };
  return Object.entries(palette).map(([token, foreground]) => ({ token: `${token}.text`, foreground }));
}

monaco.editor.defineTheme('xpecter-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: textTokenRules(true),
  colors: {
    'editor.background': '#1e1e1e',
    'editorGutter.background': '#1e1e1e',
    'editor.lineHighlightBackground': '#ffffff0a',
    'editorLineNumber.foreground': '#5a5a5a',
    'editorLineNumber.activeForeground': '#bbbbbb',
    'editorIndentGuide.background1': '#2d2d2d',
    'editorWidget.background': '#252525',
    'editorWidget.border': '#333333',
    'editorCursor.foreground': '#dddddd',
  },
});
monaco.editor.defineTheme('xpecter-light', {
  base: 'vs',
  inherit: true,
  rules: textTokenRules(false),
  colors: {
    'editor.background': '#ffffff',
    'editorGutter.background': '#ffffff',
    'editor.lineHighlightBackground': '#0000000a',
    'editorLineNumber.foreground': '#9a9a9a',
    'editorLineNumber.activeForeground': '#333333',
    'editorIndentGuide.background1': '#e4e4e4',
    'editorWidget.background': '#f3f3f3',
    'editorWidget.border': '#d0d0d0',
    'editorCursor.foreground': '#1e1e1e',
  },
});

// Wallpaper variants of the two above. Monaco paints its own background
// over anything behind it, so an image on the pane is invisible until
// the editor itself stops filling that area: these zero the alpha on
// the surfaces that would otherwise cover it. Separate themes rather
// than one theme edited in place, because Monaco's theme is global and
// swapping between two registered names is cheaper and less stateful
// than redefining a theme every time the wallpaper changes.
//
// The line highlight and indent guides keep a low alpha rather than
// going fully transparent: they are the two things that stop code
// becoming unreadable once there is a picture behind it.
function wallpaperTheme(base: 'vs-dark' | 'vs', ink: string): monaco.editor.IStandaloneThemeData {
  const dark = base === 'vs-dark';
  return {
    base,
    inherit: true,
    rules: textTokenRules(dark),
    colors: {
      'editor.background': '#00000000',
      'editorGutter.background': '#00000000',
      'minimap.background': '#00000000',
      'editorOverviewRuler.background': '#00000000',
      'editor.lineHighlightBackground': dark ? '#ffffff12' : '#00000010',
      'editorLineNumber.foreground': dark ? '#8a8a8a' : '#6a6a6a',
      'editorLineNumber.activeForeground': ink,
      'editorIndentGuide.background1': dark ? '#ffffff1a' : '#00000018',
      // Widgets stay opaque. A find box or an autocomplete list with a
      // picture showing through it is unreadable, and unlike the editor
      // surface there is nothing gained by seeing behind them.
      'editorWidget.background': dark ? '#252525' : '#f3f3f3',
      'editorWidget.border': dark ? '#333333' : '#d0d0d0',
      'editorSuggestWidget.background': dark ? '#252525' : '#f3f3f3',
      'editorCursor.foreground': ink,
    },
  };
}
monaco.editor.defineTheme('xpecter-dark-wallpaper', wallpaperTheme('vs-dark', '#ffffff'));
monaco.editor.defineTheme('xpecter-light-wallpaper', wallpaperTheme('vs', '#1e1e1e'));

const MONACO_THEMES: Record<ThemeName, string> = {
  dark: 'xpecter-dark',
  light: 'xpecter-light',
};

const MONACO_WALLPAPER_THEMES: Record<ThemeName, string> = {
  dark: 'xpecter-dark-wallpaper',
  light: 'xpecter-light-wallpaper',
};

// Which of the two sets is in force. Monaco's theme is global, so this
// is a single answer for every open pane, matching the setting itself.
function monacoTheme(name: ThemeName): string {
  return editorWallpaperActive() ? MONACO_WALLPAPER_THEMES[name] : MONACO_THEMES[name];
}

// --- Functional languages (SPE-107) ---
// Monaco bundles 78 languages. Of the functional family it ships
// Clojure, Elixir, F#, Scala, Scheme and Julia, and misses the rest, so
// the editor's old hand-written extension map had an `hs: 'haskell'`
// entry pointing at an id that was never registered: .hs files quietly
// fell back to plaintext, and the map looked like support without being
// any. These fill the gap, and because they go into the same registry
// Monaco's own languages live in, languageForPath and the Set Language
// picker pick them up with no special-casing.

type LanguageSpec = {
  id: string;
  extensions: string[];
  aliases: string[];
  configuration: monaco.languages.LanguageConfiguration;
  tokenizer: monaco.languages.IMonarchLanguage;
};

function registerLanguage(spec: LanguageSpec) {
  monaco.languages.register({ id: spec.id, extensions: spec.extensions, aliases: spec.aliases });
  monaco.languages.setLanguageConfiguration(spec.id, spec.configuration);
  monaco.languages.setMonarchTokensProvider(spec.id, spec.tokenizer);
}

const CLOSING_PAIRS = [
  { open: '{', close: '}' },
  { open: '[', close: ']' },
  { open: '(', close: ')' },
  { open: '"', close: '"' },
];

// Haskell, PureScript, Idris and Elm share a syntax down to the
// two-dash line comment that must not swallow an operator like -->, and
// the nesting {- -} block comment. One tokenizer, four keyword lists.
function haskellFamilyTokenizer(postfix: string, keywords: string[]): monaco.languages.IMonarchLanguage {
  return {
    defaultToken: '',
    tokenPostfix: postfix,
    keywords,
    // The reserved operators, which read as syntax rather than as a
    // function you could have defined yourself.
    operators: ['::', '->', '<-', '=>', '=', '|', '\\', '@', '~', '..', ':'],
    symbols: /[!#$%&*+./<=>?@\\^|\-~:]+/,
    // Numeric and \^X control escapes, plus the named ASCII ones (NUL,
    // ESC, DEL and friends) matched generically rather than enumerated:
    // getting that list subtly wrong is worse than matching it loosely.
    escapes: /\\(?:[abfnrtv\\"'0&]|x[0-9A-Fa-f]+|o[0-7]+|\d+|\^[A-Z@[\]\\^_]|[A-Z]{2,3})/,
    tokenizer: {
      root: [
        [/\{-#/, { token: 'metatag', next: '@pragma' }],
        [/\{-/, { token: 'comment', next: '@comment' }],
        // Two or more dashes start a comment only when what follows is
        // not another symbol character: --> and --| are operators.
        [/--+(?![!#$%&*+./<=>?@\\^|~:]).*$/, 'comment'],

        [/"/, { token: 'string.quote', next: '@string' }],
        [/'(?:[^\\']|@escapes)'/, 'string'],

        [/0[xX][0-9a-fA-F_]+/, 'number.hex'],
        [/0[oO][0-7_]+/, 'number.octal'],
        [/0[bB][01_]+/, 'number.binary'],
        [/\d+(\.\d+)?([eE][-+]?\d+)?/, 'number'],

        // Constructors, type names and module qualifiers are all the
        // capitalised half of the naming rule, and all read the same
        // way at a glance.
        [/[A-Z][\w']*/, 'type.identifier'],

        [/[a-z_][\w']*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],

        [/[()[\]{}]/, '@brackets'],
        [/[,;`]/, 'delimiter'],

        [/@symbols/, { cases: { '@operators': 'keyword.operator', '@default': 'operator' } }],

        [/[ \t\r\n]+/, ''],
      ],

      // These block comments nest, unlike C's.
      comment: [
        [/[^{-]+/, 'comment'],
        [/\{-/, 'comment', '@push'],
        [/-\}/, 'comment', '@pop'],
        [/[{-]/, 'comment'],
      ],

      pragma: [
        [/#-\}/, { token: 'metatag', next: '@pop' }],
        [/[^#]+/, 'metatag'],
        [/#/, 'metatag'],
      ],

      string: [
        [/[^\\"]+/, 'string'],
        [/@escapes/, 'string.escape'],
        [/\\./, 'string.escape.invalid'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  };
}

const HASKELL_CONFIGURATION: monaco.languages.LanguageConfiguration = {
  comments: { lineComment: '--', blockComment: ['{-', '-}'] },
  brackets: [['{', '}'], ['[', ']'], ['(', ')']],
  autoClosingPairs: CLOSING_PAIRS,
  surroundingPairs: [...CLOSING_PAIRS, { open: "'", close: "'" }],
};

registerLanguage({
  id: 'haskell',
  extensions: ['.hs', '.lhs', '.hs-boot'],
  aliases: ['Haskell', 'haskell'],
  configuration: HASKELL_CONFIGURATION,
  tokenizer: haskellFamilyTokenizer('.hs', [
    'case', 'class', 'data', 'default', 'deriving', 'do', 'else', 'family',
    'forall', 'foreign', 'hiding', 'if', 'import', 'in', 'infix', 'infixl',
    'infixr', 'instance', 'let', 'mdo', 'module', 'newtype', 'of', 'proc',
    'qualified', 'rec', 'then', 'type', 'where',
  ]),
});

// PureScript and Idris get their own ids rather than being folded into
// Haskell's extension list: the grammar is close enough to share, but
// the status bar saying "Haskell" over a .purs file would be a small
// lie, and the Set Language picker should offer them by name.
registerLanguage({
  id: 'purescript',
  extensions: ['.purs'],
  aliases: ['PureScript', 'purescript'],
  configuration: HASKELL_CONFIGURATION,
  tokenizer: haskellFamilyTokenizer('.purs', [
    'ado', 'case', 'class', 'data', 'derive', 'do', 'else', 'false', 'forall',
    'foreign', 'hiding', 'if', 'import', 'in', 'infix', 'infixl', 'infixr',
    'instance', 'let', 'module', 'newtype', 'of', 'then', 'true', 'type',
    'where',
  ]),
});

registerLanguage({
  id: 'idris',
  extensions: ['.idr', '.lidr'],
  aliases: ['Idris', 'idris'],
  configuration: HASKELL_CONFIGURATION,
  tokenizer: haskellFamilyTokenizer('.idr', [
    'auto', 'case', 'class', 'data', 'do', 'dsl', 'else', 'export', 'if',
    'implementation', 'implicit', 'import', 'impossible', 'in', 'infix',
    'infixl', 'infixr', 'instance', 'interface', 'let', 'module', 'mutual',
    'namespace', 'of', 'parameters', 'partial', 'postulate', 'private',
    'public', 'record', 'rewrite', 'then', 'total', 'using', 'where', 'with',
  ]),
});

registerLanguage({
  id: 'elm',
  extensions: ['.elm'],
  aliases: ['Elm', 'elm'],
  configuration: HASKELL_CONFIGURATION,
  tokenizer: haskellFamilyTokenizer('.elm', [
    'alias', 'as', 'case', 'effect', 'else', 'exposing', 'if', 'import', 'in',
    'let', 'module', 'of', 'port', 'then', 'type', 'where',
  ]),
});

// OCaml and Standard ML share the (* *) comment, which also nests, and
// the ' that is a character quote in one position and a type variable
// in another.
function mlFamilyTokenizer(postfix: string, keywords: string[]): monaco.languages.IMonarchLanguage {
  return {
    defaultToken: '',
    tokenPostfix: postfix,
    keywords,
    operators: ['->', '<-', '::', ':=', '|>', '@@', '=', '|', '&&', '||', '^'],
    symbols: /[=><!~?:&|+\-*/^%@.#]+/,
    escapes: /\\(?:[\\"'ntbr ]|\d{3}|x[0-9A-Fa-f]{2}|o[0-3][0-7]{2})/,
    tokenizer: {
      root: [
        [/\(\*/, { token: 'comment', next: '@comment' }],

        // Standard ML's character literal and tuple projection. OCaml
        // spells neither, and its own # (method call) falls through to
        // the symbol rule below.
        [/#"(?:[^\\"]|@escapes)*"/, 'string'],
        [/#\d+/, 'operator'],

        [/"/, { token: 'string.quote', next: '@string' }],
        // The character literal has to be tried before the type
        // variable, since 'a' and 'a differ only by the closing quote.
        [/'(?:[^\\']|@escapes)'/, 'string'],
        [/'[a-z_][\w']*/, 'type.identifier'],
        [/`[A-Z][\w']*/, 'type.identifier'],
        [/[A-Z][\w']*/, 'type.identifier'],

        [/0[xX][0-9a-fA-F_]+/, 'number.hex'],
        [/0[oO][0-7_]+/, 'number.octal'],
        [/0[bB][01_]+/, 'number.binary'],
        [/\d[\d_]*(\.[\d_]*)?([eE][-+]?\d+)?/, 'number'],

        [/[a-z_][\w']*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],

        [/[()[\]{}]/, '@brackets'],
        [/[;,]/, 'delimiter'],

        [/@symbols/, { cases: { '@operators': 'keyword.operator', '@default': 'operator' } }],

        [/[ \t\r\n]+/, ''],
      ],

      comment: [
        [/[^(*]+/, 'comment'],
        [/\(\*/, 'comment', '@push'],
        [/\*\)/, 'comment', '@pop'],
        [/[(*]/, 'comment'],
      ],

      string: [
        [/[^\\"]+/, 'string'],
        [/@escapes/, 'string.escape'],
        [/\\./, 'string.escape.invalid'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  };
}

const ML_CONFIGURATION: monaco.languages.LanguageConfiguration = {
  comments: { blockComment: ['(*', '*)'] },
  brackets: [['{', '}'], ['[', ']'], ['(', ')']],
  autoClosingPairs: CLOSING_PAIRS,
  surroundingPairs: CLOSING_PAIRS,
};

registerLanguage({
  id: 'ocaml',
  extensions: ['.ml', '.mli'],
  aliases: ['OCaml', 'ocaml'],
  configuration: ML_CONFIGURATION,
  tokenizer: mlFamilyTokenizer('.ml', [
    'and', 'as', 'assert', 'asr', 'begin', 'class', 'constraint', 'do',
    'done', 'downto', 'else', 'end', 'exception', 'external', 'false', 'for',
    'fun', 'function', 'functor', 'if', 'in', 'include', 'inherit',
    'initializer', 'land', 'lazy', 'let', 'lor', 'lsl', 'lsr', 'lxor',
    'match', 'method', 'mod', 'module', 'mutable', 'new', 'nonrec', 'object',
    'of', 'open', 'or', 'private', 'rec', 'sig', 'struct', 'then', 'to',
    'true', 'try', 'type', 'val', 'virtual', 'when', 'while', 'with',
  ]),
});

registerLanguage({
  id: 'sml',
  extensions: ['.sml', '.sig'],
  aliases: ['Standard ML', 'sml'],
  configuration: ML_CONFIGURATION,
  tokenizer: mlFamilyTokenizer('.sml', [
    'abstype', 'and', 'andalso', 'as', 'case', 'datatype', 'do', 'else',
    'end', 'eqtype', 'exception', 'false', 'fn', 'fun', 'functor', 'handle',
    'if', 'in', 'include', 'infix', 'infixr', 'let', 'local', 'nonfix', 'of',
    'op', 'open', 'orelse', 'raise', 'rec', 'sharing', 'sig', 'signature',
    'struct', 'structure', 'then', 'true', 'type', 'val', 'where', 'while',
    'with', 'withtype',
  ]),
});

registerLanguage({
  id: 'erlang',
  extensions: ['.erl', '.hrl', '.escript'],
  aliases: ['Erlang', 'erlang'],
  configuration: {
    comments: { lineComment: '%' },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: CLOSING_PAIRS,
    surroundingPairs: CLOSING_PAIRS,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.erl',
    keywords: [
      'after', 'and', 'andalso', 'band', 'begin', 'bnot', 'bor', 'bsl', 'bsr',
      'bxor', 'case', 'catch', 'cond', 'div', 'else', 'end', 'fun', 'if',
      'let', 'maybe', 'not', 'of', 'or', 'orelse', 'receive', 'rem', 'try',
      'when', 'xor',
    ],
    operators: [
      '->', '<-', '=>', ':=', '||', '|', '++', '--', '==', '/=', '=<', '>=',
      '=:=', '=/=', '!', '=', '::',
    ],
    symbols: /[=><!~?:&|+\-*/^%#]+/,
    escapes: /\\(?:[abdefnrstv\\"']|\^[A-Za-z]|x[0-9A-Fa-f]{2}|x\{[0-9A-Fa-f]+\}|\d{1,3})/,
    tokenizer: {
      root: [
        [/%.*$/, 'comment'],

        // Module attributes, spelled out rather than matched as
        // "minus then any atom": Monarch has no start-of-line anchor
        // mid-stream, and the loose version colours every binary minus
        // that happens to be followed by an atom.
        [/-\s*(?:author|behaviour|behavior|callback|compile|define|doc|else|endif|export_type|export|file|ifdef|ifndef|include_lib|include|import|moduledoc|module|on_load|opaque|optional_callbacks|record|spec|type|undef|vsn)\b/, 'keyword'],

        [/"/, { token: 'string.quote', next: '@string' }],
        // Quoted atoms, and the $c character literal.
        [/'[^'\\]*(?:\\.[^'\\]*)*'/, 'string'],
        [/\$(?:@escapes|.)/, 'string'],

        // Variables are the capitalised half of Erlang's naming rule,
        // and _ on its own is the one everybody writes most.
        [/[A-Z_][\w@]*/, 'variable'],

        [/\d+#[0-9a-zA-Z]+/, 'number'],
        [/\d+(\.\d+)?([eE][-+]?\d+)?/, 'number'],

        [/[a-z][\w@]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],

        [/[()[\]{}]/, '@brackets'],
        [/[;,.]/, 'delimiter'],

        [/@symbols/, { cases: { '@operators': 'keyword.operator', '@default': 'operator' } }],

        [/[ \t\r\n]+/, ''],
      ],

      string: [
        [/[^\\"]+/, 'string'],
        [/@escapes/, 'string.escape'],
        [/\\./, 'string.escape.invalid'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  },
});

registerLanguage({
  id: 'nix',
  extensions: ['.nix'],
  aliases: ['Nix', 'nix'],
  configuration: {
    comments: { lineComment: '#', blockComment: ['/*', '*/'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: CLOSING_PAIRS,
    surroundingPairs: CLOSING_PAIRS,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.nix',
    keywords: [
      'assert', 'builtins', 'else', 'false', 'if', 'import', 'in', 'inherit',
      'let', 'null', 'or', 'rec', 'then', 'true', 'with',
    ],
    operators: ['=', ':', '?', '//', '++', '->', '&&', '||', '!', '==', '!=', '<=', '>='],
    symbols: /[=><!~?:&|+\-*/@]+/,
    tokenizer: {
      root: [
        [/#.*$/, 'comment'],
        [/\/\*/, { token: 'comment', next: '@comment' }],

        // The indented string comes first: '' opens one, and would
        // otherwise read as an empty single-quoted nothing.
        [/''/, { token: 'string.quote', next: '@indentedString' }],
        [/"/, { token: 'string.quote', next: '@string' }],

        // <nixpkgs> lookups and literal paths, which are a real type in
        // this language rather than just strings that look like one.
        [/<[\w.+-]+(?:\/[\w.+-]+)*>/, 'string'],
        [/(?:\.{1,2}|~)?\/[\w.+-]+(?:\/[\w.+-]+)*/, 'string'],

        [/\d+(\.\d+)?/, 'number'],

        [/[a-zA-Z_][\w'-]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],

        [/[()[\]{}]/, '@brackets'],
        [/[;,.]/, 'delimiter'],

        [/@symbols/, { cases: { '@operators': 'keyword.operator', '@default': 'operator' } }],

        [/[ \t\r\n]+/, ''],
      ],

      comment: [
        [/[^/*]+/, 'comment'],
        [/\*\//, { token: 'comment', next: '@pop' }],
        [/[/*]/, 'comment'],
      ],

      string: [
        [/[^\\"$]+/, 'string'],
        [/\$\{/, { token: 'delimiter.bracket', next: '@interpolation' }],
        [/\\./, 'string.escape'],
        [/\$/, 'string'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],

      indentedString: [
        [/[^'$]+/, 'string'],
        [/\$\{/, { token: 'delimiter.bracket', next: '@interpolation' }],
        [/''\$/, 'string.escape'],
        [/''/, { token: 'string.quote', next: '@pop' }],
        [/['$]/, 'string'],
      ],

      // Interpolation is ordinary Nix again, so it borrows root's rules
      // and only has to know where it ends.
      interpolation: [
        [/\}/, { token: 'delimiter.bracket', next: '@pop' }],
        { include: '@root' },
      ],
    },
  },
});

registerLanguage({
  id: 'lisp',
  extensions: ['.lisp', '.cl', '.lsp', '.el', '.rkt'],
  aliases: ['Lisp', 'lisp', 'Common Lisp', 'Racket'],
  configuration: {
    comments: { lineComment: ';', blockComment: ['#|', '|#'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: CLOSING_PAIRS,
    surroundingPairs: CLOSING_PAIRS,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.lisp',
    keywords: [
      'and', 'begin', 'case', 'cond', 'declare', 'defconstant', 'defclass',
      'define', 'define-record-type', 'define-struct', 'define-syntax',
      'defgeneric', 'defmacro', 'defmethod', 'defpackage', 'defparameter',
      'defstruct', 'defun', 'defvar', 'delay', 'do', 'else', 'flet', 'if',
      'in-package', 'labels', 'lambda', 'let', 'let*', 'let-values', 'letrec',
      'loop', 'macrolet', 'multiple-value-bind', 'nil', 'not', 'or', 'progn',
      'quasiquote', 'quote', 'require', 'return', 'return-from', 'set!',
      'setf', 'setq', 'struct', 't', 'unless', 'unwind-protect', 'when',
    ],
    tokenizer: {
      root: [
        [/;.*$/, 'comment'],
        [/#\|/, { token: 'comment', next: '@blockComment' }],

        [/"/, { token: 'string.quote', next: '@string' }],
        // Character literals: #\a, #\newline.
        [/#\\(?:[a-zA-Z][a-zA-Z0-9-]*|.)/, 'string'],
        [/#[tf]\b/, 'keyword'],

        // Self-evaluating keywords, :like-this.
        [/:[\w+\-*/<>=!?.]+/, 'type.identifier'],

        [/[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/, 'number'],
        [/#[xX][0-9a-fA-F]+/, 'number.hex'],
        [/#[bB][01]+/, 'number.binary'],
        [/#[oO][0-7]+/, 'number.octal'],

        [/[()[\]]/, '@brackets'],
        [/['`,@]/, 'operator'],

        // Everything that is not whitespace, a bracket or a reader
        // character is a symbol, which is as close as this language
        // gets to an identifier rule.
        [/[^\s()[\]"';`,]+/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],

        [/[ \t\r\n]+/, ''],
      ],

      blockComment: [
        [/[^#|]+/, 'comment'],
        [/#\|/, 'comment', '@push'],
        [/\|#/, 'comment', '@pop'],
        [/[#|]/, 'comment'],
      ],

      string: [
        [/[^\\"]+/, 'string'],
        [/\\./, 'string.escape'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  },
});

registerLanguage({
  id: 'agda',
  extensions: ['.agda', '.lagda'],
  aliases: ['Agda', 'agda'],
  configuration: HASKELL_CONFIGURATION,
  tokenizer: haskellFamilyTokenizer('.agda', [
    'abstract', 'constructor', 'data', 'do', 'field', 'forall', 'hiding',
    'import', 'in', 'inductive', 'infix', 'infixl', 'infixr', 'instance',
    'let', 'macro', 'module', 'mutual', 'open', 'overlap', 'pattern',
    'postulate', 'primitive', 'private', 'public', 'quote', 'record',
    'renaming', 'rewrite', 'syntax', 'using', 'variable', 'where', 'with',
  ]),
});

// Lean is close to the Haskell family but not in it: the block comment
// is /- -/ rather than {- -}, the line comment has no operator
// exception to worry about, and tactic names are worth their own colour
// since a proof is mostly tactics.
registerLanguage({
  id: 'lean',
  extensions: ['.lean'],
  aliases: ['Lean', 'lean'],
  configuration: {
    comments: { lineComment: '--', blockComment: ['/-', '-/'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: CLOSING_PAIRS,
    surroundingPairs: CLOSING_PAIRS,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.lean',
    keywords: [
      'abbrev', 'attribute', 'axiom', 'by', 'calc', 'class', 'def',
      'deriving', 'do', 'else', 'end', 'example', 'exists', 'extends', 'for',
      'from', 'fun', 'have', 'if', 'import', 'in', 'inductive', 'infix',
      'infixl', 'infixr', 'instance', 'let', 'macro', 'macro_rules', 'match',
      'mutual', 'namespace', 'noncomputable', 'notation', 'opaque', 'open',
      'partial', 'postfix', 'prefix', 'private', 'protected', 'return',
      'section', 'set_option', 'show', 'structure', 'syntax', 'theorem',
      'then', 'this', 'universe', 'unsafe', 'variable', 'where', 'while',
      'with', 'lemma', 'obtain', 'suffices', 'sorry',
    ],
    // A proof body is mostly these, so they read better as their own
    // category than as undifferentiated identifiers.
    tactics: [
      'apply', 'assumption', 'cases', 'constructor', 'contradiction',
      'decide', 'exact', 'induction', 'intro', 'intros', 'linarith', 'omega',
      'refine', 'rfl', 'ring', 'rintro', 'rw', 'simp', 'simpa', 'split',
      'subst', 'trivial', 'unfold', 'use',
    ],
    typeKeywords: ['Prop', 'Sort', 'Type'],
    operators: [
      '=>', '->', '<-', ':=', '|', '=', '<|>', '>>=', '$', '::', '++', '..',
      '↦', '→', '←', '∀', '∃', '∧', '∨', '¬', '≠', '≤', '≥', '∘', '×',
    ],
    symbols: /[=><!~?:&|+\-*/^%@.↦→←∀∃∧∨¬≠≤≥∘×]+/,
    escapes: /\\(?:[abfnrtv\\"']|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})/,
    tokenizer: {
      root: [
        // The doc comment opens with the same two characters as the
        // ordinary one, so it has to be tried first.
        [/\/--/, { token: 'comment.doc', next: '@docComment' }],
        [/\/-/, { token: 'comment', next: '@comment' }],
        [/--.*$/, 'comment'],

        // Attributes: @[simp], @[inline].
        [/@\[/, { token: 'metatag', next: '@attribute' }],

        [/"/, { token: 'string.quote', next: '@string' }],
        [/'(?:[^\\']|@escapes)'/, 'string'],

        [/0[xX][0-9a-fA-F_]+/, 'number.hex'],
        [/0[bB][01_]+/, 'number.binary'],
        [/\d+(\.\d+)?([eE][-+]?\d+)?/, 'number'],

        // Anonymous constructors and other bracket-shaped notation.
        [/[⟨⟩]/, '@brackets'],

        [/[A-Z][\w'!?₀-₉]*/, {
          cases: { '@typeKeywords': 'keyword', '@default': 'type.identifier' },
        }],

        [/[a-zA-Z_][\w'!?₀-₉]*/, {
          cases: {
            '@keywords': 'keyword',
            '@tactics': 'keyword.control',
            '@default': 'identifier',
          },
        }],

        [/[()[\]{}]/, '@brackets'],
        [/[,;]/, 'delimiter'],

        [/@symbols/, { cases: { '@operators': 'keyword.operator', '@default': 'operator' } }],

        [/[ \t\r\n]+/, ''],
      ],

      // Lean's block comments nest, so the doc variant closes through
      // the same counter the ordinary one uses.
      comment: [
        [/[^/-]+/, 'comment'],
        [/\/-/, 'comment', '@push'],
        [/-\//, 'comment', '@pop'],
        [/[/-]/, 'comment'],
      ],

      docComment: [
        [/[^/-]+/, 'comment.doc'],
        [/\/-/, 'comment.doc', '@push'],
        [/-\//, 'comment.doc', '@pop'],
        [/[/-]/, 'comment.doc'],
      ],

      attribute: [
        [/\]/, { token: 'metatag', next: '@pop' }],
        [/[^\]]+/, 'metatag'],
      ],

      string: [
        [/[^\\"]+/, 'string'],
        [/@escapes/, 'string.escape'],
        [/\\./, 'string.escape.invalid'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  },
});

// --- Skald (SPE-120) ---
// A local DSL for switch configuration, so nothing ships with it and
// there is no upstream grammar to borrow. Every keyword below is one
// the parser actually accepts: they came from the `symbol` and `string`
// literals in haskell-dsl/src/Parser.hs rather than from the example
// files, so a keyword the language has but no example uses still
// highlights.

// The nine resource blocks a document is built from, and the three
// words that say how one of them meets the device. They are the
// skeleton you scan for when reading a policy, so they read differently
// from the settings inside them.
const SKALD_BLOCKS = [
  'interface', 'management', 'policy', 'port-mode', 'root-eligibility',
  'stp-guard', 'system', 'users', 'vlan-database',
  'augment', 'replace', 'within',
];

// Everything else the grammar names: statement heads, the settings they
// carry, and the bare flags that are a whole statement on their own.
const SKALD_SETTINGS = [
  'access', 'alerts', 'all', 'any-port', 'archive', 'attempts',
  'block-for', 'bpduguard', 'buffered', 'candidate', 'client', 'console',
  'contact', 'critical', 'debugging', 'delay', 'description',
  'domain-name', 'emergencies', 'enable-secret', 'env', 'errors',
  'exec-timeout', 'facility', 'from', 'guard', 'host', 'hostname',
  'http', 'https', 'informational', 'line', 'location', 'log-config',
  'log-on-failure', 'log-on-success', 'logging-synchronous', 'login',
  'loop', 'name', 'native', 'negotiable', 'never', 'no-bpduguard',
  'no-description', 'no-http', 'no-https', 'no-logging-synchronous',
  'no-pad', 'no-password-encryption', 'no-portfast',
  'no-timestamps-datetime', 'none', 'nonegotiable', 'notifications',
  'off', 'origin-id', 'pad', 'password-encryption', 'port', 'portfast',
  'privilege', 'root', 'secret', 'server', 'session-timeout', 'shutdown',
  'size', 'snmp', 'ssh', 'static-arp', 'syslog', 'telnet', 'timeout',
  'timestamps-datetime', 'transparent', 'transport-input',
  'transport-output', 'trunk', 'up', 'user', 'vlan', 'vlans', 'vtp',
  'vty', 'warnings',
];

registerLanguage({
  id: 'skald',
  extensions: ['.skald'],
  aliases: ['Skald', 'skald'],
  configuration: {
    // Line comments only, and no bracket but the brace: the language
    // has no block comment, and no list or call syntax to pair up.
    comments: { lineComment: '--' },
    brackets: [['{', '}']],
    autoClosingPairs: [{ open: '{', close: '}' }, { open: '"', close: '"' }],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '"', close: '"' }],
    // Hyphens and slashes are inside words here rather than between
    // them: no-portfast is one keyword and gi1/0/1 is one port. Monaco's
    // default pattern splits both, so double-click and word-wise motion
    // would select fragments that mean nothing on their own.
    wordPattern: /[A-Za-z0-9_][-A-Za-z0-9_/]*/,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.skald',
    blocks: SKALD_BLOCKS,
    settings: SKALD_SETTINGS,
    tokenizer: {
      root: [
        // These three take the rest of the line VERBATIM, so a '--' in
        // one is data rather than a comment, and quotes are part of the
        // value rather than delimiters around it. Parser.hs is explicit
        // about why: IOS stores a description exactly as typed, and a
        // quote-delimited literal would round-trip half of a real
        // switch's descriptions wrongly. Ahead of the comment rule so
        // the text keeps its colour all the way to end of line.
        [/(description|location|contact)([ \t]+)([^\n]*)/, ['type', '', 'string']],

        [/--.*$/, 'comment'],
        [/"/, { token: 'string.quote', next: '@string' }],

        // Addresses before numbers, or an IP tokenises as four separate
        // ones with stray dots left between them.
        [/[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5}/, 'number.hex'],
        [/\d{1,3}(?:\.\d{1,3}){3}/, 'number.float'],

        // Ports, spelled the way IOS spells them, in the range forms the
        // parser accepts: gi1/0/1, te1/0/1-2, gi1/0/2-gi1/0/8. They are
        // the subject of most statements in the language, so they read
        // as their own thing rather than as identifiers.
        [/[A-Za-z]+\d+(?:\/\d+)+(?:-(?:[A-Za-z]+\d+(?:\/\d+)+|\d+))?/, 'variable'],

        // A VLAN or line range is one value: within 10-30, line vty 0-15.
        [/\d+(?:-\d+)?/, 'number'],

        [/[{}]/, '@brackets'],
        [/->/, 'operator'],
        [/,/, 'delimiter'],

        // Hyphens are word characters here: root-eligibility is one
        // keyword, and no-portfast is not a negated portfast.
        [/[A-Za-z_][\w-]*/, {
          cases: { '@blocks': 'keyword', '@settings': 'type', '@default': 'identifier' },
        }],

        [/[ \t\r\n]+/, ''],
      ],

      // No escape sequences: a quoted value is bytes on their way to a
      // switch, and the parser reads it exactly as written.
      string: [
        [/[^"]+/, 'string'],
        [/"/, { token: 'string.quote', next: '@pop' }],
      ],
    },
  },
});

type MonacoWorkerEnvironment = {
  getWorker: (_moduleId: string, label: string) => Worker;
};

(globalThis as typeof globalThis & { MonacoEnvironment: MonacoWorkerEnvironment }).MonacoEnvironment = {
  getWorker(_moduleId, label) {
    if (label === 'json') return new JsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    return new EditorWorker();
  },
};

// In-memory copy of backend-persisted settings.json (SPE-61), loaded
// once at startup via App.GetSettings(). Deliberately not localStorage,
// matches the file-on-disk decision made for the wallpaper image itself.
let appSettings: Settings = {};

function currentColorScheme(): ColorScheme {
  const s = appSettings.colorScheme;
  if (s && s in TERMINAL_COLOR_SCHEMES) return s as ColorScheme;
  return currentTheme();
}

function wallpaperActive(): boolean {
  return !!appSettings.wallpaperPath;
}

// Wallpaper mode uses xterm's canvas renderer, whose transparent theme can
// reveal the CSS image. WebGL owns an opaque canvas clear on WebView2, so it
// remains reserved for sessions without wallpaper rather than fighting the
// browser compositor.
function activeXtermTheme(): Record<string, string> {
  const base = TERMINAL_COLOR_SCHEMES[currentColorScheme()];
  if (!wallpaperActive()) return base;
  return { ...base, background: 'rgba(0, 0, 0, 0)' };
}

function refreshAllTerminalThemes() {
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (s.term) s.term.options.theme = activeXtermTheme();
    }
  }
}

function createWebglAddon(term: Terminal, onContextLoss?: () => void): WebglAddon | null {
  try {
    const webglAddon = new WebglAddon();
    webglAddon.onContextLoss(() => {
      webglAddon.dispose();
      onContextLoss?.();
    });
    term.loadAddon(webglAddon);
    return webglAddon;
  } catch (error) {
    console.warn('WebGL terminal renderer unavailable; using the default renderer.', error);
    return null;
  }
}

// SPE-77: zoom drives the same persisted appSettings.fontSize shown in
// Settings, not a separate temporary zoom layer, confirmed choice.
// Applies to every live tab (font size is global, not per-tab, same
// reasoning as refreshAllTerminalThemes above), refitting and notifying
// the backend of the new terminal size for each, mirroring what
// refitActiveTerminal does for a single tab.
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 32;
const FONT_SIZE_DEFAULT = 13;

function applyFontSize(size: number) {
  const clamped = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(size)));
  appSettings.fontSize = clamped;
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (!s.term || !s.fitAddon) continue;
      s.term.options.fontSize = clamped;
      syncSessionSize(s);
    }
  }
  // SPE-78: editors share the same font size setting as the terminal,
  // confirmed choice, not an independent editor-specific size.
  updateAllEditors({ fontSize: clamped });
  const fontSizeSelect = document.getElementById('font-size-select') as HTMLSelectElement;
  fontSizeSelect.value = String(clamped);
  persistSettings();
}

// SPE-127: the terminal is 80 columns wide. Always, whatever the window
// is doing.
//
// Deriving the column count from the pane is what every modern terminal
// does, and it is what made this one unusable on network gear. The
// column count decides two separate things, and following the window
// breaks both:
//
//   - What the remote lays its output out for. A FortiGate told it has
//     ~120 columns prints a table that needs ~170 and wraps every row
//     into a ragged pair; told 80 it prints a narrower table that fits.
//     There is a whole band of widths where its output cannot fit the
//     width it was given, and a window dragged to any size lands in it.
//   - How xterm draws what it already has. Changing the column count
//     reflows the entire buffer (Buffer._reflow runs whenever cols
//     differ, with no option to stop it), so every resize and every
//     zoom re-wrapped output that was already on screen and correct.
//
// 200 because this FortiGate's widest table runs to about 170
// characters and this clears it, so the whole thing lands on screen
// with nothing lost. Wider than most windows, which is fine: the pane
// scrolls sideways (see .pane-term-host). A grid wider than the view
// costs a scrollbar; a grid narrower than the output costs the columns
// past the edge, permanently, because of the wrap mode below.
//
// Rows still follow the pane: the row count reflows nothing, and
// pinning it would either waste the bottom of a tall window or walk the
// prompt off the bottom of a short one.
const TERMINAL_COLS = 200;

// How far back a terminal remembers. xterm.js defaults to 1000 lines,
// which is roughly four screenfuls on a tall window: a `show tech`, a
// package upgrade or a verbose build scrolls straight past it, and by
// the time you reach for the top of it the top is gone. 10,000 is the
// default here instead, and the ceiling is offered in Settings for the
// people who genuinely need to page back through a long capture.
//
// This is not free, and the cost is why it is a setting rather than
// simply a bigger number: xterm holds every retained line in memory, per
// terminal, for as long as the session is open, so a window full of
// panes at 100,000 lines is paying for all of them at once.
const SCROLLBACK_DEFAULT = 10000;
const SCROLLBACK_OPTIONS = [1000, 5000, 10000, 25000, 50000, 100000];

function activeScrollback(): number {
  const saved = appSettings.scrollbackLines;
  return saved && saved > 0 ? saved : SCROLLBACK_DEFAULT;
}

// Applies to every live terminal, not just the focused one: scrollback
// is a global preference like the font and the colour scheme, and a
// setting that only took effect on the next session opened would look
// like it had not taken effect at all.
//
// Lowering it discards what is already above the new limit, which is
// xterm's own behaviour on the option and the honest one: the lines are
// gone, and pretending otherwise until the next write would be worse.
function applyScrollback(lines: number) {
  appSettings.scrollbackLines = lines;
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (s.term) s.term.options.scrollback = lines;
    }
  }
  persistSettings();
}

// SPE-132: auto-wrap (DECAWM), decided per session kind, because the two kinds
// want opposite things.
//
// A remote device session clips. Its output is tables, and a row that
// folds onto a second line takes every column out of alignment with the
// rows around it, which is what made a FortiGate's lease list
// unreadable. Clipping keeps one row per row.
//
// A local shell wraps, and must. The shell is told the PTY is this wide
// and does its own arithmetic on that: cmd.exe echoing a pasted
// 400-character command counts on the terminal moving to the next row
// at column 200, and when it doesn't, every cursor position after that
// is wrong. The line piles into the last cell, the redraw lands in the
// middle of the screen, and the prompt repeats down the pane. That is
// what turning this off globally did.
//
// The same hazard exists on the remote side, just far out of the way:
// typing or pasting a single line longer than 200 characters into a
// device session will misrender the same way, and needs a redraw to
// recover. 200 is long for a device CLI, and the tables this is here
// for are nowhere near it, so it is the better trade of the two.
const DECAWM_ON = '\x1b[?7h';
const DECAWM_OFF = '\x1b[?7l';

function applyWrapMode(session: Session) {
  session.term?.write(session.mode === 'local' ? DECAWM_ON : DECAWM_OFF);
}

// The one place a terminal's dimensions are decided. Returns null while
// the pane is still unmeasurable, which callers treat as "not yet".
//
// One measurement is enough only because of how the pane is built: the
// box FitAddon measures carries neither the padding nor the horizontal
// scrollbar, so what it reports is what is actually free. See
// .pane-term-host. Re-measuring here cannot substitute for that - the
// resize that brings the scrollbar in does not lay out until the next
// frame, so a second pass in the same tick reads the same number.
function sizeTerminal(session: Session): { cols: number; rows: number } | null {
  if (!session.term || !session.fitAddon) return null;
  // proposeDimensions only for its rows, and because it is also the
  // signal that xterm has measured its cell size at all: it returns
  // undefined until then, and a resize before that would be based on
  // nothing.
  const proposed = session.fitAddon.proposeDimensions();
  if (!proposed || proposed.rows <= 0) return null;
  if (session.term.cols !== TERMINAL_COLS || session.term.rows !== proposed.rows) {
    session.term.resize(TERMINAL_COLS, proposed.rows);
    // Re-asserted rather than set once: a remote program is free to
    // change the mode itself, readline among them.
    applyWrapMode(session);
  }
  return { cols: session.term.cols, rows: session.term.rows };
}

function zoomBy(delta: number) {
  applyFontSize((appSettings.fontSize || FONT_SIZE_DEFAULT) + delta);
}

// SPE-125: refuse the webview's page zoom. Ctrl+wheel (and the trackpad
// pinch that arrives as the same event) scales the entire app, not the
// terminal, and it is far too easy to trigger while scrolling scrollback
// with a modifier still held. main.go turns the same thing off at the
// WebView2 level, which is the real fix but only covers Windows; this
// covers the Linux and macOS builds too, and is the only half of the
// pair that a `wails dev` browser tab ever sees.
// Deliberately not repurposed to change font size: zoomBy above is on
// Ctrl+= / Ctrl+- / Ctrl+0 for that, and a wheel that silently resizes
// text is the surprise this is here to remove.
// passive: false because a passive listener is forbidden to
// preventDefault; capture so it lands before anything downstream.
// SPE-127: and having refused it, do the thing people actually reach for
// the gesture to do, the same as Ctrl+= / Ctrl+- and the same as
// MobaXterm: resize the text. stopPropagation as well as preventDefault,
// so the wheel doesn't also scroll the scrollback out from under what is
// being read while zooming.
// deltaY is normalised because a wheel reports pixels, lines or pages
// depending on the device, and a line-mode wheel reports about 3 per
// notch: without this a mouse in line mode would never reach a step.
// A viewer surface — a PDF, an image, a rendered note — has a zoom of
// its own and is left to handle the gesture itself; this listener is
// capture-phase, so without the check it would swallow the wheel before
// the viewer's listener ever ran and resize the terminal font instead.
let ctrlWheelDelta = 0;
window.addEventListener('wheel', (event) => {
  if (!event.ctrlKey) return;
  if ((event.target as HTMLElement | null)?.closest?.('[data-zoom-surface]')) return;
  event.preventDefault();
  event.stopPropagation();
  const perUnit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
  ctrlWheelDelta += event.deltaY * perUnit;
  const steps = Math.trunc(ctrlWheelDelta / 100);
  if (steps === 0) return;
  ctrlWheelDelta -= steps * 100;
  zoomBy(-steps);
}, { passive: false, capture: true });

function applyColorScheme(name: ColorScheme) {
  appSettings.colorScheme = name;
  persistSettings();
  refreshAllTerminalThemes();
}

function applyFont(fontId: string) {
  appSettings.fontFamily = fontId;
  persistSettings();
  const stack = fontStack(fontId);
  // SPE-61 originally only touched the terminal itself; the picker
  // should also cover the rest of the app chrome (sidebar, menus, tab
  // bar), otherwise the terminal font visibly doesn't match everything
  // around it.
  document.body.style.fontFamily = stack;
  // Every pane, not just each tab's primary terminal: a split's other
  // panes kept the old face and were then re-measured with its metrics.
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (s.term) s.term.options.fontFamily = stack;
    }
  }
  // SPE-103: editor sessions share the terminal's coding font, the same
  // reasoning as the shared font size.
  updateAllEditors({ fontFamily: stack });
  refitActiveTerminal();
}

// Renders the wallpaper on each terminal's fixed host rather than the
// scrollable .xterm-viewport. The viewport's scroll height changes when
// the font size changes, which makes background-size: cover recompute its
// scale and center position. The host stays fixed while terminal content
// resizes, so the image remains visually anchored.
function wallpaperBackgroundImage(): string {
  if (!appSettings.wallpaperDataUrl) return '';
  const opacity = appSettings.wallpaperOpacity ?? 0.15;
  const dim = 1 - opacity;
  return `linear-gradient(rgba(0,0,0,${dim}), rgba(0,0,0,${dim})), url("${appSettings.wallpaperDataUrl}")`;
}

// SPE-127: the still box behind a terminal, the one that doesn't move
// when the text is scrolled sideways. Everything anchored to a pane
// rather than to the text hangs off this.
function termFrameOf(session: Session): HTMLElement | null {
  // By class rather than by counting parents: there is a scroll layer
  // between the host and the frame now, and anything anchored to the
  // pane would otherwise silently attach to that instead.
  return (session.term?.element?.closest('.pane-term-frame') as HTMLElement | null) ?? null;
}

function applyWallpaperToSession(session: Session) {
  if (!session.term?.element) return;
  const termHost = termFrameOf(session);
  const viewport = session.term.element.querySelector('.xterm-viewport') as HTMLElement | null;
  const screen = session.term.element.querySelector('.xterm-screen') as HTMLElement | null;
  if (!termHost || !viewport) return;
  const bg = wallpaperBackgroundImage();
  if (bg) {
    termHost.style.backgroundImage = bg;
    termHost.style.backgroundSize = '100% 100%';
    termHost.style.backgroundPosition = '0 0';
    viewport.style.backgroundImage = '';
  } else {
    termHost.style.backgroundImage = '';
    viewport.style.backgroundImage = '';
  }
  viewport.style.backgroundColor = 'transparent';
  if (screen) screen.style.backgroundColor = 'transparent';
  session.term.element.style.backgroundColor = 'transparent';
}

function applyRendererMode(session: Session) {
  if (!session.term) return;
  const shouldUseWebgl = !wallpaperActive();
  if (shouldUseWebgl && !session.webglAddon) {
    session.webglAddon = createSessionWebglAddon(session);
  } else if (!shouldUseWebgl && session.webglAddon) {
    session.webglAddon.dispose();
    session.webglAddon = null;
  }
}

function createSessionWebglAddon(session: Session): WebglAddon | null {
  if (!session.term) return null;
  return createWebglAddon(session.term, () => {
    session.webglAddon = null;
    if (!wallpaperActive()) {
      window.setTimeout(() => {
        if (!wallpaperActive() && session.term && !session.webglAddon) {
          session.webglAddon = createSessionWebglAddon(session);
        }
      }, 250);
    }
  });
}

function applyWallpaperVisual() {
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      applyRendererMode(s);
      applyWallpaperToSession(s);
    }
  }
  document.getElementById('wallpaper-opacity-row')!.style.display = appSettings.wallpaperPath ? 'flex' : 'none';
  document.getElementById('wallpaper-clear-row')!.style.display = appSettings.wallpaperPath ? 'flex' : 'none';
  refreshAllTerminalThemes();
}

// --- Editor wallpaper ---
//
// Deliberately its own image and its own opacity rather than a reuse of
// the terminal's: see the Settings struct. The mechanics differ too.
// A terminal is transparent by construction and the image goes on the
// pane behind it; Monaco paints an opaque background of its own, so the
// image goes on .editor-body and the theme has to stop covering it.

function editorWallpaperActive(): boolean {
  return !!appSettings.editorWallpaperPath;
}

function editorWallpaperBackgroundImage(): string {
  if (!appSettings.editorWallpaperDataUrl) return '';
  const opacity = appSettings.editorWallpaperOpacity ?? 0.15;
  const dim = 1 - opacity;
  return `linear-gradient(rgba(0,0,0,${dim}), rgba(0,0,0,${dim})), url("${appSettings.editorWallpaperDataUrl}")`;
}

function applyEditorWallpaperToPane(pane: EditorPane) {
  const body = pane.root.querySelector('.editor-body') as HTMLElement | null;
  if (!body) return;
  const bg = editorWallpaperBackgroundImage();
  body.style.backgroundImage = bg;
  // 100% 100% rather than cover, matching the terminal: the box is
  // fixed while the buffer scrolls inside it, so the image should not
  // rescale as content changes.
  body.style.backgroundSize = bg ? '100% 100%' : '';
  body.style.backgroundPosition = bg ? '0 0' : '';
  // The reading view paints its own opaque page over the body; with a
  // wallpaper set it goes transparent, the same way the wallpaper theme
  // uncovers the picture behind Monaco.
  pane.root.classList.toggle('has-editor-wallpaper', !!bg);
}

function applyEditorWallpaperVisual() {
  for (const pane of editorPanes.values()) applyEditorWallpaperToPane(pane);
  // Global, so one call covers every pane.
  monaco.editor.setTheme(monacoTheme(currentTheme()));
  document.getElementById('editor-wallpaper-opacity-row')!.style.display = editorWallpaperActive() ? 'flex' : 'none';
  document.getElementById('editor-wallpaper-clear-row')!.style.display = editorWallpaperActive() ? 'flex' : 'none';
}

async function setEditorWallpaper(path: string) {
  appSettings.editorWallpaperPath = path;
  appSettings.editorWallpaperDataUrl = await App.ReadImageFile(path);
  if (!appSettings.editorWallpaperOpacity) appSettings.editorWallpaperOpacity = 0.15;
  await persistSettings();
  applyEditorWallpaperVisual();
}

async function clearEditorWallpaper() {
  appSettings.editorWallpaperPath = '';
  appSettings.editorWallpaperDataUrl = undefined;
  await persistSettings();
  applyEditorWallpaperVisual();
}

async function setWallpaper(path: string) {
  appSettings.wallpaperPath = path;
  appSettings.wallpaperDataUrl = await App.ReadImageFile(path);
  if (!appSettings.wallpaperOpacity) appSettings.wallpaperOpacity = 0.15;
  await persistSettings();
  applyWallpaperVisual();
}

async function clearWallpaper() {
  appSettings.wallpaperPath = '';
  appSettings.wallpaperDataUrl = undefined;
  await persistSettings();
  applyWallpaperVisual();
}

async function loadSettingsAndApply() {
  appSettings = await App.GetSettings();
  if (appSettings.wallpaperPath) {
    try {
      appSettings.wallpaperDataUrl = await App.ReadImageFile(appSettings.wallpaperPath);
    } catch {
      // Wallpaper file moved/deleted since last launch, fall back to no
      // wallpaper rather than a broken image or a thrown error at startup.
      appSettings.wallpaperPath = '';
    }
  }
  if (appSettings.editorWallpaperPath) {
    try {
      appSettings.editorWallpaperDataUrl = await App.ReadImageFile(appSettings.editorWallpaperPath);
    } catch {
      // Same fallback as the terminal's: a file that has moved or been
      // deleted since last launch becomes no wallpaper, not a thrown
      // error during startup.
      appSettings.editorWallpaperPath = '';
    }
  }
  const colorSelect = document.getElementById('colorscheme-select') as HTMLSelectElement;
  colorSelect.value = appSettings.colorScheme || currentTheme();
  const fontSelectEl = document.getElementById('font-select') as HTMLSelectElement;
  fontSelectEl.value = appSettings.fontFamily || FONT_OPTIONS[0].value;
  const opacitySlider = document.getElementById('wallpaper-opacity') as HTMLInputElement;
  opacitySlider.value = String(Math.round((appSettings.wallpaperOpacity ?? 0.15) * 100));
  applyWallpaperVisual();
  const editorOpacitySlider = document.getElementById('editor-wallpaper-opacity') as HTMLInputElement;
  editorOpacitySlider.value = String(Math.round((appSettings.editorWallpaperOpacity ?? 0.15) * 100));
  applyEditorWallpaperVisual();

  const keepaliveToggle = document.getElementById('ssh-keepalive-toggle') as HTMLInputElement;
  keepaliveToggle.checked = !appSettings.sshKeepaliveDisabled;
  document.getElementById('session-log-clear-row')!.style.display = appSettings.sessionLogDirectory ? 'block' : 'none';

  const keepOpenToggle = document.getElementById('keep-open-last-tab-toggle') as HTMLInputElement;
  keepOpenToggle.checked = !!appSettings.keepOpenOnLastTab;

  (document.getElementById('password-store-toggle') as HTMLInputElement).checked = !!appSettings.passwordStoreEnabled;

  const initialSize = appSettings.fontSize || FONT_SIZE_DEFAULT;
  const fontSizeSelect = document.getElementById('font-size-select') as HTMLSelectElement;
  fontSizeSelect.value = String(initialSize);

  // Filled from SCROLLBACK_OPTIONS rather than written out in the
  // markup, unlike the font size list above it, so the sizes offered and
  // the sizes the code knows about cannot drift apart. A settings.json
  // carrying a size that isn't on the list (hand-edited, or written by a
  // later version) still applies; it just shows as the nearest option
  // rather than leaving the control blank.
  const scrollbackSelect = document.getElementById('scrollback-select') as HTMLSelectElement;
  if (scrollbackSelect.options.length === 0) {
    for (const lines of SCROLLBACK_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(lines);
      option.textContent = `${lines.toLocaleString()} lines`;
      scrollbackSelect.appendChild(option);
    }
  }
  const scrollback = activeScrollback();
  scrollbackSelect.value = String(
    SCROLLBACK_OPTIONS.includes(scrollback)
      ? scrollback
      : SCROLLBACK_OPTIONS.reduce((best, lines) =>
        Math.abs(lines - scrollback) < Math.abs(best - scrollback) ? lines : best),
  );
  // Terminals built before this async settings load resolved started on
  // the default, the same race the font size below is guarding against.
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (s.term) s.term.options.scrollback = scrollback;
    }
  }

  // In case a tab was created before this async load resolved (race:
  // GetSettings is an IPC round-trip), reapply font to whatever's live.
  // refreshAllTerminalThemes (called by applyWallpaperVisual above)
  // already handles color.
  const stack = fontStack(appSettings.fontFamily || FONT_OPTIONS[0].value);
  document.body.style.fontFamily = stack;
  // Same race-condition reasoning for font SIZE: an editor pane or a
  // terminal tab may already exist by the time this async settings load
  // resolves, if one was opened or connected fast enough.
  const savedFontSize = appSettings.fontSize || FONT_SIZE_DEFAULT;
  updateAllEditors({ fontSize: savedFontSize });
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (!s.term) continue;
      s.term.options.fontFamily = stack;
      s.term.options.fontSize = savedFontSize;
    }
  }
}

// Writes the settings to disk without the two wallpaper images. Those
// are held on appSettings as data: URLs for the CSS to use and are not
// part of what the backend keeps, so every zoom notch and font change
// was pushing several megabytes of them across the bridge to be
// discarded.
function persistSettings(): Promise<void> {
  const persisted: Settings = { ...appSettings };
  delete persisted.wallpaperDataUrl;
  delete persisted.editorWallpaperDataUrl;
  return App.SaveSettings(persisted);
}

function applyTheme(name: ThemeName) {
  document.documentElement.setAttribute('data-theme', name);
  localStorage.setItem('xpecter-theme', name);

  // Only follow the UI theme toggle for terminal ANSI colors when the
  // user hasn't explicitly picked a color-scheme preset (SPE-61);
  // once they have, dark/light and terminal colors are independent.
  if (!appSettings.colorScheme || appSettings.colorScheme === 'dark' || appSettings.colorScheme === 'light') {
    appSettings.colorScheme = name;
  }
  refreshAllTerminalThemes();

  // Monaco's theme is global rather than per-instance, so this covers
  // every open editor pane in one call. Via monacoTheme so switching
  // dark/light keeps the transparent variant when a wallpaper is set,
  // rather than dropping an opaque background back over the image.
  monaco.editor.setTheme(monacoTheme(name));
}

// SPE-126: xterm only measures its cell size once its element is really
// on screen, and it does that from an IntersectionObserver callback
// that lands after the current frame, not during it. Until then
// FitAddon.proposeDimensions() returns undefined, fit() is a no-op, and
// term.cols is still xterm's 80-column default. So anything that needs
// the true size - the PTY request that a remote formats a whole
// session's output to, or telling a live session how big its pane now
// is - has to wait for that measurement instead of reading whatever
// happens to be there the instant the pane is shown.
// Returns null if the pane never became measurable at all (still
// hidden, zero width), which callers treat as "don't claim to know".
async function measuredFit(session: Session, frames = 12): Promise<{ cols: number; rows: number } | null> {
  for (let attempt = 0; attempt < frames; attempt++) {
    const size = sizeTerminal(session);
    if (size) return size;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  return null;
}

// Fit one pane and tell its backend the size, as soon as the pane is
// genuinely measurable. Fire-and-forget, but the fit itself still
// happens synchronously on the first pass for a terminal that has
// already been measured, so switching between live tabs resizes in the
// same frame it always did.
function syncSessionSize(session: Session) {
  void measuredFit(session).then((size) => {
    if (!size || !session.backendId) return;
    if (session.mode === 'ssh') App.ResizeSSH(session.backendId, size.cols, size.rows);
    if (session.mode === 'local') App.ResizeLocalTerminal(session.backendId, size.cols, size.rows);
  });
}

function refitActiveTerminal() {
  // CSS class toggles (sidebar/editor collapse) don't fire a browser
  // resize event, so xterm.js never re-measures its container on its
  // own. Force it after any layout change that affects terminal width.
  requestAnimationFrame(() => {
    const tab = activeTabId ? tabs.get(activeTabId) : null;
    if (!tab) return;
    for (const s of allSessions(tab)) {
      if (!s.fitAddon || !s.term) continue;
      syncSessionSize(s);
      s.term.refresh(0, s.term.rows - 1);
    }
  });
}

function currentTheme(): ThemeName {
  const saved = localStorage.getItem('xpecter-theme');
  return saved === 'light' ? 'light' : 'dark';
}


const App = window.go.main.App;
const runtime = window.runtime;

// Fetched once and reused everywhere a platform check is needed
// (Tools menu, Clear Screen), rather than a fresh IPC round trip per
// use. Declared this early (right after the App binding) specifically
// so it's safe to reference from handlers defined earlier in this file
// too, a `let`/`const` referenced before its own declaration line has
// run throws a temporal-dead-zone error that silently halts all script
// execution after it, confirmed the hard way with a past bug in this
// same file (see the SPE-96 sidebar-position removal history).
const platformPromise = App.GetPlatform();

// The same answer without awaiting, for the handful of places that need
// it while building DOM and cannot be async. Resolved during startup,
// long before an editor pane exists to ask; anything that acts on it
// rather than merely draws with it awaits platformPromise instead.
let platformName = '';
platformPromise.then((name) => { platformName = name; });

// --- Tab model ---
// Each tab owns its own xterm.js Terminal + backend session (SSH session ID
// or local terminal ID). 'pending' tabs show the connect form instead of a
// live terminal, until Connect/StartLocalTerminal resolves them.

type TabMode = 'pending' | 'local' | 'ssh' | 'serial' | 'editor' | 'rdp' | 'vnc';
type TabStatus = 'connecting' | 'connected' | 'disconnected';

// SPE-92: Session describes everything a single live terminal needs.
// Both Tab (a tab's own primary session) and Pane (an additional split
// pane) satisfy this shape structurally, so functions that only need
// to read/write one live terminal's own state (writeToTerminal,
// showDisconnectPanel, setupCustomScrollbar, the paste guard, keyboard
// handling, reconnect, etc.) take a Session and work identically
// whether called for a whole tab or one split pane inside it. No
// existing single-pane logic is rewritten, only its parameter type is
// widened.
interface Session {
  id: string;
  mode: TabMode;
  backendId: string | null; // sessionId (ssh) or local terminal id
  label: string;
  status: TabStatus;
  term: Terminal | null;
  fitAddon: FitAddon | null;
  webglAddon: WebglAddon | null;
  disposeScrollbar: (() => void) | null;
  container: HTMLDivElement | null;
  // SPE-59: true while showing the "session stopped" panel after an
  // unexpected disconnect. Gates keyboard input away from the dead PTY
  // and routes R/S/Enter to the panel's actions instead.
  stopped: boolean;
  overlay: HTMLDivElement | null;
  // Set once a session connects; re-runs the same connect call to
  // power the panel's "R to restart session" action. null for local
  // shell tabs (out of scope for SPE-59, see ticket).
  reconnect: (() => void | Promise<void>) | null;
  // The Tab (in the `tabs` map) this session lives inside, itself for
  // a Tab's own primary session. Looked up fresh every time rather
  // than storing a pane index directly, since closing a sibling pane
  // shifts indices, a stored index would go stale.
  ownerTabId: string;
  // Output can split ANSI sequences or highlightable tokens across backend
  // events. Keep only that incomplete tail until the next chunk arrives.
  highlightCarry: string;
  // SPE-104: opens a second, independent terminal on the same target,
  // into whichever pane it's handed. null for a session that never
  // connected, for editors, and for serial, where the port can only be
  // opened once. Distinct from reconnect above, which re-dials this
  // same Session in place.
  duplicate: ((target: Pane) => Promise<void>) | null;
  // SPE-100: the saved SessionProfile this terminal was launched from,
  // null for ad-hoc connects that were never saved. Lets the sidebar
  // show which saved sessions are live right now and jump to the tab
  // already running one instead of opening a duplicate.
  sessionProfileId: string | null;
  // SPE-128: true from the moment a connect starts until it resolves,
  // either way. A connect is several seconds of awaiting the backend,
  // and for all of it this Session still looks 'pending' to
  // ensurePendingTab and not-yet-'connected' to the sidebar, so a
  // second click (or a repeated Enter in the password field, which
  // picker-ssh-fields turns into a Connect click) dialled a whole
  // second connection into this same Session: two terminals stacked in
  // the one pane, each half height, with the first backend session
  // orphaned behind the overwritten backendId. Guards the connect
  // entry points so only one dial per Session is ever in flight.
  connecting: boolean;
  // The search addon loaded into this terminal, and the find bar built
  // over it while one is open (Ctrl+Shift+F).
  searchAddon: SearchAddon | null;
  findBar: HTMLDivElement | null;
  // Output arrived, or the bell rang, while this session's tab was not
  // the one on screen. Shown on the tab until it is looked at.
  hasActivity: boolean;
  bellPending: boolean;
  // How this session was started, so the tab set can be reopened on
  // the next launch. Never carries a password. null until connected,
  // and always null for an editor, whose state is read off the pane.
  origin: PaneSpec | null;
  // The console controls of a serial session (line ending, local echo,
  // the DTR and RTS lines, hex view); null for every other kind.
  serial: SerialOptions | null;
}

// What the serial bar under a console's header drives.
interface SerialOptions {
  eol: 'CR' | 'LF' | 'CRLF';
  localEcho: boolean;
  dtr: boolean;
  rts: boolean;
  hex: boolean;
  hexOffset: number;
}

// A split pane alongside a tab's primary session. Same shape as
// Session, kept as its own name for clarity at call sites.
type Pane = Session;

type Layout = 'single' | '2v' | '2h' | '4';

interface Tab extends Session {
  // 'single' (default): behaves exactly as before this feature
  // existed, just this tab's own Session fields above, no extraPanes.
  // '2v'/'2h'/'4' show extraPanes alongside it in a fixed CSS grid.
  layout: Layout;
  extraPanes: Pane[];
  // 0 = the tab's own primary session; 1..extraPanes.length index into
  // extraPanes. Drives which session receives keyboard input/paste and
  // which pane shows a focus outline.
  focusedPaneIndex: number;
  // Wrapping grid element for every session's pane-wrapper, created
  // once a tab's first session starts connecting. A 1-cell grid looks
  // identical to a plain block container, so this exists even for
  // 'single' tabs, one uniform code path rather than two.
  paneGrid: HTMLDivElement | null;
  // SPE-105: where the split sits, as a fraction of the grid. One
  // vertical and one horizontal value covers every layout here: the
  // 2x2 grid splits its columns once and its rows once, so there are
  // never more than two of these to keep track of.
  splitX: number;
  splitY: number;
  isHome: boolean;
  // Typed input goes to every pane of the tab, not just the focused
  // one: the same command on four switches at once.
  broadcast: boolean;
}

const tabs = new Map<string, Tab>();

// --- Reopening what was open (see workspace.ts) ---
// Declared up here, ahead of the first tab render, because renderTabBar
// asks for a save on every change and runs during module evaluation.
let workspacePersistTimer: ReturnType<typeof setTimeout> | null = null;
// The previous launch's snapshot, until it has been reopened or
// declined. While it stands, an empty tab set does not overwrite it.
let pendingWorkspaceRestore: WorkspaceSnapshot | null = null;
let restoringWorkspace = false;

// Saved sessions by id, refreshed whenever the sidebar or Home lists
// them, so a live session can be asked about its profile's tags and
// forwards without another round trip.
let profilesById = new Map<string, SessionProfile>();
const tagStyles: TagStyles = parseTagStyles(localStorage.getItem(TAG_STYLES_STORAGE_KEY));
const customHighlightRules: CustomHighlightRule[] = parseCustomRules(localStorage.getItem(HIGHLIGHT_RULES_STORAGE_KEY));
let cursorStyleSetting: 'block' | 'underline' | 'bar' = (() => {
  const stored = localStorage.getItem('xpecter-cursor-style');
  return stored === 'underline' || stored === 'bar' ? stored : 'block';
})();
let cursorBlinkEnabled = localStorage.getItem('xpecter-cursor-blink') === 'on';
let followShellDirEnabled = localStorage.getItem('xpecter-follow-shell-dir') !== 'off';

function profileFor(session: Session): SessionProfile | undefined {
  return session.sessionProfileId ? profilesById.get(session.sessionProfileId) : undefined;
}

function isSessionGuarded(session: Session): boolean {
  return isGuarded(profileFor(session)?.tags, tagStyles);
}

function guardTagOf(session: Session): string {
  const tags = profileFor(session)?.tags ?? [];
  return tags.find((tag) => tagStyles[normaliseTag(tag)]?.guard) ?? 'guarded';
}
let activeTabId: string | null = null;
let tabCounter = 0;

function newTabId(): string {
  tabCounter += 1;
  return `tab-${tabCounter}`;
}

function createPendingTab(): Tab {
  const id = newTabId();
  const tab: Tab = {
    id,
    mode: 'pending',
    backendId: null,
    label: 'New Tab',
    status: 'disconnected',
    term: null,
    fitAddon: null,
    webglAddon: null,
    disposeScrollbar: null,
    container: null,
    stopped: false,
    overlay: null,
    reconnect: null,
    duplicate: null,
    ownerTabId: id,
    highlightCarry: '',
    sessionProfileId: null,
    connecting: false,
    searchAddon: null,
    findBar: null,
    hasActivity: false,
    bellPending: false,
    origin: null,
    serial: null,
    layout: 'single',
    extraPanes: [],
    focusedPaneIndex: 0,
    paneGrid: null,
    splitX: 0.5,
    splitY: 0.5,
    isHome: false,
    broadcast: false,
  };
  tabs.set(tab.id, tab);
  return tab;
}

function createHomeTab(): Tab {
  const tab = createPendingTab();
  tab.isHome = true;
  tab.label = 'Home';
  return tab;
}

// --- Pane helpers (SPE-92) ---

function allSessions(tab: Tab): Session[] {
  return [tab, ...tab.extraPanes];
}

function focusedSession(tab: Tab): Session {
  return tab.focusedPaneIndex === 0 ? tab : tab.extraPanes[tab.focusedPaneIndex - 1];
}

// 0 for the tab's own primary session, 1-based into extraPanes
// otherwise. Computed fresh every call rather than cached, see the
// ownerTabId comment on Session above.
function paneIndexOf(tab: Tab, session: Session): number {
  if (session === tab) return 0;
  return 1 + tab.extraPanes.indexOf(session as Pane);
}

// SPE-97: opt-in (defaults off), a numbered badge is a minor visual
// addition, not a safety/correctness feature, so it follows the
// opt-in convention rather than the default-on one.
let showTabNumbersEnabled = localStorage.getItem('xpecter-show-tab-numbers') === 'on';

// The tag colour a tab wears: that of the first of its sessions to have
// a styled tag.
function tabTagStyle(tab: Tab): { tag: string; style: { colour: string; guard: boolean } } | null {
  for (const session of allSessions(tab)) {
    const styled = tagStyleFor(profileFor(session)?.tags, tagStyles);
    if (styled) return styled;
  }
  return null;
}

// Ctrl+Tab and Ctrl+Shift+Tab walk the tabs; Ctrl+1 to Ctrl+9 jump to
// one, with 9 meaning the last, the way every browser reads it. Handled
// wherever the keystroke lands, since none of these mean anything to a
// shell or to Monaco.
function tabSwitchShortcut(e: KeyboardEvent): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  if (e.key === 'Tab') {
    switchTabByOffset(e.shiftKey ? -1 : 1);
    return true;
  }
  if (e.shiftKey) return false;
  const digit = Number(e.key);
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return false;
  switchToTabNumber(digit);
  return true;
}

function switchTabByOffset(delta: number) {
  const ids = Array.from(tabs.keys());
  if (ids.length < 2 || !activeTabId) return;
  const index = ids.indexOf(activeTabId);
  switchToTab(ids[(index + delta + ids.length) % ids.length]);
}

function switchToTabNumber(n: number) {
  const ids = Array.from(tabs.keys());
  if (ids.length === 0) return;
  const id = n === 9 ? ids[ids.length - 1] : ids[n - 1];
  if (id && id !== activeTabId) switchToTab(id);
}

function renderTabBar() {
  // Every change to the tab set passes through here, which makes it the
  // one place the tab set has to be remembered from.
  persistWorkspaceSoon();
  const bar = document.getElementById('tab-bar')!;
  bar.innerHTML = '';
  let tabIndex = 0;
  for (const tab of tabs.values()) {
    tabIndex++;
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === activeTabId ? ' active' : '');
    el.draggable = true;
    el.dataset.tabId = tab.id;
    el.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/xpecter-tab-id', tab.id);
      event.dataTransfer?.setData('text/plain', tab.id);
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      bar.querySelectorAll('.tab.drop-target').forEach((item) => item.classList.remove('drop-target'));
    });
    el.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (event) => {
      event.preventDefault();
      el.classList.remove('drop-target');
      const draggedId = event.dataTransfer?.getData('text/xpecter-tab-id') || event.dataTransfer?.getData('text/plain');
      if (draggedId && draggedId !== tab.id) reorderTabs(draggedId, tab.id);
    });
    el.onclick = () => switchToTab(tab.id);

    if (showTabNumbersEnabled) {
      const num = document.createElement('span');
      num.textContent = String(tabIndex);
      num.style.cssText = 'opacity:0.5;font-size:10px;margin-right:5px;';
      el.appendChild(num);
    }

    // SPE-99: Home has no connection to report, and a red
    // 'disconnected' dot on it reads as something being wrong with the
    // one tab that is always fine. SPE-103: an editor session has no
    // connection to report either, same reasoning.
    if (!tab.isHome && tab.mode !== 'editor') {
      const dot = document.createElement('span');
      dot.className = 'status-dot ' + tab.status;
      el.appendChild(dot);
    }

    const label = document.createElement('span');
      label.textContent = tab.isHome ? '⌂ Home' : tab.mode === 'editor' ? editorTabLabel(tab) : (tab.mode === 'local' ? '💻 ' : tab.mode === 'ssh' ? '🌐 ' : tab.mode === 'serial' ? '🔌 ' : tab.mode === 'rdp' ? '🪟 ' : tab.mode === 'vnc' ? '🖥 ' : '') + tab.label + editorDirtyMarker(tab);
    el.appendChild(label);

    const tagged = tabTagStyle(tab);
    if (tagged) {
      const pill = document.createElement('span');
      pill.className = 'tab-tag';
      pill.style.background = tagged.style.colour;
      pill.textContent = tagged.tag.toUpperCase();
      pill.title = `Tagged ${tagged.tag}`;
      el.appendChild(pill);
    }

    // Something happened in a tab that is not the one on screen: a
    // dot for output, a bell for the bell. Cleared by looking at it.
    if (tab.id !== activeTabId && allSessions(tab).some((s) => s.hasActivity || s.bellPending)) {
      const rang = allSessions(tab).some((s) => s.bellPending);
      const mark = document.createElement('span');
      mark.className = 'tab-activity' + (rang ? ' bell' : '');
      mark.textContent = rang ? '🔔' : '●';
      mark.title = rang ? 'The bell rang in this tab' : 'New output in this tab';
      el.appendChild(mark);
    }

      if (!tab.isHome) {
        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '✕';
        close.onclick = (e) => { e.stopPropagation(); closeTab(tab.id); };
        el.appendChild(close);
      }

    bar.appendChild(el);
  }

  const addBtn = document.createElement('div');
  addBtn.className = 'tab-add';
  addBtn.textContent = '+';
  addBtn.onclick = () => {
    const tab = createPendingTab();
    switchToTab(tab.id);
  };
  bar.appendChild(addBtn);

  // SPE-104: splitting only means something once the tab holds
  // something to split away from.
  const activeForSplit = activeTabId ? tabs.get(activeTabId) : null;
  document.getElementById('tab-split-btn')!.style.display =
    activeForSplit && !activeForSplit.isHome && activeForSplit.mode !== 'pending' ? 'flex' : 'none';

  syncSidebarLiveState();

  // SPE-92: reactive re-render of the active tab's pane headers
  // (label/status/focus), same "just re-render on every call" pattern
  // as the tab-row loop above.
  const active = activeTabId ? tabs.get(activeTabId) : null;
  if (active) {
    allSessions(active).forEach((s, i) => {
      const wrapper = s.container;
      if (!wrapper) return;
      const labelEl = wrapper.querySelector('.pane-header-label');
      if (labelEl) {
        labelEl.textContent = (s.mode === 'local' ? '💻 ' : s.mode === 'ssh' ? '🌐 ' : s.mode === 'serial' ? '🔌 ' : s.mode === 'rdp' ? '🪟 ' : s.mode === 'vnc' ? '🖥 ' : '') + s.label;
      }
      wrapper.classList.toggle('focused', active.layout !== 'single' && i === active.focusedPaneIndex);
    });
  }
}

// SPE-100: the sidebar's live dots and Running group have to track
// every connect and disconnect. renderTabBar already runs on all of
// those, but it also runs on tab switches, drags and pane focus
// changes, and renderSessionList costs two backend calls. So compare
// the set of live profile ids first and only re-render when it actually
// changed.
let lastLiveSignature = '';

function syncSidebarLiveState() {
  const signature = Array.from(liveSessionsByProfile().keys()).sort().join(',');
  if (signature === lastLiveSignature) return;
  lastLiveSignature = signature;
  renderSessionList();
}

function reorderTabs(draggedId: string, targetId: string) {
  const ordered = Array.from(tabs.values());
  const draggedIndex = ordered.findIndex((tab) => tab.id === draggedId);
  if (draggedIndex < 0 || !ordered.some((tab) => tab.id === targetId)) return;
  const [dragged] = ordered.splice(draggedIndex, 1);
  ordered.splice(ordered.findIndex((tab) => tab.id === targetId), 0, dragged);
  tabs.clear();
  for (const tab of ordered) tabs.set(tab.id, tab);
  renderTabBar();
}

function switchToTab(id: string) {
  activeTabId = id;
  const tab = tabs.get(id)!;

  // Hide every tab's pane grid, show only the active one (or the
  // connect form if this tab hasn't connected yet).
  document.querySelectorAll('.tab-pane-grid').forEach((el) => {
    (el as HTMLElement).style.display = 'none';
  });
  // SPE-99: Home renders its own surface now. #tab-landing stays the
  // small "No session yet" placeholder for ordinary un-connected tabs,
  // which is the only state that copy was ever true for.
  document.getElementById('tab-landing')!.style.display = !tab.isHome && tab.mode === 'pending' ? 'flex' : 'none';
  document.getElementById('home-view')!.style.display = tab.isHome ? 'flex' : 'none';
  // Set before the fit() calls below, which force a synchronous layout
  // read and so need #terminal's final display already applied.
  document.getElementById('terminal-pane')!.classList.toggle('home-active', tab.isHome);
  if (tab.isHome) renderHomeView().catch(() => {});

  if (tab.paneGrid) {
    tab.paneGrid.style.display = 'grid';
    for (const s of allSessions(tab)) {
      editorPanes.get(s.id)?.editor.layout();
      // SPE-126: was an inline fit() + Resize. A terminal being shown
      // for the very first time is not measurable yet in this frame, so
      // that sent the backend xterm's 80x24 default as if it were the
      // real size of the pane.
      syncSessionSize(s);
    }
  }

  const focused = focusedSession(tab);
  if (focused?.mode === 'ssh' && focused.backendId) {
    refreshFileList('.', focused.backendId);
  }
  // This tab's trees were not being watched while it was hidden, so
  // catch them up now rather than showing a stale listing until the
  // next tick.
  void runTreeWatchPass();

  // Looking at a tab answers whatever it had been trying to say.
  for (const s of allSessions(tab)) {
    s.hasActivity = false;
    s.bellPending = false;
  }
  renderTabBar();
  // So Ctrl+S works the moment you land on an editor tab, rather than
  // only after clicking into the buffer.
  focusPaneContents(tab);
}

// Shared backend-close + local cleanup for one Session, used by both
// closeTab (loops over every session in the tab) and closePane
// (closes just one split pane, leaving the tab and its other panes
// open).
async function closeSessionBackend(s: Session) {
  if (s.mode === 'editor') disposeEditorPane(s);
  // Each backend close is best-effort. A session whose connection had
  // already died answered CloseSSH with an error, and that used to
  // abort this function before any of the local teardown below ran:
  // the tab could not be closed at all. The backend is told once, and
  // what it says back does not decide whether the terminal goes away.
  const tellBackend = async (close: () => Promise<unknown>) => {
    try {
      await close();
    } catch (err) {
      console.warn('Closing the backend session failed', err);
    }
  };
  if (s.mode === 'ssh' && s.backendId) {
    // A forward is a listener tunnelled through this session; once the
    // session is gone it can only refuse connections, so it is torn
    // down with the session rather than left as a dead open port.
    await stopForwardsForSession(s.backendId);
    await tellBackend(() => App.CloseSSH(s.backendId!));
    runtime.EventsOff('ssh:data:' + s.backendId, 'ssh:closed:' + s.backendId, 'ssh:notice:' + s.backendId);
  }
  if (s.mode === 'local' && s.backendId) {
    await tellBackend(() => App.CloseLocalTerminal(s.backendId!));
    // Every other kind turns its listener off here; a local shell's was
    // left registered, holding the disposed terminal for the life of
    // the app and writing any trailing output into it.
    runtime.EventsOff('local:data:' + s.backendId);
  }
  if (s.mode === 'serial' && s.backendId) {
    await tellBackend(() => App.CloseSerial(s.backendId!));
    runtime.EventsOff('serial:data:' + s.backendId, 'serial:closed:' + s.backendId);
  }
  if (s.mode === 'rdp' && s.backendId) {
    // The pane is the session: closing it closes the Remote Desktop
    // window, the way closing a shell pane ends the shell. The
    // "still connected" confirmation on the way here is what stands
    // between a stray click and a desktop vanishing mid-task.
    await tellBackend(() => App.CloseRDP(s.backendId!));
    runtime.EventsOff('rdp:closed:' + s.backendId);
    sessionCards.delete(s);
  }
  if (s.mode === 'vnc' && s.backendId) {
    await tellBackend(() => App.CloseVNC(s.backendId!));
    runtime.EventsOff('vnc:closed:' + s.backendId);
    sessionCards.delete(s);
  }
  s.disposeScrollbar?.();
  s.disposeScrollbar = null;
  s.webglAddon?.dispose();
  s.webglAddon = null;
  s.overlay?.remove();
  s.term?.dispose();
  s.searchAddon = null;
  s.findBar = null;
  s.container?.remove();
}

async function closeTab(id: string) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (tab.isHome) return;

  // SPE-103: an editor pane has no connection to lose, it has unsaved
  // buffers instead. Asked about before the connection prompt below,
  // since either answer can still call the whole close off.
  for (const session of allSessions(tab)) {
    if (session.mode !== 'editor') continue;
    if (!(await confirmCloseEditorSession(session))) return;
  }

  // SPE-81: only prompt if something in this tab is genuinely live, not
  // the disconnect panel's own "exit tab" action, and not a
  // pending/never-connected tab, matching the ticket's own scope note.
  const anyConnected = allSessions(tab).some((s) => s.status === 'connected' && !s.stopped);
  if (anyConnected) {
    const what = tab.extraPanes.length > 0 ? 'One or more panes are' : 'The session is';
    const proceed = confirm(`Close this tab? ${what} still connected (${tab.label}).`);
    if (!proceed) return;
  }

  for (const s of allSessions(tab)) await closeSessionBackend(s);
  tab.paneGrid?.remove();
  tabs.delete(id);

  if (activeTabId === id) {
    const remaining = Array.from(tabs.keys());
    if (remaining.length > 0) {
      switchToTab(remaining[remaining.length - 1]);
    } else {
      const home = createHomeTab();
      switchToTab(home.id);
    }
  } else {
    renderTabBar();
  }
}

// SPE-92: closes one split pane, keeping the tab (and its other panes)
// open. paneIndex 0 always means the tab's own primary session, closing
// that closes the whole tab, same as closing any single-pane tab always
// has.
async function closePane(tab: Tab, paneIndex: number) {
  if (paneIndex === 0) {
    await closeTab(tab.id);
    return;
  }
  const pane = tab.extraPanes[paneIndex - 1];
  if (!pane) return;
  if (pane.mode === 'editor') {
    if (!(await confirmCloseEditorSession(pane))) return;
  } else if (pane.status === 'connected' && !pane.stopped) {
    const proceed = confirm(`Close this pane? The session is still connected (${pane.label}).`);
    if (!proceed) return;
  }
  await closeSessionBackend(pane);
  tab.extraPanes.splice(paneIndex - 1, 1);
  if (tab.extraPanes.length === 0) {
    tab.layout = 'single';
    // Nothing left to broadcast to; a later split starts quiet.
    setBroadcast(tab, false);
  }
  if (tab.focusedPaneIndex >= tab.extraPanes.length + 1) {
    tab.focusedPaneIndex = tab.extraPanes.length;
  }
  applyPaneGridLayout(tab);
  if (activeTabId === tab.id) switchToTab(tab.id);
  else renderTabBar();
}

// SPE-92: when set, the next New Session picker flow (SSH connect,
// local shell, or serial connect) targets this pane instead of the
// active tab's own primary session. Set by openSplitPanePicker, reset
// to null by openSessionPicker (the ordinary New-Session-from-menu
// flow), so a stale target can never leak into an unrelated later
// connect.
let pendingPaneTarget: Pane | null = null;

function createEmptyPane(tab: Tab): Pane {
  return {
    id: newTabId(),
    mode: 'pending',
    backendId: null,
    label: 'New Pane',
    status: 'disconnected',
    term: null,
    fitAddon: null,
    webglAddon: null,
    disposeScrollbar: null,
    container: null,
    stopped: false,
    overlay: null,
    reconnect: null,
    duplicate: null,
    ownerTabId: tab.id,
    highlightCarry: '',
    sessionProfileId: null,
    connecting: false,
    searchAddon: null,
    findBar: null,
    hasActivity: false,
    bellPending: false,
    origin: null,
    serial: null,
  };
}

function ensurePaneGrid(tab: Tab) {
  if (tab.paneGrid) return;
  const grid = document.createElement('div');
  grid.className = 'tab-pane-grid';
  grid.style.display = 'none'; // switchToTab shows it once this tab is active
  document.getElementById('terminal')!.appendChild(grid);
  tab.paneGrid = grid;
}

// SPE-105: a pane's wrapper is a focus target and a drop target for
// another pane being dragged onto it. Shared, because a wrapper gets
// built in three places (empty pane, terminal, editor) and only one of
// them existed when the mousedown handler was first written.
const PANE_DRAG_TYPE = 'text/xpecter-pane-id';

function preparePaneWrapper(wrapper: HTMLDivElement, session: Session, tab: Tab) {
  wrapper.addEventListener('mousedown', () => focusPane(tab, paneIndexOf(tab, session)));
  wrapper.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes(PANE_DRAG_TYPE)) return;
    // Stopped as well as prevented: a Monaco editor in this pane would
    // otherwise read the drag as text being dropped into the buffer.
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    wrapper.classList.add('drop-target');
  });
  wrapper.addEventListener('dragleave', () => wrapper.classList.remove('drop-target'));
  wrapper.addEventListener('drop', (event) => {
    if (!event.dataTransfer?.types.includes(PANE_DRAG_TYPE)) return;
    event.preventDefault();
    event.stopPropagation();
    wrapper.classList.remove('drop-target');
    const draggedId = event.dataTransfer.getData(PANE_DRAG_TYPE);
    if (draggedId && draggedId !== session.id) swapPanes(tab, draggedId, session.id);
  });
}

// Swaps two panes by reordering their wrappers in the grid, leaving
// every Session object where it is. Moving the objects instead would
// mean moving a Tab's own primary session out of the Tab, which it
// structurally cannot be: a Tab *is* its first session.
function swapPanes(tab: Tab, draggedId: string, targetId: string) {
  const grid = tab.paneGrid;
  const sessions = allSessions(tab);
  const dragged = sessions.find((s) => s.id === draggedId);
  const target = sessions.find((s) => s.id === targetId);
  if (!grid || !dragged?.container || !target?.container) return;
  const draggedNext = dragged.container.nextSibling;
  const targetNext = target.container.nextSibling;
  if (draggedNext === target.container) {
    grid.insertBefore(target.container, dragged.container);
  } else if (targetNext === dragged.container) {
    grid.insertBefore(dragged.container, target.container);
  } else {
    grid.insertBefore(dragged.container, targetNext);
    grid.insertBefore(target.container, draggedNext);
  }
  applyPaneGridLayout(tab);
}

// Panes in the order they actually appear on screen, which stops
// matching their index order the moment two of them are swapped.
function visualPaneOrder(tab: Tab): Session[] {
  const sessions = allSessions(tab);
  if (!tab.paneGrid) return sessions;
  return Array.from(tab.paneGrid.children)
    .map((child) => sessions.find((s) => s.container === child))
    .filter((s): s is Session => !!s);
}

function buildPaneHeader(session: Session, tab: Tab): HTMLDivElement {
  const header = document.createElement('div');
  header.className = 'pane-header';
  header.style.display = tab.layout === 'single' ? 'none' : 'flex';
  // SPE-105: the header is the grab handle for moving this pane
  // elsewhere in the grid. Deliberately the header and not the pane
  // body, which belongs to a live terminal or an editor and has its own
  // ideas about dragging.
  header.draggable = true;
  header.addEventListener('dragstart', (event) => {
    event.dataTransfer?.setData(PANE_DRAG_TYPE, session.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
    session.container?.classList.add('pane-dragging');
  });
  header.addEventListener('dragend', () => {
    session.container?.classList.remove('pane-dragging');
    tab.paneGrid?.querySelectorAll('.pane-wrapper.drop-target')
      .forEach((el) => el.classList.remove('drop-target'));
  });
  const labelEl = document.createElement('span');
  labelEl.className = 'pane-header-label';
  labelEl.textContent = session.label;
  header.appendChild(labelEl);
  // The colour of the session's first coloured tag, and its name, so a
  // pane on a prod box says so on the pane itself.
  const tagged = tagStyleFor(profileFor(session)?.tags, tagStyles);
  if (tagged) {
    header.classList.add('tagged');
    header.style.setProperty('--tag-colour', tagged.style.colour);
    const pill = document.createElement('span');
    pill.className = 'pane-tag';
    pill.style.background = tagged.style.colour;
    pill.textContent = tagged.tag.toUpperCase() + (tagged.style.guard ? ' ⚠' : '');
    pill.title = tagged.style.guard ? `Tagged ${tagged.tag}: pastes and snippets ask first` : `Tagged ${tagged.tag}`;
    header.appendChild(pill);
  }
  const broadcastEl = document.createElement('span');
  broadcastEl.className = 'pane-broadcast' + (tab.broadcast ? ' on' : '');
  broadcastEl.textContent = '⇶';
  broadcastEl.title = 'Send input to all panes in this tab';
  broadcastEl.onclick = (e) => {
    e.stopPropagation();
    toggleBroadcast(tab);
  };
  header.appendChild(broadcastEl);
  const closeEl = document.createElement('span');
  closeEl.className = 'pane-header-close';
  closeEl.textContent = '\u2715';
  closeEl.title = 'Close pane';
  closeEl.onclick = (e) => {
    e.stopPropagation();
    closePane(tab, paneIndexOf(tab, session));
  };
  header.appendChild(closeEl);
  return header;
}

// Empty placeholder for a freshly split pane: header + a "+ New
// Session" button, no live Terminal yet. createTerminalForSession
// reuses this same wrapper once a session is actually chosen, rather
// than creating a second one, so nothing needs tearing down.
function createPaneShell(pane: Pane, tab: Tab) {
  ensurePaneGrid(tab);
  const wrapper = document.createElement('div');
  wrapper.className = 'pane-wrapper';
  wrapper.appendChild(buildPaneHeader(pane, tab));

  const landing = document.createElement('div');
  landing.className = 'pane-landing';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pane-landing-btn';
  btn.textContent = '+ New Session';
  btn.onclick = () => openSplitPanePicker(pane);
  landing.appendChild(btn);
  wrapper.appendChild(landing);

  // No term-host here: this pane has no live session yet, and a
  // term-host with flex:1 would otherwise compete with the landing
  // placeholder above (both flex:1, both visible at once) for the same
  // space. createTerminalForSession creates the real term-host once a
  // session is actually chosen, removing this landing div then.
  preparePaneWrapper(wrapper, pane, tab);
  tab.paneGrid!.appendChild(wrapper);
  pane.container = wrapper;
}

function focusPane(tab: Tab, paneIndex: number) {
  const changed = tab.focusedPaneIndex !== paneIndex;
  tab.focusedPaneIndex = paneIndex;
  // Which pane is focused and where the keyboard actually points have
  // to move together. They used to not: this only repainted the focus
  // ring, so clicking an editor pane's header left the caret in the
  // terminal you clicked away from, and the Ctrl+S you meant for the
  // buffer reached that shell's PTY as XOFF and froze it.
  focusPaneContents(tab);
  if (changed) renderTabBar();
}

// Puts real DOM focus inside a tab's focused pane (SPE-119): the buffer for an
// editor, the terminal for a shell. Deferred a frame because the usual
// caller is a mousedown handler and the browser's own focus handling
// for that click runs after it, undoing anything set here first.
// Idempotent, so the extra call a click straight into Monaco or a
// terminal triggers costs nothing.
let paneFocusFrame: number | null = null;
function focusPaneContents(tab: Tab) {
  if (paneFocusFrame !== null) cancelAnimationFrame(paneFocusFrame);
  paneFocusFrame = requestAnimationFrame(() => {
    paneFocusFrame = null;
    if (activeTabId !== tab.id || tab.isHome) return;
    // A dialog, the quick pick or the session picker owns the keyboard
    // while it is up, and a pane grabbing it back would break them.
    if (document.querySelector('[id$="-overlay"].open, .dialog-overlay.open')) return;
    const session = focusedSession(tab);
    if (!session?.container) return;
    const active = document.activeElement as HTMLElement | null;
    // Already in the right pane, including its own chrome.
    if (active && session.container.contains(active)) return;
    // Somebody is typing in app chrome (the sidebar filter, a form
    // field). A pane only ever reclaims focus from another pane or from
    // nowhere at all. xterm's and Monaco's own hidden textareas sit
    // inside a pane wrapper, so they don't read as chrome here.
    if (active && active !== document.body && !active.closest('.pane-wrapper') && isTextEntry(active)) return;
    const pane = editorPanes.get(session.id);
    if (pane) pane.editor.focus();
    else session.term?.focus();
  });
}

function isTextEntry(el: HTMLElement): boolean {
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
}

// Pure layout-geometry update for a tab's paneGrid CSS grid-template.
// Never touches any session's term/container/backend, safe to call any
// time the layout or pane count changes.
// Matches the gap in .tab-pane-grid: the dividers straddle that gap, so
// they need to know how wide it is to sit centred on it.
const PANE_GRID_GAP = 2;

function paneGridTracks(tab: Tab) {
  return {
    columns: tab.layout === '2v' || tab.layout === '4' ? `${tab.splitX}fr ${1 - tab.splitX}fr` : '1fr',
    rows: tab.layout === '2h' || tab.layout === '4' ? `${tab.splitY}fr ${1 - tab.splitY}fr` : '1fr',
  };
}

// Where a divider sits: the fraction, less the share of the gap the
// first track gives up, plus half the gap to land on its centre.
function dividerOffset(fraction: number): string {
  return `calc(${(fraction * 100).toFixed(4)}% - ${(fraction * PANE_GRID_GAP).toFixed(3)}px + ${PANE_GRID_GAP / 2}px)`;
}

function applyPaneGridLayout(tab: Tab) {
  if (!tab.paneGrid) return;
  const tracks = paneGridTracks(tab);
  tab.paneGrid.style.gridTemplateColumns = tracks.columns;
  tab.paneGrid.style.gridTemplateRows = tracks.rows;
  for (const s of allSessions(tab)) {
    const header = s.container?.querySelector('.pane-header') as HTMLElement | null;
    if (header) header.style.display = tab.layout === 'single' ? 'none' : 'flex';
    const landing = s.container?.querySelector('.pane-landing') as HTMLElement | null;
    if (landing) landing.style.display = tab.layout === 'single' ? 'none' : 'flex';
    editorPanes.get(s.id)?.editor.layout();
  }
  renderPaneDividers(tab);
  if (activeTabId === tab.id) refitActiveTerminal();
}

// SPE-105: rebuilt rather than repositioned, so the divider count
// always matches the layout and appending them last keeps swapPanes'
// sibling arithmetic looking only at pane wrappers.
function renderPaneDividers(tab: Tab) {
  const grid = tab.paneGrid;
  if (!grid) return;
  grid.querySelectorAll('.pane-divider').forEach((el) => el.remove());
  if (tab.layout === '2v' || tab.layout === '4') grid.appendChild(buildPaneDivider(tab, 'vertical'));
  if (tab.layout === '2h' || tab.layout === '4') grid.appendChild(buildPaneDivider(tab, 'horizontal'));
}

function buildPaneDivider(tab: Tab, axis: 'vertical' | 'horizontal'): HTMLDivElement {
  const divider = document.createElement('div');
  divider.className = `pane-divider ${axis}`;
  divider.title = 'Drag to resize, double-click to even out';
  const place = (fraction: number) => {
    if (axis === 'vertical') divider.style.left = dividerOffset(fraction);
    else divider.style.top = dividerOffset(fraction);
  };
  place(axis === 'vertical' ? tab.splitX : tab.splitY);

  divider.addEventListener('dblclick', () => {
    if (axis === 'vertical') tab.splitX = 0.5;
    else tab.splitY = 0.5;
    applyPaneGridLayout(tab);
  });

  divider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const grid = tab.paneGrid;
    if (!grid) return;
    const rect = grid.getBoundingClientRect();
    divider.classList.add('dragging');
    divider.setPointerCapture(e.pointerId);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const raw = axis === 'vertical'
        ? (moveEvent.clientX - rect.left) / rect.width
        : (moveEvent.clientY - rect.top) / rect.height;
      // A pane narrower than this has no usable terminal in it anyway.
      const fraction = Math.min(0.85, Math.max(0.15, raw));
      if (axis === 'vertical') tab.splitX = fraction;
      else tab.splitY = fraction;
      // Geometry only while dragging: re-fitting every xterm on each
      // pointer move is far too expensive, and they catch up on
      // release, which is the only moment the size is final anyway.
      const tracks = paneGridTracks(tab);
      grid.style.gridTemplateColumns = tracks.columns;
      grid.style.gridTemplateRows = tracks.rows;
      place(fraction);
    };

    const finishResize = () => {
      divider.classList.remove('dragging');
      divider.removeEventListener('pointermove', onPointerMove);
      divider.removeEventListener('pointerup', finishResize);
      divider.removeEventListener('pointercancel', finishResize);
      if (divider.hasPointerCapture(e.pointerId)) divider.releasePointerCapture(e.pointerId);
      applyPaneGridLayout(tab);
    };
    divider.addEventListener('pointermove', onPointerMove);
    divider.addEventListener('pointerup', finishResize);
    divider.addEventListener('pointercancel', finishResize);
  });

  return divider;
}

// Switches a tab to a fixed target layout (SPE-92: single / 2 vertical
// / 2 horizontal / 4-pane grid), creating empty panes as needed or
// closing extra ones from the end if shrinking. New panes start empty
// (mode 'pending', showing a small "+ New Session" placeholder) rather
// than auto-opening the New Session picker for each one, so switching
// straight to a 4-pane grid doesn't stack three modals on top of each
// other.
async function setTabLayout(tab: Tab, layout: Layout) {
  // A still-pending tab (never connected its own primary session) has
  // no paneGrid yet and shows the big #tab-landing view instead. That
  // view and a newly split pane's own landing would otherwise both be
  // visible at once, stacked, pushing the new pane down the page.
  // Simplest correct fix: require the tab's own session first, split
  // afterward.
  if (layout !== 'single' && tab.mode === 'pending') {
    alert('Connect a session in this tab first, then split it into panes.');
    return;
  }

  const targetCount = layout === 'single' ? 1 : layout === '4' ? 4 : 2;
  const currentCount = 1 + tab.extraPanes.length;

  if (targetCount < currentCount) {
    const removing = tab.extraPanes.slice(targetCount - 1);
    for (const pane of removing) {
      if (pane.mode !== 'editor') continue;
      if (!(await confirmCloseEditorSession(pane))) return;
    }
    const anyConnected = removing.some((p) => p.status === 'connected' && !p.stopped);
    if (anyConnected) {
      const proceed = confirm(`Switch layout? ${removing.length} connected pane(s) will be closed.`);
      if (!proceed) return;
    }
    for (const p of removing) await closeSessionBackend(p);
    tab.extraPanes = tab.extraPanes.slice(0, targetCount - 1);
  }

  tab.layout = layout;
  if (tab.focusedPaneIndex >= targetCount) tab.focusedPaneIndex = 0;

  ensurePaneGrid(tab);

  while (1 + tab.extraPanes.length < targetCount) {
    const pane = createEmptyPane(tab);
    tab.extraPanes.push(pane);
    createPaneShell(pane, tab);
  }

  applyPaneGridLayout(tab);
  if (activeTabId === tab.id) switchToTab(tab.id);
  else renderTabBar();
}

// Custom-drawn scrollbar (see the CSS comment above the .xterm-viewport
// rules for why this exists): the native scrollbar is hidden entirely,
// this is pure page content instead, so it looks and behaves
// identically across Linux/Windows/macOS regardless of what each
// platform's webview engine does or doesn't expose for native scrollbar
// styling.
function setupCustomScrollbar(session: Session) {
  if (!session.term || !session.container) return;
  const term = session.term;
  // Anchored to the term host (position:relative), not the outer pane
  // wrapper, since SPE-92 the wrapper also contains the pane header,
  // an absolutely-positioned track on the wrapper would overlay the
  // header too.
  const termHost = termFrameOf(session);
  if (!termHost) return;

  const track = document.createElement('div');
  track.className = 'custom-scrollbar-track';
  const thumb = document.createElement('div');
  thumb.className = 'custom-scrollbar-thumb';
  track.appendChild(thumb);
  termHost.appendChild(track);

  function update() {
    const buffer = term.buffer.active;
    const totalLines = buffer.length;
    const rows = term.rows;
    if (totalLines <= rows) {
      track.style.display = 'none';
      return;
    }
    track.style.display = 'block';
    const trackHeight = track.clientHeight;
    const thumbHeightPct = Math.max(rows / totalLines, 0.03);
    const scrollableRange = buffer.baseY;
    const scrollPct = scrollableRange > 0 ? buffer.viewportY / scrollableRange : 0;
    thumb.style.height = `${Math.max(thumbHeightPct * trackHeight, 20)}px`;
    const thumbHeightPx = thumb.getBoundingClientRect().height || thumbHeightPct * trackHeight;
    thumb.style.top = `${scrollPct * (trackHeight - thumbHeightPx)}px`;
  }

  term.onScroll(update);
  term.onResize(update);
  // New output can extend the scrollable range without necessarily
  // firing onScroll (e.g. output arriving while already at the
  // bottom), refresh after every write too.
  term.onWriteParsed(update);
  // Redundant safety net: xterm.js's own onScroll event apparently
  // doesn't fire reliably for touchpad-driven scroll on Windows/WebView2
  // (confirmed by testing, content scrolled correctly but the thumb
  // never moved), even though mouse wheel and thumb-drag both worked.
  // Listening directly to .xterm-viewport's real DOM scroll event should
  // catch it regardless of what triggered the scroll, wheel, touchpad,
  // keyboard, programmatic, since it's the browser's own native event,
  // not xterm's internal one.
  const viewport = term.element?.querySelector('.xterm-viewport');
  viewport?.addEventListener('scroll', update);

  let dragging = false;
  let dragStartY = 0;
  let dragStartScrollLine = 0;

  thumb.addEventListener('mousedown', (e) => {
    dragging = true;
    thumb.classList.add('dragging');
    dragStartY = e.clientY;
    dragStartScrollLine = term.buffer.active.viewportY;
    e.preventDefault();
  });
  const onMouseMove = (e: MouseEvent) => {
    if (!dragging) return;
    const buffer = term.buffer.active;
    const scrollableRange = buffer.baseY;
    if (scrollableRange <= 0) return;
    const trackHeight = track.clientHeight;
    const thumbHeightPx = thumb.getBoundingClientRect().height;
    const usableTrack = Math.max(trackHeight - thumbHeightPx, 1);
    const deltaY = e.clientY - dragStartY;
    const deltaLines = (deltaY / usableTrack) * scrollableRange;
    const newLine = Math.round(dragStartScrollLine + deltaLines);
    term.scrollToLine(Math.min(scrollableRange, Math.max(0, newLine)));
  };
  const onMouseUp = () => {
    dragging = false;
    thumb.classList.remove('dragging');
  };
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);

  // Click on the track itself (not the thumb) jumps to that position,
  // standard scrollbar behavior.
  track.addEventListener('mousedown', (e) => {
    if (e.target !== track) return;
    const buffer = term.buffer.active;
    const scrollableRange = buffer.baseY;
    if (scrollableRange <= 0) return;
    const rect = track.getBoundingClientRect();
    const clickPct = (e.clientY - rect.top) / rect.height;
    term.scrollToLine(Math.round(clickPct * scrollableRange));
  });

  update();
  session.disposeScrollbar = () => {
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
    viewport?.removeEventListener('scroll', update);
    track.remove();
  };
}

// SPE-80: warn before sending clipboard content containing multiple
// lines, since each line can execute as a separate command once it
// reaches a remote shell, a real safety net especially on network
// hardware where a pasted multi-line block could silently apply
// several config commands in sequence. Toggleable, matching the
// checkbox precedent this was modeled on; not everyone wants a prompt
// on every multi-line paste.
let warnMultilinePasteEnabled = localStorage.getItem('xpecter-warn-multiline-paste') !== 'off';

function writeToSession(session: Session, data: string) {
  if (!session.backendId) return;
  if (session.mode === 'serial') {
    // The serial bar's line ending and local echo apply to everything
    // typed or pasted into a console.
    const options = session.serial;
    if (options) {
      if (options.eol !== 'CR') data = data.replace(/\r/g, options.eol === 'LF' ? '\n' : '\r\n');
      if (options.localEcho) session.term?.write(data.replace(/\r\n?|\n/g, '\r\n'));
    }
    App.WriteSerial(session.backendId, data);
    return;
  }
  if (session.mode === 'local') App.WriteLocalTerminal(session.backendId, data);
  if (session.mode === 'ssh') App.WriteSSH(session.backendId, data);
}

// The sessions a keystroke or a paste into session reaches: itself,
// or every live terminal pane of its tab while the tab is broadcasting.
function inputTargets(session: Session): Session[] {
  const tab = tabs.get(session.ownerTabId);
  if (!tab?.broadcast) return [session];
  if (tab.extraPanes.length === 0) {
    // Un-split since it was switched on: it is off again.
    setBroadcast(tab, false);
    return [session];
  }
  return allSessions(tab).filter((s) => s.term && s.backendId && !s.stopped && s.mode !== 'editor');
}

function setBroadcast(tab: Tab, on: boolean) {
  tab.broadcast = on;
  for (const s of allSessions(tab)) {
    s.container?.classList.toggle('broadcasting', on);
    s.container?.querySelector('.pane-broadcast')?.classList.toggle('on', on);
  }
}

function toggleBroadcast(tab: Tab) {
  if (tab.isHome) return;
  if (tab.extraPanes.length === 0) {
    flashStatus('Split the tab first: broadcasting sends input to every pane in it', true);
    return;
  }
  setBroadcast(tab, !tab.broadcast);
  flashStatus(tab.broadcast ? `Sending input to all ${allSessions(tab).length} panes of ${tab.label}` : 'Input goes to the focused pane only');
}

// Line endings are translated on the way in (paste.ts): a terminal's
// Enter is a carriage return, and clipboard text carries whatever its
// source used. Bracketed paste (DECSET 2004) is how a program says
// "tell me when text is pasted rather than typed": wrapped in the
// markers sendPaste adds, bash and zsh hold a multi-line block on the
// prompt instead of running each line as it arrives, and vim leaves
// autoindent off for the duration. xterm.js does this for pastes it
// handles itself, but the paste guard deliberately intercepts before
// xterm sees the event, so the brackets are added here.

// How long to wait after each pasted line, in milliseconds; 0 sends the
// whole paste at once. A console that drops characters when a config
// is pasted in one go (most switches over a serial link, and a few
// over SSH) wants a pause after every Enter, which is what SecureCRT
// and MobaXterm call a line send delay.
let pasteLineDelayMs = Number(localStorage.getItem('xpecter-paste-line-delay')) || 0;
const PASTE_DELAY_OPTIONS = [0, 25, 50, 100, 250, 500];

function setPasteLineDelay(ms: number) {
  pasteLineDelayMs = ms;
  localStorage.setItem('xpecter-paste-line-delay', String(ms));
  const select = document.getElementById('paste-delay-select') as HTMLSelectElement | null;
  if (select) select.value = String(ms);
}

function pasteDelayLabel(ms: number): string {
  return ms === 0 ? 'No delay' : `${ms} ms between lines`;
}

// The multi-line paste question, with the line delay as part of the
// answer, since the paste that needs one is the paste that gets asked
// about. Resolves ok=false if the user backed out. Only asked for text
// that will actually be executed line by line: under bracketed paste
// the block lands on the prompt and waits, so "each line may run as a
// separate command" is not true there. Where it is true, and on the
// network hardware this guard was written for, nothing has bracketed
// paste and the question still appears.
function confirmMultilinePaste(text: string, willExecuteEachLine: boolean, targets: Session[], snippet = false): Promise<{ ok: boolean; delayMs: number }> {
  const lines = countPasteLines(text);
  // A session tagged with a guard (prod, by default) is always asked
  // about anything that will press Enter, one copied line with its
  // newline included, and about every snippet, however the warning is
  // set: the point of the tag is that nothing runs there by accident.
  // Every pane a broadcasting tab would reach counts, not just the one
  // in front.
  const guardedTargets = targets.filter(isSessionGuarded);
  const guarded = guardedTargets.length > 0;
  const ask = guarded ? /[\r\n]/.test(text) || snippet : lines > 1 && warnMultilinePasteEnabled && willExecuteEachLine;
  if (!ask) {
    return Promise.resolve({ ok: true, delayMs: pasteLineDelayMs });
  }
  const guardTag = guarded ? guardTagOf(guardedTargets[0]).toUpperCase() : '';
  return new Promise((resolve) => {
    const select = document.createElement('select');
    select.className = 'dialog-field';
    for (const ms of PASTE_DELAY_OPTIONS) {
      const option = document.createElement('option');
      option.value = String(ms);
      option.textContent = pasteDelayLabel(ms);
      select.appendChild(option);
    }
    select.value = String(pasteLineDelayMs);
    buildDialog({
      title: guarded
        ? `${snippet ? 'Run' : 'Paste'} ${lines === 1 ? 'this' : `${lines} lines`} into ${guardTag}?`
        : `Paste ${lines} lines?`,
      tone: guarded ? 'danger' : 'warning',
      onDismiss: () => resolve({ ok: false, delayMs: pasteLineDelayMs }),
      fill: (body) => {
        if (guarded) {
          const note = document.createElement('div');
          note.className = 'paste-guard-note';
          const names = guardedTargets.map((s) => s.label).join(', ');
          note.textContent = `${names} ${guardedTargets.length === 1 ? 'is' : 'are'} tagged ${guardTag}.`
            + (targets.length > 1 ? ` This tab is broadcasting to ${targets.length} panes.` : '');
          body.appendChild(note);
        }
        dialogText(body, snippet && lines === 1 ? 'This command will run on the remote end.' : 'Each line may run as a separate command on the remote end.');
        const preview = document.createElement('pre');
        preview.className = 'paste-preview';
        const shown = text.split(/\r\n|\r|\n/).slice(0, 6);
        preview.textContent = shown.join('\n') + (lines > shown.length ? `\n… ${lines - shown.length} more` : '');
        body.appendChild(preview);
        const row = document.createElement('label');
        row.className = 'paste-delay-row';
        row.append('Line delay: ', select);
        body.appendChild(row);
      },
      actions: [
        { label: 'Cancel', kind: 'secondary', run: () => resolve({ ok: false, delayMs: pasteLineDelayMs }) },
        {
          label: 'Paste',
          run: () => {
            // Remembered: the delay that suits this console suits the
            // next paste into it too.
            const ms = Number(select.value) || 0;
            setPasteLineDelay(ms);
            resolve({ ok: true, delayMs: ms });
          },
        },
      ],
    });
  });
}

// Sends pasted text, one line at a time with a pause between them when
// a delay is set. Under bracketed paste the markers go round the whole
// block whatever the pacing: the program on the other end still sees
// one paste. Stops if the session goes away mid-way.
async function sendPaste(session: Session, normalized: string, delayMs: number, bracketed: boolean) {
  const chunks = delayMs > 0 ? chunkPasteLines(normalized) : [normalized];
  if (bracketed) writeToSession(session, '\x1b[200~');
  for (let i = 0; i < chunks.length; i += 1) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (!session.backendId || session.stopped) return;
    writeToSession(session, chunks[i]);
  }
  if (bracketed) writeToSession(session, '\x1b[201~');
}

// A clipboard paste: the text is what the user copied, and the program
// on the other end decides what to do with it.
async function pasteIntoSession(session: Session, text: string) {
  // A broadcasting tab pastes into every pane, each with its own idea
  // of bracketed paste, and the guard looks at all of them.
  const targets = inputTargets(session);
  const bracketed = (s: Session) => !!s.term?.modes.bracketedPasteMode;
  const { ok, delayMs } = await confirmMultilinePaste(text, !targets.every(bracketed), targets);
  if (!ok) return;
  await Promise.all(targets.map((target) => sendPaste(target, normalizePasteNewlines(text), delayMs, bracketed(target))));
}

// Text Xpecter is sending on the user's behalf to be run, currently
// command snippets. Never bracketed: brackets tell the shell to treat
// the text as literal input, which would leave a snippet sitting on the
// prompt unexecuted rather than running it.
async function sendTextToSession(session: Session, text: string) {
  const targets = inputTargets(session);
  const { ok, delayMs } = await confirmMultilinePaste(text, true, targets, true);
  if (!ok) return;
  await Promise.all(targets.map((target) => sendPaste(target, normalizePasteNewlines(text), delayMs, false)));
}

// SPE-128: tears down a session's terminal view (terminal, scrollbar,
// webgl addon, disconnect overlay, and the term host they all live in)
// without touching its backend session, which closeSessionBackend
// still owns. Only for a wrapper about to be handed a new terminal,
// which must not end up holding two.
function disposeTerminalView(session: Session) {
  session.disposeScrollbar?.();
  session.disposeScrollbar = null;
  session.webglAddon?.dispose();
  session.webglAddon = null;
  session.overlay?.remove();
  session.overlay = null;
  const termFrame = termFrameOf(session);
  // Disposing the terminal disposes the addons loaded into it; the bar
  // goes with the frame, and a console's controls with their own row.
  session.container?.querySelector('.serial-bar')?.remove();
  session.term?.dispose();
  session.term = null;
  session.searchAddon = null;
  session.findBar = null;
  termFrame?.remove();
}

// --- Clickable links in terminal output ---
//
// The highlighter has always coloured URLs (the `meta` rule), but colour
// on its own says nothing about whether a thing can be acted on. In an
// editor pane, Monaco underlines a URL under the pointer and offers to
// follow it; in a terminal pane, the same URL was just cyan text. That
// gap is what this closes: hover underlines the link and names it, and
// Ctrl+click (Cmd+click on macOS) opens it, exactly the gesture the
// editor beside it already answers to.
//
// Done with xterm's own registerLinkProvider rather than the web-links
// addon, which is a dependency this doesn't need: the addon opens links
// on a bare click, and the point here is to match the editor, not to
// introduce a second convention inside the same window.
//
// Schemes are deliberately narrower than the highlighter's rule, which
// also colours ssh://, telnet:// and friends. Those are worth colouring
// and not worth handing to the OS: on most desktops nothing is
// registered for them, so "clicking" one would be a link that reports
// success and does nothing.
const TERMINAL_LINK_RE = /(?:https?|ftps?):\/\/[^\s"'`<>\\^{}|]+/g;

// Trailing punctuation is almost never part of the URL and almost always
// part of the sentence around it: "see https://example.com/docs." and
// "(https://example.com)". Closing brackets are only trimmed when the
// link has no matching opener, so a real one, as in Wikipedia's
// parenthesised article titles, survives.
function trimLinkTail(url: string): string {
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    if ('.,;:!?'.includes(ch)) { end -= 1; continue; }
    const opener = { ')': '(', ']': '[', '}': '{' }[ch];
    if (opener) {
      const body = url.slice(0, end);
      if (body.split(ch).length > body.split(opener).length) { end -= 1; continue; }
    }
    break;
  }
  return url.slice(0, end);
}

// One row of the buffer is not one line of output: anything the terminal
// wrapped is several rows carrying one logical line, and a URL that
// crosses the edge of the pane has to be found and underlined as a
// whole. So the logical line is reassembled from its rows, and every
// character in it remembers the cell it came from.
//
// Character by character rather than translateToString plus arithmetic
// because the two do not line up: a wide glyph occupies two cells and
// one string index, a combining mark occupies one cell and several. Off
// by any of those and the underline lands on the wrong text.
function logicalLineAt(term: Terminal, bufferLineNumber: number): { text: string; at: { x: number; y: number }[] } {
  const buffer = term.buffer.active;
  let first = bufferLineNumber - 1;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;

  let text = '';
  const at: { x: number; y: number }[] = [];
  const cell = buffer.getNullCell();
  for (let row = first; row < buffer.length; row += 1) {
    const line = buffer.getLine(row);
    if (!line) break;
    if (row > first && !line.isWrapped) break;
    for (let x = 0; x < term.cols; x += 1) {
      if (!line.getCell(x, cell)) break;
      // Width 0 is the second half of a wide glyph: the character was
      // already taken from the cell before it.
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      text += chars;
      for (let i = 0; i < chars.length; i += 1) at.push({ x, y: row });
    }
  }
  return { text, at };
}

// One tooltip at a time, held here rather than per terminal: only one
// link can be under the pointer, and a second pane's leftover tooltip
// would have nothing to dismiss it.
let linkTooltip: HTMLDivElement | null = null;

function hideLinkTooltip() {
  linkTooltip?.remove();
  linkTooltip = null;
}

// Inside term.element and carrying .xterm-hover, which is what stops the
// tooltip from swallowing its own link: xterm treats an element with
// that class as part of the terminal surface rather than as something
// the pointer has moved onto instead.
function showLinkTooltip(term: Terminal, event: MouseEvent, url: string) {
  hideLinkTooltip();
  const host = term.element;
  if (!host) return;
  const tip = document.createElement('div');
  tip.className = 'xterm-hover term-link-hover';
  const target = document.createElement('div');
  target.className = 'term-link-url';
  target.textContent = url;
  const hint = document.createElement('div');
  hint.className = 'term-link-hint';
  hint.textContent = `${SHORTCUT_MOD} + click to open`;
  tip.append(target, hint);
  host.appendChild(tip);

  // Above the pointer where there is room, below it where there isn't,
  // and never off the side of the pane: a tooltip that has to be chased
  // off the edge of the window is worse than none.
  const bounds = host.getBoundingClientRect();
  const left = Math.max(0, Math.min(event.clientX - bounds.left, bounds.width - tip.offsetWidth - 4));
  const above = event.clientY - bounds.top - tip.offsetHeight - 8;
  tip.style.left = `${left}px`;
  tip.style.top = `${above >= 0 ? above : event.clientY - bounds.top + 16}px`;
  linkTooltip = tip;
}

function registerTerminalLinks(term: Terminal) {
  term.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const { text, at } = logicalLineAt(term, bufferLineNumber);
      if (!text) { callback(undefined); return; }
      const links: ILink[] = [];
      TERMINAL_LINK_RE.lastIndex = 0;
      for (let match = TERMINAL_LINK_RE.exec(text); match; match = TERMINAL_LINK_RE.exec(text)) {
        const url = trimLinkTail(match[0]);
        if (!url) continue;
        const start = at[match.index];
        const end = at[match.index + url.length - 1];
        if (!start || !end) continue;
        links.push({
          // 1-based, both axes, and inclusive of the end cell.
          range: { start: { x: start.x + 1, y: start.y + 1 }, end: { x: end.x + 1, y: end.y + 1 } },
          text: url,
          decorations: { pointerCursor: true, underline: true },
          activate: (event, target) => {
            // The modifier is the whole point: a bare click in a
            // terminal is how you focus a pane and how you finish a
            // selection, and neither should be able to launch a
            // browser. Without it the hover has already said what to
            // press, so silence here is an answer rather than a
            // dead control.
            if (!event.ctrlKey && !event.metaKey) return;
            hideLinkTooltip();
            runtime.BrowserOpenURL(target);
          },
          hover: (event, target) => showLinkTooltip(term, event, target),
          leave: hideLinkTooltip,
        });
      }
      callback(links.length ? links : undefined);
    },
  });
}

// SPE-92: creates (or fills in) the live xterm.js Terminal for one
// Session, whether that's a tab's own primary session (the original,
// unchanged behavior) or a split pane. If `session.container` already
// exists (a pane created via createPaneShell, still showing its "+ New
// Session" placeholder), that same wrapper/header is reused, its
// landing placeholder removed, rather than creating a second wrapper.
function createTerminalForSession(session: Session, tab: Tab) {
  ensurePaneGrid(tab);

  let wrapper = session.container;
  if (wrapper) {
    // Reused from createPaneShell's empty-landing placeholder: keep the
    // header, drop the landing button, the real term-host below is
    // always created fresh either way.
    wrapper.querySelector('.pane-landing')?.remove();
    // SPE-128: belt to the connecting guard's braces. Every term host
    // appended below is flex:1, so a second one doesn't replace the
    // first, it halves the pane and sits under it. If a caller ever
    // reaches here with a live terminal already in this wrapper, drop
    // that view rather than grow a second one beside it. View only:
    // the backend session still belongs to the caller.
    disposeTerminalView(session);
  } else {
    wrapper = document.createElement('div');
    wrapper.className = 'pane-wrapper';
    wrapper.appendChild(buildPaneHeader(session, tab));
    preparePaneWrapper(wrapper, session, tab);
    tab.paneGrid!.appendChild(wrapper);
  }

  // SPE-127: a frame that stays still, and a host inside it that
  // scrolls. The grid is wider than the pane now, and anything painted
  // on the scrolling box travelled sideways with the text: the
  // wallpaper stretched across the full 200 columns instead of the
  // visible part, and the scrollbar wandered into the middle of the
  // window. Those belong to the frame; only the terminal scrolls.
  const termFrame = document.createElement('div');
  termFrame.className = 'pane-term-frame';
  // The scrollbar gets its own layer between the two. It cannot sit on
  // the host, because the host is the box xterm is measured against and
  // that measurement does not see a scrollbar; see .pane-term-host.
  const termScroll = document.createElement('div');
  termScroll.className = 'pane-term-scroll';
  const termHost = document.createElement('div');
  termHost.className = 'pane-term-host term-instance';
  termScroll.appendChild(termHost);
  termFrame.appendChild(termScroll);
  // A console gets its controls between the header and the terminal.
  if (session.mode === 'serial') {
    if (!session.serial) session.serial = { eol: 'CR', localEcho: false, dtr: true, rts: true, hex: false, hexOffset: 0 };
    wrapper.appendChild(buildSerialBar(session));
  }
  wrapper.appendChild(termFrame);
  const container = termHost;

  const term = new Terminal({
    allowTransparency: true,
    fontFamily: fontStack(appSettings.fontFamily || FONT_OPTIONS[0].value),
    fontSize: appSettings.fontSize || FONT_SIZE_DEFAULT,
    scrollback: activeScrollback(),
    theme: activeXtermTheme(),
    cursorStyle: cursorStyleSetting,
    cursorBlink: cursorBlinkEnabled,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  const searchAddon = new SearchAddon();
  term.loadAddon(searchAddon);
  term.open(container);
  // After open(): the provider needs term.element to hang its hover on,
  // and that only exists once the terminal has a home in the DOM.
  registerTerminalLinks(term);
  const webglAddon = wallpaperActive() ? null : createSessionWebglAddon(session);
  // Starts at the pinned width rather than a measured one. xterm's own
  // default happens to be 80x24 too, so this is really just saying so
  // out loud; sizeTerminal sets the rows once the pane is measurable.
  term.resize(TERMINAL_COLS, term.rows);
  // session.mode is already set by every caller that gets this far
  // (local, ssh, serial), which is what decides the wrap mode.
  term.write(session.mode === 'local' ? DECAWM_ON : DECAWM_OFF);

  // OSC 52: let remote programs (xclip, pbcopy, tmux, vim, etc.) sync
  // their copy into the local OS clipboard, gated by osc52Enabled since
  // this lets a remote process silently write to the local clipboard.
  term.parser.registerOscHandler(52, (data: string) => {
    if (!osc52Enabled) return true;
    const parts = data.split(';');
    if (parts.length < 2) return true;
    try {
      // atob yields one char per byte; the payload is UTF-8, so it is
      // decoded as such or every accent, box-drawing character and CJK
      // glyph copied from tmux or vim arrived as mojibake.
      const bytes = Uint8Array.from(atob(parts[1]), (c) => c.charCodeAt(0));
      const text = new TextDecoder().decode(bytes);
      navigator.clipboard.writeText(text).catch(() => {});
    } catch {
      // ignore malformed OSC 52 payloads
    }
    return true;
  });

  // OSC 7: a shell with shell integration reports its working directory
  // on every prompt, and the remote browser follows it, so the listing
  // beside the terminal is the directory the prompt is in.
  term.parser.registerOscHandler(7, (data: string) => {
    if (!followShellDirEnabled || session.mode !== 'ssh' || !session.backendId) return true;
    const dir = parseOsc7(data);
    if (dir && currentRemoteSessionId === session.backendId && currentRemotePath !== dir) {
      void refreshFileList(dir, session.backendId);
    }
    return true;
  });

  // The bell: a tab that is not being looked at gets a marker, and a
  // window in the background gets an OS notification, so a long job
  // that rings when it finishes is noticed from wherever you are.
  term.onBell(() => onTerminalBell(session, tab));

  // Auto-copy on selection (classic X11/xterm/PuTTY-style behavior),
  // gated by copyOnSelectEnabled toggle since not everyone wants this.
  term.onSelectionChange(() => {
    if (!copyOnSelectEnabled) return;
    const sel = term.getSelection();
    if (sel) navigator.clipboard.writeText(sel).catch(() => {});
  });

  // Explicit paste keybind (Ctrl+Shift+V / Cmd+Shift+V), separate from
  // native browser paste, as a reliable fallback across platforms/webviews.
  // Ctrl+Shift+X disconnects the active session (see disconnectTab):
  // deliberately NOT plain Ctrl+C, since that's the real SIGINT keystroke
  // needed constantly on a live switch session, and NOT plain Ctrl+X
  // either, since bash/readline and Emacs both use that as a prefix key.
  // Also handles the SPE-59 disconnected-session panel: while a session is
  // stopped, R/S/Enter drive the panel's actions and everything else is
  // swallowed rather than typed into a dead PTY.
  // SPE-92: split/close/focus-pane shortcuts, checked against every
  // existing binding (Ctrl+Shift+X/B/V, Ctrl+/-/0, F11), no collisions.
  term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
    // Belt to focusPaneContents' braces: once logical focus has moved
    // to another pane this terminal must not act on the keystroke, even
    // if it somehow still holds DOM focus. Ctrl+S is the one that
    // hurts, reaching the PTY as XOFF and freezing the shell, but the
    // disconnected-panel keys below are just as wrong to fire here.
    // The existence check matters: a pane index left pointing at
    // nothing during a close must not turn into a terminal that
    // swallows every key you type into it.
    const focusedPane = focusedSession(tab);
    if (e.type === 'keydown' && focusedPane && focusedPane !== session) {
      focusPaneContents(tab);
      return false;
    }
    if (session.stopped) {
      if (e.type === 'keydown') {
        const key = e.key.toLowerCase();
        if (key === 'enter') closePane(tab, paneIndexOf(tab, session));
        else if (key === 'r') reconnectSession(session);
        else if (key === 's') saveSessionOutput(session);
      }
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'disconnect')) {
      disconnectSession(session);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'saveOutput')) {
      // SPE-124: the stopped-session branch above already answers a
      // bare S for a dead pane, this is the live one.
      void saveSessionOutput(session);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'print')) {
      void printSessionOutput(session);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'sidebar')) {
      // Not plain Ctrl+B: that's tmux's default prefix key, binding it
      // globally would break every tmux user's workflow the moment
      // they're inside a session.
      toggleSidebar();
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'paste')) {
      navigator.clipboard.readText().then((text) => pasteIntoSession(session, text)).catch(() => {});
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'find')) {
      openFindBar(session);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'zoomIn')) {
      // SPE-77. Accepts both '=' and '+' since Plus is Shift+Equals on
      // most layouts, matching how browsers handle Ctrl+= zoom too.
      zoomBy(1);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'zoomOut')) {
      zoomBy(-1);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'resetZoom')) {
      applyFontSize(FONT_SIZE_DEFAULT);
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'fullscreen')) {
      toggleFullscreen();
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'splitVertical')) {
      setTabLayout(tab, tab.layout === '2h' ? '4' : '2v');
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'splitHorizontal')) {
      setTabLayout(tab, tab.layout === '2v' ? '4' : '2h');
      return false;
    }
    if (e.type === 'keydown' && shortcutMatches(e, 'closePane')) {
      closePane(tab, paneIndexOf(tab, session));
      return false;
    }
    if (e.type === 'keydown' && e.altKey && tab.layout !== 'single' && e.key.startsWith('Arrow')) {
      focusAdjacentPane(tab, e.key as 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown');
      return false;
    }
    if (e.type === 'keydown' && tabSwitchShortcut(e)) return false;
    return true;
  });

  // Right-click to paste (toggleable), matching PuTTY/most Linux terminal convention.
  container.addEventListener('contextmenu', (e) => {
    if (!rightClickPasteEnabled) return;
    e.preventDefault();
    App.GetClipboardText().then((text) => pasteIntoSession(session, text)).catch(() => {});
  });

  // Native browser paste (Ctrl+V, middle-click on Linux, right-click ->
  // Paste in some contexts, etc.), xterm.js listens for this itself and
  // would otherwise feed it straight through to onData below with no
  // multi-line awareness at all. Intercepted here instead, at capture
  // phase so it runs before xterm's own listener, so it goes through
  // the same guard as the other two paste paths above.
  container.addEventListener('paste', (e) => {
    if (!e.clipboardData) return; // let default handling proceed if unavailable
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData.getData('text');
    if (text) pasteIntoSession(session, text);
  }, true);

  term.onData((data) => {
    for (const target of inputTargets(session)) writeToSession(target, data);
  });

  session.term = term;
  session.fitAddon = fitAddon;
  session.searchAddon = searchAddon;
  session.findBar = null;
  session.webglAddon = webglAddon;
  session.disposeScrollbar = null;
  session.container = wrapper;
  applyWallpaperToSession(session);
  setupCustomScrollbar(session);
}

// --- Serial console controls ---
// What a console cable needs that SSH never does: which line ending
// Enter sends (a switch wants CR, a Linux getty is happy with LF, some
// modems insist on both), local echo for a device that does not echo,
// the DTR and RTS lines, a break, and a hex view of what actually
// arrived when the terminal is making a mess of it.

function buildSerialBar(session: Session): HTMLDivElement {
  const options = session.serial!;
  const bar = document.createElement('div');
  bar.className = 'serial-bar';
  const eolLabel = document.createElement('label');
  eolLabel.append('Enter sends ');
  const eol = document.createElement('select');
  for (const [value, text] of [['CR', 'CR'], ['LF', 'LF'], ['CRLF', 'CR+LF']]) {
    const el = document.createElement('option');
    el.value = value;
    el.textContent = text;
    eol.appendChild(el);
  }
  eol.value = options.eol;
  eol.onchange = () => { options.eol = eol.value as SerialOptions['eol']; };
  eolLabel.appendChild(eol);
  const check = (text: string, title: string, get: () => boolean, set: (v: boolean) => void) => {
    const label = document.createElement('label');
    label.title = title;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = get();
    box.onchange = () => set(box.checked);
    label.append(box, ` ${text}`);
    return label;
  };
  const signals = () => {
    if (!session.backendId) return;
    App.SetSerialSignals(session.backendId, options.dtr, options.rts).catch((err) => flashStatus(`Could not set the line: ${err}`, true));
  };
  const brk = document.createElement('button');
  brk.type = 'button';
  brk.textContent = 'Break';
  brk.title = 'Hold the line in break for a quarter second';
  brk.onclick = () => {
    if (!session.backendId) return;
    App.SendSerialBreak(session.backendId).catch((err) => flashStatus(`Could not send a break: ${err}`, true));
  };
  bar.append(
    eolLabel,
    check('Local echo', 'Show what you type, for a device that does not echo it', () => options.localEcho, (v) => { options.localEcho = v; }),
    check('DTR', 'Data Terminal Ready', () => options.dtr, (v) => { options.dtr = v; signals(); }),
    check('RTS', 'Request To Send', () => options.rts, (v) => { options.rts = v; signals(); }),
    brk,
    check('Hex', 'Show incoming bytes as a hex dump', () => options.hex, (v) => {
      options.hex = v;
      options.hexOffset = 0;
      session.term?.write(`\r\n\x1b[90m${v ? 'Hex view on' : 'Hex view off'}\x1b[0m\r\n`);
    }),
  );
  return bar;
}

// --- Find in terminal output ---
// Ctrl+Shift+F over a terminal. A bar at the top of the pane, every
// match highlighted in the scrollback, Enter and Shift+Enter to step
// through them, Escape to go back to the prompt. The one thing a
// terminal has always had over a pager is that the output is still
// there; this is what makes it findable.

const FIND_DECORATIONS = {
  matchBackground: '#facc1566',
  matchBorder: '#facc15',
  matchOverviewRuler: '#facc15',
  activeMatchBackground: '#f97316aa',
  activeMatchBorder: '#f97316',
  activeMatchColorOverviewRuler: '#f97316',
};

function openFindBar(session: Session) {
  const term = session.term;
  const addon = session.searchAddon;
  const frame = termFrameOf(session);
  if (!term || !addon || !frame) return;
  if (session.findBar) {
    const existing = session.findBar.querySelector('input')!;
    existing.focus();
    existing.select();
    return;
  }
  const bar = document.createElement('div');
  bar.className = 'term-find';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Find in output';
  input.spellcheck = false;
  const count = document.createElement('span');
  count.className = 'term-find-count';
  let caseSensitive = false;
  let regex = false;
  const options = (incremental: boolean) => ({ caseSensitive, regex, incremental, decorations: FIND_DECORATIONS });
  const search = (forward: boolean, incremental = false) => {
    const query = input.value;
    if (!query) {
      addon.clearDecorations();
      count.textContent = '';
      bar.classList.remove('no-match');
      return;
    }
    let found = false;
    try {
      found = forward ? addon.findNext(query, options(incremental)) : addon.findPrevious(query, options(incremental));
    } catch {
      // A regular expression that is not one yet, mid-typing.
    }
    bar.classList.toggle('no-match', !found);
  };
  const toggle = (label: string, title: string, get: () => boolean, set: (v: boolean) => void) => {
    const el = document.createElement('span');
    el.className = 'term-find-toggle';
    el.textContent = label;
    el.title = title;
    el.onclick = () => {
      set(!get());
      el.classList.toggle('on', get());
      search(true, true);
      input.focus();
    };
    return el;
  };
  const button = (label: string, title: string, run: () => void) => {
    const el = document.createElement('span');
    el.className = 'term-find-btn';
    el.textContent = label;
    el.title = title;
    el.onclick = () => {
      run();
      input.focus();
    };
    return el;
  };
  const results = addon.onDidChangeResults(({ resultIndex, resultCount }) => {
    count.textContent = resultCount === 0
      ? 'No results'
      : resultIndex >= 0 ? `${resultIndex + 1} of ${resultCount}` : `${resultCount}`;
  });
  const close = () => {
    results.dispose();
    addon.clearDecorations();
    bar.remove();
    if (session.findBar === bar) session.findBar = null;
    term.focus();
  };
  input.oninput = () => search(true, true);
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      search(!e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (shortcutMatches(e, 'find')) {
      e.preventDefault();
      input.select();
    }
  };
  bar.append(
    input,
    count,
    toggle('Aa', 'Match case', () => caseSensitive, (v) => { caseSensitive = v; }),
    toggle('.*', 'Regular expression', () => regex, (v) => { regex = v; }),
    button('▲', 'Previous match (Shift+Enter)', () => search(false)),
    button('▼', 'Next match (Enter)', () => search(true)),
    button('✕', 'Close (Escape)', close),
  );
  frame.appendChild(bar);
  session.findBar = bar;
  // Starts from whatever is selected in the terminal, the way an editor
  // does; a multi-line selection is not a search term.
  const selection = term.getSelection().trim();
  if (selection && !selection.includes('\n')) input.value = selection;
  input.focus();
  input.select();
  if (input.value) search(true, true);
}

// The find bar of whichever terminal has focus in the active tab, for
// the Terminal menu.
function openFindBarForActiveTerminal() {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  const session = tab ? focusedSession(tab) : null;
  if (!session?.term) {
    flashStatus('Find works in a terminal pane', true);
    return;
  }
  openFindBar(session);
}

// --- Activity and the bell ---

// Output arrived in a session that is not on screen: a dot on its tab
// until it is looked at. A pane in a split of the active tab is on
// screen, so it never marks; a tab behind the active one does.
function markActivity(session: Session) {
  if (session.hasActivity || session.ownerTabId === activeTabId) return;
  session.hasActivity = true;
  renderTabBar();
}

const lastBellNotice = new WeakMap<Session, number>();

function onTerminalBell(session: Session, tab: Tab) {
  const onScreen = tab.id === activeTabId;
  if (!onScreen) {
    session.bellPending = true;
    session.hasActivity = true;
    renderTabBar();
  }
  if (!bellNotifyEnabled || (onScreen && document.hasFocus())) return;
  // One notice per session every few seconds: a bell in a loop is one
  // thing to be told about, not a hundred.
  const now = Date.now();
  if (now - (lastBellNotice.get(session) ?? 0) < 5000) return;
  lastBellNotice.set(session, now);
  App.NotifyBell(session.label, onScreen ? 'The terminal rang its bell.' : 'The terminal rang its bell in a background tab.').catch(() => {});
}

// SPE-92: Alt+Arrow moves focus between panes by rough screen
// direction. With at most 4 panes in a fixed 2x2 grid, a simple
// left/right/up/down split on the current index covers every case,
// no real geometry needed.
// SPE-105: works in visual order rather than pane-index order, which
// stop being the same thing as soon as two panes are swapped.
function focusAdjacentPane(tab: Tab, key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown') {
  const order = visualPaneOrder(tab);
  const i = order.indexOf(focusedSession(tab));
  if (i < 0) return;
  let next = i;
  if (tab.layout === '2v') {
    if (key === 'ArrowLeft' || key === 'ArrowRight') next = i === 0 ? 1 : 0;
  } else if (tab.layout === '2h') {
    if (key === 'ArrowUp' || key === 'ArrowDown') next = i === 0 ? 1 : 0;
  } else if (tab.layout === '4') {
    // Grid order: 0 top-left, 1 top-right, 2 bottom-left, 3 bottom-right.
    if (key === 'ArrowLeft') next = i % 2 === 1 ? i - 1 : i;
    if (key === 'ArrowRight') next = i % 2 === 0 ? i + 1 : i;
    if (key === 'ArrowUp') next = i >= 2 ? i - 2 : i;
    if (key === 'ArrowDown') next = i < 2 ? i + 2 : i;
  }
  const target = order[next];
  if (target) focusPane(tab, paneIndexOf(tab, target));
}

let resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
window.addEventListener('resize', () => {
  if (resizeDebounceTimer) clearTimeout(resizeDebounceTimer);
  resizeDebounceTimer = setTimeout(() => {
    const tab = activeTabId ? tabs.get(activeTabId) : null;
    if (!tab) return;
    for (const s of allSessions(tab)) {
      if (!s.fitAddon || !s.term) continue;
      // Columns don't move, so this only ever adjusts rows. Kept
      // because a taller window really should show more lines.
      syncSessionSize(s);
    }
  }, 100);
});

// --- Text editor sessions (SPE-103) ---
// The editor used to be a fixed right-hand pane holding exactly one
// file for the whole app: it competed with the terminal for width, it
// could not hold two files at once, and closing it was the only way to
// get that width back. It's a session kind now, living in the same pane
// grid as terminals. So an editor can be a whole tab, or one pane of a
// split sitting next to a live shell, and it gets a real editing
// surface either way (document tabs, quick open, command palette,
// status bar) instead of a viewer bolted onto the side.

interface EditorDoc {
  id: string;
  // What the document tab shows: the file's basename, or "Untitled-N"
  // for a buffer that has never been written anywhere.
  title: string;
  path: string | null;
  // false means the file lives on the host behind remoteSessionId and
  // saving goes back out over SFTP.
  isLocal: boolean;
  remoteSessionId: string | null;
  // What kind of thing this document is. 'text' is everything Monaco
  // edits; 'pdf' is a document that is looked at rather than edited, and
  // carries a viewer instead of a buffer. A pdf document still has a
  // model, an empty one that is never shown: it keeps every path that
  // reads doc.model valid, and the handful that would *write* through it
  // are guarded by kind instead. The guards are the important half —
  // saving an empty buffer over a PDF would destroy the file.
  kind: 'text' | 'pdf' | 'image';
  pdf: PdfView | null;
  image: ImageView | null;
  // A Markdown file is a text document with a second face: the rendered
  // reading view. Present for .md files only; which face is showing is
  // markdown.mode, and the buffer behind both is the same model.
  markdown: MarkdownView | null;
  model: monaco.editor.ITextModel;
  viewState: monaco.editor.ICodeEditorViewState | null;
  // model.getAlternativeVersionId() as of the last open or save. Monaco
  // walks this value back on undo, so undoing every edit clears the
  // dirty marker rather than leaving it stuck on forever.
  savedVersionId: number;
  // Cached isDocDirty() result: the content listener fires on every
  // keystroke and only a flip is worth a re-render.
  dirty: boolean;
  // The editor pane holding this document, by its Session id.
  ownerPaneId: string;
}

// One live editor surface. Each gets its own Monaco instance rather
// than sharing one and swapping models: two editor panes can be on
// screen at the same time now, which a single instance can't do.
interface EditorPane {
  session: Session;
  editor: monaco.editor.IStandaloneCodeEditor;
  docIds: string[];
  activeDocId: string | null;
  root: HTMLDivElement;
  docBar: HTMLDivElement;
  // SPE-105: the folder opened as this pane's workspace, and the tree
  // showing it. null when the pane is just holding loose files.
  folder: string | null;
  // The area the Monaco host, the empty state and any PDF viewers share.
  body: HTMLDivElement;
  tree: HTMLDivElement;
  expanded: Set<string>;
  // One listing per directory, so collapsing and re-expanding a folder
  // doesn't go back to disk. Dropped wholesale by the refresh action.
  treeCache: Map<string, LocalFile[]>;
  recentBox: HTMLDivElement;
  statusBar: HTMLDivElement;
  // The cursor readout inside statusBar, rewritten in place as you
  // type rather than rebuilding the whole bar.
  positionEl: HTMLElement | null;
  // Find in files, while its box is open on this pane's tree.
  search?: TreeSearchState;
}

interface TreeSearchState {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  result: SearchResult | null;
  running: boolean;
}

const editorPanes = new Map<string, EditorPane>();
const editorDocs = new Map<string, EditorDoc>();
let editorDocCounter = 0;
let untitledCounter = 0;
// Where an "open this file" action lands when nothing in the active tab
// is an editor: the editor pane used last, so opening file after file
// from the remote browser keeps filling the same one instead of
// spraying new tabs across the bar.
let lastEditorPaneId: string | null = null;

// Editor preferences are per-person, not per-document, and live in
// localStorage alongside the other frontend-only toggles (highlighting,
// copy-on-select) rather than in backend settings.json, which is for
// things the Go side also reads.
type EditorPrefs = {
  wordWrap: boolean;
  minimap: boolean;
  whitespace: boolean;
  tabSize: number;
  insertSpaces: boolean;
  // Width of the workspace tree, shared by every editor pane. Absent
  // from prefs written before this existed, which the spread over
  // DEFAULT_EDITOR_PREFS fills in.
  treeWidth: number;
  // Which face a Markdown file opens with. Follows the last toggle, so
  // someone who keeps switching to source stops having to.
  markdownMode: MarkdownMode;
  // Zoom of the reading view, shared by every note the way Obsidian's
  // zoom is: 1 is the stylesheet's own size.
  markdownZoom: number;
};

const DEFAULT_EDITOR_PREFS: EditorPrefs = {
  wordWrap: false,
  minimap: true,
  whitespace: false,
  tabSize: 4,
  insertSpaces: true,
  treeWidth: 212,
  markdownMode: 'reading',
  markdownZoom: 1,
};

// Below this the header's five action glyphs collide with the folder
// name; above it the buffer starts losing more than the tree gains.
const TREE_WIDTH_MIN = 120;
const TREE_WIDTH_MAX = 600;

function applyTreeWidth(width: number) {
  const clamped = Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, Math.round(width)));
  editorPrefs.treeWidth = clamped;
  document.documentElement.style.setProperty('--editor-tree-w', `${clamped}px`);
}

function loadEditorPrefs(): EditorPrefs {
  try {
    return { ...DEFAULT_EDITOR_PREFS, ...JSON.parse(localStorage.getItem('xpecter-editor-prefs') || '{}') };
  } catch {
    return { ...DEFAULT_EDITOR_PREFS };
  }
}

const editorPrefs = loadEditorPrefs();

function saveEditorPrefs() {
  localStorage.setItem('xpecter-editor-prefs', JSON.stringify(editorPrefs));
}

// Published before any editor pane is built, so a tree opens at the
// stored width rather than flashing the default and jumping. Also
// re-clamps a width saved by an older build or hand-edited out of range.
applyTreeWidth(editorPrefs.treeWidth);

// Applies whatever the preference toggles changed to every open editor,
// the same way refreshAllTerminalThemes fans a change out to every live
// terminal.
function updateAllEditors(options: monaco.editor.IEditorOptions) {
  for (const pane of editorPanes.values()) pane.editor.updateOptions(options);
}

// Recently opened local files, most recent first. Remote files are
// deliberately not remembered: reopening one needs the SSH session it
// came from to still be up, and a list of paths that mostly fail to
// open is worse than no list at all.
const RECENT_FILES_LIMIT = 12;

function loadRecentFiles(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-editor-recent') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function rememberRecentFile(path: string) {
  const next = [path, ...loadRecentFiles().filter((entry) => entry !== path)].slice(0, RECENT_FILES_LIMIT);
  localStorage.setItem('xpecter-editor-recent', JSON.stringify(next));
}

// Handles both separators deliberately: local paths are Windows-shaped
// on Windows, remote paths are always POSIX, and both land here.
function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function dirName(path: string): string {
  const parts = path.split(/[\\/]/);
  parts.pop();
  return parts.join('/') || '.';
}

// Monaco already ships an extension and filename table for every
// language it bundles, so ask it rather than maintaining a hand-written
// map that quietly falls back to plaintext for whatever nobody
// remembered to add. The map this replaces covered six extensions.
function languageForPath(path: string | null): string {
  if (!path) return 'plaintext';
  const name = baseName(path).toLowerCase();
  const languages = monaco.languages.getLanguages();
  for (const lang of languages) {
    if (lang.filenames?.some((filename) => filename.toLowerCase() === name)) return lang.id;
  }
  if (!name.includes('.')) return 'plaintext';
  const ext = name.slice(name.lastIndexOf('.'));
  // Two languages claim .txt: Monaco's own plaintext, which has no
  // tokenizer at all, and the 'text' language registered further down,
  // which reads a log the way the terminal does. Monaco's is registered
  // first and would win a plain first-match loop, so plaintext is
  // treated as the fallback it is rather than as a candidate.
  let fallback: string | null = null;
  for (const lang of languages) {
    if (!lang.extensions?.some((entry) => entry.toLowerCase() === ext)) continue;
    if (lang.id === 'plaintext') {
      fallback = lang.id;
      continue;
    }
    return lang.id;
  }
  return fallback ?? 'plaintext';
}

function languageLabel(id: string): string {
  return monaco.languages.getLanguages().find((lang) => lang.id === id)?.aliases?.[0] || id;
}

// Transient message in the app's own status bar. The remote file
// browser reports through this too, and it can fire before any editor
// exists, so it deliberately lives outside the editor surface.
let statusFlashTimer: ReturnType<typeof setTimeout> | null = null;
function flashStatus(message: string, isError = false) {
  const el = document.getElementById('statusbar')!;
  el.textContent = message;
  el.style.color = isError ? 'var(--danger)' : 'var(--success)';
  if (statusFlashTimer) clearTimeout(statusFlashTimer);
  statusFlashTimer = setTimeout(() => {
    el.textContent = 'Xpecter';
    el.style.color = '';
  }, 2600);
}

// --- Editor pane lifecycle ---

// The editor counterpart of createTerminalForSession: turns one Session
// (a whole tab's primary session, or a split pane) into a live editor,
// reusing the wrapper and header a split pane already has.
// Dragging any pane's handle moves the shared width, so two trees on
// screen stay the same size. Mirrors setupSidebarResize's pointer
// handling, including capture, so a fast drag that leaves the 4px strip
// keeps resizing instead of stopping dead.
function attachTreeResize(handle: HTMLElement, tree: HTMLElement) {
  handle.addEventListener('dblclick', () => {
    applyTreeWidth(DEFAULT_EDITOR_PREFS.treeWidth);
    saveEditorPrefs();
  });

  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = tree.getBoundingClientRect().width;
    handle.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);

    const onPointerMove = (moveEvent: PointerEvent) => {
      applyTreeWidth(startWidth + moveEvent.clientX - startX);
    };

    const finishResize = () => {
      handle.classList.remove('dragging');
      handle.removeEventListener('pointermove', onPointerMove);
      handle.removeEventListener('pointerup', finishResize);
      handle.removeEventListener('pointercancel', finishResize);
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      // Written once at the end rather than on every pointermove, which
      // would hit localStorage a few hundred times per drag.
      saveEditorPrefs();
      // The buffer just changed width and Monaco does not watch for it.
      for (const pane of editorPanes.values()) pane.editor.layout();
    };
    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', finishResize);
    handle.addEventListener('pointercancel', finishResize);
  });
}

function createEditorForSession(session: Session, tab: Tab) {
  ensurePaneGrid(tab);

  let wrapper = session.container;
  if (wrapper) {
    wrapper.querySelector('.pane-landing')?.remove();
  } else {
    wrapper = document.createElement('div');
    wrapper.className = 'pane-wrapper';
    wrapper.appendChild(buildPaneHeader(session, tab));
    preparePaneWrapper(wrapper, session, tab);
    tab.paneGrid!.appendChild(wrapper);
  }

  const root = document.createElement('div');
  root.className = 'editor-view empty';

  const docBar = document.createElement('div');
  docBar.className = 'editor-doc-bar';

  const body = document.createElement('div');
  body.className = 'editor-body';
  const host = document.createElement('div');
  host.className = 'editor-host';
  const empty = document.createElement('div');
  empty.className = 'editor-empty';
  const blurb = document.createElement('div');
  const heading = document.createElement('h2');
  heading.textContent = 'Text editor';
  const sub = document.createElement('p');
  sub.textContent = 'Edit files on this machine, or on any host you have connected.';
  blurb.append(heading, sub);
  const actions = document.createElement('div');
  actions.className = 'editor-empty-actions';
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.textContent = 'New File';
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'secondary';
  openBtn.textContent = 'Open File…';
  const folderBtn = document.createElement('button');
  folderBtn.type = 'button';
  folderBtn.className = 'secondary';
  folderBtn.textContent = 'Open Folder…';
  actions.append(newBtn, openBtn, folderBtn);
  const recentBox = document.createElement('div');
  recentBox.className = 'editor-recent';
  empty.append(blurb, actions, recentBox);
  body.append(host, empty);

  // SPE-105: the workspace tree lives beside the buffer, inside the
  // pane, so a split can hold a folder on one side and a shell on the
  // other without either borrowing space from the app chrome.
  const tree = document.createElement('div');
  tree.className = 'editor-tree';
  // Shares .resize-handle with the sidebar's, so the cursor and the
  // accent-on-hover behave the same in both places.
  const treeResize = document.createElement('div');
  treeResize.className = 'resize-handle editor-tree-resize';
  treeResize.title = 'Drag to resize, double-click to reset';
  attachTreeResize(treeResize, tree);
  const main = document.createElement('div');
  main.className = 'editor-main';
  main.append(tree, treeResize, body);

  const statusBar = document.createElement('div');
  statusBar.className = 'editor-statusbar';

  root.append(docBar, main, statusBar);
  wrapper.appendChild(root);

  const instance = monaco.editor.create(host, {
    // No model until a document is actually opened. The empty state
    // covers that case; a blank untitled buffer conjured up front would
    // sit in every new editor whether or not it was wanted.
    model: null,
    theme: monacoTheme(currentTheme()),
    automaticLayout: true,
    // SPE-78: shares appSettings.fontSize with the terminal, a
    // confirmed choice rather than an independent editor font size.
    fontSize: appSettings.fontSize || FONT_SIZE_DEFAULT,
    fontFamily: fontStack(appSettings.fontFamily || FONT_OPTIONS[0].value),
    fontLigatures: true,
    minimap: { enabled: editorPrefs.minimap },
    wordWrap: editorPrefs.wordWrap ? 'on' : 'off',
    renderWhitespace: editorPrefs.whitespace ? 'all' : 'selection',
    tabSize: editorPrefs.tabSize,
    insertSpaces: editorPrefs.insertSpaces,
    // A file that already uses a different indent style keeps it,
    // rather than the preference silently reformatting somebody else's
    // config the first time you press Tab in it.
    detectIndentation: true,
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    cursorBlinking: 'smooth',
    cursorSmoothCaretAnimation: 'on',
    multiCursorModifier: 'alt',
    renderLineHighlight: 'all',
    bracketPairColorization: { enabled: true },
    guides: { bracketPairs: true, indentation: true },
    stickyScroll: { enabled: true },
    linkedEditing: true,
    padding: { top: 6, bottom: 6 },
    scrollbar: { verticalScrollbarSize: 11, horizontalScrollbarSize: 11, useShadows: false },
    find: { addExtraSpaceOnTop: false, seedSearchStringFromSelection: 'selection' },
  });

  const pane: EditorPane = {
    session,
    editor: instance,
    docIds: [],
    activeDocId: null,
    root,
    docBar,
    body,
    folder: null,
    tree,
    expanded: new Set<string>(),
    treeCache: new Map<string, LocalFile[]>(),
    recentBox,
    statusBar,
    positionEl: null,
  };
  editorPanes.set(session.id, pane);
  // A pane opened after the wallpaper was set has to pick it up too,
  // not only the ones that were on screen when it changed.
  applyEditorWallpaperToPane(pane);

  session.mode = 'editor';
  session.label = 'Editor';
  session.container = wrapper;
  if (session === tab) tab.label = 'Editor';

  newBtn.onclick = () => { newUntitledDoc(pane); };
  openBtn.onclick = () => { void openLocalFile(undefined, pane); };
  folderBtn.onclick = () => { void chooseFolder(pane); };

  instance.onDidChangeCursorPosition(() => updateStatusPosition(pane));
  instance.onDidChangeCursorSelection(() => updateStatusPosition(pane));
  instance.onDidChangeModelLanguage(() => renderEditorStatusBar(pane));
  instance.onDidChangeModelOptions(() => renderEditorStatusBar(pane));
  instance.onDidFocusEditorText(() => {
    lastEditorPaneId = session.id;
    const owner = tabs.get(session.ownerTabId);
    if (owner) focusPane(owner, paneIndexOf(owner, session));
  });
  registerEditorKeybindings(pane);

  // Right-click on a viewer — the reading view, a PDF, an image — gets
  // a small menu of its own. Monaco keeps its own menu, which Print is
  // added to in registerEditorKeybindings.
  body.addEventListener('contextmenu', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target || host.contains(target)) return;
    const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
    if (!doc) return;
    event.preventDefault();
    const items = [{ label: 'Print…', run: () => { void printDoc(doc); } }];
    if (doc.markdown) {
      items.push({ label: doc.markdown.mode === 'reading' ? 'Edit source' : 'Reading view', run: () => toggleMarkdownMode(doc) });
    }
    if (doc.path && doc.kind !== 'text') {
      items.push({ label: 'Open outside Xpecter', run: () => { void openViewerExternally(doc); } });
    }
    showPaneContextMenu(event.clientX, event.clientY, items);
  });

  renderDocBar(pane);
  applyActiveDoc(pane);
  renderTabBar();
}

// Called from closeSessionBackend, which already handles every other
// session kind's teardown.
function disposeEditorPane(session: Session) {
  const pane = editorPanes.get(session.id);
  if (!pane) return;
  pane.editor.setModel(null);
  for (const docId of pane.docIds) {
    const doc = editorDocs.get(docId);
    if (!doc) continue;
    editorDocs.delete(docId);
    // The same teardown discardDoc gives one document. A viewer holds a
    // PDF.js document and its worker, a decoded image, or a pending
    // render timer, and none of those go with the model: closing a tab
    // full of PDFs used to leak every one, and a Markdown timer fired
    // later against a disposed model.
    if (doc.pdf) destroyPdfView(doc.pdf);
    if (doc.image) destroyImageView(doc.image);
    if (doc.markdown) destroyMarkdownView(doc.markdown);
    doc.model.dispose();
  }
  pane.editor.dispose();
  editorPanes.delete(session.id);
  if (lastEditorPaneId === session.id) lastEditorPaneId = null;
  // Closing an editor pane retires whatever folder it was showing, and
  // with it any watch nothing else still needs.
  syncWatchedDirs();
}

// Every unsaved buffer in one editor pane, asked about one at a time.
// Returns false the moment one is cancelled, leaving the pane and
// everything in it exactly as it was.
async function confirmCloseEditorSession(session: Session): Promise<boolean> {
  const pane = editorPanes.get(session.id);
  if (!pane) return true;
  for (const docId of [...pane.docIds]) {
    const doc = editorDocs.get(docId);
    if (!doc || !doc.dirty) continue;
    setActiveDoc(pane, doc.id);
    const answer = await confirmDiscard(doc);
    if (answer === 'cancel') return false;
    if (answer === 'save' && !(await saveDoc(doc))) return false;
  }
  return true;
}

// The editor a keyboard command or the quick pick acts on: the focused
// pane of the active tab, when that pane happens to be an editor.
function focusedEditorPane(): EditorPane | null {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  // focusedPaneIndex can outlive the pane it points at for a tick while
  // one is closing, and this runs from a document-wide keydown
  // listener, where a throw would take every editor shortcut with it.
  const session = tab ? focusedSession(tab) : null;
  return session ? editorPanes.get(session.id) ?? null : null;
}


// A viewer document — a PDF, an image — is never dirty: there is no
// buffer to have changed, and saying otherwise would put a
// close-confirmation in front of a document that has nothing to lose.
function isDocDirty(doc: EditorDoc): boolean {
  if (doc.kind !== 'text') return false;
  return doc.model.getAlternativeVersionId() !== doc.savedVersionId;
}

// A dirty buffer anywhere in a tab is worth a marker on the tab itself,
// including when the editor is one pane of a split next to a shell and
// its own pane header is off screen behind another tab.
function editorDirtyMarker(tab: Tab): string {
  const dirty = allSessions(tab).some((session) => {
    const pane = editorPanes.get(session.id);
    return !!pane && pane.docIds.some((docId) => editorDocs.get(docId)?.dirty);
  });
  return dirty ? ' •' : '';
}

function editorTabLabel(tab: Tab): string {
  return `\u{1F4DD} ${tab.label}`;
}

function revealEditorPane(pane: EditorPane) {
  const tab = tabs.get(pane.session.ownerTabId);
  if (!tab) return;
  switchToTab(tab.id);
  focusPane(tab, paneIndexOf(tab, pane.session));
  pane.editor.focus();
}

// A whole tab that is an editor, reusing the blank tab a New Session
// flow just created rather than leaving an empty "New Tab" beside it.
function newEditorTabPane(): EditorPane {
  const current = activeTabId ? tabs.get(activeTabId) : null;
  const tab = current && current.mode === 'pending' && !current.isHome && current.extraPanes.length === 0
    ? current
    : createPendingTab();
  switchToTab(tab.id);
  createEditorForSession(tab, tab);
  switchToTab(tab.id);
  return editorPanes.get(tab.id)!;
}

// The pane an open was aimed at, if it is still on screen. A load can
// take a while (a large file over SFTP) and outlive the pane it was
// meant for; landing the document in a pane that had been closed left
// it registered but unreachable, and the file could not be opened
// again until a restart.
function paneStillOpen(pane: EditorPane | undefined): EditorPane | null {
  if (!pane) return null;
  return editorPanes.get(pane.session.id) === pane ? pane : null;
}

// Where an open-file action should land.
function editorPaneForOpening(): EditorPane {
  const focused = focusedEditorPane();
  if (focused) return focused;
  const last = lastEditorPaneId ? editorPanes.get(lastEditorPaneId) : null;
  if (last) {
    revealEditorPane(last);
    return last;
  }
  for (const pane of editorPanes.values()) {
    revealEditorPane(pane);
    return pane;
  }
  return newEditorTabPane();
}

// --- PDF documents ---
//
// A PDF opened here used to be handed straight to whatever the OS uses
// for one, which is a reasonable answer for a spreadsheet and a poor one
// for the file you are actually working with: the datasheet next to the
// switch you are configuring, the runbook you are following, the report
// you just generated on a host. Sending those to another window loses
// the one thing this app is for, which is having everything in front of
// you at once.
//
// So a PDF is a document like any other. It gets a tab, it sits in the
// same pane, it opens from the workspace tree and from the SFTP browser,
// and a PDF on a host opens without being downloaded first.
//
// Rendered with PDF.js rather than by handing the bytes to the webview's
// own viewer. Xpecter runs on three platforms and only two of them have
// one: WebKitGTK ships no PDF support at all, so the built-in route
// would have been a feature that silently did nothing on Linux.
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// PDF.js fetches these for a document that names one of the 14 standard
// fonts without embedding it. Resolved against the document base rather
// than written as an absolute path, so it survives being served from
// whichever scheme and root each platform's webview uses.
const PDF_STANDARD_FONTS = new URL('pdfjs/standard_fonts/', document.baseURI).href;

const PDF_MIN_SCALE = 0.25;
const PDF_MAX_SCALE = 6;

type PdfView = {
  file: PDFDocumentProxy;
  container: HTMLDivElement;
  pagesBox: HTMLDivElement;
  zoomLabel: HTMLSpanElement;
  pageLabel: HTMLSpanElement;
  scale: number;
  // Page one's size at scale 1, used to size the placeholder boxes for
  // pages that have not been rendered yet. A document whose pages differ
  // in size will have its later placeholders slightly wrong until they
  // are rendered, at which point each takes its own real size.
  baseWidth: number;
  baseHeight: number;
  // Bumped on every zoom. A render already in flight when the scale
  // changed discards its result rather than painting a page at the size
  // nothing else on screen is using any more.
  generation: number;
  observer: IntersectionObserver;
};

// Pages are rendered as they come into view rather than all at once. A
// 400-page manual is otherwise several hundred canvases and a few
// seconds of frozen window before anything appears.
function observePdfPages(view: PdfView) {
  for (const box of Array.from(view.pagesBox.children) as HTMLElement[]) {
    view.observer.unobserve(box);
    view.observer.observe(box);
  }
}

async function renderPdfPage(view: PdfView, box: HTMLElement) {
  if (box.dataset.rendering === 'yes' || box.firstElementChild) return;
  box.dataset.rendering = 'yes';
  const generation = view.generation;
  try {
    const page = await view.file.getPage(Number(box.dataset.page));
    if (generation !== view.generation) return;
    // Rendered at the display's real pixel density and then scaled back
    // down in CSS, so text is sharp on a HiDPI screen instead of being
    // drawn at a third of the resolution the monitor has.
    const ratio = window.devicePixelRatio || 1;
    const viewport = page.getViewport({ scale: view.scale * ratio });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
    canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;
    await page.render({ canvas, viewport }).promise;
    if (generation !== view.generation) return;
    box.replaceChildren(canvas);
    box.style.width = canvas.style.width;
    box.style.height = canvas.style.height;
  } catch (err) {
    // One page that will not draw is not a reason to lose the document.
    // It says so in place, which is more use than an empty rectangle.
    if (generation === view.generation) {
      const note = document.createElement('div');
      note.className = 'pdf-page-error';
      note.textContent = `Page ${box.dataset.page} could not be drawn: ${err}`;
      box.replaceChildren(note);
    }
  } finally {
    delete box.dataset.rendering;
  }
}

function setPdfScale(view: PdfView, scale: number) {
  const next = Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_SCALE, scale));
  if (Math.abs(next - view.scale) < 0.001) return;
  view.scale = next;
  view.generation += 1;
  view.zoomLabel.textContent = `${Math.round(next * 100)}%`;
  for (const box of Array.from(view.pagesBox.children) as HTMLElement[]) {
    box.replaceChildren();
    delete box.dataset.rendering;
    box.style.width = `${view.baseWidth * next}px`;
    box.style.height = `${view.baseHeight * next}px`;
  }
  observePdfPages(view);
}

// Zooms by a multiplier while keeping the point under (clientX, clientY)
// pinned, which is what makes a pinch feel like it is pulling the page
// rather than jumping to the middle. The content point beneath the
// cursor is found before the scale changes and put back under it after,
// treating the layout as scaling uniformly — the fixed inter-page gaps
// make that an approximation, but a small enough one to be invisible at
// any single step.
function zoomPdfAt(view: PdfView, factor: number, clientX: number, clientY: number) {
  const rect = view.pagesBox.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const contentX = view.pagesBox.scrollLeft + px;
  const contentY = view.pagesBox.scrollTop + py;
  const before = view.scale;
  setPdfScale(view, before * factor);
  const ratio = view.scale / before;
  if (ratio === 1) return; // clamped at a limit, nothing moved
  view.pagesBox.scrollLeft = contentX * ratio - px;
  view.pagesBox.scrollTop = contentY * ratio - py;
  updatePdfPageLabel(view);
}

// --- Shared zoom gestures, for every viewer that zooms ---
//
// The PDF viewer and the image viewer want the identical set of inputs:
// pinch on a trackpad or touchscreen, Ctrl+wheel on a mouse, and the
// keyboard Ctrl +/-/0 a browser trains everyone to expect. A viewer
// supplies the two things those inputs cannot know — how to zoom toward
// a point, and what "reset" means for it — and this wires the rest.
type ZoomController = {
  // The scrolling element the gestures listen on and the keys reach once
  // it holds focus. contains() against it is also how the keyboard
  // router finds which viewer a keystroke belongs to.
  surface: HTMLElement;
  zoomAt: (factor: number, clientX: number, clientY: number) => void;
  reset: () => void;
};

const ZOOM_KEY_STEP = 1.2;

function touchDistance(a: Touch, b: Touch): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

// Zoom around the middle of the surface, for the keyboard, which has no
// pointer to zoom toward.
function zoomFromCenter(z: ZoomController, factor: number) {
  const r = z.surface.getBoundingClientRect();
  z.zoomAt(factor, r.left + r.width / 2, r.top + r.height / 2);
}

function wireZoomGestures(z: ZoomController) {
  // Marks the surface for the window-level Ctrl+wheel handler, which
  // otherwise claims the gesture for the terminal font before it gets
  // here.
  z.surface.dataset.zoomSurface = 'true';
  // Deltas that arrive within one frame — a trackpad pinch fires a burst
  // of them — collapse into a single application, so the viewer redraws
  // at most once per frame however fast the gesture.
  let pending: { factor: number; x: number; y: number } | null = null;
  const queue = (factor: number, x: number, y: number) => {
    if (pending) {
      pending.factor *= factor;
      pending.x = x;
      pending.y = y;
      return;
    }
    pending = { factor, x, y };
    requestAnimationFrame(() => {
      const p = pending;
      pending = null;
      if (p) z.zoomAt(p.factor, p.x, p.y);
    });
  };

  // Chromium (and so WebView2) delivers a trackpad pinch as a wheel event
  // with ctrlKey set, which is also how a mouse's Ctrl+wheel arrives —
  // both zoom the document. preventDefault stops the webview zooming its
  // whole self instead.
  z.surface.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return; // an ordinary scroll; leave it to the surface
    e.preventDefault();
    // exp keeps the step multiplicative and symmetric, so zooming in then
    // out by the same amount returns to where it started. A mouse notch
    // is 100 units in pixel mode (about 3 in line mode, 1 in page mode,
    // normalised here the way the terminal's handler does), and lands
    // at roughly 13% per notch; a trackpad pinch arrives as many small
    // deltas and adds up to a smooth glide at the same rate.
    const perUnit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 100 : 1;
    queue(Math.exp(-e.deltaY * perUnit * 0.0012), e.clientX, e.clientY);
  }, { passive: false });

  let pinch = 0;
  z.surface.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) pinch = touchDistance(e.touches[0], e.touches[1]);
  }, { passive: true });
  z.surface.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2) return;
    e.preventDefault(); // a two-finger gesture here is a zoom, not a pan
    const distance = touchDistance(e.touches[0], e.touches[1]);
    if (pinch > 0) {
      queue(distance / pinch,
        (e.touches[0].clientX + e.touches[1].clientX) / 2,
        (e.touches[0].clientY + e.touches[1].clientY) / 2);
    }
    pinch = distance;
  }, { passive: false });
  z.surface.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) pinch = 0;
  }, { passive: true });

  // Ctrl/Cmd +/-/0. stopPropagation keeps the app's global handler from
  // also reading these as the terminal font-zoom shortcut: while a viewer
  // holds focus, the keys are the viewer's. '=' is the unshifted '+', the
  // same forgiving pair browsers accept.
  z.surface.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key === '=' || e.key === '+') zoomFromCenter(z, ZOOM_KEY_STEP);
    else if (e.key === '-' || e.key === '_') zoomFromCenter(z, 1 / ZOOM_KEY_STEP);
    else if (e.key === '0') z.reset();
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
}

// The scale that puts a page across the width available, which is what
// most people want from a PDF most of the time and what the viewer opens
// at. Guarded against being called before the pane has been laid out,
// where clientWidth is 0 and the answer would be a page of no width.
function pdfFitWidthScale(view: PdfView): number {
  const available = view.pagesBox.clientWidth - 40;
  if (available < 80) return view.scale;
  return available / view.baseWidth;
}

// Which page you are looking at: the last one whose top edge is at or
// above the middle of the viewport. Cheaper and steadier than asking the
// observer, which reports several pages at once during a fast scroll.
function updatePdfPageLabel(view: PdfView) {
  // offsetTop is measured from the positioned ancestor, which is the
  // viewer container and includes the toolbar above the scroll box;
  // scrollTop is measured from the scroll box's own content. Subtracting
  // the box's own offset puts both in the same space.
  const origin = view.pagesBox.offsetTop;
  const middle = view.pagesBox.scrollTop + view.pagesBox.clientHeight / 2;
  let current = 1;
  for (const box of Array.from(view.pagesBox.children) as HTMLElement[]) {
    if (box.offsetTop - origin <= middle) current = Number(box.dataset.page);
    else break;
  }
  view.pageLabel.textContent = `Page ${current} of ${view.file.numPages}`;
}

function pdfBarButton(label: string, title: string, run: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pdf-bar-btn';
  button.textContent = label;
  button.title = title;
  button.onclick = run;
  return button;
}

async function buildPdfView(pane: EditorPane, doc: EditorDoc, bytes: Uint8Array): Promise<PdfView> {
  const file = await pdfjs.getDocument({ data: bytes, standardFontDataUrl: PDF_STANDARD_FONTS }).promise;
  let base;
  try {
    const first = await file.getPage(1);
    base = first.getViewport({ scale: 1 });
  } catch (err) {
    // getDocument parsed the header and getPage did not. Destroying the
    // document takes the worker with it; without this a damaged file
    // would leave one running for the rest of the session.
    void file.destroy();
    throw err;
  }

  const container = document.createElement('div');
  container.className = 'editor-pdf';
  const bar = document.createElement('div');
  bar.className = 'pdf-bar';
  const pagesBox = document.createElement('div');
  pagesBox.className = 'pdf-pages';
  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'pdf-bar-zoom';
  const pageLabel = document.createElement('span');
  pageLabel.className = 'pdf-bar-page';

  const view: PdfView = {
    file,
    container,
    pagesBox,
    zoomLabel,
    pageLabel,
    scale: 1,
    baseWidth: base.width,
    baseHeight: base.height,
    generation: 0,
    observer: new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) void renderPdfPage(view, entry.target as HTMLElement);
      }
      // Deliberately outside the loop: the observer fires in bursts
      // during a scroll and the label only needs the final answer.
    }, { root: pagesBox, rootMargin: '300px 0px' }),
  };

  bar.append(
    pdfBarButton('−', 'Zoom out', () => setPdfScale(view, view.scale / 1.2)),
    zoomLabel,
    pdfBarButton('+', 'Zoom in', () => setPdfScale(view, view.scale * 1.2)),
    pdfBarButton('Fit', 'Fit the page to the width of the pane', () => setPdfScale(view, pdfFitWidthScale(view))),
    pdfBarButton('100%', 'Actual size', () => setPdfScale(view, 1)),
    pageLabel,
  );
  if (doc.path) {
    const external = pdfBarButton('Open outside', 'Open in the application your system uses for PDFs', () => {
      void openViewerExternally(doc);
    });
    external.classList.add('pdf-bar-right');
    bar.appendChild(external);
  }

  for (let n = 1; n <= file.numPages; n += 1) {
    const box = document.createElement('div');
    box.className = 'pdf-page';
    box.dataset.page = String(n);
    pagesBox.appendChild(box);
  }

  container.append(bar, pagesBox);
  pane.body.appendChild(container);
  pagesBox.addEventListener('scroll', () => updatePdfPageLabel(view));
  // Focusable so the keyboard zoom keys reach it; a click on a page,
  // which is not itself focusable, lands focus here.
  pagesBox.tabIndex = 0;
  wireZoomGestures({
    surface: pagesBox,
    zoomAt: (factor, x, y) => zoomPdfAt(view, factor, x, y),
    reset: () => fitPdfToWidth(view),
  });

  zoomLabel.textContent = '100%';
  for (const box of Array.from(pagesBox.children) as HTMLElement[]) {
    box.style.width = `${base.width}px`;
    box.style.height = `${base.height}px`;
  }
  // Not fitted to the pane here: this container is still display:none
  // until applyActiveDoc shows it, so every width on it measures zero.
  // fitPdfToWidth is called once it is on screen.
  return view;
}

// Sizes the document to the pane, which is what a viewer should open at
// and what the Fit button repeats. Reading clientWidth forces the layout
// that has been pending since the container was shown, so this is
// accurate as soon as the viewer is visible and not before.
function fitPdfToWidth(view: PdfView) {
  const fitted = pdfFitWidthScale(view);
  if (Math.abs(fitted - view.scale) > 0.001) setPdfScale(view, fitted);
  else observePdfPages(view);
  updatePdfPageLabel(view);
}

function destroyPdfView(view: PdfView) {
  view.observer.disconnect();
  view.container.remove();
  // Tears down the worker's copy of the document as well as this side's.
  // Without it a PDF closed and reopened all afternoon leaks both.
  void view.file.destroy();
}

// Hands whatever a viewer is showing to the system application for it —
// the PDF client, the image viewer — over the local path or, for a
// remote file, the download-and-open route OpenRemoteFile already has.
async function openViewerExternally(doc: EditorDoc) {
  if (!doc.path) return;
  try {
    if (doc.isLocal) {
      await App.OpenLocalPathExternally(doc.path);
    } else if (doc.remoteSessionId) {
      await App.OpenRemoteFile(doc.remoteSessionId, doc.path);
    }
    flashStatus(`Opened ${doc.title} outside Xpecter`);
  } catch (err) {
    flashStatus(`Could not open ${doc.title}: ${err}`, true);
  }
}

// --- Image documents ---
//
// Images open in a viewer of their own, the same way PDFs do, rather
// than being handed to the OS: a screenshot on a jump host, an exported
// diagram, a photo dropped in a working folder are all things worth
// seeing without leaving the window. It is a plainer viewer than the
// PDF one because an image is a single element — one <img>, sized by a
// scale — so it needs no worker, no lazy paging, only the same fit,
// zoom, and pinch/Ctrl-zoom the PDF viewer has.
//
// The extensions are the ones a Chromium webview renders. TIFF, PSD and
// the like are left to the system application: the viewer would show a
// broken image for them, which is worse than not offering to.
const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg', '.avif',
]);

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.avif': 'image/avif',
};

const IMAGE_MIN_SCALE = 0.05;
const IMAGE_MAX_SCALE = 20;

type ImageView = {
  container: HTMLDivElement;
  surface: HTMLDivElement;
  img: HTMLImageElement;
  zoomLabel: HTMLSpanElement;
  scale: number;
  naturalWidth: number;
  naturalHeight: number;
};

function setImageScale(view: ImageView, scale: number) {
  const next = Math.min(IMAGE_MAX_SCALE, Math.max(IMAGE_MIN_SCALE, scale));
  view.scale = next;
  view.img.style.width = `${view.naturalWidth * next}px`;
  view.img.style.height = `${view.naturalHeight * next}px`;
  view.zoomLabel.textContent = `${Math.round(next * 100)}%`;
}

// Anchored zoom, the same idea as the PDF viewer's: the content point
// under the cursor is put back under it after the scale changes, so the
// image grows toward the pointer rather than jumping to the middle.
function zoomImageAt(view: ImageView, factor: number, clientX: number, clientY: number) {
  const rect = view.surface.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const contentX = view.surface.scrollLeft + px;
  const contentY = view.surface.scrollTop + py;
  const before = view.scale;
  setImageScale(view, before * factor);
  const ratio = view.scale / before;
  if (ratio === 1) return;
  view.surface.scrollLeft = contentX * ratio - px;
  view.surface.scrollTop = contentY * ratio - py;
}

// The scale that shows the whole image inside the pane, never above 100%
// (blowing a small image up to fill the pane on open is not what anyone
// wants — that is what zoom is for). Guarded against a zero-sized pane,
// which is what the surface measures at before it is shown.
function imageFitScale(view: ImageView): number {
  const availW = view.surface.clientWidth - 32;
  const availH = view.surface.clientHeight - 32;
  if (availW < 40 || availH < 40) return view.scale;
  return Math.min(1, availW / view.naturalWidth, availH / view.naturalHeight);
}

function fitImageToPane(view: ImageView) {
  setImageScale(view, imageFitScale(view));
}

function buildImageView(pane: EditorPane, dataUrl: string): Promise<ImageView> {
  return new Promise((resolve, reject) => {
    const container = document.createElement('div');
    container.className = 'editor-image';
    const bar = document.createElement('div');
    bar.className = 'pdf-bar'; // the same toolbar styling the PDF viewer uses
    const surface = document.createElement('div');
    surface.className = 'image-surface';
    surface.tabIndex = 0;
    const img = document.createElement('img');
    img.className = 'image-el';
    img.draggable = false;
    surface.appendChild(img);

    const zoomLabel = document.createElement('span');
    zoomLabel.className = 'pdf-bar-zoom';

    img.onload = () => {
      const view: ImageView = {
        container, surface, img, zoomLabel,
        scale: 1,
        naturalWidth: img.naturalWidth || 1,
        naturalHeight: img.naturalHeight || 1,
      };
      const button = (label: string, title: string, run: () => void) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pdf-bar-btn';
        b.textContent = label;
        b.title = title;
        b.onclick = run;
        return b;
      };
      bar.append(
        button('−', 'Zoom out', () => zoomFromCenter(imageZoom(view), 1 / 1.2)),
        zoomLabel,
        button('+', 'Zoom in', () => zoomFromCenter(imageZoom(view), 1.2)),
        button('Fit', 'Fit the image to the pane', () => fitImageToPane(view)),
        button('100%', 'Actual size', () => setImageScale(view, 1)),
      );
      container.append(bar, surface);
      pane.body.appendChild(container);
      wireZoomGestures(imageZoom(view));
      resolve(view);
    };
    img.onerror = () => reject(new Error('the image could not be decoded'));
    img.src = dataUrl;
  });
}

// The image viewer's ZoomController, made on demand so the buttons and
// the gesture wiring share one definition of what zoom means here.
function imageZoom(view: ImageView): ZoomController {
  return {
    surface: view.surface,
    zoomAt: (factor, x, y) => zoomImageAt(view, factor, x, y),
    reset: () => fitImageToPane(view),
  };
}

function destroyImageView(view: ImageView) {
  // Release the decoded image; the data URL is large and there is no
  // reason to hold it once the tab is gone.
  view.img.src = '';
  view.container.remove();
}

async function openImageFile(path: string, isLocal: boolean, remoteSessionId: string | null, into?: EditorPane) {
  const already = findOpenDoc(path, isLocal, remoteSessionId);
  if (already) {
    revealDoc(already);
    return;
  }
  const name = baseName(path);
  flashStatus(`Opening ${name}…`);
  let dataUrl: string;
  try {
    if (isLocal) {
      // ReadImageFile already returns a data: URL with the right MIME,
      // the same call the wallpaper picker uses.
      dataUrl = await App.ReadImageFile(path);
    } else {
      const mime = IMAGE_MIME[extensionOf(path)] ?? 'application/octet-stream';
      dataUrl = `data:${mime};base64,${await App.ReadRemoteFileBase64(remoteSessionId!, path)}`;
    }
  } catch (err) {
    flashStatus(`Open failed: ${err}`, true);
    return;
  }
  // Checked again on the far side of the load: a second click while it
  // was in flight may have opened the same file already.
  const openedMeanwhile = findOpenDoc(path, isLocal, remoteSessionId);
  if (openedMeanwhile) {
    revealDoc(openedMeanwhile);
    return;
  }

  const pane = paneStillOpen(into) ?? editorPaneForOpening();
  const doc = createDoc(pane, { title: name, path, isLocal, remoteSessionId, content: '', kind: 'image' });
  try {
    doc.image = await buildImageView(pane, dataUrl);
  } catch (err) {
    discardDoc(doc);
    flashStatus(`${name} could not be shown as an image: ${err}`, true);
    return;
  }
  if (isLocal) rememberRecentFile(path);
  setActiveDoc(pane, doc.id);
  fitImageToPane(doc.image);
  renderDocBar(pane);
  flashStatus(`Opened ${name}`);
}


// atob gives back a string of char codes, one per byte, which is the
// only shape the bridge can carry binary in. Copied out a byte at a
// time because there is no faster primitive for it that every webview
// this ships on agrees about.
function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function openPdfFile(path: string, isLocal: boolean, remoteSessionId: string | null, into?: EditorPane) {
  const already = findOpenDoc(path, isLocal, remoteSessionId);
  if (already) {
    revealDoc(already);
    return;
  }
  const name = baseName(path);
  flashStatus(`Opening ${name}…`);
  let encoded: string;
  try {
    encoded = isLocal
      ? await App.ReadLocalFileBase64(path)
      : await App.ReadRemoteFileBase64(remoteSessionId!, path);
  } catch (err) {
    flashStatus(`Open failed: ${err}`, true);
    return;
  }
  const openedMeanwhile = findOpenDoc(path, isLocal, remoteSessionId);
  if (openedMeanwhile) {
    revealDoc(openedMeanwhile);
    return;
  }

  const pane = paneStillOpen(into) ?? editorPaneForOpening();
  const doc = createDoc(pane, { title: name, path, isLocal, remoteSessionId, content: '', kind: 'pdf' });
  try {
    doc.pdf = await buildPdfView(pane, doc, base64ToBytes(encoded));
  } catch (err) {
    // A password-protected or damaged file lands here. The tab is taken
    // back rather than left open on nothing, and the offer to hand it to
    // the system viewer is worth making: it may well open there.
    discardDoc(doc);
    flashStatus(`${name} could not be opened as a PDF: ${err}`, true);
    return;
  }
  if (isLocal) rememberRecentFile(path);
  // Shown first, then sized: the fit is measured off a laid-out pane.
  setActiveDoc(pane, doc.id);
  fitPdfToWidth(doc.pdf);
  renderDocBar(pane);
  flashStatus(`Opened ${name}`);
}

// --- Markdown documents ---
//
// A .md file is read far more often than it is edited, and what is in
// it is written to be read rendered: the runbook you are following, the
// notes on a host, a vault of them. So a Markdown document has two
// faces on the same buffer. The reading view is the rendered note, the
// way Obsidian shows one: callouts, wikilinks that open the note they
// name, tasks you can tick off, images off disk, the front matter as a
// properties table. Source is Monaco on the same model. Ctrl+E flips
// between them, and the face a file opens with follows the last flip.
//
// The rendering itself is in markdown.ts. What lives here is the part
// that needs the editor: which file [[Note]] is, how an image gets off
// disk and into an <img>, how a tick lands back in the buffer.

type MarkdownMode = 'reading' | 'source';

type MarkdownView = {
  container: HTMLDivElement;
  // The scrolling area. Focusable, so PageDown and Ctrl+E work as soon
  // as the note is on screen.
  body: HTMLDivElement;
  page: HTMLDivElement;
  mode: MarkdownMode;
  // The buffer changed while the reading view was not showing, so it
  // is rendered on the way back rather than on every keystroke.
  stale: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  // Bumped per render: an image that finishes loading for a render that
  // has since been replaced is dropped rather than put into the new one.
  generation: number;
  // Resolved image data, by the src as written, so a re-render after a
  // keystroke does not read every picture off disk again.
  assets: Map<string, Promise<string | null>>;
  // Re-applies the zoomed width when the pane changes size, or when the
  // view first gets a size.
  resize: ResizeObserver;
};

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkd']);

function isMarkdownPath(path: string | null): boolean {
  return !!path && MARKDOWN_EXTENSIONS.has(extensionOf(path));
}

function buildMarkdownView(pane: EditorPane, doc: EditorDoc): MarkdownView {
  const container = document.createElement('div');
  container.className = 'editor-markdown';
  // Code blocks in the note use the editor's own monospace face.
  container.style.setProperty('--md-mono', fontStack(appSettings.fontFamily || FONT_OPTIONS[0].value));
  const body = document.createElement('div');
  body.className = 'md-body';
  body.tabIndex = 0;
  const page = document.createElement('div');
  page.className = 'md-page';
  body.appendChild(page);
  container.appendChild(body);
  pane.body.appendChild(container);
  const view: MarkdownView = {
    container,
    body,
    page,
    mode: editorPrefs.markdownMode === 'source' ? 'source' : 'reading',
    stale: true,
    timer: null,
    generation: 0,
    assets: new Map(),
    resize: new ResizeObserver(() => applyMarkdownZoom(view)),
  };
  view.resize.observe(body);
  body.addEventListener('click', (event) => handleMarkdownClick(pane, doc, event));
  body.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement | null;
    if (input && input.classList.contains('md-task')) toggleMarkdownTask(doc, input);
  });
  applyMarkdownZoom(view);
  // The same Ctrl+wheel, pinch and Ctrl +/-/0 the PDF and image viewers
  // answer to; the body is focusable, so the keys work once the note is
  // on screen.
  wireZoomGestures({
    surface: body,
    zoomAt: (factor, x, y) => zoomMarkdownAt(view, factor, x, y),
    reset: () => setMarkdownZoom(1),
  });
  return view;
}

// --- Reading view zoom ---
//
// One zoom for every note rather than one per document, as in Obsidian:
// it is a reading preference, not a property of the file. Applied with
// CSS zoom on the page so the type, the images and the measure all
// scale together, and remembered across sessions.

const MARKDOWN_MIN_ZOOM = 0.5;
const MARKDOWN_MAX_ZOOM = 3;

// The measure the page is capped at, the same 780px as .md-page's
// max-width in the stylesheet.
const MARKDOWN_MEASURE_PX = 780;

function applyMarkdownZoom(view: MarkdownView) {
  const zoom = editorPrefs.markdownZoom;
  view.page.style.setProperty('zoom', String(zoom));
  // Zoomed in, the note keeps the measure it had at 100% and grows past
  // the edge of the pane, which then scrolls sideways, the way a zoomed
  // PDF does. Reflowing into an ever narrower column made every line
  // shorter with each step and left nothing to pan across. Lengths
  // inside a zoomed element are in zoomed pixels, so the pane's real
  // width is what the cap is measured against. A pane with no size yet
  // (the view is hidden) is left alone; the observer comes back when it
  // has one.
  const paneWidth = view.body.clientWidth;
  view.page.style.width = zoom > 1 && paneWidth > 0 ? `${Math.min(MARKDOWN_MEASURE_PX, paneWidth)}px` : '';
}

function setMarkdownZoom(zoom: number) {
  const next = Math.min(MARKDOWN_MAX_ZOOM, Math.max(MARKDOWN_MIN_ZOOM, Math.round(zoom * 100) / 100));
  if (next === editorPrefs.markdownZoom) return;
  editorPrefs.markdownZoom = next;
  saveEditorPrefs();
  for (const doc of editorDocs.values()) {
    if (doc.markdown) applyMarkdownZoom(doc.markdown);
  }
  // The status bar shows the zoom once it is not 100%, on whichever
  // panes have a note in front.
  for (const pane of editorPanes.values()) {
    const active = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
    if (active?.markdown) renderEditorStatusBar(pane);
  }
}

// Anchored zoom, the same idea as the image viewer's: the point under
// the cursor stays under it, so the note grows toward the pointer.
function zoomMarkdownAt(view: MarkdownView, factor: number, clientX: number, clientY: number) {
  const rect = view.body.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const before = editorPrefs.markdownZoom;
  const contentX = view.body.scrollLeft + px;
  const contentY = view.body.scrollTop + py;
  setMarkdownZoom(before * factor);
  const ratio = editorPrefs.markdownZoom / before;
  if (ratio === 1) return;
  view.body.scrollLeft = contentX * ratio - px;
  view.body.scrollTop = contentY * ratio - py;
}

// For the palette, which has no pointer to zoom toward: the middle of
// the note.
function zoomMarkdownBy(doc: EditorDoc, factor: number) {
  const view = doc.markdown;
  if (!view) return;
  const rect = view.body.getBoundingClientRect();
  zoomMarkdownAt(view, factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function destroyMarkdownView(view: MarkdownView) {
  if (view.timer) clearTimeout(view.timer);
  view.resize.disconnect();
  view.container.remove();
}

// Called on every change to the buffer. Only a visible reading view is
// worth rendering now, and then only once the typing pauses; a hidden
// one is marked and caught up when it is next shown.
function scheduleMarkdownRender(doc: EditorDoc) {
  const view = doc.markdown;
  if (!view) return;
  if (view.timer) clearTimeout(view.timer);
  const pane = editorPanes.get(doc.ownerPaneId);
  if (view.mode !== 'reading' || pane?.activeDocId !== doc.id) {
    view.stale = true;
    return;
  }
  view.timer = setTimeout(() => {
    view.timer = null;
    renderMarkdownView(doc);
  }, 150);
}

// Everything a note is allowed to put on the page. Raw HTML in a file
// is passed through by the parser and cut down here: a note from a
// host is not trusted with a script inside a window that has the Go
// bindings. Inline styles go too, so a note cannot restyle the app.
const MARKDOWN_SANITIZE: PurifyConfig = {
  USE_PROFILES: { html: true },
  FORBID_ATTR: ['style'],
  FORBID_TAGS: ['style', 'form', 'button'],
};

function renderMarkdownView(doc: EditorDoc) {
  const view = doc.markdown;
  if (!view) return;
  if (view.timer) {
    clearTimeout(view.timer);
    view.timer = null;
  }
  view.stale = false;
  view.generation += 1;
  const generation = view.generation;
  const pane = editorPanes.get(doc.ownerPaneId);

  const { html, frontMatter } = renderMarkdown(doc.model.getValue());
  // Re-rendered in place, keeping the scroll: ticking a task halfway
  // down a long note must not send you back to the top.
  const scrollTop = view.body.scrollTop;
  view.page.innerHTML = '';
  if (frontMatter.length) view.page.appendChild(buildFrontMatterBlock(frontMatter));
  const content = document.createElement('div');
  content.className = 'md-content';
  content.innerHTML = String(DOMPurify.sanitize(html, MARKDOWN_SANITIZE));
  view.page.appendChild(content);
  view.body.scrollTop = scrollTop;

  // Each checkbox is numbered in document order, which is the order
  // the task markers occur in the source; that is how a tick finds
  // its line.
  let taskIndex = 0;
  for (const input of Array.from(content.querySelectorAll<HTMLInputElement>('input.md-task'))) {
    input.dataset.task = String(taskIndex);
    taskIndex += 1;
  }
  colorizeMarkdownCode(view, generation);
  if (pane) void loadMarkdownImages(pane, doc, view, content, () => view.generation === generation);
  if (pane && pane.activeDocId === doc.id) renderEditorStatusBar(pane);
}

// Obsidian's Properties: the front matter as a table rather than as
// three dashes and a wall of YAML above the note.
function buildFrontMatterBlock(frontMatter: FrontMatter): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'md-props';
  const table = document.createElement('table');
  for (const { key, value } of frontMatter) {
    const row = document.createElement('tr');
    const name = document.createElement('th');
    name.textContent = key;
    const cell = document.createElement('td');
    const values = Array.isArray(value) ? value : [value];
    if (key.toLowerCase() === 'tags' || key.toLowerCase() === 'tag') {
      for (const item of values) {
        const pill = document.createElement('span');
        pill.className = 'md-tag';
        pill.textContent = item.startsWith('#') ? item : `#${item}`;
        cell.appendChild(pill);
      }
    } else {
      cell.textContent = values.join(', ');
    }
    row.append(name, cell);
    table.appendChild(row);
  }
  box.appendChild(table);
  return box;
}

// Fenced code is coloured by Monaco's own colorizer, so a shell block
// in a runbook reads with the editor's highlighting and follows the
// theme. Asynchronous, and dropped if the note was re-rendered in the
// meantime.
function colorizeMarkdownCode(view: MarkdownView, generation: number) {
  for (const code of Array.from(view.page.querySelectorAll<HTMLElement>('pre.md-code code[data-lang]'))) {
    const language = monacoLanguageFor(code.dataset.lang ?? '');
    if (!language) continue;
    const text = code.textContent ?? '';
    void monaco.editor.colorize(text, language, { tabSize: 4 }).then((html) => {
      if (view.generation !== generation || !code.isConnected) return;
      code.innerHTML = html;
      code.classList.add('monaco-editor');
    }).catch(() => { /* an unknown language stays plain, which is fine */ });
  }
}

// The Monaco language a fence's tag means: by id, alias, or extension,
// plus the handful of names people write that match none of those.
const FENCE_ALIASES: Record<string, string> = {
  sh: 'shell', bash: 'shell', zsh: 'shell', console: 'shell', shellsession: 'shell',
  ps: 'powershell', pwsh: 'powershell', yml: 'yaml', jsonc: 'json', txt: 'plaintext', text: 'plaintext',
  'c++': 'cpp', golang: 'go', py: 'python', rb: 'ruby', ts: 'typescript', js: 'javascript', md: 'markdown',
};

function monacoLanguageFor(tag: string): string | null {
  const lower = tag.toLowerCase();
  if (!lower) return null;
  const languages = monaco.languages.getLanguages();
  const direct = FENCE_ALIASES[lower];
  if (direct && languages.some((lang) => lang.id === direct)) return direct;
  for (const lang of languages) {
    if (lang.id === lower) return lang.id;
    if (lang.aliases?.some((alias) => alias.toLowerCase() === lower)) return lang.id;
  }
  for (const lang of languages) {
    if (lang.extensions?.some((ext) => ext.toLowerCase() === `.${lower}`)) return lang.id;
  }
  return null;
}

// Relative images are read off disk (or over SFTP) and inlined. The
// webview cannot fetch a file path itself, and an image next to the
// note is exactly what a note's images are.
//
// `root` is wherever the rendered note was put — the reading view, or
// the print root — and `wanted` says whether the answer is still worth
// applying by the time a file has been read: a re-render or a finished
// print job in the meantime makes it moot.
async function loadMarkdownImages(pane: EditorPane, doc: EditorDoc, view: MarkdownView, root: HTMLElement, wanted: () => boolean) {
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img[data-src]'));
  await Promise.all(images.map(async (img) => {
    const src = img.dataset.src ?? '';
    let cached = view.assets.get(src);
    if (!cached) {
      cached = resolveMarkdownAsset(pane, doc, src);
      view.assets.set(src, cached);
    }
    const url = await cached;
    if (!wanted() || !img.isConnected) return;
    if (url) {
      img.src = url;
    } else {
      img.classList.add('md-broken');
      img.alt = `${src} (not found)`;
    }
  }));
}

async function resolveMarkdownAsset(pane: EditorPane, doc: EditorDoc, src: string): Promise<string | null> {
  const relative = safeDecodeURI(src);
  const mime = IMAGE_MIME[extensionOf(relative)] ?? 'image/png';
  if (doc.isLocal) {
    for (const candidate of localLinkCandidates(pane, doc, relative)) {
      try {
        return `data:${mime};base64,${await App.ReadLocalFileBase64(candidate)}`;
      } catch {
        // Not there; the next candidate may be.
      }
    }
    // Obsidian keeps attachments wherever it likes and links them by
    // name, so the whole folder is the last place to look.
    const found = await findInWorkspace(pane, baseName(relative));
    if (found) {
      try {
        return `data:${mime};base64,${await App.ReadLocalFileBase64(found)}`;
      } catch {
        return null;
      }
    }
    return null;
  }
  if (!doc.remoteSessionId || !doc.path) return null;
  try {
    const path = joinLinkPath(parentOf(doc.path), relative, '/');
    return `data:${mime};base64,${await App.ReadRemoteFileBase64(doc.remoteSessionId, path)}`;
  } catch {
    return null;
  }
}

function safeDecodeURI(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// The directory a path is in, with the separators it came with, unlike
// dirName, which normalises to '/' for display.
function parentOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut > 0 ? path.slice(0, cut) : path;
}

// base + relative, with "." and ".." folded, joined by the separator
// the platform's paths use so the result compares equal to the same
// file opened from the tree.
function joinLinkPath(base: string, relative: string, sep: string): string {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(relative)) return relative.replace(/[\\/]/g, sep);
  const parts = base.split(/[\\/]/);
  for (const segment of relative.split(/[\\/]/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 1) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join(sep);
}

function localSeparator(): string {
  return platformName === 'windows' ? '\\' : '/';
}

// Where a relative link in a local note may point: next to the note
// first, then from the top of the open folder.
function localLinkCandidates(pane: EditorPane, doc: EditorDoc, relative: string): string[] {
  const sep = localSeparator();
  const candidates: string[] = [];
  if (doc.path) candidates.push(joinLinkPath(parentOf(doc.path), relative, sep));
  if (pane.folder) {
    const fromRoot = joinLinkPath(pane.folder, relative, sep);
    if (!candidates.includes(fromRoot)) candidates.push(fromRoot);
  }
  return candidates;
}

async function findInWorkspace(pane: EditorPane, name: string): Promise<string | null> {
  if (!pane.folder || !name) return null;
  try {
    const found = await App.FindLocalFiles(pane.folder, name);
    return found[0] ?? null;
  } catch {
    return null;
  }
}

async function localFileExists(path: string): Promise<boolean> {
  try {
    await App.ClassifyLocalFile(path);
    return true;
  } catch {
    return false;
  }
}

// Clicks in the reading view. Every link is intercepted: the webview
// would otherwise navigate the whole app away to wherever it pointed.
function handleMarkdownClick(pane: EditorPane, doc: EditorDoc, event: MouseEvent) {
  const anchor = (event.target as HTMLElement | null)?.closest('a');
  if (!anchor) return;
  event.preventDefault();
  if (anchor.classList.contains('md-wikilink')) {
    void openWikilink(pane, doc, anchor.dataset.target ?? '', anchor.dataset.heading ?? '');
    return;
  }
  const href = anchor.getAttribute('href') ?? '';
  if (/^(https?:|mailto:)/i.test(href)) {
    runtime.BrowserOpenURL(href);
    return;
  }
  if (href.startsWith('#')) {
    scrollToHeading(doc, safeDecodeURI(href.slice(1)));
    return;
  }
  const hash = href.indexOf('#');
  const target = safeDecodeURI(hash >= 0 ? href.slice(0, hash) : href);
  const heading = hash >= 0 ? safeDecodeURI(href.slice(hash + 1)) : '';
  if (target) void openLinkedFile(pane, doc, target, heading, { searchFolder: false, createIfMissing: false });
}

// [[Note]] names a note, not a path: it is looked for next to this one,
// then anywhere in the open folder, and — as in Obsidian — created if
// it is nowhere, after asking.
async function openWikilink(pane: EditorPane, doc: EditorDoc, target: string, heading: string) {
  if (!target) {
    scrollToHeading(doc, heading);
    return;
  }
  const name = /\.[A-Za-z0-9]{1,5}$/.test(target) ? target : `${target}.md`;
  await openLinkedFile(pane, doc, name, heading, { searchFolder: true, createIfMissing: true });
}

async function openLinkedFile(
  pane: EditorPane,
  doc: EditorDoc,
  relative: string,
  heading: string,
  opts: { searchFolder: boolean; createIfMissing: boolean },
) {
  if (!doc.isLocal) {
    if (!doc.remoteSessionId || !doc.path) return;
    const path = joinLinkPath(parentOf(doc.path), relative, '/');
    await openRemoteFile(doc.remoteSessionId, path);
    if (heading) scrollDocToHeading(findOpenDoc(path, false, doc.remoteSessionId), heading);
    return;
  }
  let path: string | null = null;
  for (const candidate of localLinkCandidates(pane, doc, relative)) {
    if (await localFileExists(candidate)) {
      path = candidate;
      break;
    }
  }
  if (!path && opts.searchFolder) path = await findInWorkspace(pane, baseName(relative));
  if (!path) {
    if (!opts.createIfMissing) {
      flashStatus(`${relative} was not found`, true);
      return;
    }
    const folder = pane.folder ?? (doc.path ? parentOf(doc.path) : null);
    if (!folder) {
      flashStatus(`${relative} was not found`, true);
      return;
    }
    const created = joinLinkPath(folder, relative, localSeparator());
    if (!confirm(`${baseName(relative)} does not exist yet.\n\nCreate it in ${folder}?`)) return;
    try {
      await App.WriteLocalFile(created, `# ${baseName(relative).replace(/\.[^.]+$/, '')}\n`);
    } catch (err) {
      flashStatus(`Could not create ${baseName(relative)}: ${err}`, true);
      return;
    }
    if (pane.folder) void refreshFolder(pane);
    path = created;
  }
  await openLocalFile(path, pane);
  if (heading) scrollDocToHeading(findOpenDoc(path, true, null), heading);
}

function scrollDocToHeading(target: EditorDoc | null, heading: string) {
  if (target) scrollToHeading(target, heading);
}

// A heading link lands on the heading in whichever face is showing: the
// rendered one is scrolled to and flashed, the source one is revealed
// in Monaco by searching for the heading line.
function scrollToHeading(doc: EditorDoc, heading: string) {
  const view = doc.markdown;
  if (!view || !heading) return;
  const slug = headingSlug(heading);
  if (view.mode === 'reading') {
    if (view.stale) renderMarkdownView(doc);
    const el = view.page.querySelector<HTMLElement>(`#${CSS.escape(slug)}`);
    if (!el) {
      flashStatus(`No heading "${heading}" in ${doc.title}`, true);
      return;
    }
    el.scrollIntoView({ block: 'start' });
    el.classList.add('md-heading-flash');
    setTimeout(() => el.classList.remove('md-heading-flash'), 1200);
    return;
  }
  const pane = editorPanes.get(doc.ownerPaneId);
  if (!pane) return;
  const model = doc.model;
  for (let line = 1; line <= model.getLineCount(); line += 1) {
    const match = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(model.getLineContent(line));
    if (match && headingSlug(match[1]) === slug) {
      pane.editor.revealLineNearTop(line);
      pane.editor.setPosition({ lineNumber: line, column: 1 });
      pane.editor.focus();
      return;
    }
  }
  flashStatus(`No heading "${heading}" in ${doc.title}`, true);
}

// A tick in the reading view is an edit to the buffer: the n-th
// checkbox on the page is the n-th task marker in the source. It goes
// through the model like any other edit, so it dirties the document,
// undoes with Ctrl+Z in source mode, and is saved with Ctrl+S.
function toggleMarkdownTask(doc: EditorDoc, input: HTMLInputElement) {
  const index = Number(input.dataset.task);
  const marker = Number.isInteger(index) ? taskMarkerAt(doc.model.getValue(), index) : null;
  if (!marker) {
    input.checked = !input.checked;
    flashStatus('Could not find that task in the source', true);
    return;
  }
  input.closest('li')?.classList.toggle('is-checked', input.checked);
  const range = new monaco.Range(marker.line + 1, marker.column + 1, marker.line + 1, marker.column + 2);
  doc.model.pushEditOperations([], [{ range, text: input.checked ? 'x' : ' ' }], () => null);
}

function setMarkdownMode(doc: EditorDoc, mode: MarkdownMode) {
  const view = doc.markdown;
  if (!view || view.mode === mode) return;
  const pane = editorPanes.get(doc.ownerPaneId);
  if (!pane) return;
  // The caret and scroll are parked before the buffer goes behind the
  // rendered note, so coming back to source lands where you left it.
  if (pane.activeDocId === doc.id && mode === 'reading') stashViewState(pane);
  view.mode = mode;
  // Remembered as the default: someone who keeps flipping to source
  // wants their notes to open there.
  editorPrefs.markdownMode = mode;
  saveEditorPrefs();
  if (pane.activeDocId === doc.id) {
    applyActiveDoc(pane);
    if (mode === 'source') pane.editor.focus();
  }
  renderDocBar(pane);
  renderEditorStatusBar(pane);
}

function toggleMarkdownMode(doc: EditorDoc) {
  if (!doc.markdown) return;
  setMarkdownMode(doc, doc.markdown.mode === 'reading' ? 'source' : 'reading');
}

// --- Printing ---
//
// Print what the pane is showing. A note prints rendered, the way the
// reading view shows it; a text file prints as highlighted source; a
// PDF prints its pages; an image prints itself; a terminal prints its
// scrollback. All of it goes through the webview's own print dialog,
// which is also the way to a PDF of a note: Windows and GTK both offer
// "save as PDF" there.
//
// Nothing is navigated away from or opened in a second window: a print
// root is filled, the print stylesheet hides the rest of the app for
// the duration, and the root is emptied afterwards. Paper is white
// whatever the theme, so the root declares a light palette of its own
// and code is coloured for it rather than for the screen.

function printRoot(): HTMLDivElement {
  let root = document.getElementById('print-root') as HTMLDivElement | null;
  if (!root) {
    root = document.createElement('div');
    root.id = 'print-root';
    document.body.appendChild(root);
  }
  root.innerHTML = '';
  root.style.setProperty('--md-mono', fontStack(appSettings.fontFamily || FONT_OPTIONS[0].value));
  return root;
}

let printing = false;

async function printWith(title: string, fill: (root: HTMLDivElement) => Promise<void> | void) {
  if (printing) return;
  printing = true;
  const root = printRoot();
  const previousTitle = document.title;
  try {
    await fill(root);
    // The document title is the job name in the dialog and the file
    // name "Save as PDF" offers, so it is the thing being printed
    // rather than "Xpecter".
    document.title = title;
    document.body.classList.add('printing');
    // One frame, so the freshly inserted content is laid out and its
    // images decoded before the dialog snapshots the page.
    await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 60)));
    // Returns once the dialog is dismissed on both webviews this ships
    // on, which is what makes the cleanup below safe to run straight
    // after it.
    window.print();
  } catch (err) {
    flashStatus(`Could not print: ${err}`, true);
  } finally {
    document.body.classList.remove('printing');
    document.title = previousTitle;
    root.innerHTML = '';
    printing = false;
  }
}

function printHeader(root: HTMLDivElement, text: string) {
  const head = document.createElement('div');
  head.className = 'print-head';
  head.textContent = `${text} · ${new Date().toLocaleString()}`;
  root.appendChild(head);
}

// The document, printed as what it is.
async function printDoc(doc: EditorDoc) {
  if (doc.markdown) {
    const pane = editorPanes.get(doc.ownerPaneId);
    if (pane) await printMarkdownDoc(pane, doc);
    return;
  }
  if (doc.kind === 'pdf' && doc.pdf) {
    await printPdfDoc(doc, doc.pdf);
    return;
  }
  if (doc.kind === 'image' && doc.image) {
    await printImageDoc(doc, doc.image);
    return;
  }
  if (doc.kind === 'text') {
    await printTextDoc(doc);
    return;
  }
  flashStatus(`${doc.title} cannot be printed`, true);
}

async function printTextDoc(doc: EditorDoc) {
  const text = doc.model.getValue();
  if (!text.trim()) {
    flashStatus(`${doc.title} is empty; nothing to print`, true);
    return;
  }
  await printWith(doc.title, async (root) => {
    printHeader(root, doc.path ?? doc.title);
    const pre = document.createElement('pre');
    pre.className = 'print-code';
    pre.innerHTML = await highlightForPrint(text, doc.model.getLanguageId());
    root.appendChild(pre);
  });
}

// The note as the reading view shows it, whichever face is on screen:
// the point of printing a note is the rendered note.
async function printMarkdownDoc(pane: EditorPane, doc: EditorDoc) {
  const view = doc.markdown;
  if (!view) return;
  await printWith(doc.title.replace(/\.[^.]+$/, ''), async (root) => {
    const { html, frontMatter } = renderMarkdown(doc.model.getValue());
    const page = document.createElement('div');
    page.className = 'md-page';
    if (frontMatter.length) page.appendChild(buildFrontMatterBlock(frontMatter));
    const content = document.createElement('div');
    content.className = 'md-content';
    content.innerHTML = String(DOMPurify.sanitize(html, MARKDOWN_SANITIZE));
    // A folded callout prints open: paper cannot be clicked.
    for (const details of Array.from(content.querySelectorAll('details'))) details.open = true;
    page.appendChild(content);
    root.appendChild(page);
    await Promise.all([
      loadMarkdownImages(pane, doc, view, page, () => printing),
      highlightCodeForPrint(page),
    ]);
  });
}

async function highlightCodeForPrint(root: HTMLElement) {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre.md-code code[data-lang]'));
  await Promise.all(blocks.map(async (code) => {
    const language = monacoLanguageFor(code.dataset.lang ?? '');
    if (!language) return;
    code.innerHTML = await highlightForPrint(code.textContent ?? '', language);
  }));
}

async function printPdfDoc(doc: EditorDoc, view: PdfView) {
  const pages = view.file.numPages;
  await printWith(doc.title, async (root) => {
    for (let n = 1; n <= pages; n += 1) {
      if (!printing) return;
      if (pages > 3) flashStatus(`Preparing page ${n} of ${pages}…`);
      const page = await view.file.getPage(n);
      const viewport = page.getViewport({ scale: 1.5 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      await page.render({ canvas, viewport }).promise;
      // A JPEG per page rather than a live canvas, so the bitmap is let
      // go as soon as it is encoded and a long manual does not hold
      // every page in memory at once.
      const img = document.createElement('img');
      img.src = canvas.toDataURL('image/jpeg', 0.9);
      canvas.width = 0;
      canvas.height = 0;
      const box = document.createElement('div');
      box.className = 'print-page';
      box.appendChild(img);
      root.appendChild(box);
      await img.decode().catch(() => { /* a page that will not decode prints blank rather than stopping the job */ });
    }
    flashStatus(`Printing ${doc.title}`);
  });
}

async function printImageDoc(doc: EditorDoc, view: ImageView) {
  await printWith(doc.title, async (root) => {
    const box = document.createElement('div');
    box.className = 'print-image';
    const img = document.createElement('img');
    img.src = view.img.src;
    box.appendChild(img);
    root.appendChild(box);
    await img.decode().catch(() => { /* printed as-is */ });
  });
}

async function printSessionOutput(session: Session) {
  if (!session.term) {
    flashStatus('Nothing to print: this pane has no terminal.', true);
    return;
  }
  const content = terminalTextContent(session.term).replace(/\s+$/, '');
  if (!content.trim()) {
    flashStatus('Nothing to print: this terminal is empty.', true);
    return;
  }
  await printWith(session.label, (root) => {
    printHeader(root, session.label);
    const pre = document.createElement('pre');
    pre.className = 'print-code';
    pre.textContent = content;
    root.appendChild(pre);
  });
}

// Whatever the focused pane is showing. The Terminal menu's entry and
// the shortcut both land here, so one gesture prints a note, a script,
// or a shell's scrollback depending on where you are.
function printFocusedPane() {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab) return;
  if (tab.isHome) {
    flashStatus('Nothing to print on the Home tab.', true);
    return;
  }
  const session = focusedSession(tab);
  const pane = editorPanes.get(session.id);
  if (pane) {
    const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
    if (doc) void printDoc(doc);
    else flashStatus('Nothing to print: no file is open in this pane.', true);
    return;
  }
  void printSessionOutput(session);
}

// A light palette by token kind, so a page prints in the colours a
// light editor would show, whatever theme is on screen. Ordered: the
// first prefix that matches wins. The last row is the log highlighter's
// own token set, in its light-theme colours.
const PRINT_TOKEN_COLORS: [string, string][] = [
  ['comment', '#008000'], ['string', '#a31515'], ['regexp', '#811f3f'], ['number', '#098658'],
  ['keyword', '#0000ff'], ['type', '#267f99'], ['tag', '#800000'], ['metatag', '#0000ff'],
  ['attribute.name', '#e50000'], ['attribute.value', '#0000ff'], ['annotation', '#808080'],
  ['constant', '#0070c1'], ['variable', '#001080'], ['predefined', '#795e26'],
  ['good', '#1a7f37'], ['bad', '#cf222e'], ['warn', '#9a6700'], ['iface', '#1b7c83'], ['addr', '#8250df'],
  ['meta', '#0e7490'], ['path', '#0550ae'], ['time', '#6e7781'], ['config', '#0000c0'],
];

function printTokenColor(type: string): string | null {
  for (const [prefix, color] of PRINT_TOKEN_COLORS) {
    if (type === prefix || type.startsWith(`${prefix}.`)) return color;
  }
  return null;
}

function escapeForHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Source coloured for paper. Monaco's colorizer emits class names that
// mean whatever the on-screen theme says, so the tokens are taken raw
// here and given inline colours from the print palette instead.
async function highlightForPrint(text: string, language: string): Promise<string> {
  if (!language || language === 'plaintext') return escapeForHtml(text);
  // colorize is what loads a language's tokenizer on demand; tokenize
  // below is synchronous and answers with plain text for one that has
  // not been loaded yet.
  try {
    await monaco.editor.colorize('', language, {});
  } catch {
    return escapeForHtml(text);
  }
  let tokens: monaco.Token[][];
  try {
    tokens = monaco.editor.tokenize(text, language);
  } catch {
    return escapeForHtml(text);
  }
  const lines = text.split(/\r\n|\r|\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineTokens = tokens[i] ?? [];
    if (lineTokens.length === 0) {
      out.push(escapeForHtml(line));
      continue;
    }
    let html = '';
    for (let t = 0; t < lineTokens.length; t += 1) {
      const start = lineTokens[t].offset;
      const end = t + 1 < lineTokens.length ? lineTokens[t + 1].offset : line.length;
      const chunk = escapeForHtml(line.slice(start, end));
      const color = printTokenColor(lineTokens[t].type);
      html += color ? `<span style="color:${color}">${chunk}</span>` : chunk;
    }
    out.push(html);
  }
  return out.join('\n');
}

// A small menu of the kind the session list uses, for the viewers that
// have no menu of their own: the reading view, a PDF, an image.
function showPaneContextMenu(x: number, y: number, items: { label: string; run: () => void }[]) {
  document.getElementById('session-context-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'session-context-menu';
  menu.style.cssText = `position:fixed;left:${x}px;top:${y}px;background:var(--bg-alt);border:1px solid var(--border);border-radius:4px;padding:4px 0;z-index:2000;min-width:150px;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.4);`;
  for (const item of items) {
    const el = document.createElement('div');
    el.textContent = item.label;
    el.style.cssText = 'padding:6px 12px;cursor:pointer;';
    el.onmouseenter = () => { el.style.background = 'var(--hover)'; };
    el.onmouseleave = () => { el.style.background = ''; };
    el.onclick = () => {
      menu.remove();
      item.run();
    };
    menu.appendChild(el);
  }
  document.body.appendChild(menu);
  // Kept on screen: a right-click near the bottom edge opens upward.
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth) menu.style.left = `${Math.max(0, x - rect.width)}px`;
  if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(0, y - rect.height)}px`;
  attachMenuAutoClose(menu);
}

// --- Documents ---

function createDoc(pane: EditorPane, opts: {
  title: string;
  path: string | null;
  isLocal: boolean;
  remoteSessionId: string | null;
  content: string;
  kind?: 'text' | 'pdf' | 'image';
}): EditorDoc {
  editorDocCounter += 1;
  const model = monaco.editor.createModel(opts.content, languageForPath(opts.path));
  const doc: EditorDoc = {
    id: `doc-${editorDocCounter}`,
    title: opts.title,
    path: opts.path,
    isLocal: opts.isLocal,
    remoteSessionId: opts.remoteSessionId,
    kind: opts.kind ?? 'text',
    pdf: null,
    image: null,
    markdown: null,
    model,
    viewState: null,
    savedVersionId: model.getAlternativeVersionId(),
    dirty: false,
    ownerPaneId: pane.session.id,
  };
  editorDocs.set(doc.id, doc);
  pane.docIds.push(doc.id);
  if (doc.kind === 'text' && isMarkdownPath(opts.path)) doc.markdown = buildMarkdownView(pane, doc);
  model.onDidChangeContent(() => {
    // The reading view follows the buffer, debounced: a keystroke in
    // source mode should not re-render a long note every time.
    if (doc.markdown) scheduleMarkdownRender(doc);
    // Fires on every keystroke, so only a genuine flip between clean
    // and dirty is worth the re-renders below.
    const dirty = isDocDirty(doc);
    if (dirty === doc.dirty) return;
    doc.dirty = dirty;
    renderDocBar(pane);
    renderEditorStatusBar(pane);
    renderTabBar();
  });
  return doc;
}

// Parks the outgoing document's cursor and scroll position so coming
// back to it lands where you left it rather than at line 1.
function stashViewState(pane: EditorPane) {
  const previous = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  if (previous && pane.editor.getModel() === previous.model) previous.viewState = pane.editor.saveViewState();
}

function setActiveDoc(pane: EditorPane, docId: string | null) {
  if (pane.activeDocId === docId) {
    pane.editor.focus();
    return;
  }
  stashViewState(pane);
  pane.activeDocId = docId;
  applyActiveDoc(pane);
  renderDocBar(pane);
  renderTabBar();
}

function applyActiveDoc(pane: EditorPane) {
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  pane.root.classList.toggle('empty', !doc);
  if (doc) {
    pane.editor.setModel(doc.model);
    if (doc.viewState) pane.editor.restoreViewState(doc.viewState);
  } else {
    pane.editor.setModel(null);
    renderRecentFiles(pane);
  }
  // Each viewer keeps its own element in the pane, built once and hidden
  // rather than torn down, so switching away from a 300-page document or
  // a large image and back does not rebuild it or lose the scroll and
  // zoom you left it at.
  const reading = !!doc?.markdown && doc.markdown.mode === 'reading';
  for (const id of pane.docIds) {
    const other = editorDocs.get(id);
    const el = other?.pdf?.container ?? other?.image?.container ?? other?.markdown?.container ?? null;
    if (!other || !el) continue;
    // A Markdown document's rendered face is only on top while it is in
    // reading mode; in source mode Monaco shows its buffer like any
    // other text file.
    const shown = other === doc && (other.markdown ? reading : true);
    el.style.display = shown ? 'flex' : 'none';
  }
  pane.root.classList.toggle('viewing-media', doc?.kind === 'pdf' || doc?.kind === 'image' || reading);
  // Focus the viewer so its keyboard zoom (Ctrl +/-/0) works without a
  // click first; a text document keeps Monaco's own focus handling.
  if (doc?.pdf) doc.pdf.pagesBox.focus();
  else if (doc?.image) doc.image.surface.focus();
  else if (doc?.markdown && reading) {
    if (doc.markdown.stale) renderMarkdownView(doc);
    doc.markdown.body.focus();
  }
  // Drives both the pane header and, for a whole editor tab, the tab
  // bar entry, so the filename is visible wherever the editor is.
  pane.session.label = doc ? doc.title : 'Editor';
  const tab = tabs.get(pane.session.ownerTabId);
  if (tab && pane.session === tab) tab.label = pane.session.label;
  renderEditorStatusBar(pane);
}

function findOpenDoc(path: string, isLocal: boolean, remoteSessionId: string | null): EditorDoc | null {
  for (const doc of editorDocs.values()) {
    if (doc.path !== path || doc.isLocal !== isLocal) continue;
    if (!isLocal && doc.remoteSessionId !== remoteSessionId) continue;
    return doc;
  }
  return null;
}

// A file is only ever open in one place: opening one that's already
// open reveals it rather than building a second model for the same
// path, which would let two panes silently diverge and race on save.
function revealDoc(doc: EditorDoc) {
  const pane = editorPanes.get(doc.ownerPaneId);
  if (!pane) return;
  revealEditorPane(pane);
  setActiveDoc(pane, doc.id);
}

function newUntitledDoc(pane: EditorPane): EditorDoc {
  untitledCounter += 1;
  const doc = createDoc(pane, {
    title: `Untitled-${untitledCounter}`,
    path: null,
    isLocal: true,
    remoteSessionId: null,
    content: '',
  });
  setActiveDoc(pane, doc.id);
  return doc;
}

// --- What happens to a file the editor cannot show ---
//
// The tree lists everything in a folder, the way a file browser should,
// and every row is clickable. That only works if clicking a row that
// isn't text does something sensible instead of filling the editor with
// replacement characters, so anything the editor can't show is handed to
// the operating system that can.
//
// Two lists rather than one. The first is decided by extension before
// anything is read, because these are formats nobody wants to see the
// bytes of and the answer is known from the name alone. The second is
// the subset of those that are programs: handing a PDF to the OS shows
// it, handing an .exe to the OS runs it, and a single click in a file
// tree should not be able to start a program without saying so first.
const OPENS_EXTERNALLY = new Set([
  '.exe', '.msi', '.com', '.scr', '.cpl', '.dll', '.sys', '.so', '.dylib', '.o', '.a', '.lib', '.class', '.jar',
  '.zip', '.7z', '.rar', '.gz', '.bz2', '.xz', '.tar', '.tgz', '.iso', '.dmg', '.deb', '.rpm', '.cab',
  // .pdf is deliberately absent: those open in Xpecter's own viewer now.
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf',
  // The image formats a webview renders open in Xpecter's own viewer
  // (see IMAGE_EXTENSIONS); only the ones it cannot show are here.
  '.tif', '.tiff', '.psd', '.svgz',
  '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.mp4', '.mkv', '.avi', '.mov', '.webm',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.db', '.sqlite', '.sqlite3', '.pyc', '.pyo', '.pdb', '.bin', '.dat',
]);

// .jar is here as well as above: with a Java runtime installed, handing
// one to the OS runs it, the same as an .exe.
const RUNS_WHEN_OPENED = new Set(['.exe', '.msi', '.com', '.scr', '.cpl', '.jar']);

// Returns true when it dealt with the file, false when the editor
// should go ahead and open it.
async function openWithSystemApp(path: string, reason?: string): Promise<boolean> {
  const name = baseName(path);
  if (RUNS_WHEN_OPENED.has(extensionOf(path))) {
    // Explorer needs a double-click to launch something; a tree row here
    // takes one. That difference is the whole reason for this prompt:
    // starting a program is not what a single click anywhere else in
    // this app does.
    if (!confirm(`Run ${name}?\n\nXpecter cannot show this file, so opening it means handing it to your system to execute.`)) return true;
  } else if (reason && !confirm(`${reason}\n\nOpen ${name} with the application your system uses for it instead?`)) {
    return true;
  }
  try {
    await App.OpenLocalPathExternally(path);
    flashStatus(`Opened ${name} outside Xpecter`);
  } catch (err) {
    flashStatus(`Could not open ${name}: ${err}`, true);
  }
  return true;
}

async function openLocalFile(path?: string, into?: EditorPane) {
  // Opens in the workspace when there is one, so Open File inside a
  // folder doesn't start wherever the OS dialog was last.
  const startIn = into?.folder ?? focusedEditorPane()?.folder ?? '';
  const target = path ?? await App.SelectFileIn(startIn);
  if (!target) return; // cancelled
  const already = findOpenDoc(target, true, null);
  if (already) {
    revealDoc(already);
    return;
  }
  if (extensionOf(target) === '.pdf') {
    await openPdfFile(target, true, null, into);
    return;
  }
  if (IMAGE_EXTENSIONS.has(extensionOf(target))) {
    await openImageFile(target, true, null, into);
    return;
  }
  if (OPENS_EXTERNALLY.has(extensionOf(target))) {
    await openWithSystemApp(target);
    return;
  }
  // Everything else is attempted, whatever its extension: an unknown
  // suffix is not a reason to refuse a file, and most of them are text.
  // The classification is what catches the ones that aren't, before the
  // bytes reach a buffer that could later be saved back over the
  // original.
  let kind: string;
  try {
    kind = await App.ClassifyLocalFile(target);
  } catch (err) {
    flashStatus(`Open failed: ${err}`, true);
    return;
  }
  if (kind === 'binary') {
    await openWithSystemApp(target, `${baseName(target)} is a binary file, or uses a text encoding Xpecter cannot read.`);
    return;
  }
  if (kind === 'large') {
    flashStatus(`${baseName(target)} is too large to open in the editor`, true);
    return;
  }
  let content: string;
  try {
    content = await App.ReadLocalFile(target);
  } catch (err) {
    flashStatus(`Open failed: ${err}`, true);
    return;
  }
  const openedMeanwhile = findOpenDoc(target, true, null);
  if (openedMeanwhile) {
    revealDoc(openedMeanwhile);
    return;
  }
  const pane = paneStillOpen(into) ?? editorPaneForOpening();
  const doc = createDoc(pane, {
    title: baseName(target),
    path: target,
    isLocal: true,
    remoteSessionId: null,
    content,
  });
  rememberRecentFile(target);
  setActiveDoc(pane, doc.id);
}

async function openRemoteFile(sessionId: string, path: string) {
  const already = findOpenDoc(path, false, sessionId);
  if (already) {
    revealDoc(already);
    return;
  }
  // Straight into the viewer, without the download-to-temp step the
  // system-application route needs: a datasheet on a jump host is worth
  // reading without first putting a copy of it on this machine.
  if (extensionOf(path) === '.pdf') {
    await openPdfFile(path, false, sessionId);
    return;
  }
  if (IMAGE_EXTENSIONS.has(extensionOf(path))) {
    await openImageFile(path, false, sessionId);
    return;
  }
  const content = await App.ReadRemoteFile(sessionId, path);
  const pane = editorPaneForOpening();
  const doc = createDoc(pane, {
    title: baseName(path),
    path,
    isLocal: false,
    remoteSessionId: sessionId,
    content,
  });
  setActiveDoc(pane, doc.id);
}

function markDocSaved(doc: EditorDoc) {
  doc.savedVersionId = doc.model.getAlternativeVersionId();
  doc.dirty = false;
  const pane = editorPanes.get(doc.ownerPaneId);
  if (pane) {
    renderDocBar(pane);
    renderEditorStatusBar(pane);
  }
  renderTabBar();
}

// Points a document at a different file, and says nothing about whether
// it has been written. Renaming is the case that needs this: the file
// the buffer came from has moved, but nothing was saved in the process,
// so a modified document is still modified and Ctrl+S must still do
// something.
function repointDoc(doc: EditorDoc, to: { path: string; isLocal: boolean; remoteSessionId: string | null }) {
  doc.path = to.path;
  doc.isLocal = to.isLocal;
  doc.remoteSessionId = to.remoteSessionId;
  doc.title = baseName(to.path);
  monaco.editor.setModelLanguage(doc.model, languageForPath(to.path));
  const pane = editorPanes.get(doc.ownerPaneId);
  // A scratch buffer saved as notes.md gains the reading face; a note
  // renamed to something else loses it.
  if (pane && doc.kind === 'text' && isMarkdownPath(to.path) !== !!doc.markdown) {
    if (doc.markdown) {
      destroyMarkdownView(doc.markdown);
      doc.markdown = null;
    } else {
      doc.markdown = buildMarkdownView(pane, doc);
    }
  }
  if (pane) {
    // The name on the document tab is the thing that just changed.
    renderDocBar(pane);
    renderEditorStatusBar(pane);
    if (pane.activeDocId === doc.id) applyActiveDoc(pane);
  }
}

// Points a document at a new home after Save As. Both callers have
// already written the bytes by the time they get here, which is what
// makes marking it saved correct here and wrong for a rename.
function retargetDoc(doc: EditorDoc, to: { path: string; isLocal: boolean; remoteSessionId: string | null }) {
  repointDoc(doc, to);
  markDocSaved(doc);
}

async function saveDoc(doc: EditorDoc): Promise<boolean> {
  // The guard that matters most in this file. Every save path writes
  // doc.model.getValue(), and a viewer's model is an empty buffer it
  // never shows: without this, Ctrl+S on a PDF or image tab would
  // replace the file with nothing. Refused rather than made a no-op.
  if (doc.kind !== 'text') {
    flashStatus(`${doc.title} is open for reading; Xpecter does not edit it`, true);
    return false;
  }
  // Nothing written anywhere yet (Untitled), so Save behaves like Save
  // As rather than silently doing nothing, matching every editor's
  // convention.
  if (!doc.path) return saveDocAs(doc);
  try {
    if (doc.isLocal) await App.WriteLocalFile(doc.path, doc.model.getValue());
    else if (doc.remoteSessionId) await App.WriteRemoteFile(doc.remoteSessionId, doc.path, doc.model.getValue());
    else return saveDocAs(doc);
  } catch (err) {
    // A file the login user cannot write, on a host where sudo can:
    // the one refusal worth offering a way round.
    if (!doc.isLocal && doc.remoteSessionId && /permission denied/i.test(String(err))) {
      return saveDocAsRoot(doc, doc.remoteSessionId);
    }
    flashStatus(`Save failed: ${err}`, true);
    return false;
  }
  markDocSaved(doc);
  flashStatus(`Saved ${doc.title}`);
  return true;
}

// Offers to write a remote file as root through sudo (sudosave.go).
// The password field starts with the session's own password when one
// is known, since sudo usually wants the same one.
function saveDocAsRoot(doc: EditorDoc, sessionId: string): Promise<boolean> {
  const session = sessionByBackendId(sessionId);
  const origin = session?.origin?.kind === 'ssh' ? session.origin : null;
  const known = origin ? passwordCache.get(passwordCacheKey(origin.host, origin.port, origin.user)) ?? '' : '';
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = 'sudo password';
    input.value = known;
    input.style.cssText = 'width:100%;box-sizing:border-box;';
    const attempt = async () => {
      try {
        await App.SaveRemoteFileAsRoot(sessionId, doc.path!, doc.model.getValue(), input.value);
      } catch (err) {
        flashStatus(`Save as root failed: ${err}`, true);
        resolve(false);
        return;
      }
      markDocSaved(doc);
      flashStatus(`Saved ${doc.title} as root`);
      resolve(true);
    };
    const dialog = buildDialog({
      title: 'Save as root?',
      tone: 'warning',
      onDismiss: () => resolve(false),
      fill: (body) => {
        dialogText(body, `${doc.title} is not writable by your login. Xpecter can write it as root with sudo: the buffer goes to a temporary file on the host and one sudo command copies it over the original, keeping its owner and mode.`);
        dialogField(body, 'Remote file', doc.path ?? '');
        body.appendChild(input);
      },
      actions: [
        { label: 'Cancel', kind: 'secondary', run: () => resolve(false) },
        { label: 'Save as root', run: () => { void attempt(); } },
      ],
    });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      dialog.close();
      void attempt();
    });
    input.focus();
  });
}

async function saveDocAs(doc: EditorDoc): Promise<boolean> {
  if (doc.kind !== 'text') {
    flashStatus(`${doc.title} is open for reading; Xpecter does not edit it`, true);
    return false;
  }
  const pane = editorPanes.get(doc.ownerPaneId);
  const suggested = doc.path ? baseName(doc.path) : (doc.title.includes('.') ? doc.title : `${doc.title}.txt`);
  // The pane's workspace first, then wherever this file already lives,
  // then the OS default. Saving into the folder you have open is what
  // Save As is for most of the time.
  const startIn = pane?.folder ?? (doc.path && doc.isLocal ? dirName(doc.path) : '');
  const path = await App.SaveTextFileIn(startIn, suggested, doc.model.getValue());
  if (!path) return false; // cancelled
  retargetDoc(doc, { path, isLocal: true, remoteSessionId: null });
  rememberRecentFile(path);
  flashStatus(`Saved ${doc.title}`);
  return true;
}

// Save As, but onto a host: the replacement for the old editor pane's
// "Save As -> Remote path" menu, now a command like everything else.
async function saveDocToRemote(doc: EditorDoc): Promise<boolean> {
  // The same guard saveDoc keeps: a viewer document's model is empty,
  // and writing it over the file on the host would destroy the file.
  if (doc.kind !== 'text') {
    flashStatus(`${doc.title} is open for reading; Xpecter does not edit ${doc.kind === 'pdf' ? 'PDFs' : 'images'}`, true);
    return false;
  }
  const sessionId = doc.remoteSessionId ?? remoteTargetSessionId();
  if (!sessionId) {
    alert('No connected SSH session to save to. Connect one first, then try again.');
    return false;
  }
  const suggested = doc.path && !doc.isLocal
    ? doc.path
    : (currentRemotePath === '.' ? doc.title : `${currentRemotePath}/${doc.title}`);
  const path = prompt('Save to remote path:', suggested);
  if (!path) return false; // cancelled
  try {
    await App.WriteRemoteFile(sessionId, path, doc.model.getValue());
  } catch (err) {
    flashStatus(`Save failed: ${err}`, true);
    return false;
  }
  retargetDoc(doc, { path, isLocal: false, remoteSessionId: sessionId });
  flashStatus(`Saved ${doc.title}`);
  return true;
}

// Whichever host the file browser is currently pointed at, else any
// live SSH session, so "save to remote" from a scratch buffer still has
// somewhere obvious to go.
function remoteTargetSessionId(): string | null {
  if (currentRemoteSessionId) return currentRemoteSessionId;
  for (const tab of tabs.values()) {
    for (const session of allSessions(tab)) {
      if (session.mode !== 'ssh' || session.status !== 'connected' || session.stopped) continue;
      if (session.backendId) return session.backendId;
    }
  }
  return null;
}

async function reloadDoc(doc: EditorDoc) {
  if (!doc.path) return;
  if (!doc.isLocal && !doc.remoteSessionId) return;
  // A viewer document is re-read by closing and reopening it: it holds a
  // decoded image or a parsed PDF and its worker rather than a buffer,
  // and swapping those under a live view is more machinery than the case
  // is worth.
  if (doc.kind !== 'text') {
    const pane = editorPanes.get(doc.ownerPaneId);
    const target = { path: doc.path, isLocal: doc.isLocal, remoteSessionId: doc.remoteSessionId };
    const reopen = doc.kind === 'pdf' ? openPdfFile : openImageFile;
    discardDoc(doc);
    await reopen(target.path, target.isLocal, target.remoteSessionId, pane);
    return;
  }
  if (doc.dirty && !confirm(`Reload ${doc.title} from disk? Unsaved changes will be lost.`)) return;
  try {
    const content = doc.isLocal
      ? await App.ReadLocalFile(doc.path)
      : await App.ReadRemoteFile(doc.remoteSessionId!, doc.path);
    // Through the model rather than the editor, so this lands on the
    // right document even when it isn't the one on screen.
    doc.model.setValue(content);
    markDocSaved(doc);
    flashStatus(`Reloaded ${doc.title}`);
  } catch (err) {
    flashStatus(`Reload failed: ${err}`, true);
  }
}

// Three-way, the way every editor asks: save and close, discard and
// close, or don't close at all. confirm() only offers two of those, and
// the missing third is the one that protects the work.
function confirmDiscard(doc: EditorDoc): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    buildDialog({
      title: 'Unsaved changes',
      tone: 'warning',
      onDismiss: () => resolve('cancel'),
      fill: (body) => {
        dialogText(body, `${doc.title} has changes that have not been saved.`);
        if (doc.path) dialogField(body, doc.isLocal ? 'File' : 'Remote file', doc.path);
      },
      actions: [
        { label: 'Discard', kind: 'danger', run: () => resolve('discard') },
        { label: 'Cancel', kind: 'secondary', run: () => resolve('cancel') },
        { label: 'Save', run: () => resolve('save') },
      ],
    });
  });
}

async function closeDoc(doc: EditorDoc): Promise<boolean> {
  if (doc.dirty) {
    const answer = await confirmDiscard(doc);
    if (answer === 'cancel') return false;
    if (answer === 'save' && !(await saveDoc(doc))) return false;
  }
  discardDoc(doc);
  return true;
}

// Removes a document with no prompting: used once closeDoc has settled
// the unsaved-changes question.
function discardDoc(doc: EditorDoc) {
  const pane = editorPanes.get(doc.ownerPaneId);
  editorDocs.delete(doc.id);
  if (pane) {
    const index = pane.docIds.indexOf(doc.id);
    if (index >= 0) pane.docIds.splice(index, 1);
    if (pane.activeDocId === doc.id) {
      // Whatever slid into its place, else the one before it, which is
      // what every editor does when you close the rightmost tab.
      pane.activeDocId = pane.docIds[Math.min(index, pane.docIds.length - 1)] ?? null;
      applyActiveDoc(pane);
    }
  }
  // Disposed only after the editor has been pointed somewhere else:
  // disposing a model that's still attached leaves Monaco holding a
  // dead reference.
  doc.model.dispose();
  if (doc.pdf) {
    destroyPdfView(doc.pdf);
    doc.pdf = null;
  }
  if (doc.image) {
    destroyImageView(doc.image);
    doc.image = null;
  }
  if (doc.markdown) {
    destroyMarkdownView(doc.markdown);
    doc.markdown = null;
  }
  if (!pane) return;
  renderDocBar(pane);
  renderTabBar();
}

function cycleDoc(pane: EditorPane, delta: number) {
  if (pane.docIds.length < 2) return;
  const current = pane.activeDocId ? pane.docIds.indexOf(pane.activeDocId) : -1;
  const next = (current + delta + pane.docIds.length) % pane.docIds.length;
  setActiveDoc(pane, pane.docIds[next]);
}

function reorderDocs(pane: EditorPane, draggedId: string, targetId: string) {
  const from = pane.docIds.indexOf(draggedId);
  if (from < 0 || !pane.docIds.includes(targetId)) return;
  pane.docIds.splice(from, 1);
  pane.docIds.splice(pane.docIds.indexOf(targetId), 0, draggedId);
  renderDocBar(pane);
}

// --- Running the file you are editing ---
//
// The editor could write a script onto a host and never do anything
// with it: to see it run you left the pane, found a terminal, and typed
// the path back in by hand. This is the button that closes that loop,
// the same one VS Code puts in the corner of an editor.
//
// Two shapes of "run", because the file types asked for do not share
// one. A page is run by looking at it, so HTML goes to whichever
// browser the OS already associates with it. A script is run by a
// command, so those open a shell in the file's own directory and type
// it there.
//
// The shell is the user's own rather than the interpreter as the root
// process, deliberately: a PTY whose only process is the script dies
// the moment the script does, taking the output with it. Typing into a
// live shell leaves the result on screen, and leaves Up-Enter as the
// way to run it again.

type RunAction = { how: 'browser' } | { how: 'shell'; command: string };

function extensionOf(path: string): string {
  const name = baseName(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

// Quoted for the shell the command is typed into: PowerShell on
// Windows (the local default), a POSIX shell elsewhere and on every
// host. See shellquote.ts for why that is not one rule.
function runActionFor(path: string, windows: boolean): RunAction | null {
  const file = quoteForShell(path, windows ? 'powershell' : 'posix');
  switch (extensionOf(path)) {
    case '.html': case '.htm':
      return { how: 'browser' };
    case '.py': case '.pyw':
      // python3 off Windows, where plain `python` is either absent or
      // still Python 2 on the older distributions.
      return { how: 'shell', command: `${windows ? 'python' : 'python3'} ${file}` };
    case '.ps1':
      // -ExecutionPolicy Bypass applies to this one process and changes
      // nothing about the machine's policy. Without it Windows' default
      // Restricted policy refuses every unsigned local script, which is
      // to say it refuses the file the user just wrote and pressed Run
      // on. Scoped like this it is the narrowest way to make the button
      // mean what it says.
      return { how: 'shell', command: `${windows ? 'powershell' : 'pwsh'} -ExecutionPolicy Bypass -File ${file}` };
    case '.js': case '.mjs': case '.cjs':
      return { how: 'shell', command: `node ${file}` };
    case '.sh': case '.bash':
      return { how: 'shell', command: `bash ${file}` };
    case '.bat': case '.cmd':
      // cmd reads its own quoting once PowerShell has handed it the
      // argument, and double quotes are the only kind it knows.
      return windows ? { how: 'shell', command: `cmd /c ${quoteForShell(path, 'cmd')}` } : null;
    default:
      return null;
  }
}

// What the button should offer for a document, or null when it has
// nothing to offer. A remote file has no local browser to be opened in,
// so HTML on a host is the one runnable extension with no answer here;
// saying why is left to runDoc, which the palette reaches whether or not
// the button is shown.
function runPlanFor(doc: EditorDoc | null): RunAction | null {
  if (!doc?.path) return null;
  const action = runActionFor(doc.path, platformName === 'windows');
  if (!action) return null;
  if (!doc.isLocal && action.how === 'browser') return null;
  return action;
}

function sessionByBackendId(id: string): Session | null {
  for (const tab of tabs.values()) {
    for (const session of allSessions(tab)) {
      if (session.backendId === id) return session;
    }
  }
  return null;
}

// The directory a local path sits in, kept in whichever separator the
// path itself uses: this is handed to a shell as its working directory,
// so it has to stay the shape the OS gave it.
function parentDirOf(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) return '';
  // A file directly under a root needs the separator kept: "/" rather
  // than "", and "C:\" rather than "C:", which Windows reads as "the
  // current directory on C:" and not as the root at all.
  if (cut === 0) return path.slice(0, 1);
  if (path[cut - 1] === ':') return path.slice(0, cut + 1);
  return path.slice(0, cut);
}

async function runDoc(pane: EditorPane, doc: EditorDoc) {
  // Saved first, always. Running the last saved copy of a file you have
  // since edited is the kind of confusion that costs ten minutes before
  // anyone suspects the tool, and every editor with a Run button saves
  // first for that reason. saveDoc turns an untitled buffer into Save
  // As, which is also what has to happen: there is nothing on disk yet.
  if ((doc.dirty || !doc.path) && !(await saveDoc(doc))) return;
  if (!doc.path) return;

  const windows = (await platformPromise) === 'windows';
  const action = runActionFor(doc.path, windows);
  if (!action) {
    flashStatus(`No run command for ${extensionOf(doc.path) || 'a file with no extension'}`, true);
    return;
  }

  if (!doc.isLocal) {
    if (action.how === 'browser') {
      flashStatus('An HTML file on a host has no local browser to open it in; save a copy locally first', true);
      return;
    }
    // Run it where it lives. The session the buffer was opened from is
    // already a shell on that host, so this is the same gesture as the
    // local case: type the command at a prompt that is already there.
    const session = doc.remoteSessionId ? sessionByBackendId(doc.remoteSessionId) : null;
    if (!session) {
      flashStatus('The session this file came from is no longer connected', true);
      return;
    }
    switchToTab(session.ownerTabId);
    sendTextToSession(session, `${action.command}\n`);
    flashStatus(`Running ${doc.title} on ${session.label}`);
    return;
  }

  if (action.how === 'browser') {
    try {
      await App.OpenLocalPathExternally(doc.path);
      flashStatus(`Opened ${doc.title} in your browser`);
    } catch (err) {
      flashStatus(`Could not open ${doc.title}: ${err}`, true);
    }
    return;
  }

  // In the file's own directory, so a script that reads something
  // beside it finds it, and so the command is short enough to read.
  const send = (session: Session) => sendTextToSession(session, `${action.command}\n`);
  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
    await startLocalShellInActiveTab('', `Run ${doc.title}`, parentDirOf(doc.path), send);
  } else {
    await newLocalShellTab('', `Run ${doc.title}`, parentDirOf(doc.path), send);
  }
}

function buildRunButton(pane: EditorPane, doc: EditorDoc, action: RunAction): HTMLDivElement {
  const button = document.createElement('div');
  button.className = 'doc-run';
  const glyph = document.createElement('span');
  glyph.className = 'doc-run-glyph';
  glyph.textContent = '▶';
  const label = document.createElement('span');
  label.textContent = 'Run';
  button.append(glyph, label);
  button.title = action.how === 'browser'
    ? `Open ${doc.title} in your browser`
    : `Run: ${action.command}`;
  button.onclick = (e) => {
    e.stopPropagation();
    void runDoc(pane, doc);
  };
  return button;
}

// --- Editor pane rendering ---

function renderDocBar(pane: EditorPane) {
  pane.docBar.innerHTML = '';
  pane.docBar.appendChild(buildFolderButton(pane));
  // The tabs scroll, the controls either side of them do not. A run
  // button that slides out of reach once enough files are open is the
  // same as not having one, and the folder button was already being
  // scrolled away from for that reason.
  const strip = document.createElement('div');
  strip.className = 'doc-strip';
  for (const docId of pane.docIds) {
    const doc = editorDocs.get(docId);
    if (!doc) continue;
    strip.appendChild(buildDocTab(pane, doc, docId === pane.activeDocId));
  }
  const add = document.createElement('div');
  add.className = 'doc-add';
  add.textContent = '+';
  add.title = 'New file (Ctrl+N)';
  add.onclick = () => { newUntitledDoc(pane); };
  strip.appendChild(add);
  pane.docBar.appendChild(strip);

  // Shown only for a file something can actually be done with, rather
  // than greyed out on every other one. The palette lists Run either
  // way, which is where the answer for the rest lives.
  const active = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  const action = runPlanFor(active ?? null);
  if (active && action) pane.docBar.appendChild(buildRunButton(pane, active, action));
  if (active?.markdown) pane.docBar.appendChild(buildMarkdownToggle(active));
  // Pinned at the far end, and only once there is more than one file to
  // close: with a single document open it would be a second close
  // button for the same thing.
  if (pane.docIds.length >= 2) {
    const closeAll = document.createElement('div');
    closeAll.className = 'doc-close-all';
    closeAll.textContent = '✕ Close all';
    closeAll.title = `Close all ${pane.docIds.length} files (Ctrl+K Ctrl+W)`;
    closeAll.onclick = () => { void closeAllDocs(pane); };
    pane.docBar.appendChild(closeAll);
  }
  refreshTreeHighlights(pane);
}

// --- Closing several documents at once ---
//
// Each one goes through closeDoc, so a file with unsaved changes gets
// the same save / discard / cancel question it would on its own, and it
// is brought to the front first so the question is about the file on
// screen. Cancel stops the whole run with everything after it still
// open, which is what cancel means.
async function closeDocs(pane: EditorPane, docIds: string[]): Promise<boolean> {
  for (const docId of docIds) {
    const doc = editorDocs.get(docId);
    if (!doc) continue;
    if (doc.dirty) setActiveDoc(pane, doc.id);
    if (!(await closeDoc(doc))) return false;
  }
  return true;
}

function closeAllDocs(pane: EditorPane): Promise<boolean> {
  return closeDocs(pane, [...pane.docIds]);
}

function closeOtherDocs(pane: EditorPane, keep: EditorDoc): Promise<boolean> {
  return closeDocs(pane, pane.docIds.filter((id) => id !== keep.id));
}

function closeDocsToTheRight(pane: EditorPane, from: EditorDoc): Promise<boolean> {
  const index = pane.docIds.indexOf(from.id);
  return closeDocs(pane, index < 0 ? [] : pane.docIds.slice(index + 1));
}

function closeSavedDocs(pane: EditorPane): Promise<boolean> {
  return closeDocs(pane, pane.docIds.filter((id) => !editorDocs.get(id)?.dirty));
}

// Right-click on a document tab: the set of close commands every editor
// puts there, so clearing a strip of twelve files is one gesture rather
// than twelve.
function showDocTabMenu(pane: EditorPane, doc: EditorDoc, x: number, y: number) {
  const index = pane.docIds.indexOf(doc.id);
  const others = pane.docIds.length - 1;
  const toRight = index < 0 ? 0 : pane.docIds.length - index - 1;
  const items: { label: string; run: () => void }[] = [
    { label: 'Close', run: () => { void closeDoc(doc); } },
  ];
  if (others > 0) items.push({ label: `Close Others (${others})`, run: () => { void closeOtherDocs(pane, doc); } });
  if (toRight > 0) items.push({ label: `Close to the Right (${toRight})`, run: () => { void closeDocsToTheRight(pane, doc); } });
  if (pane.docIds.some((id) => editorDocs.get(id)?.dirty)) {
    items.push({ label: 'Close Saved', run: () => { void closeSavedDocs(pane); } });
  }
  items.push({ label: `Close All (${pane.docIds.length})`, run: () => { void closeAllDocs(pane); } });
  if (doc.path && doc.isLocal) {
    const path = doc.path;
    items.push({ label: revealLabel(), run: () => { void revealInFileManager(path); } });
  }
  if (doc.path) items.push({ label: 'Copy Path', run: () => { void navigator.clipboard.writeText(doc.path!); } });
  showPaneContextMenu(x, y, items);
}

// Reading or editing, the way Obsidian's tab header shows it: the
// button names the face you are looking at, and a click flips it.
function buildMarkdownToggle(doc: EditorDoc): HTMLDivElement {
  const reading = doc.markdown?.mode === 'reading';
  const el = document.createElement('div');
  el.className = 'doc-view-toggle' + (reading ? ' reading' : '');
  el.textContent = reading ? '\u{1F4D6} Reading' : '✎ Source';
  el.title = reading ? 'Edit the source (Ctrl+E)' : 'Show the reading view (Ctrl+E)';
  el.onclick = () => toggleMarkdownMode(doc);
  return el;
}

function buildDocTab(pane: EditorPane, doc: EditorDoc, isActive: boolean): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'doc-tab' + (isActive ? ' active' : '') + (doc.dirty ? ' dirty' : '');
  el.draggable = true;
  el.title = doc.path ?? `${doc.title} (never saved)`;
  el.onclick = () => setActiveDoc(pane, doc.id);
  // Middle-click closes, the same gesture the remote file list already
  // uses for its own secondary action.
  el.onauxclick = (e) => {
    if (e.button !== 1) return;
    e.preventDefault();
    void closeDoc(doc);
  };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    showDocTabMenu(pane, doc, e.clientX, e.clientY);
  };
  el.addEventListener('dragstart', (event) => {
    event.dataTransfer?.setData('text/xpecter-doc-id', doc.id);
    el.classList.add('dragging');
  });
  el.addEventListener('dragend', () => {
    el.classList.remove('dragging');
    pane.docBar.querySelectorAll('.drop-target').forEach((item) => item.classList.remove('drop-target'));
  });
  el.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', (event) => {
    event.preventDefault();
    el.classList.remove('drop-target');
    const draggedId = event.dataTransfer?.getData('text/xpecter-doc-id');
    if (draggedId && draggedId !== doc.id) reorderDocs(pane, draggedId, doc.id);
  });

  if (!doc.isLocal) {
    const remote = document.createElement('span');
    remote.className = 'doc-remote';
    remote.textContent = '\u{1F310}';
    remote.title = 'On a remote host';
    el.appendChild(remote);
  }

  const name = document.createElement('span');
  name.className = 'doc-name';
  name.textContent = doc.title;
  el.appendChild(name);

  const dot = document.createElement('span');
  dot.className = 'doc-dot';
  dot.textContent = '•';
  el.appendChild(dot);

  const close = document.createElement('span');
  close.className = 'doc-close';
  close.textContent = '✕';
  close.title = 'Close file (Ctrl+W)';
  close.onclick = (e) => {
    e.stopPropagation();
    void closeDoc(doc);
  };
  el.appendChild(close);
  return el;
}

function renderRecentFiles(pane: EditorPane) {
  pane.recentBox.innerHTML = '';
  const folders = loadRecentFolders().filter((folder) => folder !== pane.folder);
  if (folders.length > 0) {
    pane.recentBox.appendChild(recentHead('Recent folders', false));
    for (const folder of folders) {
      pane.recentBox.appendChild(recentRow(folder, '\u{1F4C1}', () => { void openFolder(pane, folder); }));
    }
  }
  const recent = loadRecentFiles();
  if (recent.length === 0) return;
  pane.recentBox.appendChild(recentHead('Recent files', folders.length > 0));
  for (const path of recent) {
    pane.recentBox.appendChild(recentRow(path, '', () => { void openLocalFile(path, pane); }));
  }
}

function recentHead(text: string, spaced: boolean): HTMLDivElement {
  const head = document.createElement('div');
  head.className = 'editor-recent-head';
  if (spaced) head.style.marginTop = '12px';
  head.textContent = text;
  return head;
}

function recentRow(path: string, glyph: string, run: () => void): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'editor-recent-row';
  row.title = path;
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = glyph ? `${glyph} ${baseName(path)}` : baseName(path);
  const dir = document.createElement('span');
  dir.className = 'dir';
  dir.textContent = dirName(path);
  row.append(name, dir);
  row.onclick = run;
  return row;
}

// The status bar is the discoverable half of the editor: every readout
// on it is also the control that changes what it reports.
function renderEditorStatusBar(pane: EditorPane) {
  pane.statusBar.innerHTML = '';
  pane.positionEl = null;
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;

  const path = document.createElement('span');
  path.className = 'es-path';
  if (!doc) path.textContent = 'No file open';
  else if (!doc.path) path.textContent = `${doc.title} — not saved yet`;
  else path.textContent = doc.isLocal ? doc.path : `remote: ${doc.path}`;
  path.title = path.textContent;
  if (doc?.dirty) {
    const marker = document.createElement('span');
    marker.className = 'es-dirty';
    marker.textContent = ' • unsaved';
    path.appendChild(marker);
  }
  pane.statusBar.appendChild(path);
  if (!doc) return;

  // A viewer document has none of the things the rest of this bar
  // reports: no cursor, no indentation, no line endings, no language. It
  // gets the one fact that is true of it, and a way back to the system
  // application, instead.
  if (doc.kind === 'pdf') {
    const pages = doc.pdf ? doc.pdf.file.numPages : 0;
    statusItem(pane, `PDF · ${pages} ${pages === 1 ? 'page' : 'pages'}`, 'Open in the application your system uses for this file', () => { void openViewerExternally(doc); });
    return;
  }
  if (doc.kind === 'image') {
    const label = doc.image ? `Image · ${doc.image.naturalWidth} × ${doc.image.naturalHeight}` : 'Image';
    statusItem(pane, label, 'Open in the application your system uses for this file', () => { void openViewerExternally(doc); });
    return;
  }

  // A note reports its length in words, as Obsidian does, and which
  // face is showing. In reading mode that is the whole story: there
  // is no cursor, and the indentation and language of the source are
  // not what you are looking at.
  if (doc.markdown) {
    const words = countWords(doc.model.getValue());
    const face = doc.markdown.mode === 'reading' ? 'Reading view' : 'Source';
    statusItem(pane, `${face} · ${words} ${words === 1 ? 'word' : 'words'}`, 'Toggle reading view (Ctrl+E)', () => toggleMarkdownMode(doc));
    if (doc.markdown.mode === 'reading') {
      // Only once it is not 100%: at the stylesheet's own size there is
      // nothing to report, and a click puts it back there.
      if (editorPrefs.markdownZoom !== 1) {
        statusItem(pane, `${Math.round(editorPrefs.markdownZoom * 100)}%`, 'Reset zoom (Ctrl+0)', () => setMarkdownZoom(1));
      }
      return;
    }
  }

  pane.positionEl = statusItem(pane, '', 'Go to line (Ctrl+G)', () => runEditorAction(pane, 'editor.action.gotoLine'));
  updateStatusPosition(pane);
  statusItem(pane, indentLabel(doc), 'Change indentation', () => chooseIndentation(pane));
  statusItem(pane, doc.model.getEOL() === '\r\n' ? 'CRLF' : 'LF', 'Change line endings', () => chooseLineEndings(pane));
  statusItem(pane, languageLabel(doc.model.getLanguageId()), 'Change language', () => chooseLanguage(pane));
  statusItem(pane, editorPrefs.wordWrap ? 'Wrap' : 'No wrap', 'Toggle word wrap (Alt+Z)', toggleWordWrap);
}

function statusItem(pane: EditorPane, text: string, title: string, run: () => void): HTMLElement {
  const el = document.createElement('span');
  el.className = 'es-item';
  el.textContent = text;
  el.title = title;
  el.onclick = run;
  pane.statusBar.appendChild(el);
  return el;
}

function indentLabel(doc: EditorDoc): string {
  const options = doc.model.getOptions();
  return options.insertSpaces ? `Spaces: ${options.tabSize}` : `Tab width: ${options.tabSize}`;
}

// Only the cursor readout changes as you type, so it's written in place
// rather than rebuilding the whole bar on every keystroke.
function updateStatusPosition(pane: EditorPane) {
  if (!pane.positionEl) return;
  const position = pane.editor.getPosition();
  if (!position) {
    pane.positionEl.textContent = '';
    return;
  }
  const selection = pane.editor.getSelection();
  const model = pane.editor.getModel();
  const selected = selection && model && !selection.isEmpty()
    ? model.getValueInRange(selection).length
    : 0;
  pane.positionEl.textContent = `Ln ${position.lineNumber}, Col ${position.column}`
    + (selected ? ` (${selected} selected)` : '');
}

// --- Editor workspaces (SPE-105) ---
// A folder opened inside one editor pane, with a tree beside the
// buffer. Open File and Save As start there, and Go to File reaches
// anything the tree has already listed.

const RECENT_FOLDERS_LIMIT = 8;

function loadRecentFolders(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-editor-recent-folders') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function rememberRecentFolder(folder: string) {
  const next = [folder, ...loadRecentFolders().filter((entry) => entry !== folder)].slice(0, RECENT_FOLDERS_LIMIT);
  localStorage.setItem('xpecter-editor-recent-folders', JSON.stringify(next));
}

async function chooseFolder(pane: EditorPane) {
  const folder = await App.SelectFolder();
  if (!folder) return; // cancelled
  await openFolder(pane, folder);
}

async function openFolder(pane: EditorPane, folder: string) {
  pane.folder = folder;
  // A search belongs to the folder it ran in.
  pane.search = undefined;
  pane.expanded = new Set([folder]);
  pane.treeCache.clear();
  pane.root.classList.add('has-folder');
  rememberRecentFolder(folder);
  renderRecentFiles(pane);
  renderDocBar(pane);
  renderFolderList();
  await renderEditorTree(pane);
  pane.editor.layout();
}

function closeFolder(pane: EditorPane) {
  pane.folder = null;
  pane.search = undefined;
  pane.expanded.clear();
  pane.treeCache.clear();
  pane.root.classList.remove('has-folder');
  pane.tree.innerHTML = '';
  renderRecentFiles(pane);
  renderDocBar(pane);
  renderFolderList();
  pane.editor.layout();
  // Closing the last open folder is what drops the final watch, so this
  // path has to report the new set too; it never reaches renderEditorTree.
  syncWatchedDirs();
}

async function refreshFolder(pane: EditorPane) {
  pane.treeCache.clear();
  await renderEditorTree(pane);
}

// Creating from the tree is how a folder you already have open grows.
// Every other local write path starts at an OS dialog, which answers
// "where should this buffer go" rather than "add a file to the folder I
// am working in", and a workspace needs the second one.
//
// The directory is a parameter rather than an assumption: the tree head
// creates at the workspace root, a folder row creates inside itself.
async function createInTree(pane: EditorPane, dir: string, kind: 'file' | 'folder') {
  const name = prompt(`New ${kind} in ${baseName(dir)}:`);
  if (name === null) return; // cancelled
  let path: string;
  try {
    path = kind === 'file'
      ? await App.CreateLocalFile(dir, name)
      : await App.CreateLocalDir(dir, name);
  } catch (err) {
    // The backend's own refusals arrive here alongside real IO errors:
    // a name already taken, or a name that is really a path. Both say
    // something worth reading, so neither is reworded.
    flashStatus(String(err), true);
    return;
  }
  // The new entry has to actually show up: its level is cached, and the
  // folder it landed in may have been collapsed.
  pane.expanded.add(dir);
  if (kind === 'folder') pane.expanded.add(path);
  await refreshFolder(pane);
  flashStatus(`Created ${baseName(path)}`);
  // A new file opens, because creating one is how you start writing it.
  if (kind === 'file') await openLocalFile(path, pane);
}

// Renaming from the tree, the local counterpart to the remote browser's
// row action. The workspace root is deliberately not renameable here:
// its path is held by the recent-folders list, the pinned sidebar and
// the pane itself, and moving it out from under those is a different
// job from renaming something inside the folder you are working in.
async function renameInTree(pane: EditorPane, path: string, isDir: boolean) {
  const current = baseName(path);
  const next = prompt(`Rename ${current} to:`, current);
  if (next === null || next === current) return; // cancelled, or unchanged
  let renamed: string;
  try {
    renamed = await App.RenameLocalEntry(path, next);
  } catch (err) {
    flashStatus(String(err), true);
    return;
  }

  // A buffer open on the renamed file, or on anything inside a renamed
  // folder, follows it, so saving writes the new name instead of
  // recreating the old one. Deliberately repoint rather than retarget:
  // nothing was written, so an unsaved buffer is still unsaved.
  repointDocsUnder(path, renamed, true, null);

  if (isDir) {
    // Every expanded path under the old name still refers to it, so a
    // renamed folder would collapse and take its open subfolders with
    // it. Rewritten rather than dropped, so the tree looks the same
    // afterwards apart from the name.
    const remapped = new Set<string>();
    for (const entry of pane.expanded) {
      remapped.add(entry === path || entry.startsWith(path + '\\') || entry.startsWith(path + '/')
        ? renamed + entry.slice(path.length)
        : entry);
    }
    pane.expanded = remapped;
  }

  await refreshFolder(pane);
  flashStatus(`Renamed to ${baseName(renamed)}`);
}

// --- Deleting files and folders ---
//
// The workspace tree, the remote browser and the editor could all
// create and rename, and none of them could remove. The only way to
// take a file back off a host was to leave the file UI, find the
// terminal pane and type rm, which is both the least safe way to do it
// and the reason the file surfaces read as half a file manager.
//
// Everything below is deliberately loud. There is no recycle bin here:
// a local delete does not go to the OS trash, and SFTP has no such
// concept at all, so the confirmation is a danger dialog that names the
// full path and, for a folder, how much is going with it, rather than
// the one-line confirm() used for things that can be undone.

// True when `candidate` sits inside `dir`. Both separators are checked
// on every platform: local paths on Windows use one, remote paths
// always use the other, and this is asked about both.
function isPathUnder(candidate: string, dir: string): boolean {
  return candidate.startsWith(`${dir}/`) || candidate.startsWith(`${dir}\\`);
}

// Every open document on a renamed entry, or inside it when it is a
// folder, is pointed at the new name. Only the exact path used to be
// repointed, so a buffer on a file inside a renamed folder kept the old
// path and its next save failed with "no such file". Returns how many
// documents moved.
function repointDocsUnder(oldPath: string, newPath: string, isLocal: boolean, remoteSessionId: string | null): number {
  let moved = 0;
  for (const doc of editorDocs.values()) {
    if (!doc.path || doc.isLocal !== isLocal) continue;
    if (!isLocal && doc.remoteSessionId !== remoteSessionId) continue;
    if (doc.path === oldPath) {
      repointDoc(doc, { path: newPath, isLocal, remoteSessionId });
    } else if (isPathUnder(doc.path, oldPath)) {
      repointDoc(doc, { path: newPath + doc.path.slice(oldPath.length), isLocal, remoteSessionId });
    } else {
      continue;
    }
    moved += 1;
  }
  return moved;
}

// What a directory holds, so the confirmation can say it. A listing that
// fails answers null rather than 0: a folder that cannot be read is
// exactly the one whose contents must not be described as "empty".
async function countChildren(list: Promise<unknown[]>): Promise<number | null> {
  try {
    return (await list).length;
  } catch {
    return null;
  }
}

function confirmDelete(opts: { path: string; isDir: boolean; children: number | null; label: string }): Promise<boolean> {
  const name = baseName(opts.path);
  return new Promise((resolve) => {
    buildDialog({
      title: opts.isDir ? 'Delete folder' : 'Delete file',
      tone: 'danger',
      onDismiss: () => resolve(false),
      fill: (body) => {
        if (!opts.isDir) {
          dialogText(body, `${name} will be deleted.`, 'danger');
        } else if (opts.children === null) {
          dialogText(body, `${name} and everything inside it will be deleted. The folder could not be read, so there is no saying how much that is.`, 'danger');
        } else if (opts.children === 0) {
          dialogText(body, `${name} will be deleted. It is empty.`, 'danger');
        } else {
          const count = `${opts.children} ${opts.children === 1 ? 'entry' : 'entries'}`;
          dialogText(body, `${name} will be deleted, along with the ${count} inside it and anything nested deeper.`, 'danger');
        }
        dialogField(body, opts.label, opts.path);
        dialogText(body, 'This is permanent. Nothing is moved to a recycle bin, and there is nothing to restore it from afterwards.');
      },
      actions: [
        { label: 'Delete', kind: 'danger', run: () => resolve(true) },
        { label: 'Cancel', kind: 'secondary', run: () => resolve(false) },
      ],
    });
  });
}

// Open buffers on something that has just been deleted. An unmodified
// one is closed: it is a view of a file that no longer exists, and
// leaving it open invites a Ctrl+S that quietly recreates what was just
// removed. A modified one is kept open on purpose, because its contents
// are now the only copy left of that work, and Save is the thing that
// would rescue them. Returns how many were kept, so the caller can say
// so rather than leaving it to be noticed.
function closeDocsUnder(target: string, isDir: boolean, isLocal: boolean, remoteSessionId: string | null): number {
  let kept = 0;
  for (const doc of Array.from(editorDocs.values())) {
    if (!doc.path || doc.isLocal !== isLocal) continue;
    if (!isLocal && doc.remoteSessionId !== remoteSessionId) continue;
    if (doc.path !== target && !(isDir && isPathUnder(doc.path, target))) continue;
    if (doc.dirty) {
      kept += 1;
      continue;
    }
    discardDoc(doc);
  }
  return kept;
}

// Says what happened, folding in the "your unsaved work is still here"
// case so it arrives with the deletion rather than as a surprise later.
function flashDeleted(name: string, kept: number) {
  if (kept === 0) {
    flashStatus(`Deleted ${name}`);
    return;
  }
  const buffers = kept === 1 ? 'buffer' : 'buffers';
  flashStatus(`Deleted ${name}; ${kept} unsaved ${buffers} left open, holding the only copy of that work`);
}

async function deleteInTree(pane: EditorPane, path: string, isDir: boolean) {
  const children = isDir ? await countChildren(App.ListLocalDir(path)) : null;
  if (!(await confirmDelete({ path, isDir, children, label: isDir ? 'Folder' : 'File' }))) return;
  try {
    // An empty folder is removed without the recursive flag, so a
    // folder that gained a file between the count above and this call
    // is refused rather than silently taking it: the question that was
    // answered was about an empty folder.
    await App.DeleteLocalEntry(path, isDir && children !== 0);
  } catch (err) {
    flashStatus(String(err), true);
    return;
  }
  const kept = closeDocsUnder(path, isDir, true, null);
  if (isDir) {
    // Expanded paths under a folder that no longer exists would keep
    // the tree trying to list it on every render.
    for (const entry of Array.from(pane.expanded)) {
      if (entry === path || isPathUnder(entry, path)) pane.expanded.delete(entry);
    }
  }
  await refreshFolder(pane);
  flashDeleted(baseName(path), kept);
}

async function renderEditorTree(pane: EditorPane) {
  pane.tree.innerHTML = '';
  const folder = pane.folder;
  if (!folder) return;

  const head = document.createElement('div');
  head.className = 'editor-tree-head';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = baseName(folder);
  name.title = folder;
  head.appendChild(name);
  head.appendChild(treeAction('＋', `New file in ${baseName(folder)}`, () => { void createInTree(pane, folder, 'file'); }));
  head.appendChild(treeAction('⊞', `New folder in ${baseName(folder)}`, () => { void createInTree(pane, folder, 'folder'); }));
  head.appendChild(treeAction('⟳', 'Reread this folder from disk', () => { void refreshFolder(pane); }));
  head.appendChild(treeAction('🔍', 'Find in files (Ctrl+Shift+F)', () => openTreeSearch(pane)));
  head.appendChild(treeAction('⧉', `${revealLabel()}: ${baseName(folder)}`, () => { void revealInFileManager(folder); }));
  head.appendChild(treeAction('\u{1F4C1}', 'Open a different folder', () => { void chooseFolder(pane); }));
  head.appendChild(treeAction('✕', 'Close this folder', () => closeFolder(pane)));
  pane.tree.appendChild(head);

  // Find in files takes the tree's place while it is open: the box
  // under the header, then the results, then nothing else.
  if (pane.search) {
    pane.tree.appendChild(buildTreeSearchRow(pane));
    if (pane.search.result || pane.search.running) {
      pane.tree.appendChild(buildSearchResults(pane));
      syncWatchedDirs();
      return;
    }
  }

  const body = document.createElement('div');
  pane.tree.appendChild(body);
  await appendTreeLevel(pane, body, folder, 0);
  // Every level the tree draws is cached by now, so this is the point
  // where the set of directories worth watching is actually known.
  syncWatchedDirs();
}

// --- Find in files ---
// Monaco searches the buffer in front of you; this asks the whole
// workspace folder. The backend walks it (search.go) and the results
// take the tree's place until the box is closed.

function openTreeSearch(pane: EditorPane) {
  if (!pane.folder) {
    flashStatus('Open a folder first: find in files searches the workspace folder', true);
    return;
  }
  if (!pane.search) pane.search = { query: '', regex: false, caseSensitive: false, result: null, running: false };
  void renderEditorTree(pane).then(() => {
    const input = pane.tree.querySelector<HTMLInputElement>('.tree-search input');
    input?.focus();
    input?.select();
  });
}

function closeTreeSearch(pane: EditorPane) {
  pane.search = undefined;
  void renderEditorTree(pane);
  pane.editor.focus();
}

async function runTreeSearch(pane: EditorPane) {
  const state = pane.search;
  if (!state || !pane.folder || !state.query) return;
  state.running = true;
  state.result = null;
  void renderEditorTree(pane);
  try {
    state.result = await App.SearchLocalFiles(pane.folder, state.query, state.regex, state.caseSensitive);
  } catch (err) {
    flashStatus(`Search failed: ${err}`, true);
    state.result = { hits: [], truncated: false, files: 0 };
  } finally {
    state.running = false;
  }
  if (pane.search === state) void renderEditorTree(pane);
}

function buildTreeSearchRow(pane: EditorPane): HTMLDivElement {
  const state = pane.search!;
  const row = document.createElement('div');
  row.className = 'tree-search';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Find in files (Enter to search)';
  input.spellcheck = false;
  input.value = state.query;
  input.oninput = () => { state.query = input.value; };
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runTreeSearch(pane);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTreeSearch(pane);
    }
  };
  const toggle = (label: string, title: string, get: () => boolean, set: (v: boolean) => void) => {
    const el = document.createElement('span');
    el.className = 'term-find-toggle' + (get() ? ' on' : '');
    el.textContent = label;
    el.title = title;
    el.onclick = () => {
      set(!get());
      el.classList.toggle('on', get());
      if (state.result) void runTreeSearch(pane);
      input.focus();
    };
    return el;
  };
  const close = document.createElement('span');
  close.className = 'term-find-btn';
  close.textContent = '✕';
  close.title = 'Close (Escape)';
  close.onclick = () => closeTreeSearch(pane);
  row.append(
    input,
    toggle('Aa', 'Match case', () => state.caseSensitive, (v) => { state.caseSensitive = v; }),
    toggle('.*', 'Regular expression', () => state.regex, (v) => { state.regex = v; }),
    close,
  );
  return row;
}

function buildSearchResults(pane: EditorPane): HTMLDivElement {
  const state = pane.search!;
  const box = document.createElement('div');
  const summary = document.createElement('div');
  summary.className = 'search-summary';
  box.appendChild(summary);
  if (state.running || !state.result) {
    summary.textContent = 'Searching…';
    return box;
  }
  const { hits, truncated, files } = state.result;
  const fileCount = new Set(hits.map((h) => h.path)).size;
  summary.textContent = hits.length === 0
    ? `No matches in ${files} files`
    : `${hits.length}${truncated ? '+' : ''} matches in ${fileCount} files${truncated ? ' (stopped early; narrow the search)' : ''}`;
  let current = '';
  const folder = pane.folder ?? '';
  for (const hit of hits) {
    if (hit.path !== current) {
      current = hit.path;
      const file = document.createElement('div');
      file.className = 'search-file';
      file.textContent = isPathUnder(hit.path, folder) ? hit.path.slice(folder.length + 1) : hit.path;
      file.title = hit.path;
      box.appendChild(file);
    }
    const row = document.createElement('div');
    row.className = 'search-hit';
    const line = document.createElement('span');
    line.className = 'search-line';
    line.textContent = String(hit.line);
    row.appendChild(line);
    row.append(hit.text);
    row.title = `${hit.path}:${hit.line}`;
    row.onclick = () => { void openSearchHit(pane, hit); };
    box.appendChild(row);
  }
  return box;
}

async function openSearchHit(pane: EditorPane, hit: SearchHit) {
  await openLocalFile(hit.path, pane);
  const doc = findOpenDoc(hit.path, true, null);
  const owner = doc ? editorPanes.get(doc.ownerPaneId) : null;
  if (!doc || !owner) return;
  setActiveDoc(owner, doc.id);
  owner.editor.setPosition({ lineNumber: hit.line, column: hit.column });
  owner.editor.revealLineInCenter(hit.line);
  owner.editor.focus();
}

function treeAction(glyph: string, title: string, run: () => void, tone?: 'danger'): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = tone ? `act ${tone}` : 'act';
  el.textContent = glyph;
  el.title = title;
  // Stopped as well as run: on a folder row this click would otherwise
  // reach the row and toggle it open or shut under the new entry.
  el.onclick = (e) => { e.stopPropagation(); run(); };
  return el;
}

function treeNote(text: string, depth: number): HTMLDivElement {
  const note = document.createElement('div');
  note.className = 'editor-tree-note';
  note.style.paddingLeft = `${12 + depth * 12}px`;
  note.textContent = text;
  return note;
}

async function appendTreeLevel(pane: EditorPane, parent: HTMLElement, dir: string, depth: number) {
  let entries = pane.treeCache.get(dir);
  if (!entries) {
    try {
      entries = await App.ListLocalDir(dir);
    } catch (err) {
      // A folder that can't be read is worth saying so in place, rather
      // than an empty level that looks like an empty directory.
      parent.appendChild(treeNote(String(err), depth));
      return;
    }
    pane.treeCache.set(dir, entries);
  }
  if (entries.length === 0) {
    parent.appendChild(treeNote('empty', depth));
    return;
  }
  const openPaths = new Set(Array.from(editorDocs.values(), (doc) => doc.path));
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'tree-row' + (!entry.isDir && openPaths.has(entry.path) ? ' open' : '');
    row.style.paddingLeft = `${8 + depth * 12}px`;
    row.title = entry.path;
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = entry.isDir ? (pane.expanded.has(entry.path) ? '▾' : '▸') : '';
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = entry.name;
    row.append(chev, label);
    // So a subfolder can be created in without first making it the
    // workspace root. Folders only: a file has nothing to create inside.
    if (entry.isDir) {
      row.appendChild(treeAction('＋', `New file in ${entry.name}`, () => { void createInTree(pane, entry.path, 'file'); }));
      row.appendChild(treeAction('⊞', `New folder in ${entry.name}`, () => { void createInTree(pane, entry.path, 'folder'); }));
    }
    row.appendChild(treeAction('✎', `Rename ${entry.name}`, () => { void renameInTree(pane, entry.path, entry.isDir); }));
    row.appendChild(treeAction('\u{1F5D1}', `Delete ${entry.name}`, () => { void deleteInTree(pane, entry.path, entry.isDir); }, 'danger'));
    // Right-click: the row's actions by name, plus the two that have no
    // icon of their own. A folder is opened in the file manager as
    // itself; a file is shown selected in its folder.
    row.oncontextmenu = (e) => {
      e.preventDefault();
      const items: { label: string; run: () => void }[] = entry.isDir
        ? [
          { label: 'New File…', run: () => { void createInTree(pane, entry.path, 'file'); } },
          { label: 'New Folder…', run: () => { void createInTree(pane, entry.path, 'folder'); } },
        ]
        : [{ label: 'Open', run: () => { void openLocalFile(entry.path, pane); } }];
      items.push(
        { label: 'Rename…', run: () => { void renameInTree(pane, entry.path, entry.isDir); } },
        { label: 'Delete…', run: () => { void deleteInTree(pane, entry.path, entry.isDir); } },
        { label: revealLabel(), run: () => { void revealInFileManager(entry.path); } },
        { label: 'Copy Path', run: () => { void navigator.clipboard.writeText(entry.path); } },
      );
      showPaneContextMenu(e.clientX, e.clientY, items);
    };
    row.onclick = () => {
      if (!entry.isDir) {
        void openLocalFile(entry.path, pane);
        return;
      }
      if (pane.expanded.has(entry.path)) {
        pane.expanded.delete(entry.path);
      } else {
        pane.expanded.add(entry.path);
        // The watcher only follows folders that are open, so this level
        // may have gone stale while it was shut. Drop it and pay for one
        // listing on expand rather than showing what was there before.
        pane.treeCache.delete(entry.path);
      }
      void renderEditorTree(pane);
    };
    parent.appendChild(row);
    if (entry.isDir && pane.expanded.has(entry.path)) {
      const child = document.createElement('div');
      parent.appendChild(child);
      await appendTreeLevel(pane, child, entry.path, depth + 1);
    }
  }
}

// Which tree rows are currently open as documents. Toggled in place
// rather than through a full re-render, since this runs every time a
// document is opened, closed or switched.
function refreshTreeHighlights(pane: EditorPane) {
  if (!pane.folder) return;
  const openPaths = new Set(Array.from(editorDocs.values(), (doc) => doc.path));
  pane.tree.querySelectorAll('.tree-row').forEach((row) => {
    const rowPath = (row as HTMLElement).title;
    row.classList.toggle('open', !!rowPath && openPaths.has(rowPath));
  });
}

// A folder that grows while you are looking at it should show the new
// file without being asked.
//
// The local tree is driven by real filesystem notifications: the
// backend watches exactly the directories drawn on screen and emits
// "fs:changed". The slow pass below is a backstop, not the mechanism.
// It stays because a watch can fail to register or miss an event
// without saying so (a network path, a filesystem with no notification
// support, the platform's watch limit), and the cost of being wrong
// about that is a tree that silently stops updating. Re-listing a
// handful of visible directories every fifteen seconds is cheap
// insurance against a failure mode with no other symptom.
//
// The remote browser has no equivalent and polls outright: it is SFTP,
// which has no watch verb at all.

const TREE_WATCH_INTERVAL_MS = 15000;

// Name, kind and size, in listing order. Size is deliberately left out
// for directories: on Linux a directory's own size changes when a file
// is created inside it, which would redraw the tree for a change in a
// folder that may not even be expanded. Shaped for both LocalFile and
// RemoteFile, since the two trees are the same shape.
function listingSignature(entries: Array<{ name: string; isDir: boolean; size: number }>): string {
  return entries.map((e) => (e.isDir ? `d:${e.name}` : `f:${e.name}:${e.size}`)).join('\n');
}

// The directories the tree is currently drawing: the root, plus every
// expanded folder reachable from it. Walked the same way appendTreeLevel
// walks, so the two can't drift. pane.expanded on its own is not the
// answer, it keeps entries for subfolders whose parent has since been
// collapsed, and those are not on screen.
function visibleTreeDirs(pane: EditorPane): string[] {
  const folder = pane.folder;
  if (!folder) return [];
  const dirs = [folder];
  const walk = (dir: string) => {
    for (const entry of pane.treeCache.get(dir) ?? []) {
      if (!entry.isDir || !pane.expanded.has(entry.path)) continue;
      dirs.push(entry.path);
      walk(entry.path);
    }
  };
  walk(folder);
  return dirs;
}

async function watchEditorTree(pane: EditorPane) {
  if (!pane.folder) return;
  let changed = false;
  for (const dir of visibleTreeDirs(pane)) {
    let entries: LocalFile[];
    try {
      entries = await App.ListLocalDir(dir);
    } catch {
      // The folder went away or stopped being readable. Drop its cached
      // level so the redraw re-reads it and reports the failure in
      // place, which is appendTreeLevel's job rather than the watcher's.
      if (pane.treeCache.delete(dir)) changed = true;
      continue;
    }
    // An absent cache entry counts as a change even against an empty
    // listing: that is the state the error path above leaves behind, and
    // a folder that becomes readable again while still empty has to
    // clear the error note it is currently showing.
    const cached = pane.treeCache.get(dir);
    if (cached && listingSignature(entries) === listingSignature(cached)) continue;
    pane.treeCache.set(dir, entries);
    changed = true;
  }
  if (!changed) return;
  // Every visible level is warm now, so the redraw is cache-only. Scroll
  // is restored because a file appearing three levels down must not
  // throw the view back to the root.
  const scrollTop = pane.tree.scrollTop;
  await renderEditorTree(pane);
  pane.tree.scrollTop = scrollTop;
}

// One pass at a time: on a mapped drive a listing can outlast the
// interval, and stacked ticks would queue round trips behind each other.
let treeWatchRunning = false;

async function runTreeWatchPass() {
  if (treeWatchRunning || document.hidden) return;
  treeWatchRunning = true;
  try {
    for (const pane of editorPanes.values()) {
      // Panes belonging to other tabs are display:none. Their trees are
      // re-read when the tab is switched to, which is soon enough.
      if (pane.folder && pane.session.ownerTabId === activeTabId) await watchEditorTree(pane);
    }
  } finally {
    treeWatchRunning = false;
  }
}

setInterval(() => { void runTreeWatchPass(); }, TREE_WATCH_INTERVAL_MS);
// Coming back to the window is the moment a folder is most likely to
// have changed behind the app's back, so don't wait out the interval.
window.addEventListener('focus', () => { void runTreeWatchPass(); });

// --- Filesystem notifications for the local tree ---

// Every directory any on-screen tree is drawing, across all panes. This
// is the set handed to the backend watcher, and the set an incoming
// change is matched against.
function watchedTreeDirs(): string[] {
  const dirs = new Set<string>();
  for (const pane of editorPanes.values()) {
    if (!pane.folder) continue;
    for (const dir of visibleTreeDirs(pane)) dirs.add(dir);
  }
  return Array.from(dirs);
}

// The last set sent, joined, so an unchanged set doesn't cross the
// bridge again. syncWatchedDirs runs after every render, which is often.
let sentWatchKey = ' ';

function syncWatchedDirs() {
  const dirs = watchedTreeDirs();
  const key = dirs.slice().sort().join('\n');
  if (key === sentWatchKey) return;
  sentWatchKey = key;
  void App.WatchLocalDirs(dirs).catch(() => {
    // Watching is an optimisation over the reconciliation pass, so a
    // backend that can't watch is not worth interrupting anyone about.
    // Clear the cached key so the next render tries again.
    sentWatchKey = ' ';
  });
}

runtime.EventsOn('fs:changed', (payload: unknown) => {
  const changed = new Set(Array.isArray(payload) ? (payload as string[]) : []);
  if (changed.size === 0) return;
  for (const pane of editorPanes.values()) {
    if (!pane.folder) continue;
    // Only panes actually showing one of the changed directories. A
    // change under a folder that this pane has collapsed is not its
    // business, and re-listing for it would undo the point of watching
    // a narrow set in the first place.
    if (!visibleTreeDirs(pane).some((dir) => changed.has(dir))) continue;
    void watchEditorTree(pane);
  }
});

// SPE-106: folders pinned to the sidebar are the editor's counterpart
// to saved sessions, so the two reach each other: pinning one opens it,
// and the editor's own folder menu lists them.

function folderLabel(folder: Folder): string {
  return folder.name || baseName(folder.path);
}

async function renderFolderList() {
  let folders: Folder[];
  try {
    folders = await App.ListFolders();
  } catch {
    return;
  }
  const list = document.getElementById('folder-list')!;
  list.innerHTML = '';

  // The filter field covers the whole panel, not just the Sessions
  // section, same as the local shells list above.
  const query = sessionSearchQuery.trim().toLowerCase();
  const visible = query
    ? folders.filter((f) => folderLabel(f).toLowerCase().includes(query) || f.path.toLowerCase().includes(query))
    : folders;

  document.getElementById('folders-count')!.textContent = String(folders.length);

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'side-empty';
    empty.textContent = query ? 'No folders match.' : 'No folders pinned yet.';
    list.appendChild(empty);
    return;
  }

  const openFolders = new Set(Array.from(editorPanes.values(), (pane) => pane.folder));
  for (const folder of visible) {
    list.appendChild(buildFolderRow(folder, openFolders.has(folder.path)));
  }
}

function buildFolderRow(folder: Folder, isOpen: boolean): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'side-row' + (isOpen ? ' folder-open' : '');
  row.tabIndex = -1;
  row.title = isOpen ? `${folder.path} — open in an editor` : folder.path;
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData(FOLDER_DRAG, folder.id);
  });
  acceptReorderDrop(row, FOLDER_DRAG, (movedId, side) => { void moveFolderNextTo(movedId, folder.id, side); });

  const icon = document.createElement('span');
  icon.className = 'side-dot';
  icon.style.cssText = 'box-shadow:none;background:transparent;width:auto;height:auto;font-size:10px;line-height:1;';
  icon.textContent = '\u{1F4C1}';
  row.appendChild(icon);

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = folderLabel(folder);
  row.appendChild(name);

  const rename = document.createElement('span');
  rename.className = 'act neutral';
  rename.textContent = '✎';
  rename.title = 'Rename';
  rename.onclick = async (e) => {
    e.stopPropagation();
    const next = prompt('Name for this folder:', folderLabel(folder));
    if (next === null) return; // cancelled
    await App.SaveFolder({ ...folder, name: next.trim() });
    renderFolderList();
  };
  row.appendChild(rename);

  const reveal = document.createElement('span');
  reveal.className = 'act neutral';
  reveal.textContent = '⧉';
  reveal.title = revealLabel();
  reveal.onclick = (e) => {
    e.stopPropagation();
    void revealInFileManager(folder.path);
  };
  row.appendChild(reveal);

  const unpin = document.createElement('span');
  unpin.className = 'act';
  unpin.textContent = '✕';
  // No confirmation: this is a bookmark, the folder itself is untouched
  // and re-pinning it is one click away.
  unpin.title = 'Unpin (the folder itself is left alone)';
  unpin.onclick = async (e) => {
    e.stopPropagation();
    await App.DeleteFolder(folder.id);
    renderFolderList();
  };
  row.appendChild(unpin);

  row.onclick = () => { void openFolderInEditor(folder.path); };
  return row;
}

// Opens a folder in whichever editor has focus, else the last one used,
// else a new editor session: the same way opening a file picks where it
// lands.
async function openFolderInEditor(path: string) {
  await openFolder(editorPaneForOpening(), path);
}

async function pinFolder() {
  const path = await App.SelectFolder();
  if (!path) return; // cancelled
  const existing = (await App.ListFolders()).find((folder) => folder.path === path);
  if (!existing) await App.SaveFolder({ id: '', path });
  await renderFolderList();
  await openFolderInEditor(path);
}

// --- The folder you are in, in the system's file manager ---
// The workspace tree is a view of a directory that is also open in
// Explorer or Finder half the time: to drag something into it, to see
// what a build left behind, to hand a path to another program. Getting
// from one to the other used to mean copying the path and pasting it
// into the other window's address bar.

// What the platform calls the thing a path is shown in, for the labels.
function fileManagerName(): string {
  if (platformName === 'darwin') return 'Finder';
  if (platformName === 'windows') return 'File Explorer';
  return 'file manager';
}

function revealLabel(): string {
  return platformName === 'darwin' ? 'Reveal in Finder' : `Show in ${fileManagerName()}`;
}

async function revealInFileManager(path: string) {
  try {
    await App.RevealInFileManager(path);
  } catch (err) {
    flashStatus(`Could not open ${fileManagerName()}: ${err}`, true);
  }
}

function buildFolderButton(pane: EditorPane): HTMLDivElement {
  const button = document.createElement('div');
  button.className = 'doc-folder' + (pane.folder ? ' active' : '');
  const glyph = document.createElement('span');
  glyph.textContent = '\u{1F4C1}';
  const label = document.createElement('span');
  // Named so the CSS can ellipsise it: the doc bar stopped scrolling as
  // a whole when the run button was pinned to its far end, so a long
  // folder name now has to give way rather than squeeze the tabs.
  label.className = 'doc-folder-name';
  label.textContent = pane.folder ? baseName(pane.folder) : 'Open Folder';
  const caret = document.createElement('span');
  caret.className = 'caret';
  caret.textContent = '▾';
  button.append(glyph, label, caret);
  button.title = pane.folder ?? 'Open a folder in this editor';
  button.onclick = (e) => {
    e.stopPropagation();
    void openFolderMenu(pane, button);
  };
  return button;
}

async function openFolderMenu(pane: EditorPane, anchor: HTMLElement) {
  document.getElementById('folder-menu')?.remove();
  // Fetched before the menu is built rather than after, so pinned
  // folders don't pop in underneath a menu that's already on screen.
  let pinned: Folder[] = [];
  try {
    pinned = await App.ListFolders();
  } catch {
    // The menu's own actions work with or without the pinned list.
  }

  const menu = document.createElement('div');
  menu.id = 'folder-menu';
  menu.className = 'popup-menu';
  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.left = `${rect.left}px`;

  popupMenuItem(menu, '\u{1F4C1}', 'Open Folder…', () => { void chooseFolder(pane); });
  if (pane.folder) {
    const folder = pane.folder;
    popupMenuItem(menu, '⟳', 'Refresh folder', () => { void refreshFolder(pane); });
    popupMenuItem(menu, '⧉', revealLabel(), () => { void revealInFileManager(folder); });
    popupMenuItem(menu, '\u{1F4CC}', 'Pin this folder to the sidebar', () => { void pinCurrentFolder(pane); });
    popupMenuItem(menu, '✕', 'Close folder', () => closeFolder(pane));
  }

  const others = pinned.filter((folder) => folder.path !== pane.folder);
  if (others.length > 0) {
    const separator = document.createElement('div');
    separator.className = 'separator';
    menu.appendChild(separator);
    for (const folder of others) {
      popupMenuItem(menu, '\u{1F4C1}', folderLabel(folder), () => { void openFolder(pane, folder.path); });
    }
  }

  document.body.appendChild(menu);
  attachMenuAutoClose(menu);
}

async function pinCurrentFolder(pane: EditorPane) {
  const folder = pane.folder;
  if (!folder) return;
  const existing = (await App.ListFolders()).find((entry) => entry.path === folder);
  if (!existing) await App.SaveFolder({ id: '', path: folder });
  await renderFolderList();
  flashStatus(`Pinned ${baseName(folder)}`);
}

// --- Quick pick (SPE-103) ---
// One filtered list widget behind Go to File, the command palette and
// the language picker. Three near-copies of the same list is how they
// end up behaving differently from each other.

type QuickPickItem = {
  label: string;
  detail?: string;
  hint?: string;
  run: () => void;
};

let quickPickItems: QuickPickItem[] = [];
let quickPickMatches: QuickPickItem[] = [];
let quickPickSelected = 0;
// Focus goes back where it came from when the list is dismissed rather
// than acted on.
let quickPickReturnPane: EditorPane | null = null;

// Subsequence match with a bonus for consecutive characters and for
// matches at a word boundary, so "mts" finds "main.ts" and typing the
// start of a name still beats an incidental match buried in the middle
// of a longer one. -1 means no match at all.
function fuzzyScore(text: string, query: string): number {
  if (!query) return 0;
  const haystack = text.toLowerCase();
  let score = 0;
  let from = 0;
  let previous = -2;
  for (const char of query.toLowerCase()) {
    const at = haystack.indexOf(char, from);
    if (at < 0) return -1;
    if (at === previous + 1) score += 5;
    if (at === 0 || /[^a-z0-9]/.test(haystack[at - 1])) score += 3;
    score += 1;
    previous = at;
    from = at + 1;
  }
  return score;
}

function quickPickIsOpen(): boolean {
  return document.getElementById('quickpick-overlay')!.classList.contains('open');
}

function openQuickPick(placeholder: string, items: QuickPickItem[]) {
  quickPickItems = items;
  quickPickSelected = 0;
  quickPickReturnPane = focusedEditorPane();
  const input = document.getElementById('quickpick-input') as HTMLInputElement;
  input.value = '';
  input.placeholder = placeholder;
  document.getElementById('quickpick-overlay')!.classList.add('open');
  renderQuickPick();
  input.focus();
}

function closeQuickPick(restoreFocus: boolean) {
  document.getElementById('quickpick-overlay')!.classList.remove('open');
  quickPickItems = [];
  quickPickMatches = [];
  const pane = quickPickReturnPane;
  quickPickReturnPane = null;
  if (restoreFocus && pane && editorPanes.has(pane.session.id)) pane.editor.focus();
}

function renderQuickPick() {
  const query = (document.getElementById('quickpick-input') as HTMLInputElement).value.trim();
  quickPickMatches = query
    ? quickPickItems
      .map((item) => ({ item, score: Math.max(fuzzyScore(item.label, query), fuzzyScore(item.detail ?? '', query) - 2) }))
      .filter((scored) => scored.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((scored) => scored.item)
    : quickPickItems.slice();
  if (quickPickSelected >= quickPickMatches.length) quickPickSelected = Math.max(0, quickPickMatches.length - 1);

  const list = document.getElementById('quickpick-list')!;
  list.innerHTML = '';
  if (quickPickMatches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'qp-empty';
    empty.textContent = 'No matches';
    list.appendChild(empty);
    return;
  }
  quickPickMatches.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'qp-row' + (index === quickPickSelected ? ' selected' : '');
    const label = document.createElement('span');
    label.className = 'qp-label';
    label.textContent = item.label;
    row.appendChild(label);
    if (item.detail) {
      const detail = document.createElement('span');
      detail.className = 'qp-detail';
      detail.textContent = item.detail;
      row.appendChild(detail);
    }
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'qp-hint';
      hint.textContent = item.hint;
      row.appendChild(hint);
    }
    // mousedown, not click: the input would lose focus first and the
    // overlay's own dismiss handler would race the selection.
    row.onmousedown = (e) => {
      e.preventDefault();
      runQuickPick(index);
    };
    list.appendChild(row);
  });
  list.querySelector('.qp-row.selected')?.scrollIntoView({ block: 'nearest' });
}

function runQuickPick(index: number) {
  const item = quickPickMatches[index];
  closeQuickPick(false);
  item?.run();
}

(() => {
  const input = document.getElementById('quickpick-input') as HTMLInputElement;
  input.addEventListener('input', () => {
    quickPickSelected = 0;
    renderQuickPick();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeQuickPick(true);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      runQuickPick(quickPickSelected);
      return;
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0 || quickPickMatches.length === 0) return;
    e.preventDefault();
    quickPickSelected = (quickPickSelected + step + quickPickMatches.length) % quickPickMatches.length;
    renderQuickPick();
  });
  const overlay = document.getElementById('quickpick-overlay')!;
  overlay.addEventListener('mousedown', (e) => {
    if (e.target !== overlay) return;
    closeQuickPick(true);
  });
})();

// --- Editor commands (SPE-103) ---

function runEditorAction(pane: EditorPane, id: string) {
  pane.editor.focus();
  void pane.editor.getAction(id)?.run();
}

function toggleWordWrap() {
  editorPrefs.wordWrap = !editorPrefs.wordWrap;
  saveEditorPrefs();
  updateAllEditors({ wordWrap: editorPrefs.wordWrap ? 'on' : 'off' });
  for (const pane of editorPanes.values()) renderEditorStatusBar(pane);
}

function toggleMinimap() {
  editorPrefs.minimap = !editorPrefs.minimap;
  saveEditorPrefs();
  updateAllEditors({ minimap: { enabled: editorPrefs.minimap } });
}

function toggleWhitespace() {
  editorPrefs.whitespace = !editorPrefs.whitespace;
  saveEditorPrefs();
  updateAllEditors({ renderWhitespace: editorPrefs.whitespace ? 'all' : 'selection' });
}

function chooseIndentation(pane: EditorPane) {
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  if (!doc) return;
  const items: QuickPickItem[] = [];
  for (const insertSpaces of [true, false]) {
    for (const size of [2, 4, 8]) {
      items.push({
        label: insertSpaces ? `Spaces: ${size}` : `Tab width: ${size}`,
        run: () => {
          doc.model.updateOptions({ insertSpaces, tabSize: size });
          editorPrefs.insertSpaces = insertSpaces;
          editorPrefs.tabSize = size;
          saveEditorPrefs();
          renderEditorStatusBar(pane);
        },
      });
    }
  }
  items.push(
    { label: 'Convert existing indentation to spaces', run: () => runEditorAction(pane, 'editor.action.indentationToSpaces') },
    { label: 'Convert existing indentation to tabs', run: () => runEditorAction(pane, 'editor.action.indentationToTabs') },
    { label: 'Detect indentation from the file', run: () => runEditorAction(pane, 'editor.action.detectIndentation') },
  );
  openQuickPick('Indentation', items);
}

function chooseLineEndings(pane: EditorPane) {
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  if (!doc) return;
  openQuickPick('Line endings', [
    {
      label: 'LF',
      detail: 'Unix, and what a Linux host expects',
      run: () => {
        doc.model.pushEOL(monaco.editor.EndOfLineSequence.LF);
        renderEditorStatusBar(pane);
      },
    },
    {
      label: 'CRLF',
      detail: 'Windows',
      run: () => {
        doc.model.pushEOL(monaco.editor.EndOfLineSequence.CRLF);
        renderEditorStatusBar(pane);
      },
    },
  ]);
}

function chooseLanguage(pane: EditorPane) {
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  if (!doc) return;
  const items = monaco.languages.getLanguages()
    .map((lang) => ({
      label: lang.aliases?.[0] || lang.id,
      detail: (lang.extensions ?? []).slice(0, 4).join(' '),
      run: () => {
        monaco.editor.setModelLanguage(doc.model, lang.id);
        renderEditorStatusBar(pane);
      },
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  openQuickPick('Select a language', items);
}

function openGoToFile(pane: EditorPane) {
  const items: QuickPickItem[] = [];
  for (const docId of pane.docIds) {
    const doc = editorDocs.get(docId);
    if (!doc) continue;
    items.push({
      label: doc.title,
      detail: doc.path ? dirName(doc.path) : 'not saved yet',
      hint: doc.dirty ? 'unsaved' : 'open',
      run: () => setActiveDoc(pane, doc.id),
    });
  }
  const openPaths = new Set(Array.from(editorDocs.values(), (doc) => doc.path));
  // Everything the workspace tree has listed so far, so Go to File
  // reaches the folder you opened and not only what you've had open.
  const offered = new Set<string>();
  for (const entries of pane.treeCache.values()) {
    for (const entry of entries) {
      if (entry.isDir || openPaths.has(entry.path) || offered.has(entry.path)) continue;
      offered.add(entry.path);
      items.push({
        label: entry.name,
        detail: dirName(entry.path),
        hint: 'folder',
        run: () => { void openLocalFile(entry.path, pane); },
      });
    }
  }
  for (const path of loadRecentFiles()) {
    if (openPaths.has(path) || offered.has(path)) continue;
    items.push({
      label: baseName(path),
      detail: dirName(path),
      hint: 'recent',
      run: () => { void openLocalFile(path, pane); },
    });
  }
  items.push({ label: 'Open File…', hint: 'Ctrl+O', run: () => { void openLocalFile(undefined, pane); } });
  openQuickPick('Go to file', items);
}

function openCommandPalette(pane: EditorPane) {
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  const items: QuickPickItem[] = [
    { label: 'New File', hint: 'Ctrl+N', run: () => { newUntitledDoc(pane); } },
    { label: 'Open File…', hint: 'Ctrl+O', run: () => { void openLocalFile(undefined, pane); } },
    { label: 'Go to File…', hint: 'Ctrl+P', run: () => openGoToFile(pane) },
    { label: 'Open Folder…', detail: pane.folder ?? 'no folder open in this pane', run: () => { void chooseFolder(pane); } },
  ];
  if (pane.folder) {
    const folder = pane.folder;
    items.push(
      { label: 'Find in Files…', hint: 'Ctrl+Shift+F', detail: folder, run: () => openTreeSearch(pane) },
      { label: 'Refresh Folder', detail: folder, run: () => { void refreshFolder(pane); } },
      { label: `Folder: ${revealLabel()}`, detail: folder, run: () => { void revealInFileManager(folder); } },
      { label: 'Close Folder', detail: folder, run: () => closeFolder(pane) },
    );
  }
  if (doc?.path && doc.isLocal) {
    const path = doc.path;
    items.push({ label: `File: ${revealLabel()}`, detail: path, run: () => { void revealInFileManager(path); } });
  }
  // A PDF answers to the handful of these that are about the file
  // rather than about a buffer. Listing the rest would be listing
  // commands that exist only to refuse.
  if (doc && doc.kind !== 'text') {
    items.push(
      { label: 'Print…', hint: 'Ctrl+Shift+P', run: () => { void printDoc(doc); } },
      { label: 'Reload From Disk', detail: doc.path ?? 'nothing to reload from', run: () => { void reloadDoc(doc); } },
      { label: 'Close File', hint: 'Ctrl+W', run: () => { void closeDoc(doc); } },
      { label: 'Close All Files', hint: 'Ctrl+K Ctrl+W', detail: `${pane.docIds.length} open in this pane`, run: () => { void closeAllDocs(pane); } },
      { label: 'Close Other Files', run: () => { void closeOtherDocs(pane, doc); } },
      { label: 'Open Outside Xpecter', detail: 'the application your system uses for this file', run: () => { void openViewerExternally(doc); } },
      { label: 'Delete File…', detail: doc.path ?? 'never saved, so there is nothing to delete', run: () => { void deleteOpenDoc(pane, doc); } },
      { label: 'Copy File Path', run: () => { if (doc.path) void navigator.clipboard.writeText(doc.path); } },
    );
  } else if (doc) {
    if (doc.markdown) {
      const reading = doc.markdown.mode === 'reading';
      items.push({
        label: reading ? 'Edit Source' : 'Reading View',
        detail: reading ? 'the Markdown behind this note' : 'the rendered note, the way Obsidian shows it',
        hint: 'Ctrl+E',
        run: () => toggleMarkdownMode(doc),
      });
      if (reading) {
        const zoom = `${Math.round(editorPrefs.markdownZoom * 100)}%`;
        items.push(
          { label: 'Zoom In', detail: `reading view, now ${zoom}`, hint: 'Ctrl+=', run: () => zoomMarkdownBy(doc, ZOOM_KEY_STEP) },
          { label: 'Zoom Out', detail: `reading view, now ${zoom}`, hint: 'Ctrl+-', run: () => zoomMarkdownBy(doc, 1 / ZOOM_KEY_STEP) },
          { label: 'Reset Zoom', detail: `reading view, now ${zoom}`, hint: 'Ctrl+0', run: () => setMarkdownZoom(1) },
        );
      }
    }
    items.push(
      { label: 'Save', hint: 'Ctrl+S', run: () => { void saveDoc(doc); } },
      { label: 'Save As…', hint: 'Ctrl+Shift+S', run: () => { void saveDocAs(doc); } },
      { label: 'Save to Remote Host…', detail: 'write this buffer over SFTP', run: () => { void saveDocToRemote(doc); } },
      { label: 'Print…', hint: 'Ctrl+Shift+P', detail: doc.markdown ? 'the rendered note' : 'highlighted source', run: () => { void printDoc(doc); } },
      { label: 'Reload From Disk', detail: doc.path ?? 'nothing to reload from', run: () => { void reloadDoc(doc); } },
      { label: 'Close File', hint: 'Ctrl+W', run: () => { void closeDoc(doc); } },
      { label: 'Close All Files', hint: 'Ctrl+K Ctrl+W', detail: `${pane.docIds.length} open in this pane`, run: () => { void closeAllDocs(pane); } },
      { label: 'Close Other Files', run: () => { void closeOtherDocs(pane, doc); } },
      { label: 'Close Saved Files', detail: 'everything without unsaved changes', run: () => { void closeSavedDocs(pane); } },
      { label: 'Run File', detail: runCommandLabel(doc), run: () => { void runDoc(pane, doc); } },
      { label: 'Delete File…', detail: doc.path ?? 'never saved, so there is nothing to delete', run: () => { void deleteOpenDoc(pane, doc); } },
      { label: 'Copy File Path', run: () => { if (doc.path) void navigator.clipboard.writeText(doc.path); } },
      { label: 'Find', hint: 'Ctrl+F', run: () => runEditorAction(pane, 'actions.find') },
      { label: 'Replace', hint: 'Ctrl+H', run: () => runEditorAction(pane, 'editor.action.startFindReplaceAction') },
      { label: 'Go to Line…', hint: 'Ctrl+G', run: () => runEditorAction(pane, 'editor.action.gotoLine') },
      { label: 'Go to Symbol…', run: () => runEditorAction(pane, 'editor.action.quickOutline') },
      { label: 'Format Document', hint: 'Shift+Alt+F', run: () => runEditorAction(pane, 'editor.action.formatDocument') },
      { label: 'Toggle Line Comment', hint: 'Ctrl+/', run: () => runEditorAction(pane, 'editor.action.commentLine') },
      { label: 'Trim Trailing Whitespace', run: () => trimTrailingWhitespace(pane, doc) },
      { label: 'Sort Lines Ascending', run: () => runEditorAction(pane, 'editor.action.sortLinesAscending') },
      { label: 'Sort Lines Descending', run: () => runEditorAction(pane, 'editor.action.sortLinesDescending') },
      { label: 'Transform to Uppercase', run: () => runEditorAction(pane, 'editor.action.transformToUppercase') },
      { label: 'Transform to Lowercase', run: () => runEditorAction(pane, 'editor.action.transformToLowercase') },
      { label: 'Fold All', run: () => runEditorAction(pane, 'editor.foldAll') },
      { label: 'Unfold All', run: () => runEditorAction(pane, 'editor.unfoldAll') },
      { label: 'Set Language…', detail: languageLabel(doc.model.getLanguageId()), run: () => chooseLanguage(pane) },
      { label: 'Set Indentation…', detail: indentLabel(doc), run: () => chooseIndentation(pane) },
      { label: 'Set Line Endings…', detail: doc.model.getEOL() === '\r\n' ? 'CRLF' : 'LF', run: () => chooseLineEndings(pane) },
    );
  }
  items.push(
    { label: `Word Wrap: ${editorPrefs.wordWrap ? 'on' : 'off'}`, hint: 'Alt+Z', run: toggleWordWrap },
    { label: `Minimap: ${editorPrefs.minimap ? 'on' : 'off'}`, run: toggleMinimap },
    { label: `Render Whitespace: ${editorPrefs.whitespace ? 'always' : 'in selection'}`, run: toggleWhitespace },
    { label: 'All Editor Commands…', detail: "Monaco's own palette, everything not listed here", run: () => runEditorAction(pane, 'editor.action.quickCommand') },
  );
  openQuickPick('Editor command', items);
}

// The palette lists Run for every document, including the ones it
// cannot run, because "why is there no Run button on this file" is a
// question worth answering in the place people go looking.
function runCommandLabel(doc: EditorDoc): string {
  if (!doc.path) return 'saves first, then runs';
  const action = runActionFor(doc.path, platformName === 'windows');
  if (!action) return `no run command for ${extensionOf(doc.path) || 'this kind of file'}`;
  if (action.how === 'browser') {
    return doc.isLocal ? 'open in your browser' : 'no local browser for a file on a host';
  }
  return action.command;
}

// Deleting the file you are looking at, from the editor rather than
// from a tree, which is where you are when you decide a scratch file
// has served its purpose. Routed through the same two functions the
// tree and the browser use, so it asks the same question and treats an
// open buffer the same way. Always a file, never a folder: a document
// is one.
async function deleteOpenDoc(pane: EditorPane, doc: EditorDoc) {
  if (!doc.path) {
    flashStatus(`${doc.title} has never been saved, so there is nothing to delete`, true);
    return;
  }
  if (doc.isLocal) await deleteInTree(pane, doc.path, false);
  else if (doc.remoteSessionId) await deleteRemote(doc.remoteSessionId, doc.path, false);
}

// Monaco has no built-in action for this, and it's the one cleanup that
// actually matters when writing a config file straight onto a host.
function trimTrailingWhitespace(pane: EditorPane, doc: EditorDoc) {
  const model = doc.model;
  const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
  for (let line = 1; line <= model.getLineCount(); line += 1) {
    const text = model.getLineContent(line);
    const trimmed = text.replace(/[ \t]+$/, '');
    if (trimmed.length === text.length) continue;
    edits.push({ range: new monaco.Range(line, trimmed.length + 1, line, text.length + 1), text: '' });
  }
  if (edits.length === 0) {
    flashStatus('No trailing whitespace');
    return;
  }
  model.pushEditOperations(null, edits, () => null);
  pane.editor.focus();
  flashStatus(`Trimmed ${edits.length} line${edits.length === 1 ? '' : 's'}`);
}

// Registered per editor instance rather than on the document, so they
// only fire while that editor genuinely has focus. The document-level
// fallback below covers the document strip and the empty state, where
// nothing in Monaco is focused.
let editorScopeSeq = 0;
function registerEditorKeybindings(pane: EditorPane) {
  // editor.addCommand reads as "bind this key on this editor", but it
  // registers on a keybinding service the whole page shares, and the
  // handler it stores closes over whichever pane bound it last. Two
  // editor panes open meant Ctrl+S saved the pane created second no
  // matter which one held the caret. Monaco's own answer is a context
  // key: createContextKey writes into this editor's scoped context
  // service, so the expression is only true while this editor has
  // focus, and the shared service resolves the key to the right pane.
  const scope = `xpecterEditorPane${editorScopeSeq += 1}`;
  pane.editor.createContextKey(scope, true);
  // Belt to that brace. The pane is resolved when the key is pressed
  // rather than when it is bound, so a registration that resolves to
  // the wrong pane, or outlives the pane it came from (addCommand
  // drops the disposable, so a closed pane's bindings stay registered),
  // still acts on the editor the caret is actually in.
  const bind = (keybinding: number, handler: (active: EditorPane) => void) => {
    pane.editor.addCommand(keybinding, () => handler(focusedEditorPane() ?? pane), scope);
  };
  const withDoc = (run: (doc: EditorDoc) => void) => (active: EditorPane) => {
    const doc = active.activeDocId ? editorDocs.get(active.activeDocId) : null;
    if (doc) run(doc);
  };
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, withDoc((doc) => { void saveDoc(doc); }));
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, withDoc((doc) => { void saveDocAs(doc); }));
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, withDoc((doc) => { void closeDoc(doc); }));
  // VS Code's chord for the same thing. Ctrl+K is already a chord prefix
  // in Monaco (Ctrl+K Ctrl+C comments a line), so this joins that family
  // rather than taking a key of its own.
  bind(monaco.KeyMod.chord(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW), (active) => { void closeAllDocs(active); });
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN, (active) => { newUntitledDoc(active); });
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO, (active) => { void openLocalFile(undefined, active); });
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, (active) => openGoToFile(active));
  // F1 rather than Ctrl+Shift+P, which is Print here: the chord every
  // browser, Obsidian and most of Windows uses for it. F1 is what VS
  // Code answers to as well. It displaces Monaco's own palette, which
  // stays reachable as an entry inside this one.
  bind(monaco.KeyCode.F1, (active) => openCommandPalette(active));
  // Find in files, the chord VS Code uses for it. In a terminal pane the
  // same chord finds in the scrollback; the two never meet.
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF, (active) => openTreeSearch(active));
  // An action rather than a bare command, so it also appears in
  // Monaco's right-click menu.
  pane.editor.addAction({
    id: `xpecter.print.${scope}`,
    label: 'Print…',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 9,
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP],
    precondition: scope,
    run: () => {
      const active = focusedEditorPane() ?? pane;
      const doc = active.activeDocId ? editorDocs.get(active.activeDocId) : null;
      if (doc) void printDoc(doc);
    },
  });
  bind(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, toggleWordWrap);
  // Obsidian's own key for the same flip.
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyE, withDoc((doc) => { if (doc.markdown) toggleMarkdownMode(doc); }));
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.PageDown, (active) => cycleDoc(active, 1));
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.PageUp, (active) => cycleDoc(active, -1));
}

// Fallback for when an editor pane is focused but Monaco itself is not
// (the document strip, the empty state's buttons). Deliberately narrow:
// anything typed into a field elsewhere in the app, and anything at all
// while the quick pick is open, is none of the editor's business.
document.addEventListener('keydown', (e) => {
  const pane = focusedEditorPane();
  if (!pane || quickPickIsOpen() || pane.editor.hasTextFocus()) return;
  // The pane wrapper rather than pane.root: the pane header sits
  // outside the editor view, and Ctrl+S pressed with the header focused
  // is still aimed at this pane's buffer.
  const scope = pane.session.container ?? pane.root;
  const target = e.target as HTMLElement | null;
  if (target && target !== document.body && !scope.contains(target)) return;
  if (e.key === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    openCommandPalette(pane);
    return;
  }
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const doc = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
  const key = e.key.toLowerCase();
  if (e.shiftKey) {
    if (key === 's' && doc) { e.preventDefault(); void saveDocAs(doc); }
    else if (key === 'p' && doc) { e.preventDefault(); void printDoc(doc); }
    return;
  }
  if (key === 's' && doc) { e.preventDefault(); void saveDoc(doc); }
  // The reading view is where Monaco does not have focus, so this is
  // the path Ctrl+E takes to get back to the source.
  else if (key === 'e' && doc?.markdown) { e.preventDefault(); toggleMarkdownMode(doc); }
  else if (key === 'n') { e.preventDefault(); newUntitledDoc(pane); }
  else if (key === 'o') { e.preventDefault(); void openLocalFile(undefined, pane); }
  else if (key === 'w' && doc) { e.preventDefault(); void closeDoc(doc); }
  else if (key === 'p') { e.preventDefault(); openGoToFile(pane); }
});

// Sessions menu and the New Session picker. From the split-pane picker
// this fills that pane, so an editor can sit beside a live shell;
// otherwise it becomes a whole editor tab.
function newEditorSession() {
  // Only an empty pane is taken over. A target that has since become a
  // live terminal or client (a saved session launched from the sidebar
  // into a split pane left it set) used to get an editor built on top
  // of it, with the session it was showing orphaned underneath.
  const target = pendingPaneTarget && pendingPaneTarget.mode === 'pending' ? pendingPaneTarget : null;
  if (!target) {
    pendingPaneTarget = null;
    newUntitledDoc(newEditorTabPane());
    return;
  }
  pendingPaneTarget = null;
  const tab = tabs.get(target.ownerTabId);
  if (!tab) return;
  createEditorForSession(target, tab);
  focusPane(tab, paneIndexOf(tab, target));
  switchToTab(tab.id);
  newUntitledDoc(editorPanes.get(target.id)!);
}

// Tools -> Text Editor: adds a file to the editor you already have
// rather than stacking up another one on every click.
function newFileInEditor() {
  newUntitledDoc(editorPaneForOpening());
}

// --- Splitting a tab into another terminal or an editor (SPE-104) ---
// Opening a second shell beside the one you're already in used to mean
// the whole New Session picker, or the View menu's layout commands
// followed by a picker inside the new pane. This is the one control
// that does the common cases directly, and it's also how an editor
// ends up next to a live terminal rather than in a tab of its own.

type SplitDirection = 'right' | 'below';

// Where a new terminal or editor should go: an empty pane the person
// already made if there is one (filling that beats growing the grid
// again beside it), otherwise one more cell.
async function claimSplitPane(tab: Tab, direction: SplitDirection): Promise<Pane | null> {
  const existing = tab.extraPanes.find((pane) => pane.mode === 'pending');
  if (existing) return existing;
  if (tab.layout === '4') {
    alert('This tab is already split four ways. Close a pane first, or use another tab.');
    return null;
  }
  await setTabLayout(tab, tab.layout === 'single' ? (direction === 'right' ? '2v' : '2h') : '4');
  return tab.extraPanes.find((pane) => pane.mode === 'pending') ?? null;
}

async function splitWithLocalShell(tab: Tab, direction: SplitDirection) {
  const pane = await claimSplitPane(tab, direction);
  if (!pane) return;
  // startLocalShellInActiveTab reads pendingPaneTarget synchronously
  // before its first await, so restoring it afterwards is safe.
  const previous = pendingPaneTarget;
  pendingPaneTarget = pane;
  try {
    await startLocalShellInActiveTab('', 'Local shell');
  } finally {
    pendingPaneTarget = previous;
  }
}

async function splitWithDuplicate(tab: Tab, direction: SplitDirection) {
  const source = focusedSession(tab);
  if (!source.duplicate) return;
  const pane = await claimSplitPane(tab, direction);
  if (!pane) return;
  await source.duplicate(pane);
}

async function splitWithEditor(tab: Tab, direction: SplitDirection) {
  const pane = await claimSplitPane(tab, direction);
  if (!pane) return;
  createEditorForSession(pane, tab);
  focusPane(tab, paneIndexOf(tab, pane));
  switchToTab(tab.id);
  newUntitledDoc(editorPanes.get(pane.id)!);
}

async function splitWithPicker(tab: Tab, direction: SplitDirection) {
  const pane = await claimSplitPane(tab, direction);
  if (!pane) return;
  openSplitPanePicker(pane);
}

function popupMenuItem(menu: HTMLElement, glyph: string, label: string, run: () => void) {
  const item = document.createElement('div');
  item.className = 'item';
  const icon = document.createElement('span');
  icon.className = 'glyph';
  icon.textContent = glyph;
  const text = document.createElement('span');
  text.textContent = label;
  item.append(icon, text);
  item.onclick = () => {
    menu.remove();
    run();
  };
  menu.appendChild(item);
}

function openSplitMenu(anchor: HTMLElement) {
  document.getElementById('split-menu')?.remove();
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab || tab.isHome || tab.mode === 'pending') return;

  const menu = document.createElement('div');
  menu.id = 'split-menu';
  menu.className = 'popup-menu';
  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 2}px`;
  menu.style.right = `${Math.max(4, window.innerWidth - rect.right)}px`;

  // A second connection to the same host is the single most common
  // reason to want another terminal, so it goes first when the focused
  // pane is something that can actually be dialled twice.
  const focused = focusedSession(tab);
  if (focused.duplicate) {
    popupMenuItem(menu, '⧉', 'Duplicate this session', () => { void splitWithDuplicate(tab, 'right'); });
  }
  popupMenuItem(menu, '❯', 'New local shell', () => { void splitWithLocalShell(tab, 'right'); });
  popupMenuItem(menu, '\u{1F310}', 'New session…', () => { void splitWithPicker(tab, 'right'); });
  popupMenuItem(menu, '\u{1F4DD}', 'Text editor', () => { void splitWithEditor(tab, 'right'); });

  const separator = document.createElement('div');
  separator.className = 'separator';
  menu.appendChild(separator);

  // The empty splits, for when you want the arrangement first and will
  // fill the pane from its own placeholder.
  popupMenuItem(menu, '▥', 'Split right (empty)', () => { void setTabLayout(tab, tab.layout === '2h' ? '4' : '2v'); });
  popupMenuItem(menu, '▤', 'Split below (empty)', () => { void setTabLayout(tab, tab.layout === '2v' ? '4' : '2h'); });

  document.body.appendChild(menu);
  attachMenuAutoClose(menu);
}

(() => {
  const button = document.getElementById('tab-split-btn')!;
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    openSplitMenu(button);
  });
})();

// --- File browser (scoped to whichever SSH tab is active) ---

let currentRemotePath = '.';
let currentRemoteSessionId: string | null = null;
// listingSignature of what the browser is currently showing, so the
// watcher below can tell a real change from an identical re-listing.
let remoteListingSignature = '';

// Computes the parent of a path built by ListDir's path.Join convention
// (plain relative strings, e.g. "logs", then "logs/subfolder", no
// leading "/" or "./"). Confirmed against the actual Go backend rather
// than assumed, this is exactly the kind of thing that's cheap to get
// wrong by guessing (see tonight's NSIS filename mismatch).
function parentPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '.' : path.slice(0, idx);
}

async function refreshFileList(path = '.', sessionId?: string) {
  const id = sessionId ?? (activeTabId ? tabs.get(activeTabId)?.backendId : null);
  if (!id) return;
  const previousPath = currentRemotePath;
  const previousId = currentRemoteSessionId;
  currentRemotePath = path;
  currentRemoteSessionId = id;
  let entries: RemoteFile[];
  try {
    entries = await App.ListRemoteDir(id, path);
  } catch (err) {
    // A folder that cannot be read (no permission, or a session that
    // just dropped). The browser stays where it was: it used to keep
    // the new path while still showing the old listing, so the next
    // upload, "new file" and ".." were all aimed at a directory that
    // was never shown, and nothing said why.
    if (currentRemotePath === path && currentRemoteSessionId === id) {
      currentRemotePath = previousPath;
      currentRemoteSessionId = previousId;
    }
    flashStatus(`Could not list ${path}: ${err}`, true);
    return;
  }
  // Clicking through folders faster than SFTP answers would otherwise
  // let an older listing land on top of the one just asked for.
  if (currentRemotePath !== path || currentRemoteSessionId !== id) return;
  remoteListingSignature = listingSignature(entries);
  renderFileList(entries, path, id);
}

// Split out of refreshFileList so the watcher below can draw a listing
// it has already fetched instead of asking the host for it twice.
function renderFileList(entries: RemoteFile[], path: string, id: string) {
  const list = document.getElementById('file-list')!;
  list.innerHTML = '';
  if (path !== '.') {
    const up = document.createElement('div');
    up.className = 'side-row';
    up.textContent = '\ud83d\udcc1 ..';
    up.style.opacity = '0.8';
    up.onclick = () => refreshFileList(parentPath(path), id);
    list.appendChild(up);
  }
  for (const e of entries) {
    const div = document.createElement('div');
    div.className = 'side-row';
    // A label span rather than text set on the row itself: the row
    // carries action buttons now, and .side-row .name is what ellipsises
    // a long filename instead of shoving them off the edge.
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = (e.isDir ? '\ud83d\udcc1 ' : '\ud83d\udcc4 ') + e.name;
    div.appendChild(label);
    if (e.isDir) {
      div.onclick = () => refreshFileList(e.path, id);
      // The same two actions a folder row offers in the editor's tree,
      // so a subdirectory can be filled without navigating into it.
      div.appendChild(remoteAction('\uff0b', `New file in ${e.name}`, () => { void createInRemote(id, e.path, 'file'); }));
      div.appendChild(remoteAction('\u229e', `New folder in ${e.name}`, () => { void createInRemote(id, e.path, 'folder'); }));
    } else {
      div.title = 'Open in Xpecter; Shift-click to open with the system app';
      div.onauxclick = (event) => {
        if (event.button === 1) {
          void App.OpenRemoteFile(id, e.path).catch((err) => {
            flashStatus(`External open failed: ${err}`, true);
          });
        }
      };
      div.onclick = (event) => {
        if (event instanceof MouseEvent && event.shiftKey) {
          void App.OpenRemoteFile(id, e.path).catch((err) => {
            flashStatus(`External open failed: ${err}`, true);
          });
          return;
        }
        void openRemoteFile(id, e.path).catch((err) => {
          flashStatus(`Open failed: ${err}`, true);
        });
      };
    }
    if (!e.isDir) {
      div.appendChild(remoteAction('✎↗', `Edit ${e.name} with the system application (each save uploads back)`, () => {
        void editRemoteExternally(id, e.path);
      }));
    }
    div.appendChild(remoteAction('⤓', e.isDir ? `Download folder ${e.name}…` : `Download ${e.name}…`, () => {
      void (e.isDir ? downloadRemoteFolder(id, e.path) : downloadRemoteFile(id, e.path));
    }));
    div.appendChild(remoteAction('✎', `Rename ${e.name}`, () => { void renameRemote(id, e.path, e.name); }));
    div.appendChild(remoteAction('\u{1F5D1}', `Delete ${e.name}`, () => { void deleteRemote(id, e.path, e.isDir); }, 'danger'));
    list.appendChild(div);
  }
}

// --- Transfers: download, and upload through a dialog ---
// The browser could take a file (dropped onto it) and could not give
// one back: a remote file opened through a temporary copy, and that
// was all. Both directions stream through Go now, with progress on the
// "transfer:progress" event drawn under the file list. Dragging a file
// out of the list onto the desktop is not something a webview can do,
// so a download is a button.

// The file opens in whatever the system uses for it; every save there
// goes back to the host, reported below.
async function editRemoteExternally(id: string, remotePath: string) {
  try {
    await App.EditRemoteFileExternally(id, remotePath);
    flashStatus(`Editing ${baseName(remotePath)} outside Xpecter; each save uploads back to the host`);
  } catch (err) {
    flashStatus(`Could not open ${baseName(remotePath)}: ${err}`, true);
  }
}

runtime.EventsOn('remote:edit-uploaded', (payload: unknown) => {
  const p = payload as { sessionId: string; path: string; name: string; error?: string };
  if (p.error) flashStatus(`Upload of ${p.name} failed: ${p.error}`, true);
  else flashStatus(`Uploaded ${p.name} to the host`);
  if (currentRemoteSessionId === p.sessionId) void refreshFileList(currentRemotePath, p.sessionId);
});

async function downloadRemoteFile(id: string, remotePath: string) {
  try {
    const local = await App.SaveRemoteFileAs(id, remotePath);
    if (local) flashStatus(`Downloaded ${baseName(remotePath)} to ${local}`);
  } catch (err) {
    flashStatus(`Download failed: ${err}`, true);
  }
}

async function downloadRemoteFolder(id: string, remotePath: string) {
  try {
    const local = await App.DownloadRemoteFolder(id, remotePath);
    if (local) flashStatus(`Downloaded ${baseName(remotePath)} to ${local}`);
  } catch (err) {
    flashStatus(`Download failed: ${err}`, true);
  }
}

async function uploadFilesViaDialog(id: string, dir: string) {
  try {
    const names = await App.UploadLocalFiles(id, dir);
    if (names.length === 0) return;
    flashStatus(`Uploaded ${names.length === 1 ? names[0] : `${names.length} files`}`);
  } catch (err) {
    flashStatus(`Upload failed: ${err}`, true);
  }
  if (currentRemoteSessionId === id && currentRemotePath === dir) await refreshFileList(dir, id);
}

const transferRows = new Map<string, HTMLDivElement>();

function transferSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function renderTransfer(p: TransferProgress) {
  const list = document.getElementById('transfer-list')!;
  let row = transferRows.get(p.id);
  if (!row) {
    row = document.createElement('div');
    row.className = 'transfer-row';
    transferRows.set(p.id, row);
    list.appendChild(row);
  }
  const done = row;
  const pct = p.total > 0 ? Math.min(100, Math.round((p.done / p.total) * 100)) : 0;
  const glyph = p.direction === 'download' ? '⤓' : '⤒';
  const files = p.files && p.files > 1 ? ` (${p.filesDone ?? 0}/${p.files} files)` : '';
  row.classList.toggle('failed', p.state === 'failed');
  row.classList.toggle('done', p.state === 'done');
  row.textContent = '';
  const label = document.createElement('div');
  label.className = 'transfer-label';
  label.textContent = p.state === 'failed'
    ? `${glyph} ${p.name}: ${p.error ?? 'failed'}`
    : p.state === 'done'
      ? `${glyph} ${p.name}: done${files}`
      : `${glyph} ${p.name} ${pct}% · ${transferSize(p.done)} of ${transferSize(p.total)}${files}`;
  row.appendChild(label);
  if (p.state === 'running') {
    const bar = document.createElement('div');
    bar.className = 'transfer-bar';
    const fill = document.createElement('div');
    fill.className = 'transfer-fill';
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    row.appendChild(bar);
    row.onclick = null;
    return;
  }
  const dismiss = () => {
    done.remove();
    transferRows.delete(p.id);
  };
  row.title = 'Click to dismiss';
  row.onclick = dismiss;
  // A finished transfer clears itself; a failed one stays until read.
  if (p.state === 'done') setTimeout(dismiss, 6000);
}

runtime.EventsOn('transfer:progress', (payload: unknown) => renderTransfer(payload as TransferProgress));

// SPE-105 parity: the remote browser gets the editor tree's three
// workspace actions. Everything else about remote files already routes
// through the same panes and the same save path; not being able to add
// a file to the host you are looking at was the last thing that made
// the browser feel read-only next to the local tree.

function remoteAction(glyph: string, title: string, run: () => void, tone?: 'danger'): HTMLSpanElement {
  const el = document.createElement('span');
  // 'neutral' keeps an ordinary action off the danger colour that
  // .side-row .act uses by default; the delete action is the one row
  // action that wants it, and asks for it by name.
  el.className = tone === 'danger' ? 'act' : 'act neutral';
  el.textContent = glyph;
  el.title = title;
  // Stopped as well as run: the row underneath either navigates into a
  // folder or opens a file, and neither is what was clicked.
  el.onclick = (e) => { e.stopPropagation(); run(); };
  return el;
}

async function createInRemote(id: string, dir: string, kind: 'file' | 'folder') {
  const where = dir === '.' ? 'this directory' : baseName(dir);
  const name = prompt(`New ${kind} in ${where}:`);
  if (name === null) return; // cancelled
  let created: string;
  try {
    created = kind === 'file'
      ? await App.CreateRemoteFile(id, dir, name)
      : await App.CreateRemoteDir(id, dir, name);
  } catch (err) {
    // The backend's refusals arrive here alongside real SFTP errors: a
    // name already taken, a name that is really a path, a directory
    // that isn't writable. All of them say something worth reading.
    flashStatus(String(err), true);
    return;
  }
  flashStatus(`Created ${baseName(created)}`);
  await refreshFileList(currentRemotePath, id);
  // A new file opens, because creating one is how you start writing it.
  // Same as the local tree.
  if (kind === 'file') {
    await openRemoteFile(id, created).catch((err) => { flashStatus(`Open failed: ${err}`, true); });
  }
}

async function renameRemote(id: string, oldPath: string, currentName: string) {
  const next = prompt(`Rename ${currentName} to:`, currentName);
  if (next === null || next === currentName) return; // cancelled, or unchanged
  let renamed: string;
  try {
    renamed = await App.RenameRemoteEntry(id, oldPath, next);
  } catch (err) {
    flashStatus(String(err), true);
    return;
  }
  // A buffer opened from the old path, or from inside a renamed folder,
  // would otherwise still be pointing at it, and saving would recreate
  // the name that was just renamed away.
  const moved = repointDocsUnder(oldPath, renamed, false, id);
  if (moved > 0) {
    flashStatus(`Renamed to ${baseName(renamed)}; ${moved === 1 ? 'the open buffer now points' : `${moved} open buffers now point`} at it`);
  } else {
    flashStatus(`Renamed to ${baseName(renamed)}`);
  }
  await refreshFileList(currentRemotePath, id);
}

// The remote counterpart of deleteInTree, and permanent in a stronger
// sense: a local delete at least leaves the file recoverable by whatever
// backup or filesystem snapshot the machine has, while this is a
// deletion on somebody else's host, done over a protocol with no trash
// and no undo. Same confirmation, same treatment of open buffers.
async function deleteRemote(id: string, target: string, isDir: boolean) {
  // A round trip just to count, paid because "delete this folder" and
  // "delete this folder and the 200 files in it" are different
  // questions and the browser has no other way to tell them apart.
  const children = isDir ? await countChildren(App.ListRemoteDir(id, target)) : null;
  if (!(await confirmDelete({ path: target, isDir, children, label: isDir ? 'Remote folder' : 'Remote file' }))) return;
  try {
    await App.DeleteRemoteEntry(id, target, isDir && children !== 0);
  } catch (err) {
    flashStatus(String(err), true);
    return;
  }
  const kept = closeDocsUnder(target, isDir, false, id);
  flashDeleted(baseName(target), kept);
  // Only when the browser is actually looking at this host. Called from
  // a row it always is, but the editor's Delete File reaches here for
  // whichever session its buffer came from, and refreshing then would
  // yank the sidebar over to a host the user was not browsing.
  if (currentRemoteSessionId === id) await refreshFileList(currentRemotePath, id);
}

// The remote browser gets the same treatment as the workspace tree, on a
// slower clock: every ListRemoteDir opens a fresh SFTP subsystem on the
// connection, so this one is paid for over the wire.
const REMOTE_WATCH_INTERVAL_MS = 6000;

let remoteWatchRunning = false;

async function watchRemoteFileList() {
  if (remoteWatchRunning || document.hidden) return;
  const id = currentRemoteSessionId;
  if (!id) return;
  const list = document.getElementById('file-list')!;
  // Covers both a collapsed Remote files section and a hidden sidebar
  // without either one having to tell the watcher about it.
  if (!list.offsetParent) return;
  // The sidebar only ever shows the focused tab's host. Polling a
  // directory nobody is looking at spends a round trip for nothing.
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab || focusedSession(tab)?.backendId !== id) return;

  const path = currentRemotePath;
  remoteWatchRunning = true;
  try {
    const entries = await App.ListRemoteDir(id, path);
    if (currentRemotePath !== path || currentRemoteSessionId !== id) return;
    const signature = listingSignature(entries);
    if (signature === remoteListingSignature) return;
    remoteListingSignature = signature;
    // #sidebar is the scroll container here, not #file-list, so this is
    // where a redraw would otherwise cost you your place.
    const sidebar = document.getElementById('sidebar');
    const scrollTop = sidebar?.scrollTop ?? 0;
    renderFileList(entries, path, id);
    if (sidebar) sidebar.scrollTop = scrollTop;
  } catch {
    // A connection that has dropped already reports itself through the
    // session's own close handling. The browser just stops updating
    // rather than throwing an error into the sidebar every six seconds.
  } finally {
    remoteWatchRunning = false;
  }
}

setInterval(() => { void watchRemoteFileList(); }, REMOTE_WATCH_INTERVAL_MS);
window.addEventListener('focus', () => { void watchRemoteFileList(); });

async function uploadFilesToCurrentDir(files: FileList) {
  // Fixed for the whole batch. Switching tabs or clicking into another
  // folder mid-upload changes the browser's current host and directory,
  // and the files still to go used to follow it there.
  const id = currentRemoteSessionId;
  const dir = currentRemotePath;
  if (!id) return;
  const list = document.getElementById('file-list')!;
  const status = document.createElement('div');
  status.className = 'side-empty';
  status.style.opacity = '0.7';
  status.style.fontStyle = 'italic';
  list.appendChild(status);

  const failed: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    status.textContent = `Uploading ${file.name}...`;
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let j = 0; j < bytes.length; j++) binary += String.fromCharCode(bytes[j]);
    const base64 = btoa(binary);
    const remotePath = dir === '.' ? file.name : `${dir}/${file.name}`;
    try {
      await App.UploadRemoteFile(id, remotePath, base64, file.lastModified);
    } catch (err) {
      console.error('Upload failed for', file.name, err);
      failed.push(`${file.name}: ${err}`);
    }
  }
  status.remove();

  if (failed.length) flashStatus(`Upload failed for ${failed.join('; ')}`, true);
  else if (files.length) flashStatus(`Uploaded ${files.length === 1 ? files[0].name : `${files.length} files`}`);
  if (currentRemoteSessionId === id && currentRemotePath === dir) await refreshFileList(dir, id);
}

(() => {
  const fileList = document.getElementById('file-list')!;
  fileList.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    fileList.style.background = 'var(--hover)';
  });
  fileList.addEventListener('dragleave', () => {
    fileList.style.background = '';
  });
  fileList.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.files || e.dataTransfer.files.length === 0) return;
    e.preventDefault();
    fileList.style.background = '';
    uploadFilesToCurrentDir(e.dataTransfer.files);
  });
})();

// --- Saved sessions ---

function setAuthMode(mode: 'password' | 'key') {
  const radio = document.querySelector(`input[name="authmode"][value="${mode}"]`) as HTMLInputElement;
  radio.checked = true;
  const isKey = mode === 'key';
  document.getElementById('auth-password-fields')!.style.display = isKey ? 'none' : 'inline';
  document.getElementById('auth-key-fields')!.style.display = isKey ? 'inline' : 'none';
}

function setDeviceKind(kind: 'host' | 'switch' | 'firewall') {
  (document.getElementById('device-kind-select') as HTMLSelectElement).value = kind;
}

function currentDeviceKind(): 'host' | 'switch' | 'firewall' {
  const value = (document.getElementById('device-kind-select') as HTMLSelectElement).value;
  if (value === 'switch') return 'switch';
  if (value === 'firewall') return 'firewall';
  return 'host';
}

let skipSavePrompt = false;
let skipSerialSavePrompt = false;
let pendingSessionName: string | null = null;
// The saved session, if any, that the picker's password prompt is
// standing in for, so a "remember this password" tick knows which
// session to file the password under. Cleared alongside pendingSessionName.
let pendingSessionId: string | null = null;

// SPE-99: the picker has no port field and every ad-hoc connect through
// it has always been hardcoded to 22. Home's quick connect accepts
// host:port, so it parks the non-default port here for the picker's
// Connect handler to pick up. Cleared by resetPickerView, which runs on
// every picker open and close, so it can't leak into a later connect
// the same way pendingPaneTarget once could.
let pendingQuickPort: number | null = null;

// In-memory only, never persisted to disk, cleared on app restart.

// Distinct from the deliberate "never save passwords to disk" design

// principle in backend/config/sessions.go, this just avoids re-prompting

// within a single running session.

const passwordCache = new Map<string, string>();

function passwordCacheKey(host: string, port: number, user: string): string {

  return `${user}@${host}:${port}`;

}

// SPE-92: clicking a saved session in the sidebar targets the
// currently focused pane if the active tab is split AND that pane is
// genuinely empty (nothing live to silently replace); otherwise
// behaves exactly as before, connecting into a plain new/pending tab.
function targetEmptyFocusedPane(): Pane | null {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab || tab.layout === 'single') return null;
  const focused = focusedSession(tab);
  if (focused === tab) return null; // pane 0 is the tab itself, not a split pane
  if (focused.mode !== 'pending') return null; // already live, don't silently replace it
  return focused as Pane;
}

// SPE-100: stamps the profile onto whichever Session is about to take
// the connection, the split pane if one was targeted, otherwise the
// active tab's own primary session. Called before connecting so the
// sidebar's live dot is correct from the first render onward.
function markSessionProfile(paneTarget: Pane | null, profileId: string) {
  const target = paneTarget ?? (activeTabId ? tabs.get(activeTabId) : null);
  if (target) target.sessionProfileId = profileId;
}

// Every live (connected, not stopped) Session launched from a saved
// profile, keyed by that profile's id. Rebuilt per render rather than
// cached, same 'just re-render on every call' pattern the tab bar uses.
function liveSessionsByProfile(): Map<string, Session> {
  const live = new Map<string, Session>();
  for (const tab of tabs.values()) {
    for (const session of allSessions(tab)) {
      if (!session.sessionProfileId) continue;
      if (session.status !== 'connected' || session.stopped) continue;
      if (!live.has(session.sessionProfileId)) live.set(session.sessionProfileId, session);
    }
  }
  return live;
}

async function useSession(s: SessionProfile) {
  if (s.type === 'serial') {
    await useSerialSession(s);
    return;
  }
  if (s.type === 'rdp') {
    await useRDPSession(s);
    return;
  }
  if (s.type === 'vnc') {
    await useVNCSession(s);
    return;
  }
  await useSSHSession(s);
}

async function useSSHSession(s: SessionProfile) {

  await App.SaveSession({ ...s, lastUsed: new Date().toISOString() });

  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
  } else {
    pendingPaneTarget = null;
    ensurePendingTab();
  }
  markSessionProfile(paneTarget, s.id);

  (document.getElementById('host') as HTMLInputElement).value = s.host ?? '';

  (document.getElementById('user') as HTMLInputElement).value = s.user ?? '';

  setDeviceKind(s.deviceKind === 'switch' ? 'switch' : s.deviceKind === 'firewall' ? 'firewall' : 'host');



  skipSavePrompt = true;



  if (s.keyPath || s.useAgent || s.internalAgent) {

    setAuthMode('key');

    (document.getElementById('keyPath') as HTMLInputElement).value = s.keyPath ?? '';
    (document.getElementById('use-ssh-agent') as HTMLInputElement).checked = !!s.useAgent;
    (document.getElementById('use-internal-agent') as HTMLInputElement).checked = !!s.internalAgent;
    (document.getElementById('x11-toggle') as HTMLInputElement).checked = !!s.x11;

    (document.getElementById('passphrase') as HTMLInputElement).value = '';

    await connectActiveTab({ host: s.host ?? '', port: s.port ?? 22, user: s.user ?? '', keyPath: s.keyPath, useAgent: s.useAgent, internalAgent: s.internalAgent, forwardAgent: s.useAgent && s.forwardAgent, x11: s.x11, jumpHost: s.jumpHost, terminalSpeed: s.terminalSpeed });

    const connected = paneTarget ?? tabs.get(activeTabId!);

    if (connected) {

      connected.label = s.name;

      renderTabBar();

    }

  } else {

    setAuthMode('password');

    (document.getElementById('use-ssh-agent') as HTMLInputElement).checked = false;
    (document.getElementById('use-internal-agent') as HTMLInputElement).checked = false;

    const cacheKey = passwordCacheKey(s.host ?? '', s.port ?? 22, s.user ?? '');

    // The in-memory cache first (this run), then the OS keychain (across
    // restarts, opt-in), before falling back to prompting. A keychain
    // read that errors is treated as "nothing saved" rather than
    // blocking the connect on it.
    let storedPassword = passwordCache.get(cacheKey) ?? '';
    if (!storedPassword && appSettings.passwordStoreEnabled && s.id) {
      storedPassword = await App.GetSessionPassword(s.id).catch(() => '');
    }

    if (storedPassword) {

      await connectActiveTab({ host: s.host ?? '', port: s.port ?? 22, user: s.user ?? '', password: storedPassword, jumpHost: s.jumpHost, terminalSpeed: s.terminalSpeed });

      const connected = paneTarget ?? tabs.get(activeTabId!);

      if (connected) {

        connected.label = s.name;

        renderTabBar();

      }

    } else {

      pendingSessionName = s.name;
      pendingSessionId = s.id || null;

      openSessionPicker();

      // openSessionPicker() above always resets pendingPaneTarget to
      // null (it's the entry point for the ordinary New Session flow),
      // reassert the pane target here since this call is really the
      // "connect a saved session" flow reusing the picker's password
      // field, not a fresh New Session.
      pendingPaneTarget = paneTarget;
      // The picker has no port field; its Connect handler reads the
      // port from here. Reset by openSessionPicker and never refilled,
      // a saved session on any port but 22 was dialled on 22.
      pendingQuickPort = s.port && s.port !== 22 ? s.port : null;

      document.getElementById('picker-grid')!.style.display = 'none';

      document.getElementById('picker-ssh-fields')!.style.display = 'flex';

      // The picker's SSH form is what builds the request on the password
      // path, so a saved session's jump host and speed have to be put
      // into it, after openSessionPicker's reset cleared them.
      (document.getElementById('ssh-jumphost') as HTMLInputElement).value = s.jumpHost ?? '';
      (document.getElementById('ssh-termspeed') as HTMLSelectElement).value = s.terminalSpeed ? String(s.terminalSpeed) : '';

      // Offer to remember the password only when the store is on and
      // this is a saved session; a brand-new session has no id to file
      // one under yet.
      const rememberRow = document.getElementById('remember-password-row')!;
      rememberRow.style.display = appSettings.passwordStoreEnabled && s.id ? 'block' : 'none';
      (document.getElementById('remember-password') as HTMLInputElement).checked = false;

      const pwField = document.getElementById('password') as HTMLInputElement;

      pwField.value = '';

      pwField.focus();

    }

  }

}

async function useSerialSession(s: SessionProfile) {
  await App.SaveSession({ ...s, lastUsed: new Date().toISOString() });
  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
  } else {
    pendingPaneTarget = null;
    ensurePendingTab();
  }
  markSessionProfile(paneTarget, s.id);
  skipSerialSavePrompt = true;
  await connectSerialInActiveTab(s.serialPort ?? '', s.baud ?? 9600);
}

// --- Remote Desktop sessions ---
//
// RDP is a session type here in every way the Sessions panel can see:
// saved in sessions.json beside SSH and serial, pinned, grouped, tagged,
// filtered, opened with a click, shown live in the sidebar while it is
// up. What it is not is drawn in this window. Xpecter's one surface is
// a webview, and a remote desktop wants a native client; the pure-Go RDP
// implementations that exist could not be made to work to a standard
// worth shipping without a server to test them against, and a Remote
// Desktop that mostly connects is worse than one that always does.
//
// So connecting writes the session out as a .rdp file and hands it to
// the client the platform already has — Remote Desktop Connection on
// Windows, Windows App on macOS, FreeRDP or Remmina on Linux — with the
// address, user, domain and display settings filled in, and the pane in
// Xpecter stands for the session: it says where it went, watches the
// process, reports when the window closes, and offers the same R/D/Enter
// a dropped terminal does. The password is never written anywhere; the
// client asks, as it always has.

// --- Session cards: the pane that stands for an external client ---
//
// RDP and VNC are both drawn by a native client in its own window, not
// inside Xpecter, so both get the same thing in their pane: a card that
// says where the session went, which client has it, and whether it is
// still up, and answers the same R/D/Enter a stopped terminal does. The
// machinery is shared; only the title, the lines of detail, and the noun
// for "the window" differ, and each protocol supplies those.
type SessionCardState = 'running' | 'launched' | 'ended';

type SessionCardView = {
  card: HTMLDivElement;
  state: HTMLDivElement;
  note: HTMLDivElement;
  actions: HTMLDivElement;
  // What to call the far window in messages: "Remote Desktop window",
  // "VNC viewer". Carried so the shared code can name it correctly.
  noun: string;
};

// One card per live external-session pane, keyed by the Session it
// stands for. A WeakMap rather than a field on Session, which is shared
// by every session kind and would otherwise grow a slot only these use.
const sessionCards = new WeakMap<Session, SessionCardView>();

let skipRDPSavePrompt = false;

function rdpAddress(s: SessionProfile): string {
  const host = s.host ?? '';
  const port = s.port && s.port !== 3389 ? `:${s.port}` : '';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]${port}` : host + port;
}

// A pane label the width of a tab: the saved name when there is one,
// the address when the session was typed into the picker.
function rdpLabel(s: SessionProfile): string {
  return s.name || rdpAddress(s);
}

// What the picker's display dropdown and the editor's say, as the three
// fields the profile stores. "window" leaves the size to the client.
function rdpDisplayFromChoice(choice: string): { fullscreen: boolean; width: number; height: number } {
  if (choice === 'fullscreen') return { fullscreen: true, width: 0, height: 0 };
  const match = /^(\d+)x(\d+)$/.exec(choice);
  if (!match) return { fullscreen: false, width: 0, height: 0 };
  return { fullscreen: false, width: Number(match[1]), height: Number(match[2]) };
}

function rdpChoiceFromProfile(s: SessionProfile): string {
  if (s.fullscreen) return 'fullscreen';
  if (s.width && s.height) return `${s.width}x${s.height}`;
  return 'window';
}

function rdpDisplayLabel(s: SessionProfile): string {
  if (s.fullscreen) return 'full screen';
  if (s.width && s.height) return `${s.width} × ${s.height} window`;
  return 'resizable window';
}

async function useRDPSession(s: SessionProfile) {
  await App.SaveSession({ ...s, lastUsed: new Date().toISOString() });
  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
  } else {
    pendingPaneTarget = null;
    ensurePendingTab();
  }
  markSessionProfile(paneTarget, s.id);
  skipRDPSavePrompt = true;
  await connectRDPInActiveTab(s);
}

// Errors go where the person is looking: into the picker while its RDP
// form is up, otherwise the status bar, since a saved session launched
// from the sidebar has no form open to put them in.
function reportRDPError(message: string) {
  const fields = document.getElementById('picker-rdp-fields')!;
  const overlay = document.getElementById('session-picker-overlay')!;
  if (overlay.classList.contains('open') && fields.style.display !== 'none') {
    const el = document.getElementById('rdp-connect-error')!;
    el.textContent = message;
    el.style.display = 'block';
    return;
  }
  flashStatus(message, true);
}

async function connectRDPInActiveTab(profile: SessionProfile) {
  const ownerTab = tabs.get(activeTabId!)!;
  const target: Session = pendingPaneTarget ?? ownerTab;
  target.label = rdpLabel(profile);

  // The same one-launch-at-a-time guard the SSH and serial paths keep:
  // a second click before the first has resolved would start a second
  // client for the same pane.
  if (target.connecting) return;
  target.connecting = true;

  let launch: RDPLaunch;
  try {
    launch = await App.LaunchRDP(profile);
  } catch (err) {
    target.connecting = false;
    // The saved-session flag is one-shot; a failed launch used to leave
    // it set for the next ad-hoc connect to skip its save prompt.
    skipRDPSavePrompt = false;
    reportRDPError(String(err));
    return;
  }
  target.connecting = false;

  target.mode = 'rdp';
  target.backendId = launch.id;
  target.status = 'connected';
  target.stopped = false;
  mountRDPPane(target, ownerTab, profile, launch);
  wireRDPEvents(target, launch.id);
  target.reconnect = () => reconnectRDP(target, profile);
  target.origin = { kind: 'rdp', label: target.label, profile };
  // Same session, its own client window, in the target pane.
  target.duplicate = async (pane) => {
    const previous = pendingPaneTarget;
    pendingPaneTarget = pane;
    skipRDPSavePrompt = true;
    try {
      await connectRDPInActiveTab(profile);
    } finally {
      pendingPaneTarget = previous;
    }
  };
  switchToTab(ownerTab.id);
  closeSessionPicker();
  renderTabBar();
  renderSessionList();

  if (!skipRDPSavePrompt) {
    const name = rdpAddress(profile);
    if (confirm(`Save this Remote Desktop session as "${name}"?`)) {
      await App.SaveSession({ ...profile, id: '', name, type: 'rdp' });
      renderSessionList();
    }
  }
  skipRDPSavePrompt = false;
}

function wireRDPEvents(session: Session, id: string) {
  runtime.EventsOn('rdp:closed:' + id, (payload: unknown) => {
    markRDPEnded(session, (payload as SessionClosedEvent).message);
  });
}

async function reconnectRDP(session: Session, profile: SessionProfile) {
  if (session.backendId) {
    runtime.EventsOff('rdp:closed:' + session.backendId);
    // A restart while the client is still up replaces it. Left running,
    // the earlier window was no longer tracked by anything: the pane's
    // close only reached the newest, and its exit was never reported.
    if (!session.stopped) await App.CloseRDP(session.backendId).catch(() => {});
  }
  let launch: RDPLaunch;
  try {
    launch = await App.LaunchRDP(profile);
  } catch (err) {
    markRDPEnded(session, String(err));
    return;
  }
  session.backendId = launch.id;
  session.status = 'connected';
  session.stopped = false;
  wireRDPEvents(session, launch.id);
  setSessionCardState(session, launch.tracked ? 'running' : 'launched', launch.client);
  renderTabBar();
  renderSessionList();
}

// The client went away on its own, or Disconnect ended it. Either way
// the pane stays, the same as a dropped terminal's does, with what
// happened written on it and R to start again.
function markRDPEnded(session: Session, message: string) {
  session.stopped = true;
  session.status = 'disconnected';
  setSessionCardState(session, 'ended', message);
  renderTabBar();
  renderSessionList();
}

function setSessionCardState(session: Session, state: SessionCardState, detail: string) {
  const view = sessionCards.get(session);
  if (!view) return;
  view.card.classList.remove('running', 'launched', 'ended');
  view.card.classList.add(state);
  view.state.className = `sc-state ${state}`;
  if (state === 'running') {
    view.state.textContent = `● Open in ${detail}`;
    view.note.textContent = `The session is open in its own window. This pane follows it: it will say so when the ${view.noun} closes, and Disconnect closes it from here.`;
  } else if (state === 'launched') {
    view.state.textContent = `● Handed to ${detail}`;
    view.note.textContent = `On this platform the client is opened and not watched, so this pane cannot tell when the ${view.noun} closes. Close the pane when you are done with the session.`;
  } else {
    view.state.textContent = `■ ${detail}`;
    view.note.textContent = 'Press R to open it again, or Enter to close this pane.';
  }
  renderSessionCardActions(session, view, state);
}

function renderSessionCardActions(session: Session, view: SessionCardView, state: SessionCardState) {
  view.actions.innerHTML = '';
  const ownerTab = tabs.get(session.ownerTabId)!;
  const actions: { key: string; label: string; run: () => void; enabled: boolean }[] = [
    { key: 'R', label: state === 'ended' ? 'open again' : 'open another window', run: () => { void reconnectSession(session); }, enabled: !!session.reconnect },
    { key: 'D', label: `disconnect (close the ${view.noun})`, run: () => { void disconnectSession(session); }, enabled: state === 'running' },
    { key: 'Enter', label: 'close this pane', run: () => closePane(ownerTab, paneIndexOf(ownerTab, session)), enabled: true },
  ];
  for (const action of actions) {
    if (!action.enabled) continue;
    const row = document.createElement('div');
    row.className = 'disconnect-action';
    const key = document.createElement('span');
    key.className = 'disconnect-key';
    key.textContent = action.key;
    const label = document.createElement('span');
    label.textContent = action.label;
    row.append(key, label);
    row.onclick = action.run;
    view.actions.appendChild(row);
  }
}

// Builds (or rebuilds) the card that is an external session's whole
// pane. The wrapper, header and drag handling are the same ones a
// terminal pane gets; the card — title, a few labelled lines, and the
// live state — is what differs, and the caller supplies its content.
function mountSessionCard(session: Session, tab: Tab, opts: {
  title: string;
  lines: { label: string; value: string }[];
  noun: string;
  client: string;
  tracked: boolean;
}) {
  ensurePaneGrid(tab);
  let wrapper = session.container;
  if (wrapper) {
    wrapper.querySelector('.pane-landing')?.remove();
    wrapper.querySelector('.sc-pane')?.remove();
    // A pane being reused from a terminal session that ended: the
    // terminal view has to go, or the card lands under it.
    disposeTerminalView(session);
  } else {
    wrapper = document.createElement('div');
    wrapper.className = 'pane-wrapper';
    wrapper.appendChild(buildPaneHeader(session, tab));
    preparePaneWrapper(wrapper, session, tab);
    tab.paneGrid!.appendChild(wrapper);
    session.container = wrapper;
  }

  const pane = document.createElement('div');
  pane.className = 'sc-pane';
  // Focusable, so the R/D/Enter keys a stopped terminal answers to work
  // here too, where there is no terminal to receive them.
  pane.tabIndex = 0;
  const card = document.createElement('div');
  card.className = 'sc-card';

  const title = document.createElement('div');
  title.className = 'sc-title';
  title.textContent = opts.title;
  card.appendChild(title);

  for (const line of opts.lines) {
    const row = document.createElement('div');
    row.className = 'sc-line';
    row.append(`${line.label}: `);
    const value = document.createElement('b');
    value.textContent = line.value;
    row.appendChild(value);
    card.appendChild(row);
  }

  const state = document.createElement('div');
  state.className = 'sc-state';
  const note = document.createElement('div');
  note.className = 'sc-note';
  const actions = document.createElement('div');
  card.append(state, note, actions);
  pane.appendChild(card);
  wrapper.appendChild(pane);

  pane.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if (key === 'enter') closePane(tab, paneIndexOf(tab, session));
    else if (key === 'r') void reconnectSession(session);
    else if (key === 'd' && !session.stopped) void disconnectSession(session);
    else return;
    e.preventDefault();
  });

  sessionCards.set(session, { card, state, note, actions, noun: opts.noun });
  setSessionCardState(session, opts.tracked ? 'running' : 'launched', opts.client);
  pane.focus();
}

// The RDP-specific card: title, address, user (with domain), and the
// display mode. Everything else about an RDP pane is the shared card.
function mountRDPPane(session: Session, tab: Tab, profile: SessionProfile, launch: RDPLaunch) {
  const account = profile.domain ? `${profile.domain}\\${profile.user ?? ''}` : (profile.user ?? '');
  const lines = [{ label: 'Address', value: rdpAddress(profile) }];
  if (account) lines.push({ label: 'User', value: account });
  lines.push({ label: 'Display', value: `${rdpDisplayLabel(profile)}${profile.adminSession ? ', console session' : ''}` });
  mountSessionCard(session, tab, {
    title: `🪟 Remote Desktop — ${rdpLabel(profile)}`,
    lines,
    noun: 'Remote Desktop window',
    client: launch.client,
    tracked: launch.tracked,
  });
}

// The RDP form in the New Session picker. Reads the same fields the
// saved-session editor writes, so a session typed here and one saved
// there launch identically.
function rdpProfileFromPicker(): SessionProfile | null {
  const host = (document.getElementById('rdp-host') as HTMLInputElement).value.trim();
  if (!host) return null;
  const port = parseInt((document.getElementById('rdp-port') as HTMLInputElement).value, 10) || 3389;
  const user = (document.getElementById('rdp-user') as HTMLInputElement).value.trim();
  const domain = (document.getElementById('rdp-domain') as HTMLInputElement).value.trim();
  const display = rdpDisplayFromChoice((document.getElementById('rdp-display') as HTMLSelectElement).value);
  const adminSession = (document.getElementById('rdp-admin') as HTMLInputElement).checked;
  return {
    id: '', name: '', type: 'rdp', host, port,
    user: user || undefined, domain: domain || undefined,
    fullscreen: display.fullscreen || undefined,
    width: display.width || undefined, height: display.height || undefined,
    adminSession: adminSession || undefined,
  };
}

// --- VNC sessions ---
//
// The VNC counterpart of the RDP flow above, and deliberately its twin:
// saved beside SSH/serial/RDP, launched in whatever VNC viewer the
// platform has, and shown in the shared session card. Simpler than RDP —
// there is no domain, no display mode, no file, just a host and a port —
// but the pane, the reconnect, the drop handling are the same code.

let skipVNCSavePrompt = false;

function vncAddress(s: SessionProfile): string {
  const host = s.host ?? '';
  const port = s.port && s.port !== 5900 ? `:${s.port}` : '';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]${port}` : host + port;
}

function vncLabel(s: SessionProfile): string {
  return s.name || vncAddress(s);
}

async function useVNCSession(s: SessionProfile) {
  await App.SaveSession({ ...s, lastUsed: new Date().toISOString() });
  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
  } else {
    pendingPaneTarget = null;
    ensurePendingTab();
  }
  markSessionProfile(paneTarget, s.id);
  skipVNCSavePrompt = true;
  await connectVNCInActiveTab(s);
}

function reportVNCError(message: string) {
  const fields = document.getElementById('picker-vnc-fields')!;
  const overlay = document.getElementById('session-picker-overlay')!;
  if (overlay.classList.contains('open') && fields.style.display !== 'none') {
    const el = document.getElementById('vnc-connect-error')!;
    el.textContent = message;
    el.style.display = 'block';
    return;
  }
  flashStatus(message, true);
}

async function connectVNCInActiveTab(profile: SessionProfile) {
  const ownerTab = tabs.get(activeTabId!)!;
  const target: Session = pendingPaneTarget ?? ownerTab;
  target.label = vncLabel(profile);

  if (target.connecting) return;
  target.connecting = true;

  let launch: VNCLaunch;
  try {
    launch = await App.LaunchVNC(profile);
  } catch (err) {
    target.connecting = false;
    skipVNCSavePrompt = false;
    reportVNCError(String(err));
    return;
  }
  target.connecting = false;

  target.mode = 'vnc';
  target.backendId = launch.id;
  target.status = 'connected';
  target.stopped = false;
  mountVNCPane(target, ownerTab, profile, launch);
  wireVNCEvents(target, launch.id);
  target.reconnect = () => reconnectVNC(target, profile);
  target.origin = { kind: 'vnc', label: target.label, profile };
  target.duplicate = async (pane) => {
    const previous = pendingPaneTarget;
    pendingPaneTarget = pane;
    skipVNCSavePrompt = true;
    try {
      await connectVNCInActiveTab(profile);
    } finally {
      pendingPaneTarget = previous;
    }
  };
  switchToTab(ownerTab.id);
  closeSessionPicker();
  renderTabBar();
  renderSessionList();

  if (!skipVNCSavePrompt) {
    const name = vncAddress(profile);
    if (confirm(`Save this VNC session as "${name}"?`)) {
      await App.SaveSession({ ...profile, id: '', name, type: 'vnc' });
      renderSessionList();
    }
  }
  skipVNCSavePrompt = false;
}

function wireVNCEvents(session: Session, id: string) {
  runtime.EventsOn('vnc:closed:' + id, (payload: unknown) => {
    markVNCEnded(session, (payload as SessionClosedEvent).message);
  });
}

async function reconnectVNC(session: Session, profile: SessionProfile) {
  if (session.backendId) {
    runtime.EventsOff('vnc:closed:' + session.backendId);
    if (!session.stopped) await App.CloseVNC(session.backendId).catch(() => {});
  }
  let launch: VNCLaunch;
  try {
    launch = await App.LaunchVNC(profile);
  } catch (err) {
    markVNCEnded(session, String(err));
    return;
  }
  session.backendId = launch.id;
  session.status = 'connected';
  session.stopped = false;
  wireVNCEvents(session, launch.id);
  setSessionCardState(session, launch.tracked ? 'running' : 'launched', launch.client);
  renderTabBar();
  renderSessionList();
}

function markVNCEnded(session: Session, message: string) {
  session.stopped = true;
  session.status = 'disconnected';
  setSessionCardState(session, 'ended', message);
  renderTabBar();
  renderSessionList();
}

function mountVNCPane(session: Session, tab: Tab, profile: SessionProfile, launch: VNCLaunch) {
  const lines = [{ label: 'Address', value: vncAddress(profile) }];
  mountSessionCard(session, tab, {
    title: `🖥 VNC — ${vncLabel(profile)}`,
    lines,
    noun: 'VNC viewer',
    client: launch.client,
    tracked: launch.tracked,
  });
}

function vncProfileFromPicker(): SessionProfile | null {
  const host = (document.getElementById('vnc-host') as HTMLInputElement).value.trim();
  if (!host) return null;
  const port = parseInt((document.getElementById('vnc-port') as HTMLInputElement).value, 10) || 5900;
  return { id: '', name: '', type: 'vnc', host, port };
}

// --- Reordering by drag ---
// Every list in the sidebar is shown in its stored order, and a row
// dragged above or below another changes that order: reorder.ts does
// the arithmetic, the backend saves the ids. One payload type per kind
// of row, so a session cannot land among the shell profiles.

const SESSION_DRAG = 'text/xpecter-session-id';
const GROUP_DRAG = 'text/xpecter-group-id';
const FOLDER_DRAG = 'text/xpecter-folder-id';
const SHELL_PROFILE_DRAG = 'text/xpecter-shell-profile-id';

function dropSideOfRow(event: DragEvent, row: HTMLElement): DropSide {
  const rect = row.getBoundingClientRect();
  return dropSide(event.clientY, rect.top, rect.height);
}

function markDropSide(row: HTMLElement, side: DropSide | null) {
  row.classList.toggle('drop-before', side === 'before');
  row.classList.toggle('drop-after', side === 'after');
}

// Lets a row take a dragged sibling of its own kind, above or below it.
// A drag of any other kind passes through to whatever else listens.
function acceptReorderDrop(row: HTMLElement, mime: string, onDrop: (movedId: string, side: DropSide) => void) {
  row.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes(mime)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    markDropSide(row, dropSideOfRow(event, row));
  });
  row.addEventListener('dragleave', () => markDropSide(row, null));
  row.addEventListener('drop', (event) => {
    markDropSide(row, null);
    const movedId = event.dataTransfer?.getData(mime);
    if (!movedId) return;
    event.preventDefault();
    event.stopPropagation();
    onDrop(movedId, dropSideOfRow(event, row));
  });
}

// A session dropped beside another takes its place in the stored
// order. Dropped beside one in the folder tree it also joins that
// folder, which is how a session moves between folders to a chosen
// spot; beside a row in Pinned, Running or a filtered list, which show
// sessions from every folder, only the order changes.
async function moveSessionNextTo(movedId: string, target: SessionProfile, side: DropSide, adoptGroup: boolean) {
  if (movedId === target.id) return;
  const all = await App.ListSessions();
  const moved = all.find((s) => s.id === movedId);
  if (!moved) return;
  if (adoptGroup && (moved.groupId ?? '') !== (target.groupId ?? '')) {
    await App.SaveSession({ ...moved, groupId: target.groupId });
  }
  await App.ReorderSessions(reorderIds(all.map((s) => s.id), movedId, target.id, side));
  renderSessionList();
}

// A folder dropped beside another becomes its sibling, above or below
// it, moving between levels when the two had different parents. A
// folder cannot be dropped beside one of its own descendants, since
// that would put it inside itself.
async function moveGroupNextTo(movedId: string, target: SessionGroup, side: DropSide) {
  if (movedId === target.id) return;
  const groups = await App.ListGroups();
  const moved = groups.find((g) => g.id === movedId);
  if (!moved) return;
  const parentOf = new Map(groups.map((g) => [g.id, g.parentId]));
  if (wouldNest(parentOf, movedId, target.parentId)) {
    flashStatus('A folder cannot be moved inside itself', true);
    return;
  }
  if ((moved.parentId ?? '') !== (target.parentId ?? '')) {
    await App.SaveGroup({ ...moved, parentId: target.parentId });
  }
  await App.ReorderGroups(reorderIds(groups.map((g) => g.id), movedId, target.id, side));
  renderSessionList();
}

async function moveFolderNextTo(movedId: string, targetId: string, side: DropSide) {
  const folders = await App.ListFolders();
  await App.ReorderFolders(reorderIds(folders.map((f) => f.id), movedId, targetId, side));
  renderFolderList();
}

async function moveShellProfileNextTo(movedId: string, targetId: string, side: DropSide) {
  const profiles = await App.ListLocalShellProfiles();
  await App.ReorderLocalShellProfiles(reorderIds(profiles.map((p) => p.id), movedId, targetId, side));
  renderLocalShellProfileList();
  renderLocalShellProfilesMenu();
  if (homeIsActive()) renderHomeView().catch(() => {});
}

// SPE-100: whole row is the click target. The old row bound click to
// its label <span> only, so most of the row was dead space, and it kept
// a delete X visible at half opacity on every row forever. Actions now
// appear on hover; delete still confirms via the context menu too.
// inTree says the row sits in the folder tree, where a drop beside it
// also moves the dragged session into that folder. The Pinned, Running
// and filtered lists show sessions from every folder, so a drop there
// changes only the order.
function renderSessionRow(s: SessionProfile, depth: number, live: Map<string, Session>, inTree = true): HTMLElement {
  const row = document.createElement('div');
  row.className = 'side-row';
  row.style.paddingLeft = `${6 + depth * 11}px`;
  row.draggable = true;
  row.dataset.sessionId = s.id;
  row.tabIndex = -1;
  row.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData(SESSION_DRAG, s.id);
  });
  acceptReorderDrop(row, SESSION_DRAG, (movedId, side) => { void moveSessionNextTo(movedId, s, side, inTree); });

  const running = live.get(s.id) ?? null;
  if (s.pinned) {
    const star = document.createElement('span');
    star.textContent = '★';
    star.style.cssText = 'flex:0 0 auto;font-size:8px;color:var(--text-dim);opacity:0.7;';
    star.title = 'Pinned';
    row.appendChild(star);
  }
  const dot = document.createElement('span');
  dot.className = 'side-dot' + (running ? ' live' : '');
  row.appendChild(dot);

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = s.name;
  row.appendChild(name);

  const styled = tagStyleFor(s.tags, tagStyles);
  if (styled) {
    const pill = document.createElement('span');
    pill.className = 'row-tag';
    pill.style.background = styled.style.colour;
    pill.textContent = styled.tag.toUpperCase();
    row.appendChild(pill);
  }

  // The address is the sidebar's biggest source of clutter and its
  // least used column: you pick a session by the name you gave it, and
  // the tooltip below still carries the address for when you don't. The
  // one time it earns the space is while filtering, where the query may
  // have matched on the host and nothing else on the row would say so.
  if (sessionSearchQuery.trim()) {
    const host = document.createElement('span');
    host.className = 'host';
    host.textContent = sidebarSessionHost(s);
    row.appendChild(host);
  }

  row.title = running
    ? `${s.name} — ${sidebarSessionHost(s)} (running, click to switch to its tab)`
    : `${s.name} — ${sidebarSessionHost(s)}`;

  const del = document.createElement('span');
  del.className = 'act';
  del.textContent = '✕';
  del.title = 'Delete session';
  del.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm(`Delete saved session "${s.name}"?`)) return;
    await App.DeleteSession(s.id);
    renderSessionList();
  };
  row.appendChild(del);

  row.onclick = () => activateSessionRow(s);
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showSessionContextMenu(e.clientX, e.clientY, s);
  });

  return row;
}

function sidebarSessionHost(s: SessionProfile): string {
  if (s.type === 'serial') return s.serialPort ? `${s.serialPort}@${s.baud ?? 9600}` : 'serial';
  if (s.type === 'rdp') return (s.user ? `${s.user}@` : '') + rdpAddress(s);
  if (s.type === 'vnc') return vncAddress(s) || 'vnc';
  if (!s.host) return '';
  const port = s.port && s.port !== 22 ? `:${s.port}` : '';
  return (s.user ? `${s.user}@` : '') + s.host + port;
}

// The habit this is built around: with a dozen tabs open you click a
// saved session to GET to it, not to open a second copy of it. So a
// session that's already running switches to its tab, and opening an
// additional connection to the same host stays available on the context
// menu. Deliberately different from the old behaviour, which always
// dialled a fresh connection.
// SPE-128: a session that is mid-connect isn't in liveSessionsByProfile
// yet, that map means "connected right now" and drives the sidebar's
// live dot. Clicking the row again during those seconds must still go
// to the tab already dialling it, not start a rival connection.
function connectingSessionForProfile(profileId: string): Session | null {
  for (const tab of tabs.values()) {
    for (const session of allSessions(tab)) {
      if (session.connecting && session.sessionProfileId === profileId) return session;
    }
  }
  return null;
}

function activateSessionRow(s: SessionProfile) {
  const running = liveSessionsByProfile().get(s.id) ?? connectingSessionForProfile(s.id);
  if (running) {
    switchToTab(running.ownerTabId);
    const owner = tabs.get(running.ownerTabId);
    if (owner) {
      const index = paneIndexOf(owner, running);
      if (index >= 0) owner.focusedPaneIndex = index;
      renderTabBar();
      running.term?.focus();
    }
    return;
  }
  useSession(s);
}
function attachMenuAutoClose(menu: HTMLElement) {
  const closeMenu = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }
  };
  setTimeout(() => document.addEventListener('click', closeMenu), 0);
}

// SPE-62: single "Edit session" entry replaces the old Rename prompt()
// and Device-type flyout, both folded into the real edit dialog now.
function showSessionContextMenu(x: number, y: number, s: SessionProfile) {
  const existing = document.getElementById('session-context-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'session-context-menu';
  menu.style.cssText = `position:fixed;left:${x}px;top:${y}px;background:var(--bg-alt);border:1px solid var(--border);border-radius:4px;padding:4px 0;z-index:2000;min-width:120px;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.4);`;

  // SPE-100: clicking the row itself switches to a running session
  // rather than dialling a second one, so the 'I really do want another
  // connection to this host' case lives here.
  const pinItem = document.createElement('div');
  pinItem.textContent = s.pinned ? 'Unpin' : 'Pin to top';
  pinItem.style.cssText = 'padding:6px 12px;cursor:pointer;';
  pinItem.onmouseenter = () => { pinItem.style.background = 'var(--hover)'; };
  pinItem.onmouseleave = () => { pinItem.style.background = ''; };
  pinItem.onclick = async () => {
    menu.remove();
    await App.SaveSession({ ...s, pinned: !s.pinned });
    renderSessionList();
  };

  const openItem = document.createElement('div');
  openItem.textContent = 'Open another session';
  openItem.style.cssText = 'padding:6px 12px;cursor:pointer;';
  openItem.onmouseenter = () => { openItem.style.background = 'var(--hover)'; };
  openItem.onmouseleave = () => { openItem.style.background = ''; };
  openItem.onclick = () => {
    menu.remove();
    useSession(s);
  };

  const editItem = document.createElement('div');
  editItem.textContent = 'Edit session';
  editItem.style.cssText = 'padding:6px 12px;cursor:pointer;';
  editItem.onmouseenter = () => { editItem.style.background = 'var(--hover)'; };
  editItem.onmouseleave = () => { editItem.style.background = ''; };
  editItem.onclick = () => {
    menu.remove();
    openSessionEditor(s);
  };

  const deleteItem = document.createElement('div');
  deleteItem.textContent = 'Delete';
  deleteItem.style.cssText = 'padding:6px 12px;cursor:pointer;color:var(--danger);';
  deleteItem.onmouseenter = () => { deleteItem.style.background = 'var(--hover)'; };
  deleteItem.onmouseleave = () => { deleteItem.style.background = ''; };
  deleteItem.onclick = async () => {
    menu.remove();
    // The same confirmation the row's own delete button asks for. This
    // is the last item on the menu, one slip away from the one above it,
    // and there is no undo. The backend forgets any stored password
    // along with the session.
    if (!confirm(`Delete saved session "${s.name}"?`)) return;
    await App.DeleteSession(s.id);
    renderSessionList();
  };

  menu.appendChild(pinItem);
  menu.appendChild(openItem);
  menu.appendChild(editItem);
  // Only for SSH sessions, and only while the store is on: a password
  // is the one thing this forgets, and the others never have one.
  if (appSettings.passwordStoreEnabled && (!s.type || s.type === 'ssh')) {
    const forgetItem = document.createElement('div');
    forgetItem.textContent = 'Forget saved password';
    forgetItem.style.cssText = 'padding:6px 12px;cursor:pointer;';
    forgetItem.onmouseenter = () => { forgetItem.style.background = 'var(--hover)'; };
    forgetItem.onmouseleave = () => { forgetItem.style.background = ''; };
    forgetItem.onclick = async () => {
      menu.remove();
      await App.DeleteSessionPassword(s.id).catch((err) => flashStatus(String(err), true));
      flashStatus(`Forgot the saved password for ${s.name}`);
    };
    menu.appendChild(forgetItem);
  }
  menu.appendChild(deleteItem);
  document.body.appendChild(menu);
  attachMenuAutoClose(menu);
}

// --- Edit session dialog (SPE-62) ---

let sessionEditorTarget: SessionProfile | null = null;

function switchSessionEditorTab(tab: 'basic' | 'advanced') {
  document.querySelectorAll('#session-editor .editor-tab').forEach((el) => {
    el.classList.toggle('active', (el as HTMLElement).dataset.tab === tab);
  });
  document.getElementById('session-editor-tab-basic')!.style.display = tab === 'basic' ? 'flex' : 'none';
  document.getElementById('session-editor-tab-advanced')!.style.display = tab === 'advanced' ? 'flex' : 'none';
}

document.querySelectorAll('#session-editor .editor-tab').forEach((el) => {
  el.addEventListener('click', () => switchSessionEditorTab((el as HTMLElement).dataset.tab as 'basic' | 'advanced'));
});

async function openSessionEditor(s: SessionProfile) {
  sessionEditorTarget = s;
  const isSerial = s.type === 'serial';
  const isRDP = s.type === 'rdp';
  const isVNC = s.type === 'vnc';

  switchSessionEditorTab('basic');

  (document.getElementById('se-name') as HTMLInputElement).value = s.name;

  document.getElementById('se-ssh-basic-fields')!.style.display = isSerial || isRDP || isVNC ? 'none' : 'flex';
  document.getElementById('se-serial-basic-fields')!.style.display = isSerial ? 'flex' : 'none';
  document.getElementById('se-rdp-basic-fields')!.style.display = isRDP ? 'flex' : 'none';
  document.getElementById('se-vnc-basic-fields')!.style.display = isVNC ? 'flex' : 'none';
  // Device kind / key path only apply to SSH sessions, serial always
  // shows its own icon (matches the pre-SPE-62 context menu behavior).
  document.getElementById('se-ssh-advanced-fields')!.style.display = isSerial || isRDP || isVNC ? 'none' : 'flex';
  document.getElementById('se-rdp-advanced-fields')!.style.display = isRDP ? 'flex' : 'none';

  if (isSerial) {
    (document.getElementById('se-serial-port') as HTMLInputElement).value = s.serialPort ?? '';
    (document.getElementById('se-baud') as HTMLSelectElement).value = String(s.baud ?? 9600);
  } else if (isVNC) {
    (document.getElementById('se-vnc-host') as HTMLInputElement).value = s.host ?? '';
    (document.getElementById('se-vnc-port') as HTMLInputElement).value = String(s.port ?? 5900);
  } else if (isRDP) {
    (document.getElementById('se-rdp-host') as HTMLInputElement).value = s.host ?? '';
    (document.getElementById('se-rdp-port') as HTMLInputElement).value = String(s.port ?? 3389);
    (document.getElementById('se-rdp-user') as HTMLInputElement).value = s.user ?? '';
    (document.getElementById('se-rdp-domain') as HTMLInputElement).value = s.domain ?? '';
    (document.getElementById('se-rdp-display') as HTMLSelectElement).value = rdpChoiceFromProfile(s);
    (document.getElementById('se-rdp-admin') as HTMLInputElement).checked = !!s.adminSession;
  } else {
    (document.getElementById('se-host') as HTMLInputElement).value = s.host ?? '';
    (document.getElementById('se-port') as HTMLInputElement).value = String(s.port ?? 22);
    (document.getElementById('se-user') as HTMLInputElement).value = s.user ?? '';
    (document.getElementById('se-keypath') as HTMLInputElement).value = s.keyPath ?? '';
    (document.getElementById('se-use-ssh-agent') as HTMLInputElement).checked = !!s.useAgent;
    (document.getElementById('se-forward-agent') as HTMLInputElement).checked = !!s.forwardAgent;
    (document.getElementById('se-use-internal-agent') as HTMLInputElement).checked = !!s.internalAgent;
    renderEditorForwards(s.forwards ?? []);

    const deviceKindSelect = document.getElementById('se-devicekind-select') as HTMLSelectElement;
    const current = s.deviceKind === 'switch' || s.deviceKind === 'firewall' ? s.deviceKind : 'host';
    deviceKindSelect.value = current;
    (document.getElementById('se-jumphost') as HTMLInputElement).value = s.jumpHost ?? '';
    (document.getElementById('se-termspeed') as HTMLSelectElement).value = s.terminalSpeed ? String(s.terminalSpeed) : '';
  }

  const groupSelect = document.getElementById('se-group') as HTMLSelectElement;
  groupSelect.innerHTML = '<option value="">No folder</option>';
  const groups = await App.ListGroups();
  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.name;
    groupSelect.appendChild(opt);
  }
  groupSelect.value = s.groupId ?? '';
  (document.getElementById('se-tags') as HTMLInputElement).value = (s.tags ?? []).join(', ');

  document.getElementById('session-editor-overlay')!.classList.add('open');
}

function closeSessionEditor() {
  document.getElementById('session-editor-overlay')!.classList.remove('open');
  sessionEditorTarget = null;
}

// --- The session editor's forwards list ---
// One row per forward the session starts with. The row's shape follows
// its kind: a local forward has a remote host and port, a SOCKS proxy
// only a local port, a remote forward the host's port and where it is
// delivered here.

const FORWARD_KINDS: { value: 'local' | 'dynamic' | 'remote'; label: string }[] = [
  { value: 'local', label: 'Local port →' },
  { value: 'dynamic', label: 'SOCKS proxy on' },
  { value: 'remote', label: 'Host port →' },
];

function forwardKindOf(f: SavedForward): 'local' | 'dynamic' | 'remote' {
  return f.kind === 'dynamic' || f.kind === 'remote' ? f.kind : 'local';
}

function describeForward(f: SavedForward): string {
  switch (forwardKindOf(f)) {
    case 'dynamic': return `SOCKS proxy on localhost:${f.localPort}`;
    case 'remote': return `host:${f.remotePort} → ${f.localHost || '127.0.0.1'}:${f.localPort}`;
    default: return `localhost:${f.localPort} → ${f.remoteHost}:${f.remotePort}`;
  }
}

function renderEditorForwards(forwards: SavedForward[]) {
  const list = document.getElementById('se-forwards-list')!;
  list.innerHTML = '';
  for (const f of forwards) list.appendChild(buildEditorForwardRow(f));
}

function buildEditorForwardRow(f: SavedForward): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'se-forward-row';
  const kind = document.createElement('select');
  kind.className = 'dialog-field';
  for (const option of FORWARD_KINDS) {
    const el = document.createElement('option');
    el.value = option.value;
    el.textContent = option.label;
    kind.appendChild(el);
  }
  kind.value = forwardKindOf(f);
  const field = (cls: string, placeholder: string, value: string | number | undefined, wide = false) => {
    const el = document.createElement('input');
    el.className = 'dialog-field ' + cls + (wide ? ' wide' : '');
    el.placeholder = placeholder;
    el.value = value === undefined || value === 0 ? '' : String(value);
    return el;
  };
  const localPort = field('fw-local', 'local port', f.localPort);
  const remoteHost = field('fw-rhost', 'remote host', f.remoteHost, true);
  const remotePort = field('fw-rport', 'port', f.remotePort);
  const localHost = field('fw-lhost', 'deliver to (127.0.0.1)', f.localHost, true);
  const remove = document.createElement('span');
  remove.className = 'rules-remove';
  remove.textContent = '✕';
  remove.title = 'Remove this forward';
  remove.onclick = () => row.remove();
  // The fields in the order each kind reads as a sentence. The others
  // leave the row but keep their values, so switching the kind and back
  // loses nothing.
  const layout = () => {
    row.innerHTML = '';
    switch (kind.value) {
      case 'dynamic':
        row.append(kind, localPort, remove);
        break;
      case 'remote':
        remotePort.placeholder = 'host port';
        row.append(kind, remotePort, localHost, localPort, remove);
        break;
      default:
        remotePort.placeholder = 'port';
        row.append(kind, localPort, remoteHost, remotePort, remove);
    }
  };
  kind.onchange = layout;
  layout();
  return row;
}

function readEditorForwards(): SavedForward[] {
  const out: SavedForward[] = [];
  for (const row of Array.from(document.querySelectorAll<HTMLDivElement>('#se-forwards-list .se-forward-row'))) {
    const kind = (row.querySelector('select') as HTMLSelectElement).value as 'local' | 'dynamic' | 'remote';
    const num = (cls: string) => parseInt((row.querySelector(`.${cls}`) as HTMLInputElement | null)?.value ?? '', 10) || 0;
    const str = (cls: string) => ((row.querySelector(`.${cls}`) as HTMLInputElement | null)?.value ?? '').trim();
    const f: SavedForward = { kind, localPort: num('fw-local') };
    if (kind === 'local') {
      f.remoteHost = str('fw-rhost');
      f.remotePort = num('fw-rport');
      if (!f.localPort || !f.remoteHost || !f.remotePort) continue;
    } else if (kind === 'remote') {
      f.remotePort = num('fw-rport');
      f.localHost = str('fw-lhost') || undefined;
      if (!f.localPort || !f.remotePort) continue;
    } else if (!f.localPort) {
      continue;
    }
    out.push(f);
  }
  return out;
}

document.getElementById('se-forward-add')!.addEventListener('click', () => {
  document.getElementById('se-forwards-list')!.appendChild(buildEditorForwardRow({ kind: 'local' }));
});

// Starts the forwards saved with a session's profile once its shell is
// up, and lists them in the manager. A forward that cannot start (its
// port is taken, most often) is reported on the terminal rather than
// failing the connection.
async function startSavedForwards(session: Session) {
  const profile = profileFor(session);
  if (!profile?.forwards?.length || !session.backendId) return;
  const backendId = session.backendId;
  const started: string[] = [];
  for (const f of profile.forwards) {
    const kind = forwardKindOf(f);
    try {
      let id: string;
      if (kind === 'dynamic') id = await App.StartDynamicForward(backendId, f.localPort ?? 0);
      else if (kind === 'remote') id = await App.StartRemoteForward(backendId, f.remotePort ?? 0, f.localHost || '127.0.0.1', f.localPort ?? 0);
      else id = await App.StartLocalForward(backendId, f.localPort ?? 0, f.remoteHost ?? '', f.remotePort ?? 0);
      activeForwards.push({
        id, kind, sessionBackendId: backendId, sessionLabel: session.label,
        localPort: f.localPort ?? 0, remoteHost: f.remoteHost ?? '', remotePort: f.remotePort ?? 0, localHost: f.localHost,
      });
      started.push(describeForward(f));
    } catch (err) {
      session.term?.write(`\r\n\x1b[33mForward ${describeForward(f)} did not start: ${err}\x1b[0m\r\n`);
    }
  }
  if (started.length) session.term?.write(`\r\n\x1b[90mForwarding: ${started.join('; ')}\x1b[0m\r\n`);
}

document.getElementById('session-editor-close')!.addEventListener('click', closeSessionEditor);
document.getElementById('se-cancel')!.addEventListener('click', closeSessionEditor);
document.getElementById('session-editor-overlay')!.addEventListener('click', (e) => {
  if (e.target === document.getElementById('session-editor-overlay')) closeSessionEditor();
});

document.getElementById('se-browse-key')!.addEventListener('click', async () => {
  const path = await App.SelectKeyFile();
  if (path) (document.getElementById('se-keypath') as HTMLInputElement).value = path;
});
document.getElementById('se-clear-key')!.addEventListener('click', () => {
  (document.getElementById('se-keypath') as HTMLInputElement).value = '';
});

document.getElementById('se-save')!.addEventListener('click', async () => {
  const s = sessionEditorTarget;
  if (!s) return;
  const name = (document.getElementById('se-name') as HTMLInputElement).value.trim();
  if (!name) return;

  const groupId = (document.getElementById('se-group') as HTMLSelectElement).value;
  const tags = (document.getElementById('se-tags') as HTMLInputElement).value
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .filter((tag, index, all) => all.indexOf(tag) === index);
  const updated: SessionProfile = { ...s, name, groupId: groupId || undefined, tags: tags.length > 0 ? tags : undefined };

  if (s.type === 'serial') {
    updated.serialPort = (document.getElementById('se-serial-port') as HTMLInputElement).value.trim();
    updated.baud = parseInt((document.getElementById('se-baud') as HTMLSelectElement).value, 10);
  } else if (s.type === 'vnc') {
    updated.host = (document.getElementById('se-vnc-host') as HTMLInputElement).value.trim();
    updated.port = parseInt((document.getElementById('se-vnc-port') as HTMLInputElement).value, 10) || 5900;
  } else if (s.type === 'rdp') {
    updated.host = (document.getElementById('se-rdp-host') as HTMLInputElement).value.trim();
    updated.port = parseInt((document.getElementById('se-rdp-port') as HTMLInputElement).value, 10) || 3389;
    updated.user = (document.getElementById('se-rdp-user') as HTMLInputElement).value.trim() || undefined;
    updated.domain = (document.getElementById('se-rdp-domain') as HTMLInputElement).value.trim() || undefined;
    const display = rdpDisplayFromChoice((document.getElementById('se-rdp-display') as HTMLSelectElement).value);
    updated.fullscreen = display.fullscreen || undefined;
    updated.width = display.width || undefined;
    updated.height = display.height || undefined;
    updated.adminSession = (document.getElementById('se-rdp-admin') as HTMLInputElement).checked || undefined;
  } else {
    updated.host = (document.getElementById('se-host') as HTMLInputElement).value.trim();
    updated.port = parseInt((document.getElementById('se-port') as HTMLInputElement).value, 10) || 22;
    updated.user = (document.getElementById('se-user') as HTMLInputElement).value.trim();
    const keyPath = (document.getElementById('se-keypath') as HTMLInputElement).value.trim();
    updated.keyPath = keyPath || undefined;
    updated.useAgent = (document.getElementById('se-use-ssh-agent') as HTMLInputElement).checked;
    updated.forwardAgent = updated.useAgent && (document.getElementById('se-forward-agent') as HTMLInputElement).checked;
    updated.internalAgent = (document.getElementById('se-use-internal-agent') as HTMLInputElement).checked;
    const forwards = readEditorForwards();
    updated.forwards = forwards.length > 0 ? forwards : undefined;
    updated.deviceKind = (document.getElementById('se-devicekind-select') as HTMLSelectElement).value as 'host' | 'switch' | 'firewall';
    updated.jumpHost = (document.getElementById('se-jumphost') as HTMLInputElement).value.trim() || undefined;
    updated.terminalSpeed = Number((document.getElementById('se-termspeed') as HTMLSelectElement).value) || undefined;
  }

  await App.SaveSession(updated);
  closeSessionEditor();
  renderSessionList();
});

function renderGroupNode(
  group: SessionGroup,
  groups: SessionGroup[],
  sessions: SessionProfile[],
  container: HTMLElement,
  depth: number,
  live: Map<string, Session>,
) {
  const isCollapsed = collapsedGroups.has(group.id);
  const childGroups = groups.filter((g) => g.parentId === group.id);
  const childSessions = sessions.filter((s) => s.groupId === group.id);

  const header = document.createElement('div');
  header.className = 'side-group';
  header.style.paddingLeft = `${6 + depth * 11}px`;

  const chev = document.createElement('span');
  chev.className = 'chev';
  chev.textContent = isCollapsed ? '▸' : '▾';
  const icon = document.createElement('span');
  icon.textContent = '📁';
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = group.name;
  const count = document.createElement('span');
  count.className = 'count';
  const liveHere = childSessions.filter((cs) => live.has(cs.id)).length;
  count.textContent = liveHere > 0 ? `${liveHere}/${childSessions.length}` : String(childSessions.length);
  count.title = liveHere > 0 ? `${liveHere} running of ${childSessions.length}` : `${childSessions.length} session(s)`;

  header.appendChild(chev);
  header.appendChild(icon);
  header.appendChild(name);
  header.appendChild(count);

  header.addEventListener('click', () => {
    if (collapsedGroups.has(group.id)) collapsedGroups.delete(group.id);
    else collapsedGroups.add(group.id);
    saveCollapsedGroups();
    renderSessionList();
  });
  // The header takes a dragged session (into this folder) and a dragged
  // folder (beside this one); the two are told apart by payload type.
  header.draggable = true;
  header.addEventListener('dragstart', (e) => {
    e.dataTransfer?.setData(GROUP_DRAG, group.id);
  });
  acceptReorderDrop(header, GROUP_DRAG, (movedId, side) => { void moveGroupNextTo(movedId, group, side); });
  header.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes(SESSION_DRAG)) return;
    e.preventDefault();
    header.classList.add('drop-target');
  });
  header.addEventListener('dragleave', () => {
    header.classList.remove('drop-target');
  });
  header.addEventListener('drop', async (e) => {
    e.preventDefault();
    header.classList.remove('drop-target');
    const sessionId = e.dataTransfer?.getData('text/xpecter-session-id');
    if (!sessionId) return;
    const all = await App.ListSessions();
    const moved = all.find((x) => x.id === sessionId);
    if (!moved) return;
    await App.SaveSession({ ...moved, groupId: group.id });
    // Drop used to collapse the folder you just dropped into, hiding the
    // thing you were manipulating. Expand instead, so the move is visible.
    collapsedGroups.delete(group.id);
    saveCollapsedGroups();
    renderSessionList();
  });
  header.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showGroupContextMenu(e.clientX, e.clientY, group);
  });
  container.appendChild(header);

  if (isCollapsed) return;
  for (const cg of childGroups) {
    renderGroupNode(cg, groups, sessions, container, depth + 1, live);
  }
  for (const cs of childSessions) {
    container.appendChild(renderSessionRow(cs, depth + 1, live));
  }
}
function showGroupContextMenu(x: number, y: number, group: SessionGroup) {
  const existing = document.getElementById('session-context-menu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'session-context-menu';
  menu.style.cssText = `position:fixed;left:${x}px;top:${y}px;background:var(--bg-alt);border:1px solid var(--border);border-radius:4px;padding:4px 0;z-index:2000;min-width:140px;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.4);`;

  const renameItem = document.createElement('div');
  renameItem.textContent = 'Rename folder';
  renameItem.style.cssText = 'padding:6px 12px;cursor:pointer;';
  renameItem.onmouseenter = () => { renameItem.style.background = 'var(--hover)'; };
  renameItem.onmouseleave = () => { renameItem.style.background = ''; };
  renameItem.onclick = async () => {
    menu.remove();
    const newName = prompt('Rename folder:', group.name);
    if (!newName || newName === group.name) return;
    await App.SaveGroup({ ...group, name: newName });
    renderSessionList();
  };

  const deleteItem = document.createElement('div');
  deleteItem.textContent = 'Delete folder';
  deleteItem.style.cssText = 'padding:6px 12px;cursor:pointer;color:var(--danger);';
  deleteItem.onmouseenter = () => { deleteItem.style.background = 'var(--hover)'; };
  deleteItem.onmouseleave = () => { deleteItem.style.background = ''; };
  deleteItem.onclick = async () => {
    menu.remove();
    if (!confirm(`Delete folder "${group.name}"? Sessions inside will be moved out, not deleted.`)) return;
    await App.DeleteGroup(group.id);
    renderSessionList();
  };

  menu.appendChild(renameItem);
  menu.appendChild(deleteItem);
  document.body.appendChild(menu);

  const closeMenu = (ev: MouseEvent) => {
    if (!menu.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener('click', closeMenu);
    }
  };
  setTimeout(() => document.addEventListener('click', closeMenu), 0);
}

let sessionSearchQuery = '';
// SPE-100: folders now default to EXPANDED and remember what you
// collapsed. They used to be force-collapsed on every launch, which
// meant the panel opened showing folder names and nothing else.
const collapsedGroups = new Set<string>(loadCollapsedGroups());
let runningCollapsed = localStorage.getItem('xpecter-running-collapsed') === 'on';
let pinnedCollapsed = localStorage.getItem('xpecter-pinned-collapsed') === 'on';

function loadCollapsedGroups(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-collapsed-groups') || '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveCollapsedGroups() {
  localStorage.setItem('xpecter-collapsed-groups', JSON.stringify(Array.from(collapsedGroups)));
}
// SPE-64: defaults OFF. OSC 52 lets whatever's running on the remote
// end write directly to the local OS clipboard with zero confirmation,
// including from a host you haven't decided to trust yet, the exact
// TOFU moment Xpecter's own host-key verification exists to gate.
// Opt-in via Settings for anyone who wants the convenience.
// A bell in a terminal that is not on screen becomes an OS notification.
let bellNotifyEnabled = localStorage.getItem('xpecter-bell-notify') !== 'off';
let osc52Enabled = localStorage.getItem('xpecter-osc52') === 'on';
let copyOnSelectEnabled = localStorage.getItem('xpecter-copy-on-select') === 'on';
let rightClickPasteEnabled = localStorage.getItem('xpecter-rclick-paste') !== 'off';
let highlightEnabled = localStorage.getItem('xpecter-highlight') !== 'off';

type ShortcutId = 'disconnect' | 'paste' | 'sidebar' | 'zoomIn' | 'zoomOut' | 'resetZoom' | 'fullscreen' | 'splitVertical' | 'splitHorizontal' | 'closePane' | 'saveOutput' | 'print' | 'find';
type ShortcutBinding = { ctrl: boolean; shift: boolean; alt: boolean; key: string };
const DEFAULT_SHORTCUTS: Record<ShortcutId, ShortcutBinding> = {
  disconnect: { ctrl: true, shift: true, alt: false, key: 'x' },
  paste: { ctrl: true, shift: true, alt: false, key: 'v' },
  sidebar: { ctrl: true, shift: true, alt: false, key: 'b' },
  zoomIn: { ctrl: true, shift: false, alt: false, key: '=' },
  zoomOut: { ctrl: true, shift: false, alt: false, key: '-' },
  resetZoom: { ctrl: true, shift: false, alt: false, key: '0' },
  fullscreen: { ctrl: false, shift: false, alt: false, key: 'F11' },
  splitVertical: { ctrl: true, shift: true, alt: false, key: 'd' },
  splitHorizontal: { ctrl: true, shift: true, alt: false, key: 'Enter' },
  closePane: { ctrl: true, shift: true, alt: false, key: 'w' },
  // SPE-124: the same chord an editor pane uses for Save As, doing the
  // same job one session type over. They can never collide: this one is
  // only reachable from inside a terminal, that one from inside Monaco.
  saveOutput: { ctrl: true, shift: true, alt: false, key: 's' },
  // The same chord prints the open document in an editor pane; there
  // it is bound on Monaco rather than here, for the same reason as
  // saveOutput above.
  print: { ctrl: true, shift: true, alt: false, key: 'p' },
  // Not plain Ctrl+F: that is forward-word in Emacs and readline, and a
  // shell keystroke in a terminal is never Xpecter's to take.
  find: { ctrl: true, shift: true, alt: false, key: 'f' },
};
let shortcuts: Record<ShortcutId, ShortcutBinding> = loadShortcuts();

function loadShortcuts(): Record<ShortcutId, ShortcutBinding> {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-shortcuts') || '{}');
    return Object.fromEntries(Object.entries(DEFAULT_SHORTCUTS).map(([id, binding]) => [id, { ...binding, ...(parsed[id] || {}) }])) as Record<ShortcutId, ShortcutBinding>;
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

function shortcutMatches(event: KeyboardEvent, id: ShortcutId): boolean {
  const binding = shortcuts[id];
  const modifier = event.ctrlKey || event.metaKey;
  return modifier === binding.ctrl && event.shiftKey === binding.shift && event.altKey === binding.alt && event.key.toLowerCase() === binding.key.toLowerCase();
}

function saveShortcuts() {
  localStorage.setItem('xpecter-shortcuts', JSON.stringify(shortcuts));
}

type CommandSnippet = { name: string; command: string };
let commandSnippets: CommandSnippet[] = loadCommandSnippets();

function loadCommandSnippets(): CommandSnippet[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-command-snippets') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is CommandSnippet =>
      !!item && typeof item.name === 'string' && typeof item.command === 'string');
  } catch {
    return [];
  }
}

function saveCommandSnippets() {
  localStorage.setItem('xpecter-command-snippets', JSON.stringify(commandSnippets));
}

function renderCommandSnippetsMenu() {
  const container = document.getElementById('menu-snippets')!;
  container.innerHTML = '';
  for (const snippet of commandSnippets) {
    const item = document.createElement('div');
    item.className = 'item';
    item.textContent = `Snippet: ${snippet.name}`;
    item.title = snippet.command;
    item.onclick = () => {
      closeAllMenus();
      const tab = activeTabId ? tabs.get(activeTabId) : null;
      if (!tab) return;
      const session = focusedSession(tab);
      if (session.status !== 'connected' || !session.backendId) return;
      sendTextToSession(session, `${snippet.command}\r`);
    };
    container.appendChild(item);
  }
}

function manageCommandSnippets() {
  const name = prompt('Snippet name:');
  if (!name?.trim()) return;
  const command = prompt('Command or configuration block:');
  if (!command?.trim()) return;
  commandSnippets.push({ name: name.trim(), command });
  saveCommandSnippets();
  renderCommandSnippetsMenu();
}

// --- Terminal output colouring (SPE-108) ---
// This started as four rules: three status words and an interface name.
// Real switch and server output has far more in it worth telling apart
// at a glance, so the rule set is much wider now, and two things about
// the old mechanics had to change to carry it.
//
//   1. It ran one .replace() per rule over the whole string, so each
//      pass saw the escape codes the previous passes had inserted. With
//      only word-boundary rules that was harmless. Add a rule that
//      matches digits and it starts colouring the "38;2;51;204;51"
//      inside an earlier rule's own escape, which corrupts the output.
//      The rules are one alternation now, applied in a single pass that
//      never sees what it emitted.
//
//   2. It used fixed RGB values, so the highlighting ignored whichever
//      colour scheme the person had picked. Categories map onto the
//      active scheme's own ANSI colours instead, so Gruvbox output
//      looks like Gruvbox.

// The word lists are the source for both the patterns below and the
// split-token check further down, so the two cannot drift apart.
const GOOD_WORDS = [
  'up', 'ok', 'okay', 'active', 'connected', 'established', 'enabled',
  'success', 'successful', 'successfully', 'complete', 'completed', 'passed',
  'valid', 'permit', 'permitted', 'allow', 'allowed', 'online', 'running',
  'healthy', 'reachable', 'synchronised', 'synchronized', 'available',
  'ready', 'true', 'yes', 'open', 'accept', 'accepted', 'forwarding',
  'full-duplex', 'inuse', 'trusted',
];

const BAD_WORDS = [
  'down', 'error', 'errors', 'errdisable', 'errdisabled', 'err-disabled',
  'fail', 'failed', 'failure', 'failures', 'denied', 'deny', 'drop',
  'dropped', 'drops', 'discard', 'discarded', 'discards', 'critical', 'crit',
  'alert', 'emergency', 'emerg', 'invalid', 'refused', 'unreachable',
  'timeout', 'timeouts', 'timed-out', 'disabled', 'inactive', 'offline',
  'dead', 'blocked', 'violation', 'reject', 'rejected', 'unavailable',
  'missing', 'corrupt', 'corrupted', 'abort', 'aborted', 'false', 'closed',
  'unknown', 'notconnect', 'suspended', 'denied.', 'crash', 'crashed',
];

const WARN_WORDS = [
  'warn', 'warning', 'warnings', 'notice', 'degraded', 'partial', 'pending',
  'retry', 'retries', 'retrying', 'deprecated', 'unstable', 'flapping',
  'congestion', 'throttled', 'throttling', 'half-duplex', 'blocking',
  'listening', 'learning', 'stale', 'idle',
];

// Configuration vocabulary. Deliberately network-flavoured and
// deliberately not generic English: colouring "show" or "source" would
// light up half of any shell session for no information at all.
const CONFIG_WORDS = [
  'interface', 'switchport', 'spanning-tree', 'portfast', 'bpduguard',
  'bpdufilter', 'loopguard', 'rootguard', 'channel-group', 'port-channel',
  'etherchannel', 'encapsulation', 'dot1q', 'nonegotiate', 'negotiation',
  'access-list', 'prefix-list', 'route-map', 'class-map', 'policy-map',
  'service-policy', 'storm-control', 'load-interval', 'snmp-server',
  'default-gateway', 'running-config', 'startup-config', 'address-family',
  'redistribute', 'neighbor', 'remote-as', 'router-id', 'passive-interface',
  'standby', 'vrrp', 'hsrp', 'preempt', 'authentication', 'authorization',
  'accounting', 'tacacs', 'radius', 'aaa', 'banner', 'hostname', 'shutdown',
  'description', 'duplex', 'speed', 'mtu', 'vlan', 'vrf', 'ospf', 'eigrp',
  'bgp', 'isis', 'lldp', 'cdp', 'udld', 'lacp', 'pagp', 'dhcp', 'snooping',
  'arp', 'nat', 'qos', 'trunk', 'native', 'allowed', 'permit', 'deny',
  'inside', 'outside', 'secondary', 'no', 'ip', 'ipv6',
];

// Longest first: the alternation takes the first branch that matches, so
// an unsorted list lets "fail" shadow "failure".
function wordPattern(words: string[]): string {
  const sorted = [...words].sort((a, b) => b.length - a.length);
  return String.raw`\b(?:${sorted.join('|')})\b`;
}

// --- The same reading, in the editor (plain text files) ---
//
// A .txt or .log file opened here is almost never prose. It is a `show
// tech`, a syslog extract, an installer log, a capture somebody pasted
// out of a session — the same material the terminal highlighter was
// written for, sitting still instead of scrolling past. Monaco has no
// tokenizer for plain text at all, so all of it arrived as one
// undifferentiated grey wall.
//
// So the editor reads it the way the terminal does, off the same
// vocabulary: the word lists above are the ones the terminal colours,
// and the patterns below are the same patterns. Learning what a colour
// means in one pane should teach you what it means in the other.
//
// The rules are ordered the way Monarch needs rather than the way
// HIGHLIGHT_RULES is: Monarch anchors every rule at the current
// position, so "specific before general" is the whole of the ordering
// story here, and the terminal's lookbehind on the bare-clock rule
// (which keeps it off the front of a MAC address) is replaced by
// putting the MAC rule ahead of it plus a lookahead of its own.
registerLanguage({
  id: 'text',
  // .txt is also claimed by Monaco's own plaintext, which has no
  // tokenizer; languageForPath prefers whichever match is not that.
  extensions: ['.txt', '.log', '.out', '.err', '.text'],
  aliases: ['Text', 'Log', 'text', 'log'],
  configuration: {
    // No comment syntax and no brackets to pair: this is output, not
    // source. Word characters include the hyphen so err-disabled and
    // full-duplex are one word to double-click and one word to match.
    wordPattern: /[A-Za-z0-9_][-A-Za-z0-9_.]*/,
  },
  tokenizer: {
    defaultToken: '',
    tokenPostfix: '.text',
    ignoreCase: true,
    good: GOOD_WORDS,
    bad: BAD_WORDS,
    warn: WARN_WORDS,
    config: CONFIG_WORDS,
    tokenizer: {
      root: [
        // Dated timestamps first: the ISO and syslog shapes start with
        // digits or a month name and would otherwise be eaten piecemeal
        // by the number and word rules at the bottom.
        [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/, 'time'],
        [/\*?[A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2}(?:\.\d+)?/, 'time'],

        // Hardware addresses before the clock, and the clock before
        // IPv6. All three are digits separated by colons, and each of
        // these two orderings settles one of the collisions: a MAC
        // whose leading octets are decimal would read as a time, and a
        // time reads as a three-group IPv6 fragment. The lookahead on
        // the clock rule is the other half of the MAC guard, for the
        // case where the address is longer than the rule that matched.
        [/[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}/, 'addr'],
        [/(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}/, 'addr'],
        [/\d{2}:\d{2}:\d{2}(?:\.\d+)?(?![0-9a-f:])/, 'time'],
        // The :: forms first, and they are the reason there are three
        // IPv6 rules rather than one: the run-length rule below cannot
        // express a compressed address, because the zero-length group
        // that :: stands for is exactly what {1,4} refuses to match. A
        // literal :: is required by both, which is also what keeps them
        // clear of a timestamp and a MAC address, neither of which has
        // one.
        [/[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?:\/\d{1,3})?/, 'addr'],
        [/::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*(?:\/\d{1,3})?/, 'addr'],
        [/(?:[0-9a-f]{1,4}:){2,7}(?::|[0-9a-f]{1,4})(?:\/\d{1,3})?/, 'addr'],
        [/(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?/, 'addr'],

        // URLs and the %FACILITY-severity-MNEMONIC tag that leads every
        // IOS log line. Ahead of the path rules, which would otherwise
        // claim the // after a scheme.
        [/(?:https?|ftps?|ssh|sftp|tftp|telnet|scp|rsync):\/\/[^\s"'<>]+/, 'meta'],
        [/%[A-Z][A-Z0-9_]*-\d-[A-Z0-9_]+/, 'meta'],

        // Filesystem paths, both conventions, two segments minimum so
        // this does not fight the interface names over 1/0/1.
        [/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n ]+\\?)+/, 'path'],
        [/~?\/[\w.@+-]+(?:\/[\w.@+-]+)+\/?/, 'path'],

        // Interface names, long form and the abbreviations everybody
        // types. Before the word rules: these are words too.
        [/(?:Ten|Twenty|Forty|Fifty|Hundred|Gigabit|Fast|Ten-?Gigabit|Twenty-?Five|Four-?Hundred)?Ethernet\d+(?:\/\d+)*(?:\.\d+)?/, 'iface'],
        [/(?:Port-channel|Bundle-Ether|Loopback|Tunnel|Serial|Vlan|Management|Multilink|Dialer|Async)\d+(?:\.\d+)?/, 'iface'],
        [/(?:Gi|Te|Twe|Fo|Fi|Hu|Fa|Eth|Et|Po|Vl|Lo|Tu|Se|Ma|Bu)\d+(?:\/\d+)*(?:\.\d+)?/, 'iface'],
        [/(?:eth|ens|enp|eno|wlan|wlp|bond|br|docker|veth|tun|tap|virbr)\d+[\w.]*/, 'iface'],

        [/"[^"\n]{0,200}"/, 'string'],

        // Sizes, rates and percentages read as one unit rather than a
        // number followed by some letters, so they go before the plain
        // number rule.
        [/\d+(?:\.\d+)?\s?(?:[KMGTP]i?[Bb]|[KMGT]?bps|[KMGT]?pps|[num]?s)\b/, 'number'],
        [/\d+(?:\.\d+)?%/, 'number'],
        [/0x[0-9a-f]+/, 'number'],
        [/\d+(?:\.\d+)?/, 'number'],

        // The outcome words, last, so anything above that happens to be
        // spelled like one keeps the more specific colour. Hyphens are
        // inside the word: err-disabled and half-duplex are each one.
        [/[A-Za-z][-A-Za-z0-9_]*/, {
          cases: {
            '@good': 'good',
            '@bad': 'bad',
            '@warn': 'warn',
            '@config': 'config',
            '@default': '',
          },
        }],
      ],
    },
  },
});

type HighlightCategory =
  | 'good' | 'bad' | 'warn' | 'iface' | 'addr' | 'number'
  | 'string' | 'keyword' | 'meta' | 'path' | 'time';

// Order is priority order: at any position the first pattern that
// matches wins, so specific goes before general. A MAC address has to
// be tried before IPv6, which would otherwise happily read
// aa:bb:cc:dd:ee:ff as an address, and every number rule comes last,
// since nearly everything above it contains digits.
const HIGHLIGHT_RULES: { category: HighlightCategory; pattern: string }[] = [
  // Timestamps, in the shapes ISO-8601, syslog and IOS all use.
  { category: 'time', pattern: String.raw`\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?` },
  { category: 'time', pattern: String.raw`\*?[A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2}(?:\.\d+)?` },
  // Bare wall-clock time. The lookarounds are what keep it from eating
  // the front of a MAC address: hh:mm:ss and the first three octets of
  // 76:00:79:4a:3b:3b are the same shape, and this rule is tried before
  // the address rules below, so a plain \b let it win on every MAC whose
  // leading octets happen to be all digits. The MAC then came out in two
  // colours, its head grey as a timestamp and its tail matched by the
  // IPv6 rule. Refusing to match when another hex-and-colon group sits
  // on either side leaves whole addresses to the rules that own them,
  // while a real timestamp, which is surrounded by spaces or
  // punctuation, is unaffected.
  //
  // Ordering cannot fix this on its own: hh:mm:ss also reads as a
  // three-group IPv6 fragment, so putting the address rules first would
  // simply break timestamps in the other direction.
  { category: 'time', pattern: String.raw`(?<![0-9a-f:.])\d{2}:\d{2}:\d{2}(?:\.\d+)?(?![0-9a-f:])` },

  // Hardware and network addresses.
  { category: 'addr', pattern: String.raw`\b[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}\b` },
  { category: 'addr', pattern: String.raw`\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b` },
  // The compressed forms, which the run-length rule after them cannot
  // reach: :: stands for a group of zero length, and {1,4} will not
  // match one, so fe80::1 and ::1 were both being left uncoloured. Both
  // require a literal ::, which is what keeps them off a timestamp and
  // off a MAC address, neither of which contains one.
  { category: 'addr', pattern: String.raw`\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?:\/\d{1,3})?` },
  { category: 'addr', pattern: String.raw`::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*(?:\/\d{1,3})?` },
  { category: 'addr', pattern: String.raw`\b(?:[0-9a-f]{1,4}:){2,7}(?::|[0-9a-f]{1,4})(?:\/\d{1,3})?` },
  { category: 'addr', pattern: String.raw`\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b` },

  // Interface names, long form and the abbreviations everybody types.
  { category: 'iface', pattern: String.raw`\b(?:Ten|Twenty|Forty|Fifty|Hundred|Gigabit|Fast|Ten-?Gigabit|Twenty-?Five|Four-?Hundred)?Ethernet\d+(?:\/\d+)*(?:\.\d+)?\b` },
  { category: 'iface', pattern: String.raw`\b(?:Port-channel|Bundle-Ether|Loopback|Tunnel|Serial|Vlan|Management|Multilink|Dialer|Async)\d+(?:\.\d+)?\b` },
  { category: 'iface', pattern: String.raw`\b(?:Gi|Te|Twe|Fo|Fi|Hu|Fa|Eth|Et|Po|Vl|Lo|Tu|Se|Ma|Bu)\d+(?:\/\d+)*(?:\.\d+)?\b` },
  { category: 'iface', pattern: String.raw`\b(?:eth|ens|enp|eno|wlan|wlp|bond|br|docker|veth|tun|tap|virbr)\d+[\w.]*\b` },

  // The %FACILITY-severity-MNEMONIC tag leading every IOS log line.
  { category: 'meta', pattern: String.raw`%[A-Z][A-Z0-9_]*-\d-[A-Z0-9_]+` },
  { category: 'meta', pattern: String.raw`\b(?:https?|ftps?|ssh|sftp|tftp|telnet|scp|rsync):\/\/[^\s"'<>]+` },

  // Filesystem paths, both conventions. Two segments minimum, so this
  // does not fight the interface rules over things shaped like 1/0/1.
  { category: 'path', pattern: String.raw`\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n ]+\\?)+` },
  { category: 'path', pattern: String.raw`(?:^|(?<=[\s=:(,]))~?\/[\w.@+-]+(?:\/[\w.@+-]+)+\/?` },

  { category: 'string', pattern: String.raw`"[^"\n]{0,200}"` },

  // Outcomes. These are the words the eye should find without reading.
  { category: 'good', pattern: wordPattern(GOOD_WORDS) },
  { category: 'bad', pattern: wordPattern(BAD_WORDS) },
  { category: 'warn', pattern: wordPattern(WARN_WORDS) },
  { category: 'keyword', pattern: wordPattern(CONFIG_WORDS) },

  // Sizes, rates and percentages read as one unit, not as a number that
  // happens to be followed by some letters.
  { category: 'number', pattern: String.raw`\b\d+(?:\.\d+)?\s?(?:[KMGTP]i?[Bb]|[KMGT]?bps|[KMGT]?pps|[num]?s)\b` },
  { category: 'number', pattern: String.raw`\b\d+(?:\.\d+)?%` },
  { category: 'number', pattern: String.raw`\b0x[0-9a-f]+\b` },
  { category: 'number', pattern: String.raw`\b\d+(?:\.\d+)?\b` },
];

// One alternation, one pass. The named groups say which rule won, and
// are generated rather than spelled out so the rules stay a plain list.
// The rules in force: the person's own first, so they win where they
// overlap the built-in ones, then the built-in list. Rebuilt whenever a
// custom rule is added or removed.
let activeHighlightRules: { category: HighlightCategory; pattern: string }[] = [];
let HIGHLIGHT_RE = /$^/g;

function rebuildHighlighting() {
  const custom: { category: HighlightCategory; pattern: string }[] = [];
  for (const rule of customHighlightRules) {
    const pattern = compileCustomRule(rule);
    if (pattern) custom.push({ category: rule.category, pattern });
  }
  activeHighlightRules = [...custom, ...HIGHLIGHT_RULES];
  try {
    HIGHLIGHT_RE = new RegExp(
      activeHighlightRules.map((rule, index) => `(?<h${index}>${rule.pattern})`).join('|'),
      'gi',
    );
  } catch {
    // A custom rule that compiles alone but not in the alternation (a
    // named group clashing with h0..hN, say): the built-in set stands.
    activeHighlightRules = [...HIGHLIGHT_RULES];
    HIGHLIGHT_RE = new RegExp(HIGHLIGHT_RULES.map((rule, index) => `(?<h${index}>${rule.pattern})`).join('|'), 'gi');
    flashStatus('A custom highlight rule could not be combined with the others and was skipped', true);
  }
}
rebuildHighlighting();

// Which of the active scheme's ANSI colours each category borrows.
// Picked to stay distinguishable across every bundled scheme rather
// than being tuned to one of them.
const HIGHLIGHT_COLORS: Record<HighlightCategory, string> = {
  good: 'green',
  bad: 'red',
  warn: 'yellow',
  iface: 'cyan',
  addr: 'brightMagenta',
  number: 'magenta',
  string: 'brightYellow',
  keyword: 'blue',
  meta: 'brightCyan',
  path: 'brightBlue',
  time: 'brightBlack',
};

function ansiTruecolor(hex: string): string {
  const value = parseInt(hex.replace('#', ''), 16);
  return `38;2;${Math.floor(value / 65536) % 256};${Math.floor(value / 256) % 256};${value % 256}`;
}

// Rebuilt only when the scheme changes. This is read once per matched
// token, and parsing eleven hex values there would mean doing it
// thousands of times per screenful.
let highlightPaletteCache: { scheme: ColorScheme; codes: Record<HighlightCategory, string> } | null = null;

function highlightPalette(): Record<HighlightCategory, string> {
  const scheme = currentColorScheme();
  if (highlightPaletteCache?.scheme === scheme) return highlightPaletteCache.codes;
  const colors = TERMINAL_COLOR_SCHEMES[scheme];
  const codes = {} as Record<HighlightCategory, string>;
  for (const [category, name] of Object.entries(HIGHLIGHT_COLORS)) {
    codes[category as HighlightCategory] = ansiTruecolor(colors[name] ?? colors.white);
  }
  highlightPaletteCache = { scheme, codes };
  return codes;
}

// Matches existing escape sequences so they can be preserved untouched.
// Highlighting must never modify bytes inside these: doing so previously
// corrupted real prompts that use ANSI color codes (SPE-45).
//
// The byte ranges below are ECMA-48's, rather than a list of the finals we
// happen to have seen. CSI used to end at [a-zA-Z], which left out the
// insert-character sequence \x1b[1@ that readline sends for every keystroke
// typed into the middle of a recalled command line. The bare-number rule
// coloured the "1" inside it, the inserted colour broke the sequence in
// half, and the terminal drew a literal "1@" for every key pressed.
//   CSI:    \x1b[ then params 0x30-0x3f, intermediates 0x20-0x2f, final 0x40-0x7e
//   String: OSC, DCS, SOS, PM and APC, each running on to a BEL or an ST
//   Other:  \x1b, any intermediates, one final byte, and never an introducer
//           that the two cases above already own
// eslint-disable-next-line no-control-regex -- intentional: matching real escape sequences requires literal control chars
const ANSI_SEQUENCE_RE = /\x1b(?:[\]P^_X][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|(?![[\]P^_X])[ -/]*[0-~])/g;

function highlightPlainText(text: string): string {
  const palette = highlightPalette();
  return text.replace(HIGHLIGHT_RE, (match, ...args) => {
    const groups = args[args.length - 1] as Record<string, string | undefined> | undefined;
    if (!groups) return match;
    for (let index = 0; index < activeHighlightRules.length; index += 1) {
      if (groups[`h${index}`] === undefined) continue;
      // 39 restores the default foreground and nothing else. A full 0m
      // reset would also clear bold, and any background the far end had
      // set around this run.
      return `\x1b[${palette[activeHighlightRules[index].category]}m${match}\x1b[39m`;
    }
    return match;
  });
}

// sgrLeavesColorActive (whether an SGR sequence leaves a foreground
// colour in effect) lives in ansi.ts, where it can be tested.

// Text the far end already coloured is left exactly as it sent it.
// Recolouring inside a coloured run is how a highlighter breaks somebody's
// prompt, their pager, or vim. A run that still holds an ESC is left alone
// for the same reason: that ESC belongs to a sequence the match above did
// not recognise, and a colour inserted inside one is what puts the
// sequence's own parameters on the screen as text.
function highlightRun(run: string, colorActive: boolean): string {
  if (colorActive || run.includes('\x1b')) return run;
  return highlightPlainText(run);
}

function applyOutputHighlighting(text: string): string {
  if (!highlightEnabled) return text;
  let result = '';
  let lastIndex = 0;
  let colorActive = false;
  for (const match of text.matchAll(ANSI_SEQUENCE_RE)) {
    const idx = match.index!;
    result += highlightRun(text.slice(lastIndex, idx), colorActive);
    result += match[0]; // pass existing escape sequences through untouched
    colorActive = sgrLeavesColorActive(match[0], colorActive);
    lastIndex = idx + match[0].length;
  }
  return result + highlightRun(text.slice(lastIndex), colorActive);
}

// The introducers whose sequence runs on until a terminator arrives,
// rather than ending at the next byte: OSC, DCS, SOS, PM and APC.
const STRING_SEQUENCE_INTRODUCERS = ']P^_X';

// A sequence is complete when its final byte has arrived, and still
// growing while only the bytes that legally precede one have.
// eslint-disable-next-line no-control-regex -- ANSI escape detection requires the literal ESC byte
const COMPLETE_CSI_RE = /^\x1b\[[0-?]*[ -/]*[@-~]/;
// eslint-disable-next-line no-control-regex -- ANSI escape detection requires the literal ESC byte
const PARTIAL_CSI_RE = /^\x1b\[[0-?]*[ -/]*$/;
// eslint-disable-next-line no-control-regex -- ANSI escape detection requires the literal ESC byte
const COMPLETE_ESCAPE_RE = /^\x1b[ -/]*[0-~]/;
// eslint-disable-next-line no-control-regex -- ANSI escape detection requires the literal ESC byte
const PARTIAL_ESCAPE_RE = /^\x1b[ -/]*$/;

function incompleteAnsiStart(text: string): number | null {
  const esc = text.lastIndexOf('\x1b');
  if (esc < 0) return null;
  const tail = text.slice(esc);
  if (tail.length === 1) return esc;
  if (STRING_SEQUENCE_INTRODUCERS.includes(tail[1])) {
    return tail.includes('\x07') || tail.includes('\x1b\\') ? null : esc;
  }
  const isCsi = tail[1] === '[';
  if ((isCsi ? COMPLETE_CSI_RE : COMPLETE_ESCAPE_RE).test(tail)) return null;
  // Held back only while the sequence could still grow into a real one. A
  // byte that cannot appear in an escape at all is not worth waiting on,
  // and waiting on one would hold the rest of the line back with it.
  return (isCsi ? PARTIAL_CSI_RE : PARTIAL_ESCAPE_RE).test(tail) ? esc : null;
}

// Every prefix of every word the rules can match. A token split across
// two backend events is held back only when it could still grow into
// one of them, which is what stops a prompt that happens to end
// mid-word from being swallowed and never drawn.
const HIGHLIGHT_WORD_PREFIXES = (() => {
  const prefixes = new Set<string>();
  for (const word of [...GOOD_WORDS, ...BAD_WORDS, ...WARN_WORDS, ...CONFIG_WORDS]) {
    for (let length = 2; length < word.length; length += 1) prefixes.add(word.slice(0, length));
  }
  return prefixes;
})();

function mayBeSplitHighlightToken(token: string): boolean {
  // One character is as likely to be the tail of a prompt as the start
  // of a word, and holding a prompt back is far worse than missing a
  // highlight. The upper bound is one character over a full IPv6
  // address, the longest thing worth waiting for.
  if (token.length < 2 || token.length > 40) return false;
  if (HIGHLIGHT_WORD_PREFIXES.has(token.toLowerCase())) return true;
  // A partly-arrived address. Both of these insist on a separator, so
  // an ordinary word or a bare number is never held back.
  if (/^\d{1,3}(?:\.\d{1,3}){1,3}\.?$/.test(token)) return true;
  if (/^[0-9a-f]{1,4}(?:[.:-][0-9a-f]{0,4})+$/i.test(token)) return true;
  // A partly-arrived interface name.
  return /^(?:Gi|Te|Twe|Fo|Fi|Hu|Fa|Eth|Et|Po|Vl|Lo|Tu|Se|Ma|Bu)\d*(?:\/\d*)*$/i.test(token);
}

function splitHighlightChunk(text: string): { ready: string; carry: string } {
  const ansiStart = incompleteAnsiStart(text);
  const ansiReady = ansiStart === null ? text : text.slice(0, ansiStart);
  const ansiCarry = ansiStart === null ? '' : text.slice(ansiStart);
  // Widened past letters so a half-arrived address can be held too.
  // Whether it actually is stays mayBeSplitHighlightToken's decision.
  const tokenMatch = ansiReady.match(/[A-Za-z0-9][A-Za-z0-9/._:-]*$/);
  if (!tokenMatch || !mayBeSplitHighlightToken(tokenMatch[0])) {
    return { ready: ansiReady, carry: ansiCarry };
  }
  const tokenStart = ansiReady.length - tokenMatch[0].length;
  return { ready: ansiReady.slice(0, tokenStart), carry: ansiReady.slice(tokenStart) + ansiCarry };
}

function writeToTerminal(session: Session, data: string) {
  // A console in hex view shows what arrived as bytes, not as text.
  if (session.mode === 'serial' && session.serial?.hex) {
    session.term!.write(hexDump(data, session.serial.hexOffset));
    session.serial.hexOffset += data.length;
    markActivity(session);
    return;
  }
  const combined = highlightEnabled ? session.highlightCarry + data : data;
  const chunk = highlightEnabled ? splitHighlightChunk(combined) : { ready: combined, carry: '' };
  session.highlightCarry = chunk.carry;
  session.term!.write(applyOutputHighlighting(chunk.ready));
  markActivity(session);
  if (appSettings.sessionLogDirectory && session.backendId) {
    App.AppendSessionLog(appSettings.sessionLogDirectory, session.backendId, session.label, data).catch((err) => {
      console.error('Session log append failed', err);
    });
  }
}

// --- Disconnected-session panel (SPE-59) ---
// Mirrors MobaXterm's disconnect UI (see design-reference comment on the
// Linear ticket): the failure message and a divider are written into the
// terminal's own scrollback, real content that scrolls, copies, and saves
// like everything else, and a small non-modal panel with Reconnect /
// Save Output / Close Tab is anchored to the bottom of the pane. R / S /
// Enter work as shortcuts while the panel is open, matching MobaXterm's
// keyboard-driven flow.

function terminalTextContent(term: Terminal): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

// SPE-124: saving a pane's output stops being something only a dead
// session can do. This was written for the SPE-59 disconnect panel and
// reachable nowhere else, so the feature effectively didn't exist
// while a session was still worth reading. It always asked where to
// put the file (App.SaveTextFile opens the native Save dialog); what
// it lacked was a way in, and any word about what it did.
async function saveSessionOutput(session: Session) {
  if (!session.term) {
    flashStatus('Nothing to save: this pane has no terminal.', true);
    return;
  }
  const content = terminalTextContent(session.term);
  if (!content.trim()) {
    flashStatus('Nothing to save: this terminal is empty.', true);
    return;
  }
  // Local time, not toISOString's UTC: this string's whole job is to
  // match the clock on the wall of whoever reads the filename later.
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  // Timestamped because saving the same session twice in an afternoon
  // is the normal case, and the default name is the only thing between
  // that and quietly overwriting the first file.
  const defaultName = `${session.label.replace(/[^a-zA-Z0-9._@-]+/g, '_')}-${stamp}.log`;
  try {
    // '' means the dialog was cancelled, which needs no announcement:
    // they just decided not to save.
    const savedTo = await App.SaveTextFile(defaultName, content);
    if (savedTo) flashStatus(`Saved terminal output to ${savedTo}`);
  } catch (err) {
    flashStatus(`Save failed: ${err}`, true);
  }
}

function clearDisconnectPanel(session: Session) {
  session.stopped = false;
  session.overlay?.remove();
  session.overlay = null;
}

async function reconnectSession(session: Session) {
  if (!session.reconnect) return;
  clearDisconnectPanel(session);
  await session.reconnect();
}

// Manual "Disconnect" (Terminal menu): closes the underlying session but
// keeps the tab open, showing the same SPE-59 panel a real drop would.
// Useful both as a real feature (deliberately kill a session without
// losing the tab/scrollback) and for testing the panel without having
// to pull a cable every time. Reuses CloseSSH/CloseSerial, which mark
// the close as deliberate on the backend (no ssh:closed/serial:closed
// event fires), so the panel is shown here on the frontend side instead.
async function disconnectSession(session: Session) {
  if (session.stopped) return;
  if (session.mode === 'ssh' && session.backendId) {
    await App.CloseSSH(session.backendId);
  } else if (session.mode === 'serial' && session.backendId) {
    await App.CloseSerial(session.backendId);
  } else if (session.mode === 'rdp' && session.backendId) {
    await App.CloseRDP(session.backendId);
    markRDPEnded(session, 'Disconnected.');
    return;
  } else if (session.mode === 'vnc' && session.backendId) {
    await App.CloseVNC(session.backendId);
    markVNCEnded(session, 'Disconnected.');
    return;
  } else {
    return; // nothing live to disconnect (pending or local shell sessions)
  }
  showDisconnectPanel(session, 'Disconnected.');
}

// tone 'info' is the same panel for a session that has not connected
// yet rather than one that stopped: a tab reopened from the last
// launch, waiting for its password or for R.
function showDisconnectPanel(session: Session, message: string, tone: 'error' | 'info' = 'error') {
  if (!session.term || !session.container) return;
  session.stopped = true;
  session.status = 'disconnected';
  renderTabBar();

  const term = session.term;
  const cols = term.cols || 80;
  const divider = '-'.repeat(cols);
  // Inline message + divider, written as real terminal content so it
  // scrolls, copies, and saves like everything else in the session. Red
  // for a drop, dim for a session that simply has not started.
  term.write(`\r\n\x1b[${tone === 'error' ? '31' : '90'}m${message}\x1b[0m\r\n`);
  term.write(`\x1b[36m${divider}\x1b[0m\r\n`);

  session.overlay?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'disconnect-panel' + (tone === 'info' ? ' info' : '');

  const title = document.createElement('div');
  title.className = 'disconnect-title';
  title.textContent = tone === 'error' ? 'Session stopped' : 'Not connected yet';
  overlay.appendChild(title);

  const ownerTab = tabs.get(session.ownerTabId)!;
  const actions: { key: string; label: string; run: () => void; enabled: boolean }[] = [
    { key: 'Enter', label: 'exit pane', run: () => closePane(ownerTab, paneIndexOf(ownerTab, session)), enabled: true },
    { key: 'R', label: tone === 'error' ? 'restart session' : 'connect', run: () => { reconnectSession(session); }, enabled: !!session.reconnect },
    { key: 'S', label: 'save terminal output to file', run: () => { saveSessionOutput(session); }, enabled: true },
  ];

  for (const action of actions) {
    if (!action.enabled) continue;
    const row = document.createElement('div');
    row.className = 'disconnect-action';
    const key = document.createElement('span');
    key.className = 'disconnect-key';
    key.textContent = action.key;
    row.appendChild(key);
    const label = document.createElement('span');
    label.textContent = `to ${action.label}`;
    row.appendChild(label);
    row.onclick = action.run;
    overlay.appendChild(row);
  }

  // Anchored to the term host (position:relative), same reasoning as
  // the custom scrollbar track above, the outer pane wrapper also
  // contains the header now.
  const termHost = termFrameOf(session) ?? session.container;
  termHost.appendChild(overlay);
  session.overlay = overlay;
}

function sessionMatchesQuery(s: SessionProfile, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  if (s.name.toLowerCase().includes(q)) return true;
  if (s.host && s.host.toLowerCase().includes(q)) return true;
  if (s.serialPort && s.serialPort.toLowerCase().includes(q)) return true;
  if (s.tags && s.tags.some((t) => t.toLowerCase().includes(q))) return true;
  return false;
}

async function createNewFolder() {
  const name = prompt('Folder name:');
  if (!name) return;
  await App.SaveGroup({ id: '', name, parentId: '' });
  renderSessionList();
}

async function renderSessionList() {
  const [sessions, groups] = await Promise.all([App.ListSessions(), App.ListGroups()]);
  profilesById = new Map(sessions.map((s) => [s.id, s]));
  const list = document.getElementById('session-list')!;
  list.innerHTML = '';

  const live = liveSessionsByProfile();
  const query = sessionSearchQuery.trim();
  const visibleSessions = sessions.filter((s) => sessionMatchesQuery(s, query));

  const countEl = document.getElementById('sessions-count')!;
  const liveCount = sessions.filter((s) => live.has(s.id)).length;
  countEl.textContent = liveCount > 0 ? `${liveCount}/${sessions.length}` : String(sessions.length);
  countEl.title = liveCount > 0 ? `${liveCount} running of ${sessions.length} saved` : `${sessions.length} saved session(s)`;

  // While filtering, the folder tree is noise: show a flat ranked list of
  // what matched and nothing else.
  if (query) {
    if (visibleSessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'side-empty';
      empty.textContent = 'No sessions match.';
      list.appendChild(empty);
    } else {
      for (const s of visibleSessions) list.appendChild(renderSessionRow(s, 0, live, false));
    }
    renderLocalShellProfileList();
    renderFolderList();
    if (homeIsActive()) renderHomeView().catch(() => {});
    return;
  }

  if (sessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'side-empty';
    empty.textContent = 'No saved sessions yet.';
    list.appendChild(empty);
  }

  // Pinned first, then running. Pinned answers "the things I always
  // need", running answers "the things I am in". Both sit above the
  // tree because both are shortcuts past it.
  const pinned = sessions.filter((s) => s.pinned);
  if (pinned.length > 0) {
    const head = document.createElement('div');
    head.className = 'side-group';
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = pinnedCollapsed ? '▸' : '▾';
    const icon = document.createElement('span');
    icon.textContent = '★';
    icon.style.cssText = 'font-size:10px;';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = 'Pinned';
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = String(pinned.length);
    head.appendChild(chev);
    head.appendChild(icon);
    head.appendChild(name);
    head.appendChild(count);
    head.onclick = () => {
      pinnedCollapsed = !pinnedCollapsed;
      localStorage.setItem('xpecter-pinned-collapsed', pinnedCollapsed ? 'on' : 'off');
      renderSessionList();
    };
    list.appendChild(head);
    if (!pinnedCollapsed) {
      for (const s of pinned) list.appendChild(renderSessionRow(s, 1, live, false));
    }
  }

  // Running sessions first, so the panel answers "what am I in right
  // now" before it answers "what could I open". Skipped entirely when
  // nothing is live, rather than showing an empty header.
  const running = sessions.filter((s) => live.has(s.id));
  if (running.length > 0) {
    const head = document.createElement('div');
    head.className = 'side-group';
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = runningCollapsed ? '▸' : '▾';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = 'Running';
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = String(running.length);
    head.appendChild(chev);
    head.appendChild(name);
    head.appendChild(count);
    head.onclick = () => {
      runningCollapsed = !runningCollapsed;
      localStorage.setItem('xpecter-running-collapsed', runningCollapsed ? 'on' : 'off');
      renderSessionList();
    };
    list.appendChild(head);
    if (!runningCollapsed) {
      for (const s of running) list.appendChild(renderSessionRow(s, 1, live, false));
    }
  }

  const topGroups = groups.filter((g) => !g.parentId);
  for (const g of topGroups) {
    renderGroupNode(g, groups, visibleSessions, list, 0, live);
  }

  const ungrouped = visibleSessions.filter((s) => !s.groupId || !groups.some((g) => g.id === s.groupId));
  for (const s of ungrouped) {
    list.appendChild(renderSessionRow(s, 0, live));
  }

  renderLocalShellProfileList();
  renderFolderList();

  // Home shows the same session data from a different angle, so keep it
  // in step with every mutation that already funnels through here
  // (save, delete, new folder, rename).
  if (homeIsActive()) renderHomeView().catch(() => {});
}

// SPE-100: keyboard navigation over whatever the sidebar is currently
// showing, sessions and shell profiles alike, driven from the filter
// field. Same idiom as Home's quick connect so the two don't need
// separate muscle memory.
let sidebarSelected = -1;

function sidebarRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll('#sidebar .side-row')) as HTMLElement[];
}

function highlightSidebarSelection() {
  const rows = sidebarRows();
  rows.forEach((row, i) => row.classList.toggle('selected', i === sidebarSelected));
  if (sidebarSelected >= 0 && rows[sidebarSelected]) {
    rows[sidebarSelected].scrollIntoView({ block: 'nearest' });
  }
}

function moveSidebarSelection(delta: number) {
  const rows = sidebarRows();
  if (rows.length === 0) { sidebarSelected = -1; return; }
  sidebarSelected = sidebarSelected < 0
    ? (delta > 0 ? 0 : rows.length - 1)
    : (sidebarSelected + delta + rows.length) % rows.length;
  highlightSidebarSelection();
}
// --- Home view (SPE-99) ---
//
// The permanent Home tab gets its own surface instead of sharing
// #tab-landing with ordinary un-connected tabs. Almost nothing here is
// new capability: ListSessions, sessionMatchesQuery, useSession and
// launchLocalShellProfile all already existed. What was missing was a
// place to put them. Recents were computed but rendered collapsed by
// default inside a sidebar that can be hidden outright, and "quick
// connect" filtered a list rather than connecting to anything, while
// the whole terminal pane sat empty behind two centered widgets.

const HOME_RECENT_LIMIT = 8;
const HOME_QC_LIMIT = 8;

// Last-loaded session set, so quick-connect filtering is instant
// keystroke-to-keystroke instead of a Wails round trip per character.
// Refreshed by renderHomeView, which runs on every switch to Home and
// on every session mutation.
// Deliberately shorter than the session lists: this is a reminder of
// what you were editing, not a file manager.
const HOME_EDITOR_LIMIT = 5;

let homeSessions: SessionProfile[] = [];
let homeQuickQuery = '';
let homeQcActions: (() => void)[] = [];
let homeQcSelected = -1;

function homeIsActive(): boolean {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  return !!tab && tab.isHome;
}

function homeSessionIcon(s: SessionProfile): string {
  if (s.type === 'serial') return '🔌';
  if (s.type === 'rdp') return '🪟';
  if (s.type === 'vnc') return '🖥';
  if (s.deviceKind === 'switch') return '🔀';
  if (s.deviceKind === 'firewall') return '🛡️';
  return '🖥️';
}

function homeSessionSubtitle(s: SessionProfile): string {
  if (s.type === 'serial') {
    return s.serialPort ? `${s.serialPort} @ ${s.baud ?? 9600}` : 'Serial';
  }
  if (s.type === 'rdp') {
    return s.host ? `RDP ${(s.user ? `${s.user}@` : '') + rdpAddress(s)}` : 'Remote Desktop';
  }
  if (s.type === 'vnc') {
    return s.host ? `VNC ${vncAddress(s)}` : 'VNC';
  }
  if (!s.host) return 'SSH';
  const port = s.port && s.port !== 22 ? `:${s.port}` : '';
  return (s.user ? `${s.user}@` : '') + s.host + port;
}

function homeRelativeTime(iso?: string): string {
  if (!iso) return '';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 0) return 'just now';
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  return new Date(then).toLocaleDateString();
}

type QuickTarget = { user: string; host: string; port: number };

// Parses [user@]host[:port]. The bracketed [::1]:22 form is handled
// explicitly so an IPv6 literal's own colons aren't mistaken for a port
// separator. Returns null for anything that isn't plausibly a host, in
// which case the typed text stays a pure search term.
function parseQuickTarget(text: string): QuickTarget | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let user = '';
  let rest = trimmed;
  const at = trimmed.lastIndexOf('@');
  if (at >= 0) {
    user = trimmed.slice(0, at);
    rest = trimmed.slice(at + 1);
    if (!user || !/^[A-Za-z0-9._-]+$/.test(user)) return null;
  }
  if (!rest) return null;

  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 1) return null;
    const host = rest.slice(1, close);
    if (!/^[0-9A-Fa-f:.]+$/.test(host)) return null;
    const tail = rest.slice(close + 1);
    if (!tail) return { user, host, port: 22 };
    if (!tail.startsWith(':')) return null;
    const port = Number(tail.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { user, host, port };
  }

  let host = rest;
  let port = 22;
  const colon = rest.lastIndexOf(':');
  if (colon > 0) {
    const parsed = Number(rest.slice(colon + 1));
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
    port = parsed;
    host = rest.slice(0, colon);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(host)) return null;
  return { user, host, port };
}

// An ad-hoc target has no stored credentials, so this stops at the same
// picker every other unsaved SSH connection goes through rather than
// inventing a second auth path. Only the host/user/port legwork is done
// up front.
function startQuickConnect(target: QuickTarget) {
  ensurePendingTab();
  pendingPaneTarget = null;
  resetPickerView();
  // resetPickerView clears this, so it has to be set afterwards.
  pendingQuickPort = target.port === 22 ? null : target.port;

  const hostField = document.getElementById('host') as HTMLInputElement;
  const userField = document.getElementById('user') as HTMLInputElement;
  hostField.value = target.host;
  userField.value = target.user;
  setDeviceKind('host');
  setAuthMode('password');

  document.getElementById('picker-grid')!.style.display = 'none';
  document.getElementById('picker-ssh-fields')!.style.display = 'flex';
  document.getElementById('session-picker-overlay')!.classList.add('open');

  const passwordField = document.getElementById('password') as HTMLInputElement;
  passwordField.value = '';
  passwordField.focus();

  // Same OS-username default as openSessionPicker (SPE-83), for the
  // plain "host" form where no user was typed.
  if (!userField.value) {
    App.GetOSUsername().then((name) => {
      if (name && !userField.value) userField.value = name;
    }).catch(() => {});
  }
}

function homeCard(s: SessionProfile): HTMLElement {
  const card = document.createElement('div');
  card.className = 'home-card';
  card.tabIndex = 0;
  card.title = `Connect to ${s.name}`;

  const title = document.createElement('div');
  title.className = 'home-card-title';
  const icon = document.createElement('span');
  icon.textContent = homeSessionIcon(s);
  const name = document.createElement('span');
  name.textContent = s.name;
  name.style.cssText = 'overflow:hidden;text-overflow:ellipsis;';
  title.appendChild(icon);
  title.appendChild(name);

  const subtitle = document.createElement('div');
  subtitle.className = 'home-card-sub';
  const when = homeRelativeTime(s.lastUsed);
  subtitle.textContent = when
    ? `${homeSessionSubtitle(s)} · ${when}`
    : homeSessionSubtitle(s);

  card.appendChild(title);
  card.appendChild(subtitle);

  // The whole card is the hit target. The sidebar's own rows bind click
  // to their label <span> only, which leaves most of the row dead;
  // that's a bug to fix there, not a pattern to copy here.
  card.onclick = () => useSession(s);
  card.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      useSession(s);
    }
  };
  return card;
}

// One recent folder or file, styled as a saved-session row so the
// editor's half of Home doesn't look like a different product.
function homeEditorRow(glyph: string, path: string, kind: string, run: () => void): HTMLElement {
  const row = document.createElement('div');
  row.className = 'home-saved-row';
  row.tabIndex = 0;
  row.title = path;
  const name = document.createElement('span');
  name.textContent = `${glyph} ${baseName(path)}`;
  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = kind === 'folder' ? dirName(path) : `${dirName(path)} · file`;
  row.append(name, sub);
  row.onclick = run;
  row.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    run();
  };
  return row;
}

function homeSavedRow(s: SessionProfile): HTMLElement {
  const row = document.createElement('div');
  row.className = 'home-saved-row';
  row.tabIndex = 0;
  row.title = `Connect to ${s.name}`;

  const icon = document.createElement('span');
  icon.textContent = homeSessionIcon(s);
  const name = document.createElement('span');
  name.textContent = s.name;
  name.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  const subtitle = document.createElement('span');
  subtitle.className = 'sub';
  subtitle.textContent = homeSessionSubtitle(s);

  row.appendChild(icon);
  row.appendChild(name);
  row.appendChild(subtitle);

  row.onclick = () => useSession(s);
  row.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      useSession(s);
    }
  };
  return row;
}

// Reads the live `shortcuts` map rather than DEFAULT_SHORTCUTS, so a
// rebound key (they're user-editable as of b73c808) shows its real
// binding here instead of a stale default.
function renderHomeHints() {
  const hints = document.getElementById('home-hints')!;
  hints.innerHTML = '';
  const entries: [string, string][] = [
    ['Enter', 'connect the highlighted result'],
    [formatShortcut(shortcuts.sidebar), 'toggle the sidebar'],
    [formatShortcut(shortcuts.splitVertical), 'split vertically'],
    [formatShortcut(shortcuts.splitHorizontal), 'split horizontally'],
    [formatShortcut(shortcuts.closePane), 'close the focused pane'],
  ];
  for (const [keys, description] of entries) {
    const item = document.createElement('span');
    const key = document.createElement('kbd');
    key.textContent = keys;
    item.appendChild(key);
    item.appendChild(document.createTextNode(' ' + description));
    hints.appendChild(item);
  }
}

function highlightHomeQcSelection() {
  const rows = document.querySelectorAll('#home-qc-results .home-qc-row');
  rows.forEach((row, i) => row.classList.toggle('selected', i === homeQcSelected));
}

// Clears the field before acting: connecting switches away from Home,
// and coming back to a stale query with its results still open reads as
// the app having lost track of what you did.
function runHomeQcAction(action: () => void) {
  const input = document.getElementById('home-quick-connect') as HTMLInputElement;
  input.value = '';
  homeQuickQuery = '';
  homeQcSelected = -1;
  renderHomeQuickResults();
  action();
}

function renderHomeQuickResults() {
  const box = document.getElementById('home-qc-results')!;
  box.innerHTML = '';
  homeQcActions = [];

  const query = homeQuickQuery.trim();
  if (!query) {
    box.classList.remove('open');
    homeQcSelected = -1;
    return;
  }

  const matches = homeSessions
    .filter((s) => sessionMatchesQuery(s, query))
    .slice(0, HOME_QC_LIMIT);

  for (const s of matches) {
    const row = document.createElement('div');
    row.className = 'home-qc-row';
    const icon = document.createElement('span');
    icon.textContent = homeSessionIcon(s);
    const name = document.createElement('span');
    name.textContent = s.name;
    const subtitle = document.createElement('span');
    subtitle.className = 'sub';
    subtitle.textContent = homeSessionSubtitle(s);
    row.appendChild(icon);
    row.appendChild(name);
    row.appendChild(subtitle);
    row.onclick = () => runHomeQcAction(() => useSession(s));
    homeQcActions.push(() => useSession(s));
    box.appendChild(row);
  }

  // Offered last, and suppressed when a listed saved session already
  // points at the same place, so the saved one (which carries its own
  // credentials and settings) always wins.
  const target = parseQuickTarget(query);
  const alreadySaved = target !== null && matches.some((s) =>
    (s.host ?? '').toLowerCase() === target.host.toLowerCase()
    && (s.port ?? 22) === target.port
    && (!target.user || (s.user ?? '').toLowerCase() === target.user.toLowerCase()));

  if (target && !alreadySaved) {
    const row = document.createElement('div');
    row.className = 'home-qc-row';
    const icon = document.createElement('span');
    icon.textContent = '→';
    const label = document.createElement('span');
    const shown = (target.user ? `${target.user}@` : '')
      + target.host
      + (target.port === 22 ? '' : `:${target.port}`);
    label.textContent = `Connect to ${shown}`;
    const subtitle = document.createElement('span');
    subtitle.className = 'sub';
    subtitle.textContent = 'SSH';
    row.appendChild(icon);
    row.appendChild(label);
    row.appendChild(subtitle);
    row.onclick = () => runHomeQcAction(() => startQuickConnect(target));
    homeQcActions.push(() => startQuickConnect(target));
    box.appendChild(row);
  }

  if (homeQcActions.length === 0) {
    const note = document.createElement('div');
    note.className = 'home-qc-note';
    note.textContent = 'No matching sessions.';
    box.appendChild(note);
  }

  box.classList.add('open');
  if (homeQcSelected >= homeQcActions.length) homeQcSelected = homeQcActions.length - 1;
  if (homeQcSelected < 0 && homeQcActions.length > 0) homeQcSelected = 0;
  highlightHomeQcSelection();
}

async function renderHomeView() {
  const [sessions, groups, shellProfiles] = await Promise.all([
    App.ListSessions(),
    App.ListGroups(),
    App.ListLocalShellProfiles(),
  ]);
  homeSessions = sessions;
  profilesById = new Map(sessions.map((s) => [s.id, s]));
  const groupNames = new Map(groups.map((g) => [g.id, g.name]));

  // Same ordering the sidebar's own Recent block uses, just uncollapsed
  // and given room to breathe.
  const recent = sessions
    .filter((s) => s.lastUsed)
    .sort((a, b) => (b.lastUsed! > a.lastUsed! ? 1 : -1))
    .slice(0, HOME_RECENT_LIMIT);

  // Pinned leads on Home for the same reason it leads in the sidebar:
  // recents are empty or stale on the first launch of the day, which is
  // exactly when Home has to be useful.
  const pinned = sessions.filter((s) => s.pinned);

  const hasSessions = sessions.length > 0;
  document.getElementById('home-empty')!.style.display = hasSessions ? 'none' : 'flex';
  document.getElementById('home-pinned-section')!.style.display = pinned.length > 0 ? 'block' : 'none';
  document.getElementById('home-recent-section')!.style.display = recent.length > 0 ? 'block' : 'none';
  document.getElementById('home-saved-section')!.style.display = hasSessions ? 'block' : 'none';
  document.getElementById('home-shells-section')!.style.display = shellProfiles.length > 0 ? 'block' : 'none';

  const pinnedGrid = document.getElementById('home-pinned-grid')!;
  pinnedGrid.innerHTML = '';
  for (const s of pinned) pinnedGrid.appendChild(homeCard(s));

  const recentGrid = document.getElementById('home-recent-grid')!;
  recentGrid.innerHTML = '';
  for (const s of recent) recentGrid.appendChild(homeCard(s));

  const savedList = document.getElementById('home-saved-list')!;
  savedList.innerHTML = '';
  const byGroup = new Map<string, SessionProfile[]>();
  for (const s of sessions) {
    const key = s.groupId && groupNames.has(s.groupId) ? s.groupId : '';
    const bucket = byGroup.get(key);
    if (bucket) bucket.push(s);
    else byGroup.set(key, [s]);
  }
  // Folders in the order the sidebar keeps them, the ungrouped bucket
  // last; the sessions inside each are already in their stored order,
  // which is the order they were dragged into.
  const groupIndex = new Map(groups.map((g, i) => [g.id, i]));
  const groupKeys = Array.from(byGroup.keys()).sort((a, b) => {
    if (a === b) return 0;
    if (a === '') return 1;
    if (b === '') return -1;
    return (groupIndex.get(a) ?? 0) - (groupIndex.get(b) ?? 0);
  });
  // A single ungrouped bucket needs no "Ungrouped" header to
  // distinguish it from anything.
  const showGroupHeads = !(groupKeys.length === 1 && groupKeys[0] === '');
  for (const key of groupKeys) {
    if (showGroupHeads) {
      const head = document.createElement('div');
      head.className = 'home-group-head';
      head.textContent = key ? `📁 ${groupNames.get(key)}` : 'Ungrouped';
      savedList.appendChild(head);
    }
    const inGroup = byGroup.get(key)!;
    for (const s of inGroup) savedList.appendChild(homeSavedRow(s));
  }

  // SPE-105: the editor belongs on Home for the same reason sessions
  // do. Picking up the folder or file you had open yesterday is the
  // editor's version of reopening a connection, so it reads as one row
  // list rather than a button that starts from nothing.
  const editorFolders = loadRecentFolders();
  const editorFiles = loadRecentFiles();
  const editorList = document.getElementById('home-editor-list')!;
  editorList.innerHTML = '';
  document.getElementById('home-editor-section')!.style.display =
    editorFolders.length > 0 || editorFiles.length > 0 ? 'block' : 'none';
  for (const folder of editorFolders.slice(0, HOME_EDITOR_LIMIT)) {
    editorList.appendChild(homeEditorRow('\u{1F4C1}', folder, 'folder', () => {
      void openFolder(newEditorTabPane(), folder);
    }));
  }
  for (const path of editorFiles.slice(0, HOME_EDITOR_LIMIT)) {
    editorList.appendChild(homeEditorRow('\u{1F4C4}', path, 'file', () => {
      void openLocalFile(path, newEditorTabPane());
    }));
  }

  renderHomeRestoreOffer();
  await renderHomeLayouts();

  const chips = document.getElementById('home-shell-chips')!;
  chips.innerHTML = '';
  for (const p of shellProfiles) {
    const chip = document.createElement('div');
    chip.className = 'home-chip';
    chip.tabIndex = 0;
    chip.textContent = `${localShellProfileIcon(p.icon)} ${p.name}`;
    chip.onclick = () => launchLocalShellProfile(p);
    chip.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        launchLocalShellProfile(p);
      }
    };
    chips.appendChild(chip);
  }

  // Everything below runs after the awaits above, which matters:
  // switchToTab reaches this function during module evaluation (the
  // initial Home tab), and formatShortcut reads SHORTCUT_MOD, a const
  // declared further down the file. Awaiting first pushes this past the
  // end of module evaluation, clear of the temporal dead zone.
  renderHomeHints();
  renderHomeQuickResults();

  // Only claim focus if nothing else holds it. Home re-renders on every
  // session mutation, and stealing the caret mid-typing would be worse
  // than not autofocusing at all.
  if (homeIsActive()) {
    const input = document.getElementById('home-quick-connect') as HTMLInputElement;
    const focused = document.activeElement;
    if (!focused || focused === document.body) input.focus();
  }
}

document.getElementById('home-quick-connect')!.addEventListener('input', (e) => {
  homeQuickQuery = (e.target as HTMLInputElement).value;
  homeQcSelected = 0;
  renderHomeQuickResults();
});

document.getElementById('home-quick-connect')!.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (homeQcActions.length === 0) return;
    const step = e.key === 'ArrowDown' ? 1 : homeQcActions.length - 1;
    homeQcSelected = (Math.max(homeQcSelected, 0) + step) % homeQcActions.length;
    highlightHomeQcSelection();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const action = homeQcActions[homeQcSelected];
    if (action) runHomeQcAction(action);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    (e.target as HTMLInputElement).value = '';
    homeQuickQuery = '';
    homeQcSelected = -1;
    renderHomeQuickResults();
  }
});

// Two entry points on Home: the header button, always visible, and the
// one in the empty state for a first run with nothing saved yet.
for (const id of ['home-new-session-btn', 'home-new-session-top']) {
  document.getElementById(id)!.addEventListener('click', () => {
    ensurePendingTab();
    openSessionPicker();
  });
}

// --- Host key trust modal ---

// SPE-63: masked passphrase entry, replacing window.prompt() which has
// no password mode and showed the passphrase in cleartext on-screen
// while typing. Mirrors showTrustPrompt's modal pattern below.
// SPE-65: soft warning for a group/world-readable key file, real
// OpenSSH refuses to use one outright, Xpecter warns but lets the user
// proceed, since it's their key and Xpecter didn't create the file.
// SPE-101: one builder for the dialogs that are constructed in JS
// rather than declared in index.html. Each used to hardcode its own
// dark palette (#1e1e1e panel, #ddd text, #3a3a3a border), so all three
// rendered dark-on-dark for anyone using the light theme. They share
// the same tokenised .dialog styling as every declared dialog now, and
// pick up Escape and click-outside dismissal, which only the passphrase
// prompt previously had.
type DialogAction = {
  label: string;
  kind?: 'primary' | 'secondary' | 'danger' | 'warning';
  run: () => void;
};

function buildDialog(opts: {
  title: string;
  tone?: 'warning' | 'danger';
  fill: (body: HTMLDivElement) => void;
  actions: DialogAction[];
  onDismiss: () => void;
}) {
  const overlay = document.createElement('div');
  overlay.className = 'dialog-overlay open';

  const dialog = document.createElement('div');
  dialog.className = 'dialog' + (opts.tone ? ` ${opts.tone}` : '');

  const head = document.createElement('div');
  head.className = 'dialog-head';
  const heading = document.createElement('strong');
  heading.textContent = opts.title;
  head.appendChild(heading);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  };
  const dismiss = () => {
    if (closed) return;
    close();
    opts.onDismiss();
  };
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      dismiss();
    }
  }

  const closeX = document.createElement('span');
  closeX.className = 'close';
  closeX.textContent = '✕';
  closeX.title = 'Cancel';
  closeX.onclick = dismiss;
  head.appendChild(closeX);

  const body = document.createElement('div');
  body.className = 'dialog-body';
  opts.fill(body);

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  for (const action of opts.actions) {
    const button = document.createElement('button');
    button.textContent = action.label;
    if (action.kind && action.kind !== 'primary') button.className = action.kind;
    button.onclick = () => {
      close();
      action.run();
    };
    actions.appendChild(button);
  }

  dialog.appendChild(head);
  dialog.appendChild(body);
  dialog.appendChild(actions);
  overlay.appendChild(dialog);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) dismiss();
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  return { close };
}

// Label plus value on one line, with the value in a <code> chip. Built
// with textContent throughout: these dialogs display a hostname, a key
// type and a fingerprint that all arrive from the far end of a
// connection that has not been verified yet, and the trust prompt used
// to interpolate them straight into innerHTML. A hostile server could
// put markup in there and dress up the very dialog asking whether to
// trust it.
function dialogField(body: HTMLDivElement, label: string, value: string) {
  const line = document.createElement('p');
  const strong = document.createElement('strong');
  strong.textContent = `${label}: `;
  const code = document.createElement('code');
  code.textContent = value;
  line.appendChild(strong);
  line.appendChild(code);
  body.appendChild(line);
}

function dialogText(body: HTMLDivElement, text: string, tone?: 'warn' | 'danger') {
  const para = document.createElement('p');
  if (tone) para.className = tone;
  para.textContent = text;
  body.appendChild(para);
}

// SPE-63: masked passphrase entry, replacing window.prompt() which has
// no password mode and showed the passphrase in cleartext on-screen
// while typing.
// SPE-65: soft warning for a group/world-readable key file, real
// OpenSSH refuses to use one outright, Xpecter warns but lets the user
// proceed, since it's their key and Xpecter didn't create the file.
function showKeyPermWarning(opts: { path: string; mode: string; onProceed: () => void; onCancel: () => void }) {
  buildDialog({
    title: 'Key file permissions are too open',
    tone: 'warning',
    onDismiss: opts.onCancel,
    fill: (body) => {
      dialogField(body, 'Path', opts.path);
      dialogField(body, 'Mode', opts.mode);
      dialogText(body, `This private key is readable by other users on this system. OpenSSH itself would refuse to use a key like this. You can proceed anyway, but consider running chmod 600 on ${opts.path}.`);
    },
    actions: [
      { label: 'Cancel', kind: 'secondary', run: opts.onCancel },
      { label: 'Use it anyway', kind: 'warning', run: opts.onProceed },
    ],
  });
}

function showPassphrasePrompt(opts: { onSubmit: (passphrase: string) => void; onCancel: () => void }) {
  const input = document.createElement('input');
  input.type = 'password';
  input.placeholder = 'passphrase';
  input.style.cssText = 'width:100%;box-sizing:border-box;';

  const dialog = buildDialog({
    title: 'Encrypted key',
    onDismiss: opts.onCancel,
    fill: (body) => {
      dialogText(body, 'This private key is encrypted. Enter its passphrase to continue.');
      body.appendChild(input);
    },
    actions: [
      { label: 'Cancel', kind: 'secondary', run: opts.onCancel },
      { label: 'Continue', run: () => opts.onSubmit(input.value) },
    ],
  });

  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const passphrase = input.value;
    dialog.close();
    opts.onSubmit(passphrase);
  });
  input.focus();
}

function showTrustPrompt(opts: {
  host: string; fingerprint: string; keyType: string; changed: boolean;
  onAccept: () => void; onReject: () => void;
}) {
  buildDialog({
    title: opts.changed
      ? 'Host key has CHANGED — possible security risk'
      : 'Unknown host — verify before connecting',
    tone: opts.changed ? 'danger' : undefined,
    onDismiss: opts.onReject,
    fill: (body) => {
      dialogField(body, 'Host', opts.host);
      dialogField(body, 'Key type', opts.keyType);
      dialogField(body, 'Fingerprint', opts.fingerprint);
      if (opts.changed) {
        dialogText(body, 'This host previously presented a different key. This could mean the server was reinstalled — or that your connection is being intercepted. Only proceed if you are certain.', 'danger');
      } else {
        dialogText(body, 'Verify this fingerprint matches what the server administrator provided before trusting it.');
      }
    },
    actions: [
      { label: 'Cancel', kind: 'secondary', run: opts.onReject },
      opts.changed
        ? { label: 'I understand the risk — trust anyway', kind: 'danger' as const, run: opts.onAccept }
        : { label: 'Trust and connect', run: opts.onAccept },
    ],
  });
}

function showConnectError(message: string) {
  // The picker's own error line is only any use while the picker is
  // open. A saved session launched from the sidebar, or a "duplicate
  // this session" from the split menu, has no picker up, and its
  // failure used to be written into a hidden container where nobody
  // could see it.
  if (!document.getElementById('session-picker-overlay')!.classList.contains('open')) {
    flashStatus(message, true);
    return;
  }

  let el = document.getElementById('connect-error');

  if (!el) {

    el = document.createElement('div');

    el.id = 'connect-error';

    el.style.cssText = 'width:100%;color:var(--danger);font-size:12px;padding:2px 0;';

    document.getElementById('picker-ssh-fields')!.appendChild(el);

  }

  el.textContent = message;

}

function clearConnectError() {
  document.getElementById('connect-error')?.remove();
}

// --- Connect flow (targets the currently active pending tab) ---

// wireSSHEvents attaches the data/close listeners for a live SSH session
// and (re)installs the tab's reconnect closure, used both on first
// connect and after SPE-59's "R to restart session" action.
function wireSSHEvents(session: Session, sessionId: string, req: ConnectRequest) {
  session.origin = sshOrigin(session, req);
  runtime.EventsOn('ssh:data:' + sessionId, (data: unknown) => writeToTerminal(session, data as string));
  // Something the backend has to say about this session that is not
  // output: agent forwarding refused, a saved forward that did not start.
  runtime.EventsOn('ssh:notice:' + sessionId, (message: unknown) => {
    session.term?.write(`\r\n\x1b[90m${String(message)}\x1b[0m\r\n`);
  });
  runtime.EventsOn('ssh:closed:' + sessionId, (payload: unknown) => {
    // The backend closed this session's forwards along with it; the
    // manager's list follows, rather than showing them as active.
    void stopForwardsForSession(sessionId);
    showDisconnectPanel(session, (payload as SessionClosedEvent).message);
  });
  session.reconnect = () => reconnectSSH(session, req);
}

// The tab or pane a connect was aimed at, if it is still there. A
// connect takes seconds and the tab can be closed in the meantime;
// landing the result in it then threw on a deleted tab and left an
// authenticated session on the backend that nothing could ever close.
function connectTargetStillOpen(target: Session, ownerTab: Tab): boolean {
  if (tabs.get(ownerTab.id) !== ownerTab) return false;
  return target === ownerTab || ownerTab.extraPanes.includes(target);
}

// A connect that will not be retried: the backend said no, or the
// person cancelled the modal. The one-shot flag a saved session sets on
// its way in is cleared here rather than being left for the next ad-hoc
// connect to trip over.
function abandonConnect(target: Session) {
  target.status = 'disconnected';
  skipSavePrompt = false;
  renderTabBar();
}

// What a successful connect owes the saved session it came from: the
// password remembered, in memory for this run and in the keychain when
// the box was ticked, and the tab named after the session rather than
// user@host. Done here, at the point of success, because the picker's
// Connect handler used to do it after connectActiveTab returned, which
// is also where a trust or passphrase modal returns to. A new host's
// first connection always hits the trust prompt, so for every new saved
// session the "remember" tick was ignored and the label lost.
function settleSavedSessionConnect(target: Session, req: ConnectRequest) {
  if (req.password) {
    passwordCache.set(passwordCacheKey(req.host, req.port, req.user), req.password);
    const remember = document.getElementById('remember-password') as HTMLInputElement;
    if (remember.checked && appSettings.passwordStoreEnabled && pendingSessionId) {
      App.SetSessionPassword(pendingSessionId, req.password).catch((err) => flashStatus(`Could not save password: ${err}`, true));
    }
  }
  if (pendingSessionName) target.label = pendingSessionName;
  pendingSessionName = null;
  pendingSessionId = null;
}

// reconnectSSH re-runs Connect() on an already-live tab (as opposed to
// connectActiveTab, which targets a fresh pending tab and creates a new
// terminal). Reuses the existing terminal/container so scrollback from
// the dead session, including the disconnect message, stays visible.
// SPE-99: shown after a successful connect/reconnect that only worked
// via the automatic legacy-algorithm fallback. Not something the
// person requested or predicted in advance, an honest one-time notice
// so "connected automatically" never means "silently weaker security
// without you knowing."
function notifyLegacyCompat(host: string) {
  alert(`Connected to ${host} using legacy compatibility mode: this device only supports older SSH algorithms, so this connection uses reduced security compared to Xpecter's normal defaults.`);
}

// What the workspace remembers about an SSH session: the request less
// its password and passphrase.
function sshOrigin(session: Session, req: ConnectRequest): PaneSpec {
  return {
    kind: 'ssh',
    label: session.label,
    host: req.host,
    port: req.port,
    user: req.user,
    keyPath: req.keyPath || undefined,
    useAgent: req.useAgent || undefined,
    internalAgent: req.internalAgent || undefined,
    forwardAgent: req.forwardAgent || undefined,
    x11: req.x11 || undefined,
    jumpHost: req.jumpHost || undefined,
    terminalSpeed: req.terminalSpeed || undefined,
    sessionProfileId: session.sessionProfileId,
  };
}

async function reconnectSSH(session: Session, req: ConnectRequest, banner = 'Reconnected.'): Promise<void> {
  session.status = 'connecting';
  renderTabBar();
  const staleId = session.backendId;
  if (staleId) {
    // The listeners of the connection that died. Each restart used to
    // register a fresh pair beside the old ones, which stayed for the
    // life of the app holding this session and its terminal. The
    // backend closed the old id's forwards when it went; the manager's
    // list is caught up here.
    runtime.EventsOff('ssh:data:' + staleId, 'ssh:closed:' + staleId, 'ssh:notice:' + staleId);
    await stopForwardsForSession(staleId);
  }

  let result;
  try {
    result = await App.Connect(req);
  } catch (err) {
    showDisconnectPanel(session, String(err));
    return;
  }

  const ownerTab = tabs.get(session.ownerTabId);
  if (!ownerTab || !connectTargetStillOpen(session, ownerTab)) {
    // The pane was closed while the reconnect was in flight.
    if (result.sessionId) App.CloseSSH(result.sessionId).catch(() => {});
    return;
  }

  if (result.needsPassphrase) {
    showPassphrasePrompt({
      onSubmit: (passphrase) => { reconnectSSH(session, { ...req, passphrase }, banner); },
      onCancel: () => showDisconnectPanel(session, 'Reconnect cancelled.'),
    });
    return;
  }

  if (result.needsKeyPermConfirm) {
    showKeyPermWarning({
      path: result.keyPermPath!, mode: result.keyPermMode!,
      onProceed: () => { reconnectSSH(session, { ...req, ignoreKeyPermWarning: true }, banner); },
      onCancel: () => showDisconnectPanel(session, 'Reconnect cancelled.'),
    });
    return;
  }

  if (result.needsTrust) {
    showTrustPrompt({
      host: result.host!, fingerprint: result.fingerprint!, keyType: result.keyType!, changed: !!result.changed,
      onAccept: async () => {
        if (result.changed) await App.TrustHostDespiteChange(result.host!);
        else await App.TrustHost(result.host!);
        await reconnectSSH(session, req, banner);
      },
      onReject: () => showDisconnectPanel(session, 'Reconnect cancelled.'),
    });
    return;
  }

  if (result.sessionId) {
    session.backendId = result.sessionId;
    session.status = 'connected';
    renderTabBar();
    session.term!.write(`\r\n\x1b[32m${banner}\x1b[0m\r\n`);
    wireSSHEvents(session, result.sessionId, req);
    // SPE-126: the easy case, the terminal this session is going back
    // into has been on screen all along, so its size is exact.
    const size = await measuredFit(session);
    try {
      await App.StartShellSSH(result.sessionId, size?.cols ?? 0, size?.rows ?? 0, !!req.x11);
    } catch (err) {
      showDisconnectPanel(session, String(err));
      return;
    }
    void startSavedForwards(session);
    if (result.legacyCompat) notifyLegacyCompat(req.host);
  }
}

// SPE-92: connects into pendingPaneTarget if the New Session picker was
// opened via openSplitPanePicker (targets a specific split pane),
// otherwise into the active tab's own primary session, exactly as
// before this feature existed. Everything else (password cache,
// passphrase/trust/key-perm prompts, save-session prompt) is unchanged.
async function connectActiveTab(req: ConnectRequest) {
  const target: Session = pendingPaneTarget ?? tabs.get(activeTabId!)!;
  // SPE-128: one dial at a time per Session. The retry paths inside
  // runConnect (passphrase, key permissions, host trust) deliberately
  // re-enter through here, and still can: each of them returns out of
  // runConnect first, clearing the flag, and only then does the modal's
  // callback fire.
  if (target.connecting) return;
  target.connecting = true;
  setConnectButtonBusy(true);
  try {
    await runConnect(req);
  } finally {
    target.connecting = false;
    setConnectButtonBusy(false);
  }
}

// SPE-128: the picker's Connect button is dead space for the several
// seconds a connect takes, which is exactly what invites the second
// click the guard above now has to swallow. Say what it's doing.
function setConnectButtonBusy(busy: boolean) {
  const btn = document.getElementById('connect') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = busy;
  btn.textContent = busy ? 'Connecting...' : 'Connect';
}

async function runConnect(req: ConnectRequest) {
  const ownerTab = tabs.get(activeTabId!)!;
  const target: Session = pendingPaneTarget ?? ownerTab;
  target.status = 'connecting';
  target.label = `${req.user}@${req.host}`;
  renderTabBar();
  clearConnectError();

  let result;
  try {
    result = await App.Connect(req);
  } catch (err) {
    abandonConnect(target);
    showConnectError(String(err));
    return;
  }

  if (!connectTargetStillOpen(target, ownerTab)) {
    // The tab was closed while the connect was in flight. The session
    // the backend just opened has nothing to belong to.
    if (result.sessionId) App.CloseSSH(result.sessionId).catch(() => {});
    skipSavePrompt = false;
    return;
  }

  if (result.needsPassphrase) {
    showPassphrasePrompt({
      onSubmit: (passphrase) => { connectActiveTab({ ...req, passphrase }); },
      onCancel: () => abandonConnect(target),
    });
    return;
  }

  if (result.needsKeyPermConfirm) {
    showKeyPermWarning({
      path: result.keyPermPath!, mode: result.keyPermMode!,
      onProceed: () => { connectActiveTab({ ...req, ignoreKeyPermWarning: true }); },
      onCancel: () => abandonConnect(target),
    });
    return;
  }

  if (result.needsTrust) {
    showTrustPrompt({
      host: result.host!, fingerprint: result.fingerprint!, keyType: result.keyType!, changed: !!result.changed,
      onAccept: async () => {
        if (result.changed) await App.TrustHostDespiteChange(result.host!);
        else await App.TrustHost(result.host!);
        await connectActiveTab(req);
      },
      onReject: () => abandonConnect(target),
    });
    return;
  }

  if (result.sessionId) {
    target.mode = 'ssh';
    target.status = 'connected';
    // SPE-126: backendId deliberately stays null until the shell is
    // actually open, a few lines down. It is the flag the rest of the
    // app reads as "this session is ready to be used", and switchToTab
    // acts on it immediately: it asks the file browser to list the
    // remote directory, which opens an SFTP channel on this very
    // connection. A Cisco switch allows one session channel at a time,
    // so that SFTP request took the only slot and the shell that
    // followed was refused with "ssh: rejected: resource shortage" -
    // every switch, first connect, every time, cleared by pressing R
    // because a reconnect doesn't switch tabs and so never raced.
    // Starting the shell inside Connect used to hide this by opening
    // the shell channel before the frontend knew the id at all.
    createTerminalForSession(target, ownerTab);
    wireSSHEvents(target, result.sessionId, req);
    settleSavedSessionConnect(target, req);
    // SPE-104: a second, independent connection to the same target for
    // the split menu's "Duplicate this session". Deliberately re-runs
    // Connect rather than opening another channel on this session, so
    // one dying doesn't take the other down with it.
    target.duplicate = async (pane) => {
      const previous = pendingPaneTarget;
      pendingPaneTarget = pane;
      skipSavePrompt = true;
      try {
        await connectActiveTab(req);
      } finally {
        pendingPaneTarget = previous;
      }
    };
    if (result.connectDurationMs) {
      target.term?.write(`\r\n\x1b[90mSSH connected in ${result.connectDurationMs} ms.\x1b[0m\r\n`);
    }
    // SPE-126: switch first, start the shell second. fit() can only
    // measure a pane that is actually on screen, and the PTY the remote
    // formats its output to is sized from that measurement, so the tab
    // has to be visible before the shell exists. Nothing is lost in the
    // meantime: wireSSHEvents above is already listening.
    switchToTab(ownerTab.id);
    closeSessionPicker();
    // 0 rather than a guess when the pane could not be measured: the
    // backend falls back to its own default instead of being told
    // something untrue.
    const size = await measuredFit(target);
    try {
      await App.StartShellSSH(result.sessionId, size?.cols ?? 0, size?.rows ?? 0, !!req.x11);
    } catch (err) {
      // Set even on failure: the session exists on the backend and
      // closing the tab has to be able to close it.
      target.backendId = result.sessionId;
      showDisconnectPanel(target, String(err));
      return;
    }
    // The shell has the channel it needs. Everything else that shares
    // this connection, the file browser included, can go now.
    target.backendId = result.sessionId;
    if (target === focusedSession(ownerTab)) refreshFileList('.', result.sessionId);
    void startSavedForwards(target);
    if (result.legacyCompat) notifyLegacyCompat(req.host);

    if (!skipSavePrompt) {
      const name = `${req.user}@${req.host}`;
      if (confirm(`Save this session as "${name}"?`)) {
        await App.SaveSession({ id: '', name, host: req.host, port: req.port, user: req.user, keyPath: req.keyPath, useAgent: req.useAgent, internalAgent: req.internalAgent, forwardAgent: req.forwardAgent, x11: req.x11, jumpHost: req.jumpHost, terminalSpeed: req.terminalSpeed, deviceKind: currentDeviceKind() });
        renderSessionList();
      }
    }
    skipSavePrompt = false;
  }
}

document.getElementById('connect')!.addEventListener('click', async () => {
  const host = (document.getElementById('host') as HTMLInputElement).value;
  const user = (document.getElementById('user') as HTMLInputElement).value;
  const authMode = (document.querySelector('input[name="authmode"]:checked') as HTMLInputElement).value;
  // 22 unless Home's quick connect parsed an explicit port out of a
  // host:port entry (SPE-99).
  const port = pendingQuickPort ?? 22;

  // Jump host and terminal speed apply to both auth modes, so they are
  // read once here. Empty/Default collapse to undefined, keeping the
  // request and the saved profile clean for the common direct case.
  const jumpHost = (document.getElementById('ssh-jumphost') as HTMLInputElement).value.trim() || undefined;
  const terminalSpeed = Number((document.getElementById('ssh-termspeed') as HTMLSelectElement).value) || undefined;

  let req: ConnectRequest;
  if (authMode === 'key') {
    const keyPath = (document.getElementById('keyPath') as HTMLInputElement).value.trim();
    const passphrase = (document.getElementById('passphrase') as HTMLInputElement).value;
    const useAgent = (document.getElementById('use-ssh-agent') as HTMLInputElement).checked;
    const internalAgent = (document.getElementById('use-internal-agent') as HTMLInputElement).checked;
    // Key mode with nothing to authenticate with used to reach the server
    // and come back as "attempted methods [none]", which says nothing
    // about what to fix.
    // The memory agent loads the key file too, so only the SSH agent
    // works without one.
    if (!keyPath && !useAgent) {
      showConnectError(internalAgent
        ? 'The Xpecter memory agent needs a key file: type its path or use Browse….'
        : 'Choose a key file (type its path or use Browse…), or tick "Use SSH agent".');
      return;
    }
    const forwardAgent = useAgent && (document.getElementById('forward-agent') as HTMLInputElement).checked;
    const x11 = (document.getElementById('x11-toggle') as HTMLInputElement).checked;
    req = { host, port, user, keyPath, passphrase, useAgent, internalAgent, forwardAgent, x11, jumpHost, terminalSpeed };
  } else {
    const password = (document.getElementById('password') as HTMLInputElement).value;
    req = { host, port, user, password, jumpHost, terminalSpeed };
  }

  // Everything that follows a successful connect (closing the picker,
  // remembering the password, naming the tab after its saved session)
  // happens inside runConnect, at the point success is actually known.
  // It used to happen here, after connectActiveTab returned, which is
  // also where it returns to when a passphrase, trust or key-permission
  // modal takes over; the picker was yanked shut mid-flow, and later the
  // password and label were dropped whenever a modal had interrupted.
  await connectActiveTab(req);
});

// SPE-31: pre-1809 Windows (and any other local-shell startup failure)
// must show a clear error, not fail silently. Previously this had no
// error handling at all, a rejected StartLocalTerminal() call (e.g.
// ConPty's ErrConPtyUnsupported on old Windows) left the tab stuck in
// 'pending' forever with zero feedback, not a crash, but just as
// confusing for a first impression. Creates the terminal container up
// front so there's always somewhere to show the message, reuses the
// same disconnect panel SPE-59 built rather than a separate error UI.
// onReady, when given, is called once the shell has produced its first
// output. That is the only signal a PTY offers that anything is
// listening on the other end: there is no "prompt drawn" event to wait
// for, and writing at the moment of spawn races the shell's own
// initialisation, which on PowerShell includes clearing the line it
// would have been typed on. Used by the editor's Run button.
async function startLocalShellInActiveTab(shell: string, label: string, dir = '', onReady?: (session: Session) => void) {
  const ownerTab = tabs.get(activeTabId!)!;
  const target: Session = pendingPaneTarget ?? ownerTab;
  target.label = label;
  target.mode = 'local';
  createTerminalForSession(target, ownerTab);
  switchToTab(ownerTab.id);

  // Measured before the shell is spawned so the PTY is born the right
  // width. Without this the shell comes up at ConPTY's 80-column
  // default while the terminal draws TERMINAL_COLS, and lays every
  // redraw out against a width the screen doesn't have: a long or
  // multi-line command wraps where the shell thinks column 80 is and
  // overwrites its own prompt. Null when the pane isn't measurable yet,
  // which the backend answers with its own sensible default rather than
  // the library's.
  const initial = await measuredFit(target);

  let id: string;
  try {
    id = await App.StartLocalTerminal(shell, dir, initial?.cols ?? 0, initial?.rows ?? 0);
  } catch (err) {
    showDisconnectPanel(target, String(err));
    return;
  }

  target.backendId = id;
  target.status = 'connected';
  target.origin = { kind: 'local', label, shell, dir };
  // syncSessionSize is what normally tells a backend its size, but every
  // earlier call this session made returned at the !backendId guard
  // above, because the id only exists now. Without this a local shell
  // kept whatever size it was spawned at until an unrelated tab switch
  // or window resize happened to correct it.
  syncSessionSize(target);
  // SPE-104: same shell, same starting directory, its own process.
  target.duplicate = async (pane) => {
    const previous = pendingPaneTarget;
    pendingPaneTarget = pane;
    try {
      await startLocalShellInActiveTab(shell, label, dir);
    } finally {
      pendingPaneTarget = previous;
    }
  };
  renderTabBar();
  let greeted = false;
  runtime.EventsOn('local:data:' + id, (data: unknown) => {
    writeToTerminal(target, data as string);
    if (greeted || !onReady) return;
    greeted = true;
    // A beat after the first write, not on it: a prompt usually arrives
    // in more than one chunk, and typing between two of them lands in
    // the middle of the line the shell is still drawing.
    setTimeout(() => onReady(target), 250);
  });
}

async function newLocalShellTab(shell: string, label: string, dir = '', onReady?: (session: Session) => void) {
  // SPE-92: always targets the fresh tab just created here, not a
  // pendingPaneTarget left over from an earlier split (this entry
  // point doesn't go through the session picker, the one place that
  // normally resets it).
  pendingPaneTarget = null;
  const tab = createPendingTab();
  switchToTab(tab.id);
  await startLocalShellInActiveTab(shell, label, dir, onReady);
}

async function newMoshSession() {
  const target = prompt('Mosh target (user@host):');
  if (!target?.trim()) return;
  const normalized = target.trim();
  await newLocalShellTab(`mosh ${normalized}`, `Mosh ${normalized}`);
}

async function newTelnetSession() {
  const host = prompt('Telnet host:');
  if (!host?.trim()) return;
  const port = Number(prompt('Telnet port:', '23'));
  if (!port) return;
  await newLocalShellTab(`telnet ${host.trim()} ${port}`, `Telnet ${host.trim()}`);
}

async function newLocalForward() {
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  const session = tab ? focusedSession(tab) : null;
  if (!session || session.mode !== 'ssh' || !session.backendId) {
    alert('Open an SSH session before creating a port forward.');
    return;
  }
  const localPort = Number(prompt('Local port:'));
  const remoteHost = prompt('Remote host (from the SSH server):', '127.0.0.1');
  const remotePort = Number(prompt('Remote port:'));
  if (!localPort || !remoteHost || !remotePort) return;
  try {
    const id = await App.StartLocalForward(session.backendId, localPort, remoteHost, remotePort);
    // Listed with the manager's own, so it can be seen and stopped there
    // and goes when its session does. A forward made here used to be
    // tracked by nothing, and its port stayed bound until the app quit.
    activeForwards.push({ id, kind: 'local', sessionBackendId: session.backendId, sessionLabel: session.label, localPort, remoteHost, remotePort });
    flashStatus(`Forwarding localhost:${localPort} → ${remoteHost}:${remotePort} via ${session.label}`);
  } catch (err) {
    alert(`Could not start port forward: ${err}`);
  }
}

// SPE: lets a local shell start somewhere other than Xpecter's own
// working directory. A native folder picker rather than a free-text
// path field, avoids typos and matches the existing SelectKeyFile/
// SelectAnyFile pattern. Cancelling the picker just skips launching,
// rather than falling back to the default silently, the person asked
// for a specific directory and getting a different one without any
// signal would be more confusing than nothing happening.
async function newLocalShellInDirectory() {
  const dir = await App.SelectDirectory();
  if (!dir) return;
  const label = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
  await newLocalShellTab('', label, dir);
}

// wireSerialEvents mirrors wireSSHEvents for serial console sessions,
// the direct-hardware-console analogue of a dropped SSH session (SPE-59).
function wireSerialEvents(session: Session, id: string, portName: string, baud: number) {
  runtime.EventsOn('serial:data:' + id, (data: unknown) => writeToTerminal(session, data as string));
  runtime.EventsOn('serial:closed:' + id, (payload: unknown) => {
    showDisconnectPanel(session, (payload as SessionClosedEvent).message);
  });
  session.reconnect = () => reconnectSerial(session, portName, baud);
}

async function reconnectSerial(session: Session, portName: string, baud: number): Promise<void> {
  session.status = 'connecting';
  renderTabBar();
  // The dead port's listeners, or each restart stacks another pair.
  if (session.backendId) runtime.EventsOff('serial:data:' + session.backendId, 'serial:closed:' + session.backendId);
  let id: string;
  try {
    id = await App.ConnectSerial(portName, baud);
  } catch (err) {
    showDisconnectPanel(session, String(err));
    return;
  }
  session.backendId = id;
  session.status = 'connected';
  renderTabBar();
  session.term!.write('\r\n\x1b[32mReconnected.\x1b[0m\r\n');
  wireSerialEvents(session, id, portName, baud);
}

// Same bug class as the SSH connect flow above and SPE-31's local-shell
// fix: no error handling at all previously, and the picker was closed
// before this even ran, so a bad port left the user with zero feedback
// anywhere. Now shows the error via showConnectError (picker stays
// open, matching the SSH flow) rather than an unhandled rejection.
// SPE-92: targets pendingPaneTarget (a split pane) if set, otherwise
// the active tab's own primary session, same pattern as connectActiveTab.
async function connectSerialInActiveTab(portName: string, baud: number) {
  const ownerTab = tabs.get(activeTabId!)!;
  const target: Session = pendingPaneTarget ?? ownerTab;
  target.label = portName;

  // SPE-128: the same one-dial-at-a-time guard the SSH path needs, for
  // the same reason: the tab stays 'pending' for the whole open, so a
  // second click put a second serial terminal in this same pane.
  if (target.connecting) return;
  target.connecting = true;

  let id: string;
  try {
    id = await App.ConnectSerial(portName, baud);
  } catch (err) {
    target.connecting = false;
    showConnectError(String(err));
    return;
  }
  target.connecting = false;

  target.mode = 'serial';
  target.backendId = id;
  target.status = 'connected';
  target.origin = { kind: 'serial', label: portName, port: portName, baud, sessionProfileId: target.sessionProfileId };
  createTerminalForSession(target, ownerTab);
  wireSerialEvents(target, id, portName, baud);
  switchToTab(ownerTab.id);
  closeSessionPicker();

  if (!skipSerialSavePrompt) {
    if (confirm(`Save this serial session as "${portName}"?`)) {
      await App.SaveSession({ id: '', name: portName, type: 'serial', serialPort: portName, baud });
      renderSessionList();
    }
  }
  skipSerialSavePrompt = false;
}



function checkCapsLock(e: KeyboardEvent) {

  const isCapsOn = e.getModifierState && e.getModifierState('CapsLock');

  document.getElementById('caps-lock-warning')!.style.display = isCapsOn ? 'block' : 'none';

}

document.addEventListener('keydown', checkCapsLock);

document.addEventListener('keydown', (e) => {
  // Global fallback for when no terminal has focus (the "No session
  // yet" landing screen, sidebar search box, etc.), the per-terminal
  // version above only fires while an xterm instance actually has
  // focus. Same Ctrl+Shift+B, not plain Ctrl+B (tmux's prefix key).
  //
  // A keystroke a terminal already handled still bubbles up to here:
  // xterm's custom key handler returning false stops xterm, not the
  // event. Without this check every one of these fired twice from a
  // terminal, so Ctrl+Shift+B toggled the sidebar shut and open again
  // and every zoom step was two.
  if ((e.target as HTMLElement | null)?.closest?.('.xterm')) return;
  if (tabSwitchShortcut(e)) {
    e.preventDefault();
    return;
  }
  if (shortcutMatches(e, 'sidebar')) {
    e.preventDefault();
    toggleSidebar();
  }
  // SPE-77 zoom, same global-fallback reasoning.
  if (shortcutMatches(e, 'zoomIn')) {
    e.preventDefault();
    zoomBy(1);
  }
  if (shortcutMatches(e, 'zoomOut')) {
    e.preventDefault();
    zoomBy(-1);
  }
  if (shortcutMatches(e, 'resetZoom')) {
    e.preventDefault();
    applyFontSize(FONT_SIZE_DEFAULT);
  }
  if (shortcutMatches(e, 'fullscreen')) {
    e.preventDefault();
    toggleFullscreen();
  }
});

document.getElementById('font-size-select')!.addEventListener('change', (e) => {
  applyFontSize(Number((e.target as HTMLSelectElement).value));
});

document.addEventListener('keyup', checkCapsLock);

document.getElementById('password')!.addEventListener('focus', () => {

  // Chrome/WebKit don't expose getModifierState on a plain focus event,

  // so send a synthetic check on the next keydown; also immediately hide

  // any stale warning left over from before this field was focused.

  document.getElementById('caps-lock-warning')!.style.display = 'none';

});



document.getElementById('picker-ssh-fields')!.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    document.getElementById('connect')!.click();
  }
});

document.getElementById('browse-key')!.addEventListener('click', async () => {
  const path = await App.SelectKeyFile();
  if (path) (document.getElementById('keyPath') as HTMLInputElement).value = path;
});

const authRadios = document.querySelectorAll('input[name="authmode"]') as NodeListOf<HTMLInputElement>;
authRadios.forEach((radio) => {
  radio.addEventListener('change', () => {
    const isKey = radio.value === 'key' && radio.checked;
    document.getElementById('auth-password-fields')!.style.display = isKey ? 'none' : 'inline';
    document.getElementById('auth-key-fields')!.style.display = isKey ? 'inline' : 'none';
  });
});

// --- Init: start with one pending tab, or a local shell rooted at the
// launch directory (SPE-86: Windows Explorer's "Open in Xpecter") ---
// SPE-100: all three sidebar sections collapse the same way and
// remember their state, replacing the one-off Remote-files toggle that
// hand-edited its own label text.
type SidebarSection = 'sessions' | 'shells' | 'folders' | 'files';

function loadCollapsedSections(): Set<SidebarSection> {
  try {
    const parsed = JSON.parse(localStorage.getItem('xpecter-sidebar-sections') || '[]');
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

const collapsedSections = loadCollapsedSections();

function applySidebarSections() {
  document.querySelectorAll('#sidebar .side-section').forEach((el) => {
    const section = (el as HTMLElement).dataset.section as SidebarSection | undefined;
    if (!section) return;
    const isCollapsed = collapsedSections.has(section);
    el.classList.toggle('collapsed', isCollapsed);
    const chev = el.querySelector('.side-head .chev');
    if (chev) chev.textContent = isCollapsed ? '▸' : '▾';
  });
}

document.querySelectorAll('#sidebar .side-head').forEach((head) => {
  head.addEventListener('click', () => {
    const section = (head.parentElement as HTMLElement | null)?.dataset.section as SidebarSection | undefined;
    if (!section) return;
    if (collapsedSections.has(section)) collapsedSections.delete(section);
    else collapsedSections.add(section);
    localStorage.setItem('xpecter-sidebar-sections', JSON.stringify(Array.from(collapsedSections)));
    applySidebarSections();
  });
});

// Header buttons sit inside the header, which toggles the section, so
// each has to stop its click from reaching it.
function wireSidebarHeaderAction(id: string, run: () => void) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    run();
  });
}

wireSidebarHeaderAction('sidebar-new-session', () => {
  ensurePendingTab();
  openSessionPicker();
});
wireSidebarHeaderAction('sidebar-new-folder', () => { createNewFolder(); });
wireSidebarHeaderAction('folder-add-btn', () => { void pinFolder(); });
wireSidebarHeaderAction('sidebar-collapse-btn', toggleSidebar);

// The remote browser's header creates in whichever directory it is
// currently showing, the way the editor tree's header creates at the
// workspace root.
function withRemoteSession(run: (id: string) => void) {
  if (!currentRemoteSessionId) {
    flashStatus('Connect to a host first', true);
    return;
  }
  run(currentRemoteSessionId);
}
wireSidebarHeaderAction('remote-new-file', () => {
  withRemoteSession((id) => { void createInRemote(id, currentRemotePath, 'file'); });
});
wireSidebarHeaderAction('remote-new-folder', () => {
  withRemoteSession((id) => { void createInRemote(id, currentRemotePath, 'folder'); });
});
wireSidebarHeaderAction('remote-refresh', () => {
  withRemoteSession((id) => { void refreshFileList(currentRemotePath, id); });
});
wireSidebarHeaderAction('remote-upload', () => {
  withRemoteSession((id) => { void uploadFilesViaDialog(id, currentRemotePath); });
});

applySidebarSections();

const initialTab = createHomeTab();
switchToTab(initialTab.id);
// GetStartupDir() resolves near-instantly (it's a field read, no real
// I/O), but is still async over the Wails bridge, so the empty pending
// tab above renders first either way and this just fills it in a beat
// later. Folder name alone as the tab label (not the full path), same
// brevity as every other tab label in this app.
App.GetStartupDir().then((dir) => {
  if (dir) {
    const label = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;
    const tab = createPendingTab();
    switchToTab(tab.id);
    startLocalShellInActiveTab('', label, dir);
  }
});
// SPE-100: the old handler re-fetched every session AND every group
// from the backend on each keystroke. Debounced, and it now drives the
// shell list too, since one field filters the whole panel.
let sidebarSearchTimer: ReturnType<typeof setTimeout> | null = null;

document.getElementById('session-search')!.addEventListener('input', (e) => {
  sessionSearchQuery = (e.target as HTMLInputElement).value;
  sidebarSelected = -1;
  if (sidebarSearchTimer) clearTimeout(sidebarSearchTimer);
  sidebarSearchTimer = setTimeout(() => {
    sidebarSearchTimer = null;
    renderSessionList();
  }, 120);
});

document.getElementById('session-search')!.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    moveSidebarSelection(e.key === 'ArrowDown' ? 1 : -1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const rows = sidebarRows();
    const row = sidebarSelected >= 0 ? rows[sidebarSelected] : rows[0];
    row?.click();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    (e.target as HTMLInputElement).value = '';
    sessionSearchQuery = '';
    sidebarSelected = -1;
    renderSessionList();
  }
});


const themeSelect = document.getElementById('theme-select') as HTMLSelectElement;
themeSelect.value = currentTheme();
applyTheme(currentTheme());
themeSelect.addEventListener('change', () => {
  applyTheme(themeSelect.value as ThemeName);
});

// SPE-98: one-click toggle in the title bar, alongside applyTheme,
// keeping the Settings dropdown in sync so neither path shows a stale
// value if the other one was used most recently.
function toggleThemeQuick() {
  const next: ThemeName = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  themeSelect.value = next;
}
document.getElementById('theme-toggle-btn')!.addEventListener('click', toggleThemeQuick);

// SPE-61: terminal color scheme, font, and wallpaper. Loaded from the
// backend-persisted settings.json (loadSettingsAndApply), independent
// of the dark/light UI toggle above once the user explicitly picks one.
const colorSchemeSelect = document.getElementById('colorscheme-select') as HTMLSelectElement;
colorSchemeSelect.addEventListener('change', () => {
  applyColorScheme(colorSchemeSelect.value as ColorScheme);
});

const fontSelect = document.getElementById('font-select') as HTMLSelectElement;
fontSelect.addEventListener('change', () => {
  applyFont(fontSelect.value);
});

document.getElementById('wallpaper-browse')!.addEventListener('click', async () => {
  const path = await App.SelectImageFile('Select Terminal Wallpaper');
  if (!path) return;
  await setWallpaper(path);
});

document.getElementById('editor-wallpaper-browse')!.addEventListener('click', async () => {
  const path = await App.SelectImageFile('Select Editor Wallpaper');
  if (!path) return;
  await setEditorWallpaper(path);
});

const editorWallpaperOpacitySlider = document.getElementById('editor-wallpaper-opacity') as HTMLInputElement;
editorWallpaperOpacitySlider.addEventListener('input', () => {
  appSettings.editorWallpaperOpacity = Number(editorWallpaperOpacitySlider.value) / 100;
  applyEditorWallpaperVisual();
});
// Saved on change rather than input, so dragging the slider doesn't
// write settings.json on every pixel. Same split as the terminal's.
editorWallpaperOpacitySlider.addEventListener('change', () => {
  persistSettings();
});

document.getElementById('editor-wallpaper-clear')!.addEventListener('click', () => {
  clearEditorWallpaper();
});

const wallpaperOpacitySlider = document.getElementById('wallpaper-opacity') as HTMLInputElement;
wallpaperOpacitySlider.addEventListener('input', () => {
  appSettings.wallpaperOpacity = Number(wallpaperOpacitySlider.value) / 100;
  applyWallpaperVisual();
});
wallpaperOpacitySlider.addEventListener('change', () => {
  persistSettings();
});

document.getElementById('wallpaper-clear')!.addEventListener('click', () => {
  clearWallpaper();
});

const settingsReady = loadSettingsAndApply();

// The previous launch's tab set: offered on Home, or reopened as soon
// as the settings are in (a reopened session reads them to know
// whether the keychain may hold its password), according to the
// setting. Held as pending in both cases so the launch's own empty tab
// set does not overwrite it before anything has been decided.
{
  const snapshot = parseWorkspaceSnapshot(localStorage.getItem(WORKSPACE_STORAGE_KEY));
  if (snapshot && restoreMode() !== 'never') {
    pendingWorkspaceRestore = snapshot;
    if (restoreMode() === 'always') {
      void settingsReady.catch(() => {}).then(() => restoreWorkspace(snapshot));
    } else {
      void renderHomeView();
    }
  }
}

// Check-for-updates (not auto-update): one GitHub releases API check on
// launch, dismissible per-version so it doesn't nag every time once
// acknowledged, re-appears if a further newer version comes out later.
// manual=true (from the Settings menu item) always shows a result, even
// "you're up to date", and ignores any prior dismissal, since an
// explicit click should never appear to do nothing.
async function checkForUpdate(manual = false) {
  let info: UpdateInfo;
  try {
    info = await App.CheckForUpdate();
  } catch (err) {
    if (manual) alert(`Could not check for updates: ${err}`);
    return;
  }
  if (!info.available) {
    if (manual) alert(`You're up to date (${info.currentVersion}).`);
    return;
  }
  if (!manual && localStorage.getItem('xpecter-update-dismissed') === info.latestVersion) return;

  const banner = document.getElementById('update-banner')!;
  document.getElementById('update-banner-text')!.textContent =
    `A new version of Xpecter is available: ${info.latestVersion} (you're on ${info.currentVersion})`;
  banner.style.display = 'flex';

  const downloadBtn = document.getElementById('update-banner-download') as HTMLButtonElement;
  downloadBtn.textContent = 'Download';
  downloadBtn.disabled = false;
  // Assigned rather than added: this runs on every check, and each
  // addEventListener stacked another handler on the same button, so a
  // manual check after the startup one downloaded twice per click.
  downloadBtn.onclick = async () => {
    if (!info.assetUrl) {
      // No matching asset found for this platform (shouldn't normally
      // happen, but a real release could legitimately be missing one,
      // exactly like the NSIS installer did once tonight). Fall back to
      // the browser rather than doing nothing.
      runtime.BrowserOpenURL(info.releaseUrl);
      return;
    }
    downloadBtn.disabled = true;
    downloadBtn.textContent = 'Downloading\u2026';
    try {
      await App.DownloadAndInstallUpdate(info.assetUrl);
      downloadBtn.textContent = 'Downloaded';
      // On Windows this is genuinely done, the installer is now open on
      // top of Xpecter. On macOS/Linux, a file manager window just
      // opened showing the extracted files, there's no single-file
      // "launch" without a real installer format.
    } catch (err) {
      downloadBtn.disabled = false;
      downloadBtn.textContent = 'Download';
      alert(`Update download failed: ${err}\n\nYou can also grab it manually from the releases page.`);
    }
  };
  (document.getElementById('update-banner-dismiss') as HTMLButtonElement).onclick = () => {
    localStorage.setItem('xpecter-update-dismissed', info.latestVersion);
    banner.style.display = 'none';
  };
}
checkForUpdate();

App.GetVersion().then((v) => {
  document.getElementById('menu-version')!.textContent = v === 'dev' ? '(dev build)' : v;
});
document.getElementById('menu-check-updates')!.addEventListener('click', () => {
  closeAllMenus();
  checkForUpdate(true);
});

const osc52Toggle = document.getElementById('osc52-toggle') as HTMLInputElement;
osc52Toggle.checked = osc52Enabled;
osc52Toggle.addEventListener('change', () => {
  osc52Enabled = osc52Toggle.checked;
  localStorage.setItem('xpecter-osc52', osc52Enabled ? 'on' : 'off');
});

const passwordStoreToggle = document.getElementById('password-store-toggle') as HTMLInputElement;
passwordStoreToggle.addEventListener('change', async () => {
  appSettings.passwordStoreEnabled = passwordStoreToggle.checked;
  await persistSettings();
  if (!passwordStoreToggle.checked) {
    // Turning it off forgets every password Xpecter saved. The keychain
    // offers no listing, so the saved sessions are the enumeration:
    // drop the stored password for each.
    try {
      const sessions = await App.ListSessions();
      await Promise.all(sessions.map((s) => App.DeleteSessionPassword(s.id).catch(() => {})));
      flashStatus('Saved passwords forgotten.');
    } catch {
      // Nothing listed means nothing to forget.
    }
  }
});

const copyOnSelectToggle = document.getElementById('copy-on-select-toggle') as HTMLInputElement;
copyOnSelectToggle.checked = copyOnSelectEnabled;
copyOnSelectToggle.addEventListener('change', () => {
  copyOnSelectEnabled = copyOnSelectToggle.checked;
  localStorage.setItem('xpecter-copy-on-select', copyOnSelectEnabled ? 'on' : 'off');
});

const rclickPasteToggle = document.getElementById('rclick-paste-toggle') as HTMLInputElement;
rclickPasteToggle.checked = rightClickPasteEnabled;
rclickPasteToggle.addEventListener('change', () => {
  rightClickPasteEnabled = rclickPasteToggle.checked;
  localStorage.setItem('xpecter-rclick-paste', rightClickPasteEnabled ? 'on' : 'off');
});

const warnMultilinePasteToggle = document.getElementById('warn-multiline-paste-toggle') as HTMLInputElement;
warnMultilinePasteToggle.checked = warnMultilinePasteEnabled;
warnMultilinePasteToggle.addEventListener('change', () => {
  warnMultilinePasteEnabled = warnMultilinePasteToggle.checked;
  localStorage.setItem('xpecter-warn-multiline-paste', warnMultilinePasteEnabled ? 'on' : 'off');
});

const pasteDelaySelect = document.getElementById('paste-delay-select') as HTMLSelectElement;
for (const ms of PASTE_DELAY_OPTIONS) {
  const option = document.createElement('option');
  option.value = String(ms);
  option.textContent = pasteDelayLabel(ms);
  pasteDelaySelect.appendChild(option);
}
pasteDelaySelect.value = String(PASTE_DELAY_OPTIONS.includes(pasteLineDelayMs) ? pasteLineDelayMs : 0);
pasteDelaySelect.addEventListener('change', () => setPasteLineDelay(Number(pasteDelaySelect.value) || 0));

const bellNotifyToggle = document.getElementById('bell-notify-toggle') as HTMLInputElement;
bellNotifyToggle.checked = bellNotifyEnabled;
bellNotifyToggle.addEventListener('change', () => {
  bellNotifyEnabled = bellNotifyToggle.checked;
  localStorage.setItem('xpecter-bell-notify', bellNotifyEnabled ? 'on' : 'off');
});

const restoreModeSelect = document.getElementById('restore-mode-select') as HTMLSelectElement;
restoreModeSelect.value = restoreMode();
restoreModeSelect.addEventListener('change', () => setRestoreMode(restoreModeSelect.value as RestoreMode));

// Cursor shape and blink, applied to every terminal on screen.
const cursorStyleSelect = document.getElementById('cursor-style-select') as HTMLSelectElement;
cursorStyleSelect.value = cursorStyleSetting;
cursorStyleSelect.addEventListener('change', () => {
  const value = cursorStyleSelect.value;
  cursorStyleSetting = value === 'underline' || value === 'bar' ? value : 'block';
  localStorage.setItem('xpecter-cursor-style', cursorStyleSetting);
  for (const tab of tabs.values()) for (const s of allSessions(tab)) if (s.term) s.term.options.cursorStyle = cursorStyleSetting;
});
const cursorBlinkToggle = document.getElementById('cursor-blink-toggle') as HTMLInputElement;
cursorBlinkToggle.checked = cursorBlinkEnabled;
cursorBlinkToggle.addEventListener('change', () => {
  cursorBlinkEnabled = cursorBlinkToggle.checked;
  localStorage.setItem('xpecter-cursor-blink', cursorBlinkEnabled ? 'on' : 'off');
  for (const tab of tabs.values()) for (const s of allSessions(tab)) if (s.term) s.term.options.cursorBlink = cursorBlinkEnabled;
});

const followShellDirToggle = document.getElementById('follow-shell-dir-toggle') as HTMLInputElement;
followShellDirToggle.checked = followShellDirEnabled;
followShellDirToggle.addEventListener('change', () => {
  followShellDirEnabled = followShellDirToggle.checked;
  localStorage.setItem('xpecter-follow-shell-dir', followShellDirEnabled ? 'on' : 'off');
});

// --- Custom highlight rules and tag colours, in Settings ---

function renderHighlightRulesList() {
  const list = document.getElementById('highlight-rules-list')!;
  list.innerHTML = '';
  if (customHighlightRules.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'settings-note';
    empty.textContent = 'No custom rules yet.';
    list.appendChild(empty);
  }
  customHighlightRules.forEach((rule, index) => {
    const row = document.createElement('div');
    row.className = 'rules-row';
    const swatch = document.createElement('span');
    swatch.className = 'rules-swatch';
    const colours = TERMINAL_COLOR_SCHEMES[currentColorScheme()];
    swatch.style.background = colours[HIGHLIGHT_COLORS[rule.category]] ?? colours.white;
    const pattern = document.createElement('span');
    pattern.className = 'rules-pattern';
    pattern.textContent = rule.pattern;
    pattern.title = rule.pattern;
    const kind = document.createElement('span');
    kind.textContent = `${rule.kind === 'regex' ? 'regex' : 'words'} · ${rule.category}`;
    kind.style.cssText = 'color:var(--text-dim);font-size:11px;white-space:nowrap;';
    const remove = document.createElement('span');
    remove.className = 'rules-remove';
    remove.textContent = '✕';
    remove.title = 'Remove this rule';
    remove.onclick = () => {
      customHighlightRules.splice(index, 1);
      saveHighlightRules();
    };
    row.append(swatch, pattern, kind, remove);
    list.appendChild(row);
  });
}

function saveHighlightRules() {
  localStorage.setItem(HIGHLIGHT_RULES_STORAGE_KEY, JSON.stringify(customHighlightRules));
  rebuildHighlighting();
  renderHighlightRulesList();
}

{
  const category = document.getElementById('highlight-rule-category') as HTMLSelectElement;
  for (const name of CUSTOM_RULE_CATEGORIES) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    category.appendChild(option);
  }
  category.value = 'bad';
  const patternInput = document.getElementById('highlight-rule-pattern') as HTMLInputElement;
  const kindSelect = document.getElementById('highlight-rule-kind') as HTMLSelectElement;
  const add = () => {
    const pattern = patternInput.value.trim();
    if (!pattern) return;
    const rule: CustomHighlightRule = { pattern, kind: kindSelect.value === 'regex' ? 'regex' : 'word', category: category.value as CustomHighlightRule['category'] };
    if (!compileCustomRule(rule)) {
      flashStatus('That regular expression does not compile', true);
      return;
    }
    customHighlightRules.push(rule);
    patternInput.value = '';
    saveHighlightRules();
  };
  document.getElementById('highlight-rule-add')!.addEventListener('click', add);
  patternInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      add();
    }
  });
  renderHighlightRulesList();
}

function renderTagStylesList() {
  const list = document.getElementById('tag-styles-list')!;
  list.innerHTML = '';
  const tags = Object.keys(tagStyles).sort();
  for (const tag of tags) {
    const style = tagStyles[tag];
    const row = document.createElement('div');
    row.className = 'rules-row';
    const swatch = document.createElement('span');
    swatch.className = 'rules-swatch';
    swatch.style.background = style.colour;
    const name = document.createElement('span');
    name.className = 'rules-pattern';
    name.textContent = tag;
    const guard = document.createElement('label');
    guard.style.cssText = 'font-size:11px;color:var(--text-dim);display:inline-flex;align-items:center;gap:3px;white-space:nowrap;';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = style.guard;
    box.onchange = () => {
      tagStyles[tag] = { ...style, guard: box.checked };
      saveTagStyles();
    };
    guard.append(box, ' ask before pasting');
    const colour = document.createElement('input');
    colour.type = 'color';
    colour.value = style.colour;
    colour.onchange = () => {
      tagStyles[tag] = { ...tagStyles[tag], colour: colour.value };
      saveTagStyles();
    };
    const remove = document.createElement('span');
    remove.className = 'rules-remove';
    remove.textContent = '✕';
    remove.title = 'Remove this tag colour';
    remove.onclick = () => {
      delete tagStyles[tag];
      saveTagStyles();
    };
    row.append(swatch, name, colour, guard, remove);
    list.appendChild(row);
  }
}

function saveTagStyles() {
  localStorage.setItem(TAG_STYLES_STORAGE_KEY, serializeTagStyles(tagStyles));
  renderTagStylesList();
  renderTabBar();
  void renderSessionList();
}

{
  const nameInput = document.getElementById('tag-style-name') as HTMLInputElement;
  const colourInput = document.getElementById('tag-style-colour') as HTMLInputElement;
  const guardInput = document.getElementById('tag-style-guard') as HTMLInputElement;
  const add = () => {
    const tag = normaliseTag(nameInput.value);
    if (!tag) return;
    tagStyles[tag] = { colour: colourInput.value, guard: guardInput.checked };
    nameInput.value = '';
    guardInput.checked = false;
    saveTagStyles();
  };
  document.getElementById('tag-style-add')!.addEventListener('click', add);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      add();
    }
  });
  renderTagStylesList();
}

// SPE-79: unlike the toggles above, this one lives in the Go-backed
// config.Settings (App.SaveSettings), not localStorage, since Connect()
// needs to read it fresh from settings.json at connect time, not just
// the frontend's own in-memory state.
const keepaliveToggle = document.getElementById('ssh-keepalive-toggle') as HTMLInputElement;
keepaliveToggle.addEventListener('change', () => {
  appSettings.sshKeepaliveDisabled = !keepaliveToggle.checked;
  persistSettings();
});

const keepOpenToggle = document.getElementById('keep-open-last-tab-toggle') as HTMLInputElement;
keepOpenToggle.addEventListener('change', () => {
  appSettings.keepOpenOnLastTab = keepOpenToggle.checked;
  persistSettings();
});

const scrollbackSelect = document.getElementById('scrollback-select') as HTMLSelectElement;
scrollbackSelect.addEventListener('change', () => {
  applyScrollback(Number(scrollbackSelect.value));
});

document.getElementById('session-log-browse')!.addEventListener('click', async () => {
  const directory = await App.SelectDirectory();
  if (!directory) return;
  appSettings.sessionLogDirectory = directory;
  await persistSettings();
  document.getElementById('session-log-clear-row')!.style.display = 'block';
});

document.getElementById('session-log-clear')!.addEventListener('click', async () => {
  appSettings.sessionLogDirectory = '';
  await persistSettings();
  document.getElementById('session-log-clear-row')!.style.display = 'none';
});

document.getElementById('menu-reset-settings')!.addEventListener('click', async () => {
  closeAllMenus();
  if (!confirm('Reset all settings to defaults? Saved sessions will not be changed.')) return;
  for (const key of [
    'xpecter-theme',
    'xpecter-osc52',
    'xpecter-copy-on-select',
    'xpecter-rclick-paste',
    'xpecter-warn-multiline-paste',
    'xpecter-show-tab-numbers',
    'xpecter-highlight',
    'xpecter-command-snippets',
    'xpecter-shortcuts',
  ]) {
    localStorage.removeItem(key);
  }
  osc52Enabled = false;
  copyOnSelectEnabled = false;
  rightClickPasteEnabled = true;
  warnMultilinePasteEnabled = true;
  showTabNumbersEnabled = false;
  highlightEnabled = true;
  commandSnippets = [];
  shortcuts = { ...DEFAULT_SHORTCUTS };
  appSettings = {};
  await persistSettings();
  await loadSettingsAndApply();
  (document.getElementById('osc52-toggle') as HTMLInputElement).checked = false;
  (document.getElementById('copy-on-select-toggle') as HTMLInputElement).checked = false;
  (document.getElementById('rclick-paste-toggle') as HTMLInputElement).checked = true;
  (document.getElementById('warn-multiline-paste-toggle') as HTMLInputElement).checked = true;
  (document.getElementById('keep-open-last-tab-toggle') as HTMLInputElement).checked = false;
  (document.getElementById('show-tab-numbers-toggle') as HTMLInputElement).checked = false;
  (document.getElementById('highlight-toggle') as HTMLInputElement).checked = true;
  applyTheme('dark');
});

const showTabNumbersToggle = document.getElementById('show-tab-numbers-toggle') as HTMLInputElement;
showTabNumbersToggle.checked = showTabNumbersEnabled;
showTabNumbersToggle.addEventListener('change', () => {
  showTabNumbersEnabled = showTabNumbersToggle.checked;
  localStorage.setItem('xpecter-show-tab-numbers', showTabNumbersEnabled ? 'on' : 'off');
  renderTabBar();
});

const highlightToggle = document.getElementById('highlight-toggle') as HTMLInputElement;
highlightToggle.checked = highlightEnabled;
highlightToggle.addEventListener('change', () => {
  highlightEnabled = highlightToggle.checked;
  localStorage.setItem('xpecter-highlight', highlightEnabled ? 'on' : 'off');
});

document.getElementById('menu-manage-snippets')!.addEventListener('click', () => {
  closeAllMenus();
  manageCommandSnippets();
});
renderCommandSnippetsMenu();

// --- Local shell profiles (SPE-102) ---

function localShellProfileIcon(icon?: string): string {
  switch (icon) {
    case 'powershell': return '\ud83d\udd37';
    case 'cmd': return '\u2b1b';
    case 'wsl': return '\ud83d\udc27';
    default: return '>_';
  }
}

// SPE-92: same targeting rule as useSSHSession/useSerialSession above,
// launches into the focused pane if the active tab is split and that
// pane is empty, otherwise a plain new tab exactly as before.
async function launchLocalShellProfile(p: LocalShellProfile) {
  const paneTarget = targetEmptyFocusedPane();
  if (paneTarget) {
    pendingPaneTarget = paneTarget;
    await startLocalShellInActiveTab(p.command, p.tabTitle || p.name, p.startingDir || '');
  } else {
    await newLocalShellTab(p.command, p.tabTitle || p.name, p.startingDir || '');
  }
}

async function renderLocalShellProfileList() {
  const profiles = await App.ListLocalShellProfiles();
  const list = document.getElementById('local-shell-profile-list')!;
  list.innerHTML = '';

  // The filter field covers the whole panel, not just the Sessions
  // section, so a search that matches nothing here empties this list too
  // rather than leaving stale rows sitting under a filtered tree.
  const query = sessionSearchQuery.trim().toLowerCase();
  const visible = query
    ? profiles.filter((p) => p.name.toLowerCase().includes(query) || (p.command ?? '').toLowerCase().includes(query))
    : profiles;

  const countEl = document.getElementById('shells-count')!;
  countEl.textContent = String(profiles.length);

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'side-empty';
    empty.textContent = query ? 'No shells match.' : 'No shell profiles yet.';
    list.appendChild(empty);
    return;
  }

  for (const profile of visible) {
    const row = document.createElement('div');
    row.className = 'side-row';
    row.tabIndex = -1;
    row.title = profile.command ? `${profile.name} — ${profile.command}` : profile.name;
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData(SHELL_PROFILE_DRAG, profile.id);
    });
    acceptReorderDrop(row, SHELL_PROFILE_DRAG, (movedId, side) => { void moveShellProfileNextTo(movedId, profile.id, side); });

    const icon = document.createElement('span');
    icon.className = 'side-dot';
    icon.style.cssText = 'box-shadow:none;background:transparent;width:auto;height:auto;font-size:10px;line-height:1;';
    icon.textContent = localShellProfileIcon(profile.icon);
    row.appendChild(icon);

    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = profile.name;
    row.appendChild(name);

    const edit = document.createElement('span');
    edit.className = 'act neutral';
    edit.textContent = '✎';
    edit.title = 'Edit';
    edit.onclick = (e) => {
      e.stopPropagation();
      openLocalShellProfileEditor(profile);
    };
    row.appendChild(edit);

    const del = document.createElement('span');
    del.className = 'act';
    del.textContent = '✕';
    del.title = 'Delete';
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete shell profile "${profile.name}"?`)) return;
      await App.DeleteLocalShellProfile(profile.id);
      renderLocalShellProfileList();
      renderLocalShellProfilesMenu();
    };
    row.appendChild(del);

    row.onclick = () => launchLocalShellProfile(profile);
    list.appendChild(row);
  }
}
async function renderLocalShellProfilesMenu() {
  const profiles = await App.ListLocalShellProfiles();
  const container = document.getElementById('menu-local-shell-profiles')!;
  container.innerHTML = '';
  for (const p of profiles) {
    const item = document.createElement('div');
    item.className = 'item';
    item.textContent = localShellProfileIcon(p.icon) + ' ' + p.name;
    item.onclick = () => {
      closeAllMenus();
      launchLocalShellProfile(p);
    };
    container.appendChild(item);
  }
}

// Handles both "New" (profile undefined) and "Edit" (profile passed).
// Save/Cancel/close/browse handlers are reassigned via .onclick rather
// than addEventListener each open, so repeated opens don't accumulate
// duplicate handlers.
function openLocalShellProfileEditor(profile?: LocalShellProfile) {
  const overlay = document.getElementById('lsp-editor-overlay')!;
  const title = document.getElementById('lsp-editor-title')!;
  const nameInput = document.getElementById('lsp-name') as HTMLInputElement;
  const commandInput = document.getElementById('lsp-command') as HTMLInputElement;
  const dirInput = document.getElementById('lsp-dir') as HTMLInputElement;
  const iconSelect = document.getElementById('lsp-icon') as HTMLSelectElement;
  const tabTitleInput = document.getElementById('lsp-tabtitle') as HTMLInputElement;

  title.textContent = profile ? 'Edit local shell profile' : 'New local shell profile';
  nameInput.value = profile?.name ?? '';
  commandInput.value = profile?.command ?? '';
  dirInput.value = profile?.startingDir ?? '';
  iconSelect.value = profile?.icon ?? '';
  tabTitleInput.value = profile?.tabTitle ?? '';

  overlay.classList.add('open');

  const close = () => overlay.classList.remove('open');

  (document.getElementById('lsp-browse-dir') as HTMLButtonElement).onclick = async () => {
    const dir = await App.SelectDirectory();
    if (dir) dirInput.value = dir;
  };

  (document.getElementById('lsp-save') as HTMLButtonElement).onclick = async () => {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    await App.SaveLocalShellProfile({
      id: profile?.id ?? '',
      name,
      command: commandInput.value.trim(),
      startingDir: dirInput.value,
      icon: iconSelect.value,
      tabTitle: tabTitleInput.value.trim(),
    });
    close();
    renderLocalShellProfileList();
    renderLocalShellProfilesMenu();
  };

  (document.getElementById('lsp-cancel') as HTMLButtonElement).onclick = close;
  (document.getElementById('lsp-editor-close') as HTMLSpanElement).onclick = close;
}

document.getElementById('lsp-add-btn')!.addEventListener('click', (e) => {
  e.stopPropagation();
  openLocalShellProfileEditor();
});
document.getElementById('lsp-editor-overlay')!.addEventListener('click', (e) => {
  if (e.target === document.getElementById('lsp-editor-overlay')) {
    document.getElementById('lsp-editor-overlay')!.classList.remove('open');
  }
});

// --- Menu bar ---

function closeAllMenus() {
  document.querySelectorAll('#menubar .menu-dropdown').forEach((el) => el.classList.remove('open'));
  document.querySelectorAll('#menubar .menu-item').forEach((el) => el.classList.remove('open'));
}

document.querySelectorAll('#menubar .menu-item').forEach((item) => {
  // SPE-101: a menubar entry can now open a dialog instead of owning a
  // dropdown (Settings does), so the dropdown lookup has to tolerate
  // not finding one rather than assert it away.
  const dropdown = item.querySelector('.menu-dropdown') as HTMLElement | null;
  const opensDialog = (item as HTMLElement).dataset.opens;

  item.addEventListener('mouseenter', () => {
    if (!dropdown) return;
    const anyMenuOpen = document.querySelector('#menubar .menu-dropdown.open');
    if (!anyMenuOpen || dropdown.classList.contains('open')) return;
    closeAllMenus();
    dropdown.classList.add('open');
    item.classList.add('open');
  });
  item.addEventListener('click', (e) => {
    e.stopPropagation();
    if (opensDialog) {
      closeAllMenus();
      document.getElementById(opensDialog)?.classList.add('open');
      return;
    }
    if (!dropdown) return;
    const wasOpen = dropdown.classList.contains('open');
    closeAllMenus();
    if (!wasOpen) {
      dropdown.classList.add('open');
      item.classList.add('open');
    }
  });
});

// Settings is a dialog now, so it needs the dismissal the dropdown got
// for free from the document-level menu close.
const settingsOverlay = document.getElementById('settings-overlay')!;
function closeSettingsDialog() {
  settingsOverlay.classList.remove('open');
}
document.getElementById('settings-close')!.addEventListener('click', closeSettingsDialog);
settingsOverlay.addEventListener('mousedown', (e) => {
  if (e.target === settingsOverlay) closeSettingsDialog();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsOverlay.classList.contains('open')) closeSettingsDialog();
});
// Anything that opens a file picker, swaps configuration or restarts a
// flow reads better with the panel out of the way first.
settingsOverlay.querySelectorAll('.settings-action').forEach((action) => {
  action.addEventListener('click', closeSettingsDialog);
});

// Bug fix: clicking anything inside an open dropdown (a <select>, a
// checkbox, the wallpaper Browse button) bubbled up to the document-level
// closeAllMenus() listener below and closed the whole panel immediately,
// only the .menu-item click (opening it) was protected with
// stopPropagation, not the dropdown's own contents. Apparently invisible
// on Linux/WebKitGTK's native <select> popup timing, but immediately
// visible on Windows/WebView2, reported as dropdowns "disappearing
// immediately" there.
document.querySelectorAll('#menubar .menu-dropdown').forEach((dropdown) => {
  dropdown.addEventListener('click', (e) => e.stopPropagation());
});

// Frameless window (no OS title bar): #menubar doubles as the title bar
// via --wails-draggable:drag in CSS, these are the real window controls.
document.getElementById('win-minimize')!.addEventListener('click', () => {
  runtime.WindowMinimise();
});
document.getElementById('win-maximize')!.addEventListener('click', () => {
  runtime.WindowToggleMaximise();
});
document.getElementById('win-close')!.addEventListener('click', () => {
  void quitWithUnsavedCheck();
});

// SPE-103: closing the window bypasses closeTab entirely, so it asks
// about every unsaved buffer itself. Silent when there are none, which
// is the ordinary case.
async function quitWithUnsavedCheck() {
  for (const tab of tabs.values()) {
    for (const session of allSessions(tab)) {
      const pane = editorPanes.get(session.id);
      if (!pane?.docIds.some((docId) => editorDocs.get(docId)?.dirty)) continue;
      // Only surfaced for an editor that actually has something to
      // lose: quitting a clean one should not tab-hop on the way out.
      switchToTab(tab.id);
      if (!(await confirmCloseEditorSession(session))) return;
    }
  }
  runtime.Quit();
}
document.getElementById('titlebar-spacer')!.addEventListener('dblclick', () => {
  runtime.WindowToggleMaximise();
});

document.addEventListener('click', () => closeAllMenus());

// Terminal menu
document.getElementById('menu-new-window')!.addEventListener('click', async () => {
  closeAllMenus();
  try {
    await App.OpenNewWindow();
  } catch (err) {
    alert(`Could not open a new window: ${err}`);
  }
});
document.getElementById('menu-new-tab')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = createPendingTab();
  switchToTab(tab.id);
});
document.getElementById('menu-new-local-shell')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalShellTab('', 'Local shell');
});
document.getElementById('menu-new-mosh')!.addEventListener('click', () => {
  closeAllMenus();
  newMoshSession();
});
document.getElementById('menu-new-telnet')!.addEventListener('click', () => {
  closeAllMenus();
  newTelnetSession();
});
document.getElementById('menu-new-local-forward')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalForward();
});
document.getElementById('menu-new-local-shell-in-dir')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalShellInDirectory();
});
document.getElementById('menu-manage-local-shell-profiles')!.addEventListener('click', () => {
  closeAllMenus();
  openLocalShellProfileEditor();
});
document.getElementById('menu-close-tab')!.addEventListener('click', () => {
  closeAllMenus();
  if (activeTabId) closeTab(activeTabId);
});
document.getElementById('menu-disconnect-tab')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (tab) disconnectSession(focusedSession(tab));
});
// SPE-124: writes the focused pane's scrollback wherever the Save
// dialog is pointed. Deliberately the focused pane rather than the tab
// itself: in a split, "the terminal" means the one being looked at.
document.getElementById('menu-save-output')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab) return;
  void saveSessionOutput(focusedSession(tab));
});

document.getElementById('menu-print')!.addEventListener('click', () => {
  closeAllMenus();
  printFocusedPane();
});

document.getElementById('menu-find')!.addEventListener('click', () => {
  closeAllMenus();
  openFindBarForActiveTerminal();
});

document.getElementById('menu-broadcast')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (tab) toggleBroadcast(tab);
});

document.getElementById('menu-save-layout')!.addEventListener('click', () => {
  closeAllMenus();
  void saveCurrentLayout();
});

document.getElementById('menu-open-layout')!.addEventListener('click', () => {
  closeAllMenus();
  void openLayoutPicker();
});

document.getElementById('menu-shell-integration')!.addEventListener('click', () => {
  closeAllMenus();
  openShellIntegrationDialog();
});

document.getElementById('menu-open-log-folder')!.addEventListener('click', () => {
  closeAllMenus();
  App.OpenLogFolder().catch((err) => flashStatus(`Could not open the log folder: ${err}`, true));
});

// --- Named layouts ---
// "Save this tab set as…": the workspace snapshot the restore feature
// already writes, given a name and kept with the configuration, so a
// rack of switches opens as the split it was arranged in.

async function saveCurrentLayout() {
  const snapshot = captureWorkspace();
  if (snapshot.tabs.length === 0) {
    flashStatus('Open something first: a layout is the set of tabs you have open', true);
    return;
  }
  const name = prompt(`Save these ${describeWorkspace(snapshot)} as a layout named:`);
  if (!name?.trim()) return;
  try {
    await App.SaveLayout({ id: '', name: name.trim(), snapshot });
    flashStatus(`Saved layout ${name.trim()}`);
    if (homeIsActive()) void renderHomeView();
  } catch (err) {
    flashStatus(`Could not save the layout: ${err}`, true);
  }
}

async function openLayout(layout: SavedLayout) {
  const snapshot = parseWorkspaceSnapshot(JSON.stringify(layout.snapshot));
  if (!snapshot) {
    flashStatus(`${layout.name} holds nothing that can be reopened`, true);
    return;
  }
  await restoreWorkspace(snapshot);
}

async function openLayoutPicker() {
  let layouts: SavedLayout[] = [];
  try {
    layouts = await App.ListLayouts();
  } catch (err) {
    flashStatus(`Could not list layouts: ${err}`, true);
    return;
  }
  if (layouts.length === 0) {
    flashStatus('No layouts saved yet: Sessions > Save Tab Set as Layout…', true);
    return;
  }
  openQuickPick('Open layout', layouts.map((layout) => ({
    label: layout.name,
    detail: layoutSummary(layout),
    run: () => { void openLayout(layout); },
  })));
}

function layoutSummary(layout: SavedLayout): string {
  const snapshot = parseWorkspaceSnapshot(JSON.stringify(layout.snapshot));
  return snapshot ? describeWorkspace(snapshot) : 'empty';
}

async function renderHomeLayouts() {
  const section = document.getElementById('home-layouts-section')!;
  const grid = document.getElementById('home-layouts-grid')!;
  let layouts: SavedLayout[] = [];
  try {
    layouts = await App.ListLayouts();
  } catch {
    layouts = [];
  }
  section.style.display = layouts.length > 0 ? 'block' : 'none';
  grid.innerHTML = '';
  for (const layout of layouts) {
    const card = document.createElement('div');
    card.className = 'home-card';
    card.tabIndex = 0;
    card.title = `Open ${layout.name}`;
    const title = document.createElement('div');
    title.className = 'home-card-title';
    const name = document.createElement('span');
    name.textContent = `⊞ ${layout.name}`;
    name.style.cssText = 'flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;';
    title.appendChild(name);
    const rename = document.createElement('span');
    rename.textContent = '✎';
    rename.title = 'Rename';
    rename.style.cssText = 'opacity:0.5;cursor:pointer;';
    rename.onclick = async (e) => {
      e.stopPropagation();
      const next = prompt('Name for this layout:', layout.name);
      if (!next?.trim() || next.trim() === layout.name) return;
      await App.SaveLayout({ ...layout, name: next.trim() });
      void renderHomeLayouts();
    };
    const remove = document.createElement('span');
    remove.textContent = '✕';
    remove.title = 'Delete this layout';
    remove.style.cssText = 'opacity:0.5;cursor:pointer;margin-left:4px;';
    remove.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete the layout "${layout.name}"? The sessions themselves are untouched.`)) return;
      await App.DeleteLayout(layout.id);
      void renderHomeLayouts();
    };
    title.append(rename, remove);
    const sub = document.createElement('div');
    sub.className = 'home-card-sub';
    const when = homeRelativeTime(layout.savedAt);
    sub.textContent = `${layoutSummary(layout)}${when ? ` · saved ${when}` : ''}`;
    card.append(title, sub);
    card.onclick = () => { void openLayout(layout); };
    card.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void openLayout(layout);
      }
    };
    grid.appendChild(card);
  }
}

// --- Shell integration ---
// The one-liner that makes a shell report its directory (OSC 7), for
// the remote browser to follow. Offered as text to copy rather than
// installed by Xpecter: it is the person's shell config on the person's
// host, and a terminal that edits it is a terminal nobody wants.

const SHELL_INTEGRATION_SNIPPETS: { shell: string; text: string }[] = [
  { shell: 'bash (~/.bashrc)', text: `__xpecter_cwd() { printf '\\e]7;file://%s%s\\e\\\\' "$HOSTNAME" "$PWD"; }\nPROMPT_COMMAND="__xpecter_cwd\${PROMPT_COMMAND:+;$PROMPT_COMMAND}"` },
  { shell: 'zsh (~/.zshrc)', text: `__xpecter_cwd() { printf '\\e]7;file://%s%s\\e\\\\' "$HOST" "$PWD"; }\nprecmd_functions+=(__xpecter_cwd)` },
  { shell: 'fish (~/.config/fish/config.fish)', text: `function __xpecter_cwd --on-variable PWD\n  printf '\\e]7;file://%s%s\\e\\\\' (hostname) "$PWD"\nend` },
];

function openShellIntegrationDialog() {
  buildDialog({
    title: 'Shell integration',
    onDismiss: () => {},
    fill: (body) => {
      dialogText(body, 'Add one of these to the shell on the host and the Remote files section follows the directory your prompt is in. Nothing else changes: it is the standard OSC 7 escape, which other terminals read too.');
      for (const snippet of SHELL_INTEGRATION_SNIPPETS) {
        const head = document.createElement('div');
        head.style.cssText = 'font-size:12px;font-weight:600;margin-top:8px;';
        head.textContent = snippet.shell;
        body.appendChild(head);
        const block = document.createElement('div');
        block.className = 'snippet-block';
        const pre = document.createElement('pre');
        pre.textContent = snippet.text;
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = 'Copy';
        copy.onclick = () => {
          void navigator.clipboard.writeText(snippet.text);
          copy.textContent = 'Copied';
          setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
        };
        block.append(pre, copy);
        body.appendChild(block);
      }
    },
    actions: [{ label: 'Close', run: () => {} }],
  });
}

document.getElementById('menu-clear-screen')!.addEventListener('click', async () => {
  closeAllMenus();
  const tab = activeTabId ? tabs.get(activeTabId) : null;
  if (!tab) return;
  const session = focusedSession(tab);
  // Bug: term.clear() only wipes xterm.js's own rendered buffer, it
  // never reaches the shell or, on Windows, ConPTY. ConPTY maintains
  // its own screen-buffer state (that's its whole job, translating the
  // legacy Win32 console API to VT), so a later resize makes it
  // recompute and redraw its visible viewport from that untouched
  // buffer, silently "un-clearing" the screen. Confirmed reproducible:
  // Clear Screen, then resize the window, and the old content is back.
  // The real fix, for local shells, is running the shell's own native
  // clear command, the same thing every other terminal app's "Clear
  // Screen" does under the hood, not a client-only buffer wipe. This
  // also keeps the shell's own idea of its scrollback consistent with
  // what's on screen, not just a fix for the resize case.
  // SSH and serial sessions aren't confirmed to have this bug (SSH
  // doesn't go through ConPTY at all, and there's no report of it on
  // serial), so they're left on the previous behavior for now.
  if (session.mode === 'local' && session.backendId) {
    const platform = await platformPromise;
    App.WriteLocalTerminal(session.backendId, platform === 'windows' ? 'cls\r' : 'clear\r');
  } else {
    session.term?.clear();
  }
});

// Sessions menu
function resetPickerView() {
  document.getElementById('picker-grid')!.style.display = 'grid';
  document.getElementById('picker-ssh-fields')!.style.display = 'none';
  document.getElementById('picker-serial-fields')!.style.display = 'none';
  document.getElementById('picker-rdp-fields')!.style.display = 'none';
  document.getElementById('rdp-connect-error')!.style.display = 'none';
  document.getElementById('picker-vnc-fields')!.style.display = 'none';
  document.getElementById('vnc-connect-error')!.style.display = 'none';
  document.getElementById('remember-password-row')!.style.display = 'none';
  // A fresh New Session starts direct and at the default speed; a saved
  // session that needs the password prompt re-fills these afterward.
  (document.getElementById('ssh-jumphost') as HTMLInputElement).value = '';
  (document.getElementById('ssh-termspeed') as HTMLSelectElement).value = '';
  pendingQuickPort = null;
}
// SPE-103: the picker is four choices, which is exactly the case where
// reaching for the mouse is the slow way round. 1-4 pick directly,
// arrows walk the grid, Escape backs out. Bound on the overlay so it
// only applies while the picker is actually open, and skipped once a
// protocol has been chosen and its fields are showing, where digits
// belong to whatever field has focus.
const PICKER_ITEM_IDS = ['picker-ssh', 'picker-shell', 'picker-serial', 'picker-telnet', 'picker-rdp', 'picker-vnc', 'picker-editor'];

function pickerGridVisible(): boolean {
  const overlay = document.getElementById('session-picker-overlay')!;
  const grid = document.getElementById('picker-grid')!;
  return overlay.classList.contains('open') && grid.style.display !== 'none';
}

document.getElementById('session-picker-overlay')!.addEventListener('keydown', (e) => {
  const overlay = document.getElementById('session-picker-overlay')!;
  if (!overlay.classList.contains('open')) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    closeSessionPicker();
    return;
  }
  if (!pickerGridVisible()) return;

  const items = PICKER_ITEM_IDS.map((id) => document.getElementById(id)!);
  const choice = Number(e.key);
  if (Number.isInteger(choice) && choice >= 1 && choice <= items.length) {
    e.preventDefault();
    items[choice - 1].click();
    return;
  }
  if (e.key === 'Enter' || e.key === ' ') {
    const focused = items.indexOf(document.activeElement as HTMLElement);
    if (focused < 0) return;
    e.preventDefault();
    items[focused].click();
    return;
  }
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
    : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1
    : 0;
  if (step === 0) return;
  e.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = current < 0 ? (step > 0 ? 0 : items.length - 1) : (current + step + items.length) % items.length;
  items[next].focus();
});

function openSessionPicker() {
  // SPE-92: an ordinary New Session, targets the active tab's own
  // primary session, never a leftover split-pane target from earlier.
  pendingPaneTarget = null;
  resetPickerView();
  // SPE-83: pre-fill with the OS username, matching MobaXterm's "same
  // as Windows login" default, only if the field is currently empty,
  // never overwrite something the person already typed or a saved
  // session's own stored username.
  const userField = document.getElementById('user') as HTMLInputElement;
  if (!userField.value) {
    App.GetOSUsername().then((name) => {
      if (name && !userField.value) userField.value = name;
    }).catch(() => {});
  }
  document.getElementById('session-picker-overlay')!.classList.add('open');
  document.getElementById('picker-ssh')!.focus();
}

// SPE-92: opens the same New Session picker, but targets a specific
// split pane instead of the active tab's own primary session. The
// picker itself (SSH/Shell/Serial icons and their flows) is entirely
// unchanged, only which Session object ends up connected differs.
function openSplitPanePicker(pane: Pane) {
  pendingPaneTarget = pane;
  resetPickerView();
  const userField = document.getElementById('user') as HTMLInputElement;
  if (!userField.value) {
    App.GetOSUsername().then((name) => {
      if (name && !userField.value) userField.value = name;
    }).catch(() => {});
  }
  document.getElementById('session-picker-overlay')!.classList.add('open');
}
function closeSessionPicker() {
  document.getElementById('session-picker-overlay')!.classList.remove('open');
  resetPickerView();
  // Whatever a saved session's password prompt was standing in for is
  // over now, one way or the other. Left set, a cancelled prompt for
  // session A leaked into the next ad-hoc connect: its "remember" tick
  // filed host B's password under A's id, B's tab wore A's name, and the
  // sidebar showed A as live. The pane the picker was aimed at is let
  // go for the same reason: once the picker has closed, nothing else
  // should land in it by accident.
  const target = pendingPaneTarget ?? (activeTabId ? tabs.get(activeTabId) : null);
  if (pendingSessionId && target && target.mode === 'pending') target.sessionProfileId = null;
  pendingSessionName = null;
  pendingSessionId = null;
  (document.getElementById('remember-password') as HTMLInputElement).checked = false;
  pendingPaneTarget = null;
}
function ensurePendingTab() {
  // The picker always operates on the current tab if it's already
  // pending (opened from a tab's own landing view); otherwise it
  // creates a fresh pending tab first (opened from the Sessions menu).
  const current = activeTabId ? tabs.get(activeTabId) : null;
  if (current && current.mode === 'pending' && !current.isHome) return current;
  const tab = createPendingTab();
  switchToTab(tab.id);
  return tab;
}

document.getElementById('menu-new-session')!.addEventListener('click', () => {
  closeAllMenus();
  ensurePendingTab();
  openSessionPicker();
});
document.getElementById('home-new-editor-top')!.addEventListener('click', () => {
  newEditorSession();
});
document.getElementById('menu-new-editor')!.addEventListener('click', () => {
  closeAllMenus();
  newEditorSession();
});
document.getElementById('new-session-btn')!.addEventListener('click', () => {
  ensurePendingTab();
  openSessionPicker();
});
document.getElementById('session-picker-close')!.addEventListener('click', closeSessionPicker);
document.getElementById('session-picker-overlay')!.addEventListener('click', (e) => {
  if (e.target === document.getElementById('session-picker-overlay')) closeSessionPicker();
});
document.getElementById('picker-ssh')!.addEventListener('click', () => {
  document.getElementById('picker-grid')!.style.display = 'none';
  document.getElementById('picker-ssh-fields')!.style.display = 'flex';
});
document.getElementById('picker-serial')!.addEventListener('click', () => {
  document.getElementById('picker-grid')!.style.display = 'none';
  document.getElementById('picker-serial-fields')!.style.display = 'flex';
});
document.getElementById('picker-telnet')!.addEventListener('click', () => {
  closeSessionPicker();
  newTelnetSession();
});
document.getElementById('picker-rdp')!.addEventListener('click', () => {
  document.getElementById('picker-grid')!.style.display = 'none';
  document.getElementById('picker-rdp-fields')!.style.display = 'flex';
  // The OS username, the same default the SSH form offers and for the
  // same reason: on a domain it is usually the right answer, and it is
  // never written over something already typed.
  const userField = document.getElementById('rdp-user') as HTMLInputElement;
  if (!userField.value) {
    App.GetOSUsername().then((name) => {
      if (name && !userField.value) userField.value = name;
    }).catch(() => {});
  }
  (document.getElementById('rdp-host') as HTMLInputElement).focus();
});
document.getElementById('rdp-connect')!.addEventListener('click', async () => {
  const profile = rdpProfileFromPicker();
  if (!profile) {
    reportRDPError('A host is required.');
    return;
  }
  if (!pendingPaneTarget) ensurePendingTab();
  await connectRDPInActiveTab(profile);
});
document.getElementById('picker-rdp-fields')!.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
    e.preventDefault();
    document.getElementById('rdp-connect')!.click();
  }
});
document.getElementById('picker-vnc')!.addEventListener('click', () => {
  document.getElementById('picker-grid')!.style.display = 'none';
  document.getElementById('picker-vnc-fields')!.style.display = 'flex';
  (document.getElementById('vnc-host') as HTMLInputElement).focus();
});
document.getElementById('vnc-connect')!.addEventListener('click', async () => {
  const profile = vncProfileFromPicker();
  if (!profile) {
    reportVNCError('A host is required.');
    return;
  }
  if (!pendingPaneTarget) ensurePendingTab();
  await connectVNCInActiveTab(profile);
});
document.getElementById('picker-vnc-fields')!.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
    e.preventDefault();
    document.getElementById('vnc-connect')!.click();
  }
});
document.getElementById('picker-editor')!.addEventListener('click', () => {
  // The action first: it reads the split pane the picker was opened
  // for, and closing the picker lets that target go.
  newEditorSession();
  closeSessionPicker();
});
document.getElementById('serial-connect')!.addEventListener('click', async () => {
  const portName = (document.getElementById('serial-port') as HTMLInputElement).value;
  const baud = parseInt((document.getElementById('serial-baud') as HTMLSelectElement).value, 10);
  if (!portName) return;
  await connectSerialInActiveTab(portName, baud);
});
document.getElementById('picker-shell')!.addEventListener('click', () => {
  // SPE-92: ensurePendingTab would wrongly create/switch to a whole new
  // tab when this picker was actually opened for a split pane, only
  // needed for the ordinary "New Session" flow.
  if (!pendingPaneTarget) ensurePendingTab();
  // Started before the picker closes, for the same reason as the editor
  // item above: the pane target is read on the way in.
  void startLocalShellInActiveTab('', 'Local shell');
  closeSessionPicker();
});
document.getElementById('menu-new-folder')!.addEventListener('click', () => {
  closeAllMenus();
  createNewFolder();
});

// View menu
function toggleSidebar() {
  const app = document.getElementById('app')!;
  app.style.gridTemplateColumns = '';
  const collapsed = app.classList.toggle('sidebar-collapsed');
  app.style.setProperty('--sw', collapsed ? '0px' : (sidebarWidth ? `${sidebarWidth}px` : '220px'));
  app.style.setProperty('--rsw', collapsed ? '0px' : '5px');
  document.getElementById('sidebar-expand-btn')!.style.display = collapsed ? 'flex' : 'none';
  refitActiveTerminal();
}
document.getElementById('menu-toggle-sidebar')!.addEventListener('click', () => {
  closeAllMenus();
  toggleSidebar();
});

// SPE-92: split-pane layouts. Ctrl+Shift+D / Ctrl+Shift+Enter / Ctrl+Shift+W
// / Alt+Arrow also drive these, see the keyboard handler in
// createTerminalForSession.
function currentTabForLayout(): Tab | null {
  return activeTabId ? (tabs.get(activeTabId) ?? null) : null;
}
document.getElementById('menu-layout-single')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = currentTabForLayout();
  if (tab) setTabLayout(tab, 'single');
});
document.getElementById('menu-layout-2v')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = currentTabForLayout();
  if (tab) setTabLayout(tab, '2v');
});
document.getElementById('menu-layout-2h')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = currentTabForLayout();
  if (tab) setTabLayout(tab, '2h');
});
document.getElementById('menu-layout-4')!.addEventListener('click', () => {
  closeAllMenus();
  const tab = currentTabForLayout();
  if (tab) setTabLayout(tab, '4');
});

// SPE-95: distinct from window maximize, hides all chrome (menu bar,
// title bar) and uses the whole screen, matching F11 convention. F11
// itself is safe to claim globally, unlike some of the other shortcuts
// tonight (Ctrl+B/tmux etc.), it's not a meaningful readline/shell
// binding anywhere.
async function toggleFullscreen() {
  const isFull = await runtime.WindowIsFullscreen();
  if (isFull) runtime.WindowUnfullscreen();
  else runtime.WindowFullscreen();
}
document.getElementById('menu-toggle-fullscreen')!.addEventListener('click', () => {
  closeAllMenus();
  toggleFullscreen();
});

// SPE-91: viewable keyboard shortcuts reference. Built from a single
// source list here rather than duplicated across the View menu's
// inline hints, this list is the intentionally complete one (zoom,
// disconnect, paste, close pane, pane navigation, the disconnected-
// panel-only keys), several of which aren't shown anywhere else in the
// UI. Deliberately does NOT bind a new key (like a bare "?") to open
// this itself: Xpecter's whole surface is terminal input, and a bare
// single-key binding would swallow a character real shells/programs
// need to receive, the same reasoning already documented for why
// Ctrl+B isn't used bare for the sidebar toggle below. Menu-only is
// the safe choice here.
// Cmd label on macOS, Ctrl everywhere else, matching the actual
// runtime check (e.ctrlKey || e.metaKey) that treats them
// interchangeably throughout this file.
const SHORTCUT_MOD = navigator.platform.toLowerCase().includes('mac') ? 'Cmd' : 'Ctrl';
const SHORTCUT_GROUPS: { title: string; items: [ShortcutId | null, string][] }[] = [
  {
    title: 'Session',
    items: [
      ['disconnect', 'Disconnect active session'],
      ['paste', 'Paste'],
      ['saveOutput', 'Save terminal output to a file'],
      ['print', 'Print terminal output (or the open document)'],
      ['find', 'Find in terminal output'],
    ],
  },
  {
    title: 'View',
    items: [
      ['sidebar', 'Toggle sidebar'],
      ['zoomIn', 'Zoom in'],
      ['zoomOut', 'Zoom out'],
      ['resetZoom', 'Reset zoom'],
      ['fullscreen', 'Toggle fullscreen'],
    ],
  },
  {
    title: 'Panes',
    items: [
      ['splitVertical', 'Split vertical / 4-pane grid'],
      ['splitHorizontal', 'Split horizontal / 4-pane grid'],
      ['closePane', 'Close active pane'],
    ],
  },
  {
    title: 'Tabs',
    items: [
      [null, 'Ctrl+Tab / Ctrl+Shift+Tab: next / previous tab'],
      [null, 'Ctrl+1 … Ctrl+8: that tab; Ctrl+9: the last tab'],
    ],
  },
  {
    title: 'Text editor session',
    items: [
      [null, `New file (${SHORTCUT_MOD}+N)`],
      [null, `Open file (${SHORTCUT_MOD}+O)`],
      [null, `Save (${SHORTCUT_MOD}+S)`],
      [null, `Save as (${SHORTCUT_MOD}+Shift+S)`],
      [null, `Close file (${SHORTCUT_MOD}+W)`],
      [null, `Go to file (${SHORTCUT_MOD}+P)`],
      [null, `Command palette (${SHORTCUT_MOD}+Shift+P)`],
      [null, `Find / replace (${SHORTCUT_MOD}+F / ${SHORTCUT_MOD}+H)`],
      [null, `Go to line (${SHORTCUT_MOD}+G)`],
      [null, `Next / previous file (${SHORTCUT_MOD}+PageDown / PageUp)`],
      [null, 'Toggle word wrap (Alt+Z)'],
    ],
  },
  {
    title: 'Disconnected session panel',
    items: [
      [null, 'Reconnect (R)'],
      [null, 'Save session output (S)'],
      [null, 'Close pane (Enter)'],
    ],
  },
];

function renderShortcutsDialog() {
  const content = document.getElementById('shortcuts-content')!;
  content.innerHTML = '';
  for (const group of SHORTCUT_GROUPS) {
    const groupEl = document.createElement('div');
    groupEl.className = 'shortcut-group';
    const titleEl = document.createElement('div');
    titleEl.className = 'shortcut-group-title';
    titleEl.textContent = group.title;
    groupEl.appendChild(titleEl);
    for (const [id, label] of group.items) {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const labelEl = document.createElement('span');
      labelEl.textContent = label;
      const keysEl = document.createElement(id ? 'button' : 'span');
      keysEl.className = 'shortcut-keys';
      keysEl.textContent = id ? formatShortcut(shortcuts[id]) : label.match(/\(([^)]+)\)$/)?.[1] ?? '';
      if (id) {
        (keysEl as HTMLButtonElement).type = 'button';
        keysEl.title = 'Click to change shortcut';
        (keysEl as HTMLButtonElement).onclick = () => captureShortcut(id, keysEl as HTMLButtonElement);
      }
      row.appendChild(labelEl);
      row.appendChild(keysEl);
      groupEl.appendChild(row);
    }
    content.appendChild(groupEl);
  }
}

function formatShortcut(binding: ShortcutBinding): string {
  const parts = [];
  if (binding.ctrl) parts.push(SHORTCUT_MOD);
  if (binding.shift) parts.push('Shift');
  if (binding.alt) parts.push('Alt');
  parts.push(binding.key === ' ' ? 'Space' : binding.key);
  return parts.join('+');
}

function captureShortcut(id: ShortcutId, button: HTMLButtonElement) {
  button.textContent = 'Press keys...';
  const capture = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      document.removeEventListener('keydown', capture, true);
      renderShortcutsDialog();
      return;
    }
    if (['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return;
    shortcuts[id] = {
      ctrl: event.ctrlKey || event.metaKey,
      shift: event.shiftKey,
      alt: event.altKey,
      key: event.key,
    };
    saveShortcuts();
    document.removeEventListener('keydown', capture, true);
    renderShortcutsDialog();
  };
  document.addEventListener('keydown', capture, true);
}

function openShortcutsDialog() {
  renderShortcutsDialog();
  document.getElementById('shortcuts-overlay')!.classList.add('open');
}
function closeShortcutsDialog() {
  document.getElementById('shortcuts-overlay')!.classList.remove('open');
}
document.getElementById('menu-keyboard-shortcuts')!.addEventListener('click', () => {
  closeAllMenus();
  openShortcutsDialog();
});
document.getElementById('shortcuts-close')!.addEventListener('click', closeShortcutsDialog);
document.getElementById('shortcuts-overlay')!.addEventListener('click', (e) => {
  if (e.target === document.getElementById('shortcuts-overlay')) closeShortcutsDialog();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('shortcuts-overlay')!.classList.contains('open')) {
    closeShortcutsDialog();
  }
});

document.getElementById('sidebar-expand-btn')!.addEventListener('click', toggleSidebar);

// --- Config import/export (SPE-93) ---
document.getElementById('menu-export-config')!.addEventListener('click', async () => {
  closeAllMenus();
  try {
    const path = await App.ExportConfigFile();
    if (path) alert(`Exported configuration to:\n${path}`);
  } catch (err) {
    alert(`Export failed: ${err}`);
  }
});
// An import is two different operations wearing one name, and confirm()
// can only offer one of them. Merge adds a file alongside what is here;
// Replace makes this machine match the file, which is what restoring
// actually means and the only one that is safe to repeat.
function askImportMode(): Promise<'merge' | 'replace' | 'cancel'> {
  return new Promise((resolve) => {
    buildDialog({
      title: 'Import configuration',
      tone: 'warning',
      onDismiss: () => resolve('cancel'),
      fill: (body) => {
        dialogText(body, 'Replace makes this machine match the file exactly. Everything saved here now is cleared first, so restoring the same file twice leaves the same result both times.');
        dialogText(body, 'Merge keeps what is already here and adds the file alongside it. Importing the same file twice this way leaves two of everything.');
        dialogText(body, 'Either way, appearance settings come from the file. Passwords are never written to a configuration file, so password-authenticated sessions will ask for theirs again.', 'warn');
      },
      actions: [
        { label: 'Replace', kind: 'danger', run: () => resolve('replace') },
        { label: 'Cancel', kind: 'secondary', run: () => resolve('cancel') },
        { label: 'Merge', run: () => resolve('merge') },
      ],
    });
  });
}

// Everything an import or reset can touch. renderFolderList was missing
// from these paths, so imported pinned folders only appeared after a
// restart.
async function refreshAfterConfigChange() {
  await Promise.all([
    loadSettingsAndApply(),
    renderSessionList(),
    renderLocalShellProfilesMenu(),
    renderFolderList(),
  ]);
}

document.getElementById('menu-import-config')!.addEventListener('click', async () => {
  closeAllMenus();
  const mode = await askImportMode();
  if (mode === 'cancel') return;
  try {
    const path = await App.ImportConfigFile(mode === 'replace');
    if (!path) return;
    await refreshAfterConfigChange();
    alert(`Imported configuration from:\n${path}`);
  } catch (err) {
    alert(`Import failed: ${err}`);
  }
});
document.getElementById('menu-export-encrypted-config')!.addEventListener('click', async () => {
  closeAllMenus();
  const passphrase = prompt('Passphrase for encrypted configuration:');
  if (!passphrase) return;
  try {
    const path = await App.ExportEncryptedConfigFile(passphrase);
    if (path) alert(`Exported encrypted configuration to:\n${path}`);
  } catch (err) {
    alert(`Encrypted export failed: ${err}`);
  }
});
document.getElementById('menu-import-encrypted-config')!.addEventListener('click', async () => {
  closeAllMenus();
  // Mode first, then the passphrase: asking for a passphrase and then
  // asking whether they meant it puts the irreversible question after
  // the tedious one.
  const mode = await askImportMode();
  if (mode === 'cancel') return;
  const passphrase = prompt('Passphrase for encrypted configuration:');
  if (!passphrase) return;
  try {
    const path = await App.ImportEncryptedConfigFile(passphrase, mode === 'replace');
    if (!path) return;
    await refreshAfterConfigChange();
    alert(`Imported encrypted configuration from:\n${path}`);
  } catch (err) {
    alert(`Encrypted import failed: ${err}`);
  }
});

// Erasing everything is the half of "move my sessions to another
// machine" that export/import never had: without it you can carry a
// config away but not hand the machine on clean, and a merge-only
// import onto a machine that still has the old data just duplicates it.
document.getElementById('menu-reset-all')!.addEventListener('click', () => {
  closeAllMenus();
  buildDialog({
    title: 'Erase all saved data',
    tone: 'danger',
    onDismiss: () => {},
    fill: (body) => {
      dialogText(body, 'This clears every saved session, session group, local shell profile and pinned folder, and returns appearance settings to their defaults.', 'danger');
      dialogText(body, 'A backup is written first and nothing is erased unless that succeeds, so this can be undone from Restore from backup.');
      dialogText(body, 'Open sessions are not disconnected, and nothing on any remote host is touched.');
    },
    actions: [
      {
        label: 'Erase everything',
        kind: 'danger',
        run: () => {
          void (async () => {
            try {
              const backup = await App.ResetConfiguration();
              await refreshAfterConfigChange();
              alert(`Xpecter has been reset.\n\nA backup was saved first, as:\n${backup}\n\nRestore from backup will put it all back.`);
            } catch (err) {
              alert(`Reset failed: ${err}`);
            }
          })();
        },
      },
      { label: 'Cancel', kind: 'secondary', run: () => {} },
    ],
  });
});
document.getElementById('menu-import-mobaxterm')!.addEventListener('click', async () => {
  closeAllMenus();
  try {
    const result = await App.ImportMobaXtermSessions();
    if (result.path) {
      await renderSessionList();
      alert(`Imported ${result.count} MobaXterm session(s). Passwords were not imported.`);
    }
  } catch (err) {
    alert(`MobaXterm import failed: ${err}`);
  }
});

document.getElementById('menu-import-putty')!.addEventListener('click', async () => {
  closeAllMenus();
  try {
    const result = await App.ImportPuTTYSessions();
    await renderSessionList();
    alert(`Imported ${result.count} PuTTY session(s). Passwords are not imported (PuTTY does not store them), and .ppk key files are left out because Xpecter reads OpenSSH keys: those sessions use the agent, so run Pageant or convert the key with PuTTYgen.`);
  } catch (err) {
    alert(`PuTTY import failed: ${err}`);
  }
});

document.getElementById('menu-import-sshconfig')!.addEventListener('click', async () => {
  closeAllMenus();
  try {
    const result = await App.ImportSSHConfig();
    if (result.path) {
      await renderSessionList();
      alert(`Imported ${result.count} host(s) from the SSH config, including any ProxyJump as a jump host.`);
    }
  } catch (err) {
    alert(`SSH config import failed: ${err}`);
  }
});

// --- Restore from automatic backup (SPE-87) ---
// filenameToLabel parses the "xpecter-backup-YYYYMMDD-HHMMSS.json"
// format written by config.BackupIfDue (Go side) into a readable local
// date/time for display, purely cosmetic, doesn't affect which file
// actually gets restored (that's always the exact filename passed to
// App.RestoreBackup).
function backupFilenameToLabel(filename: string): string {
  const match = filename.match(/^xpecter-backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.json$/);
  if (!match) return filename;
  const [, y, mo, d, h, mi, s] = match;
  // The Go side writes these in UTC (time.Now().UTC()), constructed
  // here as a UTC instant too so toLocaleString() converts it to the
  // viewer's actual local time rather than misreading it as already-local.
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
  return date.toLocaleString();
}

async function openBackupRestoreDialog() {
  const list = document.getElementById('backup-restore-list')!;
  list.innerHTML = '';
  let backups: string[] = [];
  try {
    backups = await App.ListBackups();
  } catch {
    // No backups directory yet (fresh install, never reached the
    // 24h-since-last-backup mark) isn't an error worth surfacing,
    // just show the empty state below.
  }
  if (backups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'backup-empty';
    empty.textContent = 'No automatic backups yet. Xpecter creates one at most once a day.';
    list.appendChild(empty);
  } else {
    for (const filename of backups) {
      const row = document.createElement('div');
      row.className = 'backup-row';
      row.textContent = backupFilenameToLabel(filename);
      row.addEventListener('click', async () => {
        // Restoring REPLACES current Settings/Sessions/Groups/Local
        // shell profiles outright (config.RestoreBackup), unlike
        // Import Configuration's merge, so this confirm is
        // deliberately more blunt about what's about to happen.
        if (!confirm(`Restore this backup?\n\n${backupFilenameToLabel(filename)}\n\nThis replaces your current saved sessions, folders, local shell profiles, and appearance settings with what's in this backup. This cannot be undone.`)) {
          return;
        }
        try {
          await App.RestoreBackup(filename);
          // The same refresh an import gets, pinned folders included:
          // the restore put them back but this list did not redraw.
          await refreshAfterConfigChange();
          closeBackupRestoreDialog();
          alert('Backup restored.');
        } catch (err) {
          alert(`Restore failed: ${err}`);
        }
      });
      list.appendChild(row);
    }
  }
  document.getElementById('backup-restore-overlay')!.classList.add('open');
}
function closeBackupRestoreDialog() {
  document.getElementById('backup-restore-overlay')!.classList.remove('open');
}
document.getElementById('menu-restore-backup')!.addEventListener('click', () => {
  closeAllMenus();
  openBackupRestoreDialog();
});
document.getElementById('backup-restore-close')!.addEventListener('click', closeBackupRestoreDialog);
document.getElementById('backup-restore-overlay')!.addEventListener('click', (e) => {
  if (e.target === document.getElementById('backup-restore-overlay')) closeBackupRestoreDialog();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('backup-restore-overlay')!.classList.contains('open')) {
    closeBackupRestoreDialog();
  }
});

// Tools menu: platform-aware, hide Command Prompt/PowerShell on non-Windows
platformPromise.then((platform) => {
  if (platform !== 'windows') {
    document.getElementById('menu-tool-cmd')!.classList.add('disabled');
    document.getElementById('menu-tool-powershell')!.classList.add('disabled');
  }
});
document.getElementById('menu-tool-terminal')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalShellTab('', 'Terminal');
});
document.getElementById('menu-tool-cmd')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalShellTab('cmd.exe', 'Command Prompt');
});
document.getElementById('menu-tool-powershell')!.addEventListener('click', () => {
  closeAllMenus();
  newLocalShellTab('powershell.exe', 'PowerShell');
});
document.getElementById('menu-tool-text-editor')!.addEventListener('click', () => {
  closeAllMenus();
  newFileInEditor();
});
document.getElementById('menu-tool-forwarding')!.addEventListener('click', openForwardManager);
document.getElementById('menu-tool-nettools')!.addEventListener('click', () => {
  closeAllMenus();
  document.getElementById('scan-results')!.innerHTML = '';
  document.getElementById('nettools-overlay')!.classList.add('open');
});
document.getElementById('nettools-close')!.addEventListener('click', closeNetTools);
document.getElementById('nettools-overlay')!.addEventListener('mousedown', (e) => {
  if (e.target === document.getElementById('nettools-overlay')) closeNetTools();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('nettools-overlay')!.classList.contains('open')) {
    closeNetTools();
  }
});

function closeNetTools() {
  document.getElementById('nettools-overlay')!.classList.remove('open');
}

document.getElementById('wol-send')!.addEventListener('click', async () => {
  const mac = (document.getElementById('wol-mac') as HTMLInputElement).value.trim();
  const broadcast = (document.getElementById('wol-broadcast') as HTMLInputElement).value.trim();
  if (!mac) { flashStatus('A MAC address is required', true); return; }
  try {
    await App.WakeOnLAN(mac, broadcast);
    flashStatus(`Magic packet sent to ${mac}`);
  } catch (err) {
    flashStatus(`Wake-on-LAN failed: ${err}`, true);
  }
});

// Turns "22,80,443,8000-8010" into a de-duplicated, sorted, capped list
// of ports. A malformed piece is skipped rather than failing the whole
// scan, and the 4096 cap matches what the backend will accept.
function parsePortSpec(spec: string): number[] {
  const ports = new Set<number>();
  for (const piece of spec.split(',')) {
    const part = piece.trim();
    if (!part) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (range) {
      const lo = Number(range[1]);
      const hi = Number(range[2]);
      if (lo >= 1 && hi <= 65535 && lo <= hi) {
        for (let p = lo; p <= hi && ports.size < 4096; p += 1) ports.add(p);
      }
      continue;
    }
    const one = Number(part);
    if (Number.isInteger(one) && one >= 1 && one <= 65535) ports.add(one);
  }
  return Array.from(ports).sort((a, b) => a - b).slice(0, 4096);
}

document.getElementById('scan-run')!.addEventListener('click', async () => {
  const host = (document.getElementById('scan-host') as HTMLInputElement).value.trim();
  const ports = parsePortSpec((document.getElementById('scan-ports') as HTMLInputElement).value);
  const results = document.getElementById('scan-results')!;
  if (!host) { flashStatus('A host is required', true); return; }
  if (ports.length === 0) { flashStatus('Enter ports to scan, e.g. 22,80,443', true); return; }
  results.textContent = `Scanning ${ports.length} ${ports.length === 1 ? 'port' : 'ports'} on ${host}…`;
  let open: number[];
  try {
    open = await App.ScanPorts(host, ports);
  } catch (err) {
    results.textContent = '';
    flashStatus(`Scan failed: ${err}`, true);
    return;
  }
  results.innerHTML = '';
  const summary = document.createElement('div');
  if (open.length === 0) {
    summary.className = 'nt-none';
    summary.textContent = `No open ports among the ${ports.length} scanned on ${host}.`;
  } else {
    summary.className = 'nt-open';
    summary.textContent = `Open on ${host}: ${open.join(', ')}`;
  }
  results.appendChild(summary);
});
document.getElementById('forward-close')!.addEventListener('click', closeForwardManager);
document.getElementById('forward-overlay')!.addEventListener('mousedown', (e) => {
  if (e.target === document.getElementById('forward-overlay')) closeForwardManager();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('forward-overlay')!.classList.contains('open')) {
    closeForwardManager();
  }
});

// --- Port forwarding: a visual manager over StartLocalForward ---
//
// The backend has always been able to bind a local port and tunnel it
// through a live SSH session (App.StartLocalForward); this is the panel
// that drives it. A forward is bound to a session, not saved: it lives
// as long as the session does and is torn down with it, so there is
// nothing to persist. The list is held here because the backend hands
// back an opaque id and offers no enumeration of its own.
type ActiveForward = {
  id: string;
  kind: 'local' | 'dynamic' | 'remote';
  sessionBackendId: string;
  sessionLabel: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  localHost?: string;
};
const activeForwards: ActiveForward[] = [];

function liveSSHSessions(): Session[] {
  const out: Session[] = [];
  for (const tab of tabs.values()) {
    for (const s of allSessions(tab)) {
      if (s.mode === 'ssh' && s.status === 'connected' && !s.stopped && s.backendId) out.push(s);
    }
  }
  return out;
}

async function stopForwardsForSession(backendId: string) {
  for (const fwd of activeForwards.filter((f) => f.sessionBackendId === backendId)) {
    try {
      await App.StopForward(fwd.id);
    } catch {
      // The session is going away regardless; a failed stop is not worth
      // blocking its teardown.
    }
    const index = activeForwards.indexOf(fwd);
    if (index >= 0) activeForwards.splice(index, 1);
  }
}

function openForwardManager() {
  closeAllMenus();
  renderForwardManager();
  document.getElementById('forward-overlay')!.classList.add('open');
}

function closeForwardManager() {
  document.getElementById('forward-overlay')!.classList.remove('open');
}

function fwdInput(className: string, placeholder: string, numeric: boolean): HTMLInputElement {
  const el = document.createElement('input');
  el.className = `dialog-field ${className}`;
  el.placeholder = placeholder;
  if (numeric) el.type = 'number';
  return el;
}

function renderForwardManager() {
  const body = document.getElementById('forward-body')!;
  body.innerHTML = '';
  const sessions = liveSSHSessions();

  if (sessions.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fwd-empty';
    empty.textContent = 'Connect an SSH session first — a forward is tunnelled through one.';
    body.appendChild(empty);
  } else {
    const targetRow = document.createElement('div');
    targetRow.className = 'fwd-target';
    targetRow.append('Through: ');
    const select = document.createElement('select');
    select.className = 'dialog-field';
    for (const s of sessions) {
      const opt = document.createElement('option');
      opt.value = s.backendId!;
      opt.textContent = s.label;
      select.appendChild(opt);
    }
    targetRow.appendChild(select);
    body.appendChild(targetRow);

    const form = document.createElement('div');
    form.className = 'fwd-form';
    const kind = document.createElement('select');
    kind.className = 'dialog-field';
    for (const option of FORWARD_KINDS) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      kind.appendChild(el);
    }
    const local = fwdInput('fwd-local', 'Local port', true);
    const arrow = document.createElement('span');
    arrow.className = 'sep';
    arrow.textContent = '→';
    const rhost = fwdInput('fwd-rhost', 'remote host', false);
    const colon = document.createElement('span');
    colon.className = 'sep';
    colon.textContent = ':';
    const rport = fwdInput('fwd-rport', 'port', true);
    const lhost = fwdInput('fwd-lhost', 'deliver to (127.0.0.1)', false);
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'fwd-add';
    add.textContent = 'Add forward';
    add.onclick = () => { void addForward(select.value, kind.value as 'local' | 'dynamic' | 'remote', local, rhost, rport, lhost); };
    const note = document.createElement('div');
    note.className = 'fwd-note';
    const layout = () => {
      const k = kind.value;
      // The fields in the order each kind reads: a local forward maps a
      // local port to a remote address, a SOCKS proxy needs only a port,
      // a remote forward maps a host port to a local address.
      form.innerHTML = '';
      if (k === 'dynamic') {
        form.append(kind, local, add);
        note.textContent = 'Binds 127.0.0.1:<local port> as a SOCKS5 proxy. Point a browser or any SOCKS-aware program at it and its connections leave from the host, so the whole far network is reachable.';
      } else if (k === 'remote') {
        rport.placeholder = 'host port';
        form.append(kind, rport, arrow, lhost, colon, local, add);
        note.textContent = 'Asks the host to listen on <host port> and delivers each connection to this machine. Whether the host port is reachable from beyond the host is the server\'s GatewayPorts setting.';
      } else {
        rport.placeholder = 'port';
        form.append(kind, local, arrow, rhost, colon, rport, add);
        note.textContent = 'Binds 127.0.0.1:<local> and forwards it through the session to <remote host>:<port>. Reach a service on the far network as if it were local.';
      }
    };
    kind.onchange = layout;
    layout();
    body.appendChild(form);
    body.appendChild(note);
  }

  const list = document.createElement('div');
  list.className = 'fwd-list';
  if (activeForwards.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fwd-empty';
    empty.textContent = 'No active forwards.';
    list.appendChild(empty);
  } else {
    for (const fwd of activeForwards) {
      const row = document.createElement('div');
      row.className = 'fwd-row';
      const desc = document.createElement('span');
      desc.className = 'fwd-desc';
      const text = document.createElement('b');
      text.textContent = describeForward(fwd);
      desc.appendChild(text);
      desc.append(`  via ${fwd.sessionLabel}`);
      row.appendChild(desc);
      // A forward on a session that came from a saved profile can be
      // kept with it, so it starts on its own next time.
      const owner = sessionByBackendId(fwd.sessionBackendId);
      const profile = owner ? profileFor(owner) : undefined;
      if (profile) {
        const keep = document.createElement('span');
        keep.className = 'fwd-stop';
        keep.textContent = '📌';
        keep.title = `Start this forward every time ${profile.name} connects`;
        keep.onclick = () => { void saveForwardWithProfile(profile, fwd); };
        row.appendChild(keep);
      }
      const stop = document.createElement('span');
      stop.className = 'fwd-stop';
      stop.textContent = '✕';
      stop.title = 'Stop this forward';
      stop.onclick = () => { void stopForwardEntry(fwd.id); };
      row.appendChild(stop);
      list.appendChild(row);
    }
  }
  body.appendChild(list);
}

async function addForward(sessionBackendId: string, kind: 'local' | 'dynamic' | 'remote', local: HTMLInputElement, rhost: HTMLInputElement, rport: HTMLInputElement, lhost: HTMLInputElement) {
  const localPort = parseInt(local.value, 10);
  const remoteHost = rhost.value.trim();
  const remotePort = parseInt(rport.value, 10);
  const localHost = lhost.value.trim() || '127.0.0.1';
  const validPort = (n: number) => n >= 1 && n <= 65535;
  if (!validPort(localPort)) { flashStatus('A valid local port is required', true); return; }
  if (kind === 'local' && !remoteHost) { flashStatus('A remote host is required', true); return; }
  if (kind !== 'dynamic' && !validPort(remotePort)) { flashStatus(`A valid ${kind === 'remote' ? 'host' : 'remote'} port is required`, true); return; }
  const session = liveSSHSessions().find((s) => s.backendId === sessionBackendId);
  if (!session) { flashStatus('That session is no longer connected', true); renderForwardManager(); return; }
  const spec: SavedForward = { kind, localPort, remoteHost: kind === 'local' ? remoteHost : undefined, remotePort: kind === 'dynamic' ? undefined : remotePort, localHost: kind === 'remote' ? localHost : undefined };
  let id: string;
  try {
    if (kind === 'dynamic') id = await App.StartDynamicForward(sessionBackendId, localPort);
    else if (kind === 'remote') id = await App.StartRemoteForward(sessionBackendId, remotePort, localHost, localPort);
    else id = await App.StartLocalForward(sessionBackendId, localPort, remoteHost, remotePort);
  } catch (err) {
    flashStatus(`Could not start forward: ${err}`, true);
    return;
  }
  activeForwards.push({ id, kind, sessionBackendId, sessionLabel: session.label, localPort, remoteHost, remotePort, localHost: kind === 'remote' ? localHost : undefined });
  local.value = '';
  rhost.value = '';
  rport.value = '';
  lhost.value = '';
  flashStatus(`Forwarding ${describeForward(spec)}`);
  renderForwardManager();
}

async function saveForwardWithProfile(profile: SessionProfile, fwd: ActiveForward) {
  const spec: SavedForward = {
    kind: fwd.kind, localPort: fwd.localPort,
    remoteHost: fwd.kind === 'local' ? fwd.remoteHost : undefined,
    remotePort: fwd.kind === 'dynamic' ? undefined : fwd.remotePort,
    localHost: fwd.kind === 'remote' ? fwd.localHost : undefined,
  };
  const existing = profile.forwards ?? [];
  if (existing.some((f) => describeForward(f) === describeForward(spec))) {
    flashStatus(`${profile.name} already starts that forward`);
    return;
  }
  try {
    await App.SaveSession({ ...profile, forwards: [...existing, spec] });
    await renderSessionList();
    flashStatus(`${describeForward(spec)} will start with ${profile.name}`);
  } catch (err) {
    flashStatus(`Could not save the forward: ${err}`, true);
  }
}

async function stopForwardEntry(id: string) {
  try {
    await App.StopForward(id);
  } catch (err) {
    flashStatus(`Could not stop forward: ${err}`, true);
  }
  const index = activeForwards.findIndex((f) => f.id === id);
  if (index >= 0) activeForwards.splice(index, 1);
  renderForwardManager();
}

renderSessionList();

let sidebarWidth: number | null = null;

// SPE-103: the sidebar is the only resizable pane now, the editor's old
// right-hand column having become a session tab.
function setupSidebarResize(minWidth: number) {
  const handle = document.getElementById('resize-sidebar')!;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const app = document.getElementById('app')!;
    const startX = e.clientX;
    const startWidth = document.getElementById('sidebar')!.getBoundingClientRect().width;
    handle.classList.add('dragging');
    handle.setPointerCapture(e.pointerId);

    const onPointerMove = (moveEvent: PointerEvent) => {
      sidebarWidth = Math.max(minWidth, startWidth + moveEvent.clientX - startX);
      app.style.setProperty('--sw', `${sidebarWidth}px`);
    };

    const finishResize = () => {
      handle.classList.remove('dragging');
      handle.removeEventListener('pointermove', onPointerMove);
      handle.removeEventListener('pointerup', finishResize);
      handle.removeEventListener('pointercancel', finishResize);
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      refitActiveTerminal();
    };
    handle.addEventListener('pointermove', onPointerMove);
    handle.addEventListener('pointerup', finishResize);
    handle.addEventListener('pointercancel', finishResize);
  });
}

setupSidebarResize(150);

// Closing the window asks about unsaved buffers first. The backend
// refuses the close and sends this event instead; the answer goes back
// through FinishCloseRequest. Acknowledged at once, before any dialog,
// so the backend knows the page is listening however long the person
// takes over the decision; a page that never acknowledges is treated as
// broken and the next close goes through.
runtime.EventsOn('app:close-requested', () => {
  void (async () => {
    await App.AcknowledgeCloseRequest();
    for (const tab of tabs.values()) {
      for (const session of allSessions(tab)) {
        if (session.mode !== 'editor') continue;
        const pane = editorPanes.get(session.id);
        if (!pane || !pane.docIds.some((docId) => editorDocs.get(docId)?.dirty)) continue;
        // Brought on screen so the dialog is about something visible.
        switchToTab(tab.id);
        if (!(await confirmCloseEditorSession(session))) {
          await App.FinishCloseRequest(false);
          return;
        }
      }
    }
    // The last word on what was open, before the window goes.
    persistWorkspace();
    await App.FinishCloseRequest(true);
  })();
});
App.ArmCloseGuard();

// What the page catches goes into the application log (applog.go),
// where a "it just stopped working" has a chance of being read later.
window.addEventListener('error', (event) => {
  App.LogFromFrontend('error', `${event.message} (${event.filename}:${event.lineno}:${event.colno})`).catch(() => {});
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason instanceof Error ? `${event.reason.message}\n${event.reason.stack ?? ''}` : String(event.reason);
  App.LogFromFrontend('error', `unhandled rejection: ${reason}`).catch(() => {});
});

// --- Reopening what was open ---
// The tab set is written as it changes (renderTabBar asks for it) and
// read back on the next launch, where Home offers it, or it is reopened
// outright, according to the setting. See workspace.ts for the shape.

type RestoreMode = 'ask' | 'always' | 'never';

function restoreMode(): RestoreMode {
  const stored = localStorage.getItem('xpecter-restore-mode');
  return stored === 'always' || stored === 'never' ? stored : 'ask';
}

function setRestoreMode(mode: RestoreMode) {
  localStorage.setItem('xpecter-restore-mode', mode);
  const select = document.getElementById('restore-mode-select') as HTMLSelectElement | null;
  if (select) select.value = mode;
}

function persistWorkspaceSoon() {
  if (restoringWorkspace) return;
  if (workspacePersistTimer) clearTimeout(workspacePersistTimer);
  workspacePersistTimer = setTimeout(() => {
    workspacePersistTimer = null;
    persistWorkspace();
  }, 500);
}

function persistWorkspace() {
  if (restoringWorkspace) return;
  const snapshot = captureWorkspace();
  // Until the previous launch's snapshot has been reopened or declined,
  // an empty tab set does not replace it: that is a fresh launch that
  // has not decided yet, not a decision.
  if (pendingWorkspaceRestore && snapshot.tabs.length === 0) return;
  try {
    localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage unavailable or full: there is nothing to do about it here.
  }
}

function captureWorkspace(): WorkspaceSnapshot {
  const specs: TabSpec[] = [];
  let activeTab = -1;
  for (const tab of tabs.values()) {
    if (tab.isHome) continue;
    const panes = allSessions(tab).map(paneSpecOf);
    if (!panes.some((pane) => pane !== null)) continue;
    if (tab.id === activeTabId) activeTab = specs.length;
    specs.push({
      label: tab.label,
      layout: tab.layout,
      splitX: tab.splitX,
      splitY: tab.splitY,
      focusedPaneIndex: tab.focusedPaneIndex,
      panes,
    });
  }
  return { version: 1, savedAt: new Date().toISOString(), activeTab, tabs: specs };
}

// What one pane is, as far as reopening it goes. An editor is read off
// its pane: the folder, and the local files open in it. Everything else
// recorded how it was started when it connected.
function paneSpecOf(session: Session): PaneSpec | null {
  if (session.mode === 'editor') {
    const pane = editorPanes.get(session.id);
    if (!pane) return null;
    const files: string[] = [];
    for (const docId of pane.docIds) {
      const doc = editorDocs.get(docId);
      if (doc?.path && doc.isLocal) files.push(doc.path);
    }
    if (!pane.folder && files.length === 0) return null;
    const active = pane.activeDocId ? editorDocs.get(pane.activeDocId) : null;
    return {
      kind: 'editor',
      label: session.label,
      folder: pane.folder,
      files,
      activeFile: active?.path && active.isLocal ? active.path : null,
    };
  }
  if (!session.origin) return null;
  return { ...session.origin, label: session.label };
}

async function restoreWorkspace(snapshot: WorkspaceSnapshot) {
  restoringWorkspace = true;
  pendingWorkspaceRestore = null;
  document.getElementById('home-restore-section')!.style.display = 'none';
  const created: Tab[] = [];
  try {
    for (const spec of snapshot.tabs) {
      const tab = createPendingTab();
      tab.label = spec.label;
      created.push(tab);
      switchToTab(tab.id);
      await restorePane(tab, tab, spec.panes[0] ?? null);
      // A split needs the tab's own session first; setTabLayout refuses
      // a still-pending tab, which a failed primary restore leaves.
      if (spec.layout !== 'single' && tab.mode !== 'pending' && tabs.has(tab.id)) {
        await setTabLayout(tab, spec.layout);
        tab.splitX = spec.splitX;
        tab.splitY = spec.splitY;
        applyPaneGridLayout(tab);
        for (let i = 0; i < tab.extraPanes.length; i += 1) {
          if (!tabs.has(tab.id)) break;
          switchToTab(tab.id);
          await restorePane(tab, tab.extraPanes[i], spec.panes[i + 1] ?? null);
        }
        if (tabs.has(tab.id)) focusPane(tab, Math.min(spec.focusedPaneIndex, tab.extraPanes.length));
      }
    }
  } finally {
    restoringWorkspace = false;
  }
  const wanted = snapshot.activeTab >= 0 ? created[snapshot.activeTab] : null;
  const active = wanted && tabs.has(wanted.id) ? wanted : created.find((tab) => tabs.has(tab.id));
  if (active) switchToTab(active.id);
  persistWorkspaceSoon();
  flashStatus(`Reopened ${describeWorkspace(snapshot)}`);
}

async function restorePane(tab: Tab, session: Session, spec: PaneSpec | null) {
  if (!spec) return;
  pendingPaneTarget = session === tab ? null : session;
  try {
    switch (spec.kind) {
      case 'local':
        await startLocalShellInActiveTab(spec.shell, spec.label, spec.dir);
        return;
      case 'serial':
        skipSerialSavePrompt = true;
        await connectSerialInActiveTab(spec.port, spec.baud);
        session.sessionProfileId = spec.sessionProfileId;
        return;
      case 'rdp':
        skipRDPSavePrompt = true;
        await connectRDPInActiveTab(spec.profile);
        session.sessionProfileId = spec.profile.id || null;
        return;
      case 'vnc':
        skipVNCSavePrompt = true;
        await connectVNCInActiveTab(spec.profile);
        session.sessionProfileId = spec.profile.id || null;
        return;
      case 'editor': {
        createEditorForSession(session, tab);
        const pane = editorPanes.get(session.id);
        if (!pane) return;
        if (spec.folder) await openFolder(pane, spec.folder);
        for (const file of spec.files) await openLocalFile(file, pane);
        const active = spec.activeFile ? findOpenDoc(spec.activeFile, true, null) : null;
        if (active) setActiveDoc(pane, active.id);
        return;
      }
      case 'ssh':
        await restoreSSHPane(tab, session, spec);
        return;
    }
  } catch (err) {
    flashStatus(`Could not reopen ${spec.label}: ${err}`, true);
  } finally {
    pendingPaneTarget = null;
  }
}

type SSHPaneSpec = Extract<PaneSpec, { kind: 'ssh' }>;

// An SSH pane comes back as its terminal with a "not connected yet"
// panel, then connects. If that needs a password nobody stored, the
// panel stays with R to try again, so a tab set full of hosts never
// stacks a dozen prompts on top of each other.
async function restoreSSHPane(tab: Tab, session: Session, spec: SSHPaneSpec) {
  session.mode = 'ssh';
  session.label = spec.label;
  session.sessionProfileId = spec.sessionProfileId;
  session.status = 'disconnected';
  session.origin = spec;
  createTerminalForSession(session, tab);
  session.reconnect = () => connectRestoredSSH(session, spec);
  showDisconnectPanel(session, `Reopened from your last session: ${spec.user}@${spec.host}.`, 'info');
  await connectRestoredSSH(session, spec);
}

async function connectRestoredSSH(session: Session, spec: SSHPaneSpec) {
  const req: ConnectRequest = {
    host: spec.host, port: spec.port, user: spec.user,
    keyPath: spec.keyPath, useAgent: spec.useAgent, internalAgent: spec.internalAgent, forwardAgent: spec.forwardAgent,
    x11: spec.x11, jumpHost: spec.jumpHost, terminalSpeed: spec.terminalSpeed,
  };
  const usesPassword = !spec.keyPath && !spec.useAgent && !spec.internalAgent;
  if (usesPassword) {
    const cacheKey = passwordCacheKey(spec.host, spec.port, spec.user);
    let password = passwordCache.get(cacheKey) ?? '';
    if (!password && appSettings.passwordStoreEnabled && spec.sessionProfileId) {
      password = await App.GetSessionPassword(spec.sessionProfileId).catch(() => '');
    }
    if (!password) {
      const typed = await promptForPassword(`${spec.user}@${spec.host}`);
      if (typed === null) return;
      password = typed;
    }
    req.password = password;
  }
  clearDisconnectPanel(session);
  await reconnectSSH(session, req, 'Connected.');
  if (session.status === 'connected' && req.password) {
    passwordCache.set(passwordCacheKey(spec.host, spec.port, spec.user), req.password);
  }
}

// A password for one host, asked in a dialog rather than the picker,
// which is one form for one connection at a time. Resolves null when
// cancelled.
function promptForPassword(target: string): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'password';
    input.placeholder = 'password';
    input.style.cssText = 'width:100%;box-sizing:border-box;';
    const dialog = buildDialog({
      title: `Password for ${target}`,
      onDismiss: () => resolve(null),
      fill: (body) => {
        dialogText(body, 'This session was reopened from your last launch. Enter its password to connect.');
        body.appendChild(input);
      },
      actions: [
        { label: 'Cancel', kind: 'secondary', run: () => resolve(null) },
        { label: 'Connect', run: () => resolve(input.value) },
      ],
    });
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const value = input.value;
      dialog.close();
      resolve(value);
    });
    input.focus();
  });
}

// Home's offer to reopen the previous launch's tabs.
function renderHomeRestoreOffer() {
  const section = document.getElementById('home-restore-section')!;
  const snapshot = pendingWorkspaceRestore;
  if (!snapshot) {
    section.style.display = 'none';
    return;
  }
  section.style.display = 'block';
  const card = document.getElementById('home-restore-card')!;
  card.innerHTML = '';
  const text = document.createElement('div');
  text.className = 'home-restore-text';
  const when = homeRelativeTime(snapshot.savedAt);
  text.textContent = `${describeWorkspace(snapshot)}${when ? ` · ${when}` : ''}`;
  const actions = document.createElement('div');
  actions.className = 'home-restore-actions';
  const reopen = document.createElement('button');
  reopen.textContent = 'Reopen';
  reopen.onclick = () => { void restoreWorkspace(snapshot); };
  const dismiss = document.createElement('button');
  dismiss.className = 'secondary';
  dismiss.textContent = 'Not now';
  dismiss.onclick = () => {
    pendingWorkspaceRestore = null;
    section.style.display = 'none';
    persistWorkspaceSoon();
  };
  const always = document.createElement('label');
  always.className = 'home-restore-always';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.onchange = () => setRestoreMode(box.checked ? 'always' : 'ask');
  always.append(box, ' Always reopen automatically');
  actions.append(reopen, dismiss, always);
  card.append(text, actions);
}

renderLocalShellProfileList();
renderFolderList();
renderLocalShellProfilesMenu();
