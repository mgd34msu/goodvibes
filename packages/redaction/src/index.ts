import { types as utilTypes } from 'node:util';

/**
 * Clean 3-tier redactor for GoodVibes Next:
 *
 *  1. `local`     — Masks verified credentials and payment card material ONLY.
 *                   NEVER hides the owner's `/home/<user>` path or username, and
 *                   NEVER collapses normal truncated code/JSON into `[REDACTED]`.
 *  2. `export`    — Everything in `local` PLUS owner-profile fields and home-dir /
 *                   OS-username anonymization for text leaving the owner's machine.
 *  3. `telemetry` — Fail-closed strict allowlist: ONLY explicitly allowlisted metadata
 *                   keys pass string values (still export-redacted); all undeclared
 *                   string fields are withheld as `[REDACTED_TEXT]`.
 */

export type RedactionTier = 'local' | 'export' | 'telemetry';

export interface ExportRedactionContext {
  readonly homeDirectory?: string | undefined;
  readonly userName?: string | undefined;
  readonly profileValues?: readonly string[] | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

const ISSUER_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  { pattern: /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}(?![A-Za-z0-9])/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{36,}(?![A-Za-z0-9_])/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_GITLAB_TOKEN]' },
  { pattern: /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{24,}(?![A-Za-z0-9-])/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /(?<![A-Za-z0-9])xapp-[A-Za-z0-9-]{24,}(?![A-Za-z0-9-])/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g, replacement: '[REDACTED_SLACK_WEBHOOK]' },
  { pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, replacement: '[REDACTED_AWS_KEY]' },
  { pattern: /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}(?![A-Za-z0-9])/g, replacement: '[REDACTED_STRIPE_KEY]' },
  { pattern: /(?<![A-Za-z0-9])\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_TELEGRAM_TOKEN]' },
  { pattern: /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_SENDGRID_KEY]' },
  { pattern: /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /(?<![A-Za-z0-9])key-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g, replacement: '[REDACTED_JWT]' },
];

const BEARER_SCAN_RE = /\b(Bearer\s+)((?=[A-Za-z0-9._~+/:=-]{8,})[A-Za-z0-9._~+/-]+(?:[:=]+[A-Za-z0-9._~+/-]+)*(?:=+(?![A-Za-z0-9_~+/:=-]))?)/gi;
const BASIC_SCAN_RE = /\b(Basic\s+)((?=[A-Za-z0-9+/=]{4,})[A-Za-z0-9+/]+(?:=+(?![A-Za-z0-9+/=-]))?)/gi;
const TRAILING_AUTH_SCHEME_RE = /(?<![A-Za-z0-9_])(?:Bearer|Basic)$/i;
const TRAILING_CREDENTIAL_KEY_DELIM_RE =
  /(?:(?<![A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,48}[_-])?)(?:(?:proxy[_-])?authorization|(?:set[_-])?cookie|api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|credentials?|secret|token|cvv2?|cvc2?|csc|security[\s_-]?code|card[\s_-]?code)$/i;
const TRAILING_CREDENTIAL_KEY_CAMEL_RE =
  /(?<![A-Za-z0-9])(?:[a-z][a-z0-9]{0,24}|[A-Z][a-z][a-z0-9]{0,23})(?:[A-Z][a-z][a-z0-9]{0,15}){0,3}(?=[A-Z])(?:Authorization|ProxyAuthorization|Cookie|SetCookie|ApiKey|APIKey|Password|Passwd|Passphrase|ClientSecret|AccessToken|RefreshToken|AuthToken|PrivateKey|SecretKey|SigningKey|Credentials?|Secret|Token|Cvv2?|CVV2?|Cvc2?|CVC2?|Csc|CSC|SecurityCode|CardCode)$/;
