import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { openExternalUrl } from './desktop-actions.ts';
import { parseSafeDaemonUrl } from './desktop-bridge.ts';
import type {
  TerminalBackend,
  TerminalBackendCreateOptions,
  TerminalDisposable,
  TerminalText,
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
      // White text on a light page, and black text on a dark one, could not be read.
      minimumContrastRatio: 4.5,
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (event, address) => {
          // A press that marks a part of the text, or that asks for the menu, isn't meant for the link.
          if (event.button !== 0 || this.term.hasSelection()) return;
          if (parseSafeDaemonUrl(address)) void openExternalUrl(address);
          else options.onBlockedHyperlink?.();
        },
        // The program chose the text of the link, so where it leads is shown before it is pressed.
        hover: (_event, address) => { if (this.term.element) this.term.element.title = address; },
        leave: () => this.term.element?.removeAttribute('title'),
      },
    });
    this.fitAddon = new FitAddon();
    this.term.loadAddon(this.fitAddon);
  }

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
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

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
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

  extractRecentText(maxLines: number): TerminalText {
    const marked = this.term.getSelection();
    if (marked.trim()) return { text: marked, linesBefore: 0 };
    const buf = this.term.buffer.active;
    const lineAt = (at: number): string => buf.getLine(at)?.translateToString(true) ?? '';
    let end = buf.length;
    while (end > 0 && !lineAt(end - 1).trim()) end -= 1;
    const start = Math.max(0, end - maxLines);
    let text = '';
    for (let i = start; i < end; i += 1) text += `${i > start && !buf.getLine(i)?.isWrapped ? '\n' : ''}${lineAt(i)}`;
    return { text, linesBefore: start };
  }

  dispose(): void {
    this.disposed = true;
    this.term.dispose();
  }
}

export function createXtermTerminalBackend(options: TerminalBackendCreateOptions): TerminalBackend {
  return new XtermTerminalBackend(options);
}
