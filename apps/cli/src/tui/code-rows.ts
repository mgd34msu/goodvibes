import { createHash } from 'node:crypto';
import { firstChars, lastChars, parseDiffLines, type DiffLine } from '@goodvibes/contracts';
import { stripAllAnsi, withLinesAsTheyEnded } from './ansi-sanitize.ts';
import { createEmptyCell, mixHex, stringToLine, type Cell, type FoldedCode, type Line } from './cell-grid.ts';
import { changedWords, type TextRange } from './changed-words.ts';
import { RowGroup } from './row-group.ts';
import {
  codeRoleStyles,
  FENCE_TO_LANG_ID,
  highlightCodeLinesRegex,
  roleLinesToCells,
  type RoleLine,
  type SyntaxHighlighter,
} from './syntax-highlighter.ts';
import { isLongText, PIECE_CHARS, PIECE_LINES, rowsOfLine, textGroups, type TextPiece } from './text-pieces.ts';
import { readableOn } from './surface-kit.ts';
import type { TuiThemeTokens } from './themes.ts';
import { linkedCells } from './web-addresses.ts';
import { getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, TAB_WIDTH } from './width.ts';

/**
 * Code, diffs and tool output as rows: line numbers at the left, the colour of a change across the
 * whole width, and nothing copied but the text itself. Rows are finished cells, already wrapped.
 */

/** What an opened tool call shows. */
export interface ToolBody {
  readonly kind: 'text' | 'code' | 'diff' | 'plan' | 'thinking';
  readonly text: string;
  /** Still being written, so its end is what matters. */
  readonly live?: boolean | undefined;
  readonly path?: string | undefined;
  readonly firstLine?: number | undefined;
  /** Why the call failed. */
  readonly error?: string | undefined;
  /** It failed, so what it said last matters most and what it wrote to stderr is a problem. */
  readonly failed?: boolean | undefined;
}

export interface CodeLook {
  readonly tokens: TuiThemeTokens;
  /** The theme's colours as text: some themes are a new object on every read. */
  readonly themeKey?: string | undefined;
  readonly isLight: boolean;
  /** The terminal's own background, when it said what that is. */
  readonly terminalBg?: string | undefined;
  readonly highlighter?: SyntaxHighlighter | undefined;
}

export interface PaintedBody {
  /** All of a long text is in groups, which are drawn when they come on the screen. */
  readonly rows: ReadonlyArray<Line | RowGroup>;
  /** The row that says how much is left out, when some is. */
  readonly moreRow?: number | undefined;
  /** How many lines thinking takes in full. Not known while it is being written. */
  readonly lineCount?: number | undefined;
  /** False while better colours are still being worked out. */
  readonly settled: boolean;
}

/** Lines an opened call shows before the rest has to be asked for. */
export const BODY_LINES = 12;
/** And of lines that are very long, so many characters. */
const BODY_CHARS = 6_000;
/** Leaving out fewer lines than this saves nothing. */
const MIN_LEFT_OUT = 3;
/** Longer code in a reply shows this many lines and folds the rest. */
export const REPLY_CODE_LINES = 40;
/** Rows line up with a tool call's name, right of its fold mark. */
const BODY_INDENT = 2;
const RIGHT_MARGIN = 2;

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  mts: 'ts', cts: 'ts', htm: 'html', yml: 'yaml', bash: 'sh', zsh: 'sh', rs: 'rust', kt: 'kotlin', rb: 'ruby',
  hpp: 'cpp', cc: 'cpp', h: 'c', ...Object.fromEntries([
    ...Object.keys(FENCE_TO_LANG_ID),
    'sh', 'yaml', 'toml', 'go', 'java', 'c', 'cpp', 'cs', 'swift', 'php', 'lua', 'zig', 'sql', 'html', 'vue', 'svelte', 'dart', 'scala',
  ].map((ext) => [ext, ext])),
};

/** Fence labels whose text is not code, so words like "for" stay plain. */
const PLAIN_LANGUAGES = new Set(['', 'code', 'text', 'txt', 'plain', 'plaintext', 'md', 'markdown', 'console', 'output', 'log']);

/** The language of a file by its name, or `''` when it isn't code. */
function languageOf(path: string | undefined): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path ?? '')?.[1]?.toLowerCase() ?? '';
  return LANGUAGE_BY_EXTENSION[ext] ?? '';
}

interface Highlighted {
  readonly lines: readonly RoleLine[];
  readonly settled: boolean;
}

function highlight(lines: readonly string[], lang: string, look: CodeLook): Highlighted {
  if (PLAIN_LANGUAGES.has(lang)) return { lines: lines.map((text) => (text ? [{ text, role: 'plain' }] : [])), settled: true };
  const code = lines.join('\n');
  const parsed = look.highlighter?.highlight(code, lang);
  return parsed
    ? { lines: parsed, settled: true }
    : { lines: highlightCodeLinesRegex(code, lang), settled: !look.highlighter || FENCE_TO_LANG_ID[lang] === undefined };
}

