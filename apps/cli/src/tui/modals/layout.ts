import { stripAllAnsi } from '../ansi-sanitize.ts';
import { stringToLine, type SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  computeModalFrameLayout,
  finishModal,
  NARROW_MODAL_BREAKPOINT,
  resolveKitTokens,
  type KitHint,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { wrapAnsiLine } from '../width.ts';

/**
 * Full port of GoodVibes v3 (`main:terminal-shell/src/renderer/*`) workspace modals onto
 * `surface-kit.ts`:
 * - Soft `brand -> brandEnd` horizontal RGB gradient `▄` top cap, `backgroundPanel` `▀` bottom cap
 * - Horizontal `brand -> brandEnd` RGB gradient selection bars with bold `selectedListItemText` ink
 * - Two-column split layout (`cols >= 90`) with elevated `inset` (`backgroundElement`) detail/help/preview panes
 * - Live `▏` search rows, `✦` lowercase section headers, bold keycap hint chips, and hit targets
 */

export interface SurfaceModalBuildOptions {
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly bodyLines: readonly string[];
  readonly scrollOffset?: number | undefined;
  readonly footerHint?: string | undefined;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}

export function computeModalBodyHeight(rows: number): number {
  const topY = Math.max(1, Math.round(rows * 0.08));
  const h = Math.max(5, rows - topY * 2);
  return Math.max(1, h - 6);
}

const wrappedTexts = new WeakMap<object, { readonly width: number; readonly lines: readonly string[] }>();

/** The lines of a text from outside, without anything that a terminal would act on. */
export const plainLines = (text: string): readonly string[] => stripAllAnsi(text)
  .replace(/\r\n?/g, '\n')
  .replace(/\t/g, '  ')
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  .trimEnd()
  .split('\n');

/** The rows the text of `owner` takes, whole. They are kept, for scrolling asks for them with every step. */
export function textRows(owner: object, text: string, width: number): readonly string[] {
  const known = wrappedTexts.get(owner);
  if (known?.width === width) return known.lines;
  const lines = plainLines(text).flatMap((line) => wrapAnsiLine(line, width));
  wrappedTexts.set(owner, { width, lines });
  return lines;
}

export function sanitizeModalInput(text: string): string {
  return stripAllAnsi(text).replace(/[\r\n\t]+/g, ' ');
}

function parseFooterHints(footerHint?: string): KitHint[] {
  if (!footerHint) return [['↑↓', 'move'], ['⏎', 'select'], ['esc', 'close']];
  const parts = footerHint.split('·').map((s) => s.trim()).filter(Boolean);
  const out: KitHint[] = [];
  for (const p of parts) {
    const sp = p.indexOf(' ');
    if (sp > 0) out.push([p.slice(0, sp), p.slice(sp + 1).trim()]);
    else out.push(['', p]);
  }
  return out.length > 0 ? out : [['esc', 'close']];
}

export function fitModalHeight(screenRows: number, desiredBodyRows: number, hintRows = 1, extraChrome = 6): number {
  const topY = Math.max(1, Math.round(screenRows * 0.08));
  const maxH = Math.max(5, screenRows - topY * 2);
  const desired = desiredBodyRows + extraChrome + Math.max(0, hintRows - 1);
  return Math.max(9, Math.min(maxH, desired));
}

/** The rows of a list of lines. They are kept as well: a question can name thousands of files. */
function wrapSurfaceModalBodyLines(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
): readonly string[] {
  const layout = computeModalFrameLayout(cols, rows, { center: true });
  const wrapWidth = Math.max(1, layout.innerWidth);
  const known = wrappedTexts.get(bodyLines);
  if (known?.width === wrapWidth) return known.lines;
  const wrappedLines: string[] = [];
  wrappedTexts.set(bodyLines, { width: wrapWidth, lines: wrappedLines });
  for (const rawLine of bodyLines) {
    if (rawLine.length === 0) {
      wrappedLines.push('');
      continue;
    }
    const hasTwoSpaceIndent = rawLine.startsWith('  ') && wrapWidth >= 6;
    if (hasTwoSpaceIndent) {
      const content = rawLine.slice(2);
      const segs = wrapAnsiLine(content, wrapWidth - 2);
      if (segs.length === 0) {
        wrappedLines.push('');
      } else {
        for (const seg of segs) wrappedLines.push(`  ${seg}`);
      }
    } else {
      const segs = wrapAnsiLine(rawLine, wrapWidth);
      if (segs.length === 0) wrappedLines.push('');
      else for (const seg of segs) wrappedLines.push(seg);
    }
  }
  return wrappedLines;
}

interface SurfaceModalLayoutResolution {
  readonly wrappedLines: readonly string[];
  readonly modalHeight: number;
  readonly hints: readonly KitHint[];
  readonly maxRows: number;
  readonly maxScroll: number;
}

function resolveSurfaceModalLayout(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
  footerHint?: string | undefined,
): SurfaceModalLayoutResolution {
  const wrappedLines = wrapSurfaceModalBodyLines(bodyLines, cols, rows);
  const desiredBody = Math.max(6, wrappedLines.length);

  const measureForHints = (hints: readonly KitHint[]): {
    readonly modalHeight: number;
    readonly maxRows: number;
    readonly maxScroll: number;
  } => {
    const initialHeight = fitModalHeight(rows, desiredBody);
    const initialLayout = computeModalFrameLayout(cols, rows, {
      hints,
      height: initialHeight,
      center: true,
    });
    const modalHeight = fitModalHeight(rows, desiredBody, Math.max(1, initialLayout.hintRows.length));
    const layout = computeModalFrameLayout(cols, rows, {
      hints,
      height: modalHeight,
      center: true,
    });
    const maxRows = layout.bodyHeight;
    const maxScroll = maxRows > 0 ? Math.max(0, wrappedLines.length - maxRows) : 0;
    return { modalHeight, maxRows, maxScroll };
  };

  if (footerHint !== undefined) {
    const hints = parseFooterHints(footerHint);
    const measured = measureForHints(hints);
    return { wrappedLines, hints, ...measured };
  }

  const noScrollHints = parseFooterHints('esc close · ⏎ close');
  const noScrollMeasured = measureForHints(noScrollHints);
  if (wrappedLines.length <= noScrollMeasured.maxRows) {
    return { wrappedLines, hints: noScrollHints, ...noScrollMeasured };
  }

  const scrollHints = parseFooterHints('↑↓ scroll · esc close · ⏎ close');
  const scrollMeasured = measureForHints(scrollHints);
  return { wrappedLines, hints: scrollHints, ...scrollMeasured };
}

/** Measure wrapped body rows and maximum scroll offset for a `buildSurfaceModalLayer` modal. */
export function measureSurfaceModalScroll(
  bodyLines: readonly string[],
  cols: number,
  rows: number,
  footerHint?: string | undefined,
): { readonly totalWrappedRows: number; readonly maxRows: number; readonly maxScroll: number } {
  const resolved = resolveSurfaceModalLayout(bodyLines, cols, rows, footerHint);
  return {
    totalWrappedRows: resolved.wrappedLines.length,
    maxRows: resolved.maxRows,
    maxScroll: resolved.maxScroll,
  };
}

/**
 * Construct a dimmed centered `SurfaceLayer` using `surface-kit.ts` (`brand -> brandEnd` gradient
 * `▄` top cap, `backgroundPanel` fill, `✦ Title` + `esc` keycap, keycap footer hints).
 */
export function buildSurfaceModalLayer(opts: SurfaceModalBuildOptions): SurfaceLayer {
  const tokens = resolveKitTokens(opts.tokens, opts.isLight);
  const resolved = resolveSurfaceModalLayout(opts.bodyLines, opts.cols, opts.rows, opts.footerHint);
  const { wrappedLines } = resolved;
  const frame = beginModal(opts.cols, opts.rows, {
    title: opts.title,
    sub: opts.subtitle,
    hints: resolved.hints,
    height: resolved.modalHeight,
    center: true,
    tokens,
    isLight: opts.isLight,
  });
  const innerW = Math.min(frame.canvas.width - frame.l, frame.r - frame.l + 1);
  const maxRows = Math.min(frame.canvas.height - 1 - frame.top, frame.bottom - frame.top + 1);
  if (innerW > 0 && maxRows > 0 && frame.canvas.width > 0) {
    const maxScroll = Math.max(0, wrappedLines.length - maxRows);
    const clampedOffset = Math.max(0, Math.min(maxScroll, Math.floor(opts.scrollOffset ?? 0)));
    let visibleLines: readonly string[];
    if (wrappedLines.length > maxRows) {
      const remainingBelow = wrappedLines.length - (clampedOffset + maxRows - 1);
      if (remainingBelow > 1) {
        visibleLines = [
          ...wrappedLines.slice(clampedOffset, clampedOffset + maxRows - 1),
          `… (+${remainingBelow} more ${remainingBelow === 1 ? 'line' : 'lines'} below — ↑↓ scroll)`,
        ];
      } else {
        visibleLines = wrappedLines.slice(clampedOffset, clampedOffset + maxRows);
      }
      frame.hintRight = `${clampedOffset + 1}-${Math.min(wrappedLines.length, clampedOffset + maxRows)}/${wrappedLines.length}`;
    } else {
      visibleLines = wrappedLines;
    }
    for (let i = 0; i < visibleLines.length; i += 1) {
      const y = frame.top + i;
      const row = frame.canvas.lines[y];
      if (!row || y <= 0 || y >= frame.canvas.height - 1) continue;
      const parsed = stringToLine(visibleLines[i]!, { width: innerW, chrome: true });
      for (let x = 0; x < innerW; x += 1) {
        const cx = frame.l + x;
        if (cx < 0 || cx >= frame.canvas.width) break;
        const cell = parsed[x];
        if (!cell) continue;
        row[cx] = {
          ...cell,
          fg: cell.fg || tokens.text,
          bg: cell.bg || tokens.backgroundPanel,
          chrome: true,
        };
      }
    }
  }
  return finishModal(frame);
}

// Re-export NARROW_MODAL_BREAKPOINT for layout tests
export { NARROW_MODAL_BREAKPOINT };