const KNOWN_AUTH_HEADER_KEY_RE = /^(?:(?:proxy[_-])?authorization|(?:set[_-])?cookie)$/i;
const TRAILING_KEY_CONTINUATION_RE = /^([_-][A-Za-z0-9_-]{1,64}|\s+code)(?=\s*[:=])/i;
const URL_CREDENTIALS_RE = /\b(https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats):\/\/([^:@/\s]{0,128}):([^@/\s]+)@/gi;
const URL_SINGLE_USERINFO_RE = /\b(https?|wss?|ftp|sftp|imap|imaps|smtp|smtps|postgres|postgresql|mysql|redis|rediss|mongodb(?:\+srv)?|amqps?|socks5h?|ldaps?|ssh|nats):\/\/([^:@/\s?#\\]{8,})@(?=[^@\s/?#\\])/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s*:\s*)([^\r\n]+)/gi;
const AUTH_HEADER_RE = /\b((?:proxy-)?authorization\s*:\s*)([^\r\n]+)/gi;
const INLINE_ASSIGN_PREFIX_RE =
  /(?:\\?["'])?(?:[A-Za-z0-9_-]{0,48}[_-])?(?:api[_-]?key|password|passwd|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|(?:set[_-])?cookie|(?:proxy[_-])?authorization|credentials?|secret|token)\b(?:\\?["'])?\s*[:=]\s*/gi;
const INLINE_CVV_DELIM_RE =
  /((?:\\?["'])?(?<![A-Za-z0-9_-])(?:[A-Za-z0-9_-]{0,48}[_-])?(?:cvv2?|cvc2?|csc|security[\s_-]?code|card[\s_-]?code)\b(?:\\?["'])?\s*[:=]\s*)(?:"\d{3,4}"|\\"\d{3,4}\\"|'\d{3,4}'|\\'\d{3,4}\\'|\d{3,4}(?!\d))/gi;
const INLINE_CVV_CAMEL_RE =
  /((?:\\?["'])?(?<![A-Za-z0-9])(?:[a-z][a-z0-9]{0,24}|[A-Z][a-z][a-z0-9]{0,23})(?:[A-Z][a-z][a-z0-9]{0,15}){0,3}(?:Cvv2?|CVV2?|Cvc2?|CVC2?|Csc|CSC|SecurityCode|CardCode)\b(?:\\?["'])?\s*[:=]\s*)(?:"\d{3,4}"|\\"\d{3,4}\\"|'\d{3,4}'|\\'\d{3,4}\\'|\d{3,4}(?!\d))/g;
const PAYMENT_CARD_RUN_RE = /(?<!\d)\d+(?:[\s-]{1,3}\d+)*/g;
const DIGIT_SEGMENT_RE = /\d+/g;

interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly priority: number;
  readonly quotePrefix?: '"' | "'" | '\\"' | "\\'" | undefined;
}

interface Interval {
  readonly start: number;
  readonly end: number;
}

function mergeSpanIntervals(spans: readonly RedactionSpan[]): readonly Interval[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (!prev || s.start > prev.end) {
      out.push({ start: s.start, end: s.end });
    } else if (s.end > prev.end) {
      out[out.length - 1] = { start: prev.start, end: s.end };
    }
  }
  return out;
}

function overlapsMergedIntervals(start: number, end: number, intervals: readonly Interval[]): boolean {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = intervals[mid]!;
    if (iv.end <= start) {
      lo = mid + 1;
    } else if (iv.start >= end) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
}

/** Maximum lookback window needed for TRAILING_CREDENTIAL_KEY_* / TRAILING_AUTH_SCHEME_RE (max match length <= 95). */
const MAX_CRED_KEY_LOOKBACK = 128;

function isAsciiAlphaNum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Scan an ANSI escape sequence starting at `text[start] === '\x1b'`.
 * Returns `{ kind: 'complete', end }` for a complete CSI/OSC/DCS/charset/2-byte ESC sequence,
 * `{ kind: 'incomplete' }` if truncated at EOF, or `{ kind: 'invalid' }` if not a valid escape sequence.
 */
export function scanAnsiEscapeAt(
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

export interface AnsiStripResult {
  readonly stripped: string;
  /** Maps each index in `stripped` to its starting index in raw `text`; final entry is `trailingIncompleteAnsiStart`. */
  readonly strippedToRaw: readonly number[];
  readonly trailingIncompleteAnsiStart: number;
}

/** Strip ANSI escape sequences in O(N) time while recording a raw-index map and trailing incomplete ESC boundary. */
export function stripAnsiWithMap(text: string): AnsiStripResult {
  if (!text.includes('\x1b')) {
    const map = new Array<number>(text.length + 1);
    for (let i = 0; i <= text.length; i += 1) map[i] = i;
    return { stripped: text, strippedToRaw: map, trailingIncompleteAnsiStart: text.length };
  }
  let stripped = '';
  const strippedToRaw: number[] = [];
  let trailingIncompleteAnsiStart = text.length;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const scan = scanAnsiEscapeAt(text, i);
      if (scan.kind === 'complete') {
        i = scan.end;
        continue;
      }
      if (scan.kind === 'incomplete') {
        trailingIncompleteAnsiStart = i;
        break;
      }
    }
    strippedToRaw.push(i);
    stripped += text[i]!;
    i += 1;
  }
  strippedToRaw.push(trailingIncompleteAnsiStart);
  return { stripped, strippedToRaw, trailingIncompleteAnsiStart };
}

/** True for ESC second-byte introducers of payload-bearing ANSI strings: OSC `]`, DCS `P`, SOS `X`, PM `^`, APC `_`. */
export function isPayloadBearingAnsiIntroducer(code: number): boolean {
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

function matchTrailingCredentialKey(value: string): RegExpExecArray | null {
  const delimMatch = TRAILING_CREDENTIAL_KEY_DELIM_RE.exec(value);
  const camelMatch = TRAILING_CREDENTIAL_KEY_CAMEL_RE.exec(value);
  if (delimMatch && camelMatch) {
    return delimMatch.index <= camelMatch.index ? delimMatch : camelMatch;
  }
  return delimMatch ?? camelMatch;
}

function isPlainCredentialKey(key: string): boolean {
  return !/\d/.test(key.replace(/(?:cvv|cvc)2$/i, ''));
}

function isPlainWordAssignment(token: string): boolean {
  if (token.length > 24) return false;
  if (!token.includes('=')) return false;
  if (token.includes(':')) return false;
  const trimmed = token.replace(/=+$/, '');
  if (!trimmed.includes('=')) return false;
  const parts = trimmed.split('=');
  if (parts.length !== 2) return false;
  const [lhs, rhs] = parts;
  return Boolean(
    lhs && rhs
    && lhs.length < 8
    && rhs.length < 8
    && isPlainEnglishWord(lhs)
    && isPlainEnglishWord(rhs),
  );
}

function matchTrailingCredentialKeyInSlice(
  token: string,
  endIdx: number,
): { readonly key: string; readonly index: number } | null {
  const winStart = Math.max(0, endIdx - MAX_CRED_KEY_LOOKBACK);
  const windowStr = winStart === 0 && endIdx === token.length ? token : token.slice(winStart, endIdx);
  const m = matchTrailingCredentialKey(windowStr);
  if (!m) return null;
  // If we sliced mid-token and the match anchored at index 0 of the artificial window,
  // verify the lookbehind against the actual preceding character.
  if (winStart > 0 && m.index === 0) {
    const prevCh = token[winStart - 1]!;
    if (/[A-Za-z0-9_-]/.test(prevCh)) return null;
  }
  return { key: m[0], index: winStart + m.index };
}

function matchTrailingAuthSchemeInSlice(
  token: string,
  endIdx: number,
): { readonly key: string; readonly index: number } | null {
  const winStart = Math.max(0, endIdx - 16);
  const windowStr = winStart === 0 && endIdx === token.length ? token : token.slice(winStart, endIdx);
  const m = TRAILING_AUTH_SCHEME_RE.exec(windowStr);
  if (!m) return null;
  if (winStart > 0 && m.index === 0) {
    const prevCh = token[winStart - 1]!;
    if (/[A-Za-z0-9_]/.test(prevCh)) return null;
  }
  return { key: m[0], index: winStart + m.index };
}

function collectAuthSchemeSpans(
  text: string,
  schemeRe: RegExp,
  minLength: number,
  outSpans: RedactionSpan[],
): void {
  schemeRe.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = schemeRe.exec(text)) !== null) {
    const full = match[0];
    const prefix = match[1]!;
    const token = match[2]!;
    const start = match.index;
    const end = start + full.length;
    let trailing: { readonly key: string; readonly index: number } | null = null;
    // Check internal `:` or `=` separators left-to-right in O(N) time using bounded lookback windows
    // (e.g. `Bearer ab/password=secret` or `Bearer tok/card_cvv=123`).
    for (let i = 1; i < token.length; i += 1) {
      const ch = token.charCodeAt(i);
      if (ch !== 0x3d && ch !== 0x3a) continue; // '=' or ':'
      // All credential keys and auth schemes end in ASCII alphanumeric chars; skip runs like `====` or `:::`
      if (!isAsciiAlphaNum(token.charCodeAt(i - 1))) continue;
      const isEq = ch === 0x3d;
      const credMatch = matchTrailingCredentialKeyInSlice(token, i);
      if (credMatch) {
        const allowFullRewind = isEq
          || KNOWN_AUTH_HEADER_KEY_RE.test(credMatch.key)
          || isPlainCredentialKey(credMatch.key);
        if (credMatch.index > 0 || allowFullRewind) {
          trailing = credMatch;
          break;
        }
      }
      if (isEq) {
        const authMatch = matchTrailingAuthSchemeInSlice(token, i);
        if (authMatch) {
          trailing = authMatch;
          break;
        }
      }
    }
    if (!trailing) {
      trailing = matchTrailingAuthSchemeInSlice(token, token.length);
    }
    if (!trailing) {
      let credTrailing: { readonly key: string; readonly index: number } | null = null;
      // Bounded slice after `end` avoids copying the entire remainder of large strings
      let afterStart = end;
      while (afterStart < text.length && /\s/.test(text[afterStart]!)) afterStart += 1;
      const nextNonWs = afterStart < text.length ? text[afterStart] : undefined;
      let isEqAfter = false;
      if (nextNonWs === ':' || nextNonWs === '=') {
        credTrailing = matchTrailingCredentialKeyInSlice(token, token.length);
        isEqAfter = nextNonWs === '=';
      } else {
        const afterPreview = text.slice(end, end + 128);
        const cont = TRAILING_KEY_CONTINUATION_RE.exec(afterPreview);
        if (cont) {
          const contStr = cont[1]!;
          const tailWinStart = Math.max(0, token.length - MAX_CRED_KEY_LOOKBACK);
          const combinedTail = token.slice(tailWinStart) + contStr;
          const combinedMatch = matchTrailingCredentialKey(combinedTail);
          if (combinedMatch && tailWinStart + combinedMatch.index < token.length) {
            if (!(tailWinStart > 0 && combinedMatch.index === 0 && /[A-Za-z0-9_-]/.test(token[tailWinStart - 1]!))) {
              credTrailing = { key: combinedMatch[0], index: tailWinStart + combinedMatch.index };
              let afterCont = end + contStr.length;
              while (afterCont < text.length && /\s/.test(text[afterCont]!)) afterCont += 1;
              isEqAfter = text[afterCont] === '=';
            }
          }
        }
      }
      if (credTrailing) {
        const allowFullRewind = isEqAfter
          || KNOWN_AUTH_HEADER_KEY_RE.test(credTrailing.key)
          || isPlainCredentialKey(credTrailing.key);
        if (credTrailing.index > 0 || allowFullRewind) {
          trailing = credTrailing;
        }
      }
    }
    if (trailing) {
      // Token ended with another scheme keyword or adjacent credential/header key (e.g. `Bearer ab/Basic <secret>` or `Bearer ab/password=<secret>`):
      // rewind before that keyword so subsequent scheme/header/assignment redactors redact the adjacent credential cleanly!
      const rewindPos = start + prefix.length + trailing.index;
      const beforeTrailing = token.slice(0, trailing.index);
      if (beforeTrailing.length >= minLength && !isPlainEnglishWord(beforeTrailing) && !isPlainWordAssignment(beforeTrailing)) {
        outSpans.push({ start: start + prefix.length, end: rewindPos, replacement: '[REDACTED_TOKEN]', priority: 30 });
      }
      schemeRe.lastIndex = rewindPos;
      continue;
    }
    if (token.length >= minLength && !isPlainEnglishWord(token) && !isPlainWordAssignment(token)) {
      outSpans.push({ start: start + prefix.length, end, replacement: '[REDACTED_TOKEN]', priority: 30 });
    }
  }
}

const SECRET_KEY_TOKENS: ReadonlySet<string> = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'bearertoken', 'authtoken',
  'apikey', 'secret', 'secretkey', 'clientsecret', 'password', 'passwd', 'passphrase',
  'privatekey', 'signingkey', 'authorization', 'cookie', 'setcookie', 'credential',
  'credentials', 'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'pan', 'cardnumber', 'securitycode', 'cardcode',
]);

const CARD_PARENT_TOKENS: ReadonlySet<string> = new Set([
  'card', 'cards', 'paymentcard', 'paymentcards', 'creditcard', 'creditcards',
  'debitcard', 'debitcards', 'cardmaterial',
]);

const CARD_LEAF_TOKENS: ReadonlySet<string> = new Set([
  'number', 'pan', 'expiry', 'expirymonth', 'expiryyear', 'expmonth', 'expyear',
  'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'securitycode', 'cardcode', 'cardholdername', 'ccname',
]);

const PROFILE_KEY_TOKENS: ReadonlySet<string> = new Set([
  'email', 'emailaddress', 'phone', 'phonenumber', 'address', 'homeaddress',
  'shippingaddress', 'billingaddress', 'ssn', 'socialsecuritynumber', 'dateofbirth', 'dob',
]);

/**
 * Fail-closed allowlist of safe metadata field names permitted to carry short string scalars
 * in `telemetry` tier. Every undeclared string field is withheld as `[REDACTED_TEXT]`.
 */
const TELEMETRY_ALLOWED_STRING_KEYS: ReadonlySet<string> = new Set([
  'id', 'sessionid', 'turnid', 'eventid', 'runid', 'stepid', 'nodeid', 'driverid', 'driver',
  'provider', 'providerid', 'model', 'modelid', 'kind', 'type', 'status', 'state', 'phase',
  'action', 'decision', 'riskclass', 'autonomylevel', 'permissionmode', 'hitlprofile',
  'tier', 'scope', 'code', 'stopreason', 'battery', 'batteryid', 'site', 'version',
  'platform', 'arch', 'source', 'surface', 'channel', 'role', 'category', 'severity',
  'toolname', 'method', 'protocol', 'transport', 'currency', 'unit', 'outcome',
  'eventtype', 'metric', 'name',
]);

const TELEMETRY_ALLOWED_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'ok', 'success', 'enabled', 'disabled', 'active', 'count', 'total', 'bytes',
  'tokens', 'inputtokens', 'outputtokens', 'costusd', 'durationms', 'latencyms',
  'exitcode', 'httpstatus', 'retrycount', 'when', 'timestamp', 'at',
  'createdat', 'updatedat', 'startedat', 'finishedat',
]);

const TELEMETRY_ALLOWED_CONTAINER_KEYS: ReadonlySet<string> = new Set([
  'meta', 'metadata', 'usage', 'metrics', 'stats', 'counts', 'timings', 'latency',
  'err', 'error', 'result', 'summary', 'windows', 'tags', 'capabilities', 'limits',
]);

function isSafeTelemetryKeyName(key: string): boolean {
  const norm = normalizeToken(key);
  return TELEMETRY_ALLOWED_STRING_KEYS.has(norm)
    || TELEMETRY_ALLOWED_SCALAR_KEYS.has(norm)
    || TELEMETRY_ALLOWED_CONTAINER_KEYS.has(norm);
}

const SIBLING_KEY_TOKENS: ReadonlySet<string> = new Set([
  'key', 'name', 'field', 'header', 'env', 'var', 'setting', 'configkey', 'secretkey', 'credentialkey',
]);

const SIBLING_VALUE_TOKENS: ReadonlySet<string> = new Set([
  'value', 'val', 'data', 'raw', 'text', 'content', 'newvalue', 'oldvalue', 'previousvalue', 'rawvalue',
]);

const MAX_STRUCTURED_REDACTION_NODES = 10_000;

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function matchesPaymentCardIin(digits: string): boolean {
  const len = digits.length;
  if (digits.startsWith('4') && (len === 13 || len === 16 || len === 19)) return true;
  if (len === 16) {
    const p2 = Number.parseInt(digits.slice(0, 2), 10);
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return true;
  }
  if (len === 15 && (digits.startsWith('34') || digits.startsWith('37'))) return true;
  if ((len === 16 || len === 19) && (digits.startsWith('6011') || digits.startsWith('65') || /^64[4-9]/.test(digits))) return true;
  if (len >= 16 && len <= 19) {
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if (p4 >= 3528 && p4 <= 3589) return true;
  }
  if (len >= 14 && len <= 16 && (/^30[0-5]/.test(digits) || digits.startsWith('36') || digits.startsWith('38'))) return true;
  if (len >= 16 && len <= 19 && digits.startsWith('62')) return true;
  return false;
}

function collectPaymentCardSpans(text: string, outSpans: RedactionSpan[]): void {
  PAYMENT_CARD_RUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PAYMENT_CARD_RUN_RE.exec(text)) !== null) {
    const raw = match[0];
    if (raw.length < 13) continue;
    const segments: Array<{ readonly digits: string; readonly start: number; readonly end: number }> = [];
    let totalDigits = 0;
    DIGIT_SEGMENT_RE.lastIndex = 0;
    let segMatch: RegExpExecArray | null;
    while ((segMatch = DIGIT_SEGMENT_RE.exec(raw)) !== null) {
      const digits = segMatch[0];
      totalDigits += digits.length;
      segments.push({
        digits,
        start: segMatch.index,
        end: segMatch.index + digits.length,
      });
    }
    if (totalDigits < 13) continue;
    const runSpans: Array<{ start: number; end: number }> = [];
    for (let i = 0; i < segments.length; i += 1) {
      let accDigits = '';
      for (let j = i; j < segments.length; j += 1) {
        accDigits += segments[j]!.digits;
        if (accDigits.length > 19) break;
        if (accDigits.length >= 13 && matchesPaymentCardIin(accDigits) && luhnValid(accDigits)) {
          runSpans.push({
            start: match.index + segments[i]!.start,
            end: match.index + segments[j]!.end,
          });
        }
      }
    }
    if (runSpans.length === 0) continue;
    runSpans.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const s of runSpans) {
      const prev = merged[merged.length - 1];
      if (!prev || s.start > prev.end) {
        merged.push({ start: s.start, end: s.end });
      } else if (s.end > prev.end) {
        prev.end = s.end;
      }
    }
    const uuidRanges = collectCanonicalUuidRanges(text);
    const hexDigestRanges = collectCanonicalHexDigestRanges(text);
    for (const iv of merged) {
      if (
        uuidRanges.some((u) => iv.start >= u.start && iv.end <= u.end)
        || hexDigestRanges.some((h) => iv.start >= h.start && iv.end <= h.end)
      ) {
        continue;
      }
      outSpans.push({
        start: iv.start,
        end: iv.end,
        replacement: '[REDACTED_CARD]',
        priority: 80,
      });
    }
  }
}

