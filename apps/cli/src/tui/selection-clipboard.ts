import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import { readPrivateJson, replacePrivateJson, whyNotReadable, writePrivateTextAtomic } from '../private-state-file.ts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { wrapJoinOf, type CopySource, type Line, type TerminalBuffer } from './cell-grid.ts';
import { TranscriptRows } from './transcript-rows.ts';
import { TERM_PASTE_DISABLE, TERM_PASTE_ENABLE } from './key-input-buffer.ts';
import { getDisplayWidth } from './width.ts';
import { cutAt, firstChars, unrefTimer } from '@goodvibes/contracts';

/**
 * In-TUI mouse & keyboard text selection (chrome-stripped, soft-wrap-rejoining),
 * native OS clipboard + OSC 52 SSH fallback, per-block Save/Bookmark store, and
 * idempotent terminal lifecycle restoration.
 */

export interface SelectionPoint {
  readonly col: number;
  readonly row: number;
}

export interface NormalizedSelection {
  readonly start: SelectionPoint;
  readonly end: SelectionPoint;
}

/** A place in the transcript, after the rows from `from` on have got other numbers. */
export const movedPoint = (point: SelectionPoint | null, from: number, by: number): SelectionPoint | null =>
  (point && point.row >= from ? { ...point, row: Math.max(0, point.row + by) } : point);

export class SelectionManager {
  private anchor: SelectionPoint | null = null;
  private focus: SelectionPoint | null = null;
  private dragging = false;

  isDragging(): boolean {
    return this.dragging;
  }

  hasSelection(): boolean {
    if (!this.anchor || !this.focus) return false;
    return this.anchor.row !== this.focus.row || this.anchor.col !== this.focus.col;
  }

  clear(): void {
    this.anchor = null;
    this.focus = null;
    this.dragging = false;
  }

  /** Map a 0-based viewport row to an absolute history row (supports both top-anchored and bottom-anchored viewports). */
  static viewportRowToHistoryRow(
    viewportRow: number,
    scrollTop: number,
    viewportHeight: number,
    historyLength: number,
    anchor: 'top' | 'bottom' = 'top',
  ): number {
    if (historyLength <= 0) return 0;
    const bottomPad = anchor === 'bottom' ? Math.max(0, viewportHeight - historyLength) : 0;
    return Math.max(0, Math.min(historyLength - 1, scrollTop + (viewportRow - bottomPad)));
  }

  startDrag(col: number, row: number): void {
    this.anchor = { col: Math.max(0, col), row: Math.max(0, row) };
    this.focus = this.anchor;
    this.dragging = true;
  }

  updateDrag(col: number, row: number): void {
    if (!this.dragging || !this.anchor) return;
    this.focus = { col: Math.max(0, col), row: Math.max(0, row) };
  }

  endDrag(col?: number, row?: number): void {
    if (col !== undefined && row !== undefined && this.anchor) {
      this.focus = { col: Math.max(0, col), row: Math.max(0, row) };
    }
    this.dragging = false;
  }

  /** Keyboard selection extension (`Shift+Arrows`). */
  extendByKeyboard(from: SelectionPoint, to: SelectionPoint): void {
    if (!this.anchor) this.anchor = from;
    this.focus = to;
    this.dragging = false;
  }

  /** The rows from this one on have numbers by so much higher now. */
  moveRows(from: number, by: number): void {
    this.anchor = movedPoint(this.anchor, from, by);
    this.focus = movedPoint(this.focus, from, by);
  }

  getNormalized(): NormalizedSelection | null {
    if (!this.anchor || !this.focus) return null;
    if (
      this.anchor.row < this.focus.row
      || (this.anchor.row === this.focus.row && this.anchor.col <= this.focus.col)
    ) {
      return { start: this.anchor, end: this.focus };
    }
    return { start: this.focus, end: this.anchor };
  }

  isCellSelected(col: number, row: number): boolean {
    const norm = this.getNormalized();
    if (!norm) return false;
    if (norm.start.row === norm.end.row && norm.start.col === norm.end.col) return false;
    if (row < norm.start.row || row > norm.end.row) return false;
    if (norm.start.row === norm.end.row) {
      return col >= norm.start.col && col < norm.end.col;
    }
    if (row === norm.start.row) return col >= norm.start.col;
    if (row === norm.end.row) return col < norm.end.col;
    return true;
  }

