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
const SCHEME_OR_ROOT_URL_RE = /^(?:https?:\/\/|\/\/[^/\s]|\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)|[a-z][a-z0-9+.-]*:\/\/)/i;
const BARE_RELATIVE_NO_SPACE_RE = /^[a-zA-Z0-9._~:/@!$'()*+,;%-]+(?:[?#][^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const BARE_RELATIVE_WITH_SLASH_RE = /^[a-zA-Z0-9._~:@!$'()*+,;% -]+\/[a-zA-Z0-9._~:/@!$'()*+,;% -]*(?:\?[^\r\n"'<>]*=|#[^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const SCHEMELESS_URL_FULL_RE = /^(?:[a-zA-Z0-9._~%+-]+(?::[^@\s/?#]*)?@)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s"'<>]*)?(?:[?#][^\s"'<>]*|;[a-zA-Z0-9_.%-]+=[^\s"'<>]*)$/i;
const EMBEDDED_SCHEMELESS_URL_RE = /\b(?:[a-zA-Z0-9._~%+-]+(?::[^@\s/?#]*)?@)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:\/[^\s"'<>]*)?(?:[?#][^\s"'<>]*|;[a-zA-Z0-9_.%-]+=[^\s"'<>]*)/gi;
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

function isSensitiveParamKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  const decoded = decodePercentIteratively(trimmed);
  return (
    SENSITIVE_QUERY_KEY_RE.test(trimmed)
    || SENSITIVE_QUERY_KEY_RE.test(decoded)
    || redactLocalText(decoded) !== decoded
  );
}

function scrubMatrixParamsInSegment(rawSegment: string, depth: number): string {
  const normalized = /%3b/i.test(rawSegment) ? rawSegment.replace(/%3b/gi, ';') : rawSegment;
  if (!normalized.includes(';')) return rawSegment;
  const parts = normalized.split(';');
  const hasKvOrSensitive = parts.slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p));
  if (!hasKvOrSensitive) return rawSegment;
  const kept: string[] = [parts[0] ?? ''];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const key = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    if (isSensitiveParamKey(key)) continue;
    if (eqIdx >= 0) {
      const val = part.slice(eqIdx + 1);
      if (depth >= MAX_NESTED_URL_DEPTH) {
        kept.push(`${key}=[REDACTED_NESTED_URL]`);
        continue;
      }
      const cleanVal = sanitizeQueryParamValue(val, depth + 1);
      const safeVal = cleanVal !== val && /[/?#;]/.test(cleanVal)
        ? encodeURIComponent(cleanVal)
        : cleanVal;
      kept.push(`${key}=${safeVal}`);
    } else {
      const decoded = decodePercentIteratively(part);
      const redacted = redactLocalText(decoded);
      kept.push(redacted !== decoded ? redacted : redactLocalText(part));
    }
  }
  return kept.join(';');
}

function scrubUrlPath(pathname: string, depth: number): string {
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
        return encodeURIComponent(sanitizeQueryParamValue(segment, depth + 1));
      }
      const matrixScrubbed = scrubMatrixParamsInSegment(segment, depth);
      const decoded = decodePercentIteratively(matrixScrubbed);
      const redacted = redactLocalText(decoded);
      if (redacted !== decoded) return redacted;
      return redactLocalText(matrixScrubbed);
    })
    .join('/');
}

function scrubUrlQueryString(rawSearch: string, depth: number): string {
  const stripped = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  if (!stripped) return '';
  const kept = new URLSearchParams();
  const ampParts = stripped.split('&');
  for (const ampPart of ampParts) {
    if (!ampPart) continue;
    const semiCandidates = ampPart.includes(';') ? ampPart.split(';') : null;
    const semiParts = semiCandidates && semiCandidates.slice(1).some((p) => p.includes('=') || isSensitiveParamKey(p))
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
      if (isSensitiveParamKey(rawKey) || isSensitiveParamKey(key)) {
        continue;
      }
      kept.append(key, sanitizeQueryParamValue(val, depth));
    }
  }
  const out = kept.toString();
  return out ? `?${out}` : '';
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

