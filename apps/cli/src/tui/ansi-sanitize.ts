/**
 * VT500 ANSI sanitizer for all untrusted content entering CLI, TUI, inline, accessible, and plugin outputs.
 *
 * Unicode bidirectional override/isolate controls go too, so that display strings
 * and OSC 8 URLs cannot spoof rendered text direction.
 *
 * Sequences are read as a terminal reads them, in one pass and however long they are. A line break ends every
 * one and stays: one that never ends, because an output was cut in the middle of it, would otherwise take all
 * the text behind it along.
 */
import { doInSteps } from '@goodvibes/sandbox';

/** Everything that isn't simply shown. Most texts have none of it, and one look through a text of megabytes is quick. */
const ANY_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const NEXT_CONTROL_RE = new RegExp(ANY_CONTROL_RE, 'g');
/** What a control string can't hold: the signs that end it, or may. */
const NEXT_STRING_END_RE = /[\n\x07\x1b\x9c]/g;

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

/** Within a sequence. A control string is an OSC, DCS, SOS, PM or APC. */
type BegunState = 'esc' | 'nf' | 'csi' | 'ctrl_string' | 'ctrl_string_esc';

function begunBy(code: number): BegunState | undefined {
  switch (code) {
    case 0x1b: return 'esc';
    case 0x9b: return 'csi';
    case 0x90: case 0x98: case 0x9d: case 0x9e: case 0x9f: return 'ctrl_string';
    default: return undefined;
  }
}

/** Executed or ignored in the middle of a sequence, which goes on behind it. */
const isPassedOver = (code: number): boolean => code <= 0x17 || code === 0x19 || (code >= 0x1c && code <= 0x1f) || code === 0x7f;

/** What a sequence is behind this character: `done` when that was its last one, nothing when it ended before it. */
function goesOn(state: BegunState, code: number): BegunState | 'done' | undefined {
  if (code === 0x0a) return undefined;
  if (state === 'ctrl_string') return code === 0x07 || code === 0x9c ? 'done' : code === 0x1b ? 'ctrl_string_esc' : state;
  if (isPassedOver(code)) return state;
  if (code < 0x20 || code > 0x7e) return undefined;
  if (state === 'csi') return code >= 0x40 ? 'done' : state;
  if (state === 'ctrl_string_esc' && code === 0x5c) return 'done';
  // The escape in a control string that isn't the end of it begins a sequence of its own.
  if (code <= 0x2f) return 'nf';
  if (state === 'nf') return 'done';
  if (code === 0x5b) return 'csi';
  return code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f ? 'ctrl_string' : 'done';
}

/** Where the sequence ends that begins at `start`, or a single sign that isn't shown. */
function endOfControl(text: string, start: number): number {
  let state = begunBy(text.charCodeAt(start));
  let at = start + 1;
  let escapeAt = at;
  while (state !== undefined && at < text.length) {
    if (state === 'ctrl_string') {
      NEXT_STRING_END_RE.lastIndex = at;
      const end = NEXT_STRING_END_RE.exec(text);
      if (!end) return text.length;
      at = end.index;
      escapeAt = at;
    }
    const next = goesOn(state, text.charCodeAt(at));
    if (state === 'ctrl_string_esc' && next !== state && !(next === 'done' && text[at] === '\\')) return escapeAt;
    if (next === undefined) return at;
    at += 1;
    if (next === 'done') return at;
    state = next;
  }
  return at;
}

export interface SanitizeTerminalSegmentOptions {
  /** Preserve non-concealing SGR sequences (`\x1b[<params>m`). Default: true. */
  readonly allowSgr?: boolean | undefined;
  /** Preserve well-formed terminated OSC 8 hyperlinks (`\x1b]8;params;uri\x07`). Default: false. */
  readonly allowOsc8?: boolean | undefined;
  /** Optional sorted character offsets tracked across removals. */
  readonly offsets?: readonly number[] | undefined;
}