function toCells(line: RoleLine | undefined, look: CodeLook): Line {
  return roleLinesToCells([line ?? []], look.isLight, undefined, codeRoleStyles(look.tokens))[0]!;
}

/** Cut cells into rows of at most `width`, after a space where there is one near the end. */
function wrapCells(cells: Line, width: number): Line[] {
  const rows: Line[] = [];
  let at = 0;
  while (cells.length - at > width) {
    let end = at + width;
    // A wide character is never split.
    if (cells[end]!.char === '') end -= 1;
    const nearest = at + Math.floor(width * 0.6);
    let space = end;
    while (space > nearest && cells[space - 1]!.char !== ' ') space -= 1;
    if (space > nearest) end = space;
    rows.push(cells.slice(at, end));
    at = end;
  }
  rows.push(cells.slice(at));
  return rows;
}

const chrome = (text: string, fg: string, bg = '', bold = false): Cell[] =>
  (text ? stringToLine(text, { width: getDisplayWidth(text), chrome: true }).map((c) => ({ ...c, fg, bg, bold })) : []);

const blank = (n: number, bg = ''): Cell[] => Array.from({ length: Math.max(0, n) }, () => ({ ...createEmptyCell(), bg, chrome: true }));

interface CodeRowOptions {
  readonly width: number;
  readonly indent: number;
  /** What stands left of the text, on the first of its rows. */
  readonly lead: readonly Cell[];
  readonly fill: string;
  readonly tag?: readonly Cell[] | undefined;
}

/** One line of code over as many rows as it needs. Copying gives back the one line. */
function codeRows(text: Line, { width, indent, lead, fill, tag }: CodeRowOptions): Line[] {
  const end = Math.max(indent + lead.length + 2, width - RIGHT_MARGIN);
  const room = Math.max(2, end - indent - lead.length);
  return wrapCells(linkedCells(text), room).map((piece, i) => {
    const head = i === 0 ? lead : blank(lead.length, fill);
    const row = [...blank(indent), ...head, ...piece.map((c) => ({ ...c, fg: onTint(c.bg || fill, c.fg), bg: c.bg || fill }))];
    const pad = blank(end - row.length, fill);
    // A blank line is still a line of what is copied.
    if (piece.length === 0 && pad[0]) pad[0].chrome = false;
    row.push(...pad, ...blank(width - end));
    const first = row.find((c) => c.chrome !== true);
    if (first) {
      first.verbatim = true;
      if (i > 0) first.wrapJoin = '';
    }
    if (i === 0 && tag && end - tag.length - 3 > indent + head.length + piece.length) {
      row.splice(end - tag.length - 2, tag.length, ...tag);
    }
    row.length = width;
    return row;
  });
}

/** `… 14 more lines`, and at the right the key that shows them. */
function moreRow(text: string, width: number, indent: number, tokens: TuiThemeTokens, key: string, does: string, fill = ''): Line {
  const end = Math.max(indent, width - RIGHT_MARGIN);
  const left = chrome(text, onTint(fill, tokens.textFaint), fill);
  const keys = [...chrome(` ${key} `, tokens.text, tokens.backgroundElement, true), ...chrome(` ${does}`, tokens.textMuted, fill)];
  const gap = end - indent - 1 - left.length - keys.length;
  const row = [...blank(indent), ...blank(1, fill), ...left, ...(gap >= 2 ? [...blank(gap, fill), ...keys] : blank(end - indent - 1 - left.length, fill))];
  row.push(...blank(width - row.length));
  row.length = width;
  return row;
}

const countLines = (n: number, which: string, what = 'line'): string => `… ${n.toLocaleString('en-US')} ${which} ${what}${n === 1 ? '' : 's'}`;

/** The colour a change is drawn on: the theme's green or red over the darkest (or lightest) the theme gets. */
function changeFill(tone: string, look: CodeLook, amount: number): string {
  const base = look.terminalBg ?? mixHex(look.tokens.backgroundPanel, look.isLight ? '#ffffff' : '#000000', 0.5);
  return mixHex(base, tone, amount);
}

const onTints = new Map<string, string>();

/** The colour of a word on the tint of a change, darker or lighter where it could hardly be read there. */
function onTint(tint: string, color: string): string {
  if (!tint || !color) return color;
  const pair = `${tint}${color}`;
  let shown = onTints.get(pair);
  if (shown === undefined) onTints.set(pair, shown = readableOn(tint, color));
  return shown;
}

/** The tint reply code stands on: a little off the terminal's own background, which many themes also use for their panels. */
function codeTint(look: CodeLook): string {
  return mixHex(look.terminalBg ?? look.tokens.backgroundPanel, look.tokens.text, 0.07);
}

