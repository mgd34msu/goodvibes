import { unrefTimer } from '@goodvibes/contracts';
/**
 * OSC 10/11/4 terminal foreground, background, and 16-color palette prober with stream-safe
 * stdin reply filtering and Rec. 601 light/dark luminance detection, lifted from
 * `main@0793f5bee:terminal-shell/src/{terminal-palette-*,renderer/terminal-bg-*}`.
 */

export const OSC11_QUERY = '\x1b]11;?\x1b\\';
export const OSC10_QUERY = '\x1b]10;?\x1b\\';
export const DEFAULT_OSC11_TIMEOUT_MS = 150;
export const PALETTE_PROBE_TIMEOUT_MS = 175;

export interface TerminalPalette {
  readonly mode: 'light' | 'dark';
  readonly background?: string | undefined;
  readonly foreground?: string | undefined;
  readonly ansi: Readonly<Record<number, string>>;
}

/** Build the single-write batch querying OSC 11 (bg), OSC 10 (fg), and OSC 4;0..15. */
export function buildOscPaletteProbeBatch(): string {
  const parts = [OSC11_QUERY, OSC10_QUERY];
  for (let i = 0; i < 16; i += 1) {
    parts.push(`\x1b]4;${i};?\x1b\\`);
  }
  return parts.join('');
}

function scaleHexChannel(hex: string): number {
  const max = Math.pow(16, hex.length) - 1;
  if (max <= 0) return 0;
  return Math.max(0, Math.min(255, Math.round((Number.parseInt(hex, 16) / max) * 255)));
}

/**
 * Parse X11/OSC color spec (`rgb:R/G/B`, `rgba:R/G/B/A`, `#RRGGBB`, `#RRRRGGGGBBBB`) into `#rrggbb`.
 */
export function parseOscColorToHex(spec: string): string | undefined {
  const s = spec.trim();
  const rgbM = /^rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\/[0-9a-fA-F]{1,4})?$/.exec(s);
  if (rgbM) {
    const r = scaleHexChannel(rgbM[1]!);
    const g = scaleHexChannel(rgbM[2]!);
    const b = scaleHexChannel(rgbM[3]!);
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }
  const hex6 = /^#([0-9a-fA-F]{6})$/.exec(s);
  if (hex6) return `#${hex6[1]!.toLowerCase()}`;
  const hex12 = /^#([0-9a-fA-F]{4})([0-9a-fA-F]{4})([0-9a-fA-F]{4})$/.exec(s);
  if (hex12) {
    const r = scaleHexChannel(hex12[1]!);
    const g = scaleHexChannel(hex12[2]!);
    const b = scaleHexChannel(hex12[3]!);
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
  }
  return undefined;
}

/** Rec. 601 perceived luminance classification (`>= 0.5` -> `'light'`, else `'dark'`). */
export function classifyLuminance(hex: string | undefined): 'light' | 'dark' {
  if (!hex) return 'dark';
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex.trim());
  if (!m) return 'dark';
  const r = Number.parseInt(m[1]!, 16);
  const g = Number.parseInt(m[2]!, 16);
  const b = Number.parseInt(m[3]!, 16);
  const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luma >= 0.5 ? 'light' : 'dark';
}

export interface OscReplyEvent {
  readonly kind: 'bg' | 'fg' | 'ansi';
  readonly ansiIndex?: number | undefined;
  readonly hex: string;
}

const OSC_INTRO_RE = /(?:\x1b\]|\x9d)(?:4;(\d{1,3});|(1[01]);)/;
const TRAILING_PARTIAL_RE = /(?:\x1b(?:\](?:4(?:;\d{0,3})?|1[01]?)?)?|\x9d(?:4(?:;\d{0,3})?|1[01]?)?)$/;
const BRACKETED_PASTE_STARTS = ['\x1b[200~', '\x9b200~'] as const;
const BRACKETED_PASTE_ENDS = ['\x1b[201~', '\x9b201~'] as const;
const MAX_PASTE_MARKER_TAIL = 5;

