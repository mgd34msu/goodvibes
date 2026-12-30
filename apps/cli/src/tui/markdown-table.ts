/**
 * Markdown tables drawn as rounded boxes. A table keeps its natural width while it fits, then
 * uses the whole width it is given and wraps the words inside its cells; no cell is ever cut.
 * When even that leaves some columns unreadably thin, as many columns as fit are shown, a last
 * narrow column says how many are missing, and a link under the table opens all of it.
 */
import { createHash } from 'node:crypto';
import { safeTerminalLink, sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import type { CopySource, FullTable } from './cell-grid.ts';
import type { ReplyCodeRow } from './code-rows.ts';
import { formatEmphasis } from './emphasis.ts';
import { ansiBold, ansiWrap, hexToFgSgr, type TuiThemePalette } from './themes.ts';
import { ADDRESS_LIKE, addressIn, urlOf } from './web-addresses.ts';
import { getDisplayWidth, wrapAnsiLine } from './width.ts';

/** One rendered row of Markdown. Table rows also say how they copy and which columns are drawing. */
export interface MarkdownRow {
  readonly text: string;
  readonly table?: {
    /** What the row copies as; absent for the box's own lines, which never copy. */
    readonly copyAs?: CopySource | undefined;
    /** Columns of the row that hold the box's vertical lines. */
    readonly bars: readonly number[];
  } | undefined;
  /** This row is the link that opens the whole table. */
  readonly opens?: FullTable | undefined;
  /** A row of code, already finished cells without the transcript's margins. */
  readonly code?: ReplyCodeRow | undefined;
}

/** A column is never squeezed below this while others can be left out instead. */
const MIN_READABLE_WIDTH = 8;
/** Words up to this long are never split while a column can be left out instead. */
const ORDINARY_WORD_WIDTH = 16;
/** A longer word than this is split rather than holding its column open. */
const MAX_WORD_WIDTH = 24;
/** Cell padding on both sides and one vertical line. */
const COLUMN_FRAME = 3;

/** Text that opens something when it is clicked. */
const linkSgr = (theme: TuiThemePalette): string => `${theme.tokens ? hexToFgSgr(theme.tokens.info) : theme.accent}\x1b[4m`;

/** A name with an address in it, such as `example.com/page`. */
const NAMES_ADDRESS_RE = /:\/\/|\bwww\.|(?:^|[\s(@])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?=$|[\s/:?#),])/iu;

const bareAddress = (address: string): string => address.trim().replace(/^(?:https?:\/\/|mailto:)/i, '').replace(/\/$/, '').toLowerCase();

/** A link by its name alone, or with where it goes when it cannot be clicked or its name says it goes elsewhere. */
function formatLink(label: string, target: string, theme: TuiThemePalette): string {
  const name = formatEmphasis(label, Boolean(theme.accent));
  const plainName = stripAllAnsi(name);
  const url = theme.accent ? safeTerminalLink(target) : undefined;
  const isNamedByAddress = bareAddress(plainName) === bareAddress(target);
  if (url && /^(?:https?|mailto):/i.test(url)) {
    const link = `\x1b]8;;${url}\x1b\\${ansiWrap(linkSgr(theme), plainName)}\x1b]8;;\x1b\\`;
    return !isNamedByAddress && NAMES_ADDRESS_RE.test(plainName) ? `${link} (${url})` : link;
  }
  return isNamedByAddress ? name : `${name} (${target})`;
}

/** An address that stands in the text as it is. */
function formatAddress(address: string, theme: TuiThemePalette): string {
  const url = theme.accent ? urlOf(address) : undefined;
  return url === undefined ? address : `\x1b]8;;${url}\x1b\\${ansiWrap(linkSgr(theme), address)}\x1b]8;;\x1b\\`;
}

/** Code, or a link that is not a picture; the address may hold one pair of brackets and be followed by a title. */
const CODE_OR_NAMED_LINK_RE = /`([^`]+)`|(?<!!)\[((?:[^[\]]|\[[^[\]]{0,200}\]){1,500})\]\(<?((?:[^\s()<>]|\([^\s()<>]{0,500}\)){1,2048})>?(?:\s+"[^"]{0,500}")?\)/;
/** Or an address alone, which can stand in angle brackets. */
const CODE_OR_LINK_RE = new RegExp(`${CODE_OR_NAMED_LINK_RE.source}|<(https?:\\/\\/[^\\s<>]+)>|(${ADDRESS_LIKE})`, 'giu');

/** `code`, **bold**, *italic*, [links](https://example.com) and addresses inside one line of Markdown. */
export function formatMarkdownInline(text: string, theme: TuiThemePalette): string {
  // Stars around code or a link go with it, so those are put in once the rest is styled.
  const done: string[] = [];
  const marked = text.replace(CODE_OR_LINK_RE, (
    _m, code: string | undefined, label: string | undefined, target: string | undefined, inBrackets: string | undefined, like: string | undefined,
  ) => {
    const address = inBrackets ?? addressIn(like ?? '');
    done.push(code !== undefined
      ? ansiWrap(theme.code, code)
      : label !== undefined && target !== undefined ? formatLink(label.replaceAll('`', ''), target, theme) : formatAddress(address, theme));
    return `\0${done.length - 1}\0${like?.slice(address.length) ?? ''}`;
  });
  return formatEmphasis(marked, Boolean(theme.accent), done);
}