/** Terminal escape sanitizer with optional monotonic offset tracking. An offset within a sequence moves to where that begins. */
export function sanitizeTerminalSegment(
  segment: string,
  options: SanitizeTerminalSegmentOptions = {},
): { readonly text: string; readonly offsets: number[] } {
  const allowSgr = options.allowSgr ?? true;
  const allowOsc8 = options.allowOsc8 ?? false;
  const offsets = options.offsets ? [...options.offsets] : [];
  if (!ANY_CONTROL_RE.test(segment)) return { text: segment, offsets };

  let isLinkOpen = false;
  const isKept = (sequence: string): boolean => {
    if (allowSgr && isSafeSgrSequence(sequence)) return true;
    if (!allowOsc8 || !isSafeOsc8Sequence(sequence)) return false;
    const opens = SAFE_OSC8_RE.exec(sequence)?.[2] !== '';
    // Nothing is to be closed.
    if (!opens && !isLinkOpen) return false;
    isLinkOpen = opens;
    return true;
  };

  let text = '';
  let copied = 0;
  let removed = 0;
  let nextOffset = 0;
  const moveOffsets = (start: number, end: number): void => {
    for (; nextOffset < offsets.length && offsets[nextOffset]! < end; nextOffset += 1) {
      offsets[nextOffset] = Math.min(offsets[nextOffset]!, start) - removed;
    }
  };
  for (NEXT_CONTROL_RE.lastIndex = 0; ;) {
    const start = NEXT_CONTROL_RE.exec(segment)?.index;
    if (start === undefined) break;
    const end = endOfControl(segment, start);
    NEXT_CONTROL_RE.lastIndex = end;
    moveOffsets(start, end);
    if ((allowSgr || allowOsc8) && isKept(segment.slice(start, end))) continue;
    text += segment.slice(copied, start);
    copied = end;
    removed += end - start;
  }
  text += segment.slice(copied);
  moveOffsets(Infinity, Infinity);
  return { text: isLinkOpen ? `${text}\x1b]8;;\x1b\\` : text, offsets };
}

/** Strip dangerous ANSI escape sequences while preserving non-concealing SGR sequences (`\x1b[<params>m`). */
export function stripDangerousAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: false }).text;
}

/** Strip dangerous ANSI escape sequences while preserving non-concealing SGR sequences AND verified OSC 8 hyperlinks. */
export function sanitizeStyledAnsi(input: string): string {
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: true }).text;
}

/**
 * Strip ALL terminal escape sequences (including SGR and OSC 8), C0 controls
 * (except `\t` and `\n`), DEL, C1 controls, and Unicode bidi overrides.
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

/** The lines of a text from outside with the columns they have, without anything that a terminal would act on. */
export const plainLines = (text: string): readonly string[] => stripAllAnsi(text.replace(/\r\n?/g, '\n'))
  .replace(/\t/g, '  ')
  .trimEnd()
  .split('\n');

/** The output of a program with each line as it ended: progress bars write the same line again and again. */
export function withLinesAsTheyEnded(output: string): string {
  if (!output.includes('\r')) return output;
  return output.split('\n')
    .map((line) => (line.includes('\r') ? line.split('\r').findLast((written) => stripAllAnsi(written) !== '') ?? '' : line))
    .join('\n');
}

/**
 * Stateful VT500 escape, C0/C1 control, and Unicode BiDi override stripper for chunked
 * streaming TTY output (e.g. `goodvibes run --output text` deltas). Strips all terminal
 * escape sequences cleanly even when split arbitrarily across chunk boundaries.
 */
export class StreamingAnsiStripper {
  private state: BegunState | undefined;

  feed(chunk: string): string {
    let out = '';
    let copied = 0;
    for (let at = 0; ;) {
      if (this.state === undefined) {
        NEXT_CONTROL_RE.lastIndex = at;
        const start = NEXT_CONTROL_RE.exec(chunk)?.index;
        if (start === undefined) return copied === 0 ? chunk : out + chunk.slice(copied);
        out += chunk.slice(copied, start);
        this.state = begunBy(chunk.charCodeAt(start));
        at = start + 1;
      } else {
        if (at >= chunk.length) return out;
        const next = goesOn(this.state, chunk.charCodeAt(at));
        this.state = next === 'done' ? undefined : next;
        if (next !== undefined) at += 1;
      }
      copied = at;
    }
  }

  reset(): void {
    this.state = undefined;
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