  /** Highlight selected cells on a 2D `TerminalBuffer` viewport slice. */
  applyHighlight(
    grid: TerminalBuffer,
    viewportTopRow: number,
    viewportHeight: number,
    scrollTop: number,
    historyLength: number,
    selectedBg = '#264f78',
    selectedFg = '#ffffff',
    anchor: 'top' | 'bottom' = 'top',
  ): void {
    if (!this.hasSelection() || historyLength <= 0) return;
    const bottomPad = anchor === 'bottom' ? Math.max(0, viewportHeight - historyLength) : 0;
    for (let vr = 0; vr < viewportHeight; vr += 1) {
      const y = viewportTopRow + vr;
      if (y < 0 || y >= grid.height) continue;
      const rawHistRow = scrollTop + (vr - bottomPad);
      if (rawHistRow < 0 || rawHistRow >= historyLength) continue;
      for (let x = 0; x < grid.width; x += 1) {
        if (!this.isCellSelected(x, rawHistRow)) continue;
        const c = grid.getCell(x, y);
        if (!c || c.chrome) continue;
        // If selection lands on a wide-glyph continuation cell (`char === ''`), highlight the lead cell too
        // so DiffEngine.diff() redraws the entire wide glyph with the selection highlight.
        if (c.char === '' && x > 0) {
          const lead = grid.getCell(x - 1, y);
          if (lead && !lead.chrome && lead.char !== '' && getDisplayWidth(lead.char) > 1) {
            grid.setCell(x - 1, y, {
              ...lead,
              bg: selectedBg,
              fg: selectedFg,
              bold: false,
              dim: false,
              chosen: true,
            });
            continue;
          }
        }
        grid.setCell(x, y, {
          ...c,
          bg: selectedBg,
          fg: selectedFg,
          bold: false,
          dim: false,
          chosen: true,
        });
      }
    }
  }

  /**
   * The selected text of `history` without what is only layout. Reading many rows leaves room for other work in
   * between, and ends without a text when `signal` says so.
   */
  async getSelectedText(history: readonly Line[] | TranscriptRows, signal?: AbortSignal): Promise<string> {
    const norm = this.getNormalized();
    if (!norm || history.length === 0) return '';
    const startRow = Math.max(0, Math.min(history.length - 1, norm.start.row));
    const endRow = Math.max(0, Math.min(history.length - 1, norm.end.row));
    if (startRow === endRow && norm.start.col === norm.end.col) return '';
    const portions = history instanceof TranscriptRows ? history.between(startRow, endRow) : [history.slice(startRow, endRow + 1)];

    const text = new SelectedText(startRow === endRow);
    let row = startRow;
    let line: Line | undefined;
    const take = (next?: Line): void => {
      if (line) text.add(line, row === startRow ? Math.max(0, norm.start.col) : 0, row === endRow ? norm.end.col : line.length, next);
      if (line) row += 1;
      line = next;
    };
    let since = performance.now();
    for (const lines of portions) {
      for (const next of lines) take(next);
      if (performance.now() - since < READS_FOR_MS) continue;
      await new Promise((resolve) => { setImmediate(resolve); });
      if (signal?.aborted) return '';
      since = performance.now();
    }
    take();
    return text.whole();
  }
}

/** So long the window can wait while many rows are read. */
const READS_FOR_MS = 8;

/** Puts selected rows together again as the text they show: lines that were wrapped are whole, and table rows are there once. */
class SelectedText {
  private readonly lines: string[] = [];
  /** The line that is being put together. */
  private parts: string[] | undefined;
  private wasVerbatim = false;
  private copiedAs: CopySource | undefined;

  constructor(private readonly isOneRow: boolean) {}

