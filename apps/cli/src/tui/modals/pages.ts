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
  /** Stands above it, over this row and those that follow without one. */
  readonly heading?: string | undefined;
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
  /** How many rows follow that are not read yet. */
  readonly rowsToCome?: number | undefined;
  /**
   * What was written by someone, whole and with its lines. It scrolls when it is longer than the page.
   * `picture` is the same as a code to scan, made of characters; it is drawn instead where there is room for it.
   */
  readonly written?: { readonly text: string; readonly picture?: string | undefined } | undefined;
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
  readonly problem?: string | undefined;
}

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

const LEAST_ROWS_SHOWN = 4;
const LEAST_WRITTEN_ROWS = 3;
/** An inset has an empty row above and below its text. */
const INSET_ROWS = 2;
const INSET_COLUMNS = 4;
const CURSOR = '▌';
/** Many phones read a code only when it is dark on light, whatever the colors of the terminal are. */
const CODE_STYLE = { fg: '#000000', bg: '#ffffff' } as const;

const text = (value: string): string => sanitizeDisplayText(value);

function hintsOf({ view, editor }: PageToMeasure): KitHint[] {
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
    ...(hasRows ? [['↑↓', 'move'], ['⏎', 'choose']] as const : []),
    ...(view.written ? [[hasRows ? 'PgUp/PgDn' : '↑↓', 'scroll']] as const : []),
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

/** What stands above the rows, and where everything of a page goes. The window grows for a code to scan that needs more room. */
function layOut(page: PageToMeasure, tokens: TuiThemeTokens) {
  const isLong = page.view.written !== undefined || page.editor?.cursor !== undefined;
  const usual = layOutIn(page, tokens, fitModalPresetHeight(page.rows, isLong ? 'tall' : 'standard'));
  if (usual.isPicture || usual.pictureRows === 0) return usual;
  const taller = layOutIn(page, tokens, usual.height + usual.pictureRows - usual.writtenRoom);
  return taller.isPicture ? taller : layOutIn(page, tokens, usual.height, true);
}

function layOutIn(page: PageToMeasure, tokens: TuiThemeTokens, height: number, isTooSmall = false) {
  const { view, editor, notice } = page;
  const hints = hintsOf(page);
  const frame = computeModalFrameLayout(page.cols, page.rows, { hints, height, center: true });
  const width = Math.max(1, frame.r - frame.l + 1);
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const room = Math.max(1, frame.bottom - frame.top + 1);
  // A folder that is longer than a line is shown to its end.
  const whole = (value: string, style: InsetLine['style']): InsetLine[] => wrapAnsiLine(text(value), textWidth).map((part) => ({ text: part, style }));
  const rowsOf = (lines: readonly InsetLine[]): number => lines.reduce((sum, line) => sum + wrapLines(line.text, textWidth).length, 0);

  const told = notice ? whole(notice, noticeLine(notice, tokens).style) : [];
  let lines: InsetLine[] = [
    ...told,
    ...view.lines.flatMap((line) => whole(line.text, { fg: line.isWarning ? tokens.warning : tokens.textMuted })),
    ...(isTooSmall ? whole('The code to scan needs a larger window.', { fg: tokens.warning }) : []),
  ];
  let above = 0;
  let below = 0;
  if (editor) {
    const label = { text: text(editor.label), style: { fg: tokens.text, bold: true } };
    const after = [
      ...(editor.problem ? [{ text: text(editor.problem), style: { fg: tokens.warning } }] : []),
      ...(editor.help ? [{ text: text(editor.help), style: { fg: tokens.textFaint } }] : []),
    ];
    if (editor.cursor === undefined) {
      const typed = editor.isHidden ? '•'.repeat(editor.text.length) : stripAllAnsi(editor.text);
      lines.push(label, { text: `▏ ${tailText(typed, textWidth - 3)}${CURSOR}`, style: { fg: tokens.text } }, ...after);
    } else {
      const typed = typedLines(editor, textWidth - 2, room - INSET_ROWS - rowsOf([...told, label, ...after]));
      ({ above, below } = typed);
      lines = [...told, label, ...typed.lines.map((line) => ({ text: `▏ ${line}`, style: { fg: tokens.text } })), ...after];
    }
  } else if (view.search !== undefined) {
    lines.push({ text: view.search ? `Search: ${tailText(text(view.search), textWidth - 9)}${CURSOR}` : 'Type to search.', style: { fg: view.search ? tokens.text : tokens.textFaint } });
  }

  const writtenRows = view.written && !editor ? LEAST_WRITTEN_ROWS + 1 : 0;
  const allRows = view.rows.reduce((sum, { heading }) => sum + (heading === undefined ? 1 : 2), 0);
  const listRows = Math.min(allRows, LEAST_ROWS_SHOWN);
  const noteRows = lines.length === 0 ? 0 : Math.min(rowsOf(lines) + INSET_ROWS, Math.max(INSET_ROWS + 1, room - writtenRows - (editor ? 0 : listRows + 1)));
  const top = frame.top + (noteRows > 0 ? noteRows + 1 : 0);
  const listBottom = writtenRows > 0 ? Math.min(top + allRows - 1, frame.bottom - writtenRows) : frame.bottom;
  const writtenTop = view.rows.length > 0 ? listBottom + 2 : top;
  const writtenRoom = Math.max(1, frame.bottom - writtenTop + 1);
  const picture = editor || !view.written?.picture ? [] : stripAllAnsi(view.written.picture).split('\n');
  const isPicture = picture.length > 0 && picture.length <= writtenRoom && picture.every((line) => line.length <= width);
  const written = isPicture ? picture : view.written && !editor ? textRows(view.written, view.written.text, width) : [];
  return {
    hints, height, width, lines, above, below, noteRows, top, listBottom, written, isPicture, pictureRows: picture.length, writtenTop, writtenRoom,
    longestScroll: Math.max(0, written.length - writtenRoom),
  };
}

/** How far the longer text of a page can be scrolled. */
export const longestPageScroll = (page: PageToMeasure): number => layOut(page, resolveKitTokens()).longestScroll;

export function buildPagesModal(input: PageToDraw): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor } = input;
  const { hints, height, width, lines, above, below, noteRows, top, listBottom, written, isPicture, writtenTop, writtenRoom, longestScroll } = layOut(input, tokens);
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
  if (top <= listBottom && view.rows.length > 0 && editor?.cursor === undefined) {
    const selected = Math.min(view.rows.length - 1, input.selectedIndex);
    const rows: KitRow[] = view.rows.flatMap((row, idx) => [
      ...(row.heading === undefined ? [] : [{ header: text(row.heading), headerAsWritten: true }]),
      {
        label: text(row.label),
        ...(row.detail ? { desc: text(row.detail) } : {}),
        ...(row.right ? { right: text(row.right) } : {}),
        muted: row.isMuted === true,
        danger: row.isDanger === true,
        selected: !editor && idx === selected,
        hitId: `page:${idx}`,
        of: `${view.title} ${row.id}`,
      },
    ]);
    const shown = drawList(frame.canvas, { rows, top, bottom: listBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(shown.above, shown.below + (view.rowsToCome ?? 0));
  }
  if (written.length > 0) {
    const from = Math.min(input.scroll ?? 0, longestScroll);
    const style = isPicture ? CODE_STYLE : { fg: tokens.text };
    written.slice(from, from + writtenRoom).forEach((line, index) => frame.canvas.put(frame.l, writtenTop + index, line, style));
    frame.hintRight = scrollCountText(from, longestScroll - from);
  }
  return finishModal(frame);
}
