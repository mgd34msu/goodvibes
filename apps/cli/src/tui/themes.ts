import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSafeSgrSequence, stripAllAnsi } from './ansi-sanitize.ts';
import { interpolateHexRgb } from './splash.ts';
import { segmentGraphemes } from './width.ts';

/**
 * Full resolved truecolor design tokens matching GoodVibes v3 (`main:GOODVIBES_THEME`).
 *
 * The canvas background stays transparent (inherits the user's terminal background),
 * while opaque elevated surfaces use `backgroundPanel` (modals/overlays) and
 * `backgroundElement` (composer, user message cards, keycap pills).
 */
export interface TuiThemeTokens {
  readonly primary: string;
  readonly secondary: string;
  readonly accent: string;
  readonly error: string;
  readonly warning: string;
  readonly success: string;
  readonly info: string;
  readonly text: string;
  readonly textMuted: string;
  readonly textFaint: string;
  readonly selectedListItemText: string;
  readonly backgroundPanel: string;
  readonly backgroundElement: string;
  readonly backgroundSelected: string;
  readonly border: string;
  readonly borderActive: string;
  readonly borderSubtle: string;
  readonly brand: string;
  readonly brandEnd: string;
  readonly reasoning: string;
}

export interface TuiThemePalette {
  readonly id: string;
  readonly name: string;
  readonly accent: string;
  readonly heading: string;
  readonly muted: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly code: string;
  readonly border: string;
  readonly tokens?: TuiThemeTokens | undefined;
}

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const ITALIC = '\x1b[3m';

/** Default dark design tokens lifted directly from `main:GOODVIBES_THEME`. */
export const DEFAULT_DARK_TOKENS: TuiThemeTokens = Object.freeze({
  primary: '#5ee0e6',
  secondary: '#d18cf5',
  accent: '#a99af7',
  error: '#f37d84',
  warning: '#f0b660',
  success: '#7ddcae',
  info: '#7aa7f5',
  text: '#e4e2ee',
  textMuted: '#bcbac8',
  textFaint: '#a19fac',
  selectedListItemText: '#10111a',
  backgroundPanel: '#232438',
  backgroundElement: '#2d2e48',
  backgroundSelected: '#273b42',
  border: '#3a3b57',
  borderActive: '#575463',
  borderSubtle: '#2a2833',
  brand: '#5ee0e6',
  brandEnd: '#d18cf5',
  reasoning: '#c08af0',
});

/** Default light design tokens lifted directly from `main:GOODVIBES_THEME`. */
export const DEFAULT_LIGHT_TOKENS: TuiThemeTokens = Object.freeze({
  primary: '#007079',
  secondary: '#9832c2',
  accent: '#6450d0',
  error: '#bc2f38',
  warning: '#8c5b00',
  success: '#1f7244',
  info: '#2d60c4',
  text: '#1c1b22',
  textMuted: '#4d4c56',
  textFaint: '#66646f',
  selectedListItemText: '#ffffff',
  backgroundPanel: '#ffffff',
  backgroundElement: '#eeecf3',
  backgroundSelected: '#d4e6e9',
  border: '#dcd9e4',
  borderActive: '#aeaabb',
  borderSubtle: '#e9e7ef',
  brand: '#0077aa',
  brandEnd: '#7c3aed',
  reasoning: '#7a39e8',
});

export function hexToFgSgr(hex: string, opts?: { readonly bold?: boolean | undefined; readonly italic?: boolean | undefined; readonly dim?: boolean | undefined }): string {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return '';
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '';
  const mods: string[] = [];
  if (opts?.bold) mods.push('1');
  if (opts?.dim) mods.push('2');
  if (opts?.italic) mods.push('3');
  mods.push(`38;2;${r};${g};${b}`);
  return `\x1b[${mods.join(';')}m`;
}

export function hexToBgSgr(hex: string): string {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return '';
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '';
  return `\x1b[48;2;${r};${g};${b}m`;
}

/** Paint `text` with a smooth horizontal RGB gradient from `startHex` to `endHex`. */
export function paintGradientText(text: string, startHex: string, endHex: string, opts?: { readonly bold?: boolean | undefined; readonly noColor?: boolean | undefined }): string {
  if (!text || opts?.noColor) return text;
  const clusters = segmentGraphemes(text);
  const denom = Math.max(1, clusters.length - 1);
  let out = '';
  for (let i = 0; i < clusters.length; i += 1) {
    const cluster = clusters[i]!;
    if (cluster === ' ') {
      out += ' ';
      continue;
    }
    const rgb = interpolateHexRgb(startHex, endHex, i / denom);
    out += `\x1b[${opts?.bold ? '1;' : ''}38;2;${rgb.r};${rgb.g};${rgb.b}m${cluster}`;
  }
  return `${out}${RESET}`;
}

