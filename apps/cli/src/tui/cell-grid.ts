import type { AssistantAbout } from '@goodvibes/contracts';
import { safeTerminalLink } from './ansi-sanitize.ts';
import { getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, TAB_WIDTH } from './width.ts';

export { safeTerminalLink };

/**
 * 2D typed `Cell`-grid terminal buffer, copy-on-write row storage, sub-row layer compositing
 * with background modal dimming, OSC 8 cell hyperlinks, color downsampling, and run-coalescing
 * differential ANSI renderer.
 */

export interface Cell {
  char: string; // '' marks wide-glyph continuation cell (or transparent when fg==='' && bg==='')
  fg: string; // '#rrggbb' | '0'..'255' | ''
  bg: string; // '#rrggbb' | '0'..'255' | ''
  bold: boolean;
  dim: boolean;
  underline: boolean;
  italic: boolean;
  strikethrough: boolean;
  link?: string | undefined; // OSC 8 hyperlink URL
  chosen?: boolean | undefined; // filled because it is chosen: turned around where no colors are shown
  chrome?: boolean | undefined; // layout chrome (gutters/frames/lane marks): shown, never copied
  wrapJoin?: string | undefined; // on row[0]: separator stripped on soft-wrap so copy rejoins cleanly
  verbatim?: boolean | undefined; // on row[0]: preserve leading indentation on copy (code/diff blocks)
  copyAs?: CopySource | undefined; // on row[0]: one table row drawn over several screen rows copies as this, once
  opens?: FullTable | undefined; // on row[0]: the link under a table with columns left out opens this
  folds?: FoldedCode | undefined; // on row[0]: the last row of long code in a reply, where the rest is shown or put away
  offers?: OfferedWay | undefined; // on row[0]: a row under a failed reply, a chat that waits or steps in the browser, which does something about it
  file?: MessageFile | undefined; // on row[0]: a row under a message that stands for one of its files
  about?: MessageAbout | undefined; // on row[0]: a row above a message of the assistant, which opens what it is about
}

export interface MessageAbout {
  readonly messageId: string;
  readonly about: AssistantAbout;
}

/** Long code in a reply. */
export interface FoldedCode {
  /** The same for the same code. */
  readonly id: string;
  readonly code: string;
  readonly open: boolean;
}

/** A whole table, for when only some of its columns are shown. */
export interface FullTable {
  /** The same for the same table, however wide it is drawn. */
  readonly id: string;
  readonly markdown: string;
}

/** What can be done about a failed reply, `go-on` about a chat that waits, and `browser` and `hand-back` about the pages an agent has open. */
export type WayOn = 'retry' | 'model' | 'sign-in' | 'connection' | 'permissions' | 'go-on' | 'browser' | 'hand-back' | GuideWay;

/** What can answer, to choose while nothing does: a program by its id, a sign-in, a key or a model on the computer. */
export type GuideWay = `use:${string}` | 'chatgpt' | 'key' | 'local';

/** On a row that is there only while something can be done about the reply. */
export interface OfferedWay {
  /** The reply, or what else the rows belong to that stand together: for a chat that waits, what it waits for. */
  readonly replyId: string;
  /** The chat whose agent has the browser. */
  readonly chat?: string | undefined;
  /** What the row does. The one that only tells how to choose has none. */
  readonly way?: WayOn | undefined;
  readonly reason: string;
}

