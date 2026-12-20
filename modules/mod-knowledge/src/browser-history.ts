import { Database } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Local browser history & bookmark discovery and safe read-only ingestion
 * lifted from `main@0793f5bee:platform/knowledge/browser-history/**`.
 *
 * Always copies live SQLite DBs (`History`, `places.sqlite`, `History.db`) to an isolated
 * temp folder before opening read-only so active browsers never lock or contend.
 */

export type BrowserFamily = 'chromium' | 'firefox' | 'safari';

export interface DiscoveredBrowserProfile {
  readonly id: string;
  readonly browser: string;
  readonly family: BrowserFamily;
  readonly profile: string;
  readonly historyDbPath?: string | undefined;
  readonly bookmarksPath?: string | undefined;
}

export interface BrowserHistoryEntry {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly visitCount: number;
  readonly lastVisitAt: number;
  readonly source: 'history' | 'bookmark';
  readonly browser: string;
}

const SENSITIVE_QUERY_KEYS = /token|key|secret|auth|session|jsessionid|sid|password|passwd|pwd|passphrase|pass|credential|creds?|ticket|cookie|code|state|jwt|bearer|sig|signature|otp|pin|hmac|nonce/i;
const MAX_URL_DECODE_PASSES = 4;
const MAX_NESTED_URL_DEPTH = 4;
const HTTP_SCHEME_PREFIX_RE = /^https?:(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])/i;
const ANY_SCHEME_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const EMBEDDED_SCHEME_URL_HINT_RE = /(?::\/\/|(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const SPECIAL_SCHEME_SCAN_RE = /(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+(?=[^\s"'<>\\/])|(?=[^\s"'<>]*[@?#;]))/gi;
const ENCODED_HASH_RE = /%(?:25)*23/i;
const ENCODED_QUERY_RE = /%(?:25)*3f/i;
const ENCODED_SEMICOLON_RE = /%(?:25)*3b/gi;
const HAS_ENCODED_SEMICOLON_RE = /%(?:25)*3b/i;

function safeDecodePercentRun(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    let out = '';
    for (let i = 0; i < run.length; ) {
      let decoded: string | null = null;
      for (const bytes of [4, 3, 2, 1]) {
        const end = i + bytes * 3;
        if (end > run.length) continue;
        try {
          decoded = decodeURIComponent(run.slice(i, end));
          i = end;
          break;
        } catch {
          // try shorter UTF-8 byte sequence
        }
      }
      if (decoded !== null) {
        out += decoded;
      } else {
        out += run.slice(i, i + 3);
        i += 3;
      }
    }
    return out;
  }
}

function decodePercentOnceSafe(value: string): string {
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, safeDecodePercentRun);
}

function decodePercentIteratively(value: string, maxPasses = MAX_URL_DECODE_PASSES): string {
  let current = value;
  for (let i = 0; i < maxPasses; i += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(current)) break;
    const decoded = decodePercentOnceSafe(current);
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

const SCHEME_OR_ROOT_URL_RE = /^(?:(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])|\/\/[^/\s]|\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)|[a-z][a-z0-9+.-]*:\/\/)/i;
const BARE_RELATIVE_NO_SPACE_RE = /^[a-zA-Z0-9._~:/@!$'()*+,;%-]+(?:[?#][^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const BARE_RELATIVE_WITH_SLASH_RE = /^[a-zA-Z0-9._~:@!$'()*+,;% -]+\/[a-zA-Z0-9._~:/@!$'()*+,;% -]*(?:\?[^\r\n"'<>]*=|#[^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;

function isBareRelativeUrlLike(trimmed: string): boolean {
  if (SCHEME_OR_ROOT_URL_RE.test(trimmed) || /^[?#]/.test(trimmed) || /^[a-zA-Z0-9_.%-]+=/.test(trimmed)) {
    return false;
  }
  return BARE_RELATIVE_NO_SPACE_RE.test(trimmed) || BARE_RELATIVE_WITH_SLASH_RE.test(trimmed);
}

function isValidHostLabel(label: string): boolean {
  if (label.length === 0 || label.length > 63) return false;
  const isAlnum = (c: number): boolean =>
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!isAlnum(label.charCodeAt(0)) || !isAlnum(label.charCodeAt(label.length - 1))) return false;
  for (let i = 1; i < label.length - 1; i += 1) {
    const c = label.charCodeAt(i);
    if (!isAlnum(c) && c !== 45) return false;
  }
  return true;
}

function isValidHostname(host: string, allowSingleLabel: boolean): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split('.');
  if (!allowSingleLabel && labels.length < 2) return false;
  for (const label of labels) {
    if (!isValidHostLabel(label)) return false;
  }
  return true;
}

function hasEmbeddedSchemeUrl(text: string): boolean {
  return text.includes('://') || EMBEDDED_SCHEME_URL_HINT_RE.test(text);
}

function findNextSchemeUrlStart(text: string, fromIndex: number): { readonly start: number; readonly afterSep: number } | null {
  let best: { readonly start: number; readonly afterSep: number } | null = null;
  let searchFrom = fromIndex;
  while (searchFrom < text.length) {
    const sepIdx = text.indexOf('://', searchFrom);
    if (sepIdx === -1) break;
    let start = sepIdx;
    const minStart = Math.max(fromIndex, sepIdx - 32);
    while (start > minStart) {
      const ch = text.charCodeAt(start - 1);
      const isSchemeChar =
        (ch >= 65 && ch <= 90)
        || (ch >= 97 && ch <= 122)
        || (ch >= 48 && ch <= 57)
        || ch === 43 || ch === 45 || ch === 46;
      if (!isSchemeChar) break;
      start -= 1;
    }
    while (start < sepIdx) {
      const ch = text.charCodeAt(start);
      if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) break;
      start += 1;
    }
    if (start < sepIdx) {
      best = { start, afterSep: sepIdx + 3 };
      break;
    }
    searchFrom = sepIdx + 3;
  }
  SPECIAL_SCHEME_SCAN_RE.lastIndex = fromIndex;
  const specialMatch = SPECIAL_SCHEME_SCAN_RE.exec(text);
  if (specialMatch && specialMatch.index !== undefined) {
    const cand = { start: specialMatch.index, afterSep: specialMatch.index + specialMatch[0].length };
    if (!best || cand.start < best.start || (cand.start === best.start && cand.afterSep > best.afterSep)) {
      best = cand;
    }
  }
  return best;
}

