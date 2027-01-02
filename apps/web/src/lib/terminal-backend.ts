import { loadPart } from './lazy-part.ts';
import type { PtyWriteTarget } from './pty-hydration.ts';

export type TerminalBackendKind = 'ghostty-wasm' | 'xterm';
export type TerminalBackendPreference = 'auto' | TerminalBackendKind;

export interface TerminalThemePalette {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly cursorAccent: string;
  readonly selectionBackground: string;
  readonly black: string;
  readonly red: string;
  readonly green: string;
  readonly yellow: string;
  readonly blue: string;
  readonly magenta: string;
  readonly cyan: string;
  readonly white: string;
  readonly brightBlack: string;
  readonly brightRed: string;
  readonly brightGreen: string;
  readonly brightYellow: string;
  readonly brightBlue: string;
  readonly brightMagenta: string;
  readonly brightCyan: string;
  readonly brightWhite: string;
}

export interface TerminalDisposable {
  dispose(): void;
}

export interface TerminalBackend extends PtyWriteTarget {
  readonly kind: TerminalBackendKind;
  readonly cols: number;
  readonly rows: number;
  open(host: HTMLElement): void;
  resize(cols: number, rows: number): void;
  /** Takes the size that there is room for. */
  fit(): { readonly cols: number; readonly rows: number } | null;
  focus(): void;
  setTheme(theme: TerminalThemePalette): void;
  setConvertEol(convertEol: boolean): void;
  onData(listener: (data: string) => void): TerminalDisposable;
  /** What is marked, otherwise the last lines. */
  extractRecentText(maxLines: number): TerminalText;
  dispose(): void;
}

export interface TerminalText {
  readonly text: string;
  /** So many lines stand before it. None is counted for what was marked. */
  readonly linesBefore: number;
}

export interface GhosttyWasmRuntime {
  feed(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  snapshotLines(): readonly string[];
  reset(): void;
  dispose(): void;
}

export interface TerminalBackendCreateOptions {
  readonly convertEol: boolean;
  readonly theme: TerminalThemePalette;
  readonly preference?: TerminalBackendPreference | undefined;
  readonly ghosttyWasmUrl?: string | undefined;
  readonly ghosttyRuntimeLoader?: (() => Promise<GhosttyWasmRuntime | null>) | undefined;
  readonly onBlockedHyperlink?: (() => void) | undefined;
}

export interface TerminalBackendSelection {
  readonly backend: TerminalBackend;
  readonly fallbackReason?: string | undefined;
}

export function readTerminalTheme(): TerminalThemePalette {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
      background: '#0b0e14',
      foreground: '#e8edf5',
      cursor: '#2dd4bf',
      cursorAccent: '#0b0e14',
      selectionBackground: 'rgba(45, 212, 191, 0.28)',
      black: '#1e293b',
      red: '#f87171',
      green: '#34d399',
      yellow: '#fbbf24',
      blue: '#60a5fa',
      magenta: '#c084fc',
      cyan: '#2dd4bf',
      white: '#e2e8f0',
      brightBlack: '#64748b',
      brightRed: '#fca5a5',
      brightGreen: '#6ee7b7',
      brightYellow: '#fde047',
      brightBlue: '#93c5fd',
      brightMagenta: '#e879f9',
      brightCyan: '#5eead4',
      brightWhite: '#ffffff',
    };
  }
  const styles = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
  const accent = v('--accent', '#2dd4bf');
  return {
    background: v('--bg-canvas', '#0b0e14'),
    foreground: v('--text-primary', '#e8edf5'),
    cursor: accent,
    cursorAccent: v('--bg-canvas', '#0b0e14'),
    // xterm reads a color that lets something through only as #rrggbbaa or with commas, not as --accent-soft is written.
    selectionBackground: /^#[0-9a-f]{6}$/i.test(accent) ? `${accent}47` : 'rgba(45, 212, 191, 0.28)',
    black: '#1e293b',
    red: v('--danger', '#f87171'),
    green: v('--success', '#34d399'),
    yellow: v('--warning', '#fbbf24'),
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: v('--accent', '#2dd4bf'),
    white: '#e2e8f0',
    brightBlack: '#64748b',
    brightRed: '#fca5a5',
    brightGreen: '#6ee7b7',
    brightYellow: '#fde047',
    brightBlue: '#93c5fd',
    brightMagenta: '#e879f9',
    brightCyan: '#5eead4',
    brightWhite: '#ffffff',
  };
}

export function isGhosttyWasmSupported(): boolean {
  return (
    typeof WebAssembly === 'object'
    && typeof WebAssembly.instantiate === 'function'
    && typeof document !== 'undefined'
  );
}

/**
 * Lazy-load the preferred terminal backend (`libghostty` WASM when available and configured,
 * falling back cleanly to `@xterm/xterm` without unhandled errors).
 */
export async function createTerminalBackend(
  options: TerminalBackendCreateOptions,
): Promise<TerminalBackendSelection> {
  const pref = options.preference ?? 'auto';
  let fallbackReason: string | undefined;

  if (pref !== 'xterm') {
    if (!isGhosttyWasmSupported()) {
      fallbackReason = 'WebAssembly unavailable in current runtime';
    } else {
      try {
        const mod = await loadPart(() => import('./ghostty-terminal-backend.ts'));
        const ghostty = await mod.createGhosttyWasmTerminalBackend(options);
        if (ghostty) {
          return { backend: ghostty };
        }
        fallbackReason = 'libghostty WASM module not provisioned';
      } catch (err) {
        fallbackReason = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const xtermMod = await loadPart(() => import('./xterm-terminal-backend.ts'));
  return {
    backend: xtermMod.createXtermTerminalBackend(options),
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}
