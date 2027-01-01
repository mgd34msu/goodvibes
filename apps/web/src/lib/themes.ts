/** The themes of the web app. The colors of each are in `styles/tokens.css` and `styles/themes.css`. */
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

/** The ones with colors of their own, beside light and dark. */
export const COLOR_THEMES = [
  { id: 'neon', name: 'GoodVibes Neon' },
  { id: 'tokyo-night', name: 'Tokyo Night' },
  { id: 'catppuccin', name: 'Catppuccin' },
  { id: 'nord', name: 'Nord' },
  { id: 'gruvbox', name: 'Gruvbox' },
  { id: 'solarized-light', name: 'Solarized Light' },
] as const;

export type ColorTheme = (typeof COLOR_THEMES)[number]['id'];
export type BaseTheme = 'light' | 'dark' | 'auto';
export type UiTheme = BaseTheme | ColorTheme;

export interface ChosenTheme {
  /** Light or dark: it is there again when the other one is switched off. */
  readonly base: BaseTheme;
  readonly color: ColorTheme | undefined;
}

const colorTheme = (id: string | null): ColorTheme | undefined => COLOR_THEMES.find((t) => t.id === id)?.id;

export function readTheme(): ChosenTheme {
  const saved = safeGetLocalStorage('gv_theme');
  const color = colorTheme(saved);
  const base = color ? safeGetLocalStorage('gv_theme_before_neon') : saved;
  // Until one is chosen it is that of the computer.
  return { base: base === 'light' || base === 'dark' ? base : 'auto', color };
}

export function keepTheme({ base, color }: ChosenTheme): void {
  safeSetLocalStorage('gv_theme', color ?? base);
  safeSetLocalStorage('gv_theme_before_neon', base);
}

export function chooseTheme(now: ChosenTheme, next: UiTheme): ChosenTheme {
  const color = colorTheme(next);
  return color ? { ...now, color } : { base: next as BaseTheme, color: undefined };
}

export function isLightTheme(id: string | null): boolean {
  return id === 'light' || id === 'solarized-light';
}