function replaceEmbeddedSchemeUrls(
  text: string,
  replacer: (rawUrl: string) => string,
): string {
  if (!hasEmbeddedSchemeUrl(text)) return text;
  let out = '';
  let lastIndex = 0;
  let found: { readonly start: number; readonly afterSep: number } | null;
  while ((found = findNextSchemeUrlStart(text, lastIndex)) !== null) {
    const start = found.start;
    let end = found.afterSep;
    while (end < text.length && !/[\s"'<>]/.test(text.charAt(end))) {
      end += 1;
    }
    let token = text.slice(start, end);
    if (end < text.length) {
      const restLimit = Math.min(text.length, end + 512);
      let lookEnd = end;
      while (lookEnd < restLimit && !/[\r\n"'<>]/.test(text.charAt(lookEnd))) {
        lookEnd += 1;
      }
      const lookaheadRaw = text.slice(end, lookEnd);
      const nextUrl = findNextSchemeUrlStart(lookaheadRaw, 0);
      const lookahead = nextUrl ? lookaheadRaw.slice(0, nextUrl.start) : lookaheadRaw;
      if (token.includes('?') || token.includes(';')) {
        const contRe = /(?:[&;][a-zA-Z0-9_.%-]+=[^\s"'<>]*|#[^\s"'<>]*)/g;
        let contMatch: RegExpExecArray | null;
        let extendedRelEnd = -1;
        while ((contMatch = contRe.exec(lookahead)) !== null) {
          extendedRelEnd = contMatch.index + contMatch[0].length;
        }
        if (extendedRelEnd > 0) {
          end += extendedRelEnd;
          token = text.slice(start, end);
        }
      } else {
        const pathQueryCont = /^ [^\s"'<>?]*\?[a-zA-Z0-9_.%-]+=[^\s"'<>]*/.exec(lookahead);
        if (pathQueryCont) {
          end += pathQueryCont[0].length;
          token = text.slice(start, end);
        }
      }
    }
    out += text.slice(lastIndex, start);
    out += replacer(token);
    lastIndex = end;
  }
  if (lastIndex === 0) return text;
  out += text.slice(lastIndex);
  return out;
}

function decodeUntilUrlOrDone(value: string, maxPasses = MAX_URL_DECODE_PASSES): string {
  let current = value;
  for (let i = 0; i < maxPasses; i += 1) {
    const trimmed = current.trim();
    if (
      SCHEME_OR_ROOT_URL_RE.test(trimmed)
      || /^[?#]/.test(trimmed)
      || isBareRelativeUrlLike(trimmed)
    ) {
      return current;
    }
    if (!/%[0-9a-fA-F]{2}/.test(current)) break;
    const decoded = decodePercentOnceSafe(current);
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

function isSensitiveParamKey(key: string, extraSecrets?: readonly string[]): boolean {
  const decodedKey = decodePercentIteratively(key);
  return (
    SENSITIVE_QUERY_KEYS.test(key)
    || SENSITIVE_QUERY_KEYS.test(decodedKey)
    || redactLocalText(decodedKey, extraSecrets) !== decodedKey
  );
}

function scrubMatrixParamsInSegment(
  rawSegment: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  const normalized = HAS_ENCODED_SEMICOLON_RE.test(rawSegment)
    ? rawSegment.replace(ENCODED_SEMICOLON_RE, ';')
    : rawSegment;
  if (!normalized.includes(';')) return rawSegment;
  const parts = normalized.split(';');
  const hasKvOrSensitive = parts.slice(1).some(
    (p) => p.includes('=') || decodePercentIteratively(p).includes('=') || isSensitiveParamKey(p, extraSecrets),
  );
  if (!hasKvOrSensitive) return rawSegment;
  const base = parts[0] ?? '';
  const kept: string[] = [base];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (!part) continue;
    const rawEqIdx = part.indexOf('=');
    let key: string | null = null;
    let val: string | null = null;
    if (rawEqIdx >= 0) {
      key = part.slice(0, rawEqIdx);
      val = part.slice(rawEqIdx + 1);
    } else {
      const decodedPart = decodePercentIteratively(part);
      const decodedEqIdx = decodedPart.indexOf('=');
      if (decodedEqIdx > 0) {
        key = decodedPart.slice(0, decodedEqIdx);
        val = decodedPart.slice(decodedEqIdx + 1);
      }
    }
    if (key !== null && val !== null) {
      if (isSensitiveParamKey(key, extraSecrets)) {
        continue;
      }
      if (depth >= MAX_NESTED_URL_DEPTH) {
        kept.push(`${key}=[REDACTED_NESTED_URL]`);
        continue;
      }
      const cleanVal = sanitizeQueryParamValue(val, depth + 1, extraSecrets);
      const safeVal = cleanVal !== val && /[/?#;]/.test(cleanVal)
        ? encodeURIComponent(cleanVal)
        : cleanVal;
      kept.push(`${key}=${safeVal}`);
    } else {
      if (isSensitiveParamKey(part, extraSecrets)) continue;
      const decoded = decodePercentIteratively(part);
      const redacted = redactLocalText(decoded, extraSecrets);
      kept.push(redacted !== decoded ? redacted : redactLocalText(part, extraSecrets));
    }
  }
  return kept.join(';');
}

function scrubEncodedQueryInSegment(rawSegment: string, depth: number, extraSecrets?: readonly string[]): string {
  const qMatch = ENCODED_QUERY_RE.exec(rawSegment);
  if (!qMatch || qMatch.index === undefined) return rawSegment;
  const prefix = rawSegment.slice(0, qMatch.index);
  const rawQueryPart = rawSegment.slice(qMatch.index);
  const decodedQuery = decodePercentIteratively(rawQueryPart);
  if (!decodedQuery.startsWith('?') || !decodedQuery.includes('=')) return rawSegment;
  if (depth >= MAX_NESTED_URL_DEPTH) return `${prefix}[REDACTED_NESTED_URL]`;
  const cleanQuery = scrubUrlQueryString(decodedQuery, depth + 1, extraSecrets);
  return cleanQuery ? `${prefix}${encodeURIComponent(cleanQuery)}` : prefix;
}

function scrubUrlPath(pathname: string, depth: number, extraSecrets?: readonly string[]): string {
  let workingPathname = pathname;
  if (hasEmbeddedSchemeUrl(workingPathname)) {
    workingPathname = replaceEmbeddedSchemeUrls(workingPathname, (match) => {
      if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
      const clean = sanitizeAnySchemeUrlInternal(match, depth + 1, extraSecrets)
        ?? (() => {
          const decodedMatch = decodePercentIteratively(match);
          return decodedMatch !== match
            ? sanitizeAnySchemeUrlInternal(decodedMatch, depth + 1, extraSecrets)
            : null;
        })();
      return clean ?? '[REDACTED_NESTED_URL]';
    });
  }
  const segments = workingPathname.split('/');
  const scrubbedSegments: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? '';
    const decodedRaw = decodePercentIteratively(segment);
    const decodedTrimmed = decodedRaw.trim();
    const isFullNestedPathUrl =
      HTTP_SCHEME_PREFIX_RE.test(decodedTrimmed)
      || /^\/\/[^/\s]/.test(decodedTrimmed)
      || ANY_SCHEME_PREFIX_RE.test(decodedTrimmed);
    if (isFullNestedPathUrl) {
      if (depth >= MAX_NESTED_URL_DEPTH) {
        scrubbedSegments.push('[REDACTED_NESTED_URL]');
      } else {
        const nestedClean = sanitizeQueryParamValue(segment, depth + 1, extraSecrets);
        scrubbedSegments.push(encodeURIComponent(nestedClean));
      }
      continue;
    }

    const hasMatrixBeforeQuery = (() => {
      const qIdx = decodedRaw.indexOf('?');
      const semiIdx = decodedRaw.indexOf(';');
      return semiIdx >= 0 && (qIdx === -1 || semiIdx < qIdx);
    })();
    if (!hasMatrixBeforeQuery) {
      if (decodedTrimmed.includes('#')) {
        const hashMatch = ENCODED_HASH_RE.exec(segment);
        const literalHashIdx = segment.indexOf('#');
        const cutIdx = hashMatch && hashMatch.index !== undefined
          ? (literalHashIdx >= 0 ? Math.min(hashMatch.index, literalHashIdx) : hashMatch.index)
          : literalHashIdx;
        const beforeHash = cutIdx >= 0 ? segment.slice(0, cutIdx) : segment;
        const beforeDecoded = decodePercentIteratively(beforeHash);
        let cleanedBefore: string;
        if (beforeDecoded.includes('?') && beforeDecoded.includes('=')) {
          cleanedBefore = depth >= MAX_NESTED_URL_DEPTH
            ? '[REDACTED_NESTED_URL]'
            : encodeURIComponent(sanitizeQueryParamValue(beforeHash, depth + 1, extraSecrets));
        } else {
          const scrubbedAuth = beforeDecoded.includes('@')
            ? tryScrubSingleUrlToken(beforeDecoded.trim(), depth + 1, extraSecrets)
            : null;
          if (scrubbedAuth !== null) {
            cleanedBefore = scrubbedAuth;
          } else {
            const redactedBefore = redactLocalText(beforeDecoded, extraSecrets);
            cleanedBefore = redactedBefore !== beforeDecoded
              ? redactedBefore
              : redactLocalText(beforeHash, extraSecrets);
          }
        }
        scrubbedSegments.push(cleanedBefore);
        break;
      }
      if (decodedTrimmed.includes('?') && decodedTrimmed.includes('=')) {
        if (depth >= MAX_NESTED_URL_DEPTH) {
          scrubbedSegments.push('[REDACTED_NESTED_URL]');
        } else {
          const nestedClean = sanitizeQueryParamValue(segment, depth + 1, extraSecrets);
          scrubbedSegments.push(encodeURIComponent(nestedClean));
        }
        continue;
      }
    }

    const matrixScrubbed = scrubMatrixParamsInSegment(segment, depth, extraSecrets);
    const decodedAfterMatrix = decodePercentIteratively(matrixScrubbed);
    if (decodedAfterMatrix.includes('#')) {
      const hashMatch = ENCODED_HASH_RE.exec(matrixScrubbed);
      const literalHashIdx = matrixScrubbed.indexOf('#');
      const cutIdx = hashMatch && hashMatch.index !== undefined
        ? (literalHashIdx >= 0 ? Math.min(hashMatch.index, literalHashIdx) : hashMatch.index)
        : literalHashIdx;
      const beforeHash = cutIdx >= 0 ? matrixScrubbed.slice(0, cutIdx) : matrixScrubbed;
      const queryScrubbed = scrubEncodedQueryInSegment(beforeHash, depth, extraSecrets);
      const decodedBefore = decodePercentIteratively(queryScrubbed);
      const scrubbedAuth = decodedBefore.includes('@')
        ? tryScrubSingleUrlToken(decodedBefore.trim(), depth + 1, extraSecrets)
        : null;
      if (scrubbedAuth !== null) {
        scrubbedSegments.push(scrubbedAuth);
      } else {
        const redactedBefore = redactLocalText(decodedBefore, extraSecrets);
        scrubbedSegments.push(redactedBefore !== decodedBefore ? redactedBefore : redactLocalText(queryScrubbed, extraSecrets));
      }
      break;
    }
    const finalSeg = decodedAfterMatrix.includes('?') && decodedAfterMatrix.includes('=')
      ? scrubEncodedQueryInSegment(matrixScrubbed, depth, extraSecrets)
      : matrixScrubbed;
    const decoded = decodePercentIteratively(finalSeg);
    if (decoded.includes('@')) {
      const scrubbedAuth = tryScrubSingleUrlToken(decoded.trim(), depth + 1, extraSecrets);
      if (scrubbedAuth !== null) {
        scrubbedSegments.push(scrubbedAuth);
        continue;
      }
    }
    const redacted = redactLocalText(decoded, extraSecrets);
    scrubbedSegments.push(redacted !== decoded ? redacted : redactLocalText(finalSeg, extraSecrets));
  }
  return scrubbedSegments.join('/');
}

function scrubUrlQueryString(rawSearch: string, depth: number, extraSecrets?: readonly string[]): string {
  const stripped = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!stripped) return '';
  const kept = new URLSearchParams();
  // Split on both '&' and ';' when ';' introduces key=value parameters or sensitive flags
  // (e.g. ?q=hello;session=SECRET;code=123 or ?a=1;token).
  const ampParts = stripped.split('&');
  for (const ampPart of ampParts) {
    if (!ampPart) continue;
    const semiCandidates = ampPart.includes(';') ? ampPart.split(';') : null;
    const semiParts = semiCandidates && semiCandidates.slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p, extraSecrets))
      ? semiCandidates
      : [ampPart];
    for (const piece of semiParts) {
      if (!piece) continue;
      const eqIdx = piece.indexOf('=');
      const rawKey = eqIdx === -1 ? piece : piece.slice(0, eqIdx);
      const rawVal = eqIdx === -1 ? '' : piece.slice(eqIdx + 1);
      let key: string;
      let val: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        key = rawKey;
      }
      try {
        val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      } catch {
        val = rawVal;
      }
      if (isSensitiveParamKey(rawKey, extraSecrets) || isSensitiveParamKey(key, extraSecrets)) {
        continue;
      }
      kept.append(key, sanitizeQueryParamValue(val, depth, extraSecrets));
    }
  }
  const out = kept.toString().replace(/%5[Bb](REDACTED(?:_[A-Z0-9]+)*)%5[Dd]/g, '[$1]');
  return out ? `?${out}` : '';
}

function scrubUrlQueryParams(params: URLSearchParams, depth: number, extraSecrets?: readonly string[]): void {
  const entries = [...params.entries()];
  for (const key of [...new Set(params.keys())]) {
    params.delete(key);
  }
  for (const [key, val] of entries) {
    if (isSensitiveParamKey(key, extraSecrets)) {
      continue;
    }
    params.append(key, sanitizeQueryParamValue(val, depth, extraSecrets));
  }
}

function parseTolerantQuerySegments(
  raw: string,
): Array<{ readonly key: string; readonly value: string | undefined; readonly sep: string }> | null {
  if (!raw.includes('=') && !/[&;]/.test(raw)) return null;
  const parts = raw.split(/([&;])/);
  const out: Array<{ readonly key: string; readonly value: string | undefined; readonly sep: string }> = [];
  let pendingSep = '';
  let hasKvPair = false;
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i] ?? '';
    if (i % 2 === 1) {
      pendingSep = token;
      continue;
    }
    if (!token) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx === 0) return null;
    if (eqIdx === -1) {
      // Tolerate valueless flag segments (e.g. `debug&code=SECRET` or `hello;session=SECRET`)
      if (!/^[a-zA-Z0-9_.%-]{1,128}$/.test(token)) return null;
      out.push({ key: token, value: undefined, sep: pendingSep });
      pendingSep = '';
      continue;
    }
    const key = token.slice(0, eqIdx);
    if (!/^[a-zA-Z0-9_.%-]{1,128}$/.test(key)) return null;
    const value = token.slice(eqIdx + 1);
    hasKvPair = true;
    out.push({ key, value, sep: pendingSep });
    pendingSep = '';
  }
  return out.length > 0 && (hasKvPair || out.length >= 2) ? out : null;
}

