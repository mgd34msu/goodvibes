/** Escape sequences of a terminal, which may stand in the middle of what is hidden or have it in them. */

/**
 * Scan an ANSI escape sequence starting at `text[start] === '\x1b'`.
 * Returns `{ kind: 'complete', end }` for a complete CSI/OSC/DCS/charset/2-byte ESC sequence,
 * `{ kind: 'incomplete' }` if truncated at EOF, or `{ kind: 'invalid' }` if not a valid escape sequence.
 */
function scanAnsiEscapeAt(
  text: string,
  start: number,
): { readonly kind: 'complete'; readonly end: number } | { readonly kind: 'incomplete' } | { readonly kind: 'invalid' } {
  const len = text.length;
  const i = start + 1;
  if (i >= len) return { kind: 'incomplete' };
  const c1 = text.charCodeAt(i);
  // CSI: ESC [ params(0x30-0x3f)* intermediates(0x20-0x2f)* final(0x40-0x7e)
  if (c1 === 0x5b) {
    let j = i + 1;
    const limit = Math.min(len, start + 128);
    while (j < limit) {
      const c = text.charCodeAt(j);
      if (c >= 0x30 && c <= 0x3f) {
        j += 1;
        continue;
      }
      break;
    }
    while (j < limit) {
      const c = text.charCodeAt(j);
      if (c >= 0x20 && c <= 0x2f) {
        j += 1;
        continue;
      }
      break;
    }
    if (j >= len) return j - start <= 128 ? { kind: 'incomplete' } : { kind: 'invalid' };
    if (j >= limit) return { kind: 'invalid' };
    const finalByte = text.charCodeAt(j);
    if (finalByte >= 0x40 && finalByte <= 0x7e) {
      return { kind: 'complete', end: j + 1 };
    }
    return { kind: 'invalid' };
  }
  // OSC (]) or DCS (P) / SOS (X) / PM (^) / APC (_)
  if (c1 === 0x5d || c1 === 0x50 || c1 === 0x58 || c1 === 0x5e || c1 === 0x5f) {
    const isOsc = c1 === 0x5d;
    const limit = Math.min(len, start + 4096);
    for (let j = i + 1; j < limit; j += 1) {
      const c = text.charCodeAt(j);
      if (isOsc && c === 0x07) {
        return { kind: 'complete', end: j + 1 };
      }
      if (c === 0x1b) {
        if (j + 1 >= len) return { kind: 'incomplete' };
        if (text.charCodeAt(j + 1) === 0x5c) {
          return { kind: 'complete', end: j + 2 };
        }
        return { kind: 'invalid' };
      }
    }
    return len - start <= 4096 ? { kind: 'incomplete' } : { kind: 'invalid' };
  }
  // 3-byte charset designation / DEC private sequences: ESC [()*+-./#%] <byte>
  if (
    c1 === 0x28 || c1 === 0x29 || c1 === 0x2a || c1 === 0x2b
    || c1 === 0x2d || c1 === 0x2e || c1 === 0x2f || c1 === 0x23 || c1 === 0x25
  ) {
    if (i + 1 >= len) return { kind: 'incomplete' };
    const c2 = text.charCodeAt(i + 1);
    if (c2 >= 0x20 && c2 <= 0x7e) {
      return { kind: 'complete', end: i + 2 };
    }
    return { kind: 'invalid' };
  }
  // Standard 2-byte ESC sequence: ESC [@-~]
  if (c1 >= 0x40 && c1 <= 0x7e) {
    return { kind: 'complete', end: i + 1 };
  }
  return { kind: 'invalid' };
}

/** Where an escape sequence begins that may go on in what is written next, or the end of the text. */
export function openEscapeIn(text: string): number {
  let at = text.indexOf('\x1b');
  while (at !== -1) {
    const scan = scanAnsiEscapeAt(text, at);
    if (scan.kind === 'incomplete') return at;
    at = text.indexOf('\x1b', scan.kind === 'complete' ? scan.end : at + 1);
  }
  return text.length;
}

/** True for ESC second-byte introducers of payload-bearing ANSI strings: OSC `]`, DCS `P`, SOS `X`, PM `^`, APC `_`. */
function isPayloadBearingAnsiIntroducer(code: number): boolean {
  return code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f;
}

/**
 * Inspect and redact the inner payload of complete payload-bearing ANSI sequences
 * (OSC `ESC ] ... BEL|ST`, DCS `ESC P ... ST`, SOS `ESC X ... ST`, PM `ESC ^ ... ST`, APC `ESC _ ... ST`)
 * while preserving introducers, terminators, benign SGR color codes, and benign hyperlinks intact.
 */
export function redactPayloadBearingAnsiEscapes(
  text: string,
  redactPayload: (payload: string) => string,
): string {
  if (!text.includes('\x1b')) return text;
  let out = '';
  let chunkStart = 0;
  let modified = false;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const scan = scanAnsiEscapeAt(text, i);
      if (scan.kind === 'complete') {
        const c1 = text.charCodeAt(i + 1);
        if (isPayloadBearingAnsiIntroducer(c1)) {
          const termLen = c1 === 0x5d && text.charCodeAt(scan.end - 1) === 0x07 ? 1 : 2;
          const payloadStart = i + 2;
          const payloadEnd = scan.end - termLen;
          if (payloadEnd > payloadStart) {
            const payload = text.slice(payloadStart, payloadEnd);
            const redactedPayload = redactPayload(payload);
            if (redactedPayload !== payload) {
              if (!modified) {
                modified = true;
              }
              out += text.slice(chunkStart, payloadStart);
              out += redactedPayload;
              chunkStart = payloadEnd;
            }
          }
        }
        i = scan.end;
        continue;
      }
    }
    i += 1;
  }
  if (!modified) return text;
  if (chunkStart < text.length) out += text.slice(chunkStart);
  return out;
}

/** Fast O(N) ANSI escape stripper (removes all complete CSI/OSC/DCS/charset/2-byte ESC sequences). */
export function stripAnsiSequences(text: string): string {
  if (!text.includes('\x1b')) return text;
  let out = '';
  let chunkStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const scan = scanAnsiEscapeAt(text, i);
      if (scan.kind === 'complete') {
        if (i > chunkStart) out += text.slice(chunkStart, i);
        i = scan.end;
        chunkStart = i;
        continue;
      }
    }
    i += 1;
  }
  if (chunkStart === 0) return text;
  if (chunkStart < text.length) out += text.slice(chunkStart);
  return out;
}
