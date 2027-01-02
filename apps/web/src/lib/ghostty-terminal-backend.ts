import { keyLetter } from './shortcut-registry.ts';
import type {
  GhosttyWasmRuntime,
  TerminalBackend,
  TerminalBackendCreateOptions,
  TerminalDisposable,
  TerminalText,
  TerminalThemePalette,
} from './terminal-backend.ts';

interface GhosttyWasmExports {
  readonly memory?: WebAssembly.Memory;
  readonly ghostty_term_new?: (cols: number, rows: number) => number;
  readonly ghostty_term_free?: (handle: number) => void;
  readonly ghostty_term_resize?: (handle: number, cols: number, rows: number) => void;
  readonly ghostty_term_feed?: (handle: number, ptr: number, len: number) => void;
  readonly ghostty_alloc?: (size: number) => number;
  readonly ghostty_free?: (ptr: number, size: number) => void;
}

const ANSI_STRIP_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/**
 * Pure VT line buffer synchronized alongside libghostty WASM exports so text extraction,
 * accessibility mirrors, and 2D canvas painting work consistently across browsers.
 */
class GhosttyShadowBuffer {
  private lines: string[] = [''];
  private readonly maxScrollback = 5000;

  reset(): void {
    this.lines = [''];
  }

  feedText(raw: string, convertEol: boolean): void {
    const cleaned = raw.replace(ANSI_STRIP_RE, '');
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i]!;
      if (ch === '\r') {
        if (cleaned[i + 1] === '\n') {
          i += 1;
          this.pushLine();
        } else {
          this.lines[this.lines.length - 1] = '';
        }
      } else if (ch === '\n') {
        if (convertEol || this.lines.length > 0) {
          this.pushLine();
        }
      } else if (ch === '\b') {
        const cur = this.lines[this.lines.length - 1] ?? '';
        this.lines[this.lines.length - 1] = cur.slice(0, -1);
      } else if (ch >= ' ' || ch === '\t') {
        this.lines[this.lines.length - 1] = (this.lines[this.lines.length - 1] ?? '') + ch;
      }
    }
  }

  private pushLine(): void {
    this.lines.push('');
    if (this.lines.length > this.maxScrollback) {
      this.lines.splice(0, this.lines.length - this.maxScrollback);
    }
  }

  getLines(): readonly string[] {
    return this.lines;
  }
}

export function encodeKeyboardEventToVt(ev: KeyboardEvent): string | null {
  if (ev.metaKey) return null;
  // Allow Shift+Tab to move keyboard focus out of the terminal canvas (WCAG no-keyboard-trap)
  if (ev.key === 'Tab' && ev.shiftKey) return null;
  if (ev.ctrlKey && !ev.altKey) {
    const letter = keyLetter(ev);
    if (/^[a-z]$/.test(letter)) return String.fromCharCode(letter.charCodeAt(0) - 96);
  }
  switch (ev.key) {
    case 'Enter':
      return '\r';
    case 'Backspace':
      return '\u007f';
    case 'Tab':
      return '\t';
    case 'Escape':
      return '\u001b';
    case 'ArrowUp':
      return '\u001b[A';
    case 'ArrowDown':
      return '\u001b[B';
    case 'ArrowRight':
      return '\u001b[C';
    case 'ArrowLeft':
      return '\u001b[D';
    case 'Home':
      return '\u001b[H';
    case 'End':
      return '\u001b[F';
    case 'Delete':
      return '\u001b[3~';
    default:
      if (!ev.ctrlKey && !ev.altKey && ev.key.length === 1) {
        return ev.key;
      }
      return null;
  }
}