/** A file that came with a message, or that a tool call brought to a reply, as the service knows it. */
export interface MessageFile {
  readonly sessionId: string;
  readonly messageId: string;
  readonly fileId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/** Text that several screen rows stand for together; rows that share the same object are one row of the table. */
export interface CopySource {
  readonly text: string;
}

export type Line = Cell[];

/** From which column to which the text of a row goes, without the mark that a selected row has in the first. */
export function textColumns(line: Line): { readonly from: number; readonly to: number } {
  const isText = ({ char }: Cell, at: number): boolean => at > 0 && char.trim() !== '';
  const from = line.findIndex(isText);
  return from < 0 ? { from: 0, to: 0 } : { from, to: line.findLastIndex(isText) + 1 };
}

/** What stood between this row and the one before when both are one line of the text that was wrapped, or else undefined. */
export const wrapJoinOf = (line: Line | undefined): string | undefined =>
  line?.[0]?.wrapJoin ?? line?.find((cell) => cell.chrome !== true)?.wrapJoin;

export type ColorCapability = 'truecolor' | 'ansi256' | 'basic16' | 'none';

export interface TerminalCapabilities {
  readonly capability: ColorCapability;
  readonly syncedOutput: boolean;
}

export interface SurfaceLayer {
  readonly x: number;
  readonly y: number;
  readonly lines: readonly Line[];
  readonly dim: boolean;
  readonly clearBlank?: boolean | undefined;
}

export interface DimGridOptions {
  readonly isLight?: boolean | undefined;
  readonly terminalBg?: string | undefined;
  readonly terminalFg?: string | undefined;
  readonly scrimColor?: string | undefined;
  readonly amount?: number | undefined;
}

export const SYNC_START = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';

export function createEmptyCell(): Cell {
  return {
    char: ' ',
    fg: '',
    bg: '',
    bold: false,
    dim: false,
    underline: false,
    italic: false,
    strikethrough: false,
  };
}

export function createTransparentCell(): Cell {
  return {
    char: '',
    fg: '',
    bg: '',
    bold: false,
    dim: false,
    underline: false,
    italic: false,
    strikethrough: false,
  };
}

export function cloneCell(c: Cell): Cell {
  return {
    char: c.char,
    fg: c.fg,
    bg: c.bg,
    bold: c.bold,
    dim: c.dim,
    underline: c.underline,
    italic: c.italic,
    strikethrough: c.strikethrough,
    ...(c.link !== undefined ? { link: c.link } : {}),
    ...(c.chosen !== undefined ? { chosen: c.chosen } : {}),
    ...(c.chrome !== undefined ? { chrome: c.chrome } : {}),
    ...(c.wrapJoin !== undefined ? { wrapJoin: c.wrapJoin } : {}),
    ...(c.verbatim !== undefined ? { verbatim: c.verbatim } : {}),
    ...(c.copyAs !== undefined ? { copyAs: c.copyAs } : {}),
    ...(c.opens !== undefined ? { opens: c.opens } : {}),
    ...(c.folds !== undefined ? { folds: c.folds } : {}),
    ...(c.offers !== undefined ? { offers: c.offers } : {}),
    ...(c.file !== undefined ? { file: c.file } : {}),
    ...(c.about !== undefined ? { about: c.about } : {}),
  };
}

export function cellsVisuallyEqual(a: Cell, b: Cell): boolean {
  return (
    a.char === b.char
    && a.fg === b.fg
    && a.bg === b.bg
    && a.bold === b.bold
    && a.dim === b.dim
    && a.underline === b.underline
    && a.italic === b.italic
    && a.strikethrough === b.strikethrough
    && (a.link ?? '') === (b.link ?? '')
  );
}

/** Truncate a single grapheme cluster to `<= MAX_CELL_CLUSTER_LENGTH` UTF-16 code units without splitting surrogate pairs. */
export function boundCellCluster(cluster: string): string {
  if (cluster.length <= MAX_CELL_CLUSTER_LENGTH) return cluster;
  let end = 0;
  while (end < cluster.length) {
    const cp = cluster.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    if (end + step > MAX_CELL_CLUSTER_LENGTH) break;
    end += step;
  }
  return cluster.slice(0, end);
}

/** One printable ASCII character. Most of what a frame draws is, and each cell of it is looked at several times. */
function isPlainChar(char: string): boolean {
  if (char.length !== 1) return false;
  const code = char.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

/** Whether a cell's glyph takes two columns. */
function isWideGlyph(char: string): boolean {
  if (char.length < 2) return char !== '' && !isPlainChar(char) && graphemeDisplayWidth(char) > 1;
  return getDisplayWidth(char) > 1;
}

/** Sanitize a single cell glyph so C0/C1/bidi characters and unbounded combining-mark clusters can never corrupt terminal state. */
export function sanitizeCellChar(raw: string): string {
  if (raw === '' || isPlainChar(raw)) return raw;
  const cleaned = raw
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  if (cleaned.length === 0) return ' ';
  return boundCellCluster(cleaned);
}

const ANSI_16_HEX: readonly string[] = [
  '#000000', '#aa0000', '#00aa00', '#aa5500', '#0000aa', '#aa00aa', '#00aaaa', '#aaaaaa',
  '#555555', '#ff5555', '#55ff55', '#ffff55', '#5555ff', '#ff55ff', '#55ffff', '#ffffff',
];

export function ansiIndexToHex(idx: number): string {
  const n = Math.max(0, Math.min(255, Math.floor(idx)));
  if (n < 16) return ANSI_16_HEX[n]!;
  if (n < 232) {
    const c = n - 16;
    const r = Math.floor(c / 36);
    const g = Math.floor((c % 36) / 6);
    const b = c % 6;
    const ch = (v: number): string => (v === 0 ? 0 : 55 + v * 40).toString(16).padStart(2, '0');
    return `#${ch(r)}${ch(g)}${ch(b)}`;
  }
  const gray = (8 + (n - 232) * 10).toString(16).padStart(2, '0');
  return `#${gray}${gray}${gray}`;
}

export function parseColorToRgb(color: string): { readonly r: number; readonly g: number; readonly b: number } | undefined {
  if (!color) return undefined;
  if (color.startsWith('#')) {
    const hex = color.slice(1);
    if (hex.length === 6 && /^[0-9a-fA-F]{6}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
      };
    }
    if (hex.length === 3 && /^[0-9a-fA-F]{3}$/.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
      };
    }
    return undefined;
  }
  if (/^\d{1,3}$/.test(color)) {
    return parseColorToRgb(ansiIndexToHex(Number.parseInt(color, 10)));
  }
  const rgbMatch = /^(\d{1,3});(\d{1,3});(\d{1,3})$/.exec(color);
  if (rgbMatch) {
    return {
      r: Math.min(255, Number.parseInt(rgbMatch[1]!, 10)),
      g: Math.min(255, Number.parseInt(rgbMatch[2]!, 10)),
      b: Math.min(255, Number.parseInt(rgbMatch[3]!, 10)),
    };
  }
  return undefined;
}