const CANONICAL_UUID_RE = /(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])/g;
const CANONICAL_HEX_DIGEST_RE = /(?<![0-9a-fA-F])(?:[0-9a-f]{40}|[0-9A-F]{40}|[0-9a-f]{64}|[0-9A-F]{64}|[0-9a-f]{128}|[0-9A-F]{128})(?![0-9a-fA-F])/g;

function collectCanonicalUuidRanges(text: string): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  CANONICAL_UUID_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CANONICAL_UUID_RE.exec(text)) !== null) {
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }
  return ranges;
}

function collectCanonicalHexDigestRanges(text: string): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  CANONICAL_HEX_DIGEST_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CANONICAL_HEX_DIGEST_RE.exec(text)) !== null) {
    // Require at least one hex letter (a-f / A-F) so purely numeric strings are never skipped.
    if (/[a-fA-F]/.test(m[0])) {
      ranges.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return ranges;
}

function collectInlineAssignmentSpans(
  text: string,
  preKeyIntervals: readonly Interval[],
  outSpans: RedactionSpan[],
): void {
  INLINE_ASSIGN_PREFIX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_ASSIGN_PREFIX_RE.exec(text)) !== null) {
    const keyStart = match.index;
    const valStart = keyStart + match[0].length;
    if (valStart >= text.length) break;
    if (overlapsMergedIntervals(keyStart, valStart, preKeyIntervals)) continue;

    const firstCh = text[valStart]!;
    if (
      firstCh === '\\'
      && valStart + 1 < text.length
      && (text[valStart + 1] === '"' || text[valStart + 1] === "'")
    ) {
      // Backslash-escaped quoted value (e.g. JSON-escaped `\"password\":\"secret\"` or `\'password\':\'secret\'`).
      // Inside a JSON-encoded string, a quote preceded by `k` backslashes means:
      // - `k % 2 === 0`: unescaped outer closing quote (inner string was truncated before outer quote); stop before it.
      // - `k % 4 === 1`: closing escaped quote `\"` (after `2m` escaped backslashes `\\\\`); close here.
      // - `k % 4 === 3`: inner escaped quote `\\\"` (representing `\"` inside inner JSON); keep scanning.
      const escQuote = text[valStart + 1] as '"' | "'";
      const quotePrefix: '\\"' | "\\'" = escQuote === '"' ? '\\"' : "\\'";
      let i = valStart + 2;
      let backslashes = 0;
      let closed = false;
      let truncatedAtOuterQuote = false;
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === '\\') {
          backslashes += 1;
          i += 1;
          continue;
        }
        if (ch === escQuote) {
          const k = backslashes;
          backslashes = 0;
          if ((k & 1) === 0) {
            truncatedAtOuterQuote = true;
            outSpans.push({
              start: valStart,
              end: i,
              replacement: `${quotePrefix}[REDACTED]`,
              priority: 60,
              quotePrefix,
            });
            INLINE_ASSIGN_PREFIX_RE.lastIndex = i;
            break;
          }
          if ((k & 3) === 1) {
            closed = true;
            outSpans.push({
              start: valStart,
              end: i + 1,
              replacement: `${quotePrefix}[REDACTED]${quotePrefix}`,
              priority: 60,
              quotePrefix,
            });
            INLINE_ASSIGN_PREFIX_RE.lastIndex = i + 1;
            break;
          }
          // k % 4 === 3: inner escaped quote (`\\\"`), stay inside value
          i += 1;
          continue;
        }
        backslashes = 0;
        i += 1;
      }
      if (!closed && !truncatedAtOuterQuote) {
        outSpans.push({
          start: valStart,
          end: text.length,
          replacement: `${quotePrefix}[REDACTED]`,
          priority: 60,
          quotePrefix,
        });
        INLINE_ASSIGN_PREFIX_RE.lastIndex = text.length;
        break;
      }
      continue;
    }

    if (firstCh === '"' || firstCh === "'") {
      // Linear O(N) scan with no length cap: handles arbitrarily large multiline quoted values
      // and redacts through EOF when a multiline quoted credential is truncated without a closing quote.
      let i = valStart + 1;
      let closed = false;
      while (i < text.length) {
        const ch = text[i]!;
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === firstCh) {
          closed = true;
          outSpans.push({
            start: valStart,
            end: i + 1,
            replacement: firstCh === '"' ? '"[REDACTED]"' : "'[REDACTED]'",
            priority: 60,
            quotePrefix: firstCh,
          });
          INLINE_ASSIGN_PREFIX_RE.lastIndex = i + 1;
          break;
        }
        i += 1;
      }
      if (!closed) {
        outSpans.push({
          start: valStart,
          end: text.length,
          replacement: firstCh === '"' ? '"[REDACTED]' : "'[REDACTED]",
          priority: 60,
          quotePrefix: firstCh,
        });
        INLINE_ASSIGN_PREFIX_RE.lastIndex = text.length;
        break;
      }
      continue;
    }

    let i = valStart;
    if (firstCh === '[') {
      const redactedPrefix = /^\[REDACTED(?:_[A-Z0-9_]+)*\]/.exec(text.slice(valStart, valStart + 64));
      if (redactedPrefix) {
        const afterPrefix = valStart + redactedPrefix[0].length;
        const nextCh = afterPrefix < text.length ? text[afterPrefix]! : undefined;
        if (
          nextCh === undefined
          || /\s/.test(nextCh)
          || nextCh === ','
          || nextCh === ';'
          || nextCh === '}'
          || nextCh === ']'
        ) {
          // Already a standalone `[REDACTED...]` placeholder: leave untouched so re-redaction is idempotent
          // and never leaves an orphaned trailing `]`.
          INLINE_ASSIGN_PREFIX_RE.lastIndex = afterPrefix;
          continue;
        }
        // Value continues past a `[REDACTED...]` prefix (e.g. `api_key=[REDACTED]realSecret`):
        // skip past its closing `]` and redact the full unquoted token.
        i = afterPrefix;
      }
    }
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '[') {
        const nestedRedacted = /^\[REDACTED(?:_[A-Z0-9_]+)*\]/.exec(text.slice(i, i + 64));
        if (nestedRedacted) {
          i += nestedRedacted[0].length;
          continue;
        }
      }
      if (/\s/.test(ch) || ch === ',' || ch === ';' || ch === '}' || ch === ']') break;
      i += 1;
    }
    if (i > valStart) {
      outSpans.push({
        start: valStart,
        end: i,
        replacement: '[REDACTED]',
        priority: 60,
      });
      INLINE_ASSIGN_PREFIX_RE.lastIndex = i;
    }
  }
}

