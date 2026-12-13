import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInteractiveTtyCommand } from '@goodvibes/sandbox';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { KillRing, wordBoundaryBack, wordBoundaryForward } from './keybindings.ts';
import { charDisplayWidth, expandTabs, getDisplayWidth } from './width.ts';

/**
 * Sticky command-key burst guard lifted from v3 (`paste-flood-guard.ts`).
 * Prevents unbracketed multiline pastes from firing N separate submits.
 */
export const PASTE_FLOOD_WINDOW_MS = 120;
export const PASTE_FLOOD_THRESHOLD = 1;

export interface PasteBurstGuardState {
  timestamps: readonly number[];
  suspended: boolean;
  hintShown: boolean;
}

export interface PasteBurstGuardResult {
  readonly dispatch: boolean;
  readonly showHintNow: boolean;
}

export function createPasteBurstGuard(): PasteBurstGuardState {
  return { timestamps: [], suspended: false, hintShown: false };
}

export function trackPasteFloodGuard(guard: PasteBurstGuardState, now: number): PasteBurstGuardResult {
  const lastAt = guard.timestamps.at(-1) ?? -Infinity;
  const isQuietGap = now - lastAt > PASTE_FLOOD_WINDOW_MS;
  if (isQuietGap && guard.suspended) {
    guard.suspended = false;
    guard.hintShown = false;
  }
  guard.timestamps = isQuietGap
    ? [now]
    : [...guard.timestamps.filter((t) => t > now - PASTE_FLOOD_WINDOW_MS), now];
  if (guard.timestamps.length > PASTE_FLOOD_THRESHOLD) {
    guard.suspended = true;
  }
  let showHintNow = false;
  if (guard.suspended && !guard.hintShown) {
    guard.hintShown = true;
    showHintNow = true;
  }
  return { dispatch: !guard.suspended, showHintNow };
}

interface UndoEntry {
  readonly text: string;
  readonly cursor: number;
  readonly at: number;
}

export interface PasteBlock {
  readonly token: string;
  readonly content: string;
  readonly lineCount: number;
}

export interface WrappedComposerView {
  readonly lines: string[];
  readonly cursorRow: number;
  readonly cursorCol: number;
}

/** Word-wrap a single logical line into display rows <= `maxWidth` display columns, respecting UTF-8 code points, tabs, and wide glyphs. */
export function wordWrapLine(
  line: string,
  maxWidth: number,
): Array<{ readonly text: string; readonly start: number; readonly end: number }> {
  const limit = Math.max(4, maxWidth);
  if (getDisplayWidth(line) <= limit) return [{ text: expandTabs(line), start: 0, end: line.length }];
  const rows: Array<{ readonly text: string; readonly start: number; readonly end: number }> = [];
  let rowStart = 0;
  let rowWidth = 0;
  let lastSpaceEnd = -1;
  let lastSpaceWidth = 0;
  let i = 0;

  while (i < line.length) {
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = Math.max(0, charDisplayWidth(cp));

    if (rowWidth + cw > limit && i > rowStart) {
      if (lastSpaceEnd > rowStart && lastSpaceWidth > Math.floor(limit * 0.35)) {
        rows.push({ text: expandTabs(line.slice(rowStart, lastSpaceEnd)), start: rowStart, end: lastSpaceEnd });
        rowStart = lastSpaceEnd;
        i = rowStart;
      } else {
        rows.push({ text: expandTabs(line.slice(rowStart, i)), start: rowStart, end: i });
        rowStart = i;
      }
      rowWidth = 0;
      lastSpaceEnd = -1;
      lastSpaceWidth = 0;
      continue;
    }

    rowWidth += cw;
    i += ch.length;
    if (ch === ' ' || ch === '\t') {
      lastSpaceEnd = i;
      lastSpaceWidth = rowWidth;
    }
  }
  if (rowStart < line.length || rows.length === 0) {
    rows.push({ text: expandTabs(line.slice(rowStart)), start: rowStart, end: line.length });
  }
  return rows;
}