export function mixHex(baseColor: string, scrimColor: string, amount: number): string {
  const a = parseColorToRgb(baseColor);
  const b = parseColorToRgb(scrimColor);
  if (!a || !b) return baseColor || scrimColor;
  const f = Math.max(0, Math.min(1, amount));
  const r = Math.round(a.r + (b.r - a.r) * f);
  const g = Math.round(a.g + (b.g - a.g) * f);
  const bl = Math.round(a.b + (b.b - a.b) * f);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${bl.toString(16).padStart(2, '0')}`;
}

function rgbToAnsi256(r: number, g: number, b: number): number {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  const ri = Math.round((r / 255) * 5);
  const gi = Math.round((g / 255) * 5);
  const bi = Math.round((b / 255) * 5);
  return 16 + 36 * ri + 6 * gi + bi;
}

function rgbToBasic16(r: number, g: number, b: number): number {
  let best = 7;
  let bestDist = Infinity;
  for (let i = 0; i < 16; i += 1) {
    const p = parseColorToRgb(ANSI_16_HEX[i]!)!;
    const d = (r - p.r) ** 2 + (g - p.g) ** 2 + (b - p.b) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

const TRUECOLOR_TERMS = new Set([
  'xterm-ghostty', 'xterm-kitty', 'alacritty', 'foot', 'foot-extra', 'wezterm', 'contour', 'rio', 'xterm-direct',
]);
const TRUECOLOR_PROGRAMS = new Set([
  'ghostty', 'wezterm', 'iterm.app', 'vscode', 'hyper', 'tabby', 'rio', 'warpterminal',
]);

export function probeTermCaps(
  stdout: { readonly getColorDepth?: (() => number) | undefined } | undefined = process.stdout,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TerminalCapabilities {
  if (env['TERM'] === 'dumb') {
    return { capability: 'none', syncedOutput: false };
  }
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') {
    return { capability: 'none', syncedOutput: true };
  }
  const colorterm = (env['COLORTERM'] ?? '').toLowerCase();
  const term = (env['TERM'] ?? '').toLowerCase();
  const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase();
  const advertisesTruecolor =
    colorterm === 'truecolor'
    || colorterm === '24bit'
    || term.endsWith('-direct')
    || TRUECOLOR_TERMS.has(term)
    || TRUECOLOR_PROGRAMS.has(termProgram);
  if (advertisesTruecolor) {
    return { capability: 'truecolor', syncedOutput: true };
  }
  const depth = typeof stdout?.getColorDepth === 'function' ? stdout.getColorDepth() : 24;
  if (depth >= 24) return { capability: 'truecolor', syncedOutput: true };
  if (depth >= 8) return { capability: 'ansi256', syncedOutput: true };
  if (depth >= 4) return { capability: 'basic16', syncedOutput: false };
  return { capability: 'none', syncedOutput: false };
}

function emitColorSgr(color: string, isBg: boolean, cap: ColorCapability): string {
  if (cap === 'none') return '';
  if (!color) return isBg ? '49' : '39';
  const rgb = parseColorToRgb(color);
  if (!rgb) return isBg ? '49' : '39';
  if (cap === 'truecolor') {
    return `${isBg ? 48 : 38};2;${rgb.r};${rgb.g};${rgb.b}`;
  }
  if (cap === 'ansi256') {
    const idx = /^\d{1,3}$/.test(color) ? Math.min(255, Number.parseInt(color, 10)) : rgbToAnsi256(rgb.r, rgb.g, rgb.b);
    return `${isBg ? 48 : 38};5;${idx}`;
  }
  const b16 = rgbToBasic16(rgb.r, rgb.g, rgb.b);
  if (b16 < 8) return String((isBg ? 40 : 30) + b16);
  return String((isBg ? 100 : 90) + (b16 - 8));
}

/**
 * Parse an ANSI-styled string (SGR 16/256/RGB + OSC 8 hyperlinks) into a typed `Line` (`Cell[]`)
 * with wide-glyph continuation cells (`char: ''`).
 */
export function stringToLine(
  text: string,
  opts?: {
    readonly width?: number | undefined;
    readonly chrome?: boolean | undefined;
    readonly padChrome?: boolean | undefined;
    readonly wrapJoin?: string | undefined;
    readonly verbatim?: boolean | undefined;
  },
): Line {
  const cells: Line = [];
  let fg = '';
  let bg = '';
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let strikethrough = false;
  let reverse = false;
  let link: string | undefined;

  let i = 0;
  while (i < text.length) {
    if (text[i] === '\x1b') {
      // OSC 8 hyperlink: \x1b]8;params;url(\x07|\x1b\\)
      if (text[i + 1] === ']' && text.startsWith(']8;', i + 1)) {
        const bell = text.indexOf('\x07', i + 4);
        const st = text.indexOf('\x1b\\', i + 4);
        let end = -1;
        let skip = 0;
        if (bell !== -1 && (st === -1 || bell < st)) {
          end = bell;
          skip = 1;
        } else if (st !== -1) {
          end = st;
          skip = 2;
        }
        if (end !== -1) {
          const body = text.slice(i + 4, end);
          const semi = body.indexOf(';');
          const rawUrl = semi >= 0 ? body.slice(semi + 1) : '';
          link = rawUrl ? safeTerminalLink(rawUrl) : undefined;
          i = end + skip;
          continue;
        }
      }
      // CSI SGR: \x1b[...m (supports both `;` and ITU T.416 `:` subparameter delimiters)
      if (text[i + 1] === '[') {
        const m = /^\x1b\[([0-9;:]*)m/.exec(text.slice(i));
        if (m) {
          const rawTokens = m[1] ? m[1].split(';') : ['0'];
          for (let ci = 0; ci < rawTokens.length; ci += 1) {
            const tok = rawTokens[ci];
            if (tok === undefined) continue;
            if (tok.includes(':')) {
              const subs = tok.split(':');
              const head = subs[0] === '' ? 0 : Number.parseInt(subs[0]!, 10);
              if (Number.isNaN(head)) continue;
              if (head === 4) {
                const style = subs[1] === undefined || subs[1] === '' ? 1 : Number.parseInt(subs[1], 10);
                underline = !Number.isNaN(style) && style !== 0;
              } else if (head === 38 || head === 48) {
                const isBg = head === 48;
                const mode = subs[1] !== undefined && subs[1] !== '' ? Number.parseInt(subs[1], 10) : NaN;
                if (mode === 5 && subs[2] !== undefined && subs[2] !== '') {
                  const idxNum = Number.parseInt(subs[2], 10);
                  if (!Number.isNaN(idxNum)) {
                    const idx = String(Math.max(0, Math.min(255, idxNum)));
                    if (isBg) bg = idx;
                    else fg = idx;
                  }
                } else if (mode === 2) {
                  // ITU T.416 supports both `38:2:<colorspace>:r:g:b` (6+ parts) and shorthand `38:2:r:g:b` (5 parts)
                  const hasCs = subs.length >= 6;
                  const rRaw = hasCs ? subs[3] : subs[2];
                  const gRaw = hasCs ? subs[4] : subs[3];
                  const bRaw = hasCs ? subs[5] : subs[4];
                  if (rRaw !== undefined && gRaw !== undefined && bRaw !== undefined) {
                    const r = Number.parseInt(rRaw, 10);
                    const g = Number.parseInt(gRaw, 10);
                    const b = Number.parseInt(bRaw, 10);
                    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
                      const hex = `#${Math.max(0, Math.min(255, r)).toString(16).padStart(2, '0')}${Math.max(0, Math.min(255, g)).toString(16).padStart(2, '0')}${Math.max(0, Math.min(255, b)).toString(16).padStart(2, '0')}`;
                      if (isBg) bg = hex;
                      else fg = hex;
                    }
                  }
                }
              }
              continue;
            }
            const c = tok === '' ? 0 : Number.parseInt(tok, 10);
            if (Number.isNaN(c)) continue;
            if (c === 0) {
              fg = '';
              bg = '';
              bold = false;
              dim = false;
              italic = false;
              underline = false;
              strikethrough = false;
              reverse = false;
            } else if (c === 1) bold = true;
            else if (c === 2) dim = true;
            else if (c === 3) italic = true;
            else if (c === 4) underline = true;
            else if (c === 7) reverse = true;
            else if (c === 9) strikethrough = true;
            else if (c === 22) { bold = false; dim = false; }
            else if (c === 23) italic = false;
            else if (c === 24) underline = false;
            else if (c === 27) reverse = false;
            else if (c === 29) strikethrough = false;
            else if (c === 39) fg = '';
            else if (c === 49) bg = '';
            else if (c >= 30 && c <= 37) fg = String(c - 30);
            else if (c >= 90 && c <= 97) fg = String(c - 90 + 8);
            else if (c >= 40 && c <= 47) bg = String(c - 40);
            else if (c >= 100 && c <= 107) bg = String(c - 100 + 8);
            else if (c === 38 || c === 48 || c === 58) {
              const isBg = c === 48;
              const isUnderlineColor = c === 58;
              const modeRaw = rawTokens[ci + 1];
              const mode = modeRaw !== undefined && !modeRaw.includes(':') ? Number.parseInt(modeRaw, 10) : NaN;
              if (mode === 5 && rawTokens[ci + 2] !== undefined && !rawTokens[ci + 2]!.includes(':')) {
                if (!isUnderlineColor) {
                  const idxNum = Number.parseInt(rawTokens[ci + 2]!, 10);
                  if (!Number.isNaN(idxNum)) {
                    const idx = String(Math.max(0, Math.min(255, idxNum)));
                    if (isBg) bg = idx;
                    else fg = idx;
                  }
                }
                ci += 2;
              } else if (
                mode === 2
                && rawTokens[ci + 2] !== undefined && !rawTokens[ci + 2]!.includes(':')
                && rawTokens[ci + 3] !== undefined && !rawTokens[ci + 3]!.includes(':')
                && rawTokens[ci + 4] !== undefined && !rawTokens[ci + 4]!.includes(':')
              ) {
                if (!isUnderlineColor) {
                  const rNum = Number.parseInt(rawTokens[ci + 2]!, 10);
                  const gNum = Number.parseInt(rawTokens[ci + 3]!, 10);
                  const bNum = Number.parseInt(rawTokens[ci + 4]!, 10);
                  if (!Number.isNaN(rNum) && !Number.isNaN(gNum) && !Number.isNaN(bNum)) {
                    const r = Math.max(0, Math.min(255, rNum));
                    const g = Math.max(0, Math.min(255, gNum));
                    const b = Math.max(0, Math.min(255, bNum));
                    const hex = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
                    if (isBg) bg = hex;
                    else fg = hex;
                  }
                }
                ci += 4;
              }
            }
          }
          i += m[0].length;
          continue;
        }
        // Skip any other non-SGR CSI sequence safely
        const otherCsi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(text.slice(i));
        if (otherCsi) {
          i += otherCsi[0].length;
          continue;
        }
      }
      // Skip any non-OSC-8 OSC, APC (`\x1b_`), DCS (`\x1bP`), PM (`\x1b^`), or SOS (`\x1bX`) sequence completely
      if (text[i + 1] === ']' || text[i + 1] === '_' || text[i + 1] === 'P' || text[i + 1] === '^' || text[i + 1] === 'X') {
        const bell = text.indexOf('\x07', i + 2);
        const st = text.indexOf('\x1b\\', i + 2);
        if (bell !== -1 && (st === -1 || bell < st)) {
          i = bell + 1;
          continue;
        }
        if (st !== -1) {
          i = st + 2;
          continue;
        }
        // Unterminated OSC/APC/DCS/PM: discard remainder safely
        i = text.length;
        continue;
      }
      // Skip 2-byte / nF ESC sequences (e.g. `\x1bc` RIS, `\x1b7` DECSC, `\x1b(B` G0 charset)
      const nfEsc = /^\x1b[ -/]*[0-~]/.exec(text.slice(i));
      if (nfEsc) {
        i += nfEsc[0].length;
        continue;
      }
      i += 1;
      continue;
    }

    const nextEsc = text.indexOf('\x1b', i);
    const spanEnd = nextEsc === -1 ? text.length : nextEsc;
    const span = text.slice(i, spanEnd);
    i = spanEnd;
    let widthOverflow = false;

    for (const cluster of segmentGraphemes(span)) {
      const cp = cluster.codePointAt(0)!;
      if (cp === 0x09) {
        const effectiveFg = reverse ? (bg || '#111111') : fg;
        const effectiveBg = reverse ? (fg || '#e5e7eb') : bg;
        for (let t = 0; t < TAB_WIDTH; t += 1) {
          if (opts?.width !== undefined && cells.length + 1 > opts.width) {
            widthOverflow = true;
            break;
          }
          cells.push({
            char: ' ',
            fg: effectiveFg,
            bg: effectiveBg,
            bold,
            dim,
            underline,
            italic,
            strikethrough,
            ...(link !== undefined ? { link } : {}),
            ...(opts?.chrome ? { chrome: true } : {}),
          });
        }
        if (widthOverflow) break;
        continue;
      }

      const rawW = graphemeDisplayWidth(cluster);
      if (rawW === 0) {
        // Drop C0/C1 control chars and Unicode bidi overrides so they never leak into cells/clipboard
        if (
          cp < 0x20
          || (cp >= 0x7f && cp < 0xa0)
          || (cp >= 0x202a && cp <= 0x202e)
          || (cp >= 0x2066 && cp <= 0x2069)
        ) {
          continue;
        }
        // Attach standalone combining mark / VS16 / ZWJ to preceding lead cell
        // (bounded in length & O(1) to prevent quadratic CPU / unbounded single-cell memory DoS).
        if (cells.length > 0) {
          const last = cells[cells.length - 1]!;
          if (last.char !== '') {
            const attached = appendZeroWidthCluster(last.char, cluster, false);
            if (attached.widened) {
              if (opts?.width !== undefined && cells.length + 1 > opts.width) {
                cells.pop();
                widthOverflow = true;
                break;
              }
              last.char = attached.char;
              cells.push({
                ...last,
                char: '',
              });
            } else {
              last.char = attached.char;
            }
          } else if (cells.length >= 2 && cells[cells.length - 2]!.char !== '') {
            cells[cells.length - 2]!.char = appendZeroWidthCluster(cells[cells.length - 2]!.char, cluster, true).char;
          }
        }
        continue;
      }

      const safeCh = sanitizeCellChar(cluster);
      const w = Math.max(1, graphemeDisplayWidth(safeCh));
      if (opts?.width !== undefined && cells.length + w > opts.width) {
        widthOverflow = true;
        break;
      }

      const effectiveFg = reverse ? (bg || '#111111') : fg;
      const effectiveBg = reverse ? (fg || '#e5e7eb') : bg;
      const cell: Cell = {
        char: safeCh,
        fg: effectiveFg,
        bg: effectiveBg,
        bold,
        dim,
        underline,
        italic,
        strikethrough,
        ...(link !== undefined ? { link } : {}),
        ...(opts?.chrome ? { chrome: true } : {}),
      };
      cells.push(cell);
      if (w === 2) {
        cells.push({
          char: '',
          fg: effectiveFg,
          bg: effectiveBg,
          bold,
          dim,
          underline,
          italic,
          strikethrough,
          ...(link !== undefined ? { link } : {}),
          ...(opts?.chrome ? { chrome: true } : {}),
        });
      }
    }
    if (widthOverflow) break;
  }

  if (opts?.width !== undefined) {
    while (cells.length < opts.width) {
      const empty = createEmptyCell();
      if (opts.chrome || opts.padChrome) empty.chrome = true;
      cells.push(empty);
    }
    if (cells.length > opts.width) {
      cells.length = opts.width;
      // Avoid orphan half of a wide glyph at right clip boundary
      const last = cells[cells.length - 1];
      if (last && isWideGlyph(last.char)) {
        last.char = ' ';
      }
    }
  }

  if (cells.length > 0) {
    if (opts?.wrapJoin !== undefined) cells[0]!.wrapJoin = opts.wrapJoin;
    if (opts?.verbatim !== undefined) cells[0]!.verbatim = opts.verbatim;
  }

  return cells;
}