/** The lines of a piece of what a program wrote. */
const cleanPiece = (text: string): string[] => stripAllAnsi(withLinesAsTheyEnded(text)).split('\n');

/** The lines of a piece of a file. A return in the middle of one has a sign, for nothing was written over there. */
const codePiece = (text: string): string[] => stripAllAnsi(text.replace(/\r\n/g, '\n').replaceAll('\r', '␍')).split('\n');

const withoutLastBreak = (text: string): string => text.replace(/\r?\n$/, '');

const withoutLastEmpty = (lines: string[]): string[] => (lines.at(-1) === '' ? lines.slice(0, -1) : lines);
const cleanLines = (text: string): string[] => withoutLastEmpty(cleanPiece(text));
const codeLines = (text: string): string[] => withoutLastEmpty(codePiece(text));

const charsIn = (lines: ReadonlyArray<{ readonly text: string }>): number => lines.reduce((sum, { text }) => sum + text.length, 0);

/** As many characters of some lines as an opened call shows, from the beginning or from the end. */
function withinBody<T extends { readonly text: string }>(lines: readonly T[], fromEnd = false): T[] {
  const kept: T[] = [];
  let room = BODY_CHARS;
  for (const line of fromEnd ? [...lines].reverse() : lines) {
    if (room <= 0) break;
    kept.push(line.text.length <= room ? line : { ...line, text: (fromEnd ? lastChars : firstChars)(line.text, room) });
    room -= line.text.length;
  }
  return fromEnd ? kept.reverse() : kept;
}

/** The lines that an opened call shows, and what stands in place of the others. */
function shownLines<T extends { readonly text: string }>(
  all: readonly T[],
  whole: boolean,
  fromEnd = false,
): { readonly shown: readonly T[]; readonly more?: string | undefined } {
  if (whole) return { shown: all };
  const limit = all.length < BODY_LINES + MIN_LEFT_OUT ? all.length : BODY_LINES;
  const lines = fromEnd ? all.slice(all.length - limit) : all.slice(0, limit);
  const shown = withinBody(lines, fromEnd);
  const which = fromEnd ? 'earlier' : 'more';
  if (charsIn(shown) < charsIn(lines)) return { shown, more: countLines(charsIn(all) - charsIn(shown), which, 'character') };
  return { shown, ...(limit < all.length ? { more: countLines(all.length - limit, which) } : {}) };
}

/** The colours of a piece of a long code, which is looked at as a whole as long as that is not too long. */
export function pieceRoles(whole: () => string, lines: readonly string[], piece: TextPiece, lang: string, look: CodeLook): readonly RoleLine[] {
  const parsed = piece.isPart || PLAIN_LANGUAGES.has(lang) ? undefined
    : look.highlighter?.highlight(whole(), lang)?.slice(piece.line, piece.line + lines.length);
  const isSame = parsed && lines.every((line, i) => (parsed[i] ?? []).map(({ text }) => text).join('') === line);
  return isSame ? parsed : highlight(lines, lang, { ...look, highlighter: undefined }).lines;
}

/** Better colours for code can come after it was drawn. */
export const coloursOf = (look: CodeLook) => (): unknown => look.highlighter?.generation;