function scrubInlineQueryParts(
  rawQuery: string,
  depth: number,
  extraSecrets?: readonly string[],
): { readonly changed: boolean; readonly cleaned: string } {
  const kept: string[] = [];
  let changed = false;
  const ampParts = rawQuery.split('&');
  for (const ampPart of ampParts) {
    if (!ampPart) continue;
    const semiCandidates = ampPart.includes(';') ? ampPart.split(';') : null;
    const semiParts = semiCandidates && semiCandidates.slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p, extraSecrets))
      ? semiCandidates
      : [ampPart];
    for (const piece of semiParts) {
      if (!piece) continue;
      const eqIdx = piece.indexOf('=');
      if (eqIdx === -1) {
        if (isSensitiveParamKey(piece, extraSecrets)) {
          changed = true;
          continue;
        }
        kept.push(piece);
        continue;
      }
      const rawKey = piece.slice(0, eqIdx);
      const rawVal = piece.slice(eqIdx + 1);
      let key: string;
      let val: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        key = rawKey;
      }
      try {
        val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      } catch {
        val = rawVal;
      }
      if (isSensitiveParamKey(rawKey, extraSecrets) || isSensitiveParamKey(key, extraSecrets)) {
        changed = true;
        continue;
      }
      if (depth >= MAX_NESTED_URL_DEPTH) {
        changed = true;
        kept.push(`${key}=[REDACTED_NESTED_URL]`);
        continue;
      }
      const cleanVal = sanitizeQueryParamValue(val, depth + 1, extraSecrets);
      if (cleanVal !== val) {
        changed = true;
        kept.push(`${key}=${cleanVal}`);
      } else {
        kept.push(piece);
      }
    }
  }
  return { changed, cleaned: kept.join('&') };
}

function scrubSpacePrefixedQueryOrHash(
  text: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  let current = text;
  const qIdx = current.indexOf('?');
  if (qIdx > 0) {
    const prefix = current.slice(0, qIdx);
    const rest = current.slice(qIdx + 1);
    const hashIdx = rest.indexOf('#');
    const queryPart = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const hadHash = hashIdx >= 0;
    if (queryPart.includes('=')) {
      if (depth >= MAX_NESTED_URL_DEPTH) {
        const inlineCheck = scrubInlineQueryParts(queryPart, depth, extraSecrets);
        if (hadHash || inlineCheck.changed) {
          return '[REDACTED_NESTED_URL]';
        }
      } else {
        const { changed, cleaned } = scrubInlineQueryParts(queryPart, depth, extraSecrets);
        if (hadHash || changed) {
          current = cleaned ? `${prefix}?${cleaned}` : prefix;
        }
      }
    }
  }
  const sepMatch = /([&;])([a-zA-Z0-9_.%-]{1,128})=/.exec(current);
  if (sepMatch && sepMatch.index !== undefined && sepMatch.index > 0) {
    const prefix = current.slice(0, sepMatch.index);
    const firstSep = sepMatch[1] ?? '&';
    const rest = current.slice(sepMatch.index + 1);
    const hashIdx = rest.indexOf('#');
    const queryPart = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const hadHash = hashIdx >= 0;
    if (depth >= MAX_NESTED_URL_DEPTH) {
      const inlineCheck = scrubInlineQueryParts(queryPart, depth, extraSecrets);
      if (hadHash || inlineCheck.changed) {
        return '[REDACTED_NESTED_URL]';
      }
    } else {
      const { changed, cleaned } = scrubInlineQueryParts(queryPart, depth, extraSecrets);
      if (hadHash || changed) {
        current = cleaned ? `${prefix}${firstSep}${cleaned}` : prefix;
      }
    }
  }
  const hashIdx = current.indexOf('#');
  if (hashIdx > 0) {
    const frag = current.slice(hashIdx + 1);
    if (/[=?]/.test(frag) || SENSITIVE_QUERY_KEYS.test(frag) || redactLocalText(frag, extraSecrets) !== frag) {
      current = current.slice(0, hashIdx);
    }
  }
  return current;
}