/**
 * Shared non-buffering bracketed-paste boundary tracker across stdin chunks.
 * Detects both 7-bit (`\x1b[200~` / `\x1b[201~`) and 8-bit C1 (`\x9b200~` / `\x9b201~`)
 * markers even when split across arbitrary chunk boundaries without delaying standalone
 * Esc/CSI keystrokes.
 */
export interface BracketedPasteTrackerState {
  inPaste: boolean;
  tail: string;
}

export function createBracketedPasteTrackerState(inPaste = false): BracketedPasteTrackerState {
  return { inPaste, tail: '' };
}

function splitByBracketedPaste(
  chunk: string,
  state: BracketedPasteTrackerState,
): Array<{ readonly text: string; readonly pasted: boolean }> {
  const segments: Array<{ readonly text: string; readonly pasted: boolean }> = [];
  let pos = 0;

  while (pos < chunk.length) {
    const markers = state.inPaste ? BRACKETED_PASTE_ENDS : BRACKETED_PASTE_STARTS;
    let splitEnd = -1;
    if (state.tail.length > 0) {
      for (const marker of markers) {
        const maxOverlap = Math.min(state.tail.length, marker.length - 1);
        for (let k = maxOverlap; k >= 1; k -= 1) {
          const suffix = state.tail.slice(-k);
          const needed = marker.slice(k);
          if (marker.startsWith(suffix) && chunk.startsWith(needed, pos)) {
            const candidateEnd = pos + needed.length;
            if (splitEnd === -1 || candidateEnd < splitEnd) {
              splitEnd = candidateEnd;
            }
            break;
          }
        }
      }
    }
    if (splitEnd !== -1) {
      segments.push({ text: chunk.slice(pos, splitEnd), pasted: true });
      state.inPaste = !state.inPaste;
      state.tail = '';
      pos = splitEnd;
      continue;
    }

    let idx = -1;
    let matchedMarker = '';
    for (const marker of markers) {
      const mIdx = chunk.indexOf(marker, pos);
      if (mIdx !== -1 && (idx === -1 || mIdx < idx)) {
        idx = mIdx;
        matchedMarker = marker;
      }
    }
    if (idx === -1) {
      const rest = chunk.slice(pos);
      segments.push({ text: rest, pasted: state.inPaste });
      state.tail = (state.tail + rest).slice(-MAX_PASTE_MARKER_TAIL);
      break;
    }

    if (!state.inPaste) {
      if (idx > pos) {
        segments.push({ text: chunk.slice(pos, idx), pasted: false });
      }
      segments.push({ text: matchedMarker, pasted: true });
      state.inPaste = true;
      state.tail = '';
      pos = idx + matchedMarker.length;
    } else {
      const endPos = idx + matchedMarker.length;
      segments.push({ text: chunk.slice(pos, endPos), pasted: true });
      state.inPaste = false;
      state.tail = '';
      pos = endPos;
    }
  }

  return segments;
}

/**
 * Stream-safe stdin filter intercepting OSC 10/11/4 terminal replies across arbitrary chunk
 * boundaries while forwarding all real user keystrokes and bracketed paste payloads untouched in order.
 */
export class OscPaletteFilter {
  private pending = '';
  private inOsc: {
    readonly kind: 'bg' | 'fg' | 'ansi';
    readonly ansiIndex?: number | undefined;
    buf: string;
    discarding?: boolean | undefined;
    sawEsc?: boolean | undefined;
  } | null = null;
  private background?: string | undefined;
  private foreground?: string | undefined;
  private readonly ansi: Record<number, string> = {};
  private replyCount = 0;
  private readonly pasteState: BracketedPasteTrackerState;

  constructor(
    private readonly onReply?: ((reply: OscReplyEvent) => void) | undefined,
    pasteState?: BracketedPasteTrackerState | undefined,
  ) {
    this.pasteState = pasteState ?? createBracketedPasteTrackerState();
  }

  getReplyCount(): number {
    return this.replyCount;
  }