export function onceMade<T>(make: () => T): () => T {
  let made: { readonly value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

const isCodeLine = (line: DiffLine): boolean => line.kind === 'context' || line.kind === 'added' || line.kind === 'removed';

/** The words that changed, for each removed line and the added line that took its place. */
function markChanges(lines: readonly DiffLine[]): Map<DiffLine, readonly TextRange[]> {
  const marks = new Map<DiffLine, readonly TextRange[]>();
  for (let i = 0; i < lines.length;) {
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (lines[i]?.kind === 'removed') removed.push(lines[i++]!);
    while (lines[i]?.kind === 'added') added.push(lines[i++]!);
    if (removed.length === 0 && added.length === 0) {
      i += 1;
      continue;
    }
    if (removed.length * added.length > 400) continue;
    let from = 0;
    for (const before of removed) {
      let best: { readonly at: number; readonly likeness: number; readonly before: readonly TextRange[]; readonly after: readonly TextRange[] } | undefined;
      for (let at = from; at < added.length; at += 1) {
        const change = changedWords(before.text, added[at]!.text);
        if (change && change.likeness > (best?.likeness ?? 0)) best = { at, ...change };
      }
      if (!best) continue;
      marks.set(before, best.before);
      marks.set(added[best.at]!, best.after);
      from = best.at + 1;
    }
  }
  return marks;
}

/** Columns for the line numbers of a change. */
const diffDigits = (lines: readonly DiffLine[]): number =>
  lines.reduce((most, l) => Math.max(most, String(l.newLine ?? l.oldLine ?? 0).length), 4);

interface DiffPart {
  readonly lines: readonly DiffLine[];
  readonly path: string | undefined;
  readonly digits: number;
  /** Code stands above it. */
  readonly isInside: boolean;
}

function paintDiff(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const all = parseDiffLines(codeLines(body.text));
  if (whole && isLongText(body.text)) return { rows: diffGroups(all, body.path, width, look), settled: true };
  const total = all.filter(isCodeLine).length;
  const limit = whole || total < BODY_LINES + MIN_LEFT_OUT ? total : BODY_LINES;
  const lines: DiffLine[] = [];
  for (let i = 0, n = 0; i < all.length && n < limit; i += 1) {
    lines.push(all[i]!);
    if (isCodeLine(all[i]!)) n += 1;
  }
  const shown = whole ? lines : withinBody(lines);
  const { rows, settled } = paintDiffPart({ lines: shown, path: body.path, digits: diffDigits(shown), isInside: false }, width, look);
  const isCut = charsIn(shown) < charsIn(lines);
  if (limit === total && !isCut) return { rows, settled };
  const more = isCut ? countLines(charsIn(all.filter(isCodeLine)) - charsIn(shown.filter(isCodeLine)), 'more', 'character') : countLines(total - limit, 'more');
  rows.push(moreRow(more, width, BODY_INDENT, look.tokens, '→', 'show all'));
  return { rows, moreRow: rows.length - 1, settled };
}

/** A long change in parts that are drawn on their own. Lines that took each other's place stay together, so that the changed words show. */
function diffGroups(all: readonly DiffLine[], firstPath: string | undefined, width: number, look: CodeLook): RowGroup[] {
  const digits = diffDigits(all);
  const room = Math.max(2, width - RIGHT_MARGIN - BODY_INDENT - digits - 4);
  const groups: RowGroup[] = [];
  let path = firstPath;
  let part: DiffLine[] = [];
  let chars = 0;
  let rows = 0;
  let at = { path, isInside: false };
  const endPart = (): void => {
    if (part.length === 0) return;
    const done: DiffPart = { lines: part, digits, ...at };
    const text = onceMade(() => done.lines.map((line) => line.text).join('\n'));
    const known = groups.length;
    if (part.length === 1 && isCodeLine(part[0]!) && chars > PIECE_CHARS) {
      const [line] = part;
      groups.push(...textGroups(line!.text, `diff:${known}`, { cols: width, width: room }, (piece, { join }) => {
        const drawn = { ...line!, text: piece };
        return join === undefined
          ? paintDiffPart({ ...done, lines: [drawn] }, width, look).rows
          : codeRows(toCells([{ text: piece, role: 'plain' }], look), { width, indent: BODY_INDENT, ...diffLead(drawn, digits, look, true) });
      }));
    } else {
      groups.push(new RowGroup({
        cols: width, estimate: rows, draw: () => paintDiffPart(done, width, look).rows, text, key: `diff:${known}`, version: coloursOf(look),
      }));
    }
    at = { path, isInside: isCodeLine(part.at(-1)!) };
    part = [];
    chars = 0;
    rows = 0;
  };
  const isChange = (line: DiffLine | undefined): boolean => line?.kind === 'added' || line?.kind === 'removed';
  for (const line of all) {
    const isRun = isChange(line) && isChange(part.at(-1)) && part.length < 4 * PIECE_LINES;
    if (chars + line.text.length > 2 * PIECE_CHARS || (part.length >= PIECE_LINES && !isRun)) endPart();
    if (line.kind === 'file') path = line.text;
    part.push(line);
    chars += line.text.length;
    rows += rowsOfLine(line.text.length, room);
    if (chars > PIECE_CHARS) endPart();
  }
  endPart();
  return groups;
}

/** The number and the sign left of a line of a change, and what it is drawn on. */
function diffLead(line: DiffLine, digits: number, look: CodeLook, goesOn = false): { readonly lead: Cell[]; readonly fill: string; readonly tone: string } {
  const { tokens } = look;
  const tone = line.kind === 'added' ? tokens.success : line.kind === 'removed' ? tokens.error : '';
  const fill = tone && changeFill(tone, look, 0.2);
  const sign = line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' ';
  const number = String(line.newLine !== undefined ? line.newLine : line.oldLine ?? '').padStart(digits);
  const lead = goesOn
    ? blank(digits + 4, fill)
    : [...blank(1, fill), ...chrome(number, tone ? onTint(fill, tone) : tokens.textFaint, fill), ...chrome(` ${sign} `, onTint(fill, tone), fill, true)];
  return { lead, fill, tone };
}

function paintDiffPart({ lines: shown, path: firstPath, digits, isInside }: DiffPart, width: number, look: CodeLook): { readonly rows: Line[]; readonly settled: boolean } {
  const { tokens } = look;
  // Each side of a file's changes is coloured on its own, as the file it was or became.
  const roles = new Map<DiffLine, RoleLine | undefined>();
  let settled = true;
  const colour = (lines: readonly DiffLine[], lang: string): void => {
    if (lines.length === 0) return;
    const done = highlight(lines.map((l) => l.text), lang, look);
    settled &&= done.settled;
    lines.forEach((l, i) => roles.set(l, done.lines[i]));
  };
  let path = firstPath;
  let part: DiffLine[] = [];
  const endPart = (): void => {
    const lang = languageOf(path);
    if (part.some((l) => l.kind === 'removed')) colour(part.filter((l) => l.kind !== 'added'), lang);
    colour(part.filter((l) => l.kind !== 'removed'), lang);
    part = [];
  };
  for (const line of shown) {
    if (line.kind === 'file') {
      endPart();
      path = line.text;
    } else if (isCodeLine(line)) {
      part.push(line);
    }
  }
  endPart();

  const marks = markChanges(shown);
  const rows: Line[] = [];
  let afterFile = !isInside;
  for (const line of shown) {
    if (line.kind === 'file' || line.kind === 'hunk') {
      if (!afterFile) rows.push(blank(width));
      afterFile = line.kind === 'file';
      if (line.kind === 'file') {
        const name = [...blank(BODY_INDENT + 1), ...chrome(line.text, tokens.textMuted)].slice(0, width);
        rows.push([...name, ...blank(width - name.length)]);
      }
      continue;
    }
    afterFile = false;
    const { lead, fill, tone } = diffLead(line, digits, look);
    const cells = toCells(roles.get(line), look);
    const hot = marks.get(line);
    if (hot && hot.length > 0) {
      const bright = changeFill(tone, look, 0.42);
      // Where each cell's character is in the line, to find the cells of a changed word.
      let at = 0;
      let column = 0;
      for (const char of segmentGraphemes(line.text)) {
        const wide = char === '\t' ? TAB_WIDTH : graphemeDisplayWidth(char);
        if (hot.some((r) => at >= r.start && at < r.end)) {
          for (let c = column; c < column + wide && cells[c]; c += 1) cells[c]!.bg = bright;
        }
        at += char.length;
        column += wide;
      }
    }
    rows.push(...codeRows(cells, { width, indent: BODY_INDENT, lead, fill }));
  }
  return { rows, settled };
}

/** Lines of a file, the first of them with this number. */
function fileRows(lines: readonly (RoleLine | undefined)[], first: number, digits: number, width: number, look: CodeLook, goesOn = false): Line[] {
  return lines.flatMap((line, i) => codeRows(toCells(line, look), {
    width,
    indent: BODY_INDENT,
    lead: goesOn ? blank(digits + 4) : [...blank(1), ...chrome(String(first + i).padStart(digits), look.tokens.textFaint), ...blank(3)],
    fill: '',
  }));
}

const fileDigits = (last: number): number => Math.max(4, String(last).length);

function paintCode(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const lang = languageOf(body.path);
  const firstLine = body.firstLine ?? 1;
  if (whole && isLongText(body.text)) {
    const text = withoutLastBreak(body.text);
    const code = onceMade(() => codePiece(text).join('\n'));
    const room = Math.max(2, width - RIGHT_MARGIN - BODY_INDENT - 8);
    const digits = fileDigits(firstLine + newLinesIn(text));
    const draw = (slice: string, piece: TextPiece): Line[] =>
      fileRows(pieceRoles(code, codePiece(slice), piece, lang, look), firstLine + piece.line, digits, width, look, piece.join !== undefined);
    return { rows: textGroups(text, 'code', { cols: width, width: room }, draw, coloursOf(look)), settled: true };
  }
  const { shown, more } = shownLines(codeLines(body.text).map((text) => ({ text })), whole);
  const { lines, settled } = highlight(shown.map(({ text }) => text), lang, look);
  const rows = fileRows(shown.map((_, i) => lines[i]), firstLine, fileDigits(firstLine + shown.length - 1), width, look);
  if (!more) return { rows, settled };
  rows.push(moreRow(more, width, BODY_INDENT, look.tokens, '→', 'show all'));
  return { rows, moreRow: rows.length - 1, settled };
}

function newLinesIn(text: string): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) count += 1;
  return count;
}

