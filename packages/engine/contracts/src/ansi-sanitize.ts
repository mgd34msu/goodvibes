/**
 * Unified fixed-point VT500 ANSI sanitizer for untrusted content entering any
 * terminal renderer or web UI surface. Browser-safe (zero Node imports).
 *
 * This module is the single source of truth across contracts, terminal-shell,
 * inline/accessible rendering, and web surfaces:
 * - Strips DCS, APC, PM, SOS control strings (7-bit and 8-bit C1), OSC sequences,
 *   non-SGR CSI sequences, 2-byte/nF/dangling ESC sequences, 8-bit C1 controls
 *   (U+0080-U+009F), C0 controls (except `\t` and `\n`), and DEL (`\x7f`).
 * - Tolerates VT500 Escape/CSI/nF ignored C0/DEL bytes inside sequences so
 *   split/obfuscated control sequences cannot slip past regex boundaries.
 * - Iterates to a fixed point so nested or spliced sequences (e.g. an APC/DCS
 *   embedded inside an OSC or CSI) cannot re-assemble into a live escape sequence.
 * - Drops SGR conceal (parameter `8`, including leading zeros `08` and colon
 *   subparameters `8:...`), while preserving legitimate 256-color/RGB SGR arguments
 *   (`38;5;8`, `38;2;8;...`, `38:2:8:...`).
 */

// VT500 Escape-state ignored/executed bytes that remain in Escape state
// (0x00-0x17 including BEL \x07, 0x19, 0x1c-0x1f, and DEL \x7f).
const VT500_ESC_IGN = '[\\x00-\\x17\\x19\\x1c-\\x1f\\x7f]*';
// Single-class unions (zero overlapping quantifiers -> strictly O(n), no ReDoS):
// - CSI parameter (0x30-0x3f) + intermediate (0x20-0x2f) + VT500 ignored bytes
const VT500_CSI_BODY = '[\\x00-\\x17\\x19\\x1c-\\x3f\\x7f]*';
// - nF ESC intermediate (0x20-0x2f) + VT500 ignored bytes
const VT500_NF_BODY = '[\\x00-\\x17\\x19\\x1c-\\x2f\\x7f]*';

// Blocked 7-bit (\x1b[_^XP]) and 8-bit C1 (DCS/SOS/PM/APC: \x90\x98\x9e\x9f) control strings.
// Run first on every pass so nested APC/DCS inside an OSC/CSI prefix is stripped before outer evaluation.
const BLOCKED_CTRL_STRING_RE = new RegExp(
  `(?:\\x1b${VT500_ESC_IGN}[_^XP]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`,
  'g',
);

// Unified VT500 escape & control matcher:
// 1. Control strings (DCS/SOS/PM/APC, 7-bit or C1)
// 2. OSC (7-bit or C1, terminated or unterminated)
// 3. CSI (7-bit or C1, terminated or unterminated, with VT500 C0/DEL tolerance)
// 4. nF / 2-byte / dangling ESC (optional final byte [0-~]? catches every remaining \x1b in O(n))
// 5. Bare C1 controls (0x80-0x9f)
// 6. Bare C0 controls (except \t and \n) and DEL (0x7f); placed after OSC so \x07 terminating an allowed OSC 8 stays intact
const UNIFIED_TERMINAL_ESCAPE_RE = new RegExp(
  `(?:\\x1b${VT500_ESC_IGN}[_^XP]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\]|\\x9d)(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\[|\\x9b)${VT500_CSI_BODY}(?:[@-~]|$)`
  + `|\\x1b${VT500_NF_BODY}[0-~]?`
  + `|[\\x80-\\x9f]`
  + `|[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f]`,
  'g',
);