  isInPaste(): boolean {
    return this.pasteState.inPaste;
  }

  hasPendingEscape(): boolean {
    return this.inOsc === null && (this.pending === '\x1b' || this.pending === '\x1b]');
  }

  /** True whenever the filter is holding ANY buffered state (in-flight OSC, trailing ESC, or partial introducer). */
  hasPendingState(): boolean {
    return this.inOsc !== null || this.pending.length > 0;
  }

  getPalette(): TerminalPalette {
    return {
      mode: classifyLuminance(this.background),
      ...(this.background ? { background: this.background } : {}),
      ...(this.foreground ? { foreground: this.foreground } : {}),
      ansi: { ...this.ansi },
    };
  }

  private recordOsc(kind: 'bg' | 'fg' | 'ansi', rawSpec: string, ansiIndex?: number): void {
    const hex = parseOscColorToHex(rawSpec);
    if (!hex) return;
    if (kind === 'bg') this.background = hex;
    else if (kind === 'fg') this.foreground = hex;
    else if (ansiIndex !== undefined && ansiIndex >= 0 && ansiIndex <= 255) this.ansi[ansiIndex] = hex;
    this.replyCount += 1;
    this.onReply?.({ kind, ...(ansiIndex !== undefined ? { ansiIndex } : {}), hex });
  }

  /**
   * Advance an already-active `this.inOsc` state over `data`.
   * Returns `{ done: false }` if all of `data` was consumed while still inside the OSC,
   * or `{ done: true, remaining }` once the OSC terminated or aborted.
   */
  private consumeInFlightOsc(data: string): { readonly done: false } | { readonly done: true; readonly remaining: string } {
    if (!this.inOsc) return { done: true, remaining: data };
    if (this.inOsc.sawEsc) {
      this.inOsc.sawEsc = false;
      if (data[0] === '\\') {
        if (!this.inOsc.discarding) {
          this.recordOsc(this.inOsc.kind, this.inOsc.buf, this.inOsc.ansiIndex);
        }
        this.inOsc = null;
        return { done: true, remaining: data.slice(1) };
      }
      // Trailing ESC from previous chunk was NOT ST (`\x1b\\`).
      // For runaway overlong discarded OSCs, drop that ESC instead of leaking a stray `\x1b`.
      const wasDiscarding = Boolean(this.inOsc.discarding);
      this.inOsc = null;
      return { done: true, remaining: wasDiscarding ? data : `\x1b${data}` };
    }
    const bellIdx = data.indexOf('\x07');
    const st7Idx = data.indexOf('\x1b\\');
    const st8Idx = data.indexOf('\x9c');
    let endIdx = -1;
    let termLen = 0;
    if (bellIdx !== -1) {
      endIdx = bellIdx;
      termLen = 1;
    }
    if (st7Idx !== -1 && (endIdx === -1 || st7Idx < endIdx)) {
      endIdx = st7Idx;
      termLen = 2;
    }
    if (st8Idx !== -1 && (endIdx === -1 || st8Idx < endIdx)) {
      endIdx = st8Idx;
      termLen = 1;
    }
    const scanLimit = endIdx === -1 ? data.length : endIdx;
    let abortIdx = -1;
    for (let i = 0; i < scanLimit; i += 1) {
      const ch = data[i]!;
      const c = ch.charCodeAt(0);
      if (ch === '\x03' || ch === '\x04' || ch === '\x18' || ch === '\x1a') {
        abortIdx = i;
        break;
      }
      if (c >= 0x80 && c <= 0x9f && c !== 0x9c) {
        abortIdx = i;
        break;
      }
      if (ch === '\x1b' && i + 1 < data.length && data[i + 1] !== '\\') {
        abortIdx = i;
        break;
      }
    }
    if (abortIdx !== -1) {
      this.inOsc = null;
      return { done: true, remaining: data.slice(abortIdx) };
    }
    if (endIdx === -1) {
      // Hold trailing lone ESC via `inOsc.sawEsc` in case ST (`\x1b\\`) spans chunk boundary
      if (data.endsWith('\x1b')) {
        if (!this.inOsc.discarding) this.inOsc.buf += data.slice(0, -1);
        this.inOsc.sawEsc = true;
      } else if (!this.inOsc.discarding) {
        this.inOsc.buf += data;
      }
      if (!this.inOsc.discarding && this.inOsc.buf.length > 128) {
        // Drain runaway oversized OSC sequence until terminator (O(1) memory) instead of
        // dropping parser state and leaking the remainder as live keystrokes.
        this.inOsc.buf = '';
        this.inOsc.discarding = true;
      }
      return { done: false };
    }
    if (!this.inOsc.discarding) {
      const spec = this.inOsc.buf + data.slice(0, endIdx);
      this.recordOsc(this.inOsc.kind, spec, this.inOsc.ansiIndex);
    }
    this.inOsc = null;
    return { done: true, remaining: data.slice(endIdx + termLen) };
  }

