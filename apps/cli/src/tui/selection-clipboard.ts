import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import type { Line, TerminalBuffer } from './cell-grid.ts';
import { getDisplayWidth } from './width.ts';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * In-TUI mouse & keyboard text selection (chrome-stripped, soft-wrap-rejoining),
 * native OS clipboard + OSC 52 SSH fallback, per-block Save/Bookmark store, and
 * idempotent terminal lifecycle restoration, lifted from `main@0793f5bee:terminal-shell/src/`.
 */

export interface SelectionPoint {
  readonly col: number;
  readonly row: number;
}

export interface NormalizedSelection {
  readonly start: SelectionPoint;
  readonly end: SelectionPoint;
}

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
        });
      }
    }
  }

  /**
   * Extract clean selected plain text from `history`, stripping all layout `chrome` cells
   * and rejoining soft-wrapped rows via `wrapJoin` while preserving `verbatim` code indentation.
   */
  getSelectedText(history: readonly Line[]): string {
    const norm = this.getNormalized();
    if (!norm || history.length === 0) return '';
    const startRow = Math.max(0, Math.min(history.length - 1, norm.start.row));
    const endRow = Math.max(0, Math.min(history.length - 1, norm.end.row));
    if (startRow === endRow && norm.start.col === norm.end.col) return '';

    const outLines: string[] = [];
    let prevVerbatim = false;

    for (let r = startRow; r <= endRow; r += 1) {
      const line = history[r];
      if (!line || line.length === 0) continue;
      // Skip rows made exclusively of layout chrome (code-block frames, borders)
      if (line.every((c) => c.chrome === true)) continue;

      let colStart = r === startRow ? Math.max(0, norm.start.col) : 0;
      const colEnd = r === endRow ? Math.min(line.length, norm.end.col) : line.length;
      if (colStart > 0 && colStart < colEnd && line[colStart]?.char === '') {
        const prev = line[colStart - 1];
        if (prev && prev.chrome !== true && prev.char !== '' && getDisplayWidth(prev.char) > 1) {
          colStart -= 1;
        }
      }
      let raw = '';
      for (let c = colStart; c < colEnd; c += 1) {
        const cell = line[c]!;
        if (cell.chrome === true || cell.char === '') continue;
        raw += cell.char;
      }

      const head = line[0];
      const firstContent = line.find((c) => c.chrome !== true);
      const isVerbatim = head?.verbatim === true || firstContent?.verbatim === true;
      const wrapJoin = head?.wrapJoin ?? firstContent?.wrapJoin;
      const nextLine = r < endRow ? history[r + 1] : undefined;
      const nextFirstContent = nextLine?.find((c) => c.chrome !== true);
      const nextContinuesRaw = (nextLine?.[0]?.wrapJoin ?? nextFirstContent?.wrapJoin) === '';

      if (r > startRow && wrapJoin !== undefined && outLines.length > 0) {
        const prev = outLines[outLines.length - 1]!;
        if (wrapJoin === '') {
          const joined = `${prev}${raw}`;
          outLines[outLines.length - 1] = nextContinuesRaw ? joined : joined.trimEnd();
        } else {
          outLines[outLines.length - 1] =
            prevVerbatim && isVerbatim
              ? `${prev}${wrapJoin}${raw}`
              : `${prev.trimEnd()}${wrapJoin}${raw.trimStart()}`;
        }
      } else if (nextContinuesRaw) {
        outLines.push(isVerbatim ? raw : raw.trimStart());
      } else {
        const cleaned = isVerbatim ? raw.trimEnd() : raw.trim();
        outLines.push(cleaned);
      }
      prevVerbatim = isVerbatim;
    }

    return outLines.join('\n').trimEnd();
  }
}

export type CopyOutcome = 'copied' | 'sent' | 'failed';

export function clipboardWritePrograms(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly (readonly string[])[] {
  // Never fill a remote machine's clipboard over SSH — go straight to OSC 52
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) return [];
  if (platform === 'darwin') return [['pbcopy']];
  if (platform === 'win32') return [['clip.exe']];
  const progs: (readonly string[])[] = [];
  if (env['WAYLAND_DISPLAY']) progs.push(['wl-copy']);
  if (env['DISPLAY']) {
    progs.push(['xclip', '-selection', 'clipboard']);
    progs.push(['xsel', '--clipboard', '--input']);
  }
  if (env['WSL_DISTRO_NAME']) progs.push(['clip.exe']);
  return progs;
}