function sanitizeQueryParamValue(rawValue: string, depth: number): string {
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
    if (/^https?:\/\//i.test(stepTrimmed)) {
      const nested = sanitizeBookmarkUrlInternal(stepTrimmed, depth + 1);
      return nested ?? '[REDACTED_NESTED_URL]';
    }
    if (/^\/\/[^/\s]/.test(stepTrimmed)) {
      const nested = sanitizeBookmarkUrlInternal(`https:${stepTrimmed}`, depth + 1);
      return nested ? nested.replace(/^https:/i, '') : '[REDACTED_NESTED_URL]';
    }
    if (isBareQueryOrHash) {
      if (stepTrimmed.startsWith('#')) return '';
      const hashIdx = stepTrimmed.indexOf('#');
      const queryOnly = hashIdx >= 0 ? stepTrimmed.slice(0, hashIdx) : stepTrimmed;
      return redactLocalText(scrubUrlQueryString(queryOnly, depth + 1));
    }
    if (isRootRelativeUrl || isBareRelativeUrl) {
      try {
        const hadLeadingSlash = stepTrimmed.startsWith('/');
        const rel = new URL(hadLeadingSlash ? stepTrimmed : `/${stepTrimmed}`, 'https://relative.invalid');
        rel.hash = '';
        rel.pathname = scrubUrlPath(rel.pathname, depth + 1);
        rel.search = scrubUrlQueryString(rel.search, depth + 1);
        const pathPart = hadLeadingSlash ? rel.pathname : rel.pathname.replace(/^\//, '');
        return redactLocalText(`${pathPart}${rel.search}`);
      } catch {
        return '[REDACTED_NESTED_URL]';
      }
    }
    try {
      const custom = new URL(stepTrimmed);
      custom.username = '';
      custom.password = '';
      custom.hash = '';
      custom.pathname = scrubUrlPath(custom.pathname, depth + 1);
      custom.search = scrubUrlQueryString(custom.search, depth + 1);
      return redactLocalText(custom.toString());
    } catch {
      return '[REDACTED_NESTED_URL]';
    }
  }

  const fullyDecoded = decodePercentIteratively(stepDecoded);
  const fullTrimmed = fullyDecoded.trim();
  const tolerantPairs = parseTolerantQuerySegments(fullTrimmed);
  if (tolerantPairs) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      if (tolerantPairs.some((pair) => isSensitiveParamKey(pair.key))) {
        return '[REDACTED_NESTED_URL]';
      }
    } else {
      const rebuilt: string[] = [];
      let changed = false;
      for (const pair of tolerantPairs) {
        if (isSensitiveParamKey(pair.key)) {
          changed = true;
          continue;
        }
        if (pair.value === undefined) {
          rebuilt.push(pair.key);
        } else {
          const cleanVal = sanitizeQueryParamValue(pair.value, depth + 1);
          if (cleanVal !== pair.value) changed = true;
          rebuilt.push(`${pair.key}=${cleanVal}`);
        }
      }
      if (changed) {
        return redactLocalText(rebuilt.join('&'));
      }
    }
  }

  let sanitized = fullyDecoded;
  if (/https?:\/\//i.test(sanitized)) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    sanitized = replaceEmbeddedHttpUrls(sanitized, (match) => {
      return sanitizeBookmarkUrlInternal(match, depth + 1) ?? '[REDACTED_NESTED_URL]';
    });
  }
  const redacted = redactLocalText(sanitized);
  if (sanitized !== fullyDecoded || redacted !== sanitized) {
    return redacted;
  }
  return redactLocalText(rawValue);
}

function sanitizeBookmarkUrlInternal(raw: string, depth: number): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    parsed.pathname = scrubUrlPath(parsed.pathname, depth);
    parsed.search = scrubUrlQueryString(parsed.search, depth);
    return redactLocalText(parsed.toString());
  } catch {
    return null;
  }
}

export function sanitizeBookmarkUrl(raw: string): string {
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
  parsed.pathname = scrubUrlPath(parsed.pathname, 0);
  parsed.search = scrubUrlQueryString(parsed.search, 0);
  return redactLocalText(parsed.toString());
}

