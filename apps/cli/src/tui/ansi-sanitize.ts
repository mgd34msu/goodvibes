/**
 * Unified fixed-point VT500 ANSI sanitizer for all untrusted content entering
 * CLI, TUI, inline, accessible, and plugin outputs.
 *
 * Parity with `main@0793f5bee:packages/engine/contracts/src/ansi-sanitize.ts`,
 * extended to also strip Unicode bidirectional override/isolate controls so
 * display strings and OSC 8 URLs cannot spoof rendered text direction.
 */
import { doInSteps } from '@goodvibes/sandbox';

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

// Unified VT500 escape, control, and Unicode bidi override matcher:
// 1. Control strings (DCS/SOS/PM/APC, 7-bit or C1, terminated or unterminated)
// 2. OSC (7-bit or C1, terminated or unterminated)
// 3. CSI (7-bit or C1, terminated or unterminated, with VT500 C0/DEL tolerance)
// 4. nF / 2-byte / dangling ESC (optional final byte [0-~]? catches every remaining \x1b in O(n))
// 5. Bare C1 controls (0x80-0x9f)
// 6. Bare C0 controls (except \t and \n) and DEL (0x7f)
// 7. Unicode bidi overrides/isolates (U+202A-U+202E, U+2066-U+2069)
const UNIFIED_TERMINAL_ESCAPE_RE = new RegExp(
  `(?:\\x1b${VT500_ESC_IGN}[_^XP]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\]|\\x9d)(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\[|\\x9b)${VT500_CSI_BODY}(?:[@-~]|$)`
  + `|\\x1b${VT500_NF_BODY}[0-~]?`
  + `|[\\x80-\\x9f]`
  + `|[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f]`
  + `|[\\u202a-\\u202e\\u2066-\\u2069]`,
  'g',
);

// Each of the above has one of these in it. Most texts have none, and one look through a text of megabytes is much quicker.
const ANY_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

