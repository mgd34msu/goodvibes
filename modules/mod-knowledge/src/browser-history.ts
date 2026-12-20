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
const SCHEMELESS_URL_FULL_RE = /^(?:[a-zA-Z0-9._~%+-]+(?::[^@\s/?#]*)?@)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s"'<>]*)?(?:[?#][^\s"'<>]*|;[a-zA-Z0-9_.%-]+=[^\s"'<>]*)$/i;
const EMBEDDED_SCHEMELESS_URL_RE = /\b(?:[a-zA-Z0-9._~%+-]+(?::[^@\s/?#]*)?@)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s"'<>]*)?(?:[?#][^\s"'<>]*|;[a-zA-Z0-9_.%-]+=[^\s"'<>]*)/gi;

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

const SCHEME_OR_ROOT_URL_RE = /^(?:https?:\/\/|\/\/[^/\s]|\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)|[a-z][a-z0-9+.-]*:\/\/)/i;
const BARE_RELATIVE_NO_SPACE_RE = /^[a-zA-Z0-9._~:/@!$'()*+,;%-]+(?:[?#][^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const BARE_RELATIVE_WITH_SLASH_RE = /^[a-zA-Z0-9._~:@!$'()*+,;% -]+\/[a-zA-Z0-9._~:/@!$'()*+,;% -]*(?:\?[^\r\n"'<>]*=|#[^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;

function isBareRelativeUrlLike(trimmed: string): boolean {
  if (SCHEME_OR_ROOT_URL_RE.test(trimmed) || /^[?#]/.test(trimmed) || /^[a-zA-Z0-9_.%-]+=/.test(trimmed)) {
    return false;
  }
  return BARE_RELATIVE_NO_SPACE_RE.test(trimmed) || BARE_RELATIVE_WITH_SLASH_RE.test(trimmed);
}

function replaceEmbeddedHttpUrls(
  text: string,
  replacer: (rawUrl: string) => string,
): string {
  const startRe = /https?:\/\//gi;
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(text)) !== null) {
    const start = match.index;
    if (start < lastIndex) continue;
    let end = start + match[0].length;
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
      const nextUrlIdx = lookaheadRaw.search(/https?:\/\//i);
      const lookahead = nextUrlIdx >= 0 ? lookaheadRaw.slice(0, nextUrlIdx) : lookaheadRaw;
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
    startRe.lastIndex = end;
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
  const normalized = /%3b/i.test(rawSegment) ? rawSegment.replace(/%3b/gi, ';') : rawSegment;
  if (!normalized.includes(';')) return rawSegment;
  const parts = normalized.split(';');
  const hasKvOrSensitive = parts.slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p, extraSecrets));
  if (!hasKvOrSensitive) return rawSegment;
  const base = parts[0] ?? '';
  const kept: string[] = [base];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const key = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    if (isSensitiveParamKey(key, extraSecrets)) {
      continue;
    }
    if (eqIdx >= 0) {
      const val = part.slice(eqIdx + 1);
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
      const decoded = decodePercentIteratively(part);
      const redacted = redactLocalText(decoded, extraSecrets);
      kept.push(redacted !== decoded ? redacted : redactLocalText(part, extraSecrets));
    }
  }
  return kept.join(';');
}

function scrubUrlPath(pathname: string, depth: number, extraSecrets?: readonly string[]): string {
  return pathname
    .split('/')
    .map((segment) => {
      const decodedRaw = decodePercentIteratively(segment);
      const decodedTrimmed = decodedRaw.trim();
      const isFullNestedPathUrl =
        /^https?:\/\//i.test(decodedTrimmed)
        || /^\/\/[^/\s]/.test(decodedTrimmed)
        || /^[a-z][a-z0-9+.-]*:\/\//i.test(decodedTrimmed);
      const hasMatrixBeforeQuery = (() => {
        const norm = /%3b/i.test(segment) ? segment.replace(/%3b/gi, ';') : segment;
        const qIdx = norm.indexOf('?');
        const semiIdx = norm.indexOf(';');
        return semiIdx >= 0 && (qIdx === -1 || semiIdx < qIdx);
      })();
      const isRelativeNestedPathUrl = !hasMatrixBeforeQuery
        && ((decodedTrimmed.includes('?') && decodedTrimmed.includes('=')) || decodedTrimmed.includes('#'));
      if (isFullNestedPathUrl || isRelativeNestedPathUrl) {
        if (depth >= MAX_NESTED_URL_DEPTH) {
          return '[REDACTED_NESTED_URL]';
        }
        const nestedClean = sanitizeQueryParamValue(segment, depth + 1, extraSecrets);
        return encodeURIComponent(nestedClean);
      }

      const matrixScrubbed = scrubMatrixParamsInSegment(segment, depth, extraSecrets);
      const decoded = decodePercentIteratively(matrixScrubbed);
      const redacted = redactLocalText(decoded, extraSecrets);
      if (redacted !== decoded) {
        return redacted;
      }
      return redactLocalText(matrixScrubbed, extraSecrets);
    })
    .join('/');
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
  const out = kept.toString();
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
    if (/^https?:\/\//i.test(stepTrimmed)) {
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
      custom.pathname = scrubUrlPath(custom.pathname, depth + 1, extraSecrets);
      const scrubbedSearch = scrubUrlQueryString(custom.search, depth + 1, extraSecrets);
      custom.search = scrubbedSearch;
      if (!scrubbedSearch) scrubUrlQueryParams(custom.searchParams, depth + 1, extraSecrets);
      return redactLocalText(custom.toString(), extraSecrets);
    } catch {
      return '[REDACTED_NESTED_URL]';
    }
  }

  const fullyDecoded = decodePercentIteratively(stepDecoded);
  const fullTrimmed = fullyDecoded.trim();
  const tolerantPairs = parseTolerantQuerySegments(fullTrimmed);
  if (tolerantPairs) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      if (tolerantPairs.some((pair) => isSensitiveParamKey(pair.key, extraSecrets))) {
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
  if (/https?:\/\//i.test(sanitized)) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    sanitized = replaceEmbeddedHttpUrls(sanitized, (match) => {
      const nested = sanitizeHistoryUrlInternal(match, depth + 1, extraSecrets);
      return nested ? nested.url : '[REDACTED_NESTED_URL]';
    });
  }
  const redacted = redactLocalText(sanitized, extraSecrets);
  if (sanitized !== fullyDecoded || redacted !== sanitized) {
    return redacted;
  }
  return redactLocalText(rawValue, extraSecrets);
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
    if (/^https?:\/\//i.test(trimmed)) {
      const clean = sanitizeHistoryUrlInternal(trimmed, 0, extraSecrets);
      if (clean) return clean.url;
    } else if (/^\/\/[^/\s]/.test(trimmed)) {
      const clean = sanitizeHistoryUrlInternal(`https:${trimmed}`, 0, extraSecrets);
      if (clean) return clean.url.replace(/^https:/i, '');
    } else if (SCHEMELESS_URL_FULL_RE.test(trimmed)) {
      const clean = sanitizeHistoryUrlInternal(`https://${trimmed}`, 0, extraSecrets);
      if (clean) return clean.url.replace(/^https:\/\//i, '');
    } else if (/^\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)/.test(trimmed)) {
      return sanitizeQueryParamValue(trimmed, 0, extraSecrets);
    }
  }
  if (/https?:\/\//i.test(out)) {
    out = replaceEmbeddedHttpUrls(out, (match) => {
      const nested = sanitizeHistoryUrlInternal(match, 0, extraSecrets);
      return nested ? nested.url : '[REDACTED_URL]';
    });
  }
  if (/[?#;]/.test(out)) {
    out = out.replace(EMBEDDED_SCHEMELESS_URL_RE, (match, offset: number, full: string) => {
      if (offset >= 3 && full.slice(offset - 3, offset) === '://') return match;
      const nested = sanitizeHistoryUrlInternal(`https://${match}`, 0, extraSecrets);
      return nested ? nested.url.replace(/^https:\/\//i, '') : match;
    });
  }
  if (/(?:^|\s)\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)/.test(out)) {
    out = out.replace(/(^|\s)(\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)[^\s"'<>]*)/g, (_m, lead: string, rel: string) => {
      return `${lead}${sanitizeQueryParamValue(rel, 0, extraSecrets)}`;
    });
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
