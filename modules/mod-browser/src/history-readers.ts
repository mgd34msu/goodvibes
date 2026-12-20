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
  realpathSync,
  rmSync,
  type Stats,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';

export type BrowserHistoryFamily = 'chromium' | 'firefox' | 'safari';

export interface BrowserHistoryProfile {
  readonly id: string;
  readonly browser: string;
  readonly family: BrowserHistoryFamily;
  readonly profile: string;
  readonly historyDbPath?: string | undefined;
  readonly bookmarksPath?: string | undefined;
}

export interface BrowserHistoryItem {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly visitCount: number;
  readonly lastVisitAt: number;
  readonly transition?: string | undefined;
  readonly source: 'history' | 'bookmark';
  readonly browser: string;
}

const SENSITIVE_QUERY_KEYS = /token|key|secret|auth|session|jsessionid|sid|password|passwd|pwd|passphrase|pass|credential|creds?|ticket|cookie|code|state|jwt|bearer|sig|signature|otp|pin|hmac|nonce/i;
const MAX_URL_DECODE_PASSES = 4;
const MAX_NESTED_URL_DEPTH = 4;
const HTTP_SCHEME_PREFIX_RE = /^https?:(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])/i;
const ANY_SCHEME_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const SCHEME_OR_ROOT_URL_RE = /^(?:(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])|\/\/[^/\s]|\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)|[a-z][a-z0-9+.-]*:\/\/)/i;
const EMBEDDED_SCHEME_URL_HINT_RE = /(?::\/\/|(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const SPECIAL_SCHEME_SCAN_RE = /(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+(?=[^\s"'<>\\/])|(?=[^\s"'<>]*[@?#;]))/gi;
const BARE_RELATIVE_NO_SPACE_RE = /^[a-zA-Z0-9._~:/@!$'()*+,;%-]+(?:[?#][^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const BARE_RELATIVE_WITH_SLASH_RE = /^[a-zA-Z0-9._~:@!$'()*+,;% -]+\/[a-zA-Z0-9._~:/@!$'()*+,;% -]*(?:\?[^\r\n"'<>]*=|#[^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const ENCODED_HASH_RE = /%(?:25)*23/i;
const ENCODED_QUERY_RE = /%(?:25)*3f/i;
const ENCODED_SEMICOLON_RE = /%(?:25)*3b/gi;
const HAS_ENCODED_SEMICOLON_RE = /%(?:25)*3b/i;
const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000;
const SAFARI_EPOCH_OFFSET_MS = 978_307_200_000;
export const MAX_BROWSER_DB_BYTES = 128 * 1024 * 1024; // 128 MiB
const MAX_BOOKMARKS_FILE_BYTES = 16 * 1024 * 1024;
const COPY_CHUNK_BYTES = 65_536;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function parseChromeBookmarkTimestampMs(raw: unknown): number {
  const num = typeof raw === 'string' ? Number.parseInt(raw, 10) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.max(0, Math.floor(num / 1000) - CHROME_EPOCH_OFFSET_MS);
}

const CHROMIUM_CORE_TRANSITIONS: Readonly<Record<number, string>> = {
  0: 'link',
  1: 'typed',
  2: 'auto_bookmark',
  3: 'auto_subframe',
  4: 'manual_subframe',
  5: 'generated',
  6: 'auto_toplevel',
  7: 'form_submit',
  8: 'reload',
  9: 'keyword',
  10: 'keyword_generated',
};

export function decodeChromiumTransition(rawTransition: number): string {
  const core = rawTransition & 0xff;
  return CHROMIUM_CORE_TRANSITIONS[core] ?? 'other';
}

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

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (match, entity: string) => XML_ENTITIES[entity] ?? match);
}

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
        // Also handle spaces in path before `?key=val` (e.g. `https://s3.../My Report.pdf?X-Amz-Signature=...`)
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

function scrubSemicolonParts(
  rawSegment: string,
  depth: number,
  extraSecrets?: readonly string[],
  options?: { readonly isPathSegment?: boolean | undefined },
): string {
  const normalized = options?.isPathSegment && HAS_ENCODED_SEMICOLON_RE.test(rawSegment)
    ? rawSegment.replace(ENCODED_SEMICOLON_RE, ';')
    : rawSegment;
  if (!normalized.includes(';')) return rawSegment;
  const parts = normalized.split(';');
  const hasKvParam = parts.slice(1).some(
    (p) => p.includes('=') || decodePercentIteratively(p).includes('=') || isSensitiveParamKey(p, extraSecrets),
  );
  if (!hasKvParam) return rawSegment;
  const kept: string[] = [];
  const head = parts[0] ?? '';
  if (options?.isPathSegment) {
    kept.push(head);
  } else if (head) {
    const eqIdx = head.indexOf('=');
    if (eqIdx > 0) {
      const k = head.slice(0, eqIdx);
      const v = head.slice(eqIdx + 1);
      if (!isSensitiveParamKey(k, extraSecrets)) {
        kept.push(`${k}=${sanitizeQueryParamValue(v, depth, extraSecrets)}`);
      }
    } else {
      kept.push(sanitizeQueryParamValue(head, depth, extraSecrets));
    }
  }
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (!part) continue;
    const rawEqIdx = part.indexOf('=');
    let k: string | null = null;
    let v: string | null = null;
    if (rawEqIdx > 0) {
      k = part.slice(0, rawEqIdx);
      v = part.slice(rawEqIdx + 1);
    } else if (rawEqIdx === -1) {
      const decodedPart = decodePercentIteratively(part);
      const decodedEqIdx = decodedPart.indexOf('=');
      if (decodedEqIdx > 0) {
        k = decodedPart.slice(0, decodedEqIdx);
        v = decodedPart.slice(decodedEqIdx + 1);
      }
    }
    if (k !== null && v !== null) {
      if (isSensitiveParamKey(k, extraSecrets)) continue;
      if (options?.isPathSegment && depth >= MAX_NESTED_URL_DEPTH) {
        kept.push(`${k}=[REDACTED_NESTED_URL]`);
        continue;
      }
      const nextDepth = options?.isPathSegment ? depth + 1 : depth;
      const cleanVal = sanitizeQueryParamValue(v, nextDepth, extraSecrets);
      const safeVal = options?.isPathSegment && cleanVal !== v && /[/?#;]/.test(cleanVal)
        ? encodeURIComponent(cleanVal)
        : cleanVal;
      kept.push(`${k}=${safeVal}`);
    } else if (!isSensitiveParamKey(part, extraSecrets)) {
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

function scrubUrlPath(rawPathname: string, depth: number, extraSecrets?: readonly string[]): string {
  let workingPathname = rawPathname;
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
    const seg = segments[i] ?? '';
    const decodedRaw = decodePercentIteratively(seg);
    const decodedTrimmed = decodedRaw.trim();
    // L-1: Recursively scrub percent-encoded nested URLs embedded inside a path segment
    // (e.g. `/go/https%3A%2F%2Fapp.example%2Fcb%3Fcode%3Dsecret_oauth_code_123`) before matrix splitting.
    const isFullNestedPathUrl =
      HTTP_SCHEME_PREFIX_RE.test(decodedTrimmed)
      || /^\/\/[^/\s]/.test(decodedTrimmed)
      || ANY_SCHEME_PREFIX_RE.test(decodedTrimmed);
    if (isFullNestedPathUrl) {
      if (depth >= MAX_NESTED_URL_DEPTH) {
        scrubbedSegments.push('[REDACTED_NESTED_URL]');
      } else {
        const nestedClean = sanitizeQueryParamValue(seg, depth + 1, extraSecrets);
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
        const hashMatch = ENCODED_HASH_RE.exec(seg);
        const literalHashIdx = seg.indexOf('#');
        const cutIdx = hashMatch && hashMatch.index !== undefined
          ? (literalHashIdx >= 0 ? Math.min(hashMatch.index, literalHashIdx) : hashMatch.index)
          : literalHashIdx;
        const beforeHash = cutIdx >= 0 ? seg.slice(0, cutIdx) : seg;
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
          const nestedClean = sanitizeQueryParamValue(seg, depth + 1, extraSecrets);
          scrubbedSegments.push(encodeURIComponent(nestedClean));
        }
        continue;
      }
    }

    const matrixScrubbed = scrubSemicolonParts(seg, depth, extraSecrets, { isPathSegment: true });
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
    if (val.includes(';') && val.split(';').slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p, extraSecrets))) {
      const cleaned = scrubSemicolonParts(val, depth, extraSecrets);
      params.append(key, cleaned);
      continue;
    }
    params.append(key, sanitizeQueryParamValue(val, depth, extraSecrets));
  }
}

function parseTolerantQuerySegments(
  raw: string,
): Array<{ readonly key: string; readonly value: string | undefined }> | null {
  if (!raw.includes('=') && !/[&;]/.test(raw)) return null;
  const parts = raw.split(/[&;]/);
  const out: Array<{ readonly key: string; readonly value: string | undefined }> = [];
  let hasKvPair = false;
  for (const token of parts) {
    if (!token) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx === 0) return null;
    if (eqIdx === -1) {
      if (!/^[a-zA-Z0-9_.%-]{1,128}$/.test(token)) return null;
      out.push({ key: token, value: undefined });
      continue;
    }
    const key = token.slice(0, eqIdx).trim();
    if (!/^[a-zA-Z0-9_.%-]{1,128}$/.test(key)) return null;
    hasKvPair = true;
    out.push({ key, value: token.slice(eqIdx + 1) });
  }
  return out.length > 0 && (hasKvPair || out.length >= 2) ? out : null;
}

function trySanitizeNestedQueryPairs(
  fullTrimmed: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  const pairs = parseTolerantQuerySegments(fullTrimmed);
  if (!pairs) return null;
  if (depth >= MAX_NESTED_URL_DEPTH) {
    return pairs.some((p) => p.value !== undefined || isSensitiveParamKey(p.key, extraSecrets))
      ? '[REDACTED_NESTED_URL]'
      : null;
  }
  const rebuilt: string[] = [];
  let changed = false;
  for (const pair of pairs) {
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
  if (!changed) return null;
  return redactLocalText(rebuilt.join('&'), extraSecrets);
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
  const isSchemeOrRootUrl = SCHEME_OR_ROOT_URL_RE.test(stepTrimmed);

  if (isSchemeOrRootUrl || isBareQueryOrHash || isBareRelativeUrl || isRootRelativeUrl) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    if (HTTP_SCHEME_PREFIX_RE.test(stepTrimmed)) {
      const nested = sanitizeBrowserHistoryUrlInternal(stepTrimmed, depth + 1, extraSecrets);
      if (nested) return nested.url;
      return '[REDACTED_NESTED_URL]';
    }
    if (/^\/\/[^/\s]/.test(stepTrimmed)) {
      const nested = sanitizeBrowserHistoryUrlInternal(`https:${stepTrimmed}`, depth + 1, extraSecrets);
      if (nested) return nested.url.replace(/^https:/i, '');
      return '[REDACTED_NESTED_URL]';
    }
    if (isBareQueryOrHash) {
      if (stepTrimmed.startsWith('#')) {
        return '';
      }
      const hashIdx = stepTrimmed.indexOf('#');
      const queryOnly = hashIdx >= 0 ? stepTrimmed.slice(0, hashIdx) : stepTrimmed;
      return redactLocalText(scrubUrlQueryString(queryOnly, depth + 1, extraSecrets), extraSecrets);
    }
    if (isRootRelativeUrl || isBareRelativeUrl) {
      try {
        const synthetic = isBareRelativeUrl ? `/${stepTrimmed}` : stepTrimmed;
        const rel = new URL(synthetic, 'https://relative.invalid');
        rel.hash = '';
        const safePath = scrubUrlPath(rel.pathname, depth + 1, extraSecrets);
        const safeSearch = scrubUrlQueryString(rel.search, depth + 1, extraSecrets);
        const combined = `${isBareRelativeUrl && safePath.startsWith('/') ? safePath.slice(1) : safePath}${safeSearch}`;
        return redactLocalText(combined, extraSecrets);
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
  const nestedQueryResult = trySanitizeNestedQueryPairs(fullTrimmed, depth, extraSecrets);
  if (nestedQueryResult !== null) {
    return nestedQueryResult;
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
    const clean = sanitizeBrowserHistoryUrlInternal(trimmed, depth, extraSecrets);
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
      const clean = sanitizeBrowserHistoryUrlInternal(`https:${token}`, depth, extraSecrets);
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
  const clean = sanitizeBrowserHistoryUrlInternal(`https://${token}`, depth, extraSecrets);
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

function sanitizeBrowserHistoryUrlInternal(
  rawUrl: string,
  depth: number,
  extraSecrets?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.search = scrubUrlQueryString(parsed.search, depth, extraSecrets);
    const scrubbedPath = scrubUrlPath(parsed.pathname, depth, extraSecrets);
    if (scrubbedPath !== parsed.pathname) {
      parsed.pathname = scrubbedPath;
    }
    return { url: redactLocalText(parsed.toString(), extraSecrets), domain: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

export function sanitizeBrowserHistoryUrl(
  rawUrl: string,
  extraSecrets?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  return sanitizeBrowserHistoryUrlInternal(rawUrl, 0, extraSecrets);
}

/**
 * Scrub URL-borne credentials, sensitive query/matrix parameters, and fragments from browser
 * history and bookmark titles (browsers routinely store the raw URL as title when a page has
 * no `<title>`), then apply `redactLocalText`.
 */
export function sanitizeBrowserHistoryTitle(
  rawTitle: string | null | undefined,
  fallbackDomain: string,
  extraSecrets?: readonly string[],
): string {
  const trimmed = (rawTitle ?? '').trim();
  if (!trimmed) {
    return redactLocalText(fallbackDomain, extraSecrets).slice(0, 200);
  }
  let out = trimmed;
  if (!/\s/.test(trimmed)) {
    const single = tryScrubSingleUrlToken(trimmed, 0, extraSecrets);
    if (single !== null) {
      const redactedSingle = redactLocalText(single, extraSecrets).trim();
      return (redactedSingle || redactLocalText(fallbackDomain, extraSecrets)).slice(0, 200);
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
  return (redacted || redactLocalText(fallbackDomain, extraSecrets)).slice(0, 200);
}

function resolveTrustedOsPrefix(absPath: string): { readonly base: string; readonly tailSegments: readonly string[] } {
  const candidates: string[] = [];
  for (const rawBase of [homedir(), tmpdir()]) {
    if (!rawBase) continue;
    const absBase = resolve(rawBase);
    candidates.push(absBase);
    try {
      const realBase = realpathSync(absBase);
      if (realBase !== absBase) candidates.push(realBase);
    } catch { /* ignore */ }
  }
  // Prefer the longest matching OS root so macOS `/var -> /private/var` above `tmpdir()`/`homedir()`
  // does not cause false rejections, while EVERY segment beneath it is strictly verified via `lstatSync`.
  candidates.sort((a, b) => b.length - a.length);
  for (const base of candidates) {
    const rel = relative(base, absPath);
    if (rel === '' || (!rel.startsWith('..') && rel !== '..' && !rel.startsWith(sep))) {
      return {
        base,
        tailSegments: rel ? rel.split(/[\\/]+/).filter(Boolean) : [],
      };
    }
  }
  const root = parsePath(absPath).root || sep;
  const rel = relative(root, absPath);
  return {
    base: root,
    tailSegments: rel ? rel.split(/[\\/]+/).filter(Boolean) : [],
  };
}

/**
 * Verify that neither the target path nor any traversed parent directory beneath the OS root
 * (or explicit `trustedRoot`) is a symbolic link, using `lstatSync` on every component plus
 * `realpathSync` verification. Closes both POSIX parent-directory symlink attacks and Windows
 * `O_NOFOLLOW === 0` leaf symlink bypasses.
 */
function assertNoSymlinkPath(targetPath: string, trustedRoot?: string): { readonly resolvedPath: string; readonly lstat: Stats } {
  const absTarget = resolve(targetPath);
  let walkBase: string;
  let tailSegments: readonly string[];
  if (trustedRoot) {
    const absRoot = resolve(trustedRoot);
    const rel = relative(absRoot, absTarget);
    if (rel.startsWith('..') || rel === '..' || rel.startsWith(sep)) {
      throw new Error(`Refusing path outside trusted root: ${targetPath}`);
    }
    walkBase = absRoot;
    tailSegments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  } else {
    const resolvedPrefix = resolveTrustedOsPrefix(absTarget);
    walkBase = resolvedPrefix.base;
    tailSegments = resolvedPrefix.tailSegments;
  }

  let current = walkBase;
  let lastStat = lstatSync(current);
  if (tailSegments.length === 0 && lastStat.isSymbolicLink()) {
    throw new Error(`Refusing to access symbolic link: ${targetPath}`);
  }
  for (const seg of tailSegments) {
    current = join(current, seg);
    lastStat = lstatSync(current);
    if (lastStat.isSymbolicLink()) {
      throw new Error(`Refusing to traverse or open symbolic link component: ${current}`);
    }
  }

  const realTarget = realpathSync(absTarget);
  const realBase = realpathSync(walkBase);
  const expectedCanonical = tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
  if (realTarget !== expectedCanonical) {
    throw new Error(`Refusing path with symlink resolution mismatch: ${targetPath}`);
  }
  return { resolvedPath: realTarget, lstat: lastStat };
}

function verifyOpenedFdMatchesLstat(fd: number, lstat: Stats, filePath: string): Stats {
  const st = fstatSync(fd);
  if (!st.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }
  if (lstat.ino > 0 && st.ino > 0 && (st.dev !== lstat.dev || st.ino !== lstat.ino)) {
    throw new Error(`Refusing file modified/swapped during open (TOCTOU): ${filePath}`);
  }
  return st;
}

function readBoundedFileBytes(filePath: string, maxBytes: number): Buffer {
  const { resolvedPath, lstat } = assertNoSymlinkPath(filePath);
  if (!lstat.isFile()) {
    throw new Error(`Refusing to read non-regular file: ${filePath}`);
  }
  const fd = openSync(resolvedPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  try {
    const st = verifyOpenedFdMatchesLstat(fd, lstat, filePath);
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
  const { resolvedPath, lstat } = assertNoSymlinkPath(srcPath);
  if (!lstat.isFile()) {
    throw new Error(`Refusing to copy non-regular file: ${srcPath}`);
  }
  const srcFd = openSync(resolvedPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
  let destFd: number | undefined;
  try {
    const st = verifyOpenedFdMatchesLstat(srcFd, lstat, srcPath);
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
 * Safely read a live locked SQLite browser database by copying `-wal` and `-shm` as a coupled pair
 * BEFORE copying the main database into a private `0700` temp directory with strict regular-file
 * and byte-size caps, performing isolated WAL recovery if `-shm` is absent/stale, opening
 * strictly `readonly: true`, and deleting the temp directory in `finally`.
 */
export function withLockedBrowserSqlite<T>(
  dbPath: string,
  reader: (db: Database) => T,
  maxBytes = MAX_BROWSER_DB_BYTES,
): T {
  const tempDir = mkdtempSync(join(tmpdir(), 'gv-bh-'));
  try { chmodSync(tempDir, 0o700); } catch { /* ignore */ }
  const target = join(tempDir, 'history.sqlite');
  let db: Database | null = null;
  try {
    let remaining = Math.max(0, maxBytes);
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
    db = openCopiedSqliteReadOnlyWithWalRecovery(target);
    return reader(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function isSafeNonSymlinkFile(filePath: string, homeDir: string): boolean {
  try {
    const { lstat } = assertNoSymlinkPath(filePath, homeDir);
    return lstat.isFile();
  } catch {
    return false;
  }
}

function scanChromiumDir(root: string, browser: string, out: BrowserHistoryProfile[], homeDir: string): void {
  if (!existsSync(root)) return;
  try {
    const { lstat } = assertNoSymlinkPath(root, homeDir);
    if (!lstat.isDirectory()) return;
  } catch {
    return;
  }
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    if (e.name !== 'Default' && !e.name.startsWith('Profile ')) continue;
    const pDir = join(root, e.name);
    const hist = join(pDir, 'History');
    const bmk = join(pDir, 'Bookmarks');
    const hasHist = isSafeNonSymlinkFile(hist, homeDir);
    const hasBmk = isSafeNonSymlinkFile(bmk, homeDir);
    if (hasHist || hasBmk) {
      out.push({
        id: `${browser.toLowerCase()}:${e.name}`,
        browser,
        family: 'chromium',
        profile: e.name,
        ...(hasHist ? { historyDbPath: hist } : {}),
        ...(hasBmk ? { bookmarksPath: bmk } : {}),
      });
    }
  }
}

function scanFirefoxDir(root: string, browser: string, out: BrowserHistoryProfile[], homeDir: string): void {
  if (!existsSync(root)) return;
  try {
    const { lstat } = assertNoSymlinkPath(root, homeDir);
    if (!lstat.isDirectory()) return;
  } catch {
    return;
  }
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    const places = join(root, e.name, 'places.sqlite');
    if (isSafeNonSymlinkFile(places, homeDir)) {
      out.push({
        id: `${browser.toLowerCase()}:${e.name}`,
        browser,
        family: 'firefox',
        profile: e.name,
        historyDbPath: places,
      });
    }
  }
}

export function discoverLocalBrowserProfiles(homeDir = homedir(), platform = process.platform): BrowserHistoryProfile[] {
  const out: BrowserHistoryProfile[] = [];
  if (platform === 'linux') {
    const cfg = join(homeDir, '.config');
    scanChromiumDir(join(cfg, 'google-chrome'), 'Chrome', out, homeDir);
    scanChromiumDir(join(cfg, 'chromium'), 'Chromium', out, homeDir);
    scanChromiumDir(join(cfg, 'BraveSoftware', 'Brave-Browser'), 'Brave', out, homeDir);
    scanChromiumDir(join(cfg, 'microsoft-edge'), 'Edge', out, homeDir);
    scanChromiumDir(join(cfg, 'vivaldi'), 'Vivaldi', out, homeDir);
    scanFirefoxDir(join(homeDir, '.mozilla', 'firefox'), 'Firefox', out, homeDir);
    scanFirefoxDir(join(homeDir, '.zen'), 'Zen', out, homeDir);
    scanFirefoxDir(join(homeDir, '.librewolf'), 'LibreWolf', out, homeDir);
  } else if (platform === 'darwin') {
    const appSup = join(homeDir, 'Library', 'Application Support');
    scanChromiumDir(join(appSup, 'Google', 'Chrome'), 'Chrome', out, homeDir);
    scanChromiumDir(join(appSup, 'Chromium'), 'Chromium', out, homeDir);
    scanChromiumDir(join(appSup, 'BraveSoftware', 'Brave-Browser'), 'Brave', out, homeDir);
    scanChromiumDir(join(appSup, 'Microsoft Edge'), 'Edge', out, homeDir);
    scanChromiumDir(join(appSup, 'Arc', 'User Data'), 'Arc', out, homeDir);
    scanFirefoxDir(join(appSup, 'Firefox', 'Profiles'), 'Firefox', out, homeDir);
    const safariDb = join(homeDir, 'Library', 'Safari', 'History.db');
    const safariBookmarks = join(homeDir, 'Library', 'Safari', 'Bookmarks.plist');
    const hasSafariDb = isSafeNonSymlinkFile(safariDb, homeDir);
    const hasSafariBookmarks = isSafeNonSymlinkFile(safariBookmarks, homeDir);
    if (hasSafariDb || hasSafariBookmarks) {
      out.push({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        ...(hasSafariDb ? { historyDbPath: safariDb } : {}),
        ...(hasSafariBookmarks ? { bookmarksPath: safariBookmarks } : {}),
      });
    }
  } else if (platform === 'win32') {
    const localAppData = join(homeDir, 'AppData', 'Local');
    const roamingAppData = join(homeDir, 'AppData', 'Roaming');
    scanChromiumDir(join(localAppData, 'Google', 'Chrome', 'User Data'), 'Chrome', out, homeDir);
    scanChromiumDir(join(localAppData, 'Chromium', 'User Data'), 'Chromium', out, homeDir);
    scanChromiumDir(join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'), 'Brave', out, homeDir);
    scanChromiumDir(join(localAppData, 'Microsoft', 'Edge', 'User Data'), 'Edge', out, homeDir);
    scanChromiumDir(join(localAppData, 'Vivaldi', 'User Data'), 'Vivaldi', out, homeDir);
    scanFirefoxDir(join(roamingAppData, 'Mozilla', 'Firefox', 'Profiles'), 'Firefox', out, homeDir);
    scanFirefoxDir(join(roamingAppData, 'zen', 'Profiles'), 'Zen', out, homeDir);
  }
  return out;
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function readLocalBrowserHistory(
  profile: BrowserHistoryProfile,
  options?: {
    readonly limit?: number | undefined;
    readonly sinceMs?: number | undefined;
    readonly domain?: string | undefined;
    readonly includeBookmarks?: boolean | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  },
): BrowserHistoryItem[] {
  const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
  const sinceMs = options?.sinceMs ?? 0;
  const domainFilter = options?.domain?.trim().toLowerCase();
  const extraSecrets = options?.extraSecrets;
  const domainLikePattern = domainFilter ? `%${escapeSqlLikePattern(domainFilter)}%` : undefined;
  const maxScanRows = Math.max(limit * 20, 5_000);
  const batchSize = Math.max(limit * 2, 100);
  const sqlAuthorityLikeClause = (columnExpr: string): string => {
    const lowered = `TRIM(LOWER(${columnExpr}))`;
    const afterScheme = `SUBSTR(${lowered}, INSTR(${lowered}, '://') + 3)`;
    const slashIdx = `INSTR(${afterScheme}, '/')`;
    const authority = `CASE WHEN ${slashIdx} > 0 THEN SUBSTR(${afterScheme}, 1, ${slashIdx} - 1) ELSE ${afterScheme} END`;
    return `(INSTR(${lowered}, '://') > 0 AND ${authority} LIKE ? ESCAPE '\\')`;
  };
  const out: BrowserHistoryItem[] = [];

  if (profile.historyDbPath && existsSync(profile.historyDbPath)) {
    try {
      withLockedBrowserSqlite(profile.historyDbPath, (db) => {
        if (profile.family === 'chromium') {
          const hasVisits = Boolean(
            db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name='visits'`).get(),
          );
          const whereClauses: string[] = [];
          const baseParams: Array<string | number> = [];
          if (domainLikePattern) {
            whereClauses.push(sqlAuthorityLikeClause('u.url'));
            baseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            whereClauses.push('u.last_visit_time >= ?');
            baseParams.push(Math.max(0, (Math.floor(sinceMs) + CHROME_EPOCH_OFFSET_MS) * 1000 - 1000));
          }
          const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = hasVisits
              ? db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number; transition: number | null }, Array<string | number>>(
                  `SELECT u.url, u.title, u.visit_count, u.last_visit_time,
                          (SELECT v.transition FROM visits v WHERE v.url = u.id ORDER BY v.visit_time DESC LIMIT 1) AS transition
                   FROM urls u ${whereSql} ORDER BY u.last_visit_time DESC, u.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...baseParams, batchLimit, offset)
              : db.query<{ url: string; title: string | null; visit_count: number; last_visit_time: number }, Array<string | number>>(
                  `SELECT u.url, u.title, u.visit_count, u.last_visit_time FROM urls u ${whereSql} ORDER BY u.last_visit_time DESC, u.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...baseParams, batchLimit, offset).map((r) => ({ ...r, transition: null as number | null }));
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeBrowserHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor(r.last_visit_time / 1000) - CHROME_EPOCH_OFFSET_MS);
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeBrowserHistoryTitle(r.title, safe.domain, extraSecrets),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                ...(r.transition !== null ? { transition: decodeChromiumTransition(r.transition) } : {}),
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
        } else if (profile.family === 'firefox') {
          const placesWhere: string[] = ['last_visit_date IS NOT NULL'];
          const placesBaseParams: Array<string | number> = [];
          if (domainLikePattern) {
            placesWhere.push(sqlAuthorityLikeClause('url'));
            placesBaseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            placesWhere.push('last_visit_date >= ?');
            placesBaseParams.push(Math.floor(sinceMs) * 1000);
          }
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = db.query<{ url: string; title: string | null; visit_count: number; last_visit_date: number | null }, Array<string | number>>(
              `SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE ${placesWhere.join(' AND ')} ORDER BY last_visit_date DESC, rowid DESC LIMIT ? OFFSET ?`,
            ).all(...placesBaseParams, batchLimit, offset);
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeBrowserHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor((r.last_visit_date ?? 0) / 1000));
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeBrowserHistoryTitle(r.title, safe.domain, extraSecrets),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
          // Also read Firefox bookmarks from moz_bookmarks if present
          if ((options?.includeBookmarks ?? true) && out.length < limit) {
            const hasBookmarks = Boolean(
              db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name='moz_bookmarks'`).get(),
            );
            if (hasBookmarks) {
              const bWhere: string[] = ['b.type = 1'];
              const bBaseParams: Array<string | number> = [];
              if (domainLikePattern) {
                bWhere.push(sqlAuthorityLikeClause('p.url'));
                bBaseParams.push(domainLikePattern);
              }
              if (sinceMs > 0) {
                bWhere.push('b.dateAdded >= ?');
                bBaseParams.push(Math.floor(sinceMs) * 1000);
              }
              let bOffset = 0;
              let bScanned = 0;
              while (out.length < limit && bScanned < maxScanRows) {
                const batchLimit = Math.min(batchSize, maxScanRows - bScanned);
                const bRows = db.query<{ url: string; title: string | null; dateAdded: number | null }, Array<string | number>>(
                  `SELECT p.url AS url, COALESCE(b.title, p.title) AS title, b.dateAdded AS dateAdded
                   FROM moz_bookmarks b
                   JOIN moz_places p ON p.id = b.fk
                   WHERE ${bWhere.join(' AND ')}
                   ORDER BY b.dateAdded DESC, b.rowid DESC LIMIT ? OFFSET ?`,
                ).all(...bBaseParams, batchLimit, bOffset);
                if (bRows.length === 0) break;
                bScanned += bRows.length;
                bOffset += bRows.length;
                for (const r of bRows) {
                  const safe = sanitizeBrowserHistoryUrl(r.url, extraSecrets);
                  if (!safe) continue;
                  if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
                  const addedAt = Math.max(0, Math.floor((r.dateAdded ?? 0) / 1000));
                  if (sinceMs > 0 && addedAt < sinceMs) continue;
                  out.push({
                    url: safe.url,
                    domain: safe.domain,
                    title: sanitizeBrowserHistoryTitle(r.title, safe.domain, extraSecrets),
                    visitCount: 1,
                    lastVisitAt: addedAt,
                    source: 'bookmark',
                    browser: profile.browser,
                  });
                  if (out.length >= limit) break;
                }
                if (bRows.length < batchLimit) break;
              }
            }
          }
        } else if (profile.family === 'safari') {
          const safariWhere: string[] = [];
          const safariBaseParams: Array<string | number> = [];
          if (domainLikePattern) {
            safariWhere.push(sqlAuthorityLikeClause('hi.url'));
            safariBaseParams.push(domainLikePattern);
          }
          if (sinceMs > 0) {
            safariWhere.push('hv.visit_time >= ?');
            safariBaseParams.push((sinceMs - SAFARI_EPOCH_OFFSET_MS - 1) / 1000);
          }
          const safariWhereSql = safariWhere.length > 0 ? `WHERE ${safariWhere.join(' AND ')}` : '';
          let offset = 0;
          let scanned = 0;
          while (out.length < limit && scanned < maxScanRows) {
            const batchLimit = Math.min(batchSize, maxScanRows - scanned);
            const rows = db.query<{ url: string; title: string | null; visit_count: number; visit_time: number }, Array<string | number>>(
              `SELECT hi.url AS url, hv.title AS title, hi.visit_count AS visit_count, hv.visit_time AS visit_time
               FROM history_items hi
               JOIN history_visits hv ON hv.history_item = hi.id
               ${safariWhereSql}
               ORDER BY hv.visit_time DESC, hv.rowid DESC LIMIT ? OFFSET ?`,
            ).all(...safariBaseParams, batchLimit, offset);
            if (rows.length === 0) break;
            scanned += rows.length;
            offset += rows.length;
            for (const r of rows) {
              const safe = sanitizeBrowserHistoryUrl(r.url, extraSecrets);
              if (!safe) continue;
              if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
              const lastVisitAt = Math.max(0, Math.floor(r.visit_time * 1000) + SAFARI_EPOCH_OFFSET_MS);
              if (sinceMs > 0 && lastVisitAt < sinceMs) continue;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeBrowserHistoryTitle(r.title, safe.domain, extraSecrets),
                visitCount: Math.max(1, r.visit_count),
                lastVisitAt,
                source: 'history',
                browser: profile.browser,
              });
              if (out.length >= limit) break;
            }
            if (rows.length < batchLimit) break;
          }
        }
      });
    } catch {
      // Unreadable/corrupt profile DB: return partial results cleanly
    }
  }

  if ((options?.includeBookmarks ?? true) && profile.bookmarksPath && existsSync(profile.bookmarksPath) && out.length < limit) {
    try {
      const rawBookmarks = readBoundedFileBytes(profile.bookmarksPath, MAX_BOOKMARKS_FILE_BYTES).toString('utf8');
      if (profile.family === 'safari') {
        // Support XML-format Safari Bookmarks.plist bounded read (undated bookmarks have lastVisitAt === 0
        // and are excluded when sinceMs > 0 for consistency with Firefox and Chromium bookmarks).
        if (sinceMs === 0) {
          const urlMatches = rawBookmarks.matchAll(/<key>URLString<\/key>\s*<string>([^<]+)<\/string>/g);
          for (const m of urlMatches) {
            if (out.length >= limit) break;
            const safe = sanitizeBrowserHistoryUrl(decodeXmlEntities(m[1] ?? ''), extraSecrets);
            if (!safe) continue;
            if (domainFilter && safe.domain !== domainFilter && !safe.domain.endsWith(`.${domainFilter}`)) continue;
            out.push({
              url: safe.url,
              domain: safe.domain,
              title: safe.domain,
              visitCount: 1,
              lastVisitAt: 0,
              source: 'bookmark',
              browser: profile.browser,
            });
          }
        }
      } else {
        const parsed = JSON.parse(rawBookmarks) as { roots?: Record<string, unknown> };
        const walk = (node: unknown): void => {
          if (!node || typeof node !== 'object' || out.length >= limit) return;
          const rec = node as { type?: string; url?: string; name?: string; date_added?: string | number; date_last_used?: string | number; children?: unknown[] };
          if (rec.type === 'url' && typeof rec.url === 'string') {
            const safe = sanitizeBrowserHistoryUrl(rec.url, extraSecrets);
            if (safe && (!domainFilter || safe.domain === domainFilter || safe.domain.endsWith(`.${domainFilter}`))) {
              const lastVisitAt = parseChromeBookmarkTimestampMs(rec.date_last_used) || parseChromeBookmarkTimestampMs(rec.date_added);
              if (sinceMs > 0 && lastVisitAt < sinceMs) return;
              out.push({
                url: safe.url,
                domain: safe.domain,
                title: sanitizeBrowserHistoryTitle(rec.name, safe.domain, extraSecrets),
                visitCount: 1,
                lastVisitAt,
                source: 'bookmark',
                browser: profile.browser,
              });
            }
          }
          if (Array.isArray(rec.children)) {
            for (const child of rec.children) walk(child);
          }
        };
        if (parsed.roots) {
          for (const r of Object.values(parsed.roots)) walk(r);
        }
      }
    } catch { /* ignore malformed or oversized bookmarks file */ }
  }

  return out.slice(0, limit);
}