/** GoodVibes' own commands put stderr last, under this line. */
const STDERR = '[stderr]';

function plainRows(text: string, fg: string, width: number, look: CodeLook): Line[] {
  const cells = toCells([{ text, role: 'plain' }], look);
  for (const c of cells) c.fg = fg;
  return codeRows(cells, { width, indent: BODY_INDENT, lead: [], fill: '' });
}

/** All of a text in one colour, or from the line about stderr on in another. */
function plainGroups(whole: string, key: string, [fg, errorFg]: readonly [string, string], width: number, look: CodeLook): RowGroup[] {
  const text = withoutLastBreak(whole);
  const errorsAt = errorFg === fg ? -1 : text.search(/^\[stderr\]\r?$/m);
  return textGroups(text, key, { cols: width, width: Math.max(2, width - RIGHT_MARGIN - BODY_INDENT) }, (slice, { from }) => {
    let color = errorsAt >= 0 && from > errorsAt ? errorFg : fg;
    return cleanPiece(slice).flatMap((line) => {
      if (line !== STDERR) return plainRows(line, color, width, look);
      color = errorFg;
      return [];
    });
  });
}

function paintText(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const { tokens } = look;
  const errorFg = body.failed ? tokens.error : tokens.textMuted;
  const rows: Array<Line | RowGroup> = [];
  if (body.error && isLongText(body.error)) rows.push(...plainGroups(body.error, 'error', [tokens.error, tokens.error], width, look));
  else if (body.error) for (const text of cleanLines(body.error)) rows.push(...plainRows(text, tokens.error, width, look));
  if (whole && isLongText(body.text)) {
    return { rows: [...rows, ...plainGroups(body.text, 'text', [tokens.textMuted, errorFg], width, look)], settled: true };
  }
  let fg = tokens.textMuted;
  const all: Array<{ readonly text: string; readonly fg: string }> = [];
  for (const text of cleanLines(body.text)) {
    if (text === STDERR) fg = errorFg;
    else all.push({ text, fg });
  }
  const { shown, more } = shownLines(all, whole, body.failed);
  let moreAt: number | undefined;
  const drawMore = (): void => {
    if (!more) return;
    moreAt = rows.length;
    rows.push(moreRow(more, width, BODY_INDENT - 1, tokens, '→', 'show all'));
  };
  if (body.failed) drawMore();
  for (const line of shown) rows.push(...plainRows(line.text, line.fg, width, look));
  if (!body.failed) drawMore();
  return { rows, moreRow: moreAt, settled: true };
}