function sanitizeQueryParamValue(rawValue: string, depth: number, extraSecrets?: readonly string[]): string {
  const stepDecoded = decodeUntilUrlOrDone(rawValue);
  const stepTrimmed = stepDecoded.trim();
  const isBareQueryOrHash = /^[?#]/.test(stepTrimmed);
  const isRootRelativeUrl = !/^\/\/[^/\s]/.test(stepTrimmed) && /^\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)/.test(stepTrimmed);
  const isBareRelativeUrl = isBareRelativeUrlLike(stepTrimmed);
  const isRelativeWithQueryOrHash = isRootRelativeUrl || isBareRelativeUrl;
  const isUrlLike = SCHEME_OR_ROOT_URL_RE.test(stepTrimmed)
    || isBareQueryOrHash
    || isRelativeWithQueryOrHash;

  if (isUrlLike) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    if (HTTP_SCHEME_PREFIX_RE.test(stepTrimmed)) {
      const nested = sanitizeHistoryUrlInternal(stepTrimmed, depth + 1, extraSecrets);
      if (nested) return nested.url;
      return '[REDACTED_NESTED_URL]';
    }
    if (/^\/\/[^/\s]/.test(stepTrimmed)) {
      const nested = sanitizeHistoryUrlInternal(`https:${stepTrimmed}`, depth + 1, extraSecrets);
      if (nested) return nested.url.replace(/^https:/i, '');
      return '[REDACTED_NESTED_URL]';
    }
    if (isBareQueryOrHash) {
      if (stepTrimmed.startsWith('#')) {
        // Strip fragment-only redirect targets (e.g. `#/callback?code=...`, `#access_token=...`)
        return '';
      }
      const hashIdx = stepTrimmed.indexOf('#');
      const queryOnly = hashIdx >= 0 ? stepTrimmed.slice(0, hashIdx) : stepTrimmed;
      return redactLocalText(scrubUrlQueryString(queryOnly, depth + 1, extraSecrets), extraSecrets);
    }
    if (isRelativeWithQueryOrHash) {
      try {
        const hadLeadingSlash = stepTrimmed.startsWith('/');
        const rel = new URL(hadLeadingSlash ? stepTrimmed : `/${stepTrimmed}`, 'https://relative.invalid');
        rel.hash = '';
        rel.pathname = scrubUrlPath(rel.pathname, depth + 1, extraSecrets);
        rel.search = scrubUrlQueryString(rel.search, depth + 1, extraSecrets);
        const pathPart = hadLeadingSlash ? rel.pathname : rel.pathname.replace(/^\//, '');
        return redactLocalText(`${pathPart}${rel.search}`, extraSecrets);
      } catch {
        return '[REDACTED_NESTED_URL]';
      }
    }
    try {
      const custom = new URL(stepTrimmed);
      custom.username = '';
      custom.password = '';
      custom.hash = '';
      if (!scrubCustomSchemeHost(custom, depth, extraSecrets)) {
        return '[REDACTED_NESTED_URL]';
      }
      custom.pathname = scrubUrlPath(custom.pathname, depth + 1, extraSecrets);
      const scrubbedSearch = scrubUrlQueryString(custom.search, depth + 1, extraSecrets);
      custom.search = scrubbedSearch;
      if (!scrubbedSearch) scrubUrlQueryParams(custom.searchParams, depth + 1, extraSecrets);
      return redactLocalText(custom.toString(), extraSecrets);
    } catch {
      return '[REDACTED_NESTED_URL]';
    }
  }

  if (!/\s/.test(stepTrimmed)) {
    const singleTokenScrubbed = tryScrubSingleUrlToken(stepTrimmed, depth + 1, extraSecrets);
    if (singleTokenScrubbed !== null) {
      return singleTokenScrubbed;
    }
  }

  const fullyDecoded = decodePercentIteratively(stepDecoded);
  const fullTrimmed = fullyDecoded.trim();
  const tolerantPairs = parseTolerantQuerySegments(fullTrimmed);
  if (tolerantPairs) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      if (tolerantPairs.some((pair) => pair.value !== undefined || isSensitiveParamKey(pair.key, extraSecrets))) {
        return '[REDACTED_NESTED_URL]';
      }
    } else {
      const rebuilt: string[] = [];
      let changed = false;
      for (const pair of tolerantPairs) {
        if (isSensitiveParamKey(pair.key, extraSecrets)) {
          changed = true;
          continue;
        }
        if (pair.value === undefined) {
          rebuilt.push(pair.key);
        } else {
          const cleanVal = sanitizeQueryParamValue(pair.value, depth + 1, extraSecrets);
          if (cleanVal !== pair.value) changed = true;
          rebuilt.push(`${pair.key}=${cleanVal}`);
        }
      }
      if (changed) {
        return redactLocalText(rebuilt.join('&'), extraSecrets);
      }
    }
  }

  let sanitized = fullyDecoded;
  if (hasEmbeddedSchemeUrl(sanitized)) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    sanitized = replaceEmbeddedSchemeUrls(sanitized, (match) => {
      const nested = sanitizeAnySchemeUrlInternal(match, depth + 1, extraSecrets)
        ?? (() => {
          const decodedMatch = decodePercentIteratively(match);
          return decodedMatch !== match
            ? sanitizeAnySchemeUrlInternal(decodedMatch, depth + 1, extraSecrets)
            : null;
        })();
      return nested ?? '[REDACTED_NESTED_URL]';
    });
  }
  if (/[@?#;/]/.test(sanitized)) {
    sanitized = scrubEmbeddedUrlTokens(sanitized, depth + 1, extraSecrets);
  }
  if (/[?&;#]/.test(sanitized)) {
    sanitized = scrubSpacePrefixedQueryOrHash(sanitized, depth, extraSecrets);
  }
  const redacted = redactLocalText(sanitized, extraSecrets);
  if (sanitized !== fullyDecoded || redacted !== sanitized) {
    return redacted;
  }
  return redactLocalText(rawValue, extraSecrets);
}

function scrubCustomSchemeHost(
  custom: URL,
  depth: number,
  extraSecrets?: readonly string[],
): boolean {
  if (!custom.host || !/%(?:25)*40/i.test(custom.host)) return true;
  if (depth >= MAX_NESTED_URL_DEPTH) return false;
  const decodedHost = decodePercentIteratively(custom.host);
  const scrubbedAuth = tryScrubSingleUrlToken(decodedHost, depth + 1, extraSecrets);
  if (
    scrubbedAuth === null
    || scrubbedAuth === '[REDACTED_NESTED_URL]'
    || scrubbedAuth === '[REDACTED_URL]'
  ) {
    return false;
  }
  const prevHost = custom.host;
  custom.host = scrubbedAuth;
  if (
    custom.host === prevHost
    || custom.host.toLowerCase() !== scrubbedAuth.toLowerCase()
    || /%(?:25)*40/i.test(custom.host)
    || custom.host.includes('@')
  ) {
    return false;
  }
  return true;
}

function sanitizeAnySchemeUrlInternal(
  rawUrl: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
  const trimmed = rawUrl.trim();
  if (HTTP_SCHEME_PREFIX_RE.test(trimmed)) {
    const clean = sanitizeHistoryUrlInternal(trimmed, depth, extraSecrets);
    return clean ? clean.url : null;
  }
  if (!ANY_SCHEME_PREFIX_RE.test(trimmed)) return null;
  try {
    const custom = new URL(trimmed);
    custom.username = '';
    custom.password = '';
    custom.hash = '';
    if (!scrubCustomSchemeHost(custom, depth, extraSecrets)) {
      return '[REDACTED_NESTED_URL]';
    }
    custom.pathname = scrubUrlPath(custom.pathname, depth, extraSecrets);
    const scrubbedSearch = scrubUrlQueryString(custom.search, depth, extraSecrets);
    custom.search = scrubbedSearch;
    if (!scrubbedSearch) scrubUrlQueryParams(custom.searchParams, depth, extraSecrets);
    return redactLocalText(custom.toString(), extraSecrets);
  } catch {
    return null;
  }
}

function tryScrubSingleUrlToken(
  token: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  if (!token) return null;
  if (ANY_SCHEME_PREFIX_RE.test(token)) {
    if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
    return sanitizeAnySchemeUrlInternal(token, depth, extraSecrets) ?? '[REDACTED_URL]';
  }
  if (token.startsWith('//') && token.length > 2 && token[2] !== '/') {
    if (token.includes('@') || /\?[^?\s]/.test(token) || token.includes('#') || /;[a-zA-Z0-9_.%-]+=/.test(token)) {
      if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
      const clean = sanitizeHistoryUrlInternal(`https:${token}`, depth, extraSecrets);
      return clean ? clean.url.replace(/^https:/i, '') : null;
    }
    return null;
  }
  if (token.startsWith('/') && !token.startsWith('//')) {
    if (/[?#]|;[a-zA-Z0-9_.%-]+=/.test(token)) {
      return sanitizeQueryParamValue(token, depth, extraSecrets);
    }
    return null;
  }
  if (token.startsWith('?') && token.includes('=')) {
    const hashIdx = token.indexOf('#');
    const queryOnly = hashIdx >= 0 ? token.slice(0, hashIdx) : token;
    const { changed, cleaned } = scrubInlineQueryParts(queryOnly.slice(1), depth, extraSecrets);
    if (changed || hashIdx >= 0) {
      return cleaned ? `?${cleaned}` : '';
    }
    return null;
  }
  if (token.startsWith('#') && (/[=?]/.test(token.slice(1)) || SENSITIVE_QUERY_KEYS.test(token.slice(1)))) {
    return '';
  }
  if (!token.includes('@') && !token.includes('?') && !token.includes('#') && !token.includes(';')) {
    return null;
  }
  if (/^mailto:/i.test(token)) return null;

  let authEnd = token.length;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    if (ch === 47 || ch === 63 || ch === 35 || ch === 59) {
      authEnd = i;
      break;
    }
  }
  const authority = token.slice(0, authEnd);
  const rest = token.slice(authEnd);
  const atIdx = authority.lastIndexOf('@');
  if (atIdx === 0) return null;
  const userinfo = atIdx > 0 ? authority.slice(0, atIdx) : '';
  const colonInUserinfo = userinfo.indexOf(':');
  const hasBasicAuthPassword = atIdx > 0 && colonInUserinfo >= 0 && (colonInUserinfo > 0 || userinfo.length > 1);
  const hostPort = atIdx > 0 ? authority.slice(atIdx + 1) : authority;
  let host = hostPort;
  let hasPort = false;
  let isBracketedIpv6 = false;
  if (hostPort.startsWith('[')) {
    const closeBracket = hostPort.indexOf(']');
    if (closeBracket <= 1) return null;
    const ipv6Body = hostPort.slice(1, closeBracket);
    if (!ipv6Body.includes(':') || !/^[0-9a-fA-F:.]+$/.test(ipv6Body)) return null;
    const afterBracket = hostPort.slice(closeBracket + 1);
    if (afterBracket.length > 0) {
      if (!afterBracket.startsWith(':')) return null;
      const portStr = afterBracket.slice(1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const portNum = Number(portStr);
      if (portNum < 1 || portNum > 65535) return null;
      hasPort = true;
    }
    host = hostPort.slice(0, closeBracket + 1);
    isBracketedIpv6 = true;
  } else {
    const colonIdx = hostPort.indexOf(':');
    if (colonIdx >= 0) {
      const portStr = hostPort.slice(colonIdx + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      const portNum = Number(portStr);
      if (portNum < 1 || portNum > 65535) return null;
      host = hostPort.slice(0, colonIdx);
      hasPort = true;
    }
  }
  const hasPath = rest.startsWith('/');
  const hasNonEmptyQuery = /\?[^?\s]/.test(rest);
  const hasHash = rest.includes('#');
  const hasMatrixKv = rest.includes(';') && /;[a-zA-Z0-9_.%-]+=/.test(rest);
  const hasQueryOrHashOrMatrix = hasNonEmptyQuery || hasHash || hasMatrixKv;
  if (!hasBasicAuthPassword && !hasQueryOrHashOrMatrix) return null;
  const isLocalhost = host.toLowerCase() === 'localhost';
  const allowSingleLabel = isLocalhost || hasBasicAuthPassword || ((hasPort || hasPath) && hasQueryOrHashOrMatrix);
  if (!isBracketedIpv6 && !isValidHostname(host, allowSingleLabel)) return null;
  if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
  const clean = sanitizeHistoryUrlInternal(`https://${token}`, depth, extraSecrets);
  if (!clean) return null;
  const stripped = clean.url.replace(/^https:\/\//i, '');
  return !rest && stripped.endsWith('/') ? stripped.slice(0, -1) : stripped;
}

function scrubEmbeddedUrlTokens(
  text: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  return text.replace(/[^\s"'<>]+/g, (rawToken) => {
    if (rawToken.includes('://')) return rawToken;
    let lead = '';
    let trail = '';
    let core = rawToken;
    if (core.length >= 2) {
      const first = core.charAt(0);
      const last = core.charAt(core.length - 1);
      if ((first === '(' && last === ')') || (first === '[' && last === ']') || (first === '{' && last === '}')) {
        lead = first;
        trail = last;
        core = core.slice(1, -1);
      }
    }
    const scrubbed = tryScrubSingleUrlToken(core, depth, extraSecrets);
    if (scrubbed !== null) return `${lead}${scrubbed}${trail}`;
    if (!core.includes('?') && !core.includes('#') && /[.,;:!]$/.test(core)) {
      const punct = core.charAt(core.length - 1);
      const trimmedCore = core.slice(0, -1);
      const scrubbedTrimmed = tryScrubSingleUrlToken(trimmedCore, depth, extraSecrets);
      if (scrubbedTrimmed !== null) return `${lead}${scrubbedTrimmed}${punct}${trail}`;
    }
    return rawToken;
  });
}

function sanitizeHistoryUrlInternal(
  rawUrl: string,
  depth: number,
  extraSecrets?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Strip embedded credentials, fragment, matrix params, & sensitive/nested query parameters
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.pathname = scrubUrlPath(parsed.pathname, depth, extraSecrets);
    parsed.search = scrubUrlQueryString(parsed.search, depth, extraSecrets);
    return {
      url: redactLocalText(parsed.toString(), extraSecrets),
      domain: parsed.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function sanitizeHistoryUrl(
  rawUrl: string,
  extraSecrets?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  return sanitizeHistoryUrlInternal(rawUrl, 0, extraSecrets);
}

/**
 * Scrub URL-borne credentials, sensitive query/matrix parameters, and fragments from browser
 * history and bookmark titles (browsers routinely store the raw URL as title when a page has
 * no `<title>`), then apply `redactLocalText`.
 */
export function sanitizeHistoryTitle(
  rawTitle: string | null | undefined,
  fallbackDomain: string,
  extraSecrets?: readonly string[],
): string {
  const trimmed = (rawTitle ?? '').trim();
  if (!trimmed) {
    return redactLocalText(fallbackDomain, extraSecrets);
  }
  let out = trimmed;
  if (!/\s/.test(trimmed)) {
    const single = tryScrubSingleUrlToken(trimmed, 0, extraSecrets);
    if (single !== null) {
      const redactedSingle = redactLocalText(single, extraSecrets).trim();
      return redactedSingle || redactLocalText(fallbackDomain, extraSecrets);
    }
  }
  if (hasEmbeddedSchemeUrl(out)) {
    out = replaceEmbeddedSchemeUrls(out, (match) => {
      const nested = sanitizeAnySchemeUrlInternal(match, 0, extraSecrets)
        ?? (() => {
          const decodedMatch = decodePercentIteratively(match);
          return decodedMatch !== match
            ? sanitizeAnySchemeUrlInternal(decodedMatch, 0, extraSecrets)
            : null;
        })();
      return nested ?? '[REDACTED_URL]';
    });
  }
  if (/[@?#;/]/.test(out)) {
    out = scrubEmbeddedUrlTokens(out, 0, extraSecrets);
  }
  if (/[?&;#]/.test(out)) {
    out = scrubSpacePrefixedQueryOrHash(out, 0, extraSecrets);
  }
  const redacted = redactLocalText(out, extraSecrets).trim();
  return redacted || redactLocalText(fallbackDomain, extraSecrets);
}

function chromeTimestampToUnixMs(webkitMicros: number): number {
  if (!Number.isFinite(webkitMicros) || webkitMicros <= 0) return 0;
  // WebKit epoch starts 1601-01-01; offset to Unix epoch is 11644473600s
  return Math.max(0, Math.floor(webkitMicros / 1000 - 11_644_473_600_000));
}

function safariTimestampToUnixMs(cocoaSeconds: number): number {
  if (!Number.isFinite(cocoaSeconds) || cocoaSeconds <= 0) return 0;
  // Cocoa/CoreData epoch starts 2001-01-01; offset is 978307200s
  return Math.max(0, Math.floor((cocoaSeconds + 978_307_200) * 1000));
}

export const MAX_BROWSER_DB_BYTES = 128 * 1024 * 1024; // 128 MiB
export const MAX_BOOKMARKS_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB
const COPY_CHUNK_BYTES = 65_536;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function assertRegularFileNoSymlinkAncestors(filePath: string, trustedRoot?: string): { readonly dev: number; readonly ino: number } {
  const resolvedTarget = resolve(filePath);
  const candidates = [trustedRoot, homedir(), tmpdir()]
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .map((p) => resolve(p));
  let baseDir: string | undefined;
  for (const cand of candidates) {
    const rel = relative(cand, resolvedTarget);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      if (!baseDir || cand.length > baseDir.length) {
        baseDir = cand;
      }
    }
  }

  // Verify every traversed directory segment below the trusted base is a real non-symlink directory
  if (baseDir) {
    const relDir = relative(baseDir, dirname(resolvedTarget));
    if (relDir && relDir !== '.' && !relDir.startsWith('..')) {
      let cur = baseDir;
      for (const seg of relDir.split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing to traverse symlinked or non-directory ancestor: ${cur}`);
        }
      }
    }
  } else {
    // Fallback when target is outside homedir()/tmpdir(): check immediate parent chain (up to 4 levels above root)
    const root = parse(resolvedTarget).root;
    let cur = dirname(resolvedTarget);
    for (let depth = 0; depth < 4 && cur && cur !== root; depth += 1) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to traverse symlinked or non-directory ancestor: ${cur}`);
      }
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  // Always verify leaf via lstatSync (defends Windows where O_NOFOLLOW === 0 as well as POSIX)
  const leafStat = lstatSync(resolvedTarget);
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new Error(`Refusing to read symlink or non-regular file: ${filePath}`);
  }
  return { dev: leafStat.dev, ino: leafStat.ino };
}

function readBoundedFileBytes(filePath: string, maxBytes: number): Buffer {
  const preStat = assertRegularFileNoSymlinkAncestors(filePath);
  const fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing to read non-regular file: ${filePath}`);
    }
    if (preStat.ino !== 0 && (st.ino !== preStat.ino || st.dev !== preStat.dev)) {
      throw new Error(`Refusing to read file swapped during open: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): ${filePath}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File grew past maximum allowed size (${maxBytes} bytes): ${filePath}`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

function copyBoundedFile(srcPath: string, destPath: string, maxBytes: number): number {
  const preStat = assertRegularFileNoSymlinkAncestors(srcPath);
  const srcFd = openSync(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  let destFd: number | undefined;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`Refusing to copy non-regular file: ${srcPath}`);
    }
    if (preStat.ino !== 0 && (st.ino !== preStat.ino || st.dev !== preStat.dev)) {
      throw new Error(`Refusing to copy file swapped during open: ${srcPath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`Browser database exceeds maximum allowed size (${maxBytes} bytes): ${srcPath}`);
    }
    destFd = openSync(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, 0o600);
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Browser database grew past maximum allowed size (${maxBytes} bytes): ${srcPath}`);
      }
      let offset = 0;
      while (offset < n) {
        const written = writeSync(destFd, buf, offset, n - offset);
        if (written <= 0) throw new Error(`Short write while copying ${srcPath}`);
        offset += written;
      }
    }
    return total;
  } finally {
    closeSync(srcFd);
    if (destFd !== undefined) closeSync(destFd);
  }
}

function openCopiedSqliteReadOnlyWithWalRecovery(target: string): Database {
  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
    return db;
  } catch (readonlyErr) {
    try { db?.close(); } catch { /* ignore */ }
    db = null;
    // Isolated temp copy may be a WAL-mode DB with missing/stale `-shm`, where SQLite
    // throws SQLITE_READONLY_RECOVERY under SQLITE_OPEN_READONLY. Recover/checkpoint on
    // the isolated temp copy, then re-open strictly read-only.
    try { rmSync(`${target}-shm`, { force: true }); } catch { /* ignore */ }
    let rw: Database | null = null;
    try {
      rw = new Database(target);
      rw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      rw.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      try { rw?.close(); } catch { /* ignore */ }
      throw readonlyErr;
    }
    try { rw.close(); } catch { /* ignore */ }
    const recovered = new Database(target, { readonly: true });
    try {
      recovered.query('SELECT 1 FROM sqlite_master LIMIT 1').get();
      return recovered;
    } catch (err) {
      try { recovered.close(); } catch { /* ignore */ }
      throw err;
    }
  }
}

/**
 * Copy a potentially-locked SQLite database (+ optional `-wal` and `-shm` sidecars)
 * to a temp dir with strict regular-file and size caps, perform isolated WAL recovery
 * if `-shm` is absent/stale, run `reader` strictly read-only, and always delete the temp dir.
 */
export function withLockedSqliteCopy<T>(
  dbPath: string,
  reader: (db: Database) => T,
  maxBytes = MAX_BROWSER_DB_BYTES,
): T {
  const dir = mkdtempSync(join(tmpdir(), 'gv-browser-db-'));
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  const target = join(dir, 'copy.sqlite');
  try {
    let remaining = Math.max(0, maxBytes);
    // Copy `-wal` and `-shm` as a coupled pair BEFORE the main DB file so a live
    // checkpoint cannot leave `-wal` reset ahead of the copied main DB; abort `-shm`
    // whenever `-wal` is missing or fails to copy.
    const walSrc = `${dbPath}-wal`;
    const shmSrc = `${dbPath}-shm`;
    if (remaining > 0 && existsSync(walSrc)) {
      let walCopied = false;
      try {
        const walBytes = copyBoundedFile(walSrc, `${target}-wal`, remaining);
        remaining = Math.max(0, remaining - walBytes);
        walCopied = true;
      } catch {
        try { rmSync(`${target}-wal`, { force: true }); } catch { /* ignore */ }
      }
      if (walCopied && remaining > 0 && existsSync(shmSrc)) {
        try {
          const shmBytes = copyBoundedFile(shmSrc, `${target}-shm`, remaining);
          remaining = Math.max(0, remaining - shmBytes);
        } catch {
          try { rmSync(`${target}-shm`, { force: true }); } catch { /* ignore */ }
        }
      }
    }
    copyBoundedFile(dbPath, target, remaining);
    const db = openCopiedSqliteReadOnlyWithWalRecovery(target);
    try {
      return reader(db);
    } finally {
      db.close();
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function scanChromiumRoot(root: string, browser: string, out: DiscoveredBrowserProfile[]): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name !== 'Default' && !name.startsWith('Profile ')) continue;
    const pDir = join(root, name);
    const hist = join(pDir, 'History');
    const bm = join(pDir, 'Bookmarks');
    if (existsSync(hist) || existsSync(bm)) {
      out.push({
        id: `${browser.toLowerCase().replace(/\s+/g, '-')}:${name}`,
        browser,
        family: 'chromium',
        profile: name,
        ...(existsSync(hist) ? { historyDbPath: hist } : {}),
        ...(existsSync(bm) ? { bookmarksPath: bm } : {}),
      });
    }
  }
}

function scanFirefoxRoot(root: string, browser: string, out: DiscoveredBrowserProfile[]): void {
  if (!existsSync(root)) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const places = join(root, name, 'places.sqlite');
    if (existsSync(places)) {
      out.push({
        id: `${browser.toLowerCase().replace(/\s+/g, '-')}:${name}`,
        browser,
        family: 'firefox',
        profile: name,
        historyDbPath: places,
      });
    }
  }
}

export function discoverBrowserProfiles(homeDir = homedir(), platform: NodeJS.Platform = process.platform): DiscoveredBrowserProfile[] {
  const out: DiscoveredBrowserProfile[] = [];
  if (platform === 'linux') {
    const cfg = join(homeDir, '.config');
    scanChromiumRoot(join(cfg, 'google-chrome'), 'Chrome', out);
    scanChromiumRoot(join(cfg, 'chromium'), 'Chromium', out);
    scanChromiumRoot(join(cfg, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumRoot(join(cfg, 'microsoft-edge'), 'Edge', out);
    scanChromiumRoot(join(cfg, 'vivaldi'), 'Vivaldi', out);
    scanFirefoxRoot(join(homeDir, '.mozilla', 'firefox'), 'Firefox', out);
    scanFirefoxRoot(join(homeDir, '.zen'), 'Zen', out);
    scanFirefoxRoot(join(homeDir, '.librewolf'), 'LibreWolf', out);
  } else if (platform === 'darwin') {
    const appSup = join(homeDir, 'Library', 'Application Support');
    scanChromiumRoot(join(appSup, 'Google', 'Chrome'), 'Chrome', out);
    scanChromiumRoot(join(appSup, 'Chromium'), 'Chromium', out);
    scanChromiumRoot(join(appSup, 'BraveSoftware', 'Brave-Browser'), 'Brave', out);
    scanChromiumRoot(join(appSup, 'Microsoft Edge'), 'Edge', out);
    scanChromiumRoot(join(appSup, 'Arc', 'User Data'), 'Arc', out);
    scanChromiumRoot(join(appSup, 'Vivaldi'), 'Vivaldi', out);
    scanFirefoxRoot(join(appSup, 'Firefox', 'Profiles'), 'Firefox', out);
    scanFirefoxRoot(join(appSup, 'zen', 'Profiles'), 'Zen', out);
    const safariDb = join(homeDir, 'Library', 'Safari', 'History.db');
    const safariBm = join(homeDir, 'Library', 'Safari', 'Bookmarks.plist');
    if (existsSync(safariDb) || existsSync(safariBm)) {
      out.push({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        ...(existsSync(safariDb) ? { historyDbPath: safariDb } : {}),
        ...(existsSync(safariBm) ? { bookmarksPath: safariBm } : {}),
      });
    }
  } else if (platform === 'win32') {
    const localAppData = join(homeDir, 'AppData', 'Local');
    const roamingAppData = join(homeDir, 'AppData', 'Roaming');
    scanChromiumRoot(join(localAppData, 'Google', 'Chrome', 'User Data'), 'Chrome', out);
    scanChromiumRoot(join(localAppData, 'Chromium', 'User Data'), 'Chromium', out);
    scanChromiumRoot(join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'), 'Brave', out);
    scanChromiumRoot(join(localAppData, 'Microsoft', 'Edge', 'User Data'), 'Edge', out);
    scanChromiumRoot(join(localAppData, 'Vivaldi', 'User Data'), 'Vivaldi', out);
    scanFirefoxRoot(join(roamingAppData, 'Mozilla', 'Firefox', 'Profiles'), 'Firefox', out);
    scanFirefoxRoot(join(roamingAppData, 'zen', 'Profiles'), 'Zen', out);
    scanFirefoxRoot(join(roamingAppData, 'LibreWolf', 'Profiles'), 'LibreWolf', out);
  }
  return out;
}

const MAX_BOOKMARK_WALK_ENTRIES = 20_000;

function readChromiumBookmarks(
  bookmarksPath: string,
  browser: string,
  limit: number,
  sinceMs = 0,
  maxBytes = MAX_BOOKMARKS_FILE_BYTES,
  extraSecrets?: readonly string[],
): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = [];
  try {
    const raw = readBoundedFileBytes(bookmarksPath, maxBytes).toString('utf8');
    const parsed = JSON.parse(raw) as {
      roots?: Record<string, unknown>;
    };
    const walk = (node: unknown, depth: number): void => {
      if (!node || typeof node !== 'object' || entries.length >= MAX_BOOKMARK_WALK_ENTRIES || depth > 32) return;
      const obj = node as Record<string, unknown>;
      if (obj['type'] === 'url' && typeof obj['url'] === 'string') {
        const clean = sanitizeHistoryUrl(obj['url'], extraSecrets);
        if (clean) {
          const lastVisitAt = typeof obj['date_added'] === 'string'
            ? chromeTimestampToUnixMs(Number(obj['date_added']))
            : typeof obj['date_added'] === 'number'
              ? chromeTimestampToUnixMs(obj['date_added'])
              : 0;
          if (!(sinceMs > 0 && (lastVisitAt === 0 || lastVisitAt < sinceMs))) {
            entries.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(typeof obj['name'] === 'string' ? obj['name'] : undefined, clean.domain, extraSecrets),
              visitCount: 1,
              lastVisitAt,
              source: 'bookmark',
              browser,
            });
          }
        }
      }
      if (Array.isArray(obj['children'])) {
        for (const child of obj['children']) walk(child, depth + 1);
      }
    };
    if (parsed.roots) {
      for (const root of Object.values(parsed.roots)) walk(root, 0);
    }
  } catch {
    // ignore unreadable or oversized bookmarks JSON
  }
  return entries.sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (match, entity: string) => XML_ENTITIES[entity] ?? match);
}

function parseXmlPlist(xml: string): unknown {
  const tagRe = /<(\/?)(dict|array|key|string|integer|real|date|true|false)\s*(\/?)>/gi;
  type Frame =
    | { readonly kind: 'dict'; readonly obj: Record<string, unknown>; currentKey: string | null }
    | { readonly kind: 'array'; readonly arr: unknown[] };

  const stack: Frame[] = [];
  let root: unknown = undefined;

  const pushValue = (val: unknown): void => {
    const top = stack[stack.length - 1];
    if (!top) {
      root = val;
      return;
    }
    if (top.kind === 'array') {
      top.arr.push(val);
    } else if (top.currentKey !== null) {
      if (top.currentKey !== '__proto__' && top.currentKey !== 'constructor' && top.currentKey !== 'prototype') {
        top.obj[top.currentKey] = val;
      }
      top.currentKey = null;
    }
  };

  let match: RegExpExecArray | null;
  let lastTag: { readonly name: string; readonly contentStart: number } | null = null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2]!.toLowerCase();
    const isSelfClose = match[3] === '/';
    if (!isClose) {
      if (isSelfClose) {
        if (name === 'true') pushValue(true);
        else if (name === 'false') pushValue(false);
        else if (name === 'dict') pushValue({});
        else if (name === 'array') pushValue([]);
        else if (name === 'string') pushValue('');
        continue;
      }
      if (name === 'dict') {
        if (stack.length >= 32) break;
        stack.push({ kind: 'dict', obj: {}, currentKey: null });
      } else if (name === 'array') {
        if (stack.length >= 32) break;
        stack.push({ kind: 'array', arr: [] });
      } else {
        lastTag = { name, contentStart: match.index + match[0].length };
      }
    } else {
      if (name === 'dict' || name === 'array') {
        const frame = stack.pop();
        if (frame) {
          pushValue(frame.kind === 'dict' ? frame.obj : frame.arr);
        }
      } else if (lastTag && lastTag.name === name) {
        const rawText = decodeXmlEntities(xml.slice(lastTag.contentStart, match.index));
        lastTag = null;
        if (name === 'key') {
          const top = stack[stack.length - 1];
          if (top && top.kind === 'dict') top.currentKey = rawText;
        } else if (name === 'string' || name === 'date') {
          pushValue(rawText);
        } else if (name === 'integer' || name === 'real') {
          const num = Number(rawText.trim());
          pushValue(Number.isFinite(num) ? num : 0);
        }
      }
    }
  }
  return root;
}

function readUIntBE(buf: Buffer, offset: number, size: number): number {
  let val = 0;
  for (let i = 0; i < size; i += 1) {
    val = val * 256 + (buf[offset + i] ?? 0);
  }
  return val;
}

function parseBplist00(buf: Buffer): unknown {
  if (buf.length < 40 || buf.subarray(0, 8).toString('ascii') !== 'bplist00') return undefined;
  const trailer = buf.length - 32;
  const offsetSize = buf[trailer + 6]!;
  const objectRefSize = buf[trailer + 7]!;
  const numObjects = readUIntBE(buf, trailer + 8, 8);
  const topObject = readUIntBE(buf, trailer + 16, 8);
  const offsetTableOffset = readUIntBE(buf, trailer + 24, 8);
  if (
    offsetSize < 1 || offsetSize > 8
    || objectRefSize < 1 || objectRefSize > 8
    || numObjects <= 0 || numObjects > 200_000
    || topObject >= numObjects
    || offsetTableOffset + numObjects * offsetSize > trailer
  ) {
    return undefined;
  }

  const offsets: number[] = new Array<number>(numObjects);
  for (let i = 0; i < numObjects; i += 1) {
    offsets[i] = readUIntBE(buf, offsetTableOffset + i * offsetSize, offsetSize);
  }

  const MAX_BPLIST_NODES = 200_000;
  const MAX_BPLIST_STRING_BYTES = 32 * 1024 * 1024;
  let visitedNodes = 0;
  let decodedStringBytes = 0;
  const parseObject = (objIdx: number, depth: number): unknown => {
    if (++visitedNodes > MAX_BPLIST_NODES || depth > 32 || objIdx < 0 || objIdx >= numObjects) return undefined;
    const off = offsets[objIdx]!;
    if (off < 8 || off >= offsetTableOffset) return undefined;
    const marker = buf[off]!;
    const kind = marker & 0xf0;
    const info = marker & 0x0f;

    if (kind === 0x00) {
      if (info === 0x08) return false;
      if (info === 0x09) return true;
      return null;
    }
    const readLen = (): { readonly len: number; readonly start: number } => {
      if (info !== 0x0f) return { len: info, start: off + 1 };
      if (off + 1 >= offsetTableOffset) return { len: 0, start: offsetTableOffset };
      const intMarker = buf[off + 1]!;
      if ((intMarker & 0xf0) !== 0x10) return { len: 0, start: offsetTableOffset };
      const intExp = intMarker & 0x0f;
      if (intExp > 3) return { len: 0, start: offsetTableOffset };
      const byteCount = 1 << intExp;
      if (off + 2 + byteCount > offsetTableOffset) return { len: 0, start: offsetTableOffset };
      return { len: readUIntBE(buf, off + 2, byteCount), start: off + 2 + byteCount };
    };
    if (kind === 0x10) {
      if (info > 3) return 0;
      const byteCount = 1 << info;
      if (off + 1 + byteCount > offsetTableOffset) return 0;
      return readUIntBE(buf, off + 1, byteCount);
    }
    if (kind === 0x20) {
      const byteCount = 1 << info;
      if (byteCount === 4 && off + 5 <= offsetTableOffset) return buf.readFloatBE(off + 1);
      if (byteCount === 8 && off + 9 <= offsetTableOffset) return buf.readDoubleBE(off + 1);
      return 0;
    }
    if (kind === 0x30) {
      if (off + 9 <= offsetTableOffset) return buf.readDoubleBE(off + 1);
      return 0;
    }
    if (kind === 0x50) {
      const { len, start } = readLen();
      const end = Math.min(offsetTableOffset, start + len);
      const byteLen = Math.max(0, end - start);
      if (decodedStringBytes + byteLen > MAX_BPLIST_STRING_BYTES) return undefined;
      decodedStringBytes += byteLen;
      return buf.subarray(start, end).toString('ascii');
    }
    if (kind === 0x60) {
      const { len, start } = readLen();
      const end = Math.min(offsetTableOffset, start + len * 2);
      const byteLen = Math.max(0, end - start);
      if (decodedStringBytes + byteLen > MAX_BPLIST_STRING_BYTES) return undefined;
      decodedStringBytes += byteLen;
      const slice = buf.subarray(start, end);
      const evenLen = slice.length & ~1;
      const swapped = Buffer.alloc(evenLen);
      for (let i = 0; i < evenLen; i += 2) {
        swapped[i] = slice[i + 1]!;
        swapped[i + 1] = slice[i]!;
      }
      return swapped.toString('utf16le');
    }
    if (kind === 0xa0) {
      const { len, start } = readLen();
      const maxItems = Math.min(len, Math.max(0, MAX_BPLIST_NODES - visitedNodes));
      const out: unknown[] = [];
      for (let i = 0; i < maxItems; i += 1) {
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const refOff = start + i * objectRefSize;
        if (refOff + objectRefSize > offsetTableOffset) break;
        out.push(parseObject(readUIntBE(buf, refOff, objectRefSize), depth + 1));
      }
      return out;
    }
    if (kind === 0xd0) {
      const { len, start } = readLen();
      const dict: Record<string, unknown> = {};
      const valsStart = start + len * objectRefSize;
      const maxItems = Math.min(len, Math.max(0, MAX_BPLIST_NODES - visitedNodes));
      for (let i = 0; i < maxItems; i += 1) {
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const kRefOff = start + i * objectRefSize;
        const vRefOff = valsStart + i * objectRefSize;
        if (kRefOff + objectRefSize > offsetTableOffset || vRefOff + objectRefSize > offsetTableOffset) break;
        const key = parseObject(readUIntBE(buf, kRefOff, objectRefSize), depth + 1);
        if (visitedNodes >= MAX_BPLIST_NODES) break;
        const val = parseObject(readUIntBE(buf, vRefOff, objectRefSize), depth + 1);
        if (typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          dict[key] = val;
        }
      }
      return dict;
    }
    return undefined;
  };
  return parseObject(topObject, 0);
}

function readSafariBookmarks(
  bookmarksPath: string,
  browser: string,
  limit: number,
  sinceMs = 0,
  maxBytes = MAX_BOOKMARKS_FILE_BYTES,
  extraSecrets?: readonly string[],
): BrowserHistoryEntry[] {
  const entries: BrowserHistoryEntry[] = [];
  try {
    const raw = readBoundedFileBytes(bookmarksPath, maxBytes);
    const root = raw.length >= 8 && raw.subarray(0, 8).toString('ascii') === 'bplist00'
      ? parseBplist00(raw)
      : parseXmlPlist(raw.toString('utf8'));
    const walk = (node: unknown, depth: number): void => {
      if (!node || typeof node !== 'object' || entries.length >= MAX_BOOKMARK_WALK_ENTRIES || depth > 32) return;
      const obj = node as Record<string, unknown>;
      if (obj['WebBookmarkType'] === 'WebBookmarkTypeLeaf' && typeof obj['URLString'] === 'string') {
        const clean = sanitizeHistoryUrl(obj['URLString'], extraSecrets);
        if (clean) {
          const uriDict = obj['URIDictionary'] && typeof obj['URIDictionary'] === 'object'
            ? (obj['URIDictionary'] as Record<string, unknown>)
            : undefined;
          const rawTitle = typeof uriDict?.['title'] === 'string' && uriDict['title'].trim()
            ? uriDict['title'].trim()
            : clean.domain;
          let added = 0;
          if (typeof obj['WebBookmarkDateAdded'] === 'number') {
            added = safariTimestampToUnixMs(obj['WebBookmarkDateAdded']);
          } else if (typeof obj['WebBookmarkDateAdded'] === 'string') {
            const parsedMs = Date.parse(obj['WebBookmarkDateAdded'].trim());
            if (Number.isFinite(parsedMs) && parsedMs > 0) {
              added = Math.floor(parsedMs);
            }
          }
          if (!(sinceMs > 0 && (added === 0 || added < sinceMs))) {
            entries.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(rawTitle, clean.domain, extraSecrets),
              visitCount: 1,
              lastVisitAt: added,
              source: 'bookmark',
              browser,
            });
          }
        }
      }
      if (Array.isArray(obj['Children'])) {
        for (const child of obj['Children']) walk(child, depth + 1);
      }
    };
    walk(root, 0);
  } catch {
    // ignore unreadable or oversized plist
  }
  return entries.sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}

export function readBrowserProfileEntries(
  profile: DiscoveredBrowserProfile,
  opts?: {
    readonly limit?: number | undefined;
    readonly sinceMs?: number | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  },
): BrowserHistoryEntry[] {
  const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 200;
  const limit = Math.max(1, Math.min(2000, Math.floor(rawLimit)));
  const sinceMs = typeof opts?.sinceMs === 'number' && Number.isFinite(opts.sinceMs) && opts.sinceMs > 0
    ? Math.floor(opts.sinceMs)
    : 0;
  const rawMaxBytes = typeof opts?.maxFileBytes === 'number' && Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0
    ? Math.floor(opts.maxFileBytes)
    : undefined;
  const maxDbBytes = rawMaxBytes !== undefined ? Math.min(rawMaxBytes, MAX_BROWSER_DB_BYTES) : MAX_BROWSER_DB_BYTES;
  const maxBookmarksBytes = rawMaxBytes !== undefined ? Math.min(rawMaxBytes, MAX_BOOKMARKS_FILE_BYTES) : MAX_BOOKMARKS_FILE_BYTES;
  const extraSecrets = opts?.extraSecrets;
  const results: BrowserHistoryEntry[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      const dbRows = withLockedSqliteCopy(profile.historyDbPath, (db): BrowserHistoryEntry[] => {
        if (profile.family === 'chromium') {
          const rows = db.query<
            { url: string; title: string | null; visit_count: number; last_visit_time: number },
            [number]
          >('SELECT url, title, visit_count, last_visit_time FROM urls ORDER BY last_visit_time DESC, rowid DESC LIMIT ?').all(limit);
          return rows.flatMap((r) => {
            const ts = chromeTimestampToUnixMs(r.last_visit_time);
            if (sinceMs > 0 && ts < sinceMs) return [];
            const clean = sanitizeHistoryUrl(r.url, extraSecrets);
            if (!clean) return [];
            return [{
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
              visitCount: Math.max(1, r.visit_count || 1),
              lastVisitAt: ts,
              source: 'history' as const,
              browser: profile.browser,
            }];
          });
        }
        if (profile.family === 'firefox') {
          const out: BrowserHistoryEntry[] = [];
          const rows = db.query<
            { url: string; title: string | null; visit_count: number | null; last_visit_date: number | null },
            [number]
          >('SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE hidden = 0 ORDER BY last_visit_date DESC, rowid DESC LIMIT ?').all(limit);
          for (const r of rows) {
            const ts = r.last_visit_date ? Math.floor(r.last_visit_date / 1000) : 0;
            if (sinceMs > 0 && ts < sinceMs) continue;
            const clean = sanitizeHistoryUrl(r.url, extraSecrets);
            if (!clean) continue;
            out.push({
              url: clean.url,
              domain: clean.domain,
              title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
              visitCount: Math.max(1, r.visit_count ?? 1),
              lastVisitAt: ts,
              source: 'history',
              browser: profile.browser,
            });
          }
          // Also extract Firefox bookmarks from `moz_bookmarks` when present in places.sqlite
          try {
            const bmRows = db.query<
              { btitle: string | null; url: string | null; ptitle: string | null; date_added: number | null },
              [number]
            >(
              `SELECT b.title AS btitle, p.url AS url, p.title AS ptitle, b.dateAdded AS date_added
               FROM moz_bookmarks b
               JOIN moz_places p ON p.id = b.fk
               WHERE b.type = 1 AND p.url IS NOT NULL
               ORDER BY b.dateAdded DESC, b.rowid DESC
               LIMIT ?`,
            ).all(limit);
            for (const b of bmRows) {
              if (!b.url) continue;
              const ts = b.date_added ? Math.floor(b.date_added / 1000) : 0;
              if (sinceMs > 0 && (ts === 0 || ts < sinceMs)) continue;
              const clean = sanitizeHistoryUrl(b.url, extraSecrets);
              if (!clean) continue;
              out.push({
                url: clean.url,
                domain: clean.domain,
                title: sanitizeHistoryTitle(b.btitle ?? b.ptitle, clean.domain, extraSecrets),
                visitCount: 1,
                lastVisitAt: ts,
                source: 'bookmark',
                browser: profile.browser,
              });
            }
          } catch {
            // Optional moz_bookmarks table absent in minimal DBs
          }
          return out;
        }
        // Safari / Orion `History.db`
        const rows = db.query<
          { url: string; title: string | null; visit_count: number; visit_time: number },
          [number]
        >(
          `SELECT i.url AS url, MAX(v.title) AS title, i.visit_count AS visit_count, MAX(v.visit_time) AS visit_time
           FROM history_items i
           LEFT JOIN history_visits v ON v.history_item = i.id
           GROUP BY i.id
           ORDER BY visit_time DESC, i.id DESC
           LIMIT ?`,
        ).all(limit);
        return rows.flatMap((r) => {
          const ts = safariTimestampToUnixMs(r.visit_time);
          if (sinceMs > 0 && ts < sinceMs) return [];
          const clean = sanitizeHistoryUrl(r.url, extraSecrets);
          if (!clean) return [];
          return [{
            url: clean.url,
            domain: clean.domain,
            title: sanitizeHistoryTitle(r.title, clean.domain, extraSecrets),
            visitCount: Math.max(1, r.visit_count || 1),
            lastVisitAt: ts,
            source: 'history' as const,
            browser: profile.browser,
          }];
        });
      }, maxDbBytes);
      results.push(...dbRows);
    } catch {
      // Skip corrupted, oversized, symlinked, or schema-incompatible profile DB
    }
  }

  if (profile.bookmarksPath && existsSync(profile.bookmarksPath)) {
    if (profile.family === 'safari') {
      results.push(...readSafariBookmarks(profile.bookmarksPath, profile.browser, limit, sinceMs, maxBookmarksBytes, extraSecrets));
    } else if (profile.family === 'chromium') {
      results.push(...readChromiumBookmarks(profile.bookmarksPath, profile.browser, limit, sinceMs, maxBookmarksBytes, extraSecrets));
    }
  }

  // Deduplicate by canonical URL keeping highest visitCount / latest timestamp
  const byUrl = new Map<string, BrowserHistoryEntry>();
  for (const item of results) {
    const prev = byUrl.get(item.url);
    if (!prev) {
      byUrl.set(item.url, item);
    } else {
      byUrl.set(item.url, {
        ...prev,
        title: prev.title.length >= item.title.length ? prev.title : item.title,
        visitCount: Math.max(prev.visitCount, item.visitCount),
        lastVisitAt: Math.max(prev.lastVisitAt, item.lastVisitAt),
      });
    }
  }
  return [...byUrl.values()].sort((a, b) => b.lastVisitAt - a.lastVisitAt).slice(0, limit);
}
