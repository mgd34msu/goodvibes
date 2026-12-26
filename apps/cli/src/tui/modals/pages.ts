/** Drawing a screen that is made of pages: a few sentences, a line to type in, the rows to choose from, and a longer text under them. */
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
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
}

export interface PageEditorView {
  readonly label: string;
  readonly help?: string | undefined;
  readonly isHidden: boolean;
  /** What Enter does with it, when that is not to save it. */
  readonly enter?: string | undefined;
  readonly text: string;
  readonly problem?: string | undefined;
}

const LEAST_ROWS_SHOWN = 4;
/** An inset has an empty row above and below its text. */
const INSET_ROWS = 2;
const INSET_COLUMNS = 4;
const LEAST_WRITTEN_ROWS = 3;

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
  if (editor) return [['⏎', editor.enter ?? 'save'], ['ctrl+u', 'empty'], ['esc', 'back']];
  return [
    ...(view.rows.length > 0 ? [['↑↓', 'move'], ['⏎', 'choose']] as const : []),
    ...(view.written ? [['PgUp/PgDn', 'scroll']] as const : []),
    ...(view.keys ?? []),
    ['esc', view.title ? 'back' : 'close'],
  ];
}

/** What stands above the rows, and where everything of a page goes. */
function layOut(page: PageToMeasure, tokens: TuiThemeTokens) {
  const { view, editor, notice } = page;
  const hints = hintsOf(page);
  const height = fitModalPresetHeight(page.rows, 'standard');
  const frame = computeModalFrameLayout(page.cols, page.rows, { hints, height, center: true });
  const width = Math.max(1, frame.r - frame.l + 1);
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const typed = (value: string, isHidden: boolean): string => (isHidden ? '•'.repeat(value.length) : text(value));
  // A folder that is longer than a line is shown to its end.
  const whole = (value: string, style: InsetLine['style']): InsetLine[] => wrapAnsiLine(text(value), textWidth).map((part) => ({ text: part, style }));
  const lines: InsetLine[] = [
    ...(notice ? whole(notice, noticeLine(notice, tokens).style) : []),
    ...view.lines.flatMap((line) => whole(line.text, { fg: line.isWarning ? tokens.warning : tokens.textMuted })),
    ...(editor
      ? [
          { text: text(editor.label), style: { fg: tokens.text, bold: true } },
          { text: `▏ ${tailText(typed(editor.text, editor.isHidden), textWidth - 3)}▌`, style: { fg: tokens.text } },
          ...(editor.problem ? [{ text: text(editor.problem), style: { fg: tokens.warning } }] : []),
          ...(editor.help ? [{ text: text(editor.help), style: { fg: tokens.textFaint } }] : []),
        ]
      : view.search === undefined
        ? []
        : [{ text: view.search ? `Search: ${tailText(text(view.search), textWidth - 9)}▌` : 'Type to search.', style: { fg: view.search ? tokens.text : tokens.textFaint } }]),
  ];

  const room = Math.max(1, frame.bottom - frame.top + 1);
  const wrapped = lines.reduce((sum, line) => sum + wrapLines(line.text, textWidth).length, 0);
  const listRows = Math.min(view.rows.length, LEAST_ROWS_SHOWN);
  const below = view.written ? LEAST_WRITTEN_ROWS + 1 : 0;
  const noteRows = lines.length === 0 ? 0 : Math.min(wrapped + INSET_ROWS, Math.max(INSET_ROWS + 1, room - below - (editor ? 0 : listRows + 1)));
  const top = frame.top + (noteRows > 0 ? noteRows + 1 : 0);
  const listBottom = view.written ? Math.min(top + view.rows.length - 1, frame.bottom - below) : frame.bottom;
  const writtenTop = view.rows.length > 0 ? listBottom + 2 : top;
  const written = view.written ? textRows(view.written, view.written.text, width) : [];
  const writtenRoom = Math.max(1, frame.bottom - writtenTop + 1);
  return { hints, height, width, lines, noteRows, top, listBottom, written, writtenTop, writtenRoom, longestScroll: Math.max(0, written.length - writtenRoom) };
}

/** How far the longer text of a page can be scrolled. */
export const longestPageScroll = (page: PageToMeasure): number => layOut(page, resolveKitTokens()).longestScroll;

export function buildPagesModal(input: PageToDraw): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor } = input;
  const { hints, height, width, lines, noteRows, top, listBottom, written, writtenTop, writtenRoom, longestScroll } = layOut(input, tokens);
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
    frame.hintRight = scrollCountText(shown.above, shown.below);
  }
  if (view.written) {
    const from = Math.min(input.scroll ?? 0, longestScroll);
    written.slice(from, from + writtenRoom).forEach((line, index) => frame.canvas.put(frame.l, writtenTop + index, line, { fg: tokens.text }));
    frame.hintRight = scrollCountText(from, longestScroll - from);
  }
  return finishModal(frame);
}