// Strict allowlist patterns for styled terminal output:
// - SGR color/attribute sequences (excluding SGR conceal parameter 8)
// - Well-formed terminated OSC 8 hyperlinks (excluding ALL C0, DEL, and C1 0x80-0x9f bytes)
const SAFE_SGR_RE = /^\x1b\[([0-9;:]*)m$/;
const SAFE_OSC8_RE = /^\x1b\]8;([^\x00-\x1f;\x7f-\x9f]*);([^\x00-\x1f\x7f-\x9f]*)(?:\x07|\x1b\\)$/;

const PLAIN_SGR_INT_RE = /^\d*$/;

/** SGR parameter 8 hides text from the reader; colour arguments (38/48/58 ; 5 ; n or ; 2 ; r ; g ; b, or colon subparameters) may legitimately contain an 8. */
function sgrConceals(params: string): boolean {
  const parts = params.split(';');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === undefined || part === '') continue;
    const colonIdx = part.indexOf(':');
    const head = colonIdx >= 0 ? part.slice(0, colonIdx) : part;
    const code = head === '' ? 0 : Number(head);
    if (code === 38 || code === 48 || code === 58) {
      if (colonIdx === -1) {
        const modeRaw = parts[i + 1];
        if (modeRaw !== undefined && modeRaw !== '' && !modeRaw.includes(':') && PLAIN_SGR_INT_RE.test(modeRaw)) {
          const mode = Number(modeRaw);
          const argCount = mode === 5 ? 1 : mode === 2 ? 3 : 0;
          if (argCount > 0 && i + 1 + argCount < parts.length) {
            let plainArgs = true;
            for (let k = 1; k <= argCount; k++) {
              const arg = parts[i + 1 + k];
              if (arg === undefined || arg.includes(':') || !PLAIN_SGR_INT_RE.test(arg)) {
                plainArgs = false;
                break;
              }
            }
            if (plainArgs) {
              i += 1 + argCount;
            }
          }
        }
      }
      continue;
    }
    // Leading zeros or colon subparameters are the same attribute: ESC[08m and ESC[8:1m conceal just like ESC[8m.
    if (code === 8) return true;
  }
  return false;
}

/** A terminal hyperlink is metadata: reject controls instead of stripping them into a different target. */
export function safeTerminalLink(value: string | undefined): string | undefined {
  if (!value || /[\x00-\x20\x7f-\x9f]/.test(value)) return undefined;
  const target = value.startsWith('/') && !value.startsWith('//') ? `file://${value}` : value;
  try {
    const url = new URL(target);
    if (!['http:', 'https:', 'file:', 'mailto:'].includes(url.protocol)) return undefined;
    return target;
  } catch { return undefined; }
}

function isSafeSgrSequence(matched: string): boolean {
  const match = SAFE_SGR_RE.exec(matched);
  if (!match) return false;
  return !sgrConceals(match[1] ?? '');
}

function isSafeOsc8Sequence(matched: string): boolean {
  const match = SAFE_OSC8_RE.exec(matched);
  if (!match) return false;
  const uri = match[2] ?? '';
  return uri === '' || safeTerminalLink(uri) !== undefined;
}

