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

const OSC_INTRO_RE = /\x1b\](?:4;(\d{1,3});|(1[01]);)/;
const TRAILING_PARTIAL_RE = /\x1b(?:\](?:4(?:;\d{0,3})?|1[01]?)?)?$/;

/**
 * Stream-safe stdin filter intercepting OSC 10/11/4 terminal replies across arbitrary chunk
 * boundaries while forwarding all real user keystrokes untouched in order.
 */
export class OscPaletteFilter {
  private pending = '';
  private inOsc: { readonly kind: 'bg' | 'fg' | 'ansi'; readonly ansiIndex?: number | undefined; buf: string } | null = null;
  private background?: string | undefined;
  private foreground?: string | undefined;
  private readonly ansi: Record<number, string> = {};
  private replyCount = 0;

  constructor(private readonly onReply?: ((reply: OscReplyEvent) => void) | undefined) {}

  getReplyCount(): number {
    return this.replyCount;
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

  /** Feed raw stdin text; returns non-OSC user keystrokes to forward to the key decoder. */
  feed(chunk: string): string {
    let data = this.pending + chunk;
    this.pending = '';
    let passthrough = '';

    while (data.length > 0) {
      if (this.inOsc) {
        const bellIdx = data.indexOf('\x07');
        const stIdx = data.indexOf('\x1b\\');
        let endIdx = -1;
        let termLen = 0;
        if (bellIdx !== -1 && (stIdx === -1 || bellIdx < stIdx)) {
          endIdx = bellIdx;
          termLen = 1;
        } else if (stIdx !== -1) {
          endIdx = stIdx;
          termLen = 2;
        }
        const scanLimit = endIdx === -1 ? data.length : endIdx;
        let abortIdx = -1;
        for (let i = 0; i < scanLimit; i += 1) {
          const ch = data[i]!;
          if (ch === '\x03' || ch === '\x04' || ch === '\x18' || ch === '\x1a') {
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
          data = data.slice(abortIdx);
          continue;
        }
        if (endIdx === -1) {
          // Hold trailing lone ESC in case ST (`\x1b\\`) spans chunk boundary
          if (data.endsWith('\x1b')) {
            this.inOsc.buf += data.slice(0, -1);
            this.pending = '\x1b';
          } else {
            this.inOsc.buf += data;
          }
          if (this.inOsc.buf.length > 128) {
            // Abort runaway malformed OSC sequence AND discard any held trailing ESC
            this.inOsc = null;
            this.pending = '';
          }
          break;
        }
        const spec = this.inOsc.buf + data.slice(0, endIdx);
        this.recordOsc(this.inOsc.kind, spec, this.inOsc.ansiIndex);
        this.inOsc = null;
        data = data.slice(endIdx + termLen);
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

      const partial = TRAILING_PARTIAL_RE.exec(data);
      if (partial && partial[0].length > 0) {
        passthrough += data.slice(0, partial.index);
        this.pending = partial[0];
        break;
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
    this.inOsc = null;
    const held = this.pending;
    this.pending = '';
    if (held === '\x1b') {
      return held;
    }
    if (!wasInOsc && held === '\x1b]') {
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
export function sweepPaletteReplies(
  chunk: string,
  onReply?: (reply: OscReplyEvent) => void,
): { readonly passthrough: string; readonly replies: readonly OscReplyEvent[] } {
  if (!chunk.includes('\x1b]')) return { passthrough: chunk, replies: [] };
  const replies: OscReplyEvent[] = [];
  let rest = chunk;
  let passthrough = '';

  for (;;) {
    const match = OSC_INTRO_RE.exec(rest);
    if (!match) break;
    const bodyStart = match.index + match[0].length;
    const bellIdx = rest.indexOf('\x07', bodyStart);
    const stIdx = rest.indexOf('\x1b\\', bodyStart);
    let endIdx = -1;
    let termLen = 0;
    if (bellIdx !== -1 && (stIdx === -1 || bellIdx < stIdx)) {
      endIdx = bellIdx;
      termLen = 1;
    } else if (stIdx !== -1) {
      endIdx = stIdx;
      termLen = 2;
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
      const flushed = flushAll ? filter.flushAllPending() : filter.flushOnTimeout();
      if (flushed) options.onPassthrough?.(flushed);
      resolve(filter.getPalette());
    };

    const filter = new OscPaletteFilter();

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
    (timer as unknown as { unref?: () => void }).unref?.();

    try {
      options.write(buildOscPaletteProbeBatch());
    } catch {
      finish();
    }
  });
}