  /** Feed raw stdin text; returns non-OSC user keystrokes (and untouched bracketed paste) to forward to the key decoder. */
  feed(chunk: string): string {
    const combined = this.pending + chunk;
    this.pending = '';
    if (!combined) return '';

    // If we are mid-OSC, finish or abort that OSC sequence first before splitting on bracketed paste.
    let remainder = combined;
    let passthrough = '';
    if (this.inOsc) {
      const res = this.consumeInFlightOsc(remainder);
      if (!res.done) {
        if (this.pending.length > 0 && !this.pasteState.inPaste) {
          this.pasteState.tail = '';
        }
        return '';
      }
      remainder = res.remaining;
      if (!remainder) return '';
    }

    const segments = splitByBracketedPaste(remainder, this.pasteState);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (seg.pasted) {
        // Flush any pending bytes before entering paste so byte order is strictly preserved.
        if (this.pending) {
          passthrough += this.pending;
          this.pending = '';
        }
        this.inOsc = null;
        passthrough += seg.text;
        continue;
      }
      const isLast = i === segments.length - 1;
      passthrough += this.feedUnpastedSegment(seg.text, !isLast);
    }
    // If trailing `\x1b` was deferred into `this.pending`, avoid duplicating it in `pasteState.tail`
    if (this.pending.length > 0 && !this.pasteState.inPaste) {
      this.pasteState.tail = '';
    }
    return passthrough;
  }

  private feedUnpastedSegment(segment: string, flushTrailingNonOsc = false): string {
    let data = this.pending + segment;
    this.pending = '';
    let passthrough = '';

    while (data.length > 0) {
      if (this.inOsc) {
        const res = this.consumeInFlightOsc(data);
        if (!res.done) break;
        data = res.remaining;
        continue;
      }

      const match = OSC_INTRO_RE.exec(data);
      if (match) {
        if (match.index > 0) {
          passthrough += data.slice(0, match.index);
        }
        const ansiIdxStr = match[1];
        const fgBgStr = match[2];
        if (ansiIdxStr !== undefined) {
          this.inOsc = { kind: 'ansi', ansiIndex: Number.parseInt(ansiIdxStr, 10), buf: '' };
        } else {
          this.inOsc = { kind: fgBgStr === '11' ? 'bg' : 'fg', buf: '' };
        }
        data = data.slice(match.index + match[0].length);
        continue;
      }

      if (!flushTrailingNonOsc) {
        const partial = TRAILING_PARTIAL_RE.exec(data);
        if (partial && partial[0].length > 0) {
          passthrough += data.slice(0, partial.index);
          this.pending = partial[0];
          break;
        }
      }

      passthrough += data;
      break;
    }

    return passthrough;
  }

  /**
   * Flush on probe timeout: discards incomplete OSC garbage (including partial introducers
   * with `pending.length > 2`), EXCEPT preserves a held standalone `Esc` (`\x1b`, even if
   * buffered at the tail of an unterminated OSC body) or bare `Alt+]` (`\x1b]`).
   */
  flushOnTimeout(): string {
    const wasInOsc = this.inOsc !== null;
    const sawTrailingOscEsc = Boolean(this.inOsc?.sawEsc && !this.inOsc.discarding);
    this.inOsc = null;
    const held = this.pending;
    this.pending = '';
    if (held === '\x1b' || sawTrailingOscEsc) {
      return '\x1b';
    }
    if (!wasInOsc && held === '\x1b]') {
      return held;
    }
    return '';
  }

  /**
   * Flush on probe timeout when handing off to a stateful OSC-aware decoder (such as
   * `TerminalInputDecoder`): preserves a minimal OSC introducer whenever an OSC reply or
   * partial OSC introducer is mid-flight so the trailing packet (`aaaa/aaaa\x1b\\`) is
   * swallowed instead of leaking raw color payload bytes as live keystrokes.
   */
  flushOnTimeoutWithOscHandoff(): string {
    const activeOsc = this.inOsc;
    this.inOsc = null;
    const held = this.pending;
    this.pending = '';
    if (activeOsc !== null) {
      if (activeOsc.discarding) {
        return activeOsc.sawEsc ? '\x1b]0;\x1b' : '\x1b]0;';
      }
      const prefix = activeOsc.kind === 'ansi'
        ? `\x1b]4;${activeOsc.ansiIndex ?? 0};`
        : `\x1b]${activeOsc.kind === 'bg' ? '11' : '10'};`;
      return `${prefix}${activeOsc.buf}${activeOsc.sawEsc ? '\x1b' : ''}`;
    }
    if (held.length > 0) {
      return held;
    }
    return '';
  }

  /** Flush all remaining buffered bytes unconditionally (used when all 18 probe replies have arrived). */
  flushAllPending(): string {
    this.inOsc = null;
    const held = this.pending;
    this.pending = '';
    return held;
  }
}

