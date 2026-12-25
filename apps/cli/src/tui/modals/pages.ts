/** Drawing a screen that is made of pages: a few sentences, a line to type in, and the rows to choose from. */
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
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
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';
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

export function buildPagesModal(input: {
  /** Of the whole screen. */
  readonly name: string;
  readonly view: PageView;
  readonly machine?: string | undefined;
  readonly selectedIndex: number;
  readonly editor: PageEditorView | undefined;
  readonly notice: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor, notice } = input;
  const frame = beginModal(input.cols, input.rows, {
    title: input.name,
    ...(view.title ? { crumbs: [sanitizeDisplayText(view.title)] } : input.machine ? { sub: `on ${sanitizeDisplayText(input.machine)}` } : {}),
    hints: editor
      ? [['⏎', editor.enter ?? 'save'],['ctrl+u', 'empty'], ['esc', 'back']]
      : [...(view.rows.length > 0 ? [['↑↓', 'move'], ['⏎', 'choose']] as const : []), ...(view.keys ?? []), ['esc', view.title ? 'back' : 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const width = Math.max(1, frame.r - frame.l + 1);
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const text = (value: string): string => sanitizeDisplayText(value);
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
  const noteRows = lines.length === 0 ? 0 : Math.min(wrapped + INSET_ROWS, Math.max(INSET_ROWS + 1, room - (editor ? 0 : listRows + 1)));
  if (noteRows > 0) {
    const p = inset(frame.canvas, frame.l, frame.top, width, noteRows);
    insetLines(frame.canvas, p, p.l, p.top, lines);
  }
  const top = frame.top + (noteRows > 0 ? noteRows + 1 : 0);
  if (top <= frame.bottom && view.rows.length > 0) {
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
    const shown = drawList(frame.canvas, { rows, top, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(shown.above, shown.below);
  }
  return finishModal(frame);
}