export const MAX_OSC52_PAYLOAD_BYTES = 256 * 1024;

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const raw = Buffer.from(text, 'utf8');
  if (raw.byteLength <= maxBytes) return text;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we never cut mid-character
  while (end > 0 && (raw[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return raw.subarray(0, end).toString('utf8');
}

export function encodeOsc52Copy(text: string, maxBytes = MAX_OSC52_PAYLOAD_BYTES): string {
  const bounded = truncateUtf8Bytes(text, maxBytes);
  return `\x1b]52;c;${Buffer.from(bounded, 'utf8').toString('base64')}\x07`;
}

/**
 * Copy text to the native OS clipboard (`wl-copy`, `xclip`, `xsel`, `pbcopy`, `clip.exe`),
 * falling back to bare OSC 52 (including automatically on SSH sessions).
 */
export async function copyToClipboard(
  text: string,
  options?: {
    readonly writeTerminal?: ((seq: string) => void) | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly whichImpl?: ((bin: string) => string | null) | undefined;
    readonly cwd?: string | undefined;
  },
): Promise<CopyOutcome> {
  if (!text) return 'failed';
  const env = options?.env ?? process.env;
  const which = options?.whichImpl ?? ((bin: string) => Bun.which(bin));
  const programs = clipboardWritePrograms(options?.platform ?? process.platform, env);

  for (const argv of programs) {
    const resolvedBin = which(argv[0]!);
    if (!resolvedBin) continue;
    try {
      const child = spawnContainedProcess([resolvedBin, ...argv.slice(1)], {
        cwd: options?.cwd ?? process.cwd(),
        sandboxPolicy: 'host',
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      child.stdin?.write(text);
      child.stdin?.end?.();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const exitCode = await Promise.race([
        child.exited,
        new Promise<number>((resolve) => {
          timeoutHandle = setTimeout(() => {
            child.kill('SIGTERM');
            resolve(124);
          }, 3_000);
          unrefTimer(timeoutHandle);
        }),
      ]).finally(() => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      });
      if (exitCode === 0) return 'copied';
    } catch {
      // Try next backend
    }
  }

  if (options?.writeTerminal) {
    try {
      options.writeTerminal(encodeOsc52Copy(text, MAX_OSC52_PAYLOAD_BYTES));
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
    if (!existsSync(this.indexFilePath)) return { version: 1, items: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.indexFilePath, 'utf8')) as BookmarkFileShape;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.items)) return parsed;
    } catch { /* ignore corrupt bookmark file */ }
    return { version: 1, items: [] };
  }

  private save(data: BookmarkFileShape): void {
    const parentDir = dirname(this.indexFilePath);
    try {
      const dirSt = lstatSync(parentDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory bookmarks dir at ${parentDir}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    try {
      const fileSt = lstatSync(this.indexFilePath);
      if (fileSt.isSymbolicLink() || fileSt.isDirectory()) {
        throw new Error(`Refusing to overwrite symlink or directory at ${this.indexFilePath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const tmp = `${this.indexFilePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try { chmodSync(tmp, 0o600); } catch { /* ignore on win32 */ }
      renameSync(tmp, this.indexFilePath);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore cleanup error */ }
      throw err;
    }
  }

  list(): readonly BookmarkRecord[] {
    return this.load().items;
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
    const safeLabel = sanitizeDisplayText(redactLocalText(label)).slice(0, 120);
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
    const sanitized = redactLocalText(rawContent);
    const slug = createHash('sha256').update(key ?? sanitized).digest('hex').slice(0, 12);
    try {
      const dirSt = lstatSync(this.savedDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory saved dir at ${this.savedDir}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    mkdirSync(this.savedDir, { recursive: true, mode: 0o700 });
    const outPath = join(this.savedDir, `block-${slug}.${safeExt}`);
    try {
      const outSt = lstatSync(outPath);
      if (outSt.isSymbolicLink() || outSt.isDirectory()) {
        throw new Error(`Refusing to overwrite symlink or directory at ${outPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const tmpPath = `${outPath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(tmpPath, sanitized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try { chmodSync(tmpPath, 0o600); } catch { /* ignore on win32 */ }
      renameSync(tmpPath, outPath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
      throw err;
    }
    if (key) {
      const data = this.load();
      const idx = data.items.findIndex((i) => i.key === key);
      if (idx >= 0) {
        const existing = data.items[idx]!;
        data.items[idx] = {
          ...existing,
          label: sanitizeDisplayText(redactLocalText(existing.label)).slice(0, 120),
          savedPath: outPath,
        };
      } else {
        data.items.unshift({
          key,
          label: sanitizeDisplayText(redactLocalText(sanitized.trim().split('\n', 1)[0] ?? '')).slice(0, 80) || key,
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
export const TERM_KEYBOARD_EXT_ENABLE = '\x1b[>4;2m\x1b[>1u';
export const TERM_KEYBOARD_EXT_DISABLE = '\x1b[>4;0m\x1b[<u';
export const TERM_PASTE_ENABLE = '\x1b[?2004h';
export const TERM_PASTE_DISABLE = '\x1b[?2004l';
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