function makePalette(id: string, name: string, tokens: TuiThemeTokens, codeHex?: string): TuiThemePalette {
  return {
    id,
    name,
    accent: hexToFgSgr(tokens.primary),
    heading: hexToFgSgr(tokens.brand, { bold: true }),
    muted: hexToFgSgr(tokens.textFaint),
    success: hexToFgSgr(tokens.success),
    warning: hexToFgSgr(tokens.warning),
    danger: hexToFgSgr(tokens.error),
    code: hexToFgSgr(codeHex ?? tokens.primary),
    border: hexToFgSgr(tokens.border),
    tokens,
  };
}

// Only allow safe non-concealing ANSI SGR color sequences (`\x1b[...m`) or empty string in custom theme files
function isSafeThemeSgr(value: string): boolean {
  if (value === '') return true;
  return value.length <= 32 && isSafeSgrSequence(value);
}

export const BUNDLED_TUI_THEMES: readonly TuiThemePalette[] = [
  makePalette('goodvibes-dark', 'GoodVibes Dark', DEFAULT_DARK_TOKENS, '#9ee6a8'),
  makePalette('goodvibes-neon', 'GoodVibes Neon', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#00f5ff',
    secondary: '#ff4fd8',
    accent: '#c084fc',
    success: '#4ade80',
    warning: '#fde047',
    error: '#ff4d6d',
    backgroundPanel: '#1a152e',
    backgroundElement: '#261e42',
    backgroundSelected: '#203a48',
    border: '#4c3a7a',
    brand: '#00ffff',
    brandEnd: '#ff00e5',
  }, '#67e8f9'),
  makePalette('dracula', 'Dracula', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#bd93f9',
    secondary: '#ff79c6',
    accent: '#8be9fd',
    success: '#50fa7b',
    warning: '#f1fa8c',
    error: '#ff5555',
    text: '#f8f8f2',
    textMuted: '#c5c8dc',
    textFaint: '#8f96b8',
    backgroundPanel: '#282a36',
    backgroundElement: '#343746',
    backgroundSelected: '#44475a',
    border: '#44475a',
    brand: '#8be9fd',
    brandEnd: '#ff79c6',
  }, '#8be9fd'),
  makePalette('nord', 'Nord', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#88c0d0',
    secondary: '#b48ead',
    accent: '#81a1c1',
    success: '#a3be8c',
    warning: '#ebcb8b',
    error: '#bf616a',
    text: '#eceff4',
    textMuted: '#d8dee9',
    textFaint: '#9aa5ba',
    backgroundPanel: '#2e3440',
    backgroundElement: '#3b4252',
    backgroundSelected: '#434c5e',
    border: '#4c566a',
    brand: '#88c0d0',
    brandEnd: '#81a1c1',
  }, '#8fbcbb'),
  makePalette('catppuccin', 'Catppuccin Mocha', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#cba6f7',
    secondary: '#f5c2e7',
    accent: '#89b4fa',
    success: '#a6e3a1',
    warning: '#f9e2af',
    error: '#f38ba8',
    text: '#cdd6f4',
    textMuted: '#bac2de',
    textFaint: '#9399b2',
    backgroundPanel: '#1e1e2e',
    backgroundElement: '#313244',
    backgroundSelected: '#45475a',
    border: '#45475a',
    brand: '#89dceb',
    brandEnd: '#cba6f7',
  }, '#94e2d5'),
  makePalette('tokyo-night', 'Tokyo Night', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#7aa2f7',
    secondary: '#bb9af7',
    accent: '#7dcfff',
    success: '#9ece6a',
    warning: '#e0af68',
    error: '#f7768e',
    text: '#c0caf5',
    textMuted: '#a9b1d6',
    textFaint: '#787fa3',
    backgroundPanel: '#1f2335',
    backgroundElement: '#292e42',
    backgroundSelected: '#2e3c64',
    border: '#3b4261',
    brand: '#7dcfff',
    brandEnd: '#bb9af7',
  }, '#7dcfff'),
  makePalette('gruvbox', 'Gruvbox Dark', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#fabd2f',
    secondary: '#d3869b',
    accent: '#83a598',
    success: '#b8bb26',
    warning: '#fe8019',
    error: '#fb4934',
    text: '#ebdbb2',
    textMuted: '#d5c4a1',
    textFaint: '#a89984',
    backgroundPanel: '#282828',
    backgroundElement: '#3c3836',
    backgroundSelected: '#504945',
    border: '#504945',
    brand: '#fabd2f',
    brandEnd: '#fe8019',
  }, '#8ec07c'),
  makePalette('solarized-dark', 'Solarized Dark', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#2aa198',
    secondary: '#6c71c4',
    accent: '#268bd2',
    success: '#859900',
    warning: '#b58900',
    error: '#dc322f',
    text: '#eee8d5',
    textMuted: '#93a1a1',
    textFaint: '#839496',
    backgroundPanel: '#073642',
    backgroundElement: '#0d4352',
    backgroundSelected: '#165263',
    border: '#1f5b6b',
    brand: '#2aa198',
    brandEnd: '#268bd2',
  }, '#2aa198'),
  makePalette('solarized-light', 'Solarized Light', {
    ...DEFAULT_LIGHT_TOKENS,
    primary: '#268bd2',
    secondary: '#6c71c4',
    accent: '#2aa198',
    success: '#859900',
    warning: '#b58900',
    error: '#dc322f',
    text: '#073642',
    textMuted: '#586e75',
    textFaint: '#657b83',
    backgroundPanel: '#fdf6e3',
    backgroundElement: '#eee8d5',
    backgroundSelected: '#d8e6df',
    border: '#d3cbb7',
    brand: '#268bd2',
    brandEnd: '#2aa198',
  }, '#2aa198'),
  makePalette('one-dark', 'One Dark', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#61afef',
    secondary: '#c678dd',
    accent: '#56b6c2',
    success: '#98c379',
    warning: '#e5c07b',
    error: '#e06c75',
    text: '#abb2bf',
    textMuted: '#9da5b4',
    textFaint: '#7f848e',
    backgroundPanel: '#282c34',
    backgroundElement: '#323842',
    backgroundSelected: '#3e4451',
    border: '#3e4451',
    brand: '#61afef',
    brandEnd: '#c678dd',
  }, '#56b6c2'),
  makePalette('monokai', 'Monokai', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#66d9ef',
    secondary: '#ae81ff',
    accent: '#f92672',
    success: '#a6e22e',
    warning: '#fd971f',
    error: '#f92672',
    text: '#f8f8f2',
    textMuted: '#cfcfc2',
    textFaint: '#90908a',
    backgroundPanel: '#272822',
    backgroundElement: '#383830',
    backgroundSelected: '#49483e',
    border: '#49483e',
    brand: '#66d9ef',
    brandEnd: '#f92672',
  }, '#e6db74'),
  makePalette('rosepine', 'Rosé Pine', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#ebbcba',
    secondary: '#c4a7e7',
    accent: '#9ccfd8',
    success: '#9ccfd8',
    warning: '#f6c177',
    error: '#eb6f92',
    text: '#e0def4',
    textMuted: '#c4c0dc',
    textFaint: '#908caa',
    backgroundPanel: '#1f1d2e',
    backgroundElement: '#26233a',
    backgroundSelected: '#312e47',
    border: '#403d52',
    brand: '#9ccfd8',
    brandEnd: '#ebbcba',
  }, '#c4a7e7'),
  makePalette('github-dark', 'GitHub Dark', {
    ...DEFAULT_DARK_TOKENS,
    primary: '#58a6ff',
    secondary: '#bc8cff',
    accent: '#79c0ff',
    success: '#56d364',
    warning: '#e3b341',
    error: '#f85149',
    text: '#e6edf3',
    textMuted: '#b1bac4',
    textFaint: '#8b949e',
    backgroundPanel: '#161b22',
    backgroundElement: '#21262d',
    backgroundSelected: '#1f3652',
    border: '#30363d',
    brand: '#58a6ff',
    brandEnd: '#bc8cff',
  }, '#79c0ff'),
  makePalette('github-light', 'GitHub Light', {
    ...DEFAULT_LIGHT_TOKENS,
    primary: '#0969da',
    secondary: '#8250df',
    accent: '#0550ae',
    success: '#1a7f37',
    warning: '#9a6700',
    error: '#cf222e',
    text: '#1f2328',
    textMuted: '#57606a',
    textFaint: '#6e7781',
    backgroundPanel: '#ffffff',
    backgroundElement: '#f6f8fa',
    backgroundSelected: '#ddf4ff',
    border: '#d0d7de',
    brand: '#0969da',
    brandEnd: '#8250df',
  }, '#0550ae'),
];