/**
 * Statelessly strip and report any complete OSC 4 / 10 / 11 terminal palette replies
 * arriving outside an active probe window (parity with `main@0793f5bee:sweepPaletteReplies`).
 * Never buffers bytes across chunks so lone `Esc`, `Alt+]`, `Alt+]` + digit, and truncated
 * replies can never wedge or swallow user input.
 */
export interface SweepPaletteRepliesOptions {
  /** When true, the chunk starts inside an active bracketed paste; do not sweep until `\x1b[201~`. */
  readonly inPaste?: boolean | undefined;
  /** Optional persistent cross-chunk paste boundary state so split `\x1b[200~`/`\x1b[201~` never strip pasted OSC replies. */
  readonly pasteState?: BracketedPasteTrackerState | undefined;
}

/**
 * Sweep complete OSC 10/11/4 palette replies from a stdin chunk while preserving
 * all other keystrokes, ESC sequences, and bracketed paste payloads untouched.
 * Never buffers bytes across chunks so lone `Esc`, `Alt+]`, `Alt+]` + digit, and truncated
 * replies can never wedge or swallow user input, and never parses OSC sequences inside
 * bracketed paste (`\x1b[200~ ... \x1b[201~`), even when markers split across chunks.
 */
export function sweepPaletteReplies(
  chunk: string,
  onReply?: (reply: OscReplyEvent) => void,
  options?: SweepPaletteRepliesOptions,
): { readonly passthrough: string; readonly replies: readonly OscReplyEvent[] } {
  const state = options?.pasteState ?? createBracketedPasteTrackerState(Boolean(options?.inPaste));
  if (options?.pasteState && options.inPaste !== undefined && state.inPaste !== options.inPaste) {
    state.inPaste = options.inPaste;
    if (!options.inPaste) state.tail = '';
  }
  const segments = splitByBracketedPaste(chunk, state);
  const replies: OscReplyEvent[] = [];
  let passthrough = '';
  for (const seg of segments) {
    if (seg.pasted) {
      passthrough += seg.text;
    } else {
      const swept = sweepPaletteRepliesUnpasted(seg.text, onReply);
      passthrough += swept.passthrough;
      replies.push(...swept.replies);
    }
  }
  return { passthrough, replies };
}

