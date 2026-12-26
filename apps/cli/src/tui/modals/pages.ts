/** Drawing a screen that is made of pages: a few sentences, something to type in, the rows to choose from, and a longer text under them. */
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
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
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';
import { textRows } from './layout.ts';
import { noticeLine } from './notice.ts';

export interface PageLine {
  readonly text: string;
  readonly isWarning?: boolean | undefined;
}

export interface PageRow {
  readonly id: string;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly right?: string | undefined;
  readonly isMuted?: boolean | undefined;
  readonly isDanger?: boolean | undefined;
}

export interface PageView {
  /** Empty on the first page of a list. */
  readonly title: string;
  readonly lines: readonly PageLine[];
  readonly rows: readonly PageRow[];
  /** What was written by someone, whole and with its lines. It scrolls when it is longer than the page. */
  readonly written?: { readonly text: string } | undefined;
  /** What typing looks for; missing where there is nothing to search. */
  readonly search?: string | undefined;
  readonly keys?: ReadonlyArray<readonly [string, string]> | undefined;
  /** How many rows follow that are not read yet. */
  readonly rowsToCome?: number | undefined;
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
  readonly problem?: string | undefined;
}

const LEAST_ROWS_SHOWN = 4;
/** An inset has an empty row above and below its text. */
const INSET_ROWS = 2;
const INSET_COLUMNS = 4;
const LEAST_WRITTEN_ROWS = 3;
const CURSOR = '▌';

