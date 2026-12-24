import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { runInteractiveTtyCommand } from '@goodvibes/sandbox';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { KillRing, wordBoundaryBack, wordBoundaryForward } from './keybindings.ts';
import { expandTabs, getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, TAB_WIDTH } from './width.ts';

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
  /** A pasted image: its token stays in the text and the image is sent beside it. */
  readonly image?: AttachmentRecord | undefined;
}

/** Images one message can carry. */
export const MAX_COMPOSER_IMAGES = 16;
/** The most they can be together, as in the web app. */
export const MAX_COMPOSER_IMAGE_BYTES = 10 * 1024 * 1024;

export interface WrappedComposerView {
  readonly lines: string[];
  readonly cursorRow: number;
  readonly cursorCol: number;
}

/** Word-wrap a single logical line into display rows <= `maxWidth` display columns, respecting full grapheme clusters, tabs, and wide glyphs. */
export function wordWrapLine(
  line: string,
  maxWidth: number,
): Array<{ readonly text: string; readonly start: number; readonly end: number }> {
  const limit = Math.max(4, maxWidth);
  if (getDisplayWidth(line) <= limit) return [{ text: expandTabs(line), start: 0, end: line.length }];
  const clusters: Array<{ readonly g: string; readonly start: number; readonly end: number; readonly cw: number }> = [];
  let pos = 0;
  for (const g of segmentGraphemes(line)) {
    const end = pos + g.length;
    const cw = g === '\t' ? TAB_WIDTH : Math.max(0, graphemeDisplayWidth(g));
    clusters.push({ g, start: pos, end, cw });
    pos = end;
  }
  const rows: Array<{ readonly text: string; readonly start: number; readonly end: number }> = [];
  let rowStartCluster = 0;
  let rowWidth = 0;
  let lastSpaceNextCluster = -1;
  let lastSpaceWidth = 0;
  let ci = 0;

  while (ci < clusters.length) {
    const entry = clusters[ci]!;
    if (entry.cw > 0 && rowWidth + entry.cw > limit && ci > rowStartCluster) {
      const startOff = clusters[rowStartCluster]!.start;
      if (lastSpaceNextCluster > rowStartCluster && lastSpaceWidth > Math.floor(limit * 0.35)) {
        const endOff = clusters[lastSpaceNextCluster - 1]!.end;
        rows.push({ text: expandTabs(line.slice(startOff, endOff)), start: startOff, end: endOff });
        rowStartCluster = lastSpaceNextCluster;
        ci = rowStartCluster;
      } else {
        const endOff = entry.start;
        rows.push({ text: expandTabs(line.slice(startOff, endOff)), start: startOff, end: endOff });
        rowStartCluster = ci;
      }
      rowWidth = 0;
      lastSpaceNextCluster = -1;
      lastSpaceWidth = 0;
      continue;
    }

    rowWidth += entry.cw;
    ci += 1;
    if (entry.g === ' ' || entry.g === '\t') {
      lastSpaceNextCluster = ci;
      lastSpaceWidth = rowWidth;
    }
  }
  if (rowStartCluster < clusters.length || rows.length === 0) {
    const startOff = rowStartCluster < clusters.length ? clusters[rowStartCluster]!.start : line.length;
    rows.push({ text: expandTabs(line.slice(startOff)), start: startOff, end: line.length });
  }
  return rows;
}

/** Step backward by one full Unicode grapheme cluster in a UTF-16 string. */
function prevGraphemeIndex(text: string, pos: number): number {
  if (pos <= 0) return 0;
  if (text[pos - 1] === '\n') return pos - 1;
  const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
  let prev = lineStart;
  let offset = lineStart;
  for (const g of segmentGraphemes(text.slice(lineStart, pos))) {
    prev = offset;
    offset += g.length;
  }
  return prev;
}

/** Step forward by one full Unicode grapheme cluster in a UTF-16 string. */
function nextGraphemeIndex(text: string, pos: number): number {
  if (pos >= text.length) return text.length;
  if (text[pos] === '\n') return pos + 1;
  const lineStart = pos > 0 ? text.lastIndexOf('\n', pos - 1) + 1 : 0;
  const nl = text.indexOf('\n', pos);
  const lineEnd = nl === -1 ? text.length : nl;
  let offset = lineStart;
  for (const g of segmentGraphemes(text.slice(lineStart, lineEnd))) {
    const next = offset + g.length;
    if (next > pos) return next;
    offset = next;
  }
  return lineEnd;
}