function sweepPaletteRepliesUnpasted(
  chunk: string,
  onReply?: (reply: OscReplyEvent) => void,
): { readonly passthrough: string; readonly replies: readonly OscReplyEvent[] } {
  if (!chunk.includes('\x1b]') && !chunk.includes('\x9d')) return { passthrough: chunk, replies: [] };
  const replies: OscReplyEvent[] = [];
  let rest = chunk;
  let passthrough = '';

  for (;;) {
    const match = OSC_INTRO_RE.exec(rest);
    if (!match) break;
    const bodyStart = match.index + match[0].length;
    const bellIdx = rest.indexOf('\x07', bodyStart);
    const st7Idx = rest.indexOf('\x1b\\', bodyStart);
    const st8Idx = rest.indexOf('\x9c', bodyStart);
    let endIdx = -1;
    let termLen = 0;
    if (bellIdx !== -1) {
      endIdx = bellIdx;
      termLen = 1;
    }
    if (st7Idx !== -1 && (endIdx === -1 || st7Idx < endIdx)) {
      endIdx = st7Idx;
      termLen = 2;
    }
    if (st8Idx !== -1 && (endIdx === -1 || st8Idx < endIdx)) {
      endIdx = st8Idx;
      termLen = 1;
    }
    if (endIdx === -1) break;

    const body = rest.slice(bodyStart, endIdx);
    if (/[\x03\x04\x18\x1a\x1b]/.test(body)) {
      passthrough += rest.slice(0, bodyStart);
      rest = rest.slice(bodyStart);
      continue;
    }

    const hex = parseOscColorToHex(body);
    if (hex) {
      const ansiIdxStr = match[1];
      const fgBgStr = match[2];
      const reply: OscReplyEvent = ansiIdxStr !== undefined
        ? { kind: 'ansi', ansiIndex: Number.parseInt(ansiIdxStr, 10), hex }
        : { kind: fgBgStr === '11' ? 'bg' : 'fg', hex };
      if (reply.kind !== 'ansi' || (reply.ansiIndex !== undefined && reply.ansiIndex >= 0 && reply.ansiIndex <= 255)) {
        replies.push(reply);
        onReply?.(reply);
      }
    }
    passthrough += rest.slice(0, match.index);
    rest = rest.slice(endIdx + termLen);
  }

  return { passthrough: passthrough + rest, replies };
}

/**
 * Non-blocking OSC 10/11/4 terminal palette probe (resolves early when all 18 replies arrive,
 * or after `timeoutMs = 175ms`, defaulting to `'dark'` on timeout).
 */
export async function probeTerminalPalette(options: {
  readonly write: (seq: string) => void;
  readonly subscribeInput: (listener: (chunk: string) => void) => () => void;
  readonly onPassthrough?: ((text: string) => void) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly pasteState?: BracketedPasteTrackerState | undefined;
}): Promise<TerminalPalette> {
  const timeoutMs = options.timeoutMs ?? PALETTE_PROBE_TIMEOUT_MS;
  return new Promise<TerminalPalette>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;

    const finish = (flushAll = false): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
      const flushed = flushAll ? filter.flushAllPending() : filter.flushOnTimeoutWithOscHandoff();
      if (flushed) options.onPassthrough?.(flushed);
      resolve(filter.getPalette());
    };

    const filter = new OscPaletteFilter(undefined, options.pasteState);

    unsubscribe = options.subscribeInput((chunk) => {
      const pass = filter.feed(chunk);
      if (pass) options.onPassthrough?.(pass);
      if (filter.getReplyCount() >= 18) finish(true);
    });
    if (settled) {
      unsubscribe();
      return;
    }

    timer = setTimeout(() => finish(false), timeoutMs);
    unrefTimer(timer);

    try {
      options.write(buildOscPaletteProbeBatch());
    } catch {
      finish();
    }
  });
}
