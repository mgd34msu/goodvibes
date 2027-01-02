import { stripAllAnsi } from './ansi-sanitize.ts';
import { appendZeroWidthCluster, clampTerminalDimension, createEmptyCell, sanitizeCellChar, type Cell, type Line, type SurfaceLayer } from './cell-grid.ts';
import { DEFAULT_DARK_TOKENS, DEFAULT_LIGHT_TOKENS, type TuiThemeTokens } from './themes.ts';
import { getDisplayWidth, graphemeDisplayWidth, segmentCells, segmentGraphemes, truncateDisplay } from './width.ts';

/**
 * How windows of the terminal app are drawn:
 *
 * - Modal geometry: 86% of terminal width (max 124 cols), top at 8% height; below 90 cols full width - 2.
 * - Soft caps: `▄` top cap in horizontal `brand -> brandEnd` RGB gradient (or warning/danger),
 *   `▀` bottom cap in `backgroundPanel`. Zero box-drawing frames.
 * - 4 cols inner horizontal padding, 2 cols row-marker / selection-gradient inset.
 * - Selected list rows painted with horizontal `brand -> brandEnd` RGB gradient bar and
 *   `selectedListItemText` bold ink (or `error` fill for danger rows).
 * - Two-column split layouts with elevated `inset(...)` (`backgroundElement`) detail/help panes.
 * - Live `▏` search row, `✦` lowercase section headers, bold keycap hint chips, and hit targets.
 */

export interface SurfaceHitTarget {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly keys?: readonly string[] | undefined;
  readonly onClick?: (() => void) | undefined;
  /** What stands there, for telling whether it is still the same. */
  readonly what?: string | undefined;
  readonly isSelected?: boolean | undefined;
}

export interface KitStyle {
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strikethrough?: boolean | undefined;
  readonly dim?: boolean | undefined;
}

export type KitHint = readonly [key: string, action: string];

export interface KitSpan {
  readonly text: string;
  readonly fg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly strikethrough?: boolean | undefined;
}

export interface TypedText {
  readonly text: string;
  readonly cursor: number;
}

export interface KitRow {
  /** Empty for a gap. */
  readonly header?: string | undefined;
  readonly headerAsWritten?: boolean | undefined;
  readonly headerRight?: string | undefined;
  readonly label?: string | undefined;
  readonly spans?: readonly KitSpan[] | undefined;
  readonly desc?: string | undefined;
  readonly sub?: string | undefined;
  readonly right?: string | undefined;
  /** What is typed in at the right, in place of `right`, and where its cursor stands. */
  readonly typed?: TypedText | undefined;
  readonly rightFg?: string | undefined;
  readonly mark?: string | undefined;
  readonly markFg?: string | undefined;
  readonly selected?: boolean | undefined;
  readonly current?: boolean | undefined;
  readonly danger?: boolean | undefined;
  readonly labelFg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly muted?: boolean | undefined;
  readonly hitId?: string | undefined;
  /** Which entry it is, where the label doesn't tell. */
  readonly of?: string | undefined;
}

/** Not the text beside the label: that may change while the row stays the same. */
const whatStandsIn = ({ of, label, spans }: KitRow): string | undefined => of ?? label ?? spans?.map(({ text }) => text).join('');

export const NARROW_MODAL_BREAKPOINT = 90;
const MAX_MODAL_WIDTH = 124;
export const MODAL_PAD_X = 4;
export const MODAL_MARK_INSET = 2;
export const INSET_PAD_X = 2;
const HINT_GAP = 3;
const HINT_RIGHT_RESERVE = 14;
/** With fewer rows than these, a window has no room for empty ones. */
const LOW_SCREEN_ROWS = 14;

function parseHex(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return [128, 128, 128];
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return [128, 128, 128];
  return [r, g, b];
}