function isPlainEnglishWord(token: string): boolean {
  // Never exempt >=8-char hex tokens (e.g. `deadbeefcafebabe`) as plain English words
  if (token.length >= 8 && /^[a-f0-9]+$/i.test(token)) return false;
  return /^[A-Za-z][a-z]{1,18}$/.test(token) && /[aeiouy]/i.test(token);
}

function shouldRedactSingleUrlUserinfo(scheme: string, userinfo: string): boolean {
  if (userinfo.startsWith('[REDACTED')) return false;
  if (isPlainEnglishWord(userinfo)) return false;
  const lowerScheme = scheme.toLowerCase();
  if (lowerScheme === 'ssh' || lowerScheme === 'sftp') {
    // Preserve ordinary lowercase Unix usernames on ssh/sftp unless token-shaped (hex >= 8 or mixed/long)
    if (/^[a-z][a-z0-9._-]{0,15}$/.test(userinfo) && !/^[a-f0-9]{8,}$/.test(userinfo)) {
      return false;
    }
  }
  return true;
}

function redactLocalTextCore(text: string, secretValues: readonly string[]): string {
  if (text.length === 0) return text;
  // Compute exact-secret spans AND all pattern-redactor spans against the ORIGINAL `text`,
  // then merge overlapping/contained spans in a single pass so short exact secrets (e.g. "test",
  // "pass", "http", "3782") can NEVER splice `[REDACTED]` into the middle of tokens, keywords,
  // URL schemes, or payment cards and defeat downstream pattern redactors.
  const exactSpans: RedactionSpan[] = [];
  if (secretValues.length > 0) {
    const seenSecrets = new Set<string>();
    const sortedSecrets = [...secretValues]
      .filter((s) => s.length >= 4 && !seenSecrets.has(s) && (seenSecrets.add(s), true))
      .sort((a, b) => b.length - a.length);
    for (const secret of sortedSecrets) {
      let pos = 0;
      while (pos < text.length) {
        const idx = text.indexOf(secret, pos);
        if (idx === -1) break;
        exactSpans.push({ start: idx, end: idx + secret.length, replacement: '[REDACTED]', priority: 10 });
        pos = idx + secret.length;
      }
    }
  }

  const patternSpans: RedactionSpan[] = [];
  // 1. Embedded URL passwords (`user:pass@`) and single-token URL credentials (`<pat>@`)
  URL_CREDENTIALS_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_CREDENTIALS_RE.exec(text)) !== null) {
    const scheme = match[1]!;
    const user = match[2]!;
    const passStart = match.index + scheme.length + 3 + user.length + 1;
    const passEnd = match.index + match[0].length - 1;
    if (passEnd > passStart) {
      patternSpans.push({ start: passStart, end: passEnd, replacement: '[REDACTED]', priority: 20 });
    }
  }
  URL_SINGLE_USERINFO_RE.lastIndex = 0;
  while ((match = URL_SINGLE_USERINFO_RE.exec(text)) !== null) {
    const scheme = match[1]!;
    const userinfo = match[2]!;
    if (shouldRedactSingleUrlUserinfo(scheme, userinfo)) {
      const userStart = match.index + scheme.length + 3;
      const userEnd = match.index + match[0].length - 1;
      if (userEnd > userStart) {
        patternSpans.push({ start: userStart, end: userEnd, replacement: '[REDACTED]', priority: 20 });
      }
    }
  }

  // 2. Issuer-prefixed credentials, PEM private keys, and JWTs
  for (const { pattern, replacement } of ISSUER_PATTERNS) {
    pattern.lastIndex = 0;
    while ((match = pattern.exec(text)) !== null) {
      patternSpans.push({
        start: match.index,
        end: match.index + match[0].length,
        replacement,
        priority: 40,
      });
    }
  }

  // 3. Bearer / Basic auth scheme runs
  collectAuthSchemeSpans(text, BEARER_SCAN_RE, 8, patternSpans);
  collectAuthSchemeSpans(text, BASIC_SCAN_RE, 4, patternSpans);

  // Snapshot pattern value intervals before key-based redactors so a token consumed by an
  // earlier pattern (e.g. `Bearer a1b2c3d4_token: invalid`) is not re-parsed as a credential key.
  const preKeyIntervals = mergeSpanIntervals(patternSpans);

  // 4. Authorization / Cookie headers
  AUTH_HEADER_RE.lastIndex = 0;
  while ((match = AUTH_HEADER_RE.exec(text)) !== null) {
    const prefix = match[1]!;
    const keyStart = match.index;
    const valStart = keyStart + prefix.length;
    if (!overlapsMergedIntervals(keyStart, valStart, preKeyIntervals)) {
      patternSpans.push({
        start: valStart,
        end: keyStart + match[0].length,
        replacement: '[REDACTED_AUTH]',
        priority: 50,
      });
    }
  }
  COOKIE_HEADER_RE.lastIndex = 0;
  while ((match = COOKIE_HEADER_RE.exec(text)) !== null) {
    const prefix = match[1]!;
    const keyStart = match.index;
    const valStart = keyStart + prefix.length;
    if (!overlapsMergedIntervals(keyStart, valStart, preKeyIntervals)) {
      patternSpans.push({
        start: valStart,
        end: keyStart + match[0].length,
        replacement: '[REDACTED_COOKIE]',
        priority: 50,
      });
    }
  }

  // 5. Explicit credential-named inline assignments (linear O(N), uncapped closed & truncated multiline quotes)
  collectInlineAssignmentSpans(text, preKeyIntervals, patternSpans);

  // 6. Inline payment card security codes (CVV/CVC/CSC/security code)
  collectCvvSpans(text, preKeyIntervals, patternSpans);

  // 7. Luhn + IIN payment cards
  collectPaymentCardSpans(text, patternSpans);

  return replaceSpans(text, [...exactSpans, ...patternSpans]);
}