/** Step backward by one full Unicode code point in a UTF-16 string. */
function prevCodePointIndex(text: string, pos: number): number {
  if (pos <= 0) return 0;
  const lo = text.charCodeAt(pos - 1);
  if (pos >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
    const hi = text.charCodeAt(pos - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return pos - 2;
  }
  return pos - 1;
}

/** Step forward by one full Unicode code point in a UTF-16 string. */
function nextCodePointIndex(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  const hi = text.charCodeAt(pos);
  if (pos + 1 < text.length && hi >= 0xd800 && hi <= 0xdbff) {
    const lo = text.charCodeAt(pos + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return pos + 2;
  }
  return pos + 1;
}

/** Snap a UTF-16 index back by 1 if it lands in the middle of a surrogate pair. */
function snapToCodePointBoundary(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(text.length, pos));
  if (clamped > 0 && clamped < text.length) {
    const lo = text.charCodeAt(clamped);
    const hi = text.charCodeAt(clamped - 1);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
      return clamped - 1;
    }
  }
  return clamped;
}

const UNDO_COALESCE_MS = 500;
const MAX_UNDO_DEPTH = 100;

/**
 * Stateful multiline composer buffer with cursor navigation, word-wrap cursor mapping,
 * 500ms coalesced undo/redo, collapsed bracketed-paste blocks, and prompt history.
 */
export class ComposerBuffer {
  private text = '';
  private cursor = 0;
  private readonly undoStack: UndoEntry[] = [];
  private readonly redoStack: UndoEntry[] = [];
  private readonly pasteBlocks = new Map<string, PasteBlock>();
  readonly killRing = new KillRing();
  private nextPasteId = 1;
  private history: string[] = [];
  private historyIdx = -1;
  private historyDraft = '';

  constructor(initialHistory: readonly string[] = []) {
    this.history = [...initialHistory];
  }

  setHistory(entries: readonly string[]): void {
    this.history = [...entries];
    this.historyIdx = -1;
  }

  getDisplayText(): string {
    return this.text;
  }

  /** Expand any collapsed `[Pasted N lines #id]` placeholders back to their full text. */
  getExpandedText(): string {
    let out = this.text;
    for (const block of this.pasteBlocks.values()) {
      out = out.split(block.token).join(block.content);
    }
    return out;
  }

  getCursor(): number {
    return this.cursor;
  }

  isEmpty(): boolean {
    return this.text.length === 0;
  }

  private pushUndo(now: number, coalesce: boolean): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (coalesce && top && now - top.at <= UNDO_COALESCE_MS) {
      return;
    }
    this.undoStack.push({ text: this.text, cursor: this.cursor, at: now });
    if (this.undoStack.length > MAX_UNDO_DEPTH) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  setValue(nextText: string, cursor?: number, now = Date.now()): void {
    this.killRing.clearYankState();
    const sanitized = stripAllAnsi(nextText.replace(/\r\n?/g, '\n'));
    const rawCursor = cursor === undefined ? sanitized.length : cursor;
    const safeCursor = snapToCodePointBoundary(sanitized, rawCursor);
    if (sanitized === this.text && safeCursor === this.cursor) return;
    this.pushUndo(now, false);
    this.text = sanitized;
    this.cursor = safeCursor;
    this.historyIdx = -1;
  }

  clear(): void {
    this.killRing.clearYankState();
    this.text = '';
    this.cursor = 0;
    this.pasteBlocks.clear();
    this.historyIdx = -1;
    this.historyDraft = '';
  }

  insert(chars: string, now = Date.now()): void {
    if (!chars) return;
    const normalized = stripAllAnsi(chars.replace(/\r\n?/g, '\n'));
    if (!normalized) return;
    this.killRing.clearYankState();
    this.pushUndo(now, normalized.length === 1 && normalized !== '\n');
    this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
    this.cursor += normalized.length;
    this.historyIdx = -1;
  }

  /** Emacs `Ctrl+U`: kill from current line start to cursor and push to kill ring. */
  killToLineStart(now = Date.now()): string {
    const start = this.prevNewlineBefore(this.cursor) + 1;
    if (start >= this.cursor) return '';
    const killed = this.text.slice(start, this.cursor);
    this.pushUndo(now, false);
    this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
    this.cursor = start;
    this.killRing.push(killed);
    return killed;
  }