  add(line: Line, from: number, to: number, next: Line | undefined): void {
    // Rows of nothing but frames and borders
    if (line.every((c) => c.chrome === true)) return;
    let colStart = from;
    const colEnd = Math.min(line.length, to);
    // A drag over several rows takes whole table rows: their cells wrap side by side, so screen rows would mix them.
    const copyAs = this.isOneRow ? undefined : line[0]?.copyAs;
    if (copyAs) {
      if (copyAs !== this.copiedAs && line.some((c, at) => at >= colStart && at < colEnd && c.chrome !== true)) {
        this.begin(copyAs.text);
        this.copiedAs = copyAs;
      }
      this.wasVerbatim = false;
      return;
    }
    if (colStart > 0 && colStart < colEnd && line[colStart]?.char === '') {
      const prev = line[colStart - 1];
      if (prev && prev.chrome !== true && prev.char !== '' && getDisplayWidth(prev.char) > 1) colStart -= 1;
    }
    let raw = '';
    for (let c = colStart; c < colEnd; c += 1) {
      const cell = line[c]!;
      if (cell.chrome !== true) raw += cell.char;
    }
    const isVerbatim = line[0]?.verbatim === true || line.find((c) => c.chrome !== true)?.verbatim === true;
    const between = wrapJoinOf(line);
    const goesOn = wrapJoinOf(next) === '';
    if (between !== undefined && this.parts) {
      if (between !== '' && !(this.wasVerbatim && isVerbatim)) {
        this.trimEnd();
        raw = raw.trimStart();
      }
      this.parts.push(between, raw);
      if (between === '' && !goesOn) this.trimEnd();
    } else {
      const text = isVerbatim ? raw : raw.trimStart();
      this.begin(goesOn ? text : text.trimEnd());
    }
    this.wasVerbatim = isVerbatim;
  }

  private begin(text: string): void {
    this.close();
    this.parts = [text];
  }

  private close(): void {
    if (this.parts) this.lines.push(this.parts.join(''));
    this.parts = undefined;
  }

  /** Only the last parts are looked at: a line of many megabytes would take very long to go through for each of its rows. */
  private trimEnd(): void {
    const { parts } = this;
    while (parts && parts.length > 0) {
      const last = parts.pop()!.trimEnd();
      if (last === '' && parts.length > 0) continue;
      parts.push(last);
      return;
    }
  }

  whole(): string {
    this.close();
    return this.lines.join('\n').replace(/^\n+/, '').trimEnd();
  }
}

/** `replaced`: something else was copied before this was on the clipboard. `stopped`: the person did not want to wait for it. */
export type CopyOutcome = 'copied' | 'sent' | 'failed' | 'replaced' | 'stopped';

/** What became of copying `what`: its name, or how many characters it has. */
export function formatCopyReceipt(outcome: CopyOutcome, what: string | number): string {
  const named = typeof what === 'number' ? `${what.toLocaleString()} character${what === 1 ? '' : 's'}` : what;
  if (outcome === 'copied') return `Copied ${named}`;
  if (outcome === 'sent') return `Gave ${named} to your terminal to copy`;
  if (outcome === 'replaced') return `Did not copy ${named}: something else was copied after it`;
  if (outcome === 'stopped') return `Did not copy ${named}: you stopped it`;
  return `Could not copy ${named}: this computer has no program for the clipboard`;
}

export function clipboardWritePrograms(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly (readonly string[])[] {
  // Never fill a remote machine's clipboard over SSH — go straight to OSC 52
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) return [];
  if (platform === 'darwin') return [['pbcopy']];
  const progs: (readonly string[])[] = [];
  if (env['WAYLAND_DISPLAY']) progs.push(['wl-copy']);
  if (env['DISPLAY']) {
    progs.push(['xclip', '-selection', 'clipboard']);
    progs.push(['xsel', '--clipboard', '--input']);
  }
  if (env['WSL_DISTRO_NAME']) progs.push(['clip.exe']);
  return progs;
}

/** `pbcopy` and `pbpaste` go by the language of the terminal. In one that names none they lose every letter outside ASCII. */
const inUtf8 = (platform: NodeJS.Platform): { readonly env?: Record<string, string | undefined> } =>
  platform === 'darwin' ? { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } } : {};