export const TUI_THEME_IDS: readonly string[] = [...BUNDLED_TUI_THEMES.map((t) => t.id), 'system', 'auto'];

const RESERVED_THEME_IDS = new Set(['system', 'auto', 'plain', 'list']);

export function isLightTuiTheme(theme: TuiThemePalette): boolean {
  return theme.id.includes('light');
}

export function getThemeTokens(theme: TuiThemePalette): TuiThemeTokens {
  if (theme.tokens) return theme.tokens;
  return isLightTuiTheme(theme) ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS;
}

function sanitizeThemeLabel(raw: string): string {
  // Strip all ANSI/control/bidi sequences to a fixed point so custom theme labels cannot inject terminal escapes
  return stripAllAnsi(raw)
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 60);
}

/** Load user-defined custom TUI themes from `<dataDir>/themes/*.json` (strict SGR validation). */
export function loadCustomTuiThemes(dataDir?: string): TuiThemePalette[] {
  if (!dataDir) return [];
  const dir = join(dataDir, 'themes');
  if (!existsSync(dir)) return [];
  const out: TuiThemePalette[] = [];
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const fullPath = join(dir, file);
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) continue;
        const rawParsed = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown;
        if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) continue;
        const parsed = rawParsed as Record<string, unknown>;
        const id = typeof parsed['id'] === 'string' ? parsed['id'].trim().toLowerCase() : file.slice(0, -5).toLowerCase();
        if (!/^[a-z0-9_-]{1,40}$/.test(id) || RESERVED_THEME_IDS.has(id)) continue;
        const pick = (k: string, fallback: string): string => {
          const val = typeof parsed[k] === 'string' ? parsed[k] : fallback;
          return isSafeThemeSgr(val) ? val : fallback;
        };
        const base = BUNDLED_TUI_THEMES[0]!;
        const cleanName = typeof parsed['name'] === 'string' ? sanitizeThemeLabel(parsed['name']) : '';
        out.push({
          id,
          name: cleanName || id,
          accent: pick('accent', base.accent),
          heading: pick('heading', base.heading),
          muted: pick('muted', base.muted),
          success: pick('success', base.success),
          warning: pick('warning', base.warning),
          danger: pick('danger', base.danger),
          code: pick('code', base.code),
          border: pick('border', base.border),
          tokens: id.includes('light') ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS,
        });
      } catch { /* skip malformed custom theme file */ }
    }
  } catch { /* ignore unreadable themes dir */ }
  return out;
}