/** Snap a UTF-16 index back to the enclosing grapheme cluster boundary. */
function snapToGraphemeBoundary(text: string, pos: number): number {
  const clamped = Math.max(0, Math.min(text.length, pos));
  if (clamped === 0 || clamped === text.length) return clamped;
  if (text[clamped] === '\n' || text[clamped - 1] === '\n') return clamped;
  const lineStart = text.lastIndexOf('\n', clamped - 1) + 1;
  const nl = text.indexOf('\n', clamped);
  const lineEnd = nl === -1 ? text.length : nl;
  let offset = lineStart;
  for (const g of segmentGraphemes(text.slice(lineStart, lineEnd))) {
    const next = offset + g.length;
    if (clamped <= offset) return offset;
    if (clamped < next) return offset;
    offset = next;
  }
  return lineEnd;
}

/** Find the grapheme-aligned UTF-16 offset on `line` whose display column is closest to `targetCol` without exceeding it. */
function offsetForDisplayCol(line: string, targetCol: number): number {
  if (targetCol <= 0 || line.length === 0) return 0;
  let col = 0;
  let offset = 0;
  for (const g of segmentGraphemes(line)) {
    const w = g === '\t' ? TAB_WIDTH : Math.max(0, graphemeDisplayWidth(g));
    if (col + w > targetCol) break;
    col += w;
    offset += g.length;
  }
  return offset;
}

const UNDO_COALESCE_MS = 500;
const MAX_UNDO_DEPTH = 100;
const MAX_PASTE_BLOCKS = 32;
const MAX_PASTE_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_EXPANDED_TEXT_CHARS = 4 * 1024 * 1024;