  /** Emacs `Alt+K` / `Ctrl+K`: kill from cursor to end of current line and push to kill ring. */
  killToLineEnd(now = Date.now()): string {
    const nl = this.text.indexOf('\n', this.cursor);
    const end = nl === -1 ? this.text.length : nl;
    if (end <= this.cursor) return '';
    const killed = this.text.slice(this.cursor, end);
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
    this.killRing.push(killed);
    return killed;
  }

  /** Emacs `Ctrl+W`: kill word backward using Unicode word boundaries and push to kill ring. */
  killWordBackward(now = Date.now()): string {
    const start = wordBoundaryBack(this.text, this.cursor);
    if (start >= this.cursor) return '';
    const killed = this.text.slice(start, this.cursor);
    this.pushUndo(now, false);
    this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
    this.cursor = start;
    this.killRing.push(killed);
    return killed;
  }

  /** Emacs `Alt+D`: kill word forward using Unicode word boundaries and push to kill ring. */
  killWordForward(now = Date.now()): string {
    const end = wordBoundaryForward(this.text, this.cursor);
    if (end <= this.cursor) return '';
    const killed = this.text.slice(this.cursor, end);
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + this.text.slice(end);
    this.killRing.push(killed);
    return killed;
  }

  /** Emacs `Ctrl+Y`: yank latest entry from kill ring at cursor. */
  yank(now = Date.now()): boolean {
    const inserted = this.killRing.yank(this.cursor);
    if (inserted === undefined) return false;
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + inserted + this.text.slice(this.cursor);
    this.cursor += inserted.length;
    return true;
  }

  /** Emacs `Alt+Y`: replace previous yank span with the next entry in the kill ring. */
  yankPop(now = Date.now()): boolean {
    const popped = this.killRing.yankPop();
    if (!popped) return false;
    this.pushUndo(now, false);
    this.text =
      this.text.slice(0, popped.replaceStart)
      + popped.text
      + this.text.slice(popped.replaceStart + popped.replaceLength);
    this.cursor = popped.replaceStart + popped.text.length;
    return true;
  }

  insertNewline(now = Date.now()): void {
    this.insert('\n', now);
  }

  /**
   * Insert bracketed paste content. Large pastes (>= 4 lines or >= 400 chars) are
   * collapsed into a compact `[Pasted N lines #k]` token that expands cleanly on submit.
   */
  insertPaste(rawContent: string, now = Date.now()): void {
    const normalized = stripAllAnsi(rawContent.replace(/\r\n?/g, '\n'));
    if (!normalized) return;
    this.killRing.clearYankState();
    const lineCount = normalized.split('\n').length;
    if (lineCount >= 4 || normalized.length >= 400) {
      const id = this.nextPasteId++;
      const token = `[Pasted ${lineCount} lines #${id}]`;
      this.pasteBlocks.set(token, { token, content: normalized, lineCount });
      this.pushUndo(now, false);
      this.text = this.text.slice(0, this.cursor) + token + this.text.slice(this.cursor);
      this.cursor += token.length;
      this.historyIdx = -1;
      return;
    }
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
    this.cursor += normalized.length;
    this.historyIdx = -1;
  }

  private prevNewlineBefore(pos: number): number {
    return pos <= 0 ? -1 : this.text.lastIndexOf('\n', pos - 1);
  }

  backspace(now = Date.now()): void {
    this.killRing.clearYankState();
    if (this.cursor <= 0) return;
    // If cursor sits right after a collapsed paste token, delete the whole token atomically
    // and retain pasteBlocks entry so Ctrl+Z restores full expandable content.
    for (const token of this.pasteBlocks.keys()) {
      if (this.cursor >= token.length && this.text.slice(this.cursor - token.length, this.cursor) === token) {
        this.pushUndo(now, false);
        this.text = this.text.slice(0, this.cursor - token.length) + this.text.slice(this.cursor);
        this.cursor -= token.length;
        return;
      }
    }
    this.pushUndo(now, true);
    const prev = prevCodePointIndex(this.text, this.cursor);
    this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
    this.cursor = prev;
  }

