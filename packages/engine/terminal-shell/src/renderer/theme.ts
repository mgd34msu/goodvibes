/**
 * theme.ts, the shared terminal theme runtime.
 *
 * Every colour the agent paints comes from ONE resolved token table: the
 * active theme (config `display.theme`) resolved for the active mode (config
 * `display.themeMode`, or the terminal-background probe under `auto`). The
 * theme data itself (bundled themes, the `system` theme generated from the
 * terminal palette, the resolver and its derived fallbacks) lives in the platform
 * presentation contract; this module only holds the session state and the
 * read paths the renderer uses:
 *
 *   activeTokens()    the full resolved table (platform ThemeTokens shape)
 *   activeTheme()     transcript tokens (markdown / conversation rendering)
 *   activeUiTones()   chrome tokens in the legacy TONE_TOKENS shape
 *   activeDiffTones() diff add/del/hunk in the legacy DIFF_TONES shape
 *
 * Theme names: every bundled theme and 'system'. Unknown names fall back to
 * the default theme. 'system' is generated from the terminal palette
 * the startup probe reads (OSC 10 foreground, OSC 11 background, OSC 4;0..15,
 * see terminal-palette-probe.ts); until that palette has been read, and when
 * the terminal answered nothing (non-TTY, tmux without passthrough), 'system'
 * resolves to the default goodvibes theme in the active light/dark mode.
 *
 * IMPORTANT: inline code has NO background token. Differentiate inline code
 * via inlineCodeFg + bold only; the background inherits the terminal.
 *
 * The protected splash gradient does NOT come from here; see splash-lines.ts.
 */

import {
  DEFAULT_THEME_NAME,
  SYSTEM_THEME_NAME,
  generateSystemTheme,
  getBundledTheme,
  listBundledThemes,
  resolveTheme as resolveThemeFile,
  themeToDiffTones,
  themeToTones,
  type DiffToneTokens,
  type ThemeJson,
  type ThemeTokens as PaletteTokens,
  type ToneTokens,
} from '@goodvibes/engine/platform/platform/presentation';
import { getTerminalPalette, type TerminalPalette } from '../terminal-palette-store.js';

export type { PaletteTokens, DiffToneTokens };

/** Background mode, dark is the safe default for an unprobed terminal. */
export type ThemeMode = 'dark' | 'light';

/** User-facing appearance preference: auto probes the terminal; dark/light force. */
export type ThemeModeSetting = 'auto' | ThemeMode;


/** Transcript tokens (markdown / conversation rendering), one mode. */
export interface ThemeTokens {
  /** H1 heading foreground + table header accent */
  heading1: string;
  /** H2 heading foreground */
  heading2: string;
  /** H3 heading foreground */
  heading3: string;
  /** Inline code foreground (bold is applied separately by caller) */
  inlineCodeFg: string;
  /** Hyperlink and bare-URL foreground */
  link: string;
  /** Non-current search match background */
  searchMatchBg: string;
  /** Non-current search match foreground */
  searchMatchFg: string;
  /** Current (focused) search match background */
  searchCurrentBg: string;
  /** Current (focused) search match foreground */
  searchCurrentFg: string;
  /** Strikethrough / muted text foreground */
  strikethrough: string;
  /** Blockquote text foreground */
  blockquote: string;
  /** Assistant event-line marker + label accent */
  assistantHeader: string;
  /** Reasoning / thinking block accent */
  reasoningAccent: string;
  /** Tool call / active status accent (also diff/tool result label) */
  toolAccent: string;
  /** Collapsed-fragment body background (tool result preview bg) */
  collapsedBodyBg: string;
  /** Checked task-list checkbox foreground */
  checkboxChecked: string;
  /** Error / cancelled message bar background */
  errorBarBg: string;
  /** Model name / provider dim label foreground */
  modelNameDim: string;
  /** Tool name foreground in tool-result event line */
  toolNameFg: string;
  /** Diff block accent, marker, label, and collapsed-prefix foreground */
  diffAccent: string;
}

/**
 * QR code module colours, fixed on purpose: a camera needs dark modules on a
 * light field to scan the code, so these never follow the theme or mode.
 */
export const QR_MODULE_COLORS = Object.freeze({ dark: '#000000', light: '#ffffff' } as const);

/** Chrome tokens in the legacy TONE_TOKENS shape. */
export type UiToneTokens = ToneTokens;

/** One row of the theme picker: 'system' plus every bundled theme. */
export interface ThemeChoice {
  readonly name: string;
  readonly label: string;
  readonly variants: readonly ThemeMode[];
}

// ---------------------------------------------------------------------------
// Theme names
// ---------------------------------------------------------------------------

