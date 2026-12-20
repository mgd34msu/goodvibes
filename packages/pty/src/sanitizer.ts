import type { StreamingSecretScrubber } from '@goodvibes/redaction';

export interface VtScreenState {
  rows: string[][];
  row: number;
  col: number;
  savedRow?: number | undefined;
  savedCol?: number | undefined;
  lastChar: string;
}

export interface EscapeStripState {
  pendingEsc?: boolean | undefined;
  pendingCsi?: string | undefined;
  pendingCharsetEsc?: '(' | ')' | undefined;
  inDangerousEscape?: boolean | undefined;
  inDangerousEscapeIsOsc?: boolean | undefined;
  dangerousEscapeSawEsc?: boolean | undefined;
  inC1Csi?: boolean | undefined;
  scrubber?: StreamingSecretScrubber | undefined;
  lineStartScrubber?: StreamingSecretScrubber | undefined;
  latestSecrets?: readonly string[] | undefined;
  vtPendingCr?: boolean | undefined;
  vtLineRaw?: string | undefined;
  vtLineEmitted?: string | undefined;
  vtLineVisibleLen?: number | undefined;
  vtLineHasEdit?: boolean | undefined;
  vtLinePushedToScrubber?: boolean | undefined;
  vtLineTruncated?: boolean | undefined;
  vtLineEvictedInPem?: boolean | undefined;
  vtLineEvictedQuoteChar?: '"' | "'" | undefined;
  vtLineEvictedQuoteEscaped?: boolean | undefined;
  vtLineStartInPemBlock?: boolean | undefined;
  vtInPemBlock?: boolean | undefined;
  vtCommittedTail?: string | undefined;
  vtOpenQuoteChar?: '"' | "'" | undefined;
  vtOpenQuoteEscaped?: boolean | undefined;
  vtPartialPending?: string | undefined;
  vtScreen?: VtScreenState | undefined;
  vtScreenUsedVerticalEdit?: boolean | undefined;
}