  deleteForward(now = Date.now()): void {
    this.killRing.clearYankState();
    if (this.cursor >= this.text.length) return;
    // If cursor sits right before a collapsed paste token, delete the whole token atomically
    // and retain pasteBlocks entry so Ctrl+Z restores full expandable content.
    for (const token of this.pasteBlocks.keys()) {
      if (this.text.startsWith(token, this.cursor)) {
        this.pushUndo(now, false);
        this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + token.length);
        return;
      }
    }
    this.pushUndo(now, true);
    const next = nextCodePointIndex(this.text, this.cursor);
    this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
  }

  deleteWordBack(now = Date.now()): void {
    this.killWordBackward(now);
  }

  moveLeft(): void {
    this.killRing.clearYankState();
    this.cursor = prevCodePointIndex(this.text, this.cursor);
  }

  moveRight(): void {
    this.killRing.clearYankState();
    this.cursor = nextCodePointIndex(this.text, this.cursor);
  }

  moveWordLeft(): void {
    this.killRing.clearYankState();
    let idx = this.cursor;
    while (idx > 0) {
      const prev = prevCodePointIndex(this.text, idx);
      if (!/\s/.test(this.text.slice(prev, idx))) break;
      idx = prev;
    }
    while (idx > 0) {
      const prev = prevCodePointIndex(this.text, idx);
      if (/\s/.test(this.text.slice(prev, idx))) break;
      idx = prev;
    }
    this.cursor = idx;
  }

  moveWordRight(): void {
    this.killRing.clearYankState();
    let idx = this.cursor;
    while (idx < this.text.length) {
      const next = nextCodePointIndex(this.text, idx);
      if (!/\s/.test(this.text.slice(idx, next))) break;
      idx = next;
    }
    while (idx < this.text.length) {
      const next = nextCodePointIndex(this.text, idx);
      if (/\s/.test(this.text.slice(idx, next))) break;
      idx = next;
    }
    this.cursor = idx;
  }

  moveLineStart(): void {
    this.killRing.clearYankState();
    const nl = this.prevNewlineBefore(this.cursor);
    this.cursor = nl + 1;
  }

  moveLineEnd(): void {
    this.killRing.clearYankState();
    const nl = this.text.indexOf('\n', this.cursor);
    this.cursor = nl === -1 ? this.text.length : nl;
  }

  /** Move cursor up a line, or step back in prompt history if already on the first line. */
  moveUpOrHistory(): void {
    this.killRing.clearYankState();
    const prevNl = this.prevNewlineBefore(this.cursor);
    if (prevNl === -1) {
      this.historyPrev();
      return;
    }
    const col = this.cursor - (prevNl + 1);
    const prevLineStart = this.prevNewlineBefore(prevNl) + 1;
    const prevLineLen = prevNl - prevLineStart;
    this.cursor = snapToCodePointBoundary(this.text, prevLineStart + Math.min(col, prevLineLen));
  }

  /** Move cursor down a line, or step forward in prompt history if already on the last line. */
  moveDownOrHistory(): void {
    this.killRing.clearYankState();
    const nextNl = this.text.indexOf('\n', this.cursor);
    if (nextNl === -1) {
      this.historyNext();
      return;
    }
    const lineStart = this.prevNewlineBefore(this.cursor) + 1;
    const col = this.cursor - lineStart;
    const afterNl = this.text.indexOf('\n', nextNl + 1);
    const nextLineLen = (afterNl === -1 ? this.text.length : afterNl) - (nextNl + 1);
    this.cursor = snapToCodePointBoundary(this.text, nextNl + 1 + Math.min(col, nextLineLen));
  }

  historyPrev(): void {
    this.killRing.clearYankState();
    if (this.history.length === 0) return;
    if (this.historyIdx === -1) {
      this.historyDraft = this.text;
      this.historyIdx = 0;
    } else if (this.historyIdx < this.history.length - 1) {
      this.historyIdx += 1;
    }
    const entry = this.history[this.historyIdx];
    if (entry !== undefined) {
      const sanitized = stripAllAnsi(entry.replace(/\r\n?/g, '\n'));
      this.text = sanitized;
      this.cursor = sanitized.length;
    }
  }

  historyNext(): void {
    this.killRing.clearYankState();
    if (this.historyIdx === -1) return;
    if (this.historyIdx === 0) {
      this.historyIdx = -1;
      this.text = this.historyDraft;
      this.cursor = this.text.length;
      return;
    }
    this.historyIdx -= 1;
    const entry = this.history[this.historyIdx];
    if (entry !== undefined) {
      const sanitized = stripAllAnsi(entry.replace(/\r\n?/g, '\n'));
      this.text = sanitized;
      this.cursor = sanitized.length;
    }
  }

  undo(): boolean {
    this.killRing.clearYankState();
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({ text: this.text, cursor: this.cursor, at: Date.now() });
    this.text = prev.text;
    this.cursor = prev.cursor;
    return true;
  }

  redo(): boolean {
    this.killRing.clearYankState();
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({ text: this.text, cursor: this.cursor, at: Date.now() });
    this.text = next.text;
    this.cursor = next.cursor;
    return true;
  }

  /** Render wrapped display lines and map the logical cursor offset to `(cursorRow, cursorCol)`. */
  renderWrappedLines(innerWidth: number): WrappedComposerView {
    const width = Math.max(8, innerWidth);
    const logicalLines = this.text.split('\n');
    const outLines: string[] = [];
    let cursorRow = 0;
    let cursorCol = 0;
    let offset = 0;
    let found = false;

    for (let li = 0; li < logicalLines.length; li += 1) {
      const logical = logicalLines[li]!;
      const wrapped = wordWrapLine(logical, width);
      for (let wi = 0; wi < wrapped.length; wi += 1) {
        const seg = wrapped[wi]!;
        const segStart = offset + seg.start;
        const segEnd = offset + seg.end;
        const isLastSeg = wi === wrapped.length - 1;
        if (!found && this.cursor >= segStart && (this.cursor < segEnd || (isLastSeg && this.cursor <= segEnd))) {
          cursorRow = outLines.length;
          cursorCol = Math.min(width, getDisplayWidth(logical.slice(seg.start, this.cursor - offset)));
          found = true;
        }
        outLines.push(seg.text);
      }
      offset += logical.length + 1;
    }

    if (!found && outLines.length > 0) {
      cursorRow = outLines.length - 1;
      cursorCol = Math.min(width, getDisplayWidth(outLines[cursorRow]!));
    }
    return { lines: outLines, cursorRow, cursorCol };
  }
}