/** Maximum UTF-16 code units permitted inside a single terminal cell cluster. */
export const MAX_CELL_CLUSTER_LENGTH = 32;

/** Maximum terminal dimension (cols or rows) accepted by grid/surface allocators. */
export const MAX_TERMINAL_DIMENSION = 4096;

/** Clamp an untrusted terminal dimension to a finite integer within `[min, max]`. */
export function clampTerminalDimension(
  value: number,
  fallback = 1,
  max = MAX_TERMINAL_DIMENSION,
  min = 1,
): number {
  if (!Number.isFinite(value)) return Math.max(min, Math.min(max, Math.floor(fallback)));
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function clusterMayWidenCell(cluster: string): boolean {
  for (let i = 0; i < cluster.length; ) {
    const cp = cluster.codePointAt(i)!;
    if (
      cp === 0xfe0f // VS16 (emoji presentation)
      || cp === 0x200d // ZWJ
      || cp === 0x20e3 // Combining Enclosing Keycap
      || (cp >= 0x1f3fb && cp <= 0x1f3ff) // Fitzpatrick skin-tone modifiers
      || (cp >= 0x1f1e6 && cp <= 0x1f1ff) // Regional Indicator Symbols
    ) {
      return true;
    }
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

/**
 * Attach a zero-width grapheme cluster onto an existing lead cell character with O(1) bounded
 * work and bounded per-cell memory (`MAX_CELL_CLUSTER_LENGTH`).
 */
export function appendZeroWidthCluster(
  prevChar: string,
  cluster: string,
  alreadyWide: boolean,
): { readonly char: string; readonly widened: boolean } {
  if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(cluster)) {
    return { char: prevChar, widened: false };
  }
  if (prevChar.length >= MAX_CELL_CLUSTER_LENGTH || prevChar.length + cluster.length > MAX_CELL_CLUSTER_LENGTH) {
    return { char: prevChar, widened: false };
  }
  const merged = prevChar + cluster;
  if (alreadyWide || !clusterMayWidenCell(cluster)) {
    return { char: merged, widened: false };
  }
  const prevW = graphemeDisplayWidth(prevChar);
  if (prevW >= 2) {
    return { char: merged, widened: false };
  }
  const nextW = graphemeDisplayWidth(merged);
  return { char: merged, widened: nextW >= 2 };
}

/**
 * Copy-on-Write 2D terminal cell grid.
 * `reset(w, h, source)` aliases unchanged rows with zero per-cell allocation; mutating writes
 * lazily clone only touched rows and mark `dirtyRows[y] = true` only when visual content changes.
 */
export class TerminalBuffer {
  width: number;
  height: number;
  cells: Line[];
  dirtyRows: boolean[];
  private sharedRows: boolean[];

  constructor(width: number, height: number, initialRows?: readonly Line[] | undefined) {
    this.width = clampTerminalDimension(width, 1);
    this.height = clampTerminalDimension(height, 1);
    if (initialRows && initialRows.length === this.height) {
      this.cells = new Array<Line>(this.height);
      this.sharedRows = new Array<boolean>(this.height);
      for (let y = 0; y < this.height; y += 1) {
        const incoming = initialRows[y]!;
        if (incoming.length === this.width) {
          this.cells[y] = incoming;
          this.sharedRows[y] = true;
        } else {
          const row = Array.from({ length: this.width }, (_, x) =>
            x < incoming.length ? cloneCell(incoming[x]!) : createEmptyCell(),
          );
          this.cells[y] = row;
          this.sharedRows[y] = false;
        }
      }
      this.dirtyRows = new Array<boolean>(this.height).fill(true);
      return;
    }
    this.cells = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, () => createEmptyCell()),
    );
    this.dirtyRows = new Array<boolean>(this.height).fill(true);
    this.sharedRows = new Array<boolean>(this.height).fill(false);
  }

  reset(width: number, height: number, source?: TerminalBuffer | null): void {
    const w = clampTerminalDimension(width, 1);
    const h = clampTerminalDimension(height, 1);
    if (source && source.width === w && source.height === h) {
      this.width = w;
      this.height = h;
      this.cells = source.cells.slice();
      this.dirtyRows = new Array<boolean>(h).fill(false);
      this.sharedRows = new Array<boolean>(h).fill(true);
      source.sharedRows.fill(true);
      return;
    }
    this.width = w;
    this.height = h;
    this.cells = Array.from({ length: h }, () =>
      Array.from({ length: w }, () => createEmptyCell()),
    );
    this.dirtyRows = new Array<boolean>(h).fill(true);
    this.sharedRows = new Array<boolean>(h).fill(false);
  }

  private ensureOwnRow(y: number): Line {
    if (this.sharedRows[y]) {
      this.cells[y] = this.cells[y]!.map(cloneCell);
      this.sharedRows[y] = false;
    }
    return this.cells[y]!;
  }

  getCell(x: number, y: number): Cell | undefined {
    if (y < 0 || y >= this.height || x < 0 || x >= this.width) return undefined;
    return this.cells[y]![x];
  }

  setCell(x: number, y: number, next: Cell): void {
    if (y < 0 || y >= this.height || x < 0 || x >= this.width) return;
    const current = this.cells[y]![x]!;
    const safeNextChar = next.char === '' ? '' : sanitizeCellChar(next.char);
    const sanitizedNext: Cell = safeNextChar === next.char ? next : { ...next, char: safeNextChar };
    const nextIsWide = isWideGlyph(sanitizedNext.char);
    const adjusted: Cell =
      nextIsWide && x === this.width - 1
        ? { ...sanitizedNext, char: ' ' }
        : sanitizedNext;
    const adjustedIsWide = nextIsWide && adjusted === sanitizedNext;
    if (
      cellsVisuallyEqual(current, adjusted)
      && current.chrome === adjusted.chrome
      && current.wrapJoin === adjusted.wrapJoin
      && current.verbatim === adjusted.verbatim
    ) {
      return;
    }
    const row = this.ensureOwnRow(y);
    const prevWasWide = isWideGlyph(current.char);
    const prevWasCont = current.char === '';

    // Repair split wide glyphs when overwriting either half with an incompatible cell
    if (prevWasWide && !adjustedIsWide && x + 1 < this.width && row[x + 1]!.char === '') {
      row[x + 1] = { ...row[x + 1]!, char: ' ' };
    }
    if (prevWasCont && adjusted.char !== '' && x > 0) {
      const left = row[x - 1]!;
      if (isWideGlyph(left.char)) {
        row[x - 1] = { ...left, char: ' ' };
      }
    }

    row[x] = cloneCell(adjusted);
    if (adjustedIsWide && x + 1 < this.width) {
      // If overwriting a wide glyph at x+1, repair its continuation at x+2
      const right = row[x + 1]!;
      if (isWideGlyph(right.char) && x + 2 < this.width && row[x + 2]!.char === '') {
        row[x + 2] = { ...row[x + 2]!, char: ' ' };
      }
      row[x + 1] = { ...cloneCell(adjusted), char: '' };
    }
    this.dirtyRows[y] = true;
  }

  blitLine(y: number, incoming: Line): void {
    if (y < 0 || y >= this.height) return;
    const current = this.cells[y]!;
    let matches = true;
    for (let x = 0; x < this.width; x += 1) {
      const inc = x < incoming.length ? incoming[x]! : createEmptyCell();
      const cur = current[x]!;
      if (
        !cellsVisuallyEqual(cur, inc)
        || cur.chrome !== inc.chrome
        || cur.wrapJoin !== inc.wrapJoin
        || cur.verbatim !== inc.verbatim
      ) {
        matches = false;
        break;
      }
    }
    if (matches) return;
    const row = this.ensureOwnRow(y);
    for (let x = 0; x < this.width; x += 1) {
      const c = x < incoming.length ? cloneCell(incoming[x]!) : createEmptyCell();
      // Never place a 2-column wide lead glyph at the rightmost column without its continuation cell
      if (x === this.width - 1 && isWideGlyph(c.char)) {
        c.char = ' ';
      }
      row[x] = c;
    }
    this.dirtyRows[y] = true;
  }

  /** Puts a whole row in, which is not changed afterwards: a later write copies it first. */
  shareRow(y: number, row: Line): void {
    this.cells[y] = row;
    this.sharedRows[y] = true;
    this.dirtyRows[y] = true;
  }

  clearDirty(): void {
    this.dirtyRows.fill(false);
  }

  markAllDirty(): void {
    this.dirtyRows.fill(true);
  }
}