function collectCvvSpans(text: string, preKeyIntervals: readonly Interval[], outSpans: RedactionSpan[]): void {
  for (const pattern of [INLINE_CVV_DELIM_RE, INLINE_CVV_CAMEL_RE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const keyStart = match.index;
      const valStart = keyStart + match[1]!.length;
      if (!overlapsMergedIntervals(keyStart, valStart, preKeyIntervals)) {
        outSpans.push({
          start: valStart,
          end: keyStart + match[0].length,
          replacement: '[REDACTED_CVV]',
          priority: 70,
        });
      }
    }
  }
}

function replaceSpans(text: string, allSpans: RedactionSpan[]): string {
  if (allSpans.length === 0) return text;
  allSpans.sort((a, b) => a.start - b.start || b.end - a.end || b.priority - a.priority);

  const merged: RedactionSpan[] = [];
  for (const span of allSpans) {
    const prev = merged[merged.length - 1];
    if (!prev || span.start >= prev.end) {
      merged.push(span);
      continue;
    }
    if (span.end <= prev.end) {
      continue;
    }
    const mergedReplacement = prev.quotePrefix !== undefined
      ? `${prev.quotePrefix}[REDACTED]`
      : '[REDACTED]';
    merged[merged.length - 1] = {
      start: prev.start,
      end: span.end,
      replacement: mergedReplacement,
      priority: Math.max(prev.priority, span.priority),
      quotePrefix: prev.quotePrefix,
    };
  }

  let out = '';
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) out += text.slice(cursor, span.start);
    out += span.replacement;
    cursor = span.end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

/** Mask only card numbers and their security codes, for what a person writes themselves and is kept as written. */
export function redactPaymentCards(text: string): string {
  const spans: RedactionSpan[] = [];
  collectCvvSpans(text, [], spans);
  collectPaymentCardSpans(text, spans);
  return replaceSpans(text, spans);
}