export function getAllTuiThemes(dataDir?: string): readonly TuiThemePalette[] {
  const custom = loadCustomTuiThemes(dataDir);
  if (custom.length === 0) return BUNDLED_TUI_THEMES;
  const byId = new Map<string, TuiThemePalette>();
  for (const t of BUNDLED_TUI_THEMES) byId.set(t.id, t);
  for (const t of custom) byId.set(t.id, t);
  return [...byId.values()];
}

export function resolveTuiTheme(
  themeId?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  dataDir?: string,
  probedMode?: 'light' | 'dark' | undefined,
): TuiThemePalette {
  const noColor = Boolean(env['NO_COLOR']) || env['TERM'] === 'dumb';
  const normalized = (themeId ?? 'goodvibes-dark').toLowerCase().trim();
  if (noColor || normalized === 'plain') {
    return { id: 'plain', name: 'No Color', accent: '', heading: '', muted: '', success: '', warning: '', danger: '', code: '', border: '' };
  }
  if (normalized === 'system' || normalized === 'auto') {
    const colorfgbg = env['COLORFGBG'] ?? '';
    const isLight = probedMode
      ? probedMode === 'light'
      : (colorfgbg.endsWith(';15') || colorfgbg.endsWith(';7'));
    return BUNDLED_TUI_THEMES.find((t) => t.id === (isLight ? 'github-light' : 'goodvibes-dark'))!;
  }
  const all = getAllTuiThemes(dataDir);
  return all.find((t) => t.id === normalized) ?? BUNDLED_TUI_THEMES[0]!;
}

export function ansiWrap(code: string, text: string): string {
  if (!code) return text;
  return `${code}${text}${RESET}`;
}

export function ansiBold(text: string, enabled: boolean): string {
  return enabled ? `${BOLD}${text}${RESET}` : text;
}

export function ansiDim(text: string, enabled: boolean): string {
  return enabled ? `${DIM}${text}${RESET}` : text;
}

export function ansiItalic(text: string, enabled: boolean): string {
  return enabled ? `${ITALIC}${text}${RESET}` : text;
}