/** Parse `$VISUAL`/`$EDITOR` honoring single/double quotes and backslash escapes (never `sh -c`). */
export function parseEditorCommand(rawEditor: string): string[] {
  const argv: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < rawEditor.length; i += 1) {
    const ch = rawEditor[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < rawEditor.length && (rawEditor[i + 1] === '"' || rawEditor[i + 1] === '\\')) {
        cur += rawEditor[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < rawEditor.length) {
      cur += rawEditor[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        argv.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken || cur.length > 0) {
    argv.push(cur);
  }
  return argv;
}

/**
 * Open the user's `$VISUAL` or `$EDITOR` on a mode-0600 temporary file to edit long prompts.
 * Uses argv-only execution via `@goodvibes/sandbox` (never `sh -c`).
 */
export function openExternalEditor(
  initialText: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly ok: boolean; readonly text: string; readonly error?: string | undefined } {
  const rawEditor = (env['VISUAL'] || env['EDITOR'] || 'vi').trim();
  const argv = parseEditorCommand(rawEditor);
  if (argv.length === 0 || !argv[0]) {
    return { ok: false, text: initialText, error: 'No $VISUAL or $EDITOR configured' };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'goodvibes-prompt-'));
  try {
    try { chmodSync(tmpDir, 0o700); } catch { /* ignore */ }
    const tmpPath = join(tmpDir, 'prompt.md');
    writeFileSync(tmpPath, initialText, { mode: 0o600, flag: 'wx' });
    try { chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
    const exitCode = runInteractiveTtyCommand([...argv, tmpPath], { env });
    if (exitCode !== 0) {
      return { ok: false, text: initialText, error: `Editor "${argv[0]}" exited with code ${exitCode}` };
    }
    const edited = readFileSync(tmpPath, 'utf8').replace(/\r\n?/g, '\n');
    return { ok: true, text: edited };
  } catch (err) {
    return { ok: false, text: initialText, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