// Strict allowlist patterns for styled terminal output:
// - SGR color/attribute sequences without private/intermediate prefixes (excluding SGR conceal 8)
// - Well-formed terminated OSC 8 hyperlinks (excluding ALL C0, DEL, C1 0x80-0x9f, and bidi overrides)
const SAFE_SGR_RE = /^\x1b\[([0-9;:]*)m$/;
const SAFE_OSC8_RE = /^\x1b\]8;([^\x00-\x1f;\x7f-\x9f\u202a-\u202e\u2066-\u2069]*);([^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]*)(?:\x07|\x1b\\)$/;
const PLAIN_SGR_INT_RE = /^\d*$/;
const UNTRUSTED_LINK_FORBIDDEN_RE = /[\x00-\x20\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * SGR parameter 8 hides text from the reader; foreground/background colour arguments
 * (`38;5;8`, `38;2;8;...`, `48;5;8`, or colon subparameters) may legitimately contain an 8.
 * SGR `58` (underline color) is intentionally NOT skipped for semicolon-separated arguments
 * because terminals without SGR 58 support parse `\x1b[58;5;8m` / `\x1b[58;2;...;8m` as SGR 8 (conceal).
 */
export function sgrConceals(params: string): boolean {
  const parts = params.split(';');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part === '') continue;
    const colonIdx = part.indexOf(':');
    const head = colonIdx >= 0 ? part.slice(0, colonIdx) : part;
    const code = head === '' ? 0 : Number(head);
    if (code === 38 || code === 48) {
      if (colonIdx === -1) {
        const modeRaw = parts[i + 1];
        if (modeRaw !== undefined && modeRaw !== '' && !modeRaw.includes(':') && PLAIN_SGR_INT_RE.test(modeRaw)) {
          const mode = Number(modeRaw);
          const argCount = mode === 5 ? 1 : mode === 2 ? 3 : 0;
          if (argCount > 0 && i + 1 + argCount < parts.length) {
            let plainArgs = true;
            for (let k = 1; k <= argCount; k += 1) {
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
    if (code === 8) return true;
  }
  return false;
}

/** Validate a terminal hyperlink URI: normalize `/abs/path` -> `file:///abs/path`, reject controls/whitespace/bidi/oversized URLs and remote-host `file://` URLs, and allow only http/https/local-file/mailto. */
export function safeTerminalLink(value: string | undefined): string | undefined {
  if (!value || value.length > 2048 || UNTRUSTED_LINK_FORBIDDEN_RE.test(value)) return undefined;
  const target = value.startsWith('/') && !value.startsWith('//') ? `file://${value}` : value;
  if (target.length > 2048) return undefined;
  try {
    const url = new URL(target);
    if (!['http:', 'https:', 'file:', 'mailto:'].includes(url.protocol)) return undefined;
    if (url.protocol === 'file:') {
      const host = url.hostname.toLowerCase();
      if (host !== '' && host !== 'localhost') return undefined;
      if (url.pathname.startsWith('//') || target.includes('\\')) return undefined;
    }
    return target;
  } catch {
    return undefined;
  }
}

export function isSafeSgrSequence(matched: string): boolean {
  const match = SAFE_SGR_RE.exec(matched);
  if (!match) return false;
  return !sgrConceals(match[1] ?? '');
}

export function isSafeOsc8Sequence(matched: string): boolean {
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
    const updated: number[] = [];
    let pIdx = 0;
    let rIdx = 0;
    let removedShift = 0;
    for (const pos of nextOffsets) {
      while (rIdx < removedSpans.length && removedSpans[rIdx]!.end <= pos) {
        removedShift += removedSpans[rIdx]!.end - removedSpans[rIdx]!.start;
        rIdx += 1;
      }
      while (pIdx < preservedSpans.length && preservedSpans[pIdx]!.end <= pos) {
        pIdx += 1;
      }
      if (pIdx < preservedSpans.length && pos > preservedSpans[pIdx]!.start && pos < preservedSpans[pIdx]!.end) {
        updated.push(preservedSpans[pIdx]!.start - removedShift);
        continue;
      }
      if (rIdx < removedSpans.length && pos > removedSpans[rIdx]!.start && pos < removedSpans[rIdx]!.end) {
        updated.push(removedSpans[rIdx]!.start - removedShift);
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
  /** Optional sorted character offsets tracked across removals. */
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

  let text = segment;
  let offsets = options.offsets ? [...options.offsets] : [];
  if (!ANY_CONTROL_RE.test(text)) return { text, offsets };
  let previous: string;
  let osc8Open = false;
  do {
    previous = text;
    osc8Open = false;
    const passAllowFn = allowSgr || allowOsc8
      ? (matched: string): boolean => {
          if (allowSgr && isSafeSgrSequence(matched)) return true;
          if (allowOsc8 && isSafeOsc8Sequence(matched)) {
            const m = SAFE_OSC8_RE.exec(matched);
            const uri = m?.[2] ?? '';
            if (uri === '') {
              if (!osc8Open) return false;
              osc8Open = false;
              return true;
            }
            osc8Open = true;
            return true;
          }
          return false;
        }
      : undefined;
    ({ text, offsets } = stripRegexWithOffsets(text, BLOCKED_CTRL_STRING_RE, offsets));
    ({ text, offsets } = stripRegexWithOffsets(text, UNIFIED_TERMINAL_ESCAPE_RE, offsets, passAllowFn));
  } while (text !== previous);
  if (allowOsc8 && osc8Open) {
    text += '\x1b]8;;\x1b\\';
  }
  return { text, offsets };
}

/**
 * Strip dangerous ANSI escape sequences to a fixed point while preserving
 * non-concealing SGR sequences (`\x1b[<params>m`).
 */
export function stripDangerousAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: false }).text;
}

/**
 * Strip dangerous ANSI escape sequences to a fixed point while preserving
 * non-concealing SGR sequences AND verified OSC 8 hyperlinks.
 */
export function sanitizeStyledAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: true }).text;
}

/**
 * Strip ALL terminal escape sequences (including SGR and OSC 8), C0 controls
 * (except `\t` and `\n`), DEL, C1 controls, and Unicode bidi overrides to a fixed point.
 */
export function stripAllAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: false, allowOsc8: false }).text;
}

/**
 * Sanitize untrusted single-line metadata (plugin names/reasons, image alt text, error messages):
 * strips all ANSI/control/bidi characters and collapses whitespace to single spaces.
 */
export function sanitizeDisplayText(input: string): string {
  return stripAllAnsi(input).replace(SINGLE_LINE_CTRL_RE, ' ').replace(/\s+/g, ' ').trim();
}

type StripperState = 'normal' | 'esc' | 'nf' | 'csi' | 'ctrl_string' | 'ctrl_string_esc';

function isVt500EscIgnored(code: number): boolean {
  return (code <= 0x17) || code === 0x19 || (code >= 0x1c && code <= 0x1f) || code === 0x7f;
}