export function feedGhosttyWasmExports(
  exportsObj: GhosttyWasmExports,
  handle: number,
  chunk: Uint8Array,
): boolean {
  if (chunk.byteLength === 0) return true;
  if (typeof exportsObj.ghostty_alloc !== 'function' || !exportsObj.memory) {
    return false;
  }
  const ptr = exportsObj.ghostty_alloc(chunk.byteLength);
  const memByteLength = exportsObj.memory.buffer.byteLength;
  if (
    !Number.isInteger(ptr)
    || ptr <= 0
    || ptr + chunk.byteLength > memByteLength
  ) {
    if (Number.isInteger(ptr) && ptr > 0) {
      try {
        exportsObj.ghostty_free?.(ptr, chunk.byteLength);
      } catch {
        // Ignore cleanup failure on invalid allocation
      }
    }
    return false;
  }
  try {
    new Uint8Array(exportsObj.memory.buffer, ptr, chunk.byteLength).set(chunk);
    exportsObj.ghostty_term_feed?.(handle, ptr, chunk.byteLength);
    return true;
  } finally {
    exportsObj.ghostty_free?.(ptr, chunk.byteLength);
  }
}

export function isSafeSelfHostedWasmUrl(wasmUrl: string): boolean {
  const trimmed = wasmUrl.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return false;
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) return false;
  return true;
}

async function instantiateSelfHostedGhosttyWasm(wasmUrl: string): Promise<GhosttyWasmRuntime | null> {
  if (typeof fetch !== 'function' || typeof WebAssembly?.instantiate !== 'function') {
    return null;
  }
  const trimmed = wasmUrl.trim();
  if (!isSafeSelfHostedWasmUrl(trimmed)) {
    return null;
  }
  const resp = await fetch(trimmed, { credentials: 'same-origin' });
  if (!resp.ok) return null;
  const bytes = await resp.arrayBuffer();
  const instantiated = await WebAssembly.instantiate(bytes, {});
  const exportsObj = instantiated.instance.exports as GhosttyWasmExports;
  if (
    typeof exportsObj.ghostty_term_new !== 'function'
    || typeof exportsObj.ghostty_term_feed !== 'function'
    || !exportsObj.memory
  ) {
    return null;
  }
  const handle = exportsObj.ghostty_term_new(80, 24);
  const shadow = new GhosttyShadowBuffer();
  const decoder = new TextDecoder();
  return {
    feed(chunk: Uint8Array) {
      shadow.feedText(decoder.decode(chunk, { stream: true }), false);
      feedGhosttyWasmExports(exportsObj, handle, chunk);
    },
    resize(cols: number, rows: number) {
      exportsObj.ghostty_term_resize?.(handle, cols, rows);
    },
    snapshotLines() {
      return shadow.getLines();
    },
    reset() {
      shadow.reset();
    },
    dispose() {
      exportsObj.ghostty_term_free?.(handle);
    },
  };
}

class GhosttyWasmTerminalBackend implements TerminalBackend {
  readonly kind = 'ghostty-wasm' as const;
  private _cols = 80;
  private _rows = 24;
  private theme: TerminalThemePalette;
  private convertEol: boolean;
  private host: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private listeners = new Set<(data: string) => void>();
  private readonly encoder = new TextEncoder();
  private readonly shadow = new GhosttyShadowBuffer();
  private keydownHandler: ((ev: KeyboardEvent) => void) | null = null;
  private pasteHandler: ((ev: ClipboardEvent) => void) | null = null;
  private disposed = false;

  constructor(
    private readonly runtime: GhosttyWasmRuntime,
    options: TerminalBackendCreateOptions,
  ) {
    this.theme = options.theme;
    this.convertEol = options.convertEol;
  }

  get cols(): number {
    return this._cols;
  }

  get rows(): number {
    return this._rows;
  }