export function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length >= 3;
}

/** The `|---|:--:|` line under a table's header. */
export function isTableSeparator(line: string): boolean {
  return isTableRow(line) && splitCells(line).every((c) => /^:?-+:?$/.test(c.trim()));
}

function splitCells(line: string): string[] {
  return line.trim().slice(1, -1).split(/(?<!\\)\|/);
}

interface TableCell {
  /** The cell's lines, styled; Markdown has no line breaks in cells, so models write `<br>`. */
  readonly lines: readonly string[];
  readonly plain: string;
}

function parseCell(raw: string, theme: TuiThemePalette): TableCell {
  const lines = raw
    .replaceAll('\\|', '|')
    .split(/<br\s*\/?>/i)
    .map((part) => formatMarkdownInline(sanitizeDisplayText(part), theme));
  return { lines, plain: lines.map(stripAllAnsi).join(' ').trim() };
}

type Alignment = 'left' | 'right' | 'center';

function parseAlignment(cell: string): Alignment {
  const t = cell.trim();
  if (!t.endsWith(':')) return 'left';
  return t.startsWith(':') ? 'center' : 'right';
}

/** Lower the widest entries to one common level until the total fits; entries never go below their own minimum. */
function levelDown(wanted: readonly number[], least: readonly number[], total: number): number[] {
  const at = (level: number): number[] => wanted.map((w, i) => Math.max(least[i]!, Math.min(w, level)));
  const sum = (widths: readonly number[]): number => widths.reduce((a, b) => a + b, 0);
  let low = 0;
  let high = Math.max(...wanted);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (sum(at(mid)) <= total) low = mid;
    else high = mid - 1;
  }
  const widths = at(low);
  // One level is rarely exact: the columns it held back share the few cells left over.
  let spare = total - sum(widths);
  for (let i = 0; i < widths.length && spare > 0; i += 1) {
    if (widths[i]! < wanted[i]!) {
      widths[i] = widths[i]! + 1;
      spare -= 1;
    }
  }
  return widths;
}

interface TableLayout {
  readonly widths: readonly number[];
  /** Columns left out at the right. */
  readonly hidden: number;
}

function layoutColumns(rows: readonly (readonly TableCell[])[], columns: number, width: number): TableLayout {
  const natural = new Array<number>(columns).fill(1);
  const word = new Array<number>(columns).fill(1);
  for (const row of rows) {
    row.forEach((cell, ci) => {
      for (const line of cell.lines) {
        const plain = stripAllAnsi(line);
        const w = getDisplayWidth(plain);
        if (w <= natural[ci]! && w <= word[ci]!) continue;
        natural[ci] = Math.max(natural[ci]!, w);
        for (const part of plain.split(' ')) word[ci] = Math.max(word[ci]!, Math.min(MAX_WORD_WIDTH, getDisplayWidth(part)));
      }
    });
  }
  const room = (count: number): number => width - 1 - COLUMN_FRAME * count;
  const total = natural.reduce((a, b) => a + b, 0);
  if (total <= room(columns)) return { widths: natural, hidden: 0 };

  // Leaving a column out beats splitting ordinary words in the ones that are shown.
  const least = natural.map((w, i) => Math.min(w, Math.max(MIN_READABLE_WIDTH, Math.min(word[i]!, ORDINARY_WORD_WIDTH))));
  let shown = Math.max(1, Math.min(columns, Math.floor((width - 1) / (COLUMN_FRAME + 1))));
  while (shown > 1) {
    const hidden = columns - shown;
    const free = room(shown) - (hidden > 0 ? `+${hidden}`.length + COLUMN_FRAME : 0);
    if (least.slice(0, shown).reduce((a, b) => a + b, 0) <= free) break;
    shown -= 1;
  }
  const hidden = columns - shown;
  const free = Math.max(4, room(shown) - (hidden > 0 ? `+${hidden}`.length + COLUMN_FRAME : 0));
  const wanted = natural.slice(0, shown);
  const leastShown = least.slice(0, shown);
  // Keep whole words where there is room for them, and only then share out the rest.
  const words = wanted.map((w, i) => Math.min(w, Math.max(leastShown[i]!, word[i]!)));
  const wordsFit = words.reduce((a, b) => a + b, 0) <= free;
  const widths = wordsFit ? levelDown(wanted, words, free) : levelDown(words, leastShown.map((w) => Math.min(w, free)), free);
  return { widths, hidden };
}

function pad(text: string, width: number, align: Alignment): string {
  const gap = Math.max(0, width - getDisplayWidth(stripAllAnsi(text)));
  if (align === 'right') return `${' '.repeat(gap)}${text}`;
  if (align === 'center') return `${' '.repeat(Math.floor(gap / 2))}${text}${' '.repeat(Math.ceil(gap / 2))}`;
  return `${text}${' '.repeat(gap)}`;
}

