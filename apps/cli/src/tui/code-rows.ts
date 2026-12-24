import { createHash } from 'node:crypto';
import { parseDiffLines, type DiffLine } from '@goodvibes/contracts';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { createEmptyCell, mixHex, stringToLine, type Cell, type FoldedCode, type Line } from './cell-grid.ts';
import { changedWords, type TextRange } from './changed-words.ts';
import {
  codeRoleStyles,
  FENCE_TO_LANG_ID,
  highlightCodeLinesRegex,
  roleLinesToCells,
  type RoleLine,
  type SyntaxHighlighter,
} from './syntax-highlighter.ts';
import type { TuiThemeTokens } from './themes.ts';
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
  readonly rows: readonly Line[];
  /** The row that says how much is left out, when some is. */
  readonly moreRow?: number | undefined;
  /** How many lines thinking takes in full. */
  readonly lineCount?: number | undefined;
  /** False while better colours are still being worked out. */
  readonly settled: boolean;
}

/** Lines an opened call shows before the rest has to be asked for. */
export const BODY_LINES = 12;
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
  return wrapCells(text, room).map((piece, i) => {
    const head = i === 0 ? lead : blank(lead.length, fill);
    const row = [...blank(indent), ...head, ...piece.map((c) => ({ ...c, bg: c.bg || fill }))];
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
  const left = chrome(text, tokens.textFaint, fill);
  const keys = [...chrome(` ${key} `, tokens.text, tokens.backgroundElement, true), ...chrome(` ${does}`, tokens.textMuted, fill)];
  const gap = end - indent - 1 - left.length - keys.length;
  const row = [...blank(indent), ...blank(1, fill), ...left, ...(gap >= 2 ? [...blank(gap, fill), ...keys] : blank(end - indent - 1 - left.length, fill))];
  row.push(...blank(width - row.length));
  row.length = width;
  return row;
}

const countLines = (n: number, which: string): string => `… ${n.toLocaleString('en-US')} ${which} line${n === 1 ? '' : 's'}`;

/** The colour a change is drawn on: the theme's green or red over the darkest (or lightest) the theme gets. */
function changeFill(tone: string, look: CodeLook, amount: number): string {
  const base = look.terminalBg ?? mixHex(look.tokens.backgroundPanel, look.isLight ? '#ffffff' : '#000000', 0.5);
  return mixHex(base, tone, amount);
}

/** The tint reply code stands on: a little off the terminal's own background, which many themes also use for their panels. */
function codeTint(look: CodeLook): string {
  return mixHex(look.terminalBg ?? look.tokens.backgroundPanel, look.tokens.text, 0.07);
}

const cleanLines = (text: string): string[] => {
  const lines = stripAllAnsi(text.replace(/\r\n/g, '\n')).split('\n');
  if (lines.at(-1) === '') lines.pop();
  // A line rewritten in place, as progress bars do, shows what it ended as.
  return lines.map((line) => line.slice(line.lastIndexOf('\r') + 1));
};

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

function paintDiff(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const { tokens } = look;
  const all = parseDiffLines(cleanLines(body.text));
  const total = all.filter(isCodeLine).length;
  const limit = whole || total < BODY_LINES + MIN_LEFT_OUT ? total : BODY_LINES;
  const shown: DiffLine[] = [];
  for (let i = 0, n = 0; i < all.length && n < limit; i += 1) {
    shown.push(all[i]!);
    if (isCodeLine(all[i]!)) n += 1;
  }

  // Each side of a file's changes is coloured on its own, as the file it was or became.
  const roles = new Map<DiffLine, RoleLine | undefined>();
  let settled = true;
  const colour = (lines: readonly DiffLine[], lang: string): void => {
    if (lines.length === 0) return;
    const done = highlight(lines.map((l) => l.text), lang, look);
    settled &&= done.settled;
    lines.forEach((l, i) => roles.set(l, done.lines[i]));
  };
  let path = body.path;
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
  const digits = Math.max(4, ...shown.map((l) => String(l.newLine ?? l.oldLine ?? 0).length));
  const rows: Line[] = [];
  let afterFile = true;
  for (const line of shown) {
    if (line.kind === 'file' || line.kind === 'hunk') {
      if (rows.length > 0 && !afterFile) rows.push(blank(width));
      afterFile = line.kind === 'file';
      if (line.kind === 'file') {
        const name = [...blank(BODY_INDENT + 1), ...chrome(line.text, tokens.textMuted)].slice(0, width);
        rows.push([...name, ...blank(width - name.length)]);
      }
      continue;
    }
    afterFile = false;
    const tone = line.kind === 'added' ? tokens.success : line.kind === 'removed' ? tokens.error : '';
    const fill = tone && changeFill(tone, look, 0.2);
    const sign = line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' ';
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
    const number = String(line.newLine !== undefined ? line.newLine : line.oldLine ?? '').padStart(digits);
    const lead = [...blank(1, fill), ...chrome(number, tone || tokens.textFaint, fill), ...chrome(` ${sign} `, tone, fill, true)];
    rows.push(...codeRows(cells, { width, indent: BODY_INDENT, lead, fill }));
  }
  if (limit === total) return { rows, settled };
  rows.push(moreRow(countLines(total - limit, 'more'), width, BODY_INDENT, tokens, '→', 'show all'));
  return { rows, moreRow: rows.length - 1, settled };
}

function paintCode(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const all = cleanLines(body.text);
  const limit = whole || all.length < BODY_LINES + MIN_LEFT_OUT ? all.length : BODY_LINES;
  const { lines, settled } = highlight(all.slice(0, limit), languageOf(body.path), look);
  const firstLine = body.firstLine ?? 1;
  const digits = Math.max(4, String(firstLine + limit - 1).length);
  const rows = Array.from({ length: limit }, (_, i) => codeRows(toCells(lines[i], look), {
    width,
    indent: BODY_INDENT,
    lead: [...blank(1), ...chrome(String(firstLine + i).padStart(digits), look.tokens.textFaint), ...blank(3)],
    fill: '',
  })).flat();
  if (limit === all.length) return { rows, settled };
  rows.push(moreRow(countLines(all.length - limit, 'more'), width, BODY_INDENT, look.tokens, '→', 'show all'));
  return { rows, moreRow: rows.length - 1, settled };
}

function paintText(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const { tokens } = look;
  let fg = tokens.textMuted;
  const all: Array<{ readonly text: string; readonly fg: string }> = [];
  for (const text of cleanLines(body.text)) {
    // GoodVibes' own commands put stderr last, under this line.
    if (text === '[stderr]') fg = body.failed ? tokens.error : tokens.textMuted;
    else all.push({ text, fg });
  }
  const limit = whole || all.length < BODY_LINES + MIN_LEFT_OUT ? all.length : BODY_LINES;
  const left = all.length - limit;
  const rows: Line[] = [];
  const draw = (text: string, color: string): void => {
    const cells = toCells([{ text, role: 'plain' }], look);
    for (const c of cells) c.fg = color;
    rows.push(...codeRows(cells, { width, indent: BODY_INDENT, lead: [], fill: '' }));
  };
  if (body.error) for (const text of cleanLines(body.error)) draw(text, tokens.error);
  let more: number | undefined;
  const drawMore = (which: string): void => {
    more = rows.length;
    rows.push(moreRow(countLines(left, which), width, BODY_INDENT - 1, tokens, '→', 'show all'));
  };
  if (left > 0 && body.failed) drawMore('earlier');
  for (const line of body.failed ? all.slice(left) : all.slice(0, limit)) draw(line.text, line.fg);
  if (left > 0 && !body.failed) drawMore('more');
  return { rows, moreRow: more, settled: true };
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

/** Thinking beside a bar: its latest lines while it is being written, then its first. */
function paintThinking(body: ToolBody, width: number, whole: boolean, look: CodeLook): PaintedBody {
  const { tokens } = look;
  const bar = chrome('▌ ', tokens.reasoning);
  const all: Array<{ readonly cells: Line; readonly isWrapped: boolean }> = [];
  for (const text of cleanLines(body.text.trim().replace(/\n{3,}/g, '\n\n'))) {
    const cells = toCells([{ text, role: 'plain' }], look);
    for (const c of cells) {
      c.fg = tokens.textMuted;
      c.italic = true;
    }
    wrapCells(cells, Math.max(2, width - RIGHT_MARGIN - bar.length)).forEach((piece, i) => all.push({ cells: piece, isWrapped: i > 0 }));
  }
  const cut = !body.live && !whole && all.length >= BODY_LINES + MIN_LEFT_OUT;
  const rows = (body.live ? all.slice(-BODY_LINES) : cut ? all.slice(0, BODY_LINES) : all).map(({ cells, isWrapped }) => {
    const [row] = codeRows(cells, { width, indent: 0, lead: bar, fill: '' });
    const first = row!.find((c) => c.chrome !== true);
    if (first && isWrapped) first.wrapJoin = '';
    return row!;
  });
  if (!cut) return { rows, lineCount: all.length, settled: true };
  const more = moreRow(countLines(all.length - BODY_LINES, 'more'), width, 1, tokens, '→', 'show all');
  if (more[0]) more[0] = bar[0]!;
  return { rows: [...rows, more], moreRow: rows.length, lineCount: all.length, settled: true };
}

const PAINTERS: Readonly<Record<ToolBody['kind'], (body: ToolBody, width: number, whole: boolean, look: CodeLook) => PaintedBody>> = {
  diff: paintDiff,
  code: paintCode,
  text: paintText,
  plan: paintPlan,
  thinking: paintThinking,
};

const paintedBodies = new WeakMap<ToolBody,{ readonly look: string; readonly parses: number; readonly painted: PaintedBody }>();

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

/** What copying an opened call gives: its code without numbers or marks, and for an edit the code as it now is. */
export function toolBodyText(body: ToolBody): string {
  if (body.kind !== 'diff') return [body.error, stripAllAnsi(body.text)].filter(Boolean).join('\n');
  const lines = parseDiffLines(cleanLines(body.text)).filter(isCodeLine);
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
  chrome(PLAIN_LANGUAGES.has(lang) ? '' : lang.slice(0, 20), look.tokens.textFaint, fill);

const replyLead = (n: number, digits: number, look: CodeLook, fill: string): Cell[] =>
  [...blank(1, fill), ...chrome(String(n).padStart(digits), look.tokens.textFaint, fill), ...blank(2, fill)];

const replyDigits = (last: number): number => Math.max(2, String(last).length);

/** Whether a reply's code is long enough to leave part of it out. */
export const isLongReplyCode = (lines: number): boolean => lines >= REPLY_CODE_LINES + MIN_LEFT_OUT;

/** How much more of a reply's code has been written than is shown, while it is being written. */
export function paintReplyCodeWaiting(lines: number, width: number, look: CodeLook): ReplyCodeRow[] {
  const left = lines - REPLY_CODE_LINES;
  if (left <= 0) return [];
  const fill = codeTint(look);
  const row = [...blank(1, fill), ...chrome(countLines(left, 'more'), look.tokens.textFaint, fill)];
  return [{ line: [...row, ...blank(width - row.length, fill), ...blank(RIGHT_MARGIN)] }];
}

/** A line of reply code while the rest is still being written; none once enough of it is shown. */
export function paintReplyCodeLine(raw: string, n: number, lang: string, width: number, look: CodeLook): ReplyCodeRow[] {
  if (n > REPLY_CODE_LINES) return [];
  const fill = codeTint(look);
  const line = highlight([stripAllAnsi(raw)], lang, { ...look, highlighter: undefined }).lines[0];
  return codeRows(toCells(line, look), {
    width: width + RIGHT_MARGIN,
    indent: 0,
    lead: replyLead(n, replyDigits(n), look, fill),
    fill,
    ...(n === 1 ? { tag: tagCells(lang, look, fill) } : {}),
  }).map((row) => ({ line: row }));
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
  const { tokens } = look;
  const fill = codeTint(look);
  const long = isLongReplyCode(all.length);
  const start = all.slice(0, REPLY_CODE_LINES);
  // Named by its start, so it stays the same code while the rest of it is being written.
  const id = long ? `code:${createHash('sha256').update(start.join('\n')).digest('hex').slice(0, 16)}` : '';
  const open = long && isOpen(id);
  const shown = long && !open ? start : all;
  const { lines } = highlight(shown, lang, look);
  const digits = replyDigits(shown.length);
  const rows: ReplyCodeRow[] = shown.flatMap((_, i) => codeRows(toCells(lines[i], look), {
    width: width + RIGHT_MARGIN,
    indent: 0,
    lead: replyLead(i + 1, digits, look, fill),
    fill,
    ...(i === 0 ? { tag: tagCells(lang, look, fill) } : {}),
  }).map((line) => ({ line })));
  if (long) {
    const text = open ? `${all.length} lines` : countLines(all.length - shown.length, 'more');
    rows.push({
      line: moreRow(text, width + RIGHT_MARGIN, 0, tokens, open ? '←' : '→', open ? 'show fewer' : 'show all', fill),
      folds: { id, code: source, open },
    });
  }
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
