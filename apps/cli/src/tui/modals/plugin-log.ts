/** Drawing a plugin's log: its last lines beside the list of plugins, and all of it on a page of its own, after what the plugin shows. */
import { DATE_LANGUAGE, pluginLogName, type PluginLog, type PluginLogLine, type PluginScreen, type PluginText } from '@goodvibes/contracts';
import { sanitizeDisplayText, stripAllAnsi, withLinesAsTheyEnded } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  computeModalFrameLayout,
  finishModal,
  fitModalPresetHeight,
  resolveKitTokens,
  scrollCountText,
  type KitHint,
  type KitInset,
  type SurfaceCanvas,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';

export interface PluginLogView {
  readonly pluginId: string;
  /** Without it, it is a plugin's. A plugin and a pack may have the same ID. */
  readonly kind?: string | undefined;
  /** Missing until it has been read. */
  log?: PluginLog | undefined;
  problem?: string | undefined;
  /** The log has the whole screen. */
  isOpen: boolean;
  /** The rows below the last one shown; new lines are followed at 0. */
  scrollBack: number;
}

interface LogRow {
  readonly text: string;
  readonly level: string;
}

const HINTS: readonly KitHint[] = [['↑↓', 'scroll'], ['esc', 'back']];
/** Of a row that is no line of the log. */
const NOTE = 'note';
const TITLE = 'title';

function writtenAt(timestamp: number): string {
  const at = new Date(timestamp);
  const time = at.toTimeString().slice(0, 8);
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString(DATE_LANGUAGE)} ${time}`;
}

/** Changes with everything of a log that is drawn. */
export function pluginLogKey({ pluginId, kind, isOpen, scrollBack, problem, log }: PluginLogView): string {
  return `${pluginLogName(pluginId, kind)}:${isOpen}:${scrollBack}:${problem ?? ''}:${log ? `${log.dropped}:${log.lines.length}:${log.lines.at(-1)?.timestamp ?? ''}` : ''}`;
}

export function logRowsOf(lines: readonly PluginLogLine[], width: number): LogRow[] {
  return lines.flatMap(({ level, message, timestamp }) =>
    stripAllAnsi(`${writtenAt(timestamp)} ${level} ${withLinesAsTheyEnded(message)}`)
      .split('\n')
      .flatMap((line) => wrapAnsiLine(line, width))
      .map((text) => ({ text, level })));
}

/** A log is drawn again at each key, and may be thousands of rows. */
const drawn = new WeakMap<PluginLog, { readonly width: number; readonly rows: readonly LogRow[] }>();

function rowsOf({ log, problem }: PluginLogView, width: number): readonly LogRow[] {
  if (problem !== undefined) return wrapAnsiLine(sanitizeDisplayText(problem), width).map((text) => ({ text, level: 'warn' }));
  if (!log) return [];
  const known = drawn.get(log);
  if (known?.width === width) return known.rows;
  const note = log.dropped > 0
    ? `${log.dropped === 1 ? '1 older line is' : `${log.dropped} older lines are`} not kept.`
    : log.lines.length === 0
      ? 'Nothing has been written yet.'
      : undefined;
  const rows = [
    ...(note ? wrapAnsiLine(note, width).map((text) => ({ text, level: NOTE })) : []),
    ...logRowsOf(log.lines, width),
  ];
  drawn.set(log, { width, rows });
  return rows;
}

/** The lines and widgets of a plugin, wrapped, as they were drawn last. */
let drawnTexts: { readonly screen: PluginScreen; readonly name: string; readonly width: number; readonly rows: readonly LogRow[] } | undefined;

/** All lines and widgets the plugin with this log shows under the chat, whole. A pack shows none. */
export function textsOf({ lines, widgets }: PluginScreen, logName: string): readonly PluginText[] {
  return [...lines, ...widgets].filter(({ pluginId }) => pluginId === logName);
}

/** Everything on the page: what the plugin shows, and then its log. */
function pageRowsOf(view: PluginLogView, screen: PluginScreen, width: number): readonly LogRow[] {
  const name = pluginLogName(view.pluginId, view.kind);
  if (drawnTexts?.screen !== screen || drawnTexts.name !== name || drawnTexts.width !== width) {
    const rows = textsOf(screen, name).flatMap(({ key, text }) =>
      stripAllAnsi(`${key}: ${withLinesAsTheyEnded(text)}`)
        .split('\n')
        .flatMap((line) => wrapAnsiLine(line, width))
        .map((row) => ({ text: row, level: 'info' })));
    drawnTexts = {
      screen,
      name,
      width,
      rows: rows.length === 0 ? [] : [{ text: 'It shows', level: TITLE }, ...rows, { text: '', level: NOTE }, { text: 'Log', level: TITLE }],
    };
  }
  return [...drawnTexts.rows, ...rowsOf(view, width)];
}

function putRow(canvas: SurfaceCanvas, x: number, y: number, { text, level }: LogRow, bg?: string): void {
  const { tokens } = canvas;
  const fg = level === 'error'
    ? tokens.error
    : level === 'warn'
      ? tokens.warning
      : level === TITLE ? tokens.text : level === NOTE || level === 'debug' ? tokens.textFaint : tokens.textMuted;
  canvas.put(x, y, text, { fg, bold: level === TITLE, ...(bg ? { bg } : {}) });
}

/** The end of the log, in what is left of a box from `top` on. */
export function drawLogEnd(canvas: SurfaceCanvas, box: KitInset, top: number, view: PluginLogView): void {
  const room = box.bottom - top;
  if (room < 1) return;
  const rows = rowsOf(view, box.r - box.l + 1).slice(-room);
  if (rows.length === 0) return;
  canvas.put(box.l, top, 'Log', { fg: canvas.tokens.text, bg: box.bg, bold: true });
  rows.forEach((row, index) => putRow(canvas, box.l, top + 1 + index, row, box.bg));
}

export function measureLogPage(cols: number, rows: number): { readonly width: number; readonly room: number } {
  const { innerWidth, bodyHeight } = computeModalFrameLayout(cols, rows, {
    hints: HINTS,
    height: fitModalPresetHeight(rows, 'workspace'),
    center: true,
  });
  return { width: Math.max(1, innerWidth), room: Math.max(1, bodyHeight) };
}

/** How far the page can be scrolled back. */
export function longestScrollBack(view: PluginLogView, screen: PluginScreen, cols: number, rows: number): number {
  const { width, room } = measureLogPage(cols, rows);
  return Math.max(0, pageRowsOf(view, screen, width).length - room);
}

export function buildPluginLogPage(input: {
  readonly view: PluginLogView;
  readonly screen: PluginScreen;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const { view, screen, cols, rows } = input;
  const frame = beginModal(cols, rows, {
    title: 'Plugins',
    crumbs: [sanitizeDisplayText(view.pluginId), 'Log'],
    hints: HINTS,
    height: fitModalPresetHeight(rows, 'workspace'),
    center: true,
    tokens: resolveKitTokens(input.tokens, input.isLight),
    isLight: input.isLight,
  });
  const { width, room } = measureLogPage(cols, rows);
  const all = pageRowsOf(view, screen, width);
  const below = Math.min(view.scrollBack, Math.max(0, all.length - room));
  const end = all.length - below;
  const above = Math.max(0, end - room);
  all.slice(above, end).forEach((row, index) => putRow(frame.canvas, frame.l, frame.top + index, row));
  frame.hintRight = scrollCountText(above, below);
  return finishModal(frame);
}