/** Mask verified credentials and payment cards in plain text without ever throwing on truncated quotes. */
export function redactLocalText(text: string, secretValues: readonly string[] = []): string {
  if (text.length === 0) return text;
  if (!text.includes('\x1b')) {
    return redactLocalTextCore(text, secretValues);
  }
  // Inspect the ANSI-stripped ORIGINAL text first so colorized assignments & JSON (`jq -C`, `bat`,
  // `rich`, `pino-pretty`, `grep --color=always`) never let ANSI escape sequences detach keys from
  // their values or break quoted strings, while preserving benign colored text untouched.
  const stripped = stripAnsiSequences(text);
  const redactedStripped = redactLocalTextCore(stripped, secretValues);
  if (redactedStripped !== stripped) {
    return redactedStripped;
  }
  let out = redactPayloadBearingAnsiEscapes(text, (payload) => redactLocalTextCore(payload, secretValues));
  const hasAnsiSecretValue = secretValues.some((s) => s.length >= 4 && s.includes('\x1b'));
  if (hasAnsiSecretValue) {
    out = redactLocalTextCore(out, secretValues);
  }
  return out;
}

const MULTILINE_PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|[\s\S]*$)/g;

const PEM_PRIVATE_KEY_END_RE = /^[ \t]*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----\s*$/m;
const PEM_BODY_LINE_RE = /^\s*[A-Za-z0-9+/=]+\s*$/;

/** Text that starts partway into a private key has only the key's end to tell it by. */
function redactKeyLinesBeforeEnd(text: string): string {
  const lines = text.split('\n');
  for (let end = 1; end < lines.length; end += 1) {
    if (!PEM_PRIVATE_KEY_END_RE.test(lines[end]!)) continue;
    for (let i = end - 1; i >= 0 && PEM_BODY_LINE_RE.test(lines[i]!); i -= 1) lines[i] = '[REDACTED_PRIVATE_KEY]';
  }
  return lines.join('\n');
}

/**
 * Redact multi-line PEM private keys, multi-line vault secrets, and all `redactLocalText`
 * patterns while strictly preserving newline counts so line-indexed slicing (`read`, `grep`)
 * keeps accurate line numbers and can never leak inner lines of multi-line secrets.
 */
export function redactTextPreservingLines(
  raw: string,
  secretValues?: readonly string[],
): string {
  if (!raw) return raw;
  // 1. Replace multi-line PEM private key blocks line-for-line so line indices remain intact.
  let out = raw.replace(MULTILINE_PEM_PRIVATE_KEY_RE, (match) =>
    match
      .split('\n')
      .map(() => '[REDACTED_PRIVATE_KEY]')
      .join('\n'),
  );
  if (PEM_PRIVATE_KEY_END_RE.test(out)) out = redactKeyLinesBeforeEnd(out);

  // 2. Replace any multi-line exact vault secret literals line-for-line before single-line redaction.
  if (secretValues && secretValues.length > 0) {
    const multilineSecrets = secretValues
      .filter((s) => typeof s === 'string' && s.length >= 6 && (s.includes('\n') || s.includes('\r')))
      .sort((a, b) => b.length - a.length);
    for (const secret of multilineSecrets) {
      if (!out.includes(secret)) continue;
      const replacement = secret
        .split('\n')
        .map(() => '[REDACTED_SECRET]')
        .join('\n');
      out = out.split(secret).join(replacement);
    }
  }

  // 3. Apply standard local redaction line-by-line (safe because all multi-line patterns were handled above).
  if (!out.includes('\n')) {
    return redactLocalText(out, secretValues);
  }
  return out
    .split('\n')
    .map((line) => redactLocalText(line, secretValues))
    .join('\n');
}