/** A table that is drawn in parts, each with the header above it. */
export interface TablePart {
  /** The header was there before, so it doesn't copy again. */
  readonly repeatsHeader: boolean;
  /** All of the table, once it is there. */
  readonly whole: FullTable | undefined;
}

/** Draw the lines of a Markdown table, `width` columns at most. */
export function renderMarkdownTable(source: readonly string[], theme: TuiThemePalette, width: number, part?: TablePart): MarkdownRow[] {
  const separator = source.findIndex(isTableSeparator);
  const aligns = separator >= 0 ? splitCells(source[separator]!).map(parseAlignment) : [];
  const headerRows = Math.max(0, separator);
  const colorOn = Boolean(theme.accent);
  const plainTheme: TuiThemePalette = { ...theme, accent: '', code: '' };
  const rows = source
    .filter((_r, i) => i !== separator)
    .map((r, i) => splitCells(r).map((c) => parseCell(c, i < headerRows ? plainTheme : theme)));
  let columns = 0;
  for (const row of rows) columns = Math.max(columns, row.length);
  if (rows.length === 0 || columns === 0) return [];

  const { widths, hidden } = layoutColumns(rows, columns, Math.max(COLUMN_FRAME + 5, width));
  const allWidths = hidden > 0 ? [...widths, `+${hidden}`.length] : widths;
  const bars = [0];
  for (const w of allWidths) bars.push(bars.at(-1)! + w + COLUMN_FRAME);

  const bar = ansiWrap(theme.border, '│');
  const rule = (left: string, mid: string, right: string): MarkdownRow => ({
    text: ansiWrap(theme.border, `${left}${allWidths.map((w) => '─'.repeat(w + 2)).join(mid)}${right}`),
    table: { bars: [] },
  });

  const wrappedRows = rows.map((row) => widths.map((w, ci) => (row[ci]?.lines ?? ['']).flatMap((line) => wrapAnsiLine(line, w))));
  // Rows only need lines between them when one of them takes more than one.
  const ruled = wrappedRows.slice(headerRows).some((row) => row.some((cell) => cell.length > 1));
  // A first column of short names reads as the row's label.
  const labelled = headerRows > 0 && columns > 1 && widths[0]! <= MAX_WORD_WIDTH && wrappedRows.every((row) => row[0]!.length === 1);

  const out: MarkdownRow[] = [rule('╭', '┬', '╮')];
  wrappedRows.forEach((cells, ri) => {
    const isHeader = ri < headerRows;
    const copyAs: CopySource = { text: rows[ri]!.map((c) => c.plain).join('\t') };
    const height = Math.max(1, ...cells.map((c) => c.length));
    for (let line = 0; line < height; line += 1) {
      const parts = cells.map((cell, ci) => {
        const text = cell[line] ?? '';
        const styled = isHeader
          ? ansiWrap(theme.accent, ansiBold(text, colorOn))
          : ci === 0 && labelled && !text.includes('\x1b') ? ansiWrap(theme.accent, text) : text;
        return pad(styled, widths[ci]!, aligns[ci] ?? 'left');
      });
      if (hidden > 0) {
        const label = `+${hidden}`;
        parts.push(isHeader && line === 0 ? ansiWrap(theme.muted, label) : ' '.repeat(label.length));
      }
      out.push({ text: `${bar} ${parts.join(` ${bar} `)} ${bar}`, table: isHeader && part?.repeatsHeader ? { bars } : { copyAs, bars } });
    }
    const last = ri === wrappedRows.length - 1;
    if (!last && (ri === headerRows - 1 || (ruled && !isHeader))) out.push(rule('├', '┼', '┤'));
  });
  out.push(rule('╰', '┴', '╯'));
  const opens = part ? part.whole : hidden > 0 ? fullTable(source.map(sanitizeDisplayText).join('\n')) : undefined;
  if (hidden > 0 && opens) {
    const link = `${linkSgr(theme)}Open full table\x1b[0m`;
    out.push({ text: `${ansiWrap(theme.muted, `${hidden} more column${hidden === 1 ? '' : 's'} · `)}${link}`, opens });
  }
  return out;
}

const fullTable = (markdown: string): FullTable => ({ id: createHash('sha256').update(markdown).digest('hex').slice(0, 12), markdown });

/** A whole table as lines of any width: each row's first cell, and under it every other column by name. */
export function tableAsRecords(markdown: string, theme: TuiThemePalette): string[] {
  const source = markdown.split('\n');
  const separator = source.findIndex(isTableSeparator);
  const cells = (line: string): string[] => splitCells(line).map((c) => parseCell(c, theme).plain);
  const names = separator > 0 ? cells(source[separator - 1]!) : [];
  return source.slice(separator + 1).flatMap((line, i) => {
    const [first = '', ...rest] = cells(line);
    return [
      ...(i > 0 ? [''] : []),
      ansiWrap(theme.accent, ansiBold(first || `Row ${i + 1}`, Boolean(theme.accent))),
      ...rest.map((value, at) => `  ${ansiWrap(theme.muted, `${names[at + 1] || `Column ${at + 2}`}:`)} ${value}`),
    ];
  });
}