function isDroppedNormalCode(code: number): boolean {
  if (code === 0x09 || code === 0x0a) return false; // allow \t and \n
  if (code <= 0x1f || code === 0x7f) return true;
  if (code >= 0x80 && code <= 0x9f) return true;
  if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  return false;
}

/**
 * Stateful VT500 escape, C0/C1 control, and Unicode BiDi override stripper for chunked
 * streaming TTY output (e.g. `goodvibes run --output text` deltas). Strips all terminal
 * escape sequences cleanly even when split arbitrarily across chunk boundaries.
 */
export class StreamingAnsiStripper {
  private state: StripperState = 'normal';

  feed(chunk: string): string {
    if (this.state === 'normal' && !ANY_CONTROL_RE.test(chunk)) return chunk;
    let out = '';
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i]!;
      const code = chunk.charCodeAt(i);
      switch (this.state) {
        case 'normal': {
          if (code === 0x1b) {
            this.state = 'esc';
          } else if (code === 0x9b) {
            this.state = 'csi';
          } else if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
            this.state = 'ctrl_string';
          } else if (!isDroppedNormalCode(code)) {
            out += ch;
          }
          break;
        }
        case 'esc': {
          if (code === 0x1b) {
            // Stay in ESC state on consecutive ESC bytes
          } else if (isVt500EscIgnored(code)) {
            // VT500 ignores C0/DEL inside ESC
          } else if (code === 0x5b) { // '['
            this.state = 'csi';
          } else if (code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
            // ']', 'P', 'X', '^', '_' -> OSC / DCS / SOS / PM / APC
            this.state = 'ctrl_string';
          } else if (code >= 0x20 && code <= 0x2f) {
            this.state = 'nf';
          } else if (code >= 0x30 && code <= 0x7e) {
            this.state = 'normal';
          } else {
            this.state = 'normal';
            i -= 1; // reprocess non-ASCII / C1 byte in normal state
          }
          break;
        }
        case 'nf': {
          if (code === 0x1b) {
            this.state = 'esc';
          } else if (isVt500EscIgnored(code) || (code >= 0x20 && code <= 0x2f)) {
            // Stay in nF
          } else if (code >= 0x30 && code <= 0x7e) {
            this.state = 'normal';
          } else {
            this.state = 'normal';
            i -= 1;
          }
          break;
        }
        case 'csi': {
          if (code === 0x1b) {
            this.state = 'esc';
          } else if (code === 0x9b) {
            this.state = 'csi';
          } else if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
            this.state = 'ctrl_string';
          } else if (isVt500EscIgnored(code) || (code >= 0x20 && code <= 0x3f)) {
            // CSI parameter / intermediate / ignored byte
          } else if (code >= 0x40 && code <= 0x7e) {
            this.state = 'normal';
          } else {
            this.state = 'normal';
            i -= 1;
          }
          break;
        }
        case 'ctrl_string': {
          if (code === 0x07 || code === 0x9c) {
            this.state = 'normal';
          } else if (code === 0x1b) {
            this.state = 'ctrl_string_esc';
          }
          break;
        }
        case 'ctrl_string_esc': {
          if (code === 0x5c) { // '\' -> ST
            this.state = 'normal';
          } else if (code === 0x1b) {
            // Stay in ctrl_string_esc
          } else if (isVt500EscIgnored(code)) {
            // Ignore VT500 bytes before '\'
          } else if (code === 0x5b) {
            this.state = 'csi';
          } else if (code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
            this.state = 'ctrl_string';
          } else if (code >= 0x20 && code <= 0x2f) {
            this.state = 'nf';
          } else if (code >= 0x30 && code <= 0x7e) {
            this.state = 'normal';
          } else {
            this.state = 'normal';
            i -= 1;
          }
          break;
        }
      }
    }
    return out;
  }

  reset(): void {
    this.state = 'normal';
  }
}

const PIECE_CHARS = 64 * 1024;

/** `stripAllAnsi` for a text that may be many megabytes: the window goes on meanwhile. */
export async function stripLongText(text: string): Promise<string> {
  const clean = await doInSteps(function* () {
    const stripper = new StreamingAnsiStripper();
    let out = '';
    for (let at = 0; at < text.length; at += PIECE_CHARS) {
      out += stripper.feed(text.slice(at, at + PIECE_CHARS));
      yield;
    }
    return out;
  }());
  // Nothing was taken out, and this one is in one piece.
  return clean.length === text.length ? text : clean;
}