/** `[x] id: text`, as the plan tool writes its steps. */
const PLAN_STEP = /^\[([x~ ])\] [^:\s]+: (.*)$/;

function paintPlan(body: ToolBody, width: number, _whole: boolean, look: CodeLook): PaintedBody {
  const { tokens } = look;
  const rows = cleanLines(body.text).flatMap((line) => {
    const [, state = '', text = line] = PLAN_STEP.exec(line) ?? [];
    const isDoing = state === '~';
    const cells = toCells([{ text, role: 'plain' }], look);
    for (const c of cells) {
      c.fg = state === 'x' ? tokens.textFaint : tokens.text;
      c.bold = isDoing;
    }
    const [mark, fg] = state === 'x' ? ['✓', tokens.success] : isDoing ? ['◓', tokens.primary] : ['○', tokens.textFaint];
    return codeRows(cells, { width, indent: BODY_INDENT, lead: state ? chrome(`${mark} `, fg!, '', true) : [], fill: '' });
  });
  return { rows, settled: true };
}

const thinkingBar = (look: CodeLook): Cell[] => chrome('▌ ', look.tokens.reasoning);

/** Lines of thinking beside its bar, or the first rows of them. */
function thinkingRows(lines: Iterable<string>, width: number, look: CodeLook, most = Infinity): Line[] {
  const bar = thinkingBar(look);
  const rows: Line[] = [];
  for (const text of lines) {
    if (rows.length >= most) break;
    const cells = toCells([{ text, role: 'plain' }], look);
    for (const c of cells) {
      c.fg = look.tokens.textMuted;
      c.italic = true;
    }
    wrapCells(linkedCells(cells), Math.max(2, width - RIGHT_MARGIN - bar.length)).forEach((piece, i) => {
      const [row] = codeRows(piece, { width, indent: 0, lead: bar, fill: '' });
      const first = row!.find((c) => c.chrome !== true);
      if (first && i > 0) first.wrapJoin = '';
      rows.push(row!);
    });
  }
  return rows.slice(0, most);
}

/** How many rows `wrapCells` makes of a line. */
function countRows(text: string, width: number, look: CodeLook): number {
  if (/[^\x20-\x7e]/.test(text)) return wrapCells(toCells([{ text, role: 'plain' }], look), width).length;
  let rows = 1;
  for (let at = 0; text.length - at > width; rows += 1) {
    const nearest = at + Math.floor(width * 0.6);
    let space = at + width;
    while (space > nearest && text.charCodeAt(space - 1) !== 0x20) space -= 1;
    at = space > nearest ? space : at + width;
  }
  return rows;
}

