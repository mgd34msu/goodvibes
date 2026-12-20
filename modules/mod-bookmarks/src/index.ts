import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface BookmarkExposurePort {
  isExposed(sessionId: string): boolean;
  hasAnyExposed(): boolean;
}

export interface BookmarkStoreOptions {
  readonly exposure?: BookmarkExposurePort | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export interface BookmarkRecord {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

const SENSITIVE_QUERY_KEY_RE = /token|key|secret|auth|session|jsessionid|sid|password|passwd|pwd|passphrase|pass|credential|creds?|ticket|cookie|code|state|jwt|bearer|sig|signature|otp|pin|hmac|nonce/i;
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
const MAX_BOOKMARK_QUERY_CHARS = 2_000;
const MAX_BOOKMARK_SEARCH_TERMS = 24;
const MAX_BOOKMARK_URL_CHARS = 4_096;
const MAX_BOOKMARK_TITLE_CHARS = 512;
const MAX_BOOKMARK_NOTES_CHARS = 16_384;
const MAX_BOOKMARK_TAGS = 32;
const MAX_BOOKMARK_TAG_CHARS = 64;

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

function isBareRelativeUrlLike(trimmed: string): boolean {
  if (SCHEME_OR_ROOT_URL_RE.test(trimmed) || /^[?#]/.test(trimmed) || /^[a-zA-Z0-9_.%-]+=/.test(trimmed)) {
    return false;
  }
  return BARE_RELATIVE_NO_SPACE_RE.test(trimmed) || BARE_RELATIVE_WITH_SLASH_RE.test(trimmed);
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

function isSensitiveParamKey(rawKey: string, extraSecrets?: readonly string[]): boolean {
  const trimmed = rawKey.trim();
  const decoded = decodePercentIteratively(trimmed);
  return (
    SENSITIVE_QUERY_KEY_RE.test(trimmed)
    || SENSITIVE_QUERY_KEY_RE.test(decoded)
    || redactLocalText(decoded, extraSecrets) !== decoded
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
  const kept: string[] = [parts[0] ?? ''];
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
      if (isSensitiveParamKey(key, extraSecrets)) continue;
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

function scrubEncodedQueryInSegment(
  rawSegment: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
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

function scrubUrlPath(
  pathname: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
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
        scrubbedSegments.push(encodeURIComponent(sanitizeQueryParamValue(segment, depth + 1, extraSecrets)));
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
          scrubbedSegments.push(encodeURIComponent(sanitizeQueryParamValue(segment, depth + 1, extraSecrets)));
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

function scrubUrlQueryString(
  rawSearch: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  const stripped = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!stripped) return '';
  const kept = new URLSearchParams();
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
    if (/[=?]/.test(frag) || SENSITIVE_QUERY_KEY_RE.test(frag) || redactLocalText(frag, extraSecrets) !== frag) {
      current = current.slice(0, hashIdx);
    }
  }
  return current;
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

function sanitizeQueryParamValue(
  rawValue: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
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
      const nested = sanitizeBookmarkUrlInternal(stepTrimmed, depth + 1, extraSecrets);
      return nested ?? '[REDACTED_NESTED_URL]';
    }
    if (/^\/\/[^/\s]/.test(stepTrimmed)) {
      const nested = sanitizeBookmarkUrlInternal(`https:${stepTrimmed}`, depth + 1, extraSecrets);
      return nested ? nested.replace(/^https:/i, '') : '[REDACTED_NESTED_URL]';
    }
    if (isBareQueryOrHash) {
      if (stepTrimmed.startsWith('#')) return '';
      const hashIdx = stepTrimmed.indexOf('#');
      const queryOnly = hashIdx >= 0 ? stepTrimmed.slice(0, hashIdx) : stepTrimmed;
      return redactLocalText(scrubUrlQueryString(queryOnly, depth + 1, extraSecrets), extraSecrets);
    }
    if (isRootRelativeUrl || isBareRelativeUrl) {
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
      custom.search = scrubUrlQueryString(custom.search, depth + 1, extraSecrets);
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
  raw: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
  const trimmed = raw.trim();
  if (HTTP_SCHEME_PREFIX_RE.test(trimmed)) {
    return sanitizeBookmarkUrlInternal(trimmed, depth, extraSecrets);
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
    custom.search = scrubUrlQueryString(custom.search, depth, extraSecrets);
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
      const clean = sanitizeBookmarkUrlInternal(`https:${token}`, depth, extraSecrets);
      return clean ? clean.replace(/^https:/i, '') : null;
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
  if (token.startsWith('#') && (/[=?]/.test(token.slice(1)) || SENSITIVE_QUERY_KEY_RE.test(token.slice(1)))) {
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
  const clean = sanitizeBookmarkUrlInternal(`https://${token}`, depth, extraSecrets);
  if (!clean) return null;
  const stripped = clean.replace(/^https:\/\//i, '');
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

function sanitizeBookmarkUrlInternal(
  raw: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.pathname = scrubUrlPath(parsed.pathname, depth, extraSecrets);
    parsed.search = scrubUrlQueryString(parsed.search, depth, extraSecrets);
    return redactLocalText(parsed.toString(), extraSecrets);
  } catch {
    return null;
  }
}

export function sanitizeBookmarkUrl(raw: string, extraSecrets?: readonly string[]): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_BOOKMARK_URL_CHARS) {
    throw new Error(`Bookmark URL exceeds maximum length (${MAX_BOOKMARK_URL_CHARS} chars)`);
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Bookmark URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  parsed.pathname = scrubUrlPath(parsed.pathname, 0, extraSecrets);
  parsed.search = scrubUrlQueryString(parsed.search, 0, extraSecrets);
  return redactLocalText(parsed.toString(), extraSecrets);
}

function sanitizeBookmarkText(raw: string, extraSecrets?: readonly string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let out = trimmed;
  if (!/\s/.test(trimmed)) {
    const single = tryScrubSingleUrlToken(trimmed, 0, extraSecrets);
    if (single !== null) {
      return redactLocalText(single, extraSecrets).trim();
    }
  }
  if (hasEmbeddedSchemeUrl(out)) {
    out = replaceEmbeddedSchemeUrls(out, (match) => {
      const clean = sanitizeAnySchemeUrlInternal(match, 0, extraSecrets)
        ?? (() => {
          const decodedMatch = decodePercentIteratively(match);
          return decodedMatch !== match
            ? sanitizeAnySchemeUrlInternal(decodedMatch, 0, extraSecrets)
            : null;
        })();
      return clean ?? '[REDACTED_URL]';
    });
  }
  if (/[@?#;/]/.test(out)) {
    out = scrubEmbeddedUrlTokens(out, 0, extraSecrets);
  }
  if (/[?&;#]/.test(out)) {
    out = scrubSpacePrefixedQueryOrHash(out, 0, extraSecrets);
  }
  return redactLocalText(out, extraSecrets).trim();
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export class BookmarkStore {
  constructor(
    private readonly db: Database,
    private readonly options?: BookmarkStoreOptions,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_bookmarks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return false;
  }

  private assertNotExposed(sessionId?: string): void {
    const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
    if (sessionId !== undefined && !normalized) {
      throw new Error('sessionId cannot be empty or whitespace-only.');
    }
    const callerSessionId = this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(`Refused bookmark write: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (effectiveSessionId) {
      if (
        this.options?.exposure?.isExposed(effectiveSessionId)
        || this.options?.isSessionExposed?.(effectiveSessionId)
        || this.options?.isNonOwnerSession?.(effectiveSessionId)
      ) {
        throw new Error(`Refused bookmark write from externally exposed or non-owner session "${effectiveSessionId}" (prompt-injection protection).`);
      }
      const hasSessionVerifier = this.hasSessionVerifier();
      if (this.options?.exposure?.hasAnyExposed() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused bookmark write: unverified sessionId "${effectiveSessionId}" cannot bypass active untrusted exposure.`);
      }
      if (hasSessionVerifier && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused bookmark write: unknown or closed sessionId "${effectiveSessionId}".`);
      }
      return;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error('Refused bookmark write without sessionId: non-owner / fail-closed session policy active.');
    }
    if (this.options?.isSessionExposed?.('')) {
      throw new Error('Refused bookmark write without sessionId: exposed session policy active.');
    }
    if (this.options?.exposure?.hasAnyExposed()) {
      throw new Error('Refused bookmark write without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  private redactRecord(record: BookmarkRecord, extraSecrets?: readonly string[]): BookmarkRecord {
    if (!extraSecrets || extraSecrets.length === 0) return record;
    return {
      ...record,
      url: redactLocalText(record.url, extraSecrets),
      title: redactLocalText(record.title, extraSecrets),
      ...(record.notes !== undefined ? { notes: redactLocalText(record.notes, extraSecrets) } : {}),
      tags: record.tags.map((t) => redactLocalText(t, extraSecrets)),
    };
  }

  save(input: {
    readonly url: string;
    readonly title: string;
    readonly notes?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): BookmarkRecord {
    this.assertNotExposed(input.sessionId);
    const extraSecrets = this.extraSecrets();
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = sanitizeBookmarkUrl(input.url, extraSecrets);
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) throw new Error('Bookmark title cannot be empty');
    if (trimmedTitle.length > MAX_BOOKMARK_TITLE_CHARS) {
      throw new Error(`Bookmark title exceeds maximum length (${MAX_BOOKMARK_TITLE_CHARS} chars)`);
    }
    const title = sanitizeBookmarkText(trimmedTitle, extraSecrets);
    if (!title) throw new Error('Bookmark title cannot be empty');
    if (input.notes !== undefined && input.notes.length > MAX_BOOKMARK_NOTES_CHARS) {
      throw new Error(`Bookmark notes exceed maximum length (${MAX_BOOKMARK_NOTES_CHARS} chars)`);
    }
    const notes = input.notes !== undefined ? sanitizeBookmarkText(input.notes, extraSecrets) : undefined;
    if (input.tags !== undefined && input.tags.length > MAX_BOOKMARK_TAGS) {
      throw new Error(`Bookmark tags exceed maximum count (${MAX_BOOKMARK_TAGS})`);
    }
    const tags = [...new Set(
      (input.tags ?? [])
        .map((t) => {
          const trimmedTag = t.trim();
          if (trimmedTag.length > MAX_BOOKMARK_TAG_CHARS) {
            throw new Error(`Bookmark tag exceeds maximum length (${MAX_BOOKMARK_TAG_CHARS} chars)`);
          }
          return sanitizeBookmarkText(trimmedTag, extraSecrets).toLowerCase();
        })
        .filter(Boolean),
    )];
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, url, title, notes ?? null, JSON.stringify(tags), createdAt);
    return { id, url, title, ...(notes !== undefined ? { notes } : {}), tags, createdAt };
  }

  list(limit = 100): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const extraSecrets = this.extraSecrets();
    return this.db.query<
      { id: string; url: string; title: string; notes: string | null; tags_json: string; created_at: number },
      [number]
    >('SELECT * FROM mod_bookmarks ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) =>
      this.redactRecord({
        id: r.id,
        url: r.url,
        title: r.title,
        ...(r.notes !== null ? { notes: r.notes } : {}),
        tags: parseTagsJson(r.tags_json),
        createdAt: r.created_at,
      }, extraSecrets),
    );
  }

  search(query: string, limit = 50): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const extraSecrets = this.extraSecrets();
    const boundedQuery = query.length > MAX_BOOKMARK_QUERY_CHARS ? query.slice(0, MAX_BOOKMARK_QUERY_CHARS) : query;
    const rawTerms = boundedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    const terms: string[] = [];
    const seen = new Set<string>();
    for (const term of rawTerms) {
      if (seen.has(term)) continue;
      seen.add(term);
      terms.push(term);
      if (terms.length >= MAX_BOOKMARK_SEARCH_TERMS) break;
    }
    if (terms.length === 0) return this.list(clamped);
    // Query SQLite directly using literal substring matching on text fields and safely guarded
    // `json_valid(...)` before `json_each(tags_json)` so a single corrupt row can never crash search().
    const whereClauses = terms.map(
      () => "(INSTR(LOWER(title || ' ' || url || ' ' || COALESCE(notes, '')), ?) > 0 OR CASE WHEN json_valid(mod_bookmarks.tags_json) AND json_type(mod_bookmarks.tags_json) = 'array' THEN EXISTS (SELECT 1 FROM json_each(mod_bookmarks.tags_json) WHERE typeof(value) = 'text' AND INSTR(LOWER(value), ?) > 0) ELSE 0 END = 1)",
    );
    const params: Array<string | number> = [...terms.flatMap((t) => [t, t]), clamped];
    const rows = this.db.query<
      { id: string; url: string; title: string; notes: string | null; tags_json: string; created_at: number },
      Array<string | number>
    >(`SELECT * FROM mod_bookmarks WHERE ${whereClauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...params);
    return rows.map((r) =>
      this.redactRecord({
        id: r.id,
        url: r.url,
        title: r.title,
        ...(r.notes !== null ? { notes: r.notes } : {}),
        tags: parseTagsJson(r.tags_json),
        createdAt: r.created_at,
      }, extraSecrets),
    );
  }

  delete(id: string, sessionId?: string): boolean {
    this.assertNotExposed(sessionId);
    return this.db.query('DELETE FROM mod_bookmarks WHERE id = ?').run(id).changes > 0;
  }
}

export function createBookmarksModule(
  db: Database,
  options?: BookmarkStoreOptions,
): GoodVibesModule {
  let store: BookmarkStore | null = null;
  let disposed = false;
  let generation = 0;
  const getStore = (): BookmarkStore => {
    if (!store) store = new BookmarkStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-bookmarks',
      name: 'Bookmarks',
      version: '4.0.0',
      kind: 'tool-pack',
      description: 'Tagged research & reference bookmarks with credential-stripped URLs',
      capabilities: ['bookmarks.save', 'bookmarks.list', 'bookmarks.search', 'bookmarks.delete'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeStore = getStore();
      const assertActive = (): BookmarkStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('Bookmarks module disposed');
        }
        return activeStore;
      };
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const trimmed = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !trimmed) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && trimmed !== undefined && trimmed !== callerSessionId) {
          throw new Error(`Refused ${method}: sessionId "${trimmed}" does not match caller session "${callerSessionId}".`);
        }
        const effectiveSessionId = trimmed ?? callerSessionId;
        if (effectiveSessionId) {
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            throw new Error(
              `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId}" cannot access private owner bookmarks.`,
            );
          }
          const active = assertActive();
          if (active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
            if (options?.exposure?.hasAnyExposed()) {
              throw new Error(
                `Refused ${method}: unverified sessionId "${effectiveSessionId}" (unknown or closed) cannot bypass active untrusted exposure.`,
              );
            }
            throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
          }
          return effectiveSessionId;
        }
        if (options?.isNonOwnerSession?.('')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "(unattributed)" cannot access private owner bookmarks.`,
          );
        }
        return undefined;
      };
      ctx.registerRpc({
        method: 'bookmarks.save',
        riskClass: 'admin',
        description: 'Save a bookmark',
        inputSchema: z.object({
          url: z.string().min(1).max(MAX_BOOKMARK_URL_CHARS),
          title: z.string().trim().min(1).max(MAX_BOOKMARK_TITLE_CHARS),
          notes: z.string().max(MAX_BOOKMARK_NOTES_CHARS).optional(),
          tags: z.array(z.string().max(MAX_BOOKMARK_TAG_CHARS)).max(MAX_BOOKMARK_TAGS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('bookmarks.save', p.sessionId);
          return assertActive().save({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.list',
        riskClass: 'admin',
        description: 'List bookmarks',
        inputSchema: z.object({
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('bookmarks.list', p?.sessionId);
          return { bookmarks: assertActive().list(p?.limit ?? 100) };
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.search',
        riskClass: 'admin',
        description: 'Search bookmarks',
        inputSchema: z.object({
          query: z.string().max(MAX_BOOKMARK_QUERY_CHARS),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('bookmarks.search', p.sessionId);
          return { bookmarks: assertActive().search(p.query, p.limit ?? 50) };
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.delete',
        riskClass: 'admin',
        description: 'Delete a bookmark',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('bookmarks.delete', p.sessionId);
          return { deleted: assertActive().delete(p.id, sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_save',
        description: 'Save a research or reference bookmark URL.',
        riskClass: 'write',
        inputSchema: z.object({
          url: z.string().min(1).max(MAX_BOOKMARK_URL_CHARS),
          title: z.string().trim().min(1).max(MAX_BOOKMARK_TITLE_CHARS),
          notes: z.string().max(MAX_BOOKMARK_NOTES_CHARS).optional(),
          tags: z.array(z.string().max(MAX_BOOKMARK_TAG_CHARS)).max(MAX_BOOKMARK_TAGS).optional(),
        }),
        activityLabel: (i) => sanitizeBookmarkText(`Saving bookmark: ${(i as { title?: string }).title ?? ''}`, options?.getExtraSecrets?.()).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bookmarks_save: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bookmarks_save: non-owner / peer-exposed session cannot modify private owner bookmarks.',
              isError: true,
            };
          }
          const input = i as { url: string; title: string; notes?: string; tags?: string[] };
          const saved = st.save({
            ...input,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          });
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by keyword or tag.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().max(MAX_BOOKMARK_QUERY_CHARS) }),
        activityLabel: (i) => sanitizeBookmarkText(`Searching bookmarks: ${(i as { query?: string }).query ?? ''}`, options?.getExtraSecrets?.()).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bookmarks_search: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bookmarks_search: non-owner / peer-exposed session cannot read private owner bookmarks.',
              isError: true,
            };
          }
          if (effectiveSessionId && st.hasSessionVerifier() && !st.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bookmarks_search: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const found = st.search((i as { query: string }).query, 20);
          return { output: found.map((b) => `- ${b.title}: ${b.url}`).join('\n') || '(no bookmarks)', detail: `${found.length} bookmarks` };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store = null;
    },
  });
}