function toHex(r: number, g: number, b: number): string {
  const clamp = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

export function mixHex(from: string, to: string, t: number): string {
  const f = Math.max(0, Math.min(1, t));
  const [r1, g1, b1] = parseHex(from);
  const [r2, g2, b2] = parseHex(to);
  return toHex(r1 + (r2 - r1) * f, g1 + (g2 - g1) * f, b1 + (b2 - b1) * f);
}

/** How bright a color is to the eye, from 0 to 1. */
function brightness(hex: string): number {
  const [r, g, b] = parseHex(hex).map((part) => {
    const share = part / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** A color that isn't one of the theme, darker or lighter where a word in it could hardly be read on this background. */
export function readableOn(background: string, color: string): string {
  const behind = brightness(background);
  const towards = behind > 0.2 ? '#000000' : '#ffffff';
  let shown = color;
  for (let step = 1; step <= 10; step += 1) {
    const own = brightness(shown);
    if ((Math.max(own, behind) + 0.05) / (Math.min(own, behind) + 0.05) >= 4.5) break;
    shown = mixHex(color, towards, step / 10);
  }
  return shown;
}

export function gradientAt(from: string, to: string, k: number, n: number): string {
  return mixHex(from, to, n > 1 ? k / (n - 1) : 0);
}

export function resolveKitTokens(tokens?: TuiThemeTokens | undefined, isLight?: boolean | undefined): TuiThemeTokens {
  return tokens ?? (isLight ? DEFAULT_LIGHT_TOKENS : DEFAULT_DARK_TOKENS);
}

/** Sanitize single-line canvas text while preserving leading, trailing, and consecutive spaces. */
function sanitizeCanvasText(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ');
}

export function clipText(text: string, width: number): string {
  if (width <= 0) return '';
  return truncateDisplay(sanitizeCanvasText(text), width);
}

export function tailText(text: string, width: number): string {
  if (width <= 0) return '';
  const safe = sanitizeCanvasText(text);
  const clusters = segmentGraphemes(safe);
  let used = 0;
  let start = clusters.length;
  for (let i = clusters.length - 1; i >= 0; i -= 1) {
    const w = graphemeDisplayWidth(clusters[i]!);
    if (used + w > width) break;
    used += w;
    start = i;
  }
  return clusters.slice(start).join('');
}

/** A line that is typed in, with its cursor at `cursor`: as much around it as there is room for, with `…` where more follows. */
export function typedText(typed: string, width: number, cursor = typed.length, mark = '▌'): string {
  const before = sanitizeCanvasText(typed.slice(0, cursor));
  const after = sanitizeCanvasText(typed.slice(cursor));
  const room = Math.max(1, width - getDisplayWidth(mark));
  const needed = getDisplayWidth(before);
  if (needed + getDisplayWidth(after) <= room) return `${before}${mark}${after}`;
  const shownAfter = clipText(after, Math.max(Math.floor(room / 3), room - needed));
  const left = room - getDisplayWidth(shownAfter);
  return `${needed <= left ? before : `…${tailText(before, left - 1)}`}${mark}${shownAfter}`;
}

export function wrapLines(text: string, width: number): string[] {
  if (width <= 0) return [];
  const safe = stripAllAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  if (!safe) return [''];
  const out: string[] = [];
  for (const para of safe.split('\n')) {
    if (!para.trim()) {
      out.push('');
      continue;
    }
    if (getDisplayWidth(para) <= width) {
      out.push(para);
      continue;
    }
    const leadMatch = /^([ ]+)/.exec(para);
    const rawLead = leadMatch ? leadMatch[1]! : '';
    const lead = rawLead.length < width ? rawLead : ' '.repeat(Math.max(0, width - 1));
    const rest = para.slice(rawLead.length);
    const words = rest.split(/\s+/);
    let line = lead;
    let used = lead.length;
    let hasWordOnLine = false;
    const breakLine = (): void => {
      out.push(line);
      line = '';
      used = 0;
    };
    for (const word of words) {
      if (!word) continue;
      const wide = getDisplayWidth(word);
      const gap = hasWordOnLine ? 1 : 0;
      if (used + gap + wide <= width) {
        line += `${' '.repeat(gap)}${word}`;
        used += gap + wide;
      } else {
        if (hasWordOnLine || (used > 0 && wide <= width)) breakLine();
        // A path or an address that is wider than a line goes on in the next one, so that it can be read whole.
        for (const cluster of wide <= width ? [word] : segmentGraphemes(word)) {
          const columns = wide <= width ? wide : graphemeDisplayWidth(cluster);
          if (used > 0 && used + columns > width) breakLine();
          line += cluster;
          used += columns;
        }
      }
      hasWordOnLine = true;
    }
    if (hasWordOnLine) out.push(line);
  }
  return out.length > 0 ? out : [''];
}

/** As much of a text as `count` lines hold; the last one says when it goes on. */
export function firstLines(text: string, width: number, count: number): string[] {
  if (count < 1) return [];
  const lines = wrapLines(text, width);
  return lines.length > count ? [...lines.slice(0, count - 1), clipText(lines.slice(count - 1).join(' '), width)] : lines;
}

export function scrollCountText(above: number, below: number): string {
  if (above > 0 && below > 0) return `${above} ↑ · ${below} ↓`;
  if (below > 0) return `${below} more ↓`;
  if (above > 0) return `${above} more ↑`;
  return '';
}

export class SurfaceCanvas {
  readonly hitTargets: SurfaceHitTarget[] = [];
  readonly lines: Line[];
  readonly width: number;
  readonly height: number;
  compact = false;

  constructor(
    width: number,
    height: number,
    readonly tokens: TuiThemeTokens,
  ) {
    this.width = clampTerminalDimension(width, 0, 4096, 0);
    this.height = clampTerminalDimension(height, 0, 4096, 0);
    this.lines = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, () => ({ ...createEmptyCell(), chrome: true })),
    );
  }

  cell(x: number, y: number): Cell | undefined {
    return this.lines[y]?.[x];
  }

  fill(x: number, y: number, w: number, h: number, bg: string): void {
    const xStart = Math.max(0, x);
    const xEnd = Math.min(this.width, x + w);
    if (xStart >= xEnd) return;
    for (let dy = 0; dy < h; dy += 1) {
      const row = this.lines[y + dy];
      if (!row) continue;
      // Clear orphan left half of a wide glyph split at xStart
      if (row[xStart]?.char === '' && xStart > 0) {
        const left = row[xStart - 1];
        if (left && left.char !== '' && getDisplayWidth(left.char) > 1) {
          row[xStart - 1] = { ...left, char: ' ' };
        }
      }
      // Clear orphan right continuation of a wide glyph split at xEnd - 1
      if (xEnd < this.width && row[xEnd]?.char === '') {
        row[xEnd] = { ...row[xEnd]!, char: ' ' };
      }
      for (let cx = xStart; cx < xEnd; cx += 1) {
        row[cx] = { ...createEmptyCell(), char: ' ', bg, chrome: true };
      }
    }
  }

  /** Fills what is chosen. */
  tint(x: number, y: number, w: number, bg: string): void {
    const row = this.lines[y];
    if (!row) return;
    for (let dx = 0; dx < w; dx += 1) {
      const cx = x + dx;
      const c = row[cx];
      if (c) row[cx] = { ...c, bg, chosen: true };
    }
  }

  /** Fills what is chosen, from one color to the other. */
  grad(x: number, y: number, w: number, from: string, to: string): void {
    const row = this.lines[y];
    if (!row) return;
    for (let dx = 0; dx < w; dx += 1) {
      const cx = x + dx;
      const c = row[cx];
      if (c) row[cx] = { ...c, bg: gradientAt(from, to, dx, w), chosen: true };
    }
  }

  put(x: number, y: number, text: string, style: KitStyle = {}): number {
    const row = this.lines[y];
    if (!row) return x;
    let cx = x;
    const safe = sanitizeCanvasText(text);
    const clearOrphanWideAt = (col: number): void => {
      if (col < 0 || col >= this.width) return;
      const existing = row[col];
      if (!existing) return;
      if (existing.char === '' && col > 0) {
        const left = row[col - 1];
        if (left && left.char !== '' && getDisplayWidth(left.char) > 1) {
          row[col - 1] = { ...left, char: ' ' };
        }
      } else if (existing.char !== '' && getDisplayWidth(existing.char) > 1 && col + 1 < this.width) {
        const right = row[col + 1];
        if (right && right.char === '') {
          row[col + 1] = { ...right, char: ' ' };
        }
      }
    };
    for (const cluster of segmentCells(safe)) {
      const rawW = graphemeDisplayWidth(cluster);
      if (rawW <= 0) {
        const attachX = cx - 1;
        if (attachX >= 0 && attachX < this.width) {
          const prevCell = row[attachX];
          if (prevCell && prevCell.char !== '') {
            const attached = appendZeroWidthCluster(prevCell.char, cluster, false);
            if (attached.widened) {
              if (cx < this.width) {
                clearOrphanWideAt(cx);
                const updated: Cell = { ...prevCell, char: attached.char };
                row[attachX] = updated;
                row[cx] = { ...updated, char: '' };
                cx += 1;
              } else {
                row[attachX] = { ...prevCell, char: ' ' };
              }
            } else {
              row[attachX] = { ...prevCell, char: attached.char };
            }
          } else if (attachX > 0) {
            const leadCell = row[attachX - 1];
            if (leadCell && leadCell.char !== '') {
              row[attachX - 1] = {
                ...leadCell,
                char: appendZeroWidthCluster(leadCell.char, cluster, true).char,
              };
            }
          }
        }
        continue;
      }
      const safeCh = sanitizeCellChar(cluster);
      const w = Math.max(1, graphemeDisplayWidth(safeCh));
      if (cx >= 0 && cx + w - 1 < this.width) {
        clearOrphanWideAt(cx);
        if (w === 2) clearOrphanWideAt(cx + 1);
        const prev = row[cx]!;
        const nextBg = style.bg !== undefined ? style.bg : prev.bg;
        row[cx] = {
          char: safeCh,
          fg: style.fg ?? this.tokens.text,
          bg: nextBg,
          bold: style.bold ?? false,
          dim: style.dim ?? false,
          italic: style.italic ?? false,
          underline: style.underline ?? false,
          strikethrough: style.strikethrough ?? false,
          chrome: true,
          ...(prev.chosen && nextBg === prev.bg ? { chosen: true } : {}),
        };
        if (w === 2 && cx + 1 < this.width) {
          row[cx + 1] = { ...row[cx]!, char: '' };
        }
      }
      cx += w;
    }
    return cx;
  }

  right(xRight: number, y: number, text: string, style: KitStyle = {}): number {
    const safe = sanitizeCanvasText(text);
    const w = getDisplayWidth(safe);
    const startX = xRight - w + 1;
    return this.put(startX, y, safe, style);
  }

  gradFg(x: number, y: number, text: string, from: string, to: string, style: KitStyle = {}): number {
    const clusters = segmentGraphemes(sanitizeCanvasText(text));
    let cx = x;
    clusters.forEach((cluster, idx) => {
      cx = this.put(cx, y, cluster, { ...style, fg: gradientAt(from, to, idx, clusters.length) });
    });
    return cx;
  }
}

export type ModalSizePreset = 'compact' | 'standard' | 'tall' | 'workspace';

const MODAL_SIZE_PRESET_SPECS: Readonly<Record<ModalSizePreset, { readonly frac: number; readonly min: number; readonly max: number }>> = {
  compact: { frac: 0.55, min: 13, max: 18 },
  standard: { frac: 0.70, min: 18, max: 26 },
  tall: { frac: 0.80, min: 22, max: 32 },
  workspace: { frac: 0.88, min: 26, max: 40 },
};

/**
 * Deterministic viewport-derived modal height (`ModalSizePreset`) independent of transient
 * filter counts, async catalog loads, tab switches, or status/confirmation notices.
 */
export function fitModalPresetHeight(screenRowsRaw: number, preset: ModalSizePreset): number {
  const screenRows = clampTerminalDimension(screenRowsRaw, 1);
  const topY = Math.min(Math.max(0, screenRows - 1), Math.max(1, Math.round(screenRows * 0.08)));
  const maxH = Math.max(1, Math.min(Math.max(1, screenRows - 2), Math.max(5, screenRows - 2 * topY)));
  const spec = MODAL_SIZE_PRESET_SPECS[preset];
  const target = Math.max(spec.min, Math.min(spec.max, Math.round(screenRows * spec.frac)));
  return Math.max(Math.min(5, maxH), Math.min(maxH, target));
}

export interface ModalGeometry {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface ModalOptions {
  readonly title: string;
  readonly crumbs?: readonly string[] | undefined;
  readonly sub?: string | undefined;
  readonly cap?: 'brand' | 'warning' | 'danger' | undefined;
  readonly hints?: readonly KitHint[] | undefined;
  readonly mostHintRows?: number | undefined;
  readonly escKey?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly center?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
  readonly isLight?: boolean | undefined;
}

export interface ModalFrame {
  readonly canvas: SurfaceCanvas;
  readonly tokens: TuiThemeTokens;
  readonly geometry: ModalGeometry;
  readonly l: number;
  readonly r: number;
  readonly t: number;
  readonly top: number;
  readonly bottom: number;
  readonly hintTop: number;
  readonly hintRows: readonly (readonly KitHint[])[];
  readonly dim: boolean;
  hintRight: string;
}

export function modalGeometry(
  screenWRaw: number,
  screenHRaw: number,
  options: Pick<ModalOptions, 'width' | 'height' | 'center'> = {},
): ModalGeometry {
  const screenW = clampTerminalDimension(screenWRaw, 1);
  const screenH = clampTerminalDimension(screenHRaw, 1);
  const optW = options.width !== undefined && Number.isFinite(options.width)
    ? Math.max(1, Math.floor(options.width))
    : undefined;
  const optH = options.height !== undefined && Number.isFinite(options.height)
    ? Math.max(1, Math.floor(options.height))
    : undefined;
  const maxW = Math.max(1, Math.min(screenW, Math.max(4, screenW - 2)));
  const stdW = screenW < NARROW_MODAL_BREAKPOINT
    ? maxW
    : Math.min(MAX_MODAL_WIDTH, Math.round(screenW * 0.86), maxW);
  const w = Math.max(1, Math.min(screenW, Math.max(Math.min(4, screenW), Math.min(optW ?? stdW, maxW))));
  const x = Math.max(0, Math.floor((screenW - w) / 2));
  const top = Math.min(Math.max(0, screenH - 1), Math.max(1, Math.round(screenH * 0.08)));
  const maxH = Math.max(1, Math.min(screenH, Math.max(5, screenH - 2 * top)));
  const h = Math.max(1, Math.min(screenH, Math.max(Math.min(5, screenH), Math.min(optH ?? maxH, maxH))));
  const y = options.center
    ? Math.max(0, Math.min(Math.max(0, screenH - h), Math.round((screenH - h) / 2)))
    : Math.min(top, Math.max(0, screenH - h));
  return { x, y, w, h };
}

function keycapWidth(key: string): number {
  return getDisplayWidth(key) + 2;
}

export function drawKeycap(canvas: SurfaceCanvas, x: number, y: number, key: string): number {
  const t = canvas.tokens;
  return canvas.put(x, y, ` ${key} `, { fg: t.text, bg: t.border, bold: true });
}

function layoutHintRows(hints: readonly KitHint[], maxWidth: number, most: number): KitHint[][] {
  const rows: KitHint[][] = [];
  let current: KitHint[] = [];
  let used = 0;
  for (const hint of hints) {
    const w = keycapWidth(hint[0]) + 1 + getDisplayWidth(hint[1]);
    const gap = current.length > 0 ? HINT_GAP : 0;
    if (current.length > 0 && used + gap + w > maxWidth) {
      rows.push(current);
      current = [hint];
      used = w;
    } else {
      current.push(hint);
      used += gap + w;
    }
  }
  if (current.length > 0) rows.push(current);
  return rows.slice(0, most);
}

function drawHintRow(canvas: SurfaceCanvas, x: number, y: number, row: readonly KitHint[]): number {
  const t = canvas.tokens;
  let cx = x;
  row.forEach(([key, action], idx) => {
    if (idx > 0) cx += HINT_GAP;
    if (key) {
      cx = drawKeycap(canvas, cx, y, key);
      cx += 1;
    }
    cx = canvas.put(cx, y, action, { fg: t.textMuted });
  });
  return cx;
}

export interface ModalFrameLayout {
  readonly geometry: ModalGeometry;
  readonly l: number;
  readonly r: number;
  readonly t: number;
  readonly top: number;
  readonly bottom: number;
  readonly hintTop: number;
  readonly hintRows: readonly (readonly KitHint[])[];
  readonly innerWidth: number;
  readonly bodyHeight: number;
}

export function computeModalFrameLayout(
  screenW: number,
  screenH: number,
  options: Pick<ModalOptions, 'width' | 'height' | 'center' | 'hints' | 'mostHintRows'> = {},
): ModalFrameLayout {
  const geometry = modalGeometry(screenW, screenH, options);
  const { w, h } = geometry;
  const l = Math.min(MODAL_PAD_X, Math.max(1, Math.floor((w - 6) / 2)));
  const r = Math.max(l, w - l - 1);
  // In a low terminal the rows that are empty otherwise, and all but the first hints, give way to what the window shows.
  const isLow = clampTerminalDimension(screenH, 1) < LOW_SCREEN_ROWS;
  const titleRow = isLow ? 1 : 2;
  const hints = options.hints ?? [];
  const innerW = Math.max(0, r - l + 1);
  const hintBudget = isLow || innerW >= 60 ? innerW - HINT_RIGHT_RESERVE : innerW;
  const mostHintRows = isLow ? (h >= 10 ? 2 : 1) : options.mostHintRows ?? (h >= 14 ? 3 : 2);
  const hintRows = hints.length > 0 ? layoutHintRows(hints, Math.max(10, hintBudget), mostHintRows) : [];
  const lastHintRow = isLow ? h : h - 1;
  const hintTop = hintRows.length > 0 ? Math.max(titleRow + 1, lastHintRow - hintRows.length + 1) : lastHintRow;
  const bottom = Math.min(lastHintRow, hintRows.length > 0 ? hintTop - (isLow ? 1 : 2) : lastHintRow);
  const top = titleRow + (isLow ? 1 : 2);
  const canvasHeight = h + 2;
  const innerWidth = Math.max(0, Math.min(w - l, r - l + 1));
  const bodyHeight = Math.max(0, Math.min(canvasHeight - 1 - top, bottom - top + 1));
  return {
    geometry,
    l,
    r,
    t: titleRow,
    top,
    bottom,
    hintTop,
    hintRows,
    innerWidth,
    bodyHeight,
  };
}

const escWidth = ({ escKey }: Pick<ModalOptions, 'escKey'>): number => (escKey === false ? 0 : keycapWidth('esc') + 2);

/** How long the title of a window can be. A longer one is cut. */
export const titleRoom = ({ l, r }: Pick<ModalFrameLayout, 'l' | 'r'>, options: Pick<ModalOptions, 'escKey'> = {}): number => (
  Math.max(1, r - escWidth(options) - l - 2)
);

/** So much of the last part of a heading is shown before the parts in front of it get more than their first letters. */
const LAST_PART_WIDTH = 40;
const CUT_PART_WIDTH = 4;

/** The parts of a heading as they fit. The last one says where one is, so the ones in front of it are cut first, and then left out. */
function headingParts(parts: readonly string[], room: number): readonly string[] {
  const widths = parts.map(getDisplayWidth);
  const last = widths.length - 1;
  let over = widths.reduce((sum, width, at) => sum + (at === last ? Math.min(width, LAST_PART_WIDTH) : width + 3), 0) - room;
  const cutParts = parts.map((part, at) => {
    const width = widths[at] ?? 0;
    const cut = at === last ? 0 : Math.max(0, Math.min(over, width - CUT_PART_WIDTH));
    over -= cut;
    return cut === 0 ? part : clipText(part, width - cut);
  });
  return over > 0 ? parts.slice(-1) : cutParts;
}

export function beginModal(screenW: number, screenH: number, options: ModalOptions): ModalFrame {
  const t = resolveKitTokens(options.tokens, options.isLight);
  const layout = computeModalFrameLayout(screenW, screenH, options);
  const { geometry, l, r, t: titleRow, top, bottom, hintTop, hintRows } = layout;
  const { w, h } = geometry;
  const canvas = new SurfaceCanvas(w, h + 2, t);
  canvas.compact = screenW < NARROW_MODAL_BREAKPOINT;
  canvas.fill(0, 1, w, h, t.backgroundPanel);

  // Soft half-block caps: `▄` above in brand gradient (or warning/danger), `▀` below in panel fill
  const capFrom = options.cap === 'warning' ? t.warning : options.cap === 'danger' ? t.error : t.brand;
  const capTo = options.cap === 'warning' ? t.warning : options.cap === 'danger' ? t.error : t.brandEnd;
  for (let q = 0; q < w; q += 1) {
    canvas.lines[0]![q] = { ...createEmptyCell(), char: '▄', fg: gradientAt(capFrom, capTo, q, w), bg: '', chrome: true };
    canvas.lines[h + 1]![q] = { ...createEmptyCell(), char: '▀', fg: t.backgroundPanel, bg: '', chrome: true };
  }

  const escW = escWidth(options);
  let tx = l;
  tx = canvas.gradFg(tx, titleRow, '✦', capFrom, capTo);
  const [title = '', ...crumbs] = headingParts([options.title, ...(options.crumbs ?? [])], titleRoom(layout, options));
  tx = canvas.put(tx + 1, titleRow, clipText(title, titleRoom(layout, options)), { fg: t.text, bold: true });
  for (const crumb of crumbs) {
    if (tx + 4 > r - escW) break;
    canvas.put(tx + 1, titleRow, '›', { fg: t.textFaint });
    tx = canvas.put(tx + 3, titleRow, clipText(crumb, Math.max(1, r - escW - tx - 3)), { fg: t.textMuted });
  }
  if (options.sub && tx + 2 + getDisplayWidth(options.sub) <= r - escW) {
    tx = canvas.put(tx + 2, titleRow, options.sub, { fg: t.textMuted });
  }
  if (options.escKey !== false && r - keycapWidth('esc') + 1 > l) {
    const ex = r - keycapWidth('esc') + 1;
    drawKeycap(canvas, ex, titleRow, 'esc');
    canvas.hitTargets.push({ id: 'escape', x: ex, y: titleRow, width: keycapWidth('esc'), height: 1, keys: ['escape'] });
  }

  return {
    canvas,
    tokens: t,
    geometry,
    l,
    r,
    t: titleRow,
    top,
    bottom,
    hintTop,
    hintRows,
    dim: options.dim !== false,
    hintRight: '',
  };
}

export function finishModal(frame: ModalFrame): SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined } {
  const t = frame.tokens;
  const maxInteriorY = frame.canvas.height - 2;
  let lastEnd = frame.l;
  frame.hintRows.forEach((row, k) => {
    const rowY = frame.hintTop + k;
    if (rowY > 0 && rowY <= maxInteriorY) {
      lastEnd = drawHintRow(frame.canvas, frame.l, rowY, row);
    }
  });
  if (frame.hintRight) {
    const rightText = clipText(frame.hintRight, Math.max(1, frame.r - frame.l + 1));
    const width = getDisplayWidth(rightText);
    const lastRow = frame.hintRows.length > 0 ? frame.hintTop + frame.hintRows.length - 1 : frame.hintTop;
    const fits = frame.hintRows.length === 0 || frame.r - width + 1 > lastEnd + 2;
    const targetRow = fits ? lastRow : Math.max(frame.top, frame.hintTop - 1);
    // In a low terminal there is no empty row above the hints, only the list.
    if (targetRow > 0 && targetRow <= maxInteriorY && (fits || targetRow > frame.bottom)) {
      frame.canvas.right(frame.r, targetRow, rightText, { fg: t.textFaint });
    }
  }
  return {
    x: frame.geometry.x,
    y: Math.max(0, frame.geometry.y - 1),
    lines: frame.canvas.lines,
    dim: frame.dim,
    hitTargets: frame.canvas.hitTargets,
  };
}

export function searchRow(
  frame: ModalFrame,
  y: number,
  query: string,
  placeholder: string,
  countText?: string | undefined,
): void {
  if (y < 1 || y > frame.bottom || y >= frame.canvas.height - 1) return;
  const t = frame.tokens;
  const { canvas, l, r } = frame;
  const inner = r - l + 1;
  let count = countText;
  if (count && getDisplayWidth(count) > Math.floor(inner / 2)) {
    count = clipText(count, Math.floor(inner / 2));
  }
  const countW = count ? getDisplayWidth(count) + 2 : 0;
  const room = Math.max(1, inner - countW - 1);
  if (query.length > 0) {
    const shown = tailText(query, room);
    const end = canvas.put(l, y, shown, { fg: t.text });
    canvas.put(end, y, '▏', { fg: t.brand });
  } else {
    canvas.put(l, y, '▏', { fg: t.brand });
    canvas.put(l + 1, y, clipText(placeholder, Math.max(0, room - 1)), { fg: t.textFaint });
  }
  if (count) canvas.right(r, y, count, { fg: t.textFaint });
}

export interface KitInset {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly l: number;
  readonly r: number;
  readonly top: number;
  readonly bottom: number;
  readonly bg: string;
}

export function inset(
  canvas: SurfaceCanvas,
  x: number,
  y: number,
  w: number,
  h: number,
  bg = canvas.tokens.backgroundElement,
): KitInset {
  const maxInteriorH = Math.max(0, (canvas.height - 1) - y);
  const clampedH = Math.max(0, Math.min(h, maxInteriorH));
  if (clampedH > 0 && w > 0) {
    canvas.fill(x, y, w, clampedH, bg);
  }
  return {
    x,
    y,
    w,
    h: clampedH,
    l: x + INSET_PAD_X,
    r: x + w - 1 - INSET_PAD_X,
    top: y + 1,
    bottom: y + clampedH - 2,
    bg,
  };
}

export interface InsetLine {
  readonly text: string;
  readonly style?: KitStyle | undefined;
  /** What is typed in behind `text`, and where its cursor stands. */
  readonly typed?: TypedText | undefined;
}

/** A line to type in with its name in front, or under it where there is little room. */
function typedInset({ text, style, typed }: InsetLine, width: number): InsetLine[] {
  if (!typed) return [];
  const left = width - getDisplayWidth(text) - 3;
  const isBeside = text !== '' && left >= 12;
  const field = `▏ ${typedText(typed.text, isBeside ? left : width - 2, typed.cursor)}`;
  if (isBeside) return [{ text: `${text} ${field}`, style }];
  return [...(text === '' ? [] : wrapLines(text, width).map((line) => ({ text: line, style }))), { text: field, style }];
}

export function insetLines(
  canvas: SurfaceCanvas,
  p: KitInset,
  x: number,
  y: number,
  paragraphs: readonly InsetLine[],
): number {
  const t = canvas.tokens;
  const maxW = Math.max(1, p.r - x + 1);
  const lines: InsetLine[] = [];
  for (const para of paragraphs) {
    if (para.typed) {
      lines.push(...typedInset(para, maxW));
    } else if (para.text === '') {
      lines.push(para);
    } else {
      for (const wrapped of wrapLines(para.text, maxW)) {
        lines.push({ text: wrapped, style: para.style });
      }
    }
  }
  const room = Math.max(0, p.bottom - y + 1);
  if (room === 1 && lines.length > 1) {
    const { text, style } = lines[0]!;
    canvas.put(x, y, clipText(`${text} …`, maxW), { ...style, bg: p.bg });
    return y + 1;
  }
  const overflow = lines.length > room;
  const shown = overflow ? lines.slice(0, Math.max(0, room - 1)) : lines;
  let yy = y;
  for (const line of shown) {
    if (yy > p.bottom) break;
    canvas.put(x, yy, line.text, { ...(line.style ?? {}), bg: p.bg });
    yy += 1;
  }
  if (overflow && room > 0 && yy <= p.bottom) {
    canvas.put(x, yy, `${lines.length - shown.length} more lines`, { fg: t.textFaint, bg: p.bg });
    yy += 1;
  }
  return yy;
}

/** Paint a single row (header or item) with `brand -> brandEnd` horizontal gradient highlight on selection. */
export function drawRow(
  canvas: SurfaceCanvas,
  y: number,
  row: KitRow,
  x0: number,
  x1: number,
): number {
  const t = canvas.tokens;
  if (row.header === '') return 1;
  if (row.header !== undefined) {
    const label = row.headerAsWritten ? row.header : row.header.toLowerCase();
    canvas.put(Math.max(0, x0 - MODAL_MARK_INSET), y, '✦', { fg: t.brandEnd });
    canvas.put(x0, y, clipText(label, Math.max(1, x1 - x0 + 1)), { fg: t.accent, bold: true });
    if (row.headerRight) canvas.right(x1, y, row.headerRight, { fg: t.textFaint });
    return 1;
  }

  const sel = row.selected === true;
  const ink = t.selectedListItemText;
  const markX = Math.max(0, x0 - MODAL_MARK_INSET);
  const span = Math.min(canvas.width - markX, x1 - markX + 1 + MODAL_MARK_INSET);

  if (row.hitId) {
    canvas.hitTargets.push({ id: row.hitId, x: markX, y, width: Math.max(1, span), height: 1, what: whatStandsIn(row), isSelected: sel });
  }

  if (sel) {
    if (row.danger) canvas.tint(markX, y, span, t.error);
    else canvas.grad(markX, y, span, t.brand, t.brandEnd);
  }

  if (row.mark) {
    canvas.put(markX, y, row.mark, { fg: sel ? ink : (row.markFg ?? t.brand), bold: sel });
  }

  const room = x1 - x0 + 1;
  const labelW = row.spans?.length ? row.spans.reduce((sum, { text }) => sum + getDisplayWidth(text), 0) : getDisplayWidth(row.label ?? '');
  // What stands at the right gets the room that the name leaves, or half of the row where both are long
  const right = row.typed
    ? typedText(row.typed.text, Math.max(8, room - 2 - labelW), row.typed.cursor, '▏')
    : row.right && clipText(row.right, Math.max(1, Math.floor(room / 2), room - 2 - labelW));
  const rightW = right ? getDisplayWidth(right) + 2 : 0;
  const labelBudget = Math.max(4, room - rightW);
  const baseFg = sel
    ? ink
    : row.danger
      ? t.error
      : row.current
        ? t.brand
        : row.muted
          ? t.textFaint
          : (row.labelFg ?? t.text);

  if (row.spans && row.spans.length > 0) {
    let cx = x0;
    const maxX = x0 + labelBudget;
    for (const sp of row.spans) {
      if (cx >= maxX) break;
      const piece = clipText(sp.text, maxX - cx);
      cx = canvas.put(cx, y, piece, {
        fg: sel ? ink : (sp.fg ?? baseFg),
        bold: sel || sp.bold === true,
        italic: sp.italic,
        strikethrough: sp.strikethrough,
      });
    }
  } else {
    const labelText = clipText(row.label ?? '', labelBudget);
    const endX = canvas.put(x0, y, labelText, { fg: baseFg, bold: sel || row.bold === true });
    if (row.desc && endX + 2 < x0 + labelBudget) {
      const descText = clipText(row.desc, x0 + labelBudget - endX - 2);
      canvas.put(endX + 2, y, descText, { fg: sel ? ink : t.textMuted });
    }
  }

  if (right) {
    canvas.right(x1, y, clipText(right, Math.max(1, room)), {
      fg: sel ? ink : (row.rightFg ?? t.textFaint),
      bold: false,
    });
  }
  return 1;
}

export interface KitListResult {
  readonly above: number;
  readonly below: number;
  readonly rendered: number;
}

interface KitList {
  readonly rows: readonly KitRow[];
  readonly top: number;
  readonly bottom: number;
  readonly x0: number;
  readonly x1: number;
}

export function drawList(canvas: SurfaceCanvas, opts: KitList): KitListResult {
  const safeBottom = Math.min(opts.bottom, canvas.height - 2);
  const capacity = Math.max(0, safeBottom - opts.top + 1);
  if (capacity === 0 || opts.top < 1 || opts.rows.length === 0) {
    return { above: 0, below: opts.rows.filter((r) => r.header === undefined).length, rendered: 0 };
  }
  const only = opts.rows.length === 1 ? opts.rows[0] : undefined;
  if (only?.label && only.muted && !only.hitId) {
    // The sentence in place of an empty list is there to be read whole.
    const lines = firstLines(only.label, opts.x1 - opts.x0 + 1, capacity);
    lines.forEach((label, at) => drawRow(canvas, opts.top + at, { ...only, label }, opts.x0, opts.x1));
    return { above: 0, below: 0, rendered: lines.length };
  }
  const selIdx = opts.rows.findIndex((r) => r.selected === true);
  let start = 0;
  if (opts.rows.length > capacity && selIdx >= 0) {
    start = Math.max(0, Math.min(opts.rows.length - capacity, selIdx - Math.floor(capacity / 2)));
  }
  const end = Math.min(opts.rows.length, start + capacity);
  let y = opts.top;
  let rendered = 0;
  // The first row on the screen may belong to a group that begins further up: its heading stands there instead. With more than
  // one row on the screen, the selected one is below it.
  const heading = start > 0 && start < selIdx && opts.rows[start]?.header === undefined
    ? opts.rows.findLast(({ header }, at) => at < start && header !== undefined)
    : undefined;
  if (heading) {
    start += 1;
    if (opts.rows[start]?.header === undefined) {
      y += drawRow(canvas, y, heading, opts.x0, opts.x1);
      rendered += 1;
    }
  }
  for (let i = start; i < end && y <= safeBottom; i += 1) {
    const used = drawRow(canvas, y, opts.rows[i]!, opts.x0, opts.x1);
    y += used;
    rendered += 1;
  }
  const countItems = (slice: readonly KitRow[]): number => slice.filter((r) => r.header === undefined).length;
  return {
    above: countItems(opts.rows.slice(0, start)),
    below: countItems(opts.rows.slice(end)),
    rendered,
  };
}

/** The list of a narrow window, and below it what the row of the selected one has no room for. */
export function drawNarrowList(frame: ModalFrame, rows: readonly KitRow[], top: number, about?: InsetLine | undefined): void {
  const room = frame.bottom - top + 1;
  // A third, and what a short list leaves
  const most = Math.max(Math.floor(room / 3), room - rows.length - 1);
  const lines = about?.text ? firstLines(about.text, Math.max(1, frame.r - frame.l + 1), most) : [];
  // Two rows also for a short text, so that the list doesn't change its height with every row that is chosen.
  const bottom = lines.length > 0 ? frame.bottom - Math.max(lines.length, Math.min(2, most)) - 1 : frame.bottom;
  const { above, below } = drawList(frame.canvas, { rows, top, bottom, x0: frame.l, x1: frame.r });
  lines.forEach((line, at) => frame.canvas.put(frame.l, bottom + 2 + at, line, about?.style));
  frame.hintRight = scrollCountText(above, below);
}

interface KitTab {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
}

/** Groups of pills. One that has no room begins a new row. Gives the row below them. */
export function drawPills(canvas: SurfaceCanvas, y: number, l: number, r: number, groups: ReadonlyArray<readonly KitTab[]>): number {
  let x = l;
  let row = y;
  for (const group of groups) {
    if (x > l) x += 2;
    for (const pill of group) {
      if (x > l && x + getDisplayWidth(pill.label) + 2 > r + 1) {
        x = l;
        row += 1;
      }
      x = drawTabs(canvas, x, row, [pill], r);
    }
  }
  return row + 1;
}

/**
 * Paint horizontal tab pills (active tab carries the `brand -> brandEnd` gradient). When not all have room, the open one is
 * among those that are shown, and `‹` and `›` lead to the others.
 */
export function drawTabs(canvas: SurfaceCanvas, x: number, y: number, all: readonly KitTab[], maxX: number): number {
  if (y < 1 || y >= canvas.height - 1) return x;
  const t = canvas.tokens;
  // Two columns around the text, and two for each of the signs
  const mostOfOne = Math.max(1, maxX - x + 1 - 2 - (all.length > 1 ? 4 : 0));
  const tabs = all.map((tab) => ({ ...tab, label: clipText(tab.label, mostOfOne) }));
  const widths = tabs.map(({ label }) => getDisplayWidth(label) + 2);
  /** Behind the last tab that has room when `from` is the first one. */
  const endFrom = (from: number): number => {
    let at = x + (from > 0 ? 2 : 0);
    let end = from;
    // Where another one follows, its sign needs room too
    while (end < tabs.length && at + widths[end]! + (end < tabs.length - 1 ? 2 : 0) <= maxX + 1) {
      at += widths[end]! + 1;
      end += 1;
    }
    return end;
  };
  const active = tabs.findIndex((tab) => tab.active);
  let first = 0;
  let end = endFrom(0);
  while (active >= end && first < active) {
    first += 1;
    end = endFrom(first);
  }
  const lead = (at: number, sign: string, id: string): void => {
    canvas.put(at, y, sign, { fg: t.text });
    canvas.hitTargets.push({ id: `tab:${id}`, x: at, y, width: 1, height: 1 });
  };
  let cx = x;
  if (first > 0) {
    lead(cx, '‹', tabs[first - 1]!.id);
    cx += 2;
  }
  for (const tab of tabs.slice(first, end)) {
    const pill = ` ${tab.label} `;
    const w = getDisplayWidth(pill);
    if (tab.active) {
      canvas.grad(cx, y, w, t.brand, t.brandEnd);
      canvas.put(cx, y, pill, { fg: t.selectedListItemText, bold: true });
    } else {
      canvas.fill(cx, y, w, 1, t.backgroundElement);
      canvas.put(cx, y, pill, { fg: t.textMuted });
    }
    canvas.hitTargets.push({ id: `tab:${tab.id}`, x: cx, y, width: w, height: 1 });
    cx += w + 1;
  }
  if (end < tabs.length && cx <= maxX) {
    lead(cx, '›', tabs[end]!.id);
    cx += 2;
  }
  return cx;
}

/** Paint a sleek ▰▱ progress meter with progressive color. */
export function drawMeter(
  canvas: SurfaceCanvas,
  x: number,
  y: number,
  width: number,
  fraction: number,
  opts?: { readonly fillColor?: string | undefined; readonly gradient?: boolean | undefined },
): void {
  const t = canvas.tokens;
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(width * clamped);
  for (let i = 0; i < width; i += 1) {
    if (i < filled) {
      const fg = opts?.gradient ? gradientAt(t.brand, t.brandEnd, i, width) : (opts?.fillColor ?? t.brand);
      canvas.put(x + i, y, '▰', { fg });
    } else {
      canvas.put(x + i, y, '▱', { fg: t.borderActive });
    }
  }
}

/** Paint a composer-anchored popup (slash commands / @file): no backdrop dim, ┃ left bar, crisp header, brand gradient selection, clickable rows. */
export function buildComposerPopupLayer(opts: {
  readonly rows: readonly KitRow[];
  readonly screenWidth: number;
  readonly anchorY: number; // row directly above composer top cap
  readonly maxRows?: number | undefined;
  readonly title?: string | undefined;
  readonly count: string;
  readonly hint?: string | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
  readonly isLight?: boolean | undefined;
}): (SurfaceLayer & { readonly hitTargets?: readonly SurfaceHitTarget[] | undefined }) | null {
  if (opts.rows.length === 0) return null;
  const t = resolveKitTokens(opts.tokens, opts.isLight);
  const maxAvailableHeight = Math.max(0, opts.anchorY - 1);
  const showHeader = Boolean(opts.title) && maxAvailableHeight >= 4;
  const headerRows = showHeader ? 1 : 0;
  const maxVisible = maxAvailableHeight - 2 - headerRows;
  if (maxVisible <= 0) return null;
  const visible = Math.min(opts.maxRows ?? 7, opts.rows.length, maxVisible);
  const x = 2;
  const w = Math.max(4, opts.screenWidth - 4);
  const bodyRows = visible + headerRows;
  const h = bodyRows + 2; // 1 cap top + header? + visible rows + 1 cap bottom
  const canvas = new SurfaceCanvas(w, h, t);
  canvas.fill(1, 1, w - 1, bodyRows, t.backgroundPanel);
  for (let q = 1; q < w; q += 1) {
    canvas.lines[0]![q] = { ...createEmptyCell(), char: '▄', fg: t.backgroundPanel, bg: '', chrome: true };
    canvas.lines[h - 1]![q] = { ...createEmptyCell(), char: '▀', fg: t.backgroundPanel, bg: '', chrome: true };
  }
  canvas.put(0, 0, '╻', { fg: t.brand, bg: '' });
  for (let r = 1; r <= bodyRows; r += 1) {
    canvas.put(0, r, '┃', { fg: t.brand, bg: '' });
  }
  canvas.put(0, h - 1, '╹', { fg: t.brand, bg: '' });
  if (showHeader && opts.title) {
    let hx = canvas.gradFg(3, 1, '✦', t.brand, t.brandEnd);
    hx = canvas.put(hx + 1, 1, opts.title, { fg: t.accent, bold: true });
    hx = canvas.put(hx + 2, 1, opts.count, { fg: t.textFaint });
    if (opts.hint && hx + 2 + getDisplayWidth(opts.hint) <= w - 3) {
      canvas.right(w - 3, 1, opts.hint, { fg: t.textFaint });
    }
  }
  drawList(canvas, {
    rows: opts.rows,
    top: 1 + headerRows,
    bottom: bodyRows,
    x0: 4,
    x1: w - 3,
  });
  return {
    x,
    y: Math.max(1, opts.anchorY - h),
    lines: canvas.lines,
    dim: false,
    hitTargets: canvas.hitTargets,
  };
}