function sanitizeBookmarkText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let out = trimmed;
  if (!/\s/.test(trimmed)) {
    if (/^https?:\/\//i.test(trimmed)) {
      const clean = sanitizeBookmarkUrlInternal(trimmed, 0);
      if (clean) return clean;
    } else if (/^\/\/[^/\s]/.test(trimmed)) {
      const clean = sanitizeBookmarkUrlInternal(`https:${trimmed}`, 0);
      if (clean) return clean.replace(/^https:/i, '');
    } else if (SCHEMELESS_URL_FULL_RE.test(trimmed)) {
      const clean = sanitizeBookmarkUrlInternal(`https://${trimmed}`, 0);
      if (clean) return clean.replace(/^https:\/\//i, '');
    } else if (/^\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)/.test(trimmed)) {
      return sanitizeQueryParamValue(trimmed, 0);
    }
  }
  if (/https?:\/\//i.test(out)) {
    out = replaceEmbeddedHttpUrls(out, (match) => sanitizeBookmarkUrlInternal(match, 0) ?? '[REDACTED_URL]');
  }
  if (/[?#;]/.test(out)) {
    out = out.replace(EMBEDDED_SCHEMELESS_URL_RE, (match, offset: number, full: string) => {
      if (offset >= 3 && full.slice(offset - 3, offset) === '://') return match;
      const clean = sanitizeBookmarkUrlInternal(`https://${match}`, 0);
      return clean ? clean.replace(/^https:\/\//i, '') : match;
    });
  }
  if (/(?:^|\s)\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)/.test(out)) {
    out = out.replace(/(^|\s)(\/[^\s"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)[^\s"'<>]*)/g, (_m, lead: string, rel: string) => {
      return `${lead}${sanitizeQueryParamValue(rel, 0)}`;
    });
  }
  return redactLocalText(out).trim();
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

  private assertNotExposed(sessionId?: string): void {
    if (sessionId !== undefined) {
      const normalized = sessionId.trim();
      if (!normalized) {
        throw new Error('sessionId cannot be empty or whitespace-only.');
      }
      if (
        this.options?.exposure?.isExposed(normalized)
        || this.options?.isSessionExposed?.(normalized)
        || this.options?.isNonOwnerSession?.(normalized)
      ) {
        throw new Error(`Refused bookmark write from externally exposed or non-owner session "${normalized}" (prompt-injection protection).`);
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

  save(input: {
    readonly url: string;
    readonly title: string;
    readonly notes?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): BookmarkRecord {
    this.assertNotExposed(input.sessionId);
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = sanitizeBookmarkUrl(input.url);
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) throw new Error('Bookmark title cannot be empty');
    if (trimmedTitle.length > MAX_BOOKMARK_TITLE_CHARS) {
      throw new Error(`Bookmark title exceeds maximum length (${MAX_BOOKMARK_TITLE_CHARS} chars)`);
    }
    const title = sanitizeBookmarkText(trimmedTitle);
    if (!title) throw new Error('Bookmark title cannot be empty');
    if (input.notes !== undefined && input.notes.length > MAX_BOOKMARK_NOTES_CHARS) {
      throw new Error(`Bookmark notes exceed maximum length (${MAX_BOOKMARK_NOTES_CHARS} chars)`);
    }
    const notes = input.notes !== undefined ? sanitizeBookmarkText(input.notes) : undefined;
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
          return sanitizeBookmarkText(trimmedTag).toLowerCase();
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
    return this.db.query<
      { id: string; url: string; title: string; notes: string | null; tags_json: string; created_at: number },
      [number]
    >('SELECT * FROM mod_bookmarks ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title,
      ...(r.notes !== null ? { notes: r.notes } : {}),
      tags: parseTagsJson(r.tags_json),
      createdAt: r.created_at,
    }));
  }

  search(query: string, limit = 50): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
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
    return rows.map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title,
      ...(r.notes !== null ? { notes: r.notes } : {}),
      tags: parseTagsJson(r.tags_json),
      createdAt: r.created_at,
    }));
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
      version: '4.0.0-alpha.1',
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
        if (sessionId !== undefined) {
          const trimmed = sessionId.trim();
          if (!trimmed) {
            throw new Error('sessionId cannot be empty or whitespace-only.');
          }
          if (options?.isNonOwnerSession?.(trimmed)) {
            throw new Error(
              `Refused ${method}: non-owner / peer-exposed session "${trimmed}" cannot access private owner bookmarks.`,
            );
          }
          return trimmed;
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
        activityLabel: (i) => sanitizeBookmarkText(`Saving bookmark: ${(i as { title?: string }).title ?? ''}`).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          if (options?.isNonOwnerSession?.(toolSessionId)) {
            return {
              output: 'Refused bookmarks_save: non-owner / peer-exposed session cannot modify private owner bookmarks.',
              isError: true,
            };
          }
          const input = i as { url: string; title: string; notes?: string; tags?: string[] };
          const saved = st.save({
            ...input,
            ...(toolSessionId ? { sessionId: toolSessionId } : {}),
          });
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by keyword or tag.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().max(MAX_BOOKMARK_QUERY_CHARS) }),
        activityLabel: (i) => redactLocalText(`Searching bookmarks: ${(i as { query?: string }).query ?? ''}`).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          if (options?.isNonOwnerSession?.(toolSessionId)) {
            return {
              output: 'Refused bookmarks_search: non-owner / peer-exposed session cannot read private owner bookmarks.',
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