export interface ComposerDraft {
  readonly text: string;
  readonly cursor: number;
  readonly pasteBlocks: readonly PasteBlock[];
}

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

  /** Expand any collapsed `[Pasted N lines #id]` placeholders back to their full text in a single bounded pass. */
  getExpandedText(): string {
    if (this.pasteBlocks.size === 0) return this.text;
    const byToken = new Map<string, string>();
    const escapedTokens: string[] = [];
    for (const block of this.pasteBlocks.values()) {
      byToken.set(block.token, block.content);
      escapedTokens.push(block.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
    if (escapedTokens.length === 0) return this.text;
    escapedTokens.sort((a, b) => b.length - a.length);
    const re = new RegExp(escapedTokens.join('|'), 'g');
    let out = '';
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(this.text)) !== null) {
      const prefix = this.text.slice(lastIndex, match.index);
      if (out.length + prefix.length >= MAX_EXPANDED_TEXT_CHARS) {
        return out + prefix.slice(0, MAX_EXPANDED_TEXT_CHARS - out.length);
      }
      out += prefix;
      const replacement = byToken.get(match[0]) ?? match[0];
      const room = MAX_EXPANDED_TEXT_CHARS - out.length;
      if (replacement.length >= room) {
        return out + replacement.slice(0, room);
      }
      out += replacement;
      lastIndex = match.index + match[0].length;
    }
    const tail = this.text.slice(lastIndex);
    if (out.length + tail.length > MAX_EXPANDED_TEXT_CHARS) {
      return out + tail.slice(0, MAX_EXPANDED_TEXT_CHARS - out.length);
    }
    return out + tail;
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
    const safeCursor = snapToGraphemeBoundary(sanitized, rawCursor);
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
    this.undoStack.length = 0;
    this.redoStack.length = 0;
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
    this.historyIdx = -1;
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
    this.historyIdx = -1;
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
    this.historyIdx = -1;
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
    this.historyIdx = -1;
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
    this.historyIdx = -1;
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
    this.historyIdx = -1;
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
      const boundedContent = normalized.length > MAX_PASTE_TOTAL_CHARS
        ? normalized.slice(0, MAX_PASTE_TOTAL_CHARS)
        : normalized;
      const id = this.nextPasteId++;
      const token = `[Pasted ${lineCount} lines #${id}]`;
      this.pasteBlocks.set(token, { token, content: boundedContent, lineCount });
      this.prunePasteBlocks(token);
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

  /** What is being written, with its pasted text and images. */
  getDraft(): ComposerDraft {
    return { text: this.text, cursor: this.cursor, pasteBlocks: [...this.pasteBlocks.values()] };
  }

  /** Go on with something written earlier, in place of what is there. */
  setDraft(draft: ComposerDraft): void {
    this.clear();
    this.text = draft.text;
    this.cursor = draft.cursor;
    for (const block of draft.pasteBlocks) this.pasteBlocks.set(block.token, block);
  }

  /** Add a pasted image as an `[Image #k]` token at the cursor. */
  insertImage(mimeType: string, bytes: Uint8Array, now = Date.now()): void {
    this.killRing.clearYankState();
    const id = this.nextPasteId++;
    const token = `[Image #${id}]`;
    this.pasteBlocks.set(token, {
      token,
      content: token,
      lineCount: 1,
      image: {
        id: `image-${id}`,
        name: `image-${id}.${mimeType.slice('image/'.length)}`,
        mimeType,
        sizeBytes: bytes.byteLength,
        dataBase64: Buffer.from(bytes).toString('base64'),
      },
    });
    this.prunePasteBlocks(token);
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + token + this.text.slice(this.cursor);
    this.cursor += token.length;
    this.historyIdx = -1;
  }

  /** The pasted images whose tokens are still in the text, in the order they appear. */
  getImages(): readonly AttachmentRecord[] {
    return [...this.pasteBlocks.values()]
      .flatMap((b) => (b.image && this.text.includes(b.token) ? [{ image: b.image, at: this.text.indexOf(b.token) }] : []))
      .sort((a, b) => a.at - b.at)
      .map((e) => e.image);
  }

  private prunePasteBlocks(keepToken?: string): void {
    const totalChars = (): number => {
      let sum = 0;
      for (const b of this.pasteBlocks.values()) sum += b.content.length;
      return sum;
    };
    if (this.pasteBlocks.size <= MAX_PASTE_BLOCKS && totalChars() <= MAX_PASTE_TOTAL_CHARS) {
      return;
    }
    // First evict unreferenced paste blocks not present in current text
    for (const key of [...this.pasteBlocks.keys()]) {
      if (key === keepToken) continue;
      if (this.pasteBlocks.size <= MAX_PASTE_BLOCKS && totalChars() <= MAX_PASTE_TOTAL_CHARS) return;
      if (!this.text.includes(key)) {
        this.pasteBlocks.delete(key);
      }
    }
    // If still over budget, evict oldest blocks other than the newly inserted one
    for (const key of [...this.pasteBlocks.keys()]) {
      if (key === keepToken) continue;
      if (this.pasteBlocks.size <= MAX_PASTE_BLOCKS && totalChars() <= MAX_PASTE_TOTAL_CHARS) return;
      this.pasteBlocks.delete(key);
    }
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
        this.historyIdx = -1;
        return;
      }
    }
    this.pushUndo(now, true);
    const prev = prevGraphemeIndex(this.text, this.cursor);
    this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
    this.cursor = prev;
    this.historyIdx = -1;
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
        this.historyIdx = -1;
        return;
      }
    }
    this.pushUndo(now, true);
    const next = nextGraphemeIndex(this.text, this.cursor);
    this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
    this.historyIdx = -1;
  }

  deleteWordBack(now = Date.now()): void {
    this.killWordBackward(now);
  }

  moveLeft(): void {
    this.killRing.clearYankState();
    this.cursor = prevGraphemeIndex(this.text, this.cursor);
  }

  moveRight(): void {
    this.killRing.clearYankState();
    this.cursor = nextGraphemeIndex(this.text, this.cursor);
  }

  moveWordLeft(): void {
    this.killRing.clearYankState();
    let idx = this.cursor;
    while (idx > 0 && /\s/.test(this.text[idx - 1]!)) {
      idx -= 1;
    }
    while (idx > 0 && !/\s/.test(this.text[idx - 1]!)) {
      idx -= 1;
    }
    this.cursor = snapToGraphemeBoundary(this.text, idx);
  }

  moveWordRight(): void {
    this.killRing.clearYankState();
    let idx = this.cursor;
    while (idx < this.text.length && /\s/.test(this.text[idx]!)) {
      idx += 1;
    }
    while (idx < this.text.length && !/\s/.test(this.text[idx]!)) {
      idx += 1;
    }
    this.cursor = snapToGraphemeBoundary(this.text, idx);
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
    const targetDisplayCol = getDisplayWidth(this.text.slice(prevNl + 1, this.cursor));
    const prevLineStart = this.prevNewlineBefore(prevNl) + 1;
    const prevLine = this.text.slice(prevLineStart, prevNl);
    this.cursor = prevLineStart + offsetForDisplayCol(prevLine, targetDisplayCol);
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
    const targetDisplayCol = getDisplayWidth(this.text.slice(lineStart, this.cursor));
    const afterNl = this.text.indexOf('\n', nextNl + 1);
    const nextLineEnd = afterNl === -1 ? this.text.length : afterNl;
    const nextLine = this.text.slice(nextNl + 1, nextLineEnd);
    this.cursor = nextNl + 1 + offsetForDisplayCol(nextLine, targetDisplayCol);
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
    this.historyIdx = -1;
    return true;
  }

  redo(): boolean {
    this.killRing.clearYankState();
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({ text: this.text, cursor: this.cursor, at: Date.now() });
    this.text = next.text;
    this.cursor = next.cursor;
    this.historyIdx = -1;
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
  let tmpDir: string | undefined;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'goodvibes-prompt-'));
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
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}
