/** Drawing a screen that is made of pages: a few sentences, something to type in, the rows to choose from, and a longer text under them. */
import { sanitizeDisplayText, stripAllAnsi } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import { ComposerBuffer } from '../composer.ts';
import {
  beginModal,
  computeModalFrameLayout,
  drawList,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  tailText,
  typedText,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';
import { diffRows, maxDiffScroll, rowOfLine } from './diff-pane.ts';
import { textRows } from './layout.ts';
import { noticeLine } from './notice.ts';

export interface PageLine {
  readonly text: string;
  readonly isWarning?: boolean | undefined;
}

export interface PageRow {
  readonly id: string;
  /** Stands above it, over this row and those that follow without one. Empty for a gap. */
  readonly heading?: string | undefined;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly right?: string | undefined;
  readonly isMuted?: boolean | undefined;
  readonly isDanger?: boolean | undefined;
  /** Shown in front of it, for a row that is about a color. */
  readonly color?: string | undefined;
  /** Somebody has to do something about it. */
  readonly isWarning?: boolean | undefined;
}

export interface PageView {
  /** Empty on the first page of a list. */
  readonly title: string;
  readonly lines: readonly PageLine[];
  readonly rows: readonly PageRow[];
  /** How many rows follow that are not read yet. */
  readonly rowsToCome?: number | undefined;
  /**
   * What was written by someone, whole and with its lines. It scrolls when it is longer than the page.
   * `picture` is the same as a code to scan, made of characters; it is drawn instead where there is room for it.
   * With `isChart` the `CHART_SHADES` in it stand out from the rest.
   */
  readonly written?: { readonly text: string; readonly picture?: string | undefined; readonly isChart?: boolean | undefined } | undefined;
  /** The lines of a change with their marks, in place of what was written. They scroll as well. */
  readonly diff?: readonly string[] | undefined;
  /** The line of `diff` that is shown first, as long as nobody has scrolled. */
  readonly startAt?: number | undefined;
  /** What typing looks for; missing where there is nothing to search. */
  readonly search?: string | undefined;
  readonly keys?: ReadonlyArray<readonly [string, string]> | undefined;
}

export interface PageEditorView {
  readonly label: string;
  readonly help?: string | undefined;
  readonly isHidden: boolean;
  /** What Enter does with it, when that is not to save it. */
  readonly enter?: string | undefined;
  readonly text: string;
  /** Where in a text of several lines something is typed. */
  readonly cursor?: number | undefined;
  /** The same in a text of one line, when it isn't at its end. */
  readonly cursorInLine?: number | undefined;
  readonly problem?: string | undefined;
}

export interface PageToMeasure {
  readonly view: PageView;
  /** None of the rows does anything; they only tell. */
  readonly isToRead?: boolean | undefined;
  readonly editor: PageEditorView | undefined;
  readonly notice: string | undefined;
  readonly cols: number;
  readonly rows: number;
}

interface PageToDraw extends PageToMeasure {
  /** Of the whole screen. */
  readonly name: string;
  readonly machine?: string | undefined;
  readonly selectedIndex: number;
  /** The rows of the longer text that are above the first one shown. */
  readonly scroll?: number | undefined;
  /** The notice came after the text was scrolled. */
  readonly isNoticeNew?: boolean | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

/** From a little to much. They tell it without colors too. */
export const CHART_SHADES = ['░', '▒', '▓', '█'] as const;
const SHADED = /[░▒▓█]+/gu;

const LEAST_ROWS_SHOWN = 4;
const LEAST_WRITTEN_ROWS = 3;
/** A line to search with, a row to choose, an empty one and a line to read. */
const TIGHT_ROOM = 4;
/** An inset has an empty row above and below its text. */
const INSET_ROWS = 2;
const INSET_COLUMNS = 4;
const CURSOR = '▌';
/** Many phones read a code only when it is dark on light, whatever the colors of the terminal are. */
const CODE_STYLE = { fg: '#000000', bg: '#ffffff' } as const;

const text = (value: string): string => sanitizeDisplayText(value);

/** Whether there is a longer text to scroll through. */
const hasLongText = ({ written, diff }: Pick<PageView, 'written' | 'diff'>): boolean => written !== undefined || diff !== undefined;

function hintsOf({ view, isToRead, editor }: PageToMeasure, isScrolled: boolean): KitHint[] {
  if (editor) {
    return [
      ['⏎', editor.enter ?? 'save'],
      ...(editor.cursor === undefined ? [] : [['shift+⏎', 'new line']] as const),
      ['ctrl+u', 'empty'],
      ['esc', 'back'],
    ];
  }
  const hasRows = view.rows.length > 0;
  return [
    ...(hasRows ? [['↑↓', 'move']] as const : []),
    ...(hasRows && !isToRead ? [['⏎', 'choose']] as const : []),
    ...(isScrolled ? [[hasRows ? 'PgUp/PgDn' : '↑↓', 'scroll']] as const : []),
    ...(view.keys ?? []),
    ['esc', view.title ? 'back' : 'close'],
  ];
}

/** The part of a text of several lines there is room for, with the line that is typed in. */
function typedLines({ text: typed, cursor = 0 }: PageEditorView, width: number, room: number): { readonly lines: readonly string[]; readonly above: number; readonly below: number } {
  const buffer = new ComposerBuffer();
  buffer.setValue(`${typed.slice(0, cursor)}${CURSOR}${typed.slice(cursor)}`, cursor);
  const { lines, cursorRow } = buffer.renderWrappedLines(width);
  const shown = Math.max(1, room);
  const above = Math.max(0, Math.min(lines.length - shown, cursorRow - Math.floor(shown / 2)));
  return { lines: lines.slice(above, above + shown), above, below: Math.max(0, lines.length - above - shown) };
}

/** Where everything of a page goes. The key to scroll is named only where something is out of sight. */
function layOut(page: PageToMeasure, tokens: TuiThemeTokens) {
  const laidOut = layOutToFit(page, tokens);
  const { height, lacksPicture, isTight, isScrolled, longestScroll } = laidOut;
  return isScrolled && longestScroll === 0 ? layOutAs(page, tokens, { height, lacksPicture, isTight, isAllShown: true }) : laidOut;
}

/** The window grows for a code to scan that needs more room. */
function layOutToFit(page: PageToMeasure, tokens: TuiThemeTokens) {
  const usual = layOutAs(page, tokens);
  if (page.editor) return usual;
  const lacksPicture = usual.pictureRows > 0 && !usual.isPicture;
  if (lacksPicture) {
    const taller = layOutAs(page, tokens, { height: usual.height + usual.pictureRows - usual.writtenRoom });
    if (taller.isPicture) return taller;
  }
  const wide = lacksPicture ? layOutAs(page, tokens, { lacksPicture }) : usual;
  return wide.isWhole ? wide : layOutAs(page, tokens, { lacksPicture, isTight: true });
}

const roomIn = ({ top, bottom }: { readonly top: number; readonly bottom: number }): number => bottom - top + 1;

interface Layout {
  readonly height?: number;
  /** There is no room for the code to scan, which is said. */
  readonly lacksPicture?: boolean;
  /** There is no room for what stands above the rows: it is read below them, before the longer text, and scrolls with it. */
  readonly isTight?: boolean;
  /** The longer text fits: there is nothing to scroll. */
  readonly isAllShown?: boolean;
}

function layOutAs(page: PageToMeasure, tokens: TuiThemeTokens, { height: wanted, lacksPicture = false, isTight = false, isAllShown = false }: Layout = {}) {
  const { view, editor, notice } = page;
  const isScrolled = !editor && (isTight || hasLongText(view));
  const isLong = isScrolled || editor?.cursor !== undefined;
  const height = wanted ?? fitModalPresetHeight(page.rows, isLong ? 'tall' : 'standard');
  const frameWith = (some: readonly KitHint[]) => ({ hints: some, frame: computeModalFrameLayout(page.cols, page.rows, { hints: some, height, center: true }) });
  const allHints = hintsOf(page, isScrolled && !isAllShown);
  const all = frameWith(allHints);
  // The page itself comes before the keys, of which the most needed one goes last
  const { hints, frame } = isTight && roomIn(all.frame) < TIGHT_ROOM
    ? [frameWith(allHints.filter(([, what]) => what === 'scroll')), frameWith([])].find((some) => roomIn(some.frame) >= TIGHT_ROOM) ?? frameWith([])
    : all;
  const width = Math.max(1, frame.r - frame.l + 1);
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const room = Math.max(1, roomIn(frame));
  // A folder that is longer than a line is shown to its end.
  const whole = (value: string, style: InsetLine['style']): InsetLine[] => wrapAnsiLine(text(value), textWidth).map((part) => ({ text: part, style }));
  const rowsOf = (lines: readonly InsetLine[]): number => lines.reduce((sum, line) => sum + wrapLines(line.text, textWidth).length, 0);

  const told = notice ? whole(notice, noticeLine(notice, tokens).style) : [];
  const explained = [
    ...view.lines.flatMap((line) => whole(line.text, { fg: line.isWarning ? tokens.warning : tokens.textMuted })),
    ...(lacksPicture ? whole('The code to scan needs a larger window.', { fg: tokens.warning }) : []),
  ];
  const said = [...told, ...explained];
  let lines: InsetLine[] = isTight ? [] : said;
  let above = 0;
  let below = 0;
  if (editor) {
    const label = { text: text(editor.label), style: { fg: tokens.text, bold: true } };
    const after = [
      ...(editor.problem ? [{ text: text(editor.problem), style: { fg: tokens.warning } }] : []),
      ...(editor.help ? [{ text: text(editor.help), style: { fg: tokens.textFaint } }] : []),
    ];
    if (editor.cursor === undefined) {
      const typed = editor.isHidden ? '•'.repeat(editor.text.length) : editor.text;
      const field = [label, { text: `▏ ${typedText(typed, textWidth - 2, editor.cursorInLine)}`, style: { fg: tokens.text } }];
      // What is typed is always in sight
      lines = [[...said, ...field, ...after], [...told, ...field, ...after]].find((some) => rowsOf(some) + INSET_ROWS <= room) ?? [...field, ...told, ...after];
    } else {
      const typed = typedLines(editor, textWidth - 2, room - INSET_ROWS - rowsOf([...told, label, ...after]));
      ({ above, below } = typed);
      lines = [...told, label, ...typed.lines.map((line) => ({ text: `▏ ${line}`, style: { fg: tokens.text } })), ...after];
    }
  }
  const search: InsetLine[] = editor || view.search === undefined ? [] : [
    { text: view.search ? `Search: ${tailText(text(view.search), textWidth - 9)}${CURSOR}` : 'Type to search.', style: { fg: view.search ? tokens.text : tokens.textFaint } },
  ];
  // In a tight window it has no surroundings of its own, and in the smallest ones it is read with the rest
  const searchLine = isTight && room >= TIGHT_ROOM - 1 ? search[0] : undefined;
  if (!isTight) lines = [...lines, ...search];

  const allRows = view.rows.reduce((sum, { heading }) => sum + (heading === undefined ? 1 : 2), 0);
  const listRows = Math.min(allRows, LEAST_ROWS_SHOWN);
  const writtenRows = isScrolled ? LEAST_WRITTEN_ROWS + 1 : 0;
  const neededRows = lines.length === 0 ? 0 : rowsOf(lines) + INSET_ROWS;
  const noteRows = Math.min(neededRows, Math.max(INSET_ROWS + 1, room - writtenRows - (editor ? 0 : listRows + 1)));
  const top = frame.top + (searchLine ? 1 : 0) + (noteRows > 0 ? noteRows + 1 : 0);
  // However small the screen is, one of the rows is there to choose
  const listBottom = isScrolled ? Math.min(top + allRows - 1, Math.max(top, frame.bottom - writtenRows)) : frame.bottom;
  const gap = frame.bottom > listBottom + 1 ? 1 : 0;
  const writtenTop = view.rows.length > 0 ? listBottom + 1 + gap : top;
  const writtenRoom = Math.max(1, frame.bottom - writtenTop + 1);
  const before: readonly InsetLine[] = isTight ? [...told, ...(searchLine ? [] : search), ...explained, ...(hasLongText(view) ? [{ text: '' }] : [])] : [];
  // It is no use in parts
  const picture = editor || isTight || !view.written?.picture ? [] : stripAllAnsi(view.written.picture).split('\n');
  const isPicture = picture.length > 0 && picture.length <= writtenRoom && picture.every((line) => line.length <= width);
  const written = isPicture ? picture : view.written && !editor ? textRows(view.written, view.written.text, width) : [];
  const diff = editor ? undefined : view.diff;
  const longRows = before.length + (diff ? maxDiffScroll(diff, width, 1, false) + 1 : written.length);
  return {
    hints, height, width, lines, above, below, noteRows, searchLine, searchTop: frame.top, top, listBottom,
    before, written, diff, isPicture, pictureRows: picture.length, writtenTop, writtenRoom, lacksPicture, isTight, isScrolled,
    isWhole: noteRows === neededRows && (view.rows.length === 0 || frame.bottom >= top) && (!isScrolled || frame.bottom >= writtenTop),
    longestScroll: Math.max(0, longRows - writtenRoom),
    startRow: diff && view.startAt ? before.length + rowOfLine(diff, width, view.startAt) : 0,
  };
}

/** How far the longer text is scrolled. Where a notice stands above it in the same text, a new one is shown first. */
function scrolledBy({ scroll, isNoticeNew }: Pick<PageToDraw, 'scroll' | 'isNoticeNew'>, { isTight, longestScroll, startRow }: Pick<ReturnType<typeof layOutAs>, 'isTight' | 'longestScroll' | 'startRow'>): number {
  return isTight && isNoticeNew ? 0 : Math.min(scroll ?? startRow, longestScroll);
}

/** How far the longer text of a page can be scrolled. */
export const longestPageScroll = (page: PageToMeasure): number => layOut(page, resolveKitTokens()).longestScroll;

/** How far it is scrolled and can be, and how much of it is shown at once; nothing where a page has none. */
export function pageScroll(page: PageToMeasure & Pick<PageToDraw, 'scroll' | 'isNoticeNew'>): { readonly from: number; readonly longest: number; readonly room: number } | undefined {
  const laidOut = layOut(page, resolveKitTokens());
  return laidOut.isScrolled ? { from: scrolledBy(page, laidOut), longest: laidOut.longestScroll, room: laidOut.writtenRoom } : undefined;
}

export function buildPagesModal(input: PageToDraw): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor } = input;
  const laidOut = layOut(input, tokens);
  const {
    hints, height, width, lines, above, below, noteRows, searchLine, searchTop, top, listBottom, before, written, diff, isPicture, writtenTop, writtenRoom, longestScroll,
  } = laidOut;
  const frame = beginModal(input.cols, input.rows, {
    title: input.name,
    ...(view.title ? { crumbs: [text(view.title)] } : input.machine ? { sub: `on ${text(input.machine)}` } : {}),
    hints,
    height,
    center: true,
    tokens,
    isLight: input.isLight,
  });
  if (noteRows > 0) {
    const p = inset(frame.canvas, frame.l, frame.top, width, noteRows);
    insetLines(frame.canvas, p, p.l, p.top, lines);
    frame.hintRight = scrollCountText(above, below);
  }
  let rowsBelow = 0;
  if (top <= listBottom && view.rows.length > 0 && editor?.cursor === undefined) {
    const selected = Math.min(view.rows.length - 1, input.selectedIndex);
    const rows: KitRow[] = view.rows.flatMap((row, idx) => [
      ...(row.heading === undefined ? [] : [{ header: text(row.heading), headerAsWritten: true }]),
      {
        label: text(row.label),
        ...(row.detail ? { desc: text(row.detail) } : {}),
        ...(row.right ? { right: text(row.right) } : {}),
        ...(row.color || row.isWarning ? { mark: '●', markFg: row.color ?? tokens.warning } : {}),
        muted: row.isMuted === true,
        danger: row.isDanger === true,
        selected: !editor && idx === selected,
        hitId: `page:${idx}`,
        of: `${view.title} ${row.id}`,
      },
    ]);
    const shown = drawList(frame.canvas, { rows, top, bottom: listBottom, x0: frame.l, x1: frame.r });
    rowsBelow = shown.below + (view.rowsToCome ?? 0);
    frame.hintRight = scrollCountText(shown.above, rowsBelow);
  }
  if (before.length > 0 || written.length > 0 || diff) {
    const from = scrolledBy(input, laidOut);
    const style = isPicture ? CODE_STYLE : { fg: tokens.text };
    const first = before.slice(from, from + writtenRoom);
    const roomLeft = writtenRoom - first.length;
    const fromThere = Math.max(0, from - before.length);
    const shown = [...first, ...(diff
      ? roomLeft > 0 ? diffRows(diff, fromThere, width, roomLeft, tokens, false, false) : []
      : written.slice(fromThere, fromThere + roomLeft).map((line): InsetLine => ({ text: line, style })))];
    shown.forEach((line, index) => {
      frame.canvas.put(frame.l, writtenTop + index, line.text, line.style);
      if (!view.written?.isChart) return;
      for (const { 0: shades, index: at } of line.text.matchAll(SHADED)) frame.canvas.put(frame.l + at, writtenTop + index, shades, { fg: tokens.primary });
    });
    // ↓ goes through the rows first, so what is left of them is counted before the text
    if (from > 0 || rowsBelow === 0) frame.hintRight = scrollCountText(from, longestScroll - from) || frame.hintRight;
  }
  if (searchLine) frame.canvas.put(frame.l, searchTop, searchLine.text, searchLine.style);
  // Its place is among the keys
  if (hints.length === 0) frame.hintRight = '';
  return finishModal(frame);
}
