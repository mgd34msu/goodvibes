import { loadPart } from './lazy-part.ts';
import type { PtyWriteTarget } from './pty-hydration.ts';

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

export interface TerminalBackendCreateOptions {
  readonly convertEol: boolean;
  readonly theme: TerminalThemePalette;
  readonly onBlockedHyperlink?: (() => void) | undefined;
}

/** The colors of the page's theme. Where one is hard to read on what is behind it, xterm makes it darker or lighter. */
export function readTerminalTheme(): TerminalThemePalette {
  const styles = typeof document === 'undefined' || typeof getComputedStyle !== 'function' ? undefined : getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => styles?.getPropertyValue(name).trim() || fallback;
  const accent = v('--accent', '#2dd4bf');
  return {
    background: v('--bg-canvas', '#0b0e14'),
    foreground: v('--text-primary', '#e8edf5'),
    cursor: accent,
    cursorAccent: v('--bg-canvas', '#0b0e14'),
    // xterm reads a color that lets something through only as #rrggbbaa or with commas, not as --accent-soft is written.
    selectionBackground: /^#[0-9a-f]{6}$/i.test(accent) ? `${accent}47` : 'rgba(45, 212, 191, 0.28)',
    black: '#1e293b',
    red: v('--bad', '#f87171'),
    green: v('--ok', '#34d399'),
    yellow: v('--warn', '#fbbf24'),
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: accent,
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

export async function createTerminalBackend(options: TerminalBackendCreateOptions): Promise<TerminalBackend> {
  const { createXtermTerminalBackend } = await loadPart(() => import('./xterm-terminal-backend.ts'));
  return createXtermTerminalBackend(options);
}