function applyExportIdentityRedaction(text: string, ctx: ExportRedactionContext): string {
  let out = text;
  // Mask longer/specific profile values (e.g. email addresses) BEFORE shorter username tokens, case-insensitively.
  if (ctx.profileValues) {
    const sorted = [...ctx.profileValues].filter((v) => v.length >= 2).sort((a, b) => b.length - a.length);
    for (const val of sorted) {
      const escaped = escapeRegExp(val);
      const re = val.length <= 4
        ? new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu')
        : new RegExp(escaped, 'giu');
      out = out.replace(re, () => '[REDACTED_PROFILE]');
    }
  }
  if (ctx.homeDirectory) {
    const home = ctx.homeDirectory.replace(/[\\/]+$/, '');
    const sep = Math.max(home.lastIndexOf('/'), home.lastIndexOf('\\'));
    if (sep >= 0 && sep < home.length - 1) {
      const variants: Array<readonly [string, string]> = [
        [home, `${home.slice(0, sep + 1)}[REDACTED]`],
      ];
      if (home.includes('\\')) {
        const jsonEscaped = home.replace(/\\/g, '\\\\');
        const jsonPrefix = home.slice(0, sep + 1).replace(/\\/g, '\\\\');
        variants.push([jsonEscaped, `${jsonPrefix}[REDACTED]`]);
        const forward = home.replace(/\\/g, '/');
        const fwdSep = forward.lastIndexOf('/');
        variants.push([forward, `${forward.slice(0, fwdSep + 1)}[REDACTED]`]);
      }
      variants.sort((a, b) => b[0].length - a[0].length);
      for (const [needle, replacement] of variants) {
        // Case-insensitive match (macOS/Windows paths) without mangling sibling dirs like `/home/alice.old`
        out = out.replace(new RegExp(`${escapeRegExp(needle)}(?![\\p{L}\\p{N}_.-])`, 'giu'), () => replacement);
      }
    }
  }
  if (ctx.userName && ctx.userName.trim().length > 0) {
    const u = ctx.userName.trim();
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_.-])${escapeRegExp(u)}(?![\\p{L}\\p{N}_.-])`, 'giu'), () => '[REDACTED]');
  }
  return out;
}

/** Mask credentials/cards PLUS owner identity (home directory, username, profile values) for outbound export. */
export function redactExportText(text: string, ctx: ExportRedactionContext = {}): string {
  const local = redactLocalText(text, ctx.secretValues);
  if (!local.includes('\x1b')) {
    return applyExportIdentityRedaction(local, ctx);
  }
  const stripped = stripAnsiSequences(local);
  const redactedStripped = applyExportIdentityRedaction(stripped, ctx);
  if (redactedStripped !== stripped) {
    return redactedStripped;
  }
  let out = redactPayloadBearingAnsiEscapes(local, (payload) => applyExportIdentityRedaction(payload, ctx));
  const hasAnsiExportValue =
    Boolean(ctx.homeDirectory?.includes('\x1b'))
    || Boolean(ctx.userName?.includes('\x1b'))
    || Boolean(ctx.profileValues?.some((v) => v.includes('\x1b')));
  if (hasAnsiExportValue) {
    out = applyExportIdentityRedaction(out, ctx);
  }
  return out;
}

function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[\s.\[\]\/:_-]+/)
    .map((part) => part.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
}

function classifyKey(
  key: string,
  pathPrefix: readonly string[],
  tier: RedactionTier,
): 'secret' | 'profile' | 'telemetry-text' | undefined {
  const segs = [...pathPrefix, ...key.split(/[.\[\]\/:]+/).filter(Boolean)].map(normalizeToken).filter(Boolean);
  const leaf = segs.at(-1);
  if (leaf && SECRET_KEY_TOKENS.has(leaf)) return 'secret';
  const words = splitKeyWords(key);
  const lastWord = words.at(-1);
  const lastTwoWords = words.length >= 2 ? `${words[words.length - 2]!}${lastWord!}` : undefined;
  if (lastWord && SECRET_KEY_TOKENS.has(lastWord)) return 'secret';
  if (lastTwoWords && SECRET_KEY_TOKENS.has(lastTwoWords)) return 'secret';
  if ((leaf && CARD_LEAF_TOKENS.has(leaf)) || (lastWord && CARD_LEAF_TOKENS.has(lastWord)) || (lastTwoWords && CARD_LEAF_TOKENS.has(lastTwoWords))) {
    const parentWords = [...pathPrefix.flatMap(splitKeyWords), ...words.slice(0, -1)];
    for (let i = 0; i < segs.length - 1; i += 1) {
      if (CARD_PARENT_TOKENS.has(segs[i]!)) return 'secret';
    }
    for (const pw of parentWords) {
      if (CARD_PARENT_TOKENS.has(pw)) return 'secret';
    }
  }
  const flat = normalizeToken(key);
  if (SECRET_KEY_TOKENS.has(flat)) return 'secret';
  if (tier !== 'local' && ((leaf && PROFILE_KEY_TOKENS.has(leaf)) || (lastWord && PROFILE_KEY_TOKENS.has(lastWord)) || (lastTwoWords && PROFILE_KEY_TOKENS.has(lastTwoWords)))) {
    return 'profile';
  }
  if (tier === 'telemetry' && (!leaf || !TELEMETRY_ALLOWED_STRING_KEYS.has(leaf))) return 'telemetry-text';
  return undefined;
}

function isBinaryLike(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer);
}

function tryUnboxPrimitive(value: object): { readonly unboxed: true; readonly primitive: string | number | boolean } | { readonly unboxed: false } {
  try {
    if (utilTypes.isStringObject(value)) {
      return { unboxed: true, primitive: String.prototype.valueOf.call(value) };
    }
    if (utilTypes.isNumberObject(value)) {
      return { unboxed: true, primitive: Number.prototype.valueOf.call(value) };
    }
    if (utilTypes.isBooleanObject(value)) {
      return { unboxed: true, primitive: Boolean.prototype.valueOf.call(value) };
    }
  } catch {
    return { unboxed: false };
  }
  return { unboxed: false };
}

function allocateUniqueOutputKey(
  target: Record<string, unknown>,
  baseKey: string,
  nextSuffixByBase: Map<string, number>,
): string {
  if (!Object.prototype.hasOwnProperty.call(target, baseKey)) return baseKey;
  let idx = nextSuffixByBase.get(baseKey) ?? 2;
  while (Object.prototype.hasOwnProperty.call(target, `${baseKey}_${idx}`)) idx += 1;
  nextSuffixByBase.set(baseKey, idx + 1);
  return `${baseKey}_${idx}`;
}

function readOwnSafeDataProperty(record: object, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) return { ok: false };
    if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) return { ok: false };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

function readSafeErrorName(err: Error): { readonly ok: boolean; readonly value: unknown } {
  const ownDesc = readOwnSafeDataProperty(err, 'name');
  if (ownDesc.ok) return ownDesc;
  // If the Error instance defines an own getter/accessor for 'name', fail closed instead of invoking it!
  if (Object.prototype.hasOwnProperty.call(err, 'name')) return { ok: false, value: undefined };
  try {
    let proto: object | null = Object.getPrototypeOf(err) as object | null;
    let hops = 0;
    while (proto !== null && hops < 16) {
      hops += 1;
      if (utilTypes.isProxy(proto)) return { ok: false, value: undefined };
      const desc = readOwnSafeDataProperty(proto, 'name');
      if (desc.ok && typeof desc.value === 'string') return desc;
      proto = Object.getPrototypeOf(proto) as object | null;
    }
  } catch {
    return { ok: false, value: undefined };
  }
  return { ok: true, value: Error.prototype.name };
}

interface RedactionBudget {
  nodes: number;
  readonly seen: WeakSet<object>;
}

function redactValueInternal(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext,
  depth: number,
  pathPrefix: readonly string[],
  budget: RedactionBudget,
): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_STRUCTURED_REDACTION_NODES) return '[REDACTED_TRUNCATED]';

  if (typeof value === 'string') {
    // Telemetry tier is fail-closed BEFORE any JSON parsing: undeclared/top-level strings are withheld immediately
    if (tier === 'telemetry') {
      const leaf = pathPrefix.at(-1);
      if (pathPrefix.length === 0 || !leaf || !TELEMETRY_ALLOWED_STRING_KEYS.has(normalizeToken(leaf))) {
        return '[REDACTED_TEXT]';
      }
      const trimmed = value.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return '[REDACTED_TEXT]';
      }
      return redactExportText(value, ctx);
    }
    const trimmed = value.trim();
    if (depth < 4 && value.length <= 65_536 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return JSON.stringify(redactValueInternal(parsed, tier, ctx, depth + 1, pathPrefix, budget));
      } catch {
        // Not valid JSON; treat as ordinary text.
      }
    }
    return tier === 'export' ? redactExportText(value, ctx) : redactLocalText(value, ctx.secretValues);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'undefined') return undefined;
  if (depth >= 8) return '[...]';
  if (typeof value !== 'object') return '[REDACTED]';

  // Fail closed on Proxy objects (arbitrary traps)
  if (utilTypes.isProxy(value)) return '[REDACTED]';

  // Fail closed on binary buffers (never dump byte indices!)
  if (isBinaryLike(value)) return '[REDACTED_BINARY]';

  // Unbox boxed primitives (`new String(...)`, `new Number(...)`, `new Boolean(...)`)
  const unboxed = tryUnboxPrimitive(value);
  if (unboxed.unboxed) {
    return redactValueInternal(unboxed.primitive, tier, ctx, depth, pathPrefix, budget);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '[INVALID_DATE]' : value.toISOString();
  }

  if (value instanceof Error) {
    const errOut = Object.create(null) as Record<string, unknown>;
    const readErrorField = (prop: 'name' | 'message' | 'stack', fallback?: unknown): { readonly ok: boolean; readonly value: unknown } => {
      const ownDesc = readOwnSafeDataProperty(value, prop);
      if (ownDesc.ok) return ownDesc;
      // If the Error subclass defines an own getter/accessor for this property, fail closed instead of invoking it!
      if (Object.prototype.hasOwnProperty.call(value, prop)) return { ok: false, value: undefined };
      return { ok: true, value: fallback };
    };
    const nameField = readSafeErrorName(value);
    const msgField = readErrorField('message', '');
    const stackField = readErrorField('stack', undefined);
    errOut['name'] = !nameField.ok
      ? '[REDACTED]'
      : typeof nameField.value === 'string'
        ? redactValueInternal(nameField.value, tier, ctx, depth + 1, [...pathPrefix, 'name'], budget)
        : 'Error';
    errOut['message'] = !msgField.ok
      ? '[REDACTED]'
      : typeof msgField.value === 'string'
        ? (tier === 'telemetry' ? '[REDACTED_TEXT]' : tier === 'export' ? redactExportText(msgField.value, ctx) : redactLocalText(msgField.value, ctx.secretValues))
        : '[REDACTED]';
    if (stackField.ok && typeof stackField.value === 'string' && tier !== 'telemetry') {
      errOut['stack'] = tier === 'export' ? redactExportText(stackField.value, ctx) : redactLocalText(stackField.value, ctx.secretValues);
    }
    return errOut;
  }

  if (budget.seen.has(value)) return '[CIRCULAR]';
  budget.seen.add(value);
  try {
    if (Array.isArray(value)) {
      const remaining = MAX_STRUCTURED_REDACTION_NODES - budget.nodes;
      if (remaining <= 0 || value.length > remaining) {
        budget.nodes = MAX_STRUCTURED_REDACTION_NODES + 1;
        return '[REDACTED_TRUNCATED]';
      }
      const nextPrefix = tier === 'telemetry' ? [...pathPrefix, '[]'] : pathPrefix;
      const arrOut: unknown[] = [];
      const setSafeIndex = (idx: number, elem: unknown): void => {
        Object.defineProperty(arrOut, idx, {
          value: elem,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      };
      for (let i = 0; i < value.length; i += 1) {
        if (budget.nodes >= MAX_STRUCTURED_REDACTION_NODES) {
          setSafeIndex(arrOut.length, '[REDACTED_TRUNCATED]');
          break;
        }
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(value, i);
        } catch {
          budget.nodes += 1;
          setSafeIndex(arrOut.length, '[REDACTED]');
          continue;
        }
        if (!desc) {
          // Sparse hole: skip prototype lookup so inherited getters/values are never read.
          budget.nodes += 1;
          setSafeIndex(arrOut.length, undefined);
          continue;
        }
        if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
          // Own accessor at array index: fail closed without invoking getter.
          budget.nodes += 1;
          setSafeIndex(arrOut.length, '[REDACTED]');
          continue;
        }
        setSafeIndex(arrOut.length, redactValueInternal(desc.value, tier, ctx, depth + 1, nextPrefix, budget));
      }
      return arrOut;
    }

    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return '[REDACTED]';
    }
    const remainingKeys = MAX_STRUCTURED_REDACTION_NODES - budget.nodes;
    if (remainingKeys <= 0 || keys.length > remainingKeys) {
      budget.nodes = MAX_STRUCTURED_REDACTION_NODES + 1;
      return '[REDACTED_TRUNCATED]';
    }

    let siblingSecret = false;
    let siblingProfile = false;
    const siblingPrefixes: string[][] = [];
    for (const k of keys) {
      const norm = normalizeToken(k);
      const prop = readOwnSafeDataProperty(value, k);
      if (!prop.ok) continue;
      const v = prop.value;
      if (norm === 'secret' && v === true) {
        siblingSecret = true;
        break;
      }
      if (typeof v === 'string' && SIBLING_KEY_TOKENS.has(norm)) {
        const kind = classifyKey(v, pathPrefix, tier);
        if (kind === 'secret') {
          siblingSecret = true;
          break;
        }
        if (kind === 'profile') siblingProfile = true;
        const parts = v.split(/[.\[\]\/:]+/).filter(Boolean);
        if (parts.length > 0 && siblingPrefixes.length < 10) siblingPrefixes.push(parts);
      }
    }

    const out = Object.create(null) as Record<string, unknown>;
    const nextSuffixByBase = new Map<string, number>();
    for (const k of keys) {
      if (budget.nodes >= MAX_STRUCTURED_REDACTION_NODES) {
        budget.nodes = MAX_STRUCTURED_REDACTION_NODES + 1;
        const truncKey = allocateUniqueOutputKey(out, '[REDACTED_TRUNCATED]', nextSuffixByBase);
        Object.defineProperty(out, truncKey, {
          value: '[REDACTED_TRUNCATED]',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        break;
      }
      const prop = readOwnSafeDataProperty(value, k);
      const rawSafeKey = tier !== 'local' ? redactExportText(k, ctx) : redactLocalText(k, ctx.secretValues);
      // In telemetry tier, undeclared object keys are withheld as [REDACTED_KEY] so free-text keys cannot smuggle user content
      const telemetryKeyAllowed = tier !== 'telemetry' || isSafeTelemetryKeyName(k);
      const baseSafeKey = telemetryKeyAllowed ? rawSafeKey : '[REDACTED_KEY]';
      const safeKey = allocateUniqueOutputKey(out, baseSafeKey, nextSuffixByBase);
      const keyRedacted = rawSafeKey !== k;
      const norm = normalizeToken(k);
      const isSiblingVal = SIBLING_VALUE_TOKENS.has(norm);
      const directKind = classifyKey(k, pathPrefix, tier);

      let safeVal: unknown;
      if (!prop.ok) {
        budget.nodes += 1;
        safeVal = '[REDACTED]';
      } else {
        const v = prop.value;
        if (keyRedacted || directKind === 'secret' || (siblingSecret && isSiblingVal)) {
          budget.nodes += 1;
          safeVal = '[REDACTED]';
        } else if (directKind === 'profile' || (siblingProfile && isSiblingVal)) {
          budget.nodes += 1;
          safeVal = '[REDACTED_PROFILE]';
        } else if (tier === 'telemetry' && !telemetryKeyAllowed) {
          budget.nodes += 1;
          // Non-allowlisted telemetry keys withhold strings and nested subtrees fail-closed;
          // preserve only safe non-identifying scalar primitives or explicit binary/proxy markers.
          if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
            safeVal = v;
          } else if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
            safeVal = '[REDACTED]';
          } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
            safeVal = '[REDACTED_BINARY]';
          } else {
            safeVal = '[REDACTED_TEXT]';
          }
        } else if (directKind === 'telemetry-text' && typeof v === 'string') {
          budget.nodes += 1;
          safeVal = '[REDACTED_TEXT]';
        } else if (tier === 'telemetry' && TELEMETRY_ALLOWED_SCALAR_KEYS.has(norm) && !(typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined || v instanceof Date)) {
          budget.nodes += 1;
          if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
            safeVal = '[REDACTED]';
          } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
            safeVal = '[REDACTED_BINARY]';
          } else {
            safeVal = '[REDACTED_TEXT]';
          }
        } else if (
          tier === 'telemetry'
          && TELEMETRY_ALLOWED_STRING_KEYS.has(norm)
          && !TELEMETRY_ALLOWED_CONTAINER_KEYS.has(norm)
          && !(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined)
        ) {
          budget.nodes += 1;
          // String-only allowlisted telemetry keys must never accept arrays or objects (prevents `{ status: ['raw prompt'] }` or `{ status: { status: 'leaked' } }`)
          if (typeof v === 'object' && v !== null && utilTypes.isProxy(v)) {
            safeVal = '[REDACTED]';
          } else if (typeof v === 'object' && v !== null && isBinaryLike(v)) {
            safeVal = '[REDACTED_BINARY]';
          } else {
            safeVal = '[REDACTED_TEXT]';
          }
        } else {
          const nextPrefix = isSiblingVal && siblingPrefixes.length > 0
            ? [...pathPrefix, ...siblingPrefixes.flat()]
            : [...pathPrefix, ...k.split(/[.\[\]\/:]+/).filter(Boolean)];
          safeVal = redactValueInternal(v, tier, ctx, depth + 1, nextPrefix, budget);
        }
      }

      Object.defineProperty(out, safeKey, {
        value: safeVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    budget.seen.delete(value);
  }
}

/** Structurally redact any JSON-compatible value according to tier (`local`, `export`, `telemetry`). */
export function redactValue(
  value: unknown,
  tier: RedactionTier,
  ctx: ExportRedactionContext = {},
  depth = 0,
  pathPrefix: readonly string[] = [],
): unknown {
  return redactValueInternal(value, tier, ctx, depth, pathPrefix, {
    nodes: 0,
    seen: new WeakSet<object>(),
  });
}

export { StreamingSecretScrubber, type StreamingSecretScrubberOptions } from './stream-scrubber.ts';
export { dropLinkTracking, redactLink, redactLinksInText, sanitizeHistoryTitle, sanitizeHistoryUrl } from './links.ts';
export {
  CardMaterialRedactor,
  safeDecodePercent,
  type CardFieldGuard,
  type LiveCardFillBinding,
} from './card-redaction.ts';