  open(host: HTMLElement): void {
    this.host = host;
    host.setAttribute('data-terminal-surface', 'true');
    host.setAttribute('data-terminal-backend', 'ghostty-wasm');
    host.setAttribute('tabindex', '0');

    const canvas = document.createElement('canvas');
    canvas.setAttribute('data-terminal-surface', 'true');
    canvas.setAttribute('data-ghostty-canvas', 'true');
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.tabIndex = 0;
    host.innerHTML = '';
    host.appendChild(canvas);
    this.canvas = canvas;

    this.keydownHandler = (ev: KeyboardEvent): void => {
      if (this.disposed) return;
      const seq = encodeKeyboardEventToVt(ev);
      if (!seq) return;
      ev.preventDefault();
      ev.stopPropagation();
      for (const listener of this.listeners) listener(seq);
    };
    this.pasteHandler = (ev: ClipboardEvent): void => {
      if (this.disposed) return;
      const text = ev.clipboardData?.getData('text/plain');
      if (!text) return;
      ev.preventDefault();
      for (const listener of this.listeners) listener(text);
    };
    host.addEventListener('keydown', this.keydownHandler);
    host.addEventListener('paste', this.pasteHandler);
    this.fit();
    this.render();
  }

  reset(): void {
    this.shadow.reset();
    this.runtime.reset();
    this.render();
  }

  write(data: string, callback?: () => void): void {
    if (this.disposed) return;
    this.shadow.feedText(data, this.convertEol);
    this.runtime.feed(this.encoder.encode(data));
    this.render();
    callback?.();
  }

  resize(cols: number, rows: number): void {
    this._cols = cols;
    this._rows = rows;
    this.runtime.resize(cols, rows);
  }

  fit(): { readonly cols: number; readonly rows: number } | null {
    if (this.disposed || !this.host) return null;
    const width = this.host.clientWidth || 640;
    const height = this.host.clientHeight || 360;
    const cellW = 7.6;
    const cellH = 16.5;
    if (this.canvas) {
      this.canvas.width = Math.max(1, Math.floor(width));
      this.canvas.height = Math.max(1, Math.floor(height));
    }
    this.resize(Math.max(20, Math.floor(width / cellW)), Math.max(8, Math.floor(height / cellH)));
    this.render();
    return { cols: this._cols, rows: this._rows };
  }

  focus(): void {
    this.canvas?.focus();
  }

  setTheme(theme: TerminalThemePalette): void {
    this.theme = theme;
    this.render();
  }

  setConvertEol(convertEol: boolean): void {
    this.convertEol = convertEol;
  }

  onData(listener: (data: string) => void): TerminalDisposable {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  }

  extractRecentText(maxLines: number): TerminalText {
    const runtimeLines = this.runtime.snapshotLines();
    const lines = runtimeLines.length > 0 ? runtimeLines : this.shadow.getLines();
    const end = lines.findLastIndex((line) => line.trim()) + 1;
    const start = Math.max(0, end - maxLines);
    return { text: lines.slice(start, end).join('\n'), linesBefore: start };
  }

  dispose(): void {
    this.disposed = true;
    if (this.host && this.keydownHandler) {
      this.host.removeEventListener('keydown', this.keydownHandler);
    }
    if (this.host && this.pasteHandler) {
      this.host.removeEventListener('paste', this.pasteHandler);
    }
    this.listeners.clear();
    this.runtime.dispose();
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    this.host = null;
  }

  private render(): void {
    if (!this.canvas || typeof this.canvas.getContext !== 'function') return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = this.theme.background;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.fillStyle = this.theme.foreground;
    ctx.font = "12.5px 'Geist Mono', 'JetBrains Mono', ui-monospace, monospace";
    const runtimeLines = this.runtime.snapshotLines();
    const lines = runtimeLines.length > 0 ? runtimeLines : this.shadow.getLines();
    const visible = lines.slice(-this._rows);
    const lineHeight = 16.5;
    for (let i = 0; i < visible.length; i += 1) {
      ctx.fillText(visible[i] ?? '', 6, Math.round((i + 1) * lineHeight - 3));
    }
  }
}

export async function createGhosttyWasmTerminalBackend(
  options: TerminalBackendCreateOptions,
): Promise<TerminalBackend | null> {
  const runtime = options.ghosttyRuntimeLoader
    ? await options.ghosttyRuntimeLoader()
    : options.ghosttyWasmUrl
      ? await instantiateSelfHostedGhosttyWasm(options.ghosttyWasmUrl)
      : null;
  if (!runtime) return null;
  return new GhosttyWasmTerminalBackend(runtime, options);
}