/** The rows as they look under a screen. Behind an open one most stay the same from frame to frame, and each is dimmed once. */
let dimmed: { readonly by: string; readonly rows: WeakMap<Line, Line> } | undefined;

/**
 * Dim every cell in `grid` toward a scrim color (dark mode: `#000000` @ 0.62; light mode: `#1f2328` @ 0.38)
 * with per-pass color memoization, forcing `bold: false`.
 */
export function dimGrid(grid: TerminalBuffer, opts?: DimGridOptions): void {
  const isLight = Boolean(opts?.isLight);
  const scrim = opts?.scrimColor ?? (isLight ? '#1f2328' : '#000000');
  const amount = opts?.amount ?? (isLight ? 0.38 : 0.62);
  const fallbackBg = opts?.terminalBg ?? (isLight ? '#ffffff' : '#0d1117');
  const fallbackFg = opts?.terminalFg ?? (isLight ? '#1f2328' : '#e6edf3');
  const by = [scrim, amount, fallbackBg, fallbackFg].join(' ');
  if (dimmed?.by !== by) dimmed = { by, rows: new WeakMap() };
  const { rows } = dimmed;
  const memo = new Map<string, string>();

  const blend = (color: string, fallback: string): string => {
    const key = color || `__fb:${fallback}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const mixed = mixHex(color || fallback, scrim, amount);
    memo.set(key, mixed);
    return mixed;
  };

  const dimRow = (row: Line): Line => {
    const cells: Line = [];
    for (const { char, ...look } of row) {
      const lead = cells.at(-1);
      // The second half of a wide glyph looks like the first.
      if (char === '' && lead && isWideGlyph(lead.char)) {
        cells.push({ ...lead, char: '' });
        continue;
      }
      cells.push({ ...look, char: sanitizeCellChar(char), fg: blend(look.fg, fallbackFg), bg: blend(look.bg, fallbackBg), bold: false });
    }
    return cells;
  };

  for (let y = 0; y < grid.height; y += 1) {
    const row = grid.cells[y]!;
    let now = rows.get(row);
    if (!now) {
      now = dimRow(row);
      rows.set(row, now);
    }
    grid.shareRow(y, now);
  }
}

/**
 * Stamp a `SurfaceLayer` onto `grid` with:
 * - transparent cell skipping (`char === '' && fg === '' && bg === ''`)
 * - underlying `bg` preservation when layer cell has `bg === ''` (enables half-block `▄`/`▀` modal caps)
 * - wide-glyph boundary repair on left/right edges
 * - outward `clearGlyphs` on dimmed modal rows so transcript glyphs beside the modal cannot bleed through.
 */
export function stampLayer(grid: TerminalBuffer, layer: SurfaceLayer): void {
  for (let r = 0; r < layer.lines.length; r += 1) {
    const y = layer.y + r;
    if (y < 0 || y >= grid.height) continue;
    const line = layer.lines[r]!;
    let firstX = -1;
    let lastX = -1;

    const writtenXs = new Set<number>();
    for (let q = 0; q < line.length; q += 1) {
      const x = layer.x + q;
      if (x < 0 || x >= grid.width) continue;
      const cell = line[q]!;
      const isWideContinuation =
        cell.char === ''
        && q > 0
        && isWideGlyph(line[q - 1]!.char);
      // Transparent cell: skip (NEVER skip an unstyled wide-glyph continuation cell!)
      if (!isWideContinuation && cell.char === '' && cell.fg === '' && cell.bg === '') {
        continue;
      }
      if (firstX === -1) firstX = x;
      lastX = x;
      writtenXs.add(x);

      const under = grid.getCell(x, y) ?? createEmptyCell();
      if (layer.clearBlank && cell.char === ' ' && cell.bg === '') {
        grid.setCell(x, y, createEmptyCell());
        continue;
      }
      const safeChar =
        (x === grid.width - 1 && isWideGlyph(cell.char))
        || (isWideContinuation && x === 0)
          ? ' '
          : cell.char;
      grid.setCell(x, y, {
        ...cell,
        char: safeChar,
        bg: cell.bg === '' ? under.bg : cell.bg,
      });
    }

    if (firstX === -1 || lastX === -1) continue;

    // Repair split wide glyphs on EVERY opaque-to-transparent boundary (outer edges AND internal transparent gaps)
    for (const wx of writtenXs) {
      if (wx > 0 && !writtenXs.has(wx - 1)) {
        const left = grid.getCell(wx - 1, y);
        if (left && isWideGlyph(left.char)) {
          grid.setCell(wx - 1, y, { ...left, char: ' ' });
        }
      }
      if (wx + 1 < grid.width && !writtenXs.has(wx + 1)) {
        const right = grid.getCell(wx + 1, y);
        if (right && right.char === '') {
          grid.setCell(wx + 1, y, { ...right, char: ' ' });
        }
      }
    }

    // Clear glyphs outward on dimmed modal rows while keeping dimmed background
    if (layer.dim) {
      for (let x = firstX - 1; x >= 0; x -= 1) {
        const c = grid.getCell(x, y);
        if (c && c.char !== ' ') grid.setCell(x, y, { ...c, char: ' ', link: undefined });
      }
      for (let x = lastX + 1; x < grid.width; x += 1) {
        const c = grid.getCell(x, y);
        if (c && c.char !== ' ') grid.setCell(x, y, { ...c, char: ' ', link: undefined });
      }
    }
  }
}

export function composeLayers(
  grid: TerminalBuffer,
  layers: readonly SurfaceLayer[],
  dimOpts?: DimGridOptions,
): void {
  for (const layer of layers) {
    if (layer.dim) {
      dimGrid(grid, dimOpts);
    }
    stampLayer(grid, layer);
  }
}

/**
 * Differential cell-to-ANSI emitter with run-coalescing, dirty-row skipping,
 * wide-glyph continuation skipping, color downsampling, safe OSC 8 hyperlinks,
 * and DEC 2026 synchronized output framing.
 */
export class DiffEngine {
  private lastFg = '';
  private lastBg = '';
  private lastBold = false;
  private lastDim = false;
  private lastUnderline = false;
  private lastItalic = false;
  private lastStrikethrough = false;
  private lastLink = '';

  constructor(private caps: TerminalCapabilities = probeTermCaps()) {}

  setCapabilities(caps: TerminalCapabilities): void {
    this.caps = caps;
    this.reset();
  }

  getCapabilities(): TerminalCapabilities {
    return this.caps;
  }

  reset(): void {
    this.lastFg = '';
    this.lastBg = '';
    this.lastBold = false;
    this.lastDim = false;
    this.lastUnderline = false;
    this.lastItalic = false;
    this.lastStrikethrough = false;
    this.lastLink = '';
  }

  diff(
    oldBuf: TerminalBuffer | null,
    newBuf: TerminalBuffer,
    cursor?: { readonly row: number; readonly col: number; readonly visible: boolean },
    clearScreen = false,
  ): string {
    const fullRedraw = clearScreen || !oldBuf || oldBuf.width !== newBuf.width || oldBuf.height !== newBuf.height;
    if (fullRedraw) this.reset();

    const parts: string[] = [];
    if (clearScreen) {
      parts.push('\x1b[H\x1b[2J');
    }
    let lastEmitX = -2;
    let lastEmitY = -2;
    const colorCap = this.caps.capability;
    let isTurned = false;

    for (let y = 0; y < newBuf.height; y += 1) {
      if (!fullRedraw && !newBuf.dirtyRows[y] && !(oldBuf?.dirtyRows[y] ?? true)) {
        continue;
      }
      const newRow = newBuf.cells[y]!;
      const oldRow = fullRedraw ? null : oldBuf!.cells[y]!;
      if (oldRow === newRow) {
        continue;
      }

      for (let x = 0; x < newBuf.width; x += 1) {
        const nc = newRow[x]!;
        const rawCh = nc.char;
        const isAsciiPrintable = rawCh.length === 1 && rawCh.charCodeAt(0) >= 0x20 && rawCh.charCodeAt(0) <= 0x7e;
        if (isAsciiPrintable) {
          if (oldRow && cellsVisuallyEqual(oldRow[x]!, nc)) {
            continue;
          }
        } else if (rawCh === '') {
          const prevCell = x > 0 ? newRow[x - 1] : undefined;
          if (prevCell && isWideGlyph(sanitizeCellChar(prevCell.char))) {
            // Wide-glyph continuation cell: terminal cursor already advanced 2 cols on lead cell
            continue;
          }
        }
        const safeChar = isAsciiPrintable ? rawCh : (rawCh === '' ? ' ' : sanitizeCellChar(rawCh));
        const isWideLead = isWideGlyph(safeChar);
        const contChanged =
          isWideLead
          && oldRow !== null
          && x + 1 < newBuf.width
          && !cellsVisuallyEqual(oldRow[x + 1]!, newRow[x + 1]!);
        if (!isAsciiPrintable && oldRow && cellsVisuallyEqual(oldRow[x]!, nc) && rawCh !== '' && !contChanged) {
          continue;
        }

        const safeLink = colorCap === 'none' ? '' : (safeTerminalLink(nc.link) ?? '');
        let sgrOut = '';
        if (colorCap !== 'none') {
          const sgrCodes: string[] = [];
          const needReset =
            (this.lastBold && !nc.bold)
            || (this.lastDim && !nc.dim)
            || (this.lastUnderline && !nc.underline)
            || (this.lastItalic && !nc.italic)
            || (this.lastStrikethrough && !nc.strikethrough);
          if (needReset) {
            sgrCodes.push('0');
            this.lastFg = '';
            this.lastBg = '';
            this.lastBold = false;
            this.lastDim = false;
            this.lastUnderline = false;
            this.lastItalic = false;
            this.lastStrikethrough = false;
          }
          if (nc.bold && !this.lastBold) { sgrCodes.push('1'); this.lastBold = true; }
          if (nc.dim && !this.lastDim) { sgrCodes.push('2'); this.lastDim = true; }
          if (nc.italic && !this.lastItalic) { sgrCodes.push('3'); this.lastItalic = true; }
          if (nc.underline && !this.lastUnderline) { sgrCodes.push('4'); this.lastUnderline = true; }
          if (nc.strikethrough && !this.lastStrikethrough) { sgrCodes.push('9'); this.lastStrikethrough = true; }
          if (nc.fg !== this.lastFg) {
            sgrCodes.push(emitColorSgr(nc.fg, false, colorCap));
            this.lastFg = nc.fg;
          }
          if (nc.bg !== this.lastBg) {
            sgrCodes.push(emitColorSgr(nc.bg, true, colorCap));
            this.lastBg = nc.bg;
          }
          if (sgrCodes.length > 0) {
            sgrOut = `\x1b[${sgrCodes.join(';')}m`;
          }
        } else if ((nc.chosen === true) !== isTurned) {
          isTurned = !isTurned;
          sgrOut = isTurned ? '\x1b[7m' : '\x1b[27m';
        }

        let linkOut = '';
        if (safeLink !== this.lastLink) {
          linkOut = safeLink ? `\x1b]8;;${safeLink}\x1b\\` : '\x1b]8;;\x1b\\';
          this.lastLink = safeLink;
        }

        const charWidth = isAsciiPrintable ? 1 : Math.max(1, getDisplayWidth(safeChar));
        if (lastEmitY === y && lastEmitX === x) {
          parts.push(`${linkOut}${sgrOut}${safeChar}`);
        } else {
          parts.push(`\x1b[${y + 1};${x + 1}H${linkOut}${sgrOut}${safeChar}`);
        }
        lastEmitY = y;
        // Terminals disagree on how wide characters made of several are, so what comes next is placed by itself.
        lastEmitX = safeChar.length > 1 && [...safeChar].length > 1 ? -2 : x + charWidth;
      }
    }

    if (this.lastLink) {
      parts.push('\x1b]8;;\x1b\\');
      this.lastLink = '';
    }
    if (isTurned) parts.push('\x1b[27m');
    if (parts.length > 0 && colorCap !== 'none') {
      parts.push('\x1b[0m');
      this.reset();
    }

    if (cursor) {
      if (cursor.visible) {
        parts.push(`\x1b[${cursor.row};${cursor.col}H\x1b[?25h`);
      } else {
        parts.push('\x1b[?25l');
      }
    }

    if (parts.length === 0) return '';
    const body = parts.join('');
    return this.caps.syncedOutput ? `${SYNC_START}${body}${SYNC_END}` : body;
  }
}
