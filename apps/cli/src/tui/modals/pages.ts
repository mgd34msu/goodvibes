/** Drawing a screen that is made of pages: a few sentences, a line to type in, and the rows to choose from. */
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
  /** How many rows follow that are not read yet. */
  readonly rowsToCome?: number | undefined;
  /** A long text in the place of the rows, to be scrolled through. */
  readonly text?: string | undefined;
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

export interface PageInput {
  readonly view: PageView;
  readonly editor: PageEditorView | undefined;
  readonly notice: string | undefined;
  readonly cols: number;
  readonly rows: number;
}

const LEAST_ROWS_SHOWN = 4;
/** An inset has an empty row above and below its text. */
const INSET_ROWS = 2;
const INSET_COLUMNS = 4;
const CURSOR = '▌';

function frameOptions({ view, editor, rows }: PageInput) {
  const isLong = view.text !== undefined || editor?.cursor !== undefined;
  const hints: KitHint[] = editor
    ? [['⏎', editor.enter ?? 'save'], ...(editor.cursor === undefined ? [] : [['shift+⏎', 'new line'] as KitHint]), ['ctrl+u', 'empty'], ['esc', 'back']]
    : [
        ...(view.text === undefined ? [] : [['↑↓', 'scroll'] as KitHint]),
        ...(view.rows.length > 0 ? [['↑↓', 'move'] as KitHint, ['⏎', 'choose'] as KitHint] : []),
        ...(view.keys ?? []),
        ['esc', view.title ? 'back' : 'close'],
      ];
  return { hints, height: fitModalPresetHeight(rows, isLong ? 'tall' : 'standard'), center: true };
}

/** What is written in several lines, broken to the width, with the line that is typed in among those there is room for. */
function writtenLines({ text, cursor = 0 }: PageEditorView, width: number, room: number): { readonly lines: readonly string[]; readonly above: number; readonly below: number } {
  const buffer = new ComposerBuffer();
  buffer.setValue(`${text.slice(0, cursor)}${CURSOR}${text.slice(cursor)}`, cursor);
  const { lines, cursorRow } = buffer.renderWrappedLines(width);
  const shown = Math.max(1, room);
  const above = Math.max(0, Math.min(lines.length - shown, cursorRow - Math.floor(shown / 2)));
  return { lines: lines.slice(above, above + shown), above, below: Math.max(0, lines.length - above - shown) };
}

/** What stands above the rows, and how many rows of the screen it takes. */
function noteOf(input: PageInput, width: number, room: number, tokens: TuiThemeTokens) {
  const { view, editor, notice } = input;
  const textWidth = Math.max(1, width - INSET_COLUMNS);
  const text = (value: string): string => sanitizeDisplayText(value);
  // A folder that is longer than a line is shown to its end.
  const whole = (value: string, style: InsetLine['style']): InsetLine[] => wrapAnsiLine(text(value), textWidth).map((part) => ({ text: part, style }));
  const rowsOf = (lines: readonly InsetLine[]): number => lines.reduce((sum, line) => sum + wrapLines(line.text, textWidth).length, 0);
  const told = notice ? whole(notice, noticeLine(notice, tokens).style) : [];
  let lines: InsetLine[] = [...told, ...view.lines.flatMap((line) => whole(line.text, { fg: line.isWarning ? tokens.warning : tokens.textMuted }))];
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
      lines.push(label, { text: `▏ ${tailText(typed, textWidth - 3)}${CURSOR}`, style: { fg: tokens.text } }, ...after);
    } else {
      const written = writtenLines(editor, textWidth - 2, room - INSET_ROWS - rowsOf([...told, label, ...after]));
      ({ above, below } = written);
      lines = [...told, label, ...written.lines.map((line) => ({ text: `▏ ${line}`, style: { fg: tokens.text } })), ...after];
    }
  } else if (view.search !== undefined) {
    lines.push({ text: view.search ? `Search: ${tailText(text(view.search), textWidth - 9)}${CURSOR}` : 'Type to search.', style: { fg: view.search ? tokens.text : tokens.textFaint } });
  }
  const listRows = view.text === undefined ? Math.min(view.rows.length, LEAST_ROWS_SHOWN) : LEAST_ROWS_SHOWN;
  const rows = lines.length === 0 ? 0 : Math.min(rowsOf(lines) + INSET_ROWS, Math.max(INSET_ROWS + 1, room - (editor ? 0 : listRows + 1)));
  return { lines, rows, above, below };
}

const textLines = (text: string, width: number): string[] => text.split(/\r\n?|\n/).flatMap((line) => wrapAnsiLine(stripAllAnsi(line), width));

/** How far the text of a page can be scrolled. */
export function mostPageScroll(input: PageInput): number {
  if (input.view.text === undefined) return 0;
  const { innerWidth, top, bottom } = computeModalFrameLayout(input.cols, input.rows, frameOptions(input));
  const room = Math.max(1, bottom - top + 1);
  const { rows } = noteOf(input, innerWidth, room, resolveKitTokens(undefined, undefined));
  return Math.max(0, textLines(input.view.text, innerWidth).length - (room - (rows > 0 ? rows + 1 : 0)));
}

export function buildPagesModal(input: PageInput & {
  /** Of the whole screen. */
  readonly name: string;
  readonly machine?: string | undefined;
  readonly selectedIndex: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { view, editor } = input;
  const frame = beginModal(input.cols, input.rows, {
    title: input.name,
    ...(view.title ? { crumbs: [sanitizeDisplayText(view.title)] } : input.machine ? { sub: `on ${sanitizeDisplayText(input.machine)}` } : {}),
    ...frameOptions(input),
    tokens,
    isLight: input.isLight,
  });
  const width = Math.max(1, frame.r - frame.l + 1);
  const text = (value: string): string => sanitizeDisplayText(value);
  const room = Math.max(1, frame.bottom - frame.top + 1);
  const note = noteOf(input, width, room, tokens);
  if (note.rows > 0) {
    const p = inset(frame.canvas, frame.l, frame.top, width, note.rows);
    insetLines(frame.canvas, p, p.l, p.top, note.lines);
    frame.hintRight = scrollCountText(note.above, note.below);
  }
  const top = frame.top + (note.rows > 0 ? note.rows + 1 : 0);
  if (view.text !== undefined && !editor) {
    const lines = textLines(view.text, width);
    const shown = Math.max(1, frame.bottom - top + 1);
    const from = Math.max(0, Math.min(input.selectedIndex, lines.length - shown));
    lines.slice(from, from + shown).forEach((line, index) => frame.canvas.put(frame.l, top + index, line, { fg: tokens.text }));
    frame.hintRight = scrollCountText(from, Math.max(0, lines.length - shown - from));
  } else if (top <= frame.bottom && view.rows.length > 0 && editor?.cursor === undefined) {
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
    frame.hintRight = scrollCountText(shown.above, shown.below + (view.rowsToCome ?? 0));
  }
  return finishModal(frame);
}