/** The last rows of thinking that is still being written. */
function latestThinking(text: string, width: number, look: CodeLook): Line[] {
  const end = text.trimEnd();
  let from = end.length;
  for (let lines = 0; lines < BODY_LINES && from > 0 && end.length - from < BODY_LINES * width; lines += 1) from = end.lastIndexOf('\n', from - 1);
  // A very long line begins to be drawn at the same place while it grows.
  const far = end.length - Math.max(0, from) - PIECE_CHARS;
  const start = Math.max(0, from) + Math.max(0, Math.floor(far / PIECE_CHARS)) * PIECE_CHARS;
  return thinkingRows(cleanLines(end.slice(start).trimStart().replace(/\n{3,}/g, '\n\n')), width, look).slice(-BODY_LINES);
}

/** Thinking beside a bar: its latest lines while it is being written, then its first. */
function paintThinking(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  if (body.live) return { rows: latestThinking(body.text, width, look), settled: true };
  const text = body.text.trim().replace(/\n{3,}/g, '\n\n');
  const room = Math.max(2, width - RIGHT_MARGIN - 2);
  const lines = cleanLines(text);
  const lineCount = lines.reduce((sum, line) => sum + countRows(line, room, look), 0);
  if (whole && isLongText(text)) {
    return { rows: textGroups(text, 'thinking', { cols: width, width: room }, (slice) => thinkingRows(cleanPiece(slice), width, look)), lineCount, settled: true };
  }
  if (whole || lineCount < BODY_LINES + MIN_LEFT_OUT) return { rows: thinkingRows(lines, width, look), lineCount, settled: true };
  const more = moreRow(countLines(lineCount - BODY_LINES, 'more'), width, 1, look.tokens, '→', 'show all');
  if (more[0]) more[0] = thinkingBar(look)[0]!;
  return { rows: [...thinkingRows(lines, width, look, BODY_LINES), more], moreRow: BODY_LINES, lineCount, settled: true };
}

const PAINTERS: Readonly<Record<ToolBody['kind'], (body: ToolBody, width: number, whole: boolean, look: CodeLook) => PaintedBody>> = {
  diff: paintDiff,
  code: paintCode,
  text: paintText,
  plan: paintPlan,
  thinking: paintThinking,
};

const paintedBodies = new WeakMap<ToolBody, {readonly look: string; readonly parses: number; readonly painted: PaintedBody }>();

/** An opened call's rows, `width` columns wide: its first lines, or all of them. Painted again only when it would look different. */
export function paintToolBody(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const key = `${width}:${whole}:${look.themeKey ?? Object.values(look.tokens).join(' ')}`;
  const parses = look.highlighter?.generation ?? 0;
  const known = paintedBodies.get(body);
  if (known?.look === key && (known.painted.settled || known.parses === parses)) return known.painted;
  const painted = PAINTERS[body.kind](body, width, whole, look);
  paintedBodies.set(body, { look: key, parses, painted });
  return painted;
}

/** Give up the rows it was painted as. */
export const forgetPaintedBody = (body: ToolBody): boolean => paintedBodies.delete(body);

/** What copying an opened call gives: its code without numbers or marks, and for an edit the code as it now is. */
export function toolBodyText(body: ToolBody): string {
  if (body.kind !== 'diff') {
    return [body.error, stripAllAnsi(body.kind === 'code' ? body.text : withLinesAsTheyEnded(body.text))].filter(Boolean).join('\n');
  }
  const lines = parseDiffLines(codeLines(body.text)).filter(isCodeLine);
  const now = lines.filter((l) => l.kind !== 'removed');
  return (now.some((l) => l.kind === 'added') ? now : lines).map((l) => l.text).join('\n');
}

/** A row of reply code; the last one of folded code is where it unfolds. */
export interface ReplyCodeRow {
  readonly line: Line;
  readonly folds?: FoldedCode | undefined;
}

/** The label at the right of reply code's first row. */
const tagCells = (lang: string, look: CodeLook, fill: string): Cell[] =>
  chrome(PLAIN_LANGUAGES.has(lang) ? '' : lang.slice(0, 20), onTint(fill, look.tokens.textFaint), fill);

const replyLead = (n: number, digits: number, look: CodeLook, fill: string): Cell[] =>
  [...blank(1, fill), ...chrome(String(n).padStart(digits), onTint(fill, look.tokens.textFaint), fill), ...blank(2, fill)];

/** Columns for the line numbers of reply code. */
export const replyDigits = (last: number): number => Math.max(2, String(last).length);

/** Whether a reply's code is long enough to leave part of it out. */
export const isLongReplyCode = (lines: number): boolean => lines >= REPLY_CODE_LINES + MIN_LEFT_OUT;

/** Names long code by its start, so it stays the same code while the rest of it is being written. */
export const replyCodeId = (start: string): string => `code:${createHash('sha256').update(start).digest('hex').slice(0, 16)}`;