export const DANGEROUS_ESCAPE_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c|$)|[\x90\x98\x9d\x9e\x9f][\s\S]*?(?:\x9c|\x07|\x1b\\|$)/g;
export const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
export const ANSI_TWO_BYTE_RE = /\x1b(?:[()][A-Za-z0-9]|[@-Z\\-_])/g;
export const UNSAFE_CTRL_RE = /[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
export const MAX_VT_LINE_TRACK_CHARS = 8 * 1024;
export const MAX_STREAM_VT_SCREEN_ROWS = 200;
const MAX_SANITIZE_VT_SCREEN_ROWS = 16_384;
const MAX_PENDING_CSI_BYTES = 64;
export const VT_LINE_EDIT_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[ABCDEFGHIJKLMPSTXZ@`abdfsu]/;
export const VT_LINE_EDIT_TWO_BYTE_RE = /\x1b[78DEM]/;
export const VT_VERTICAL_SCREEN_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[ABEFHJLMSTdfsu]|\x1b[78DEM]/;

function isDangerousC1Introducer(ch: string): boolean {
  return ch === '\x9d' || ch === '\x90' || ch === '\x98' || ch === '\x9e' || ch === '\x9f';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Keep up to `maxChars` trailing UTF-16 code units without starting on an orphaned low surrogate. */
export function sliceTailSafeUtf16(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  if (maxChars <= 0) return '';
  let start = str.length - maxChars;
  if (
    start > 0
    && start < str.length
    && isLowSurrogate(str.charCodeAt(start))
    && isHighSurrogate(str.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  return str.slice(start);
}

/** Adjust a split boundary `end` within `[minEnd, str.length]` so a UTF-16 surrogate pair is never split. */
export function adjustSplitIndexSafeUtf16(str: string, end: number, minEnd: number): number {
  if (
    end > minEnd
    && end < str.length
    && isHighSurrogate(str.charCodeAt(end - 1))
    && isLowSurrogate(str.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function isUnsafeStreamingCtrlCode(code: number): boolean {
  return (
    code <= 0x07
    || code === 0x0b
    || code === 0x0c
    || (code >= 0x0e && code <= 0x1a)
    || (code >= 0x1c && code <= 0x1f)
    || (code >= 0x7f && code <= 0x9f)
  );
}

/**
 * Stateful streaming sanitizer that strips dangerous terminal control sequences
 * (OSC 52 clipboard/title injection, DCS/APC/PM/SOS payloads, and their 8-bit C1 forms
 * including `\x90` DCS, `\x98` SOS, `\x9b` CSI, `\x9c` ST, `\x9d` OSC, `\x9e` PM, `\x9f` APC)
 * even when split arbitrarily across chunk boundaries or preceded by a stray ESC (`\x1b\x9d...`),
 * while preserving printable text and benign 7-bit SGR codes.
 */
export function stripDangerousTerminalEscapesStreaming(
  state: EscapeStripState,
  raw: string,
): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);

    if (state.inC1Csi) {
      if (code >= 0x20 && code <= 0x3f) {
        continue;
      }
      state.inC1Csi = false;
      if (code >= 0x40 && code <= 0x7e) {
        continue;
      }
      if (ch === '\x1b' || (code >= 0x80 && code <= 0x9f)) {
        i -= 1;
      }
      continue;
    }

    if (state.pendingCsi !== undefined) {
      if (code >= 0x20 && code <= 0x3f) {
        if (state.pendingCsi.length < MAX_PENDING_CSI_BYTES) {
          state.pendingCsi += ch;
        } else {
          // Overlong malformed CSI: discard prefix and drain remaining CSI bytes safely.
          state.pendingCsi = undefined;
          state.inC1Csi = true;
        }
        continue;
      }
      const prefix = state.pendingCsi;
      state.pendingCsi = undefined;
      if (code >= 0x40 && code <= 0x7e) {
        out += `${prefix}${ch}`;
        continue;
      }
      // Interrupted / malformed CSI: drop incomplete prefix and re-process this byte.
      i -= 1;
      continue;
    }

    if (state.pendingCharsetEsc !== undefined) {
      const designator = state.pendingCharsetEsc;
      state.pendingCharsetEsc = undefined;
      if (
        ch === '\x1b'
        || isDangerousC1Introducer(ch)
        || ch === '\x9b'
        || ch === '\x9c'
        || isUnsafeStreamingCtrlCode(code)
      ) {
        i -= 1;
        continue;
      }
      out += `\x1b${designator}${ch}`;
      continue;
    }

    if (state.inDangerousEscape) {
      if (state.dangerousEscapeSawEsc) {
        state.dangerousEscapeSawEsc = false;
        if (ch === '\\' || ch === '\x9c' || (ch === '\x07' && state.inDangerousEscapeIsOsc !== false)) {
          state.inDangerousEscape = false;
          state.inDangerousEscapeIsOsc = false;
        } else if (ch === '\x1b') {
          state.dangerousEscapeSawEsc = true;
        } else if (isDangerousC1Introducer(ch)) {
          state.inDangerousEscapeIsOsc = ch === '\x9d';
        }
        continue;
      }
      if (ch === '\x9c' || (ch === '\x07' && state.inDangerousEscapeIsOsc !== false)) {
        state.inDangerousEscape = false;
        state.inDangerousEscapeIsOsc = false;
      } else if (ch === '\x1b') {
        state.dangerousEscapeSawEsc = true;
      } else if (isDangerousC1Introducer(ch)) {
        state.inDangerousEscapeIsOsc = ch === '\x9d';
      }
      continue;
    }

    if (state.pendingEsc) {
      state.pendingEsc = false;
      if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
        state.inDangerousEscape = true;
        state.inDangerousEscapeIsOsc = ch === ']';
        state.dangerousEscapeSawEsc = false;
        continue;
      }
      if (ch === '[') {
        // Buffer 7-bit CSI sequences until their final byte (0x40..0x7e) arrives so split
        // cursor-movement sequences across PTY read chunks never desync `vtScreen`.
        state.pendingCsi = '\x1b[';
        continue;
      }
      if (ch === '(' || ch === ')') {
        // Buffer 3-byte charset selection sequences (`\x1b(B`, `\x1b)0`) atomically across chunks.
        state.pendingCharsetEsc = ch;
        continue;
      }
      if (isDangerousC1Introducer(ch)) {
        // Under ECMA-48 / VT500, an 8-bit C1 introducer cancels ESC and starts DCS/SOS/OSC/PM/APC.
        state.inDangerousEscape = true;
        state.inDangerousEscapeIsOsc = ch === '\x9d';
        state.dangerousEscapeSawEsc = false;
        continue;
      }
      if (ch === '\x9b') {
        // 8-bit C1 CSI cancels pending ESC; strip the entire C1 CSI sequence.
        state.inC1Csi = true;
        continue;
      }
      if (ch === '\x9c' || isUnsafeStreamingCtrlCode(code)) {
        // Drop cancelled ESC and stray C0/DEL/C1 control byte (including ST `\x9c`).
        continue;
      }
      if (ch === '\x1b') {
        // Collapse consecutive ESC bytes so `\x1b\x1b]52;...` cannot smuggle a dangerous introducer
        state.pendingEsc = true;
        continue;
      }
      out += `\x1b${ch}`;
      continue;
    }

    if (ch === '\x1b') {
      state.pendingEsc = true;
      continue;
    }
    if (isDangerousC1Introducer(ch)) {
      state.inDangerousEscape = true;
      state.inDangerousEscapeIsOsc = ch === '\x9d';
      state.dangerousEscapeSawEsc = false;
      continue;
    }
    if (ch === '\x9b') {
      state.inC1Csi = true;
      continue;
    }
    if (ch === '\x9c' || isUnsafeStreamingCtrlCode(code)) {
      continue;
    }
    out += ch;
  }
  return out;
}

export function createVtScreenState(): VtScreenState {
  return {
    rows: [[]],
    row: 0,
    col: 0,
    lastChar: '',
  };
}

function ensureVtScreenRow(screen: VtScreenState, targetRow: number, maxRows: number): void {
  if (targetRow < 0) {
    screen.row = 0;
    return;
  }
  while (screen.rows.length <= targetRow) {
    screen.rows.push([]);
    if (screen.rows.length > maxRows) {
      const overflow = screen.rows.length - maxRows;
      screen.rows.splice(0, overflow);
      targetRow = Math.max(0, targetRow - overflow);
      if (screen.savedRow !== undefined) {
        screen.savedRow = Math.max(0, screen.savedRow - overflow);
      }
      break;
    }
  }
  screen.row = Math.min(targetRow, screen.rows.length - 1);
}

function writeCharToVtScreen(screen: VtScreenState, ch: string): void {
  const rowArr = screen.rows[screen.row]!;
  if (screen.col >= MAX_VT_LINE_TRACK_CHARS) {
    return;
  }
  while (rowArr.length < screen.col) {
    rowArr.push(' ');
  }
  if (screen.col < rowArr.length) {
    rowArr[screen.col] = ch;
  } else {
    rowArr.push(ch);
  }
  screen.col += 1;
  screen.lastChar = ch;
}

export function applyToVtScreen(
  screen: VtScreenState,
  raw: string,
  maxRows: number,
): { readonly touchedRows: ReadonlySet<number>; readonly movedVertically: boolean } {
  let clean = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = clean
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '');
    if (next === clean) break;
    clean = next;
  }

  const touchedRows = new Set<number>();
  let movedVertically = false;
  ensureVtScreenRow(screen, screen.row, maxRows);

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    const isC1Csi = ch === '\x9b';
    const is7BitCsi = ch === '\x1b' && clean[i + 1] === '[';
    if (isC1Csi || is7BitCsi) {
      let j = isC1Csi ? i + 1 : i + 2;
      let params = '';
      while (j < clean.length) {
        const code = clean.charCodeAt(j);
        if (code < 0x20 || code > 0x3f) break;
        params += clean[j]!;
        j += 1;
      }
      if (j < clean.length) {
        const finalCode = clean.charCodeAt(j);
        if (finalCode < 0x40 || finalCode > 0x7e) {
          // Malformed CSI interrupted by a non-final byte: drop CSI prefix and re-process byte at `j`.
          i = j - 1;
          continue;
        }
        const finalCh = clean[j]!;
        const paramParts = params.split(';');
        const firstParamRaw = paramParts[0] ?? '';
        const parsedParam = /^\d+$/.test(firstParamRaw) ? Number.parseInt(firstParamRaw, 10) : 0;
        const rowArr = screen.rows[screen.row]!;
        if (finalCh === 'A') {
          const steps = Math.max(1, parsedParam || 1);
          const nextRow = Math.max(0, screen.row - steps);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          touchedRows.add(screen.row);
        } else if (finalCh === 'B') {
          const steps = Math.min(Math.max(1, parsedParam || 1), maxRows);
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + steps, maxRows);
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'E') {
          const steps = Math.min(Math.max(1, parsedParam || 1), maxRows);
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + steps, maxRows);
          screen.col = 0;
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'F') {
          const steps = Math.max(1, parsedParam || 1);
          const nextRow = Math.max(0, screen.row - steps);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          screen.col = 0;
          touchedRows.add(screen.row);
        } else if (finalCh === 'C' || finalCh === 'a') {
          const steps = Math.min(Math.max(1, parsedParam || 1), MAX_VT_LINE_TRACK_CHARS);
          screen.col = Math.min(MAX_VT_LINE_TRACK_CHARS, screen.col + steps);
        } else if (finalCh === 'D') {
          const steps = Math.max(1, parsedParam || 1);
          screen.col = Math.max(0, screen.col - steps);
        } else if (finalCh === 'G' || finalCh === '`') {
          screen.col = Math.min(Math.max(0, (parsedParam || 1) - 1), MAX_VT_LINE_TRACK_CHARS);
        } else if (finalCh === 'd') {
          const targetRow = Math.min(Math.max(0, (parsedParam || 1) - 1), maxRows - 1);
          if (targetRow !== screen.row) movedVertically = true;
          ensureVtScreenRow(screen, targetRow, maxRows);
          touchedRows.add(screen.row);
        } else if (finalCh === 'H' || finalCh === 'f') {
          const rowRaw = paramParts[0] ?? '';
          const colRaw = paramParts[1] ?? '';
          const parsedRow = /^\d+$/.test(rowRaw) ? Number.parseInt(rowRaw, 10) : 1;
          const parsedCol = /^\d+$/.test(colRaw) ? Number.parseInt(colRaw, 10) : 1;
          const targetRow = Math.min(Math.max(0, (parsedRow || 1) - 1), maxRows - 1);
          if (targetRow !== screen.row) movedVertically = true;
          ensureVtScreenRow(screen, targetRow, maxRows);
          screen.col = Math.min(Math.max(0, (parsedCol || 1) - 1), MAX_VT_LINE_TRACK_CHARS);
          touchedRows.add(screen.row);
        } else if (finalCh === 's') {
          screen.savedRow = screen.row;
          screen.savedCol = screen.col;
        } else if (finalCh === 'u') {
          if (screen.savedRow !== undefined) {
            const targetRow = Math.min(Math.max(0, screen.savedRow), screen.rows.length - 1);
            if (targetRow !== screen.row) movedVertically = true;
            screen.row = targetRow;
            touchedRows.add(screen.row);
          }
          if (screen.savedCol !== undefined) {
            screen.col = Math.min(Math.max(0, screen.savedCol), MAX_VT_LINE_TRACK_CHARS);
          }
        } else if (finalCh === 'Z') {
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(screen.col / 8) + 1);
          let targetCol = screen.col;
          for (let k = 0; k < steps && targetCol > 0; k += 1) {
            targetCol = Math.floor((targetCol - 1) / 8) * 8;
          }
          screen.col = targetCol;
        } else if (finalCh === 'I') {
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(MAX_VT_LINE_TRACK_CHARS / 8));
          let targetCol = screen.col;
          for (let k = 0; k < steps && targetCol < MAX_VT_LINE_TRACK_CHARS; k += 1) {
            targetCol = Math.min((Math.floor(targetCol / 8) + 1) * 8, MAX_VT_LINE_TRACK_CHARS);
          }
          screen.col = targetCol;
        } else if (finalCh === 'K') {
          if (parsedParam === 0) {
            if (screen.col < rowArr.length) rowArr.length = screen.col;
          } else if (parsedParam === 1) {
            const end = Math.min(screen.col, rowArr.length);
            rowArr.splice(0, end);
            screen.col = 0;
          } else if (parsedParam === 2) {
            rowArr.length = 0;
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'J') {
          if (parsedParam === 0) {
            if (screen.col < rowArr.length) rowArr.length = screen.col;
            for (let r = screen.row + 1; r < screen.rows.length; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
          } else if (parsedParam === 1) {
            for (let r = 0; r < screen.row; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
            const end = Math.min(screen.col, rowArr.length);
            rowArr.splice(0, end);
            screen.col = 0;
          } else if (parsedParam === 2 || parsedParam === 3) {
            for (let r = 0; r < screen.rows.length; r += 1) {
              screen.rows[r] = [];
              touchedRows.add(r);
            }
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'P') {
          const delCount = Math.max(1, parsedParam || 1);
          if (screen.col < rowArr.length) {
            rowArr.splice(screen.col, delCount);
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'X') {
          const eraseCount = Math.min(Math.max(1, parsedParam || 1), Math.max(0, rowArr.length - screen.col));
          for (let k = 0; k < eraseCount; k += 1) {
            rowArr[screen.col + k] = ' ';
          }
          touchedRows.add(screen.row);
        } else if (finalCh === '@') {
          const insertCount = Math.min(
            Math.max(1, parsedParam || 1),
            Math.max(0, MAX_VT_LINE_TRACK_CHARS - rowArr.length),
          );
          while (rowArr.length < screen.col) rowArr.push(' ');
          if (insertCount > 0) {
            rowArr.splice(screen.col, 0, ...new Array<string>(insertCount).fill(' '));
          }
          touchedRows.add(screen.row);
        } else if (finalCh === 'b') {
          if (screen.lastChar) {
            const repCount = Math.min(
              Math.max(1, parsedParam || 1),
              Math.max(0, MAX_VT_LINE_TRACK_CHARS - screen.col),
            );
            for (let k = 0; k < repCount; k += 1) {
              writeCharToVtScreen(screen, screen.lastChar);
            }
            touchedRows.add(screen.row);
          }
        } else if (finalCh === 'L') {
          const count = Math.min(Math.max(1, parsedParam || 1), maxRows);
          for (let k = 0; k < count; k += 1) {
            screen.rows.splice(screen.row, 0, []);
          }
          if (screen.rows.length > maxRows) screen.rows.length = maxRows;
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'M') {
          const count = Math.min(Math.max(1, parsedParam || 1), Math.max(1, screen.rows.length - screen.row));
          screen.rows.splice(screen.row, count);
          if (screen.rows.length === 0) screen.rows.push([]);
          if (screen.row >= screen.rows.length) screen.row = screen.rows.length - 1;
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'S') {
          const count = Math.min(Math.max(1, parsedParam || 1), screen.rows.length);
          screen.rows.splice(0, count);
          if (screen.rows.length === 0) screen.rows.push([]);
          screen.row = Math.max(0, screen.row - count);
          movedVertically = true;
          touchedRows.add(screen.row);
        } else if (finalCh === 'T') {
          const count = Math.min(Math.max(1, parsedParam || 1), maxRows);
          for (let k = 0; k < count; k += 1) {
            screen.rows.unshift([]);
          }
          if (screen.rows.length > maxRows) screen.rows.length = maxRows;
          screen.row = Math.min(screen.rows.length - 1, screen.row + count);
          movedVertically = true;
          touchedRows.add(screen.row);
        }
        i = j;
        continue;
      }
      // Truncated CSI at EOF: drop all scanned parameter/intermediate bytes cleanly.
      i = j - 1;
      continue;
    }
    if (ch === '\x1b') {
      const next = clean[i + 1];
      if (next !== undefined) {
        if (next === '7') {
          screen.savedRow = screen.row;
          screen.savedCol = screen.col;
          i += 1;
          continue;
        }
        if (next === '8') {
          if (screen.savedRow !== undefined) {
            const targetRow = Math.min(Math.max(0, screen.savedRow), screen.rows.length - 1);
            if (targetRow !== screen.row) movedVertically = true;
            screen.row = targetRow;
            touchedRows.add(screen.row);
          }
          if (screen.savedCol !== undefined) {
            screen.col = Math.min(Math.max(0, screen.savedCol), MAX_VT_LINE_TRACK_CHARS);
          }
          i += 1;
          continue;
        }
        if (next === 'M') {
          const nextRow = Math.max(0, screen.row - 1);
          if (nextRow !== screen.row) movedVertically = true;
          screen.row = nextRow;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if (next === 'D') {
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + 1, maxRows);
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if (next === 'E') {
          const prevRow = screen.row;
          ensureVtScreenRow(screen, screen.row + 1, maxRows);
          screen.col = 0;
          if (screen.row !== prevRow) movedVertically = true;
          touchedRows.add(screen.row);
          i += 1;
          continue;
        }
        if ((next === '(' || next === ')') && i + 2 < clean.length) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      continue;
    }

    if (ch === '\n') {
      ensureVtScreenRow(screen, screen.row + 1, maxRows);
      screen.col = 0;
      touchedRows.add(screen.row);
    } else if (ch === '\r') {
      screen.col = 0;
    } else if (ch === '\b') {
      if (screen.col > 0) {
        const rowArr = screen.rows[screen.row]!;
        if (screen.col <= rowArr.length) {
          rowArr.splice(screen.col - 1, 1);
        }
        screen.col -= 1;
        touchedRows.add(screen.row);
      }
    } else if (ch === '\t') {
      for (let k = 0; k < 4; k += 1) {
        writeCharToVtScreen(screen, ' ');
      }
      touchedRows.add(screen.row);
    } else {
      const code = ch.charCodeAt(0);
      if (
        code <= 0x07
        || code === 0x0b
        || code === 0x0c
        || (code >= 0x0e && code <= 0x1f)
        || (code >= 0x7f && code <= 0x9f)
      ) {
        continue;
      }
      writeCharToVtScreen(screen, ch);
      touchedRows.add(screen.row);
    }
  }

  return { touchedRows, movedVertically };
}

/**
 * Simulate single-line VT line editing (`\b`, `\r`, `\t`, and CSI horizontal cursor/erase
 * sequences `C`/`D`/`G`/`K`/`P`) in O(N) time/memory to reconstruct the exact visible text
 * a terminal displays on the current line.
 */
export function simulateVtSingleLine(raw: string): string {
  let clean = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = clean
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '');
    if (next === clean) break;
    clean = next;
  }
  const left: string[] = [];
  const right: string[] = [];
  let savedCol: number | undefined;
  let lastPrintedChar = '';
  const moveCursorToCol = (targetCol: number): void => {
    const clamped = Math.min(Math.max(0, targetCol), MAX_VT_LINE_TRACK_CHARS);
    while (left.length > clamped) {
      right.push(left.pop()!);
    }
    while (left.length < clamped) {
      if (right.length > 0) left.push(right.pop()!);
      else left.push(' ');
    }
  };
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    const isC1Csi = ch === '\x9b';
    const is7BitCsi = ch === '\x1b' && clean[i + 1] === '[';
    if (isC1Csi || is7BitCsi) {
      let j = isC1Csi ? i + 1 : i + 2;
      let params = '';
      while (j < clean.length) {
        const code = clean.charCodeAt(j);
        if (code < 0x20 || code > 0x3f) break;
        params += clean[j]!;
        j += 1;
      }
      if (j < clean.length) {
        const finalCode = clean.charCodeAt(j);
        if (finalCode < 0x40 || finalCode > 0x7e) {
          i = j - 1;
          continue;
        }
        const finalCh = clean[j]!;
        const firstParamRaw = params.split(';', 1)[0] ?? '';
        const parsedParam = /^\d+$/.test(firstParamRaw) ? Number.parseInt(firstParamRaw, 10) : 0;
        if (finalCh === 'D') {
          const steps = Math.min(Math.max(1, parsedParam || 1), left.length);
          for (let k = 0; k < steps; k += 1) {
            right.push(left.pop()!);
          }
        } else if (finalCh === 'C' || finalCh === 'a') {
          const steps = Math.min(Math.max(1, parsedParam || 1), MAX_VT_LINE_TRACK_CHARS);
          for (let k = 0; k < steps; k += 1) {
            if (right.length > 0) left.push(right.pop()!);
            else if (left.length < MAX_VT_LINE_TRACK_CHARS) left.push(' ');
          }
        } else if (finalCh === 'G' || finalCh === '`') {
          moveCursorToCol((parsedParam || 1) - 1);
        } else if (finalCh === 'H' || finalCh === 'f') {
          const paramParts = params.split(';');
          const colRaw = paramParts[1] ?? '';
          const parsedCol = /^\d+$/.test(colRaw) ? Number.parseInt(colRaw, 10) : 1;
          moveCursorToCol((parsedCol || 1) - 1);
        } else if (finalCh === 'E' || finalCh === 'F') {
          moveCursorToCol(0);
        } else if (finalCh === 's') {
          savedCol = left.length;
        } else if (finalCh === 'u') {
          if (savedCol !== undefined) {
            moveCursorToCol(savedCol);
          }
        } else if (finalCh === 'Z') {
          // CBT: Cursor Backward Tabulation to previous 8-column tab stops.
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(left.length / 8) + 1);
          let targetCol = left.length;
          for (let k = 0; k < steps && targetCol > 0; k += 1) {
            targetCol = Math.floor((targetCol - 1) / 8) * 8;
          }
          while (left.length > targetCol) {
            right.push(left.pop()!);
          }
        } else if (finalCh === 'I') {
          // CHT: Cursor Horizontal Tabulation forward to next 8-column tab stops.
          const steps = Math.min(Math.max(1, parsedParam || 1), Math.ceil(MAX_VT_LINE_TRACK_CHARS / 8));
          let targetCol = left.length;
          for (let k = 0; k < steps && targetCol < MAX_VT_LINE_TRACK_CHARS; k += 1) {
            targetCol = Math.min((Math.floor(targetCol / 8) + 1) * 8, MAX_VT_LINE_TRACK_CHARS);
          }
          moveCursorToCol(targetCol);
        } else if (finalCh === 'K' || finalCh === 'J') {
          if (parsedParam === 0) {
            right.length = 0;
          } else if (parsedParam === 1) {
            left.length = 0;
          } else if (parsedParam === 2 || (finalCh === 'J' && parsedParam === 3)) {
            left.length = 0;
            right.length = 0;
          }
        } else if (finalCh === 'P') {
          const delCount = Math.min(Math.max(1, parsedParam || 1), right.length);
          for (let k = 0; k < delCount; k += 1) {
            right.pop();
          }
        } else if (finalCh === 'X') {
          const eraseCount = Math.min(Math.max(1, parsedParam || 1), right.length);
          for (let k = 0; k < eraseCount; k += 1) {
            right[right.length - 1 - k] = ' ';
          }
        } else if (finalCh === '@') {
          const insertCount = Math.min(
            Math.max(1, parsedParam || 1),
            Math.max(0, MAX_VT_LINE_TRACK_CHARS - (left.length + right.length)),
          );
          for (let k = 0; k < insertCount; k += 1) {
            right.push(' ');
          }
        } else if (finalCh === 'b') {
          if (lastPrintedChar) {
            const repCount = Math.min(
              Math.max(1, parsedParam || 1),
              Math.max(0, MAX_VT_LINE_TRACK_CHARS - left.length),
            );
            for (let k = 0; k < repCount; k += 1) {
              if (right.length > 0) right.pop();
              left.push(lastPrintedChar);
            }
          }
        }
        i = j;
        continue;
      }
      i = j - 1;
      continue;
    }
    if (ch === '\x1b') {
      const next = clean[i + 1];
      if (next !== undefined) {
        if (next === '7') {
          savedCol = left.length;
          i += 1;
          continue;
        }
        if (next === '8') {
          if (savedCol !== undefined) {
            moveCursorToCol(savedCol);
          }
          i += 1;
          continue;
        }
        if (next === 'E') {
          moveCursorToCol(0);
          i += 1;
          continue;
        }
        if ((next === '(' || next === ')') && i + 2 < clean.length) {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      continue;
    }
    if (ch === '\r') {
      while (left.length > 0) {
        right.push(left.pop()!);
      }
    } else if (ch === '\b') {
      if (left.length > 0) {
        left.pop();
      }
    } else if (ch === '\t') {
      for (let k = 0; k < 4; k += 1) {
        if (right.length > 0) right.pop();
        if (left.length < MAX_VT_LINE_TRACK_CHARS) left.push(' ');
      }
      lastPrintedChar = ' ';
    } else {
      const code = ch.charCodeAt(0);
      if (
        (code <= 0x07)
        || code === 0x0b
        || code === 0x0c
        || (code >= 0x0e && code <= 0x1f)
        || (code >= 0x7f && code <= 0x9f)
      ) {
        continue;
      }
      if (right.length > 0) right.pop();
      left.push(ch);
      lastPrintedChar = ch;
    }
  }
  let out = left.join('');
  if (right.length > 0) {
    right.reverse();
    out += right.join('');
  }
  return out;
}

export function isVtScreenAtFreshBottomLine(screen: VtScreenState): boolean {
  const lastRowIdx = screen.rows.length - 1;
  return (
    lastRowIdx >= 0
    && screen.row === lastRowIdx
    && screen.col === 0
    && (screen.rows[lastRowIdx]?.length ?? 0) === 0
  );
}

/**
 * Fixed-point VT/ANSI escape parser & sanitizer for buffered terminal output
 * (parity with `main`'s `gv-pty` `vte::Parser` + `sanitize_ansi_fixed_point`).
 * Simulates 2D VT cursor positioning, saved cursor (`\x1b[s`/`\x1b[u`, `\x1b7`/`\x1b8`),
 * line editing, and carriage-return/backspace semantics while eliminating all raw
 * escape injection (OSC, DCS, CSI, C0/C1 controls).
 */
export function sanitizeTerminalOutput(raw: string): string {
  const screen = createVtScreenState();
  applyToVtScreen(screen, raw, MAX_SANITIZE_VT_SCREEN_ROWS);
  let out = screen.rows.map((r) => r.join('')).join('\n');
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/\x1b+(?=\x1b)/g, '')
      .replace(DANGEROUS_ESCAPE_RE, '')
      .replace(ANSI_CSI_RE, '')
      .replace(ANSI_TWO_BYTE_RE, '')
      .replace(UNSAFE_CTRL_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}