/** Every selectable theme: 'system' first, then the bundled catalog (default first). */
export function listThemeChoices(): ThemeChoice[] {
  return [
    { name: SYSTEM_THEME_NAME, label: 'System (terminal colors)', variants: ['dark', 'light'] },
    ...listBundledThemes().map(({ name, label, variants }) => ({ name, label, variants })),
  ];
}

/**
 * Turn a configured `display.theme` value into a theme name this runtime can
 * resolve: unknown or non-string values map to the default theme.
 */
export function normalizeThemeName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_THEME_NAME;
  const name = raw.trim().toLowerCase();
  if (name === SYSTEM_THEME_NAME) return SYSTEM_THEME_NAME;
  return getBundledTheme(name) !== undefined ? name : DEFAULT_THEME_NAME;
}

// ---------------------------------------------------------------------------
// Resolution (cached per theme + mode; the system entry per probed palette)
// ---------------------------------------------------------------------------

interface ResolvedEntry {
  readonly json?: ThemeJson | undefined;
  readonly palette: PaletteTokens;
  transcript?: Readonly<ThemeTokens>;
  tones?: Readonly<UiToneTokens>;
  diff?: Readonly<DiffToneTokens>;
}

const resolvedCache = new Map<string, ResolvedEntry>();
let systemCachePalette: TerminalPalette | null = null;

/**
 * Invalidate all cached resolved theme entries (for custom JSON theme hot-reload and `/reload`)
 * and rebuild registered chrome palettes in place.
 */
export function invalidateResolvedThemeCache(): void {
  resolvedCache.clear();
  runRefreshers();
}

/** True when the probe returned at least one usable colour. */
function paletteHasColours(palette: TerminalPalette): boolean {
  return palette.background !== undefined
    || palette.foreground !== undefined
    || palette.ansi.some((slot) => slot !== undefined);
}

function resolveEntry(name: string, mode: ThemeMode): ResolvedEntry {
  if (name === SYSTEM_THEME_NAME) {
    const probed = getTerminalPalette();
    if (probed !== systemCachePalette) {
      for (const key of [...resolvedCache.keys()]) {
        if (key.startsWith(`${SYSTEM_THEME_NAME}:`)) resolvedCache.delete(key);
      }
      systemCachePalette = probed;
    }
    // No palette read (yet, or ever): the default theme in the active mode.
    if (probed === null || !paletteHasColours(probed)) return resolveEntry(DEFAULT_THEME_NAME, mode);
  }
  const key = `${name}:${mode}`;
  const cached = resolvedCache.get(key);
  if (name !== SYSTEM_THEME_NAME) {
    const liveJson = (getBundledTheme(name) ?? getBundledTheme(DEFAULT_THEME_NAME)!).json;
    if (cached !== undefined && cached.json === liveJson) return cached;
    const entry: ResolvedEntry = { json: liveJson, palette: Object.freeze(resolveThemeFile(liveJson, mode)) };
    resolvedCache.set(key, entry);
    return entry;
  }
  if (cached !== undefined) return cached;
  const json = generateSystemTheme({ ansi: systemCachePalette!.ansi, ...(systemCachePalette!.background === undefined ? {} : { background: systemCachePalette!.background }), ...(systemCachePalette!.foreground === undefined ? {} : { foreground: systemCachePalette!.foreground }) }, mode);
  const entry: ResolvedEntry = { palette: Object.freeze(resolveThemeFile(json, mode)) };
  resolvedCache.set(key, entry);
  return entry;
}

function transcriptFrom(p: PaletteTokens): ThemeTokens {
  return {
    heading1: p.markdownHeading,
    heading2: p.markdownHeading,
    heading3: p.markdownHeading,
    inlineCodeFg: p.markdownCode,
    link: p.markdownLink,
    searchMatchBg: p.searchMatchBg,
    searchMatchFg: p.text,
    searchCurrentBg: p.searchCurrentBg,
    searchCurrentFg: p.selectedListItemText,
    strikethrough: p.textMuted,
    blockquote: p.markdownBlockQuote,
    assistantHeader: p.panelControl,
    reasoningAccent: p.reasoning,
    toolAccent: p.info,
    collapsedBodyBg: p.backgroundPanel,
    checkboxChecked: p.success,
    errorBarBg: p.backgroundError,
    modelNameDim: p.textMuted,
    toolNameFg: p.text,
    diffAccent: p.warning,
  };
}

/**
 * Transcript tokens of the active theme for `mode`. The returned object is
 * frozen and stable per (theme, mode), do not mutate it.
 */
export function resolveTheme(mode: ThemeMode): Readonly<ThemeTokens> {
  const entry = resolveEntry(activeThemeName, mode);
  entry.transcript ??= Object.freeze(transcriptFrom(entry.palette));
  return entry.transcript;
}

