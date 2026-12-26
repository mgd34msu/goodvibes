import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { lastChars } from '@goodvibes/contracts';
import { openExternalUrl } from './desktop-actions.ts';
import { parseSafeDaemonUrl } from './desktop-bridge.ts';
import type {
  TerminalBackend,
  TerminalBackendCreateOptions,
  TerminalDisposable,
  TerminalThemePalette,
} from './terminal-backend.ts';

class XtermTerminalBackend implements TerminalBackend {
  readonly kind = 'xterm' as const;
  private readonly term: Terminal;
  private readonly fitAddon: FitAddon;
  private disposed = false;

  constructor(options: TerminalBackendCreateOptions) {
    this.term = new Terminal({
      cursorBlink: true,
      fontFamily: "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
      fontSize: 12.5,
      lineHeight: 1.32,
      scrollback: 5000,
      convertEol: options.convertEol,
      theme: options.theme,
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (_event, text) => {
          const parsed = parseSafeDaemonUrl(text);
          if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            if (!this.disposed) options.onBlockedHyperlink?.();
            return;
          }
          const safeUrl = parsed.toString();
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            if (!window.confirm(`Open external link from terminal?\n\n${safeUrl}`)) return;
          }
          void openExternalUrl(safeUrl).then((opened) => {
            if (!opened && !this.disposed) {
              options.onBlockedHyperlink?.();
            }
          });
        },
      },
    });
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
  }

  get cols(): number {
    return Math.max(20, this.term.cols);
  }

  get rows(): number {
    return Math.max(8, this.term.rows);
  }

  open(host: HTMLElement): void {
    host.setAttribute('data-terminal-surface', 'true');
    host.setAttribute('data-terminal-backend', 'xterm');
    this.term.open(host);
  }

  reset(): void {
    this.term.reset();
  }

  write(data: string, callback?: () => void): void {
    if (callback) {
      this.term.write(data, callback);
    } else {
      this.term.write(data);
    }
  }

  fit(): { readonly cols: number; readonly rows: number } | null {
    if (this.disposed) return null;
    try {
      this.fitAddon.fit();
      return { cols: this.cols, rows: this.rows };
    } catch {
      return null;
    }
  }

  focus(): void {
    this.term.focus();
  }

  setTheme(theme: TerminalThemePalette): void {
    this.term.options.theme = theme;
  }

  setConvertEol(convertEol: boolean): void {
    this.term.options.convertEol = convertEol;
  }

  onData(listener: (data: string) => void): TerminalDisposable {
    const disposable = this.term.onData(listener);
    return { dispose: () => disposable.dispose() };
  }

  extractRecentText(maxLines = 120, maxChars = 2400): string {
    const buf = this.term.buffer.active;
    const total = buf.length;
    const start = Math.max(0, total - maxLines);
    const out: string[] = [];
    for (let i = start; i < total; i += 1) {
      const line = buf.getLine(i);
      if (line) out.push(line.translateToString(true));
    }
    return lastChars(out.join('\n').trim(), maxChars);
  }

  dispose(): void {
    this.disposed = true;
    this.term.dispose();
  }
}

export function createXtermTerminalBackend(options: TerminalBackendCreateOptions): TerminalBackend {
  return new XtermTerminalBackend(options);
}