export interface PageToMeasure {
  readonly view: PageView;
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
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

const text = (value: string): string => sanitizeDisplayText(value);

function hintsOf({ view, editor }: PageToMeasure): KitHint[] {
  if (editor) {
    return [['⏎', editor.enter ?? 'save'], ...(editor.cursor === undefined ? [] : [['shift+⏎', 'new line']] as const), ['ctrl+u', 'empty'], ['esc', 'back']];
  }
  return [
    ...(view.rows.length > 0 ? [['↑↓', 'move'], ['⏎', 'choose']] as const : []),
    ...(view.written ? [[view.rows.length > 0 ? 'PgUp/PgDn' : '↑↓', 'scroll']] as const : []),
    ...(view.keys ?? []),
    ['esc', view.title ? 'back' : 'close'],
  ];
}

/** What is written in several lines, broken to the width, with the line that is typed in among those there is room for. */
function linesInWork({ text: written, cursor = 0 }: PageEditorView, width: number, room: number): { readonly lines: readonly string[]; readonly above: number; readonly below: number } {
  const buffer = new ComposerBuffer();
  buffer.setValue(`${written.slice(0, cursor)}${CURSOR}${written.slice(cursor)}`, cursor);
  const { lines, cursorRow } = buffer.renderWrappedLines(width);
  const shown = Math.max(1, room);
  const above = Math.max(0, Math.min(lines.length - shown, cursorRow - Math.floor(shown / 2)));
  return { lines: lines.slice(above, above + shown), above, below: Math.max(0, lines.length - above - shown) };
}

/** What stands above the rows, and where everything of a page goes. */
function layOut(page: PageToMeasure, tokens: TuiThemeTokens) {
  const { view, editor, notice } = page;
  const hints = hintsOf(page);
  const isWriting = editor?.cursor !== undefined;
  const height = fitModalPresetHeight(page.rows, isWriting || view.written ? 'tall' : 'standard');
  const frame = computeModalFrameLayout(page.cols, page.rows, { hints, height, center: true });
  const width = Math.max(1, frame.r - frame.l + 1);
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const room = Math.max(1, frame.bottom - frame.top + 1);
  // A folder that is longer than a line is shown to its end.
  const whole = (value: string, style: InsetLine['style']): InsetLine[] => wrapAnsiLine(text(value), textWidth).map((part) => ({ text: part, style }));
  const rowsOf = (lines: readonly InsetLine[]): number => lines.reduce((sum, line) => sum + wrapLines(line.text, textWidth).length, 0);
  const told = notice ? whole(notice, noticeLine(notice, tokens).style) : [];
  const lines: InsetLine[] = [...told, ...(isWriting ? [] : view.lines.flatMap((line) => whole(line.text, { fg: line.isWarning ? tokens.warning : tokens.textMuted })))];
  let inWork: ReturnType<typeof linesInWork> | undefined;
  if (editor) {
    const label: InsetLine = { text: text(editor.label), style: { fg: tokens.text, bold: true } };
    const after: InsetLine[] = [
      ...(editor.problem ? [{ text: text(editor.problem), style: { fg: tokens.warning } }] : []),
      ...(editor.help ? [{ text: text(editor.help), style: { fg: tokens.textFaint } }] : []),
    ];
    const typed = editor.isHidden ? '•'.repeat(editor.text.length) : editor.text;
    if (isWriting) inWork = linesInWork(editor, textWidth - 2, room - INSET_ROWS - rowsOf([...told, label, ...after]));
    const written = inWork?.lines ?? [`${tailText(typed, textWidth - 3)}${CURSOR}`];
    lines.push(label, ...written.map((line) => ({ text: `▏ ${line}`, style: { fg: tokens.text } })), ...after);
  } else if (view.search !== undefined) {
    lines.push({ text: view.search ? `Search: ${tailText(text(view.search), textWidth - 9)}${CURSOR}` : 'Type to search.', style: { fg: view.search ? tokens.text : tokens.textFaint } });
  }

  const listRows = Math.min(view.rows.length, LEAST_ROWS_SHOWN);
  const below = view.written ? LEAST_WRITTEN_ROWS + 1 : 0;
  const roomForLines = isWriting ? room : room - below - (editor ? 0 : listRows + 1);
  const noteRows = lines.length === 0 ? 0 : Math.min(rowsOf(lines) + INSET_ROWS, Math.max(INSET_ROWS + 1, roomForLines));
  const top = frame.top + (noteRows > 0 ? noteRows + 1 : 0);
  const listBottom = view.written ? Math.min(top + view.rows.length - 1, frame.bottom - below) : frame.bottom;
  const writtenTop = view.rows.length > 0 ? listBottom + 2 : top;
  const written = view.written ? textRows(view.written, view.written.text, width) : [];
  const writtenRoom = Math.max(1, frame.bottom - writtenTop + 1);
  return { hints, height, width, lines, inWork, noteRows, top, listBottom, written, writtenTop, writtenRoom, longestScroll: Math.max(0, written.length - writtenRoom) };
}

/** How far the longer text of a page can be scrolled. */
export const longestPageScroll = (page: PageToMeasure): number => layOut(page, resolveKitTokens()).longestScroll;

export function buildPagesModal(input: PageToDraw): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor } = input;
  const { hints, height, width, lines, inWork, noteRows, top, listBottom, written, writtenTop, writtenRoom, longestScroll } = layOut(input, tokens);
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
  }
  if (inWork) {
    frame.hintRight = scrollCountText(inWork.above, inWork.below);
    return finishModal(frame);
  }
  if (top <= listBottom && view.rows.length > 0) {
    const selected = Math.min(view.rows.length - 1, input.selectedIndex);
    const rows: KitRow[] = view.rows.map((row, idx) => ({
      label: text(row.label),
      ...(row.detail ? { desc: text(row.detail) } : {}),
      ...(row.right ? { right: text(row.right) } : {}),
      muted: row.isMuted === true,
      danger: row.isDanger === true,
      selected: !editor && idx === selected,
      hitId: `page:${idx}`,
    }));
    const shown = drawList(frame.canvas, { rows, top, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(shown.above, shown.below + (view.rowsToCome ?? 0));
  }
  if (view.written) {
    const from = Math.min(input.scroll ?? 0, longestScroll);
    written.slice(from, from + writtenRoom).forEach((line, index) => frame.canvas.put(frame.l, writtenTop + index, line, { fg: tokens.text }));
    frame.hintRight = scrollCountText(from, longestScroll - from);
  }
  return finishModal(frame);
}