function stripRegexWithOffsets(
  text: string,
  pattern: RegExp,
  offsets: number[],
  allowMatch?: (matched: string) => boolean,
): { readonly text: string; readonly offsets: number[] } {
  pattern.lastIndex = 0;
  let out = '';
  let lastIndex = 0;
  let nextOffsets = offsets;
  let match: RegExpExecArray | null;
  const removedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  const preservedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  while ((match = pattern.exec(text)) !== null) {
    const matched = match[0];
    const start = match.index;
    const end = start + matched.length;
    if (end === start) {
      pattern.lastIndex += 1;
      continue;
    }
    if (allowMatch && allowMatch(matched)) {
      preservedSpans.push({ start, end });
      continue;
    }
    removedSpans.push({ start, end });
    out += text.slice(lastIndex, start);
    lastIndex = end;
  }
  const nextText = removedSpans.length === 0 ? text : out + text.slice(lastIndex);
  if (nextOffsets.length > 0 && (removedSpans.length > 0 || preservedSpans.length > 0)) {
    // Two-pointer monotonic sweep in O(|offsets| + |spans|).
    const updated: number[] = [];
    let pIdx = 0;
    let rIdx = 0;
    let removedShift = 0;
    for (const pos of nextOffsets) {
      while (pIdx < preservedSpans.length && preservedSpans[pIdx]!.end <= pos) {
        pIdx += 1;
      }
      if (pIdx < preservedSpans.length && pos > preservedSpans[pIdx]!.start && pos < preservedSpans[pIdx]!.end) {
        continue;
      }
      while (rIdx < removedSpans.length && removedSpans[rIdx]!.end <= pos) {
        removedShift += removedSpans[rIdx]!.end - removedSpans[rIdx]!.start;
        rIdx += 1;
      }
      if (rIdx < removedSpans.length && pos > removedSpans[rIdx]!.start && pos < removedSpans[rIdx]!.end) {
        continue;
      }
      updated.push(pos - removedShift);
    }
    nextOffsets = updated;
  }
  return { text: nextText, offsets: nextOffsets };
}

export interface SanitizeTerminalSegmentOptions {
  /** Preserve non-concealing SGR sequences (`\x1b[<params>m`). Default: true. */
  readonly allowSgr?: boolean | undefined;
  /** Preserve well-formed terminated OSC 8 hyperlinks (`\x1b]8;params;uri\x07`). Default: false. */
  readonly allowOsc8?: boolean | undefined;
  /** Optional sorted character offsets (e.g. stripped cursor markers) tracked across removals. */
  readonly offsets?: readonly number[] | undefined;
}

/**
 * Fixed-point VT500 terminal escape sanitizer with optional monotonic offset tracking.
 */
export function sanitizeTerminalSegment(
  segment: string,
  options: SanitizeTerminalSegmentOptions = {},
): { readonly text: string; readonly offsets: number[] } {
  const allowSgr = options.allowSgr ?? true;
  const allowOsc8 = options.allowOsc8 ?? false;
  const allowFn = allowSgr || allowOsc8
    ? (matched: string): boolean => (allowSgr && isSafeSgrSequence(matched)) || (allowOsc8 && isSafeOsc8Sequence(matched))
    : undefined;

  let text = segment;
  let offsets = options.offsets ? [...options.offsets] : [];
  let previous: string;
  do {
    previous = text;
    ({ text, offsets } = stripRegexWithOffsets(text, BLOCKED_CTRL_STRING_RE, offsets));
    ({ text, offsets } = stripRegexWithOffsets(text, UNIFIED_TERMINAL_ESCAPE_RE, offsets, allowFn));
  } while (text !== previous);
  return { text, offsets };
}

/**
 * Strip dangerous ANSI escape sequences from untrusted content to a fixed point.
 *
 * Preserves non-concealing SGR color/style codes (`\x1b[<n>m`). Removes:
 * - DCS / APC / PM / SOS control strings (7-bit and 8-bit C1)
 * - All OSC sequences (7-bit and 8-bit C1, terminated or unterminated)
 * - Cursor movement, alt-screen, DECSET, and all non-SGR CSI sequences
 * - SGR conceal sequences (`\x1b[8m`, `\x1b[08m`, `\x1b[1;8m`, `\x1b[8:1m`)
 * - 2-byte/nF/dangling ESC sequences
 * - Bare C0 controls (except `\t` and `\n`), DEL (`\x7f`), and C1 controls (U+0080-U+009F)
 */
export function stripDangerousAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: false }).text;
}

/**
 * Strip ALL terminal escape sequences (including SGR and OSC 8), C0 controls
 * (except `\t` and `\n`), DEL, and C1 controls to a fixed point for plain-text surfaces.
 */
export function stripAllAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: false, allowOsc8: false }).text;
}
