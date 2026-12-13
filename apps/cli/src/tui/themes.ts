import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSafeSgrSequence, stripAllAnsi } from './ansi-sanitize.ts';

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
}

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const ITALIC = '\x1b[3m';

// Only allow safe non-concealing ANSI SGR color sequences (`\x1b[...m`) or empty string in custom theme files
function isSafeThemeSgr(value: string): boolean {
  if (value === '') return true;
  return value.length <= 32 && isSafeSgrSequence(value);
}

export const BUNDLED_TUI_THEMES: readonly TuiThemePalette[] = [
  { id: 'goodvibes-dark', name: 'GoodVibes Dark', accent: '\x1b[38;5;44m', heading: '\x1b[1;38;5;51m', muted: '\x1b[38;5;244m', success: '\x1b[38;5;78m', warning: '\x1b[38;5;221m', danger: '\x1b[38;5;203m', code: '\x1b[38;5;152m', border: '\x1b[38;5;239m' },
  { id: 'goodvibes-neon', name: 'GoodVibes Neon', accent: '\x1b[38;5;50m', heading: '\x1b[1;38;5;207m', muted: '\x1b[38;5;141m', success: '\x1b[38;5;48m', warning: '\x1b[38;5;227m', danger: '\x1b[38;5;197m', code: '\x1b[38;5;123m', border: '\x1b[38;5;99m' },
  { id: 'dracula', name: 'Dracula', accent: '\x1b[38;5;141m', heading: '\x1b[1;38;5;212m', muted: '\x1b[38;5;61m', success: '\x1b[38;5;84m', warning: '\x1b[38;5;228m', danger: '\x1b[38;5;203m', code: '\x1b[38;5;117m', border: '\x1b[38;5;60m' },
  { id: 'nord', name: 'Nord', accent: '\x1b[38;5;110m', heading: '\x1b[1;38;5;117m', muted: '\x1b[38;5;245m', success: '\x1b[38;5;108m', warning: '\x1b[38;5;222m', danger: '\x1b[38;5;167m', code: '\x1b[38;5;152m', border: '\x1b[38;5;240m' },
  { id: 'catppuccin', name: 'Catppuccin Mocha', accent: '\x1b[38;5;183m', heading: '\x1b[1;38;5;117m', muted: '\x1b[38;5;244m', success: '\x1b[38;5;150m', warning: '\x1b[38;5;223m', danger: '\x1b[38;5;211m', code: '\x1b[38;5;116m', border: '\x1b[38;5;239m' },
  { id: 'tokyo-night', name: 'Tokyo Night', accent: '\x1b[38;5;111m', heading: '\x1b[1;38;5;141m', muted: '\x1b[38;5;60m', success: '\x1b[38;5;114m', warning: '\x1b[38;5;179m', danger: '\x1b[38;5;204m', code: '\x1b[38;5;117m', border: '\x1b[38;5;238m' },
  { id: 'gruvbox', name: 'Gruvbox Dark', accent: '\x1b[38;5;214m', heading: '\x1b[1;38;5;208m', muted: '\x1b[38;5;245m', success: '\x1b[38;5;142m', warning: '\x1b[38;5;214m', danger: '\x1b[38;5;167m', code: '\x1b[38;5;108m', border: '\x1b[38;5;239m' },
  { id: 'solarized-dark', name: 'Solarized Dark', accent: '\x1b[38;5;37m', heading: '\x1b[1;38;5;33m', muted: '\x1b[38;5;242m', success: '\x1b[38;5;64m', warning: '\x1b[38;5;136m', danger: '\x1b[38;5;160m', code: '\x1b[38;5;37m', border: '\x1b[38;5;238m' },
  { id: 'solarized-light', name: 'Solarized Light', accent: '\x1b[38;5;33m', heading: '\x1b[1;38;5;37m', muted: '\x1b[38;5;245m', success: '\x1b[38;5;64m', warning: '\x1b[38;5;136m', danger: '\x1b[38;5;160m', code: '\x1b[38;5;31m', border: '\x1b[38;5;250m' },
  { id: 'one-dark', name: 'One Dark', accent: '\x1b[38;5;75m', heading: '\x1b[1;38;5;176m', muted: '\x1b[38;5;244m', success: '\x1b[38;5;114m', warning: '\x1b[38;5;180m', danger: '\x1b[38;5;204m', code: '\x1b[38;5;73m', border: '\x1b[38;5;239m' },
  { id: 'monokai', name: 'Monokai', accent: '\x1b[38;5;81m', heading: '\x1b[1;38;5;197m', muted: '\x1b[38;5;243m', success: '\x1b[38;5;148m', warning: '\x1b[38;5;208m', danger: '\x1b[38;5;197m', code: '\x1b[38;5;186m', border: '\x1b[38;5;238m' },
  { id: 'rosepine', name: 'Rosé Pine', accent: '\x1b[38;5;182m', heading: '\x1b[1;38;5;211m', muted: '\x1b[38;5;103m', success: '\x1b[38;5;116m', warning: '\x1b[38;5;222m', danger: '\x1b[38;5;204m', code: '\x1b[38;5;147m', border: '\x1b[38;5;60m' },
  { id: 'github-dark', name: 'GitHub Dark', accent: '\x1b[38;5;75m', heading: '\x1b[1;38;5;111m', muted: '\x1b[38;5;245m', success: '\x1b[38;5;77m', warning: '\x1b[38;5;221m', danger: '\x1b[38;5;203m', code: '\x1b[38;5;153m', border: '\x1b[38;5;238m' },
  { id: 'github-light', name: 'GitHub Light', accent: '\x1b[38;5;26m', heading: '\x1b[1;38;5;24m', muted: '\x1b[38;5;244m', success: '\x1b[38;5;28m', warning: '\x1b[38;5;130m', danger: '\x1b[38;5;160m', code: '\x1b[38;5;25m', border: '\x1b[38;5;250m' },
];

export const TUI_THEME_IDS: readonly string[] = [...BUNDLED_TUI_THEMES.map((t) => t.id), 'system', 'auto'];

const RESERVED_THEME_IDS = new Set(['system', 'auto', 'plain', 'list']);

export function isLightTuiTheme(theme: TuiThemePalette): boolean {
  return theme.id.includes('light');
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
  if (noColor) {
    return { id: 'plain', name: 'No Color', accent: '', heading: '', muted: '', success: '', warning: '', danger: '', code: '', border: '' };
  }
  const normalized = (themeId ?? 'goodvibes-dark').toLowerCase().trim();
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