/**
 * Chrome tokens (legacy TONE_TOKENS shape) of the active theme for `mode`.
 * Prefer activeUiTones() at call sites.
 */
export function resolveUiTones(mode: ThemeMode): Readonly<UiToneTokens> {
  const entry = resolveEntry(activeThemeName, mode);
  entry.tones ??= Object.freeze(themeToTones(entry.palette));
  return entry.tones;
}

// ===========================================================================
// Active theme runtime.
//
// Theme name and mode are session state. Transcript tokens are read live per
// render (activeTheme()). Chrome palettes (DEFAULT_PANEL_PALETTE,
// DEFAULT_OVERLAY_PALETTE, FULLSCREEN_PALETTE, DEFAULT_STYLE and the
// workspace palettes) are module-level objects read by reference at many
// call sites, so each owner registers an in-place rebuild via
// registerThemeRefresh(); every theme or mode change runs all rebuilds in
// registration order (base palettes before the ones derived from them).
// Callers that change the theme at runtime also request a full repaint.
// ===========================================================================

/** The resolved mode in effect for the current session. Dark is the safe default. */
let activeMode: ThemeMode = 'dark';

/** The theme in effect (already normalized). */
let activeThemeName: string = DEFAULT_THEME_NAME;

/** In-place palette rebuilders, run (in registration order) on every change. */
const themeRefreshers: Array<() => void> = [];

/** The active mode, for diagnostics / tests and mode-aware fills. */
export function getActiveThemeMode(): ThemeMode {
  return activeMode;
}

/**
 * Register an in-place palette rebuild to run whenever the active theme or
 * mode changes. Base-palette owners register at their own module-eval time,
 * before any palette derived from them.
 */
export function registerThemeRefresh(rebuild: () => void): void {
  themeRefreshers.push(rebuild);
}

/** The entry for the active (theme, mode); cleared on every change. */
let activeEntry: ResolvedEntry | null = null;

function currentEntry(): ResolvedEntry {
  if (activeEntry !== null && activeThemeName !== SYSTEM_THEME_NAME) {
    const liveJson = (getBundledTheme(activeThemeName) ?? getBundledTheme(DEFAULT_THEME_NAME)!).json;
    if (activeEntry.json !== liveJson) {
      resolvedCache.delete(`${activeThemeName}:${activeMode}`);
      activeEntry = null;
    }
  }
  activeEntry ??= resolveEntry(activeThemeName, activeMode);
  return activeEntry;
}

function runRefreshers(): void {
  activeEntry = null;
  for (const rebuild of themeRefreshers) rebuild();
}

/**
 * Set the active background mode and rebuild every registered palette in
 * place. Idempotent and reversible.
 */
export function setActiveThemeMode(mode: ThemeMode): void {
  activeMode = mode;
  runRefreshers();
}

/**
 * Set the active theme by (configured) name and rebuild every registered
 * palette in place. Accepts any config value; see normalizeThemeName.
 * Returns the normalized name now in effect.
 */
export function setActiveThemeName(name: unknown): string {
  activeThemeName = normalizeThemeName(name);
  runRefreshers();
  return activeThemeName;
}

/**
 * Re-resolve after the terminal palette arrived or changed. Only the system
 * theme depends on it; for any other theme this is a no-op returning false.
 */
export function refreshForTerminalPalette(): boolean {
  if (activeThemeName !== SYSTEM_THEME_NAME) return false;
  runRefreshers();
  return true;
}

/** The normalized name of the active theme ('system' stays 'system'). */
export function getActiveThemeName(): string {
  return activeThemeName;
}

/** Full token table for the active theme and mode, read live. */
export function activeTokens(): Readonly<PaletteTokens> {
  return currentEntry().palette;
}

/** Transcript tokens for the active theme and mode, read live, per render. */
export function activeTheme(): Readonly<ThemeTokens> {
  const entry = currentEntry();
  entry.transcript ??= Object.freeze(transcriptFrom(entry.palette));
  return entry.transcript;
}

/** Chrome tokens for the active theme and mode, used to build (and rebuild) palettes. */
export function activeUiTones(): Readonly<UiToneTokens> {
  const entry = currentEntry();
  entry.tones ??= Object.freeze(themeToTones(entry.palette));
  return entry.tones;
}

/** Diff add/del/hunk tones for the active theme and mode. */
export function activeDiffTones(): Readonly<DiffToneTokens> {
  const entry = currentEntry();
  entry.diff ??= Object.freeze(themeToDiffTones(entry.palette));
  return entry.diff;
}

/** Compatibility name used by terminal callers. */
export const activeThemeMode = getActiveThemeMode;
