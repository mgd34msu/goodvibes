import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NAMED_FILE, sentParts, splitCommandLine, type AttachmentRecord } from '@goodvibes/contracts';
import { removeTreeSync, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import type { EarlierPrompt, LongPrompt } from '../prompt-history.ts';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { KillRing, wordBoundaryBack, wordBoundaryForward } from './keybindings.ts';
import { expandTabs, getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, TAB_WIDTH } from './width.ts';

/**
 * Keeps a paste of several lines from being sent line by line in a terminal that doesn't mark pastes.
 */
export const PASTE_FLOOD_WINDOW_MS = 120;
export const PASTE_FLOOD_THRESHOLD = 1;
/** A marked paste of which nothing comes any more is over, also without its end mark. */
export const PASTE_INACTIVITY_TIMEOUT_MS = 10_000;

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
  /** A pasted image, or a file of a message that is sent again: its token stays in the text and it is sent beside that. */
  readonly image?: AttachmentRecord | undefined;
  /** A long prompt from before. Its text is read when somebody asks for `content`. */
  readonly earlier?: LongPrompt | undefined;
}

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
const tokenFor = (lines: number, id: number): string => `[Pasted ${lines} lines #${id}]`;
/** Such tokens, and those of files. */
const PASTE_TOKENS = /\[(?:Pasted \d+ lines|Image|File) #\d+\]/g;
const FILE_TOKENS = /\[(?:Image|File) #\d+\]/g;
/** Said when an earlier message that had some is taken up again. */
export const FILES_NOT_KEPT = 'The pictures and files of an earlier message are not kept with it. Add them again to send them';
/** A last paragraph of nothing else. */
const LAST_FILES = /\n\n(?:\[(?:Image|File) #\d+\]\s*)+$/;
/** No token is as long as this. */
const PASTE_TOKEN_REACH = 64;
/** An empty line stands between messages that are put together. */
const BETWEEN_DRAFTS = '\n\n';
/** A longer text from before is shown as a token. */
const MAX_SHOWN_CHARS = 20_000;

export interface ComposerDraft {
  readonly text: string;
  readonly cursor: number;
  readonly pasteBlocks: readonly PasteBlock[];
}

const cleanText = (raw: string): string => stripAllAnsi(raw.replace(/\r\n?/g, '\n'));

export function countLineBreaks(text: string): number {
  let breaks = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) breaks += 1;
  return breaks;
}

/** The text is read whenever somebody asks for it: 20 MB take 0.05 s. */
const earlierPaste = (token: string, earlier: LongPrompt): PasteBlock => ({ token, earlier, get content() { return earlier.read(); } });

/**
 * A paste or an earlier prompt as it is shown where it is written: a large one (4 lines or 400 characters) as a token for its text.
 * A long earlier prompt is read when it is sent.
 */
export function foldPaste(raw: EarlierPrompt, id: number): { readonly shown: string; readonly block?: PasteBlock } {
  if (typeof raw !== 'string') {
    const token = tokenFor(raw.lines, id);
    return { shown: token, block: earlierPaste(token, raw) };
  }
  const content = cleanText(raw);
  const lineCount = countLineBreaks(content) + 1;
  if (lineCount < 4 && content.length < 400) return { shown: content };
  const token = tokenFor(lineCount, id);
  return { shown: token, block: { token, content } };
}

const pasteIdOf = ({ token }: PasteBlock): number => Number(/\d+(?=\]$)/.exec(token)?.[0] ?? 0);

/** Whether two tokens stand for the same thing. It neither reads a file nor compares more than two texts of the same length. */
export const isSamePaste = (one: PasteBlock, other: PasteBlock): boolean => one === other || (one.image || other.image
  ? one.image === other.image
  : one.earlier || other.earlier ? one.earlier === other.earlier : one.content === other.content);

/** The tokens in a text, each once. */
export const tokensIn = (text: string): readonly string[] => [...new Set(text.match(PASTE_TOKENS))];

/** The text with other tokens in place of those that `tokenOf` knows. */
export const withTokens = (text: string, tokenOf: (token: string) => string | undefined): string =>
  text.replace(PASTE_TOKENS, (token) => tokenOf(token) ?? token);

/** A message that was not written in the input. When it is very long, it is shown as a paste is. */
export function foldDraft(text: string): ComposerDraft {
  if (text.length <= MAX_SHOWN_CHARS) return { text, cursor: text.length, pasteBlocks: [] };
  const token = tokenFor(countLineBreaks(text) + 1, 1);
  return { text: token, cursor: token.length, pasteBlocks: [{ token, content: text }] };
}

/**
 * A message that was sent, to be written again: with its pictures and other files, and with the output of commands that went
 * along. The files that an @ in it names are read again when it goes out.
 */
export function draftOfSent({ content, attachments: sent }: { readonly content: string; readonly attachments: readonly AttachmentRecord[] }): ComposerDraft {
  const { text: typed, outputs: ran } = sentParts(content);
  const outputs = ran.map(({ block }) => block).join('\n\n');
  const attachments = sent.filter(({ id }) => !id.startsWith(NAMED_FILE));
  // A pasted picture has its place in the text, in the order they were sent.
  const isLong = typed.length > MAX_SHOWN_CHARS;
  const inText = isLong ? [] : [...new Set(typed.match(FILE_TOKENS))].slice(0, attachments.length);
  const pasteBlocks: PasteBlock[] = inText.map((token, at) => ({ token, content: token, image: attachments[at] }));
  const nextId = (): number => Math.max(0, ...pasteBlocks.map(pasteIdOf)) + 1;
  const asPaste = (text: string): string => {
    const token = tokenFor(countLineBreaks(text) + 1, nextId());
    pasteBlocks.push({ token, content: text });
    return token;
  };
  const files = attachments.slice(inText.length).map((image) => {
    const token = `[${image.mimeType.startsWith('image/') ? 'Image' : 'File'} #${nextId()}]`;
    pasteBlocks.push({ token, content: token, image });
    return token;
  });
  const text = [outputs && asPaste(outputs), isLong ? asPaste(typed) : typed, files.join(' ')]
    .filter((part) => part.trim())
    .join(BETWEEN_DRAFTS);
  return { text, cursor: text.length, pasteBlocks };
}

/** Several messages as one, each in a paragraph of its own. Of two pastes with the same number, the later one gets another. */
export function joinDrafts(drafts: readonly ComposerDraft[]): ComposerDraft {
  const [first, ...others] = drafts.filter(({ text }) => text.trim());
  if (!first) return drafts.at(-1) ?? { text: '', cursor: 0, pasteBlocks: [] };
  if (others.length === 0) return first;
  const pasteBlocks = [...first.pasteBlocks];
  const texts = others.map((draft) => {
    const tokens = new Map<string, string>();
    for (const block of draft.pasteBlocks) {
      const isTaken = pasteBlocks.some((other) => pasteIdOf(other) === pasteIdOf(block));
      const token = isTaken ? block.token.replace(/\d+(?=\]$)/, String(Math.max(...pasteBlocks.map(pasteIdOf)) + 1)) : block.token;
      tokens.set(block.token, token);
      if (!isTaken) pasteBlocks.push(block);
      else if (block.earlier) pasteBlocks.push(earlierPaste(token, block.earlier));
      else pasteBlocks.push({ ...block, token, ...(block.image ? { content: token } : {}) });
    }
    return withTokens(draft.text, (token) => tokens.get(token));
  });
  const text = [first.text, ...texts].join(BETWEEN_DRAFTS);
  return { text, cursor: text.length, pasteBlocks };
}

/**
 * A draft without `message`, whether that is all of it or was put together with others, or undefined when it isn't in
 * there. `read` gives the message that a part of the text stands for.
 */
export function withoutMessage({ text, cursor, pasteBlocks }: ComposerDraft, message: string, read: (part: string) => string): ComposerDraft | undefined {
  const breaks: number[] = [];
  for (let at = text.indexOf(BETWEEN_DRAFTS); at >= 0; at = text.indexOf(BETWEEN_DRAFTS, at + 1)) breaks.push(at);
  for (const from of [undefined, ...breaks]) {
    const start = from === undefined ? 0 : from + BETWEEN_DRAFTS.length;
    if (!read(text.slice(start)).startsWith(message)) continue;
    const end = [...breaks, text.length].find((at) => at >= start && read(text.slice(start, at)) === message);
    if (end === undefined) continue;
    const before = text.slice(0, from ?? 0);
    const left = [before, text.slice(end + BETWEEN_DRAFTS.length)].filter(Boolean).join(BETWEEN_DRAFTS);
    const goes = text.length - left.length;
    return {
      text: left,
      cursor: cursor <= before.length ? cursor : Math.max(before.length, cursor - goes),
      pasteBlocks: pasteBlocks.filter(({ token }) => left.includes(token)),
    };
  }
  return undefined;
}

/** The text with everything that was pasted, in place of the tokens. */
export function unfoldPastes(text: string, blocks: ReadonlyMap<string, PasteBlock>): string {
  return blocks.size === 0 ? text : withTokens(text, (token) => blocks.get(token)?.content);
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
  /** While Up and Down go through what was sent: which one is shown, and what was being written before. */
  private shownEarlier: { readonly at: number; readonly written: Pick<UndoEntry, 'text' | 'cursor'> } | undefined;

  /** `history` has the newest first, and what is sent is added to it. */
  constructor(private readonly history: readonly EarlierPrompt[] = []) {}

  getDisplayText(): string {
    return this.text;
  }

  /** What is being written, with everything that was pasted. */
  getExpandedText(): string {
    return unfoldPastes(this.text, this.pasteBlocks);
  }

  getCursor(): number {
    return this.cursor;
  }

  isEmpty(): boolean {
    return this.text.length === 0;
  }

  /** To be called before the text changes. An earlier message that is changed is what is being written from then on. */
  private pushUndo(now: number, coalesce: boolean): void {
    const { shownEarlier } = this;
    this.shownEarlier = undefined;
    const top = this.undoStack[this.undoStack.length - 1];
    if (shownEarlier) {
      this.undoStack.push({ ...shownEarlier.written, at: now });
    } else if (coalesce && top && now - top.at <= UNDO_COALESCE_MS) {
      return;
    }
    this.undoStack.push({ text: this.text, cursor: this.cursor, at: now });
    while (this.undoStack.length > MAX_UNDO_DEPTH) this.undoStack.shift();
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
  }

  /** For after sending: nothing brings the text back. */
  clear(): void {
    this.killRing.clearYankState();
    this.text = '';
    this.cursor = 0;
    // A paste that was cut can still be put into the next message.
    for (const token of [...this.pasteBlocks.keys()]) if (!this.killRing.holds(token)) this.pasteBlocks.delete(token);
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.shownEarlier = undefined;
  }

  insert(chars: string, now = Date.now()): void {
    if (!chars) return;
    const normalized = stripAllAnsi(chars.replace(/\r\n?/g, '\n'));
    if (!normalized) return;
    this.killRing.clearYankState();
    this.pushUndo(now, normalized.length === 1 && normalized !== '\n');
    this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
    this.cursor += normalized.length;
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
    const start = this.outsideTokens(wordBoundaryBack(this.text, this.cursor), true);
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
    const end = this.outsideTokens(wordBoundaryForward(this.text, this.cursor), false);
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

  /** A paste as it is shown here, with a large one kept for its token. */
  private fold(text: EarlierPrompt): string {
    const { shown, block } = foldPaste(text, this.nextPasteId);
    if (block) {
      this.nextPasteId += 1;
      this.pasteBlocks.set(block.token, block);
    }
    return shown;
  }

  /** An earlier text in place of what is there. One that is very long is shown as a paste is: the box is drawn anew with every key. */
  private take(earlier: EarlierPrompt): void {
    const text = typeof earlier === 'string' || earlier.isLongerThan(MAX_SHOWN_CHARS) ? earlier : earlier.read();
    if (typeof text === 'string' && text.length <= MAX_SHOWN_CHARS) {
      // A picture of that message isn't the one that has the same number here.
      this.text = withTokens(cleanText(text), (token) => (this.pasteBlocks.get(token)?.image ? token.replace(/\d+/, () => String(this.nextPasteId++)) : undefined));
    } else {
      const kept = [...this.pasteBlocks.values()].find((block) => block.earlier ? block.earlier === text : block.content === text);
      this.text = kept?.token ?? this.fold(text);
    }
    this.cursor = this.text.length;
  }

  /** Go on with an earlier text, in place of what is there. */
  setEarlier(earlier: EarlierPrompt, now = Date.now()): void {
    this.killRing.clearYankState();
    this.pushUndo(now, false);
    this.take(earlier);
  }

  /** Whether the text names pictures or files that it doesn't have: only the text of an earlier message is kept. */
  namesLostFiles(): boolean {
    return (this.text.match(FILE_TOKENS) ?? []).some((token) => !this.pasteBlocks.has(token));
  }

  /** The text of this message as it was changed somewhere else, with its pictures and files. */
  setChanged(changed: string, now = Date.now()): void {
    this.killRing.clearYankState();
    this.pushUndo(now, false);
    const text = cleanText(changed);
    if (text.length <= MAX_SHOWN_CHARS) {
      this.text = text;
    } else {
      // Those a token hides would not go along, so they stand below it.
      const below = LAST_FILES.exec(text);
      const files = [...new Set(text.match(FILE_TOKENS))].filter((token) => this.pasteBlocks.get(token)?.image);
      this.text = [this.fold(below ? text.slice(0, below.index) : text), files.join(' ')].filter(Boolean).join(BETWEEN_DRAFTS);
    }
    this.cursor = this.text.length;
  }

  /**
   * Insert bracketed paste content. Large pastes (>= 4 lines or >= 400 chars) are
   * collapsed into a compact `[Pasted N lines #k]` token that expands cleanly on submit.
   */
  insertPaste(rawContent: string, now = Date.now()): void {
    const shown = this.fold(rawContent);
    if (!shown) return;
    this.killRing.clearYankState();
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + shown + this.text.slice(this.cursor);
    this.cursor += shown.length;
  }

  private inBox(): Pick<UndoEntry, 'text' | 'cursor'> {
    return { text: this.text, cursor: this.cursor };
  }

  private withPastes({ text, cursor }: Pick<UndoEntry, 'text' | 'cursor'>): ComposerDraft {
    return { text, cursor, pasteBlocks: [...this.pasteBlocks.values()].filter((block) => text.includes(block.token)) };
  }

  /** What is in the box, with its pasted text and images. */
  getDraft(): ComposerDraft {
    return this.withPastes(this.inBox());
  }

  /** What is being written. While an earlier message is only looked at, that is what was written before. */
  getWritten(): ComposerDraft {
    const written = this.shownEarlier?.written;
    return this.withPastes(written?.text.trim() ? written : this.inBox());
  }

  /** Go on with something written earlier, in place of what is there. */
  setDraft(draft: ComposerDraft): void {
    this.clear();
    this.text = draft.text;
    this.cursor = draft.cursor;
    for (const block of draft.pasteBlocks) {
      this.pasteBlocks.set(block.token, block);
      this.nextPasteId = Math.max(this.nextPasteId, pasteIdOf(block) + 1);
    }
  }

  /** Add a pasted image as an `[Image #k]` token at the cursor. */
  insertImage(mimeType: string, bytes: Uint8Array, now = Date.now()): void {
    this.killRing.clearYankState();
    const id = this.nextPasteId++;
    const token = `[Image #${id}]`;
    this.pasteBlocks.set(token, {
      token,
      content: token,
      image: {
        id: crypto.randomUUID(),
        name: `image-${id}.${mimeType.slice('image/'.length)}`,
        mimeType,
        sizeBytes: bytes.byteLength,
        dataBase64: Buffer.from(bytes).toString('base64'),
      },
    });
    this.pushUndo(now, false);
    this.text = this.text.slice(0, this.cursor) + token + this.text.slice(this.cursor);
    this.cursor += token.length;
  }

  /** The pasted images whose tokens are still in the text, in the order they appear. */
  getImages(): readonly AttachmentRecord[] {
    return [...this.pasteBlocks.values()]
      .flatMap((b) => (b.image && this.text.includes(b.token) ? [{ image: b.image, at: this.text.indexOf(b.token) }] : []))
      .sort((a, b) => a.at - b.at)
      .map((e) => e.image);
  }

  private prevNewlineBefore(pos: number): number {
    return pos <= 0 ? -1 : this.text.lastIndexOf('\n', pos - 1);
  }

  /** A place in the text, moved out of the token it would split: a part of one would be sent as it is, without what was pasted. */
  private outsideTokens(pos: number, isBack: boolean): number {
    const from = Math.max(0, pos - PASTE_TOKEN_REACH);
    for (const { 0: token, index } of this.text.slice(from, pos + PASTE_TOKEN_REACH).matchAll(PASTE_TOKENS)) {
      const start = from + index;
      const end = start + token.length;
      if (start < pos && pos < end && this.pasteBlocks.has(token)) return isBack ? start : end;
    }
    return pos;
  }

  /** Before the character or the whole token that ends at the cursor. */
  private previous(): number {
    return this.outsideTokens(prevGraphemeIndex(this.text, this.cursor), true);
  }

  /** Behind the character or the whole token that begins at the cursor. */
  private next(): number {
    return this.outsideTokens(nextGraphemeIndex(this.text, this.cursor), false);
  }

  backspace(now = Date.now()): void {
    this.killRing.clearYankState();
    if (this.cursor <= 0) return;
    const prev = this.previous();
    // A whole token comes back by itself.
    this.pushUndo(now, prev === prevGraphemeIndex(this.text, this.cursor));
    this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
    this.cursor = prev;
  }

  deleteForward(now = Date.now()): void {
    this.killRing.clearYankState();
    if (this.cursor >= this.text.length) return;
    const next = this.next();
    this.pushUndo(now, next === nextGraphemeIndex(this.text, this.cursor));
    this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
  }

  deleteWordBack(now = Date.now()): void {
    this.killWordBackward(now);
  }

  moveLeft(): void {
    this.killRing.clearYankState();
    this.cursor = this.previous();
  }

  moveRight(): void {
    this.killRing.clearYankState();
    this.cursor = this.next();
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
    this.cursor = this.outsideTokens(snapToGraphemeBoundary(this.text, idx), true);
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
    this.cursor = this.outsideTokens(snapToGraphemeBoundary(this.text, idx), false);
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
    this.cursor = this.outsideTokens(prevLineStart + offsetForDisplayCol(prevLine, targetDisplayCol), true);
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
    this.cursor = this.outsideTokens(nextNl + 1 + offsetForDisplayCol(nextLine, targetDisplayCol), true);
  }

  historyPrev(): void {
    this.killRing.clearYankState();
    if (this.history.length === 0) return;
    const { at, written } = this.shownEarlier ?? { at: -1, written: { text: this.text, cursor: this.cursor } };
    this.showEarlier(Math.min(at + 1, this.history.length - 1), written);
  }

  historyNext(): void {
    this.killRing.clearYankState();
    if (!this.shownEarlier) return;
    const { at, written } = this.shownEarlier;
    if (at > 0) {
      this.showEarlier(at - 1, written);
      return;
    }
    this.shownEarlier = undefined;
    this.text = written.text;
    this.cursor = this.text.length;
  }

  private showEarlier(at: number, written: Pick<UndoEntry, 'text' | 'cursor'>): void {
    this.shownEarlier = { at, written };
    const entry = this.history[at];
    if (entry !== undefined) this.take(entry);
  }

  undo(): boolean {
    this.killRing.clearYankState();
    const prev = this.shownEarlier?.written ?? this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({ ...this.inBox(), at: Date.now() });
    this.text = prev.text;
    this.cursor = prev.cursor;
    this.shownEarlier = undefined;
    return true;
  }

  redo(): boolean {
    this.killRing.clearYankState();
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({ ...(this.shownEarlier?.written ?? this.inBox()), at: Date.now() });
    this.text = next.text;
    this.cursor = next.cursor;
    this.shownEarlier = undefined;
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

/**
 * Open the user's `$VISUAL` or `$EDITOR` on a mode-0600 temporary file to edit long prompts.
 * Uses argv-only execution via `@goodvibes/sandbox` (never `sh -c`).
 */
export function openExternalEditor(
  initialText: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly ok: boolean; readonly text: string; readonly error?: string | undefined } {
  const rawEditor = (env['VISUAL'] || env['EDITOR'] || 'vi').trim();
  const argv = splitCommandLine(rawEditor);
  if (argv.length === 0 || !argv[0]) {
    return { ok: false, text: initialText, error: 'No editor is set. VISUAL or EDITOR says which one opens.' };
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
      return { ok: false, text: initialText, error: `"${argv[0]}" ended with an error (${exitCode}). Your text is as it was before.` };
    }
    const edited = readFileSync(tmpPath, 'utf8').replace(/\r\n?/g, '\n');
    return { ok: true, text: edited };
  } catch (err) {
    return { ok: false, text: initialText, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (tmpDir) {
      try { removeTreeSync(tmpDir); } catch { /* ignore */ }
    }
  }
}
