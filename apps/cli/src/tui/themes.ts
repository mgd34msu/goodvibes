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
  { id: 'github-light', name: 'GitHub Light', accent: '\x1b[38;5;26m', heading: '\x1b[1;38;5;24m', muted: '\x1b[38;5;244m', success: '\x1b[38;5;28m', warning: '\x1b[38;5;130m', danger: '\x1b[38;5;160m', code: '\x1b[38;5;25m', border: '\x1b[38;5;250m' },
];

export const TUI_THEME_IDS: readonly string[] = [...BUNDLED_TUI_THEMES.map((t) => t.id), 'system'];

export function resolveTuiTheme(themeId?: string, env: Readonly<Record<string, string | undefined>> = process.env): TuiThemePalette {
  const noColor = env['NO_COLOR'] !== undefined || env['TERM'] === 'dumb';
  if (noColor) {
    return { id: 'plain', name: 'No Color', accent: '', heading: '', muted: '', success: '', warning: '', danger: '', code: '', border: '' };
  }
  const normalized = (themeId ?? 'goodvibes-dark').toLowerCase().trim();
  if (normalized === 'system') {
    const colorfgbg = env['COLORFGBG'] ?? '';
    const isLight = colorfgbg.endsWith(';15') || colorfgbg.endsWith(';7');
    return BUNDLED_TUI_THEMES.find((t) => t.id === (isLight ? 'github-light' : 'goodvibes-dark'))!;
  }
  return BUNDLED_TUI_THEMES.find((t) => t.id === normalized) ?? BUNDLED_TUI_THEMES[0]!;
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