export function encodeOsc52Copy(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

const COPY_PART_CHARS = 1024 * 1024;
/** One that hangs takes nothing more, or doesn't end. Then the next way to copy is tried. */
const TAKES_NOTHING_MS = 10_000;

interface CopyOptions {
  readonly writeTerminal?: ((seq: string) => void) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly whichImpl?: ((bin: string) => string | null) | undefined;
  readonly cwd?: string | undefined;
}

/** The copy that was begun last. */
let latest: { readonly stopper: AbortController; readonly ended: Promise<unknown> } | undefined;

/** What is being copied, from the key press until a program for the clipboard has all of it, by what stops it. */
const onTheWay = new Map<AbortController, Promise<unknown>>();

/** Has the app wait for this copy when it is closed. */
export function followCopy(stopper: AbortController, copy: Promise<unknown>): void {
  onTheWay.set(stopper, copy.catch(() => {}).finally(() => onTheWay.delete(stopper)));
}

export const isCopying = (): boolean => onTheWay.size > 0;

/** Without the app the program for the clipboard would only get a part of the text. */
export async function copyEnded(): Promise<void> {
  while (isCopying()) await Promise.all(onTheWay.values());
}

/** The clipboard keeps what it had: a program that only got a part of the text would put that part there. */
export function stopCopying(): void {
  const stopped: CopyOutcome = 'stopped';
  for (const stopper of onTheWay.keys()) stopper.abort(stopped);
  onTheWay.clear();
}

/**
 * Copy text to the native OS clipboard (`wl-copy`, `xclip`, `xsel`, `pbcopy`, `clip.exe`),
 * falling back to tmux and then bare OSC 52 (including automatically on SSH sessions). A copy that is still going on
 * is stopped first: a slow program for it would put the older text on the clipboard afterwards. So is one whose text is
 * still loading.
 */
export async function copyToClipboard(text: string | Promise<string>, options?: CopyOptions): Promise<CopyOutcome> {
  if (!text) return 'failed';
  const before = latest;
  before?.stopper.abort();
  const stopper = new AbortController();
  const isStopped = new Promise<string>((resolve) => { stopper.signal.addEventListener('abort', () => resolve('')); });
  const whole = Promise.race([text, isStopped]);
  const outcome = Promise.all([whole, before?.ended]).then(([loaded]) => copyUnlessStopped(loaded, stopper.signal, options));
  const own = { stopper, ended: outcome.catch(() => {}) };
  latest = own;
  followCopy(stopper, own.ended);
  try {
    return await outcome;
  } finally {
    if (latest === own) latest = undefined;
  }
}

/** Gives the text to a program. False when it isn't there or did not take all of it. */
async function hasTaken([bin = '', ...args]: readonly string[], text: string, signal: AbortSignal, options: CopyOptions | undefined): Promise<boolean> {
  const resolvedBin = (options?.whichImpl ?? ((name: string) => Bun.which(name)))(bin);
  if (!resolvedBin) return false;
  try {
    const child = spawnContainedProcess([resolvedBin, ...args], {
      cwd: options?.cwd ?? process.cwd(),
      ...inUtf8(options?.platform ?? process.platform),
      sandboxPolicy: 'host',
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const end = (): void => child.kill('SIGKILL');
    const timer = setTimeout(end, TAKES_NOTHING_MS);
    unrefTimer(timer);
    signal.addEventListener('abort', end);
    try {
      // One that has ended already takes no more, and that is thrown here.
      for (let from = 0, to = 0; from < text.length; from = to) {
        to = cutAt(text, from + COPY_PART_CHARS);
        await child.stdin?.write(text.slice(from, to));
        await child.stdin?.flush?.();
        timer.refresh();
      }
      await child.stdin?.end?.();
      return (await child.exited) === 0;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      if (signal.aborted) await child.exited;
    }
  } catch {
    return false;
  }
}

async function copyUnlessStopped(text: string, signal: AbortSignal, options: CopyOptions | undefined): Promise<CopyOutcome> {
  const whyStopped = (): CopyOutcome => (signal.reason === 'stopped' ? 'stopped' : 'replaced');
  if (signal.aborted) return whyStopped();
  if (!text) return 'failed';
  const env = options?.env ?? process.env;
  let isCopied = false;
  for (const program of clipboardWritePrograms(options?.platform ?? process.platform, env)) {
    isCopied = await hasTaken(program, text, signal, options);
    if (signal.aborted) return whyStopped();
    if (isCopied) break;
  }
  // tmux drops the sequence below, and the terminal it is shown in now may be on another computer than this one.
  const isSent = env['TMUX'] ? await hasTaken(['tmux', 'load-buffer', '-w', '-'], text, signal, options) : false;
  if (signal.aborted) return whyStopped();
  if (isCopied || isSent) return isCopied ? 'copied' : 'sent';

  if (options?.writeTerminal) {
    try {
      options.writeTerminal(encodeOsc52Copy(text));
      return 'sent';
    } catch {
      return 'failed';
    }
  }
  return 'failed';
}

/** Validate image binary magic bytes so clipboard error text is never misclassified as an image. */
export function detectImageMimeFromBytes(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return null;
}

export type ClipboardContent =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly mimeType: string; readonly bytes: Uint8Array }
  | { readonly kind: 'empty' }
  /** No way to read this machine's clipboard from here. */
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface ReadClipboardOptions {
  readonly cwd: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly whichImpl?: ((bin: string) => string | null) | undefined;
}

const PASTE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
/** The program that something was copied in hands it over, and one that hangs never does. A large picture takes it a while. */
const CLIPBOARD_SILENCE_MS = 30_000;

export class ClipboardSilentError extends Error {
  override readonly name = 'ClipboardSilentError';

  constructor() {
    super('The program you copied it in does not answer');
  }
}

/** Reads the Windows clipboard's picture as base64 PNG; prints nothing when it holds none. */
const POWERSHELL_READ_IMAGE = [
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
  '$i=[Windows.Forms.Clipboard]::GetImage();',
  'if($i){$m=New-Object IO.MemoryStream;$i.Save($m,[Drawing.Imaging.ImageFormat]::Png);[Convert]::ToBase64String($m.ToArray())}',
].join('');

/**
 * What is on the OS clipboard right now. Copied text wins when an application offers a picture of
 * it too; an image is returned with the type its own bytes say it is.
 */
export async function readClipboard(options: ReadClipboardOptions): Promise<ClipboardContent> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const which = options.whichImpl ?? ((bin: string) => Bun.which(bin));
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) {
    return { kind: 'unavailable', reason: "Over SSH the clipboard is on your own machine — use your terminal's paste for text" };
  }

  const run = async (argv: readonly string[]): Promise<Uint8Array | undefined> => {
    const child = spawnContainedProcess(argv, {
      cwd: options.cwd,
      ...inUtf8(platform),
      sandboxPolicy: 'host',
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    let isSilent = false;
    const timer = setTimeout(() => {
      isSilent = true;
      child.kill('SIGKILL');
    }, CLIPBOARD_SILENCE_MS);
    unrefTimer(timer);
    try {
      const pieces: Uint8Array[] = [];
      const reader = child.stdout?.getReader();
      for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
        pieces.push(read.value);
        timer.refresh();
      }
      const code = await child.exited;
      if (isSilent) throw new ClipboardSilentError();
      return code === 0 ? Buffer.concat(pieces) : undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  const asText = (bytes: Uint8Array | undefined): ClipboardContent | undefined => {
    const text = bytes ? new TextDecoder().decode(bytes) : '';
    return text ? { kind: 'text', text } : undefined;
  };
  const asImage = (bytes: Uint8Array | undefined): ClipboardContent | undefined => {
    const mimeType = bytes ? detectImageMimeFromBytes(bytes) : null;
    return bytes && mimeType ? { kind: 'image', mimeType, bytes } : undefined;
  };
  /** Wayland and X11 both list the types on offer first, then hand over the one asked for. */
  const readOffered = async (list: readonly string[], read: (type: string) => readonly string[], text: readonly string[]): Promise<ClipboardContent> => {
    const offered = new TextDecoder().decode((await run(list)) ?? new Uint8Array()).split('\n').map((t) => t.trim());
    const hasText = offered.some((t) => t.startsWith('text/plain') || t === 'UTF8_STRING' || t === 'STRING');
    const image = PASTE_IMAGE_TYPES.find((t) => offered.includes(t));
    if (image && !hasText) {
      const content = asImage(await run(read(image)));
      if (content) return content;
    }
    return asText(await run(text)) ?? { kind: 'empty' };
  };

  if (platform === 'darwin') {
    const text = asText(await run(['/usr/bin/pbpaste']));
    if (text) return text;
    const hex = /«data PNGf([0-9A-F]+)»/.exec(
      new TextDecoder().decode((await run(['/usr/bin/osascript', '-e', 'get the clipboard as «class PNGf»'])) ?? new Uint8Array()),
    )?.[1];
    return asImage(hex ? new Uint8Array(Buffer.from(hex, 'hex')) : undefined) ?? { kind: 'empty' };
  }
  const wlPaste = env['WAYLAND_DISPLAY'] ? which('wl-paste') : null;
  if (wlPaste) return readOffered([wlPaste, '--list-types'], (type) => [wlPaste, '--type', type], [wlPaste, '--no-newline']);
  const xclip = env['DISPLAY'] ? which('xclip') : null;
  if (xclip) {
    const base = [xclip, '-selection', 'clipboard', '-o'];
    return readOffered([...base, '-t', 'TARGETS'], (type) => [...base, '-t', type], base);
  }
  const xsel = env['DISPLAY'] ? which('xsel') : null;
  if (xsel) return asText(await run([xsel, '--clipboard', '--output'])) ?? { kind: 'empty' };
  const powershell = env['WSL_DISTRO_NAME'] ? which('powershell.exe') : null;
  if (powershell) {
    const text = asText(await run([powershell, '-NoProfile', '-Command', 'Get-Clipboard -Raw']));
    if (text?.kind === 'text' && text.text.trim()) return text;
    const base64 = new TextDecoder().decode((await run([powershell, '-NoProfile', '-STA', '-Command', POWERSHELL_READ_IMAGE])) ?? new Uint8Array()).trim();
    return asImage(new Uint8Array(Buffer.from(base64, 'base64'))) ?? { kind: 'empty' };
  }
  return {
    kind: 'unavailable',
    reason: env['WAYLAND_DISPLAY'] ? 'Install wl-clipboard to paste from here' : 'Install xclip to paste from here',
  };
}

export interface BookmarkRecord {
  readonly key: string;
  readonly label: string;
  readonly savedPath?: string | undefined;
  readonly createdAt: string;
}

interface BookmarkFileShape {
  readonly version: 1;
  readonly items: BookmarkRecord[];
}

function bookmarksIn(value: unknown): BookmarkFileShape | undefined {
  const file = value as BookmarkFileShape | null;
  return file?.version === 1 && Array.isArray(file.items) ? file : undefined;
}

/**
 * Per-block Bookmark & Save-to-File store keyed strictly by `collapseKey` so opening a bookmark
 * always opens the exact saved file (never ambiguous label lookup).
 */
export class BookmarkStore {
  constructor(
    readonly indexFilePath: string,
    readonly savedDir: string,
  ) {}

  private load(): BookmarkFileShape {
    return readPrivateJson(this.indexFilePath, bookmarksIn).value ?? { version: 1, items: [] };
  }

  private save(data: BookmarkFileShape): void {
    replacePrivateJson(this.indexFilePath, `${JSON.stringify(data, null, 2)}\n`, 'bookmarks', bookmarksIn);
  }

  list(): readonly BookmarkRecord[] {
    return this.load().items;
  }

  /** What is said when they can't be read. */
  problem(): string | undefined {
    return whyNotReadable(this.indexFilePath, bookmarksIn);
  }

  savedFileFor(key: string): string | undefined {
    return this.load().items.find((i) => i.key === key)?.savedPath;
  }

  toggle(key: string, label: string): { readonly bookmarked: boolean; readonly record?: BookmarkRecord | undefined } {
    const data = this.load();
    const idx = data.items.findIndex((i) => i.key === key);
    if (idx >= 0) {
      data.items.splice(idx, 1);
      this.save(data);
      return { bookmarked: false };
    }
    const safeLabel = firstChars(sanitizeDisplayText(label), 120);
    const rec: BookmarkRecord = { key, label: safeLabel, createdAt: new Date().toISOString() };
    data.items.unshift(rec);
    this.save(data);
    return { bookmarked: true, record: rec };
  }

  remove(key: string): boolean {
    const data = this.load();
    const idx = data.items.findIndex((i) => i.key === key);
    if (idx < 0) return false;
    data.items.splice(idx, 1);
    this.save(data);
    return true;
  }

  saveToFile(rawContent: string, ext = 'txt', key?: string): string {
    const safeExt = /^[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : 'txt';
    const slug = createHash('sha256').update(key ?? rawContent).digest('hex').slice(0, 12);
    const outPath = join(this.savedDir, `block-${slug}.${safeExt}`);
    writePrivateTextAtomic(outPath, rawContent, 'saved block');
    if (key) {
      const data = this.load();
      const idx = data.items.findIndex((i) => i.key === key);
      if (idx >= 0) {
        const existing = data.items[idx]!;
        data.items[idx] = {
          ...existing,
          label: firstChars(sanitizeDisplayText(existing.label), 120),
          savedPath: outPath,
        };
      } else {
        data.items.unshift({
          key,
          label: firstChars(sanitizeDisplayText(rawContent.trim().split('\n', 1)[0] ?? ''), 80) || key,
          savedPath: outPath,
          createdAt: new Date().toISOString(),
        });
      }
      this.save(data);
    }
    return outPath;
  }
}

export const TERM_ALT_ENTER = '\x1b[?1049h';
export const TERM_ALT_EXIT = '\x1b[?1049l';
export const TERM_MOUSE_ENABLE = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
export const TERM_MOUSE_DISABLE = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';
/** With each key that isn't typed text, kitty's way (flags 1 and 4) also says where it is on a US keyboard. */
export const TERM_KEYBOARD_EXT_ENABLE = '\x1b[>4;2m\x1b[>5u';
export const TERM_KEYBOARD_EXT_DISABLE = '\x1b[>4;0m\x1b[<u';
export const TERM_FOCUS_ENABLE = '\x1b[?1004h';
export const TERM_FOCUS_DISABLE = '\x1b[?1004l';
export const TERM_CURSOR_SHOW = '\x1b[?25h';
export const TERM_CLEAR_VIEWPORT = '\x1b[2J\x1b[H';

export interface TerminalLifecycleOptions {
  readonly write: (seq: string) => void;
  readonly inlineMode?: boolean | undefined;
  readonly mouseCapture?: boolean | undefined;
}

export interface TerminalLifecycleController {
  enter(): void;
  restore(): void;
  isRestored(): boolean;
  isEntered(): boolean;
}

/**
 * Idempotent terminal lifecycle controller:
 * - Never pops Kitty keyboard stack (`<u`) before pushing or twice on suspend + exit.
 * - Skips alt-screen & mouse capture in `inlineMode` / `--accessible` (preserving scrollback & screen readers).
 * - Disables mouse tracking in strict reverse order (`1006l -> 1002l -> 1000l`).
 */
export function createTerminalLifecycle(options: TerminalLifecycleOptions): TerminalLifecycleController {
  let entered = false;
  let restored = false;
  let kittyPushed = false;
  let mouseEnabled = false;
  let altEntered = false;

  const enter = (): void => {
    if (entered) return;
    entered = true;
    restored = false;
    const parts: string[] = [];
    if (!options.inlineMode) {
      parts.push(TERM_ALT_ENTER, TERM_CLEAR_VIEWPORT);
      altEntered = true;
    }
    parts.push(TERM_KEYBOARD_EXT_ENABLE, TERM_PASTE_ENABLE, TERM_FOCUS_ENABLE);
    kittyPushed = true;
    if (!options.inlineMode && options.mouseCapture !== false) {
      parts.push(TERM_MOUSE_ENABLE);
      mouseEnabled = true;
    }
    try {
      options.write(parts.join(''));
    } catch { /* EIO/EPIPE on gone terminal */ }
  };

  const restore = (): void => {
    if (restored || !entered) return;
    restored = true;
    entered = false;
    const parts: string[] = [];
    if (mouseEnabled) {
      parts.push(TERM_MOUSE_DISABLE);
      mouseEnabled = false;
    }
    parts.push(TERM_FOCUS_DISABLE, TERM_PASTE_DISABLE);
    if (kittyPushed) {
      parts.push(TERM_KEYBOARD_EXT_DISABLE);
      kittyPushed = false;
    }
    parts.push(TERM_CURSOR_SHOW);
    if (altEntered) {
      parts.push(TERM_ALT_EXIT);
      altEntered = false;
    }
    try {
      options.write(parts.join(''));
    } catch { /* EIO/EPIPE on gone terminal */ }
  };

  return {
    enter,
    restore,
    isRestored: () => restored,
    isEntered: () => entered,
  };
}