/** Where some lines of code stand in all of it. */
export interface ReplyCodePlace {
  /** The number of the first of them. */
  readonly first: number;
  readonly digits: number;
  readonly lang: string;
  /** The first of them goes on with a line that began above. */
  readonly goesOn?: boolean | undefined;
}

export function paintReplyCodeLines(
  lines: ReadonlyArray<RoleLine | undefined>,
  { first, digits, lang, goesOn }: ReplyCodePlace,
  width: number,
  look: CodeLook,
): ReplyCodeRow[] {
  const fill = codeTint(look);
  return lines.flatMap((line, i) => codeRows(toCells(line, look), {
    width: width + RIGHT_MARGIN,
    indent: 0,
    lead: goesOn && i === 0 ? blank(digits + 3, fill) : replyLead(first + i, digits, look, fill),
    fill,
    ...(first + i === 1 && !goesOn ? { tag: tagCells(lang, look, fill) } : {}),
  })).map((line) => ({ line }));
}

/** The beginning of long code, which shows while the rest is put away. */
export const paintReplyCodeStart = (start: string, lang: string, width: number, look: CodeLook): ReplyCodeRow[] => {
  const { lines } = highlight(start.split('\n'), lang, look);
  return paintReplyCodeLines(lines, { first: 1, digits: 2, lang }, width, look);
};

/** The last row of long code, where the rest of it is shown or put away again. */
export function paintReplyCodeEnd(folds: FoldedCode, lines: number, leftChars: number, width: number, look: CodeLook): ReplyCodeRow {
  const { open } = folds;
  const text = open ? `${lines.toLocaleString('en-US')} line${lines === 1 ? '' : 's'}`
    : leftChars > 0 ? countLines(leftChars, 'more', 'character') : countLines(lines - REPLY_CODE_LINES, 'more');
  return { line: moreRow(text, width + RIGHT_MARGIN, 0, look.tokens, open ? '←' : '→', open ? 'show fewer' : 'show all', codeTint(look)), folds };
}

/** How much more of a reply's code has been written than is shown, while it is being written. */
export function paintReplyCodeWaiting(lines: number, width: number, look: CodeLook): ReplyCodeRow[] {
  const left = lines - REPLY_CODE_LINES;
  if (left <= 0) return [];
  const fill = codeTint(look);
  const row = [...blank(1, fill), ...chrome(countLines(left, 'more'), onTint(fill, look.tokens.textFaint), fill)];
  return [{ line: [...row, ...blank(width - row.length, fill), ...blank(RIGHT_MARGIN)] }];
}

/** A line of reply code while the rest is still being written; none once enough of it is shown. */
export function paintReplyCodeLine(raw: string, n: number, lang: string, width: number, look: CodeLook): ReplyCodeRow[] {
  if (n > REPLY_CODE_LINES) return [];
  const { lines } = highlight([stripAllAnsi(raw)], lang, { ...look, highlighter: undefined });
  return paintReplyCodeLines(lines, { first: n, digits: replyDigits(n), lang }, width, look);
}

/** Code in a reply, `width` columns wide. Long code shows its beginning unless `isOpen` says it was unfolded. */
export function paintReplyCode(
  source: string,
  lang: string,
  width: number,
  look: CodeLook,
  isOpen: (id: string) => boolean,
): ReplyCodeRow[] {
  const all = stripAllAnsi(source).split('\n');
  const long = isLongReplyCode(all.length);
  const start = all.slice(0, REPLY_CODE_LINES);
  const id = long ? replyCodeId(start.join('\n')) : '';
  const open = long && isOpen(id);
  const shown = long && !open ? start : all;
  const { lines } = highlight(shown, lang, look);
  const rows = paintReplyCodeLines(shown.map((_, i) => lines[i]), { first: 1, digits: replyDigits(shown.length), lang }, width, look);
  if (long) rows.push(paintReplyCodeEnd({ id, code: source, open }, all.length, 0, width, look));
  return rows;
}

/** A drawing made of characters, such as a Mermaid diagram, on the same tint as code. */
export function paintReplyDrawing(lines: readonly Line[], label: string, width: number, look: CodeLook): ReplyCodeRow[] {
  const fill = codeTint(look);
  return lines.map((line, i) => {
    let end = line.length;
    while (end > 0 && line[end - 1]!.char === ' ') end -= 1;
    const cells = line.slice(0, Math.min(end, width)).map((c) => ({ ...c, bg: c.bg || fill }));
    const [row] = codeRows(cells, {
      width: width + RIGHT_MARGIN,
      indent: 0,
      lead: [],
      fill,
      ...(i === 0 ? { tag: tagCells(label, look, fill) } : {}),
    });
    return { line: row! };
  });
}
