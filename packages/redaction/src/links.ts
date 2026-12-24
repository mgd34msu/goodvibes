import { redactLocalText } from './index.ts';

/** What advertisers and mailing tools add to a link to follow the reader; the page is the same without it. */
const TRACKING_KEY_RE = /^(?:utm_\w+|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|yclid|ysclid|twclid|ttclid|li_fat_id|igsh|igshid|mc_cid|mc_eid|_hsenc|_hsmi|__hstc|__hssc|__hsfp|mkt_tok|vero_id|vero_conv|oly_anon_id|oly_enc_id|_openstat|wickedid|rb_clickid|srsltid)$/i;
/** Names of sign-in data, compared with each word of a name: "access_token" is one, "keyword", "author" and "zipcode" are not. */
const SIGN_IN_WORD_RE = /^(?:\w*(?:token|secret|password|passwd|passphrase|passcode|signature|sessionid|sessid|apikey|accesskey|authkey|sharekey|resourcekey|credentials?)|rlkey|pwd|creds?|jwt|bearer|cookie|sig|hmac|otp|authorization|csrf|xsrf)$/;
const SIGN_IN_WORD_PAIRS: ReadonlySet<string> = new Set(['api key', 'access key', 'private key', 'session id', 'session key']);
/** Names used for signing in, but in ordinary links as well: "code=1234", "state=closed", "key=lamp". */
const MAYBE_SIGN_IN_NAMES: ReadonlySet<string> = new Set([
  'code', 'authcode', 'state', 'oauthstate', 'relaystate', 'sessionstate', 'nonce', 'session', 'sid', 'ticket', 'key',
]);
/** Names that are sign-in data only when the value looks like a key: "roomKey", "inviteCode". */
const KEY_NAME_RE = /(?:key|code|state|nonce|session|sid|ticket|auth|sig|pass|cred)$/;
const SIGN_IN_PAGE_WORDS: ReadonlySet<string> = new Set([
  'oauth', 'oauth2', 'oidc', 'saml', 'saml2', 'acs', 'sso', 'auth', 'authorize', 'callback', 'cb', 'login', 'logon', 'signin',
  'verify', 'verification', 'confirm', 'activate', 'reset', 'invite', 'join', 'magic', 'mfa', '2fa', 'otp',
]);
const MAX_URL_DECODE_PASSES = 4;
const MAX_NESTED_URL_DEPTH = 4;
const HTTP_SCHEME_PREFIX_RE = /^https?:(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])/i;
const ANY_SCHEME_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const SCHEME_OR_ROOT_URL_RE = /^(?:(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;])|\/\/[^/\s]|\/[^\r\n"'<>]*(?:[?#]|;[a-zA-Z0-9_.%-]+=)|[a-z][a-z0-9+.-]*:\/\/)/i;
const EMBEDDED_SCHEME_URL_HINT_RE = /(?::\/\/|(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+[^\s"'<>\\/]|[^\s"'<>]*[@?#;]))/i;
const SPECIAL_SCHEME_SCAN_RE = /(?<![a-zA-Z0-9+.-])(?:https?|ftp|wss?):(?:[/\\]+(?=[^\s"'<>\\/])|(?=[^\s"'<>]*[@?#;]))/gi;
const BARE_RELATIVE_NO_SPACE_RE = /^[a-zA-Z0-9._~:/@!$'()*+,;%-]+(?:[?#][^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const BARE_RELATIVE_WITH_SLASH_RE = /^[a-zA-Z0-9._~:@!$'()*+,;% -]+\/[a-zA-Z0-9._~:/@!$'()*+,;% -]*(?:\?[^\r\n"'<>]*=|#[^\r\n"'<>]*|;[a-zA-Z0-9_.%-]+=[^\r\n"'<>]*)$/;
const ENCODED_QUERY_RE = /%(?:25)*3f/i;
const ENCODED_SEMICOLON_RE = /%(?:25)*3b/gi;
const HAS_ENCODED_SEMICOLON_RE = /%(?:25)*3b/i;

/** Takes the tracking parts out of a link and leaves every other character as it was written. */
export function dropLinkTracking(link: string): string {
  const parts = /^([^?#]*)\?([^#]*)(.*)$/s.exec(link);
  if (!parts) return link;
  const [, page = '', query = '', fragment = ''] = parts;
  const pieces = query.split('&');
  const kept = pieces.filter((piece) => !TRACKING_KEY_RE.test(piece.split('=', 1)[0]!));
  if (kept.length === pieces.length) return link;
  return `${page}${kept.length > 0 ? `?${kept.join('&')}` : ''}${fragment}`;
}

/**
 * An http or https link for a model, a log or an event: tracking and sign-in data are taken out,
 * the rest stays as it is written. Null for anything else.
 */
export function redactLink(link: string, secretValues?: readonly string[]): string | null {
  return scrubHttpUrl(dropLinkTracking(link.trim()), 0, secretValues);
}

/** An address from a browser's history or bookmarks as a model may see it, and the site it belongs to. */
export function sanitizeHistoryUrl(
  rawUrl: string,
  secretValues?: readonly string[],
): { readonly url: string; readonly domain: string } | null {
  if (!URL.canParse(rawUrl.trim())) return null;
  // The form browsers store in their history: a page that is also a bookmark is found to be the same one
  const page = new URL(rawUrl.trim());
  const url = redactLink(page.href, secretValues);
  return url === null ? null : { url, domain: page.hostname };
}

/** A page without a title is stored by browsers with its address for one, so titles are cleaned like links. */
export function sanitizeHistoryTitle(
  rawTitle: string | null | undefined,
  fallbackDomain: string,
  secretValues?: readonly string[],
): string {
  const title = rawTitle?.trim() ?? '';
  return redactLinksInText(/\s/.test(title) ? title : dropLinkTracking(title), secretValues) || redactLocalText(fallbackDomain, secretValues);
}

/** Takes the sign-in data out of every link inside a title or a note, and hides what is a secret by itself. */
export function redactLinksInText(text: string, secretValues?: readonly string[]): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  let out = trimmed;
  if (!/\s/.test(trimmed)) {
    const single = tryScrubSingleUrlToken(trimmed, 0, secretValues);
    if (single !== null) return redactLocalText(single, secretValues).trim();
  }
  if (hasEmbeddedSchemeUrl(out)) {
    out = replaceEmbeddedSchemeUrls(out, (match) => scrubEmbeddedUrl(match, 0, secretValues) ?? '[REDACTED_URL]');
  }
  if (/[@?#;/]/.test(out)) {
    out = scrubEmbeddedUrlTokens(out, 0, secretValues);
  }
  if (/[?&;#]/.test(out)) {
    out = scrubSpacePrefixedQueryOrHash(out, 0, secretValues);
  }
  return redactLocalText(out, secretValues).trim();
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

/** The words of a parameter or page name: "X-Amz-Signature", "sessionId" and "sign_in" have several. */
function nameWords(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** How often small letters, capitals and digits take turns: often in a key ("aB3dE5x9Q"), seldom in words ("Chapter-15"). */
function mixture(run: string): number {
  let changes = 0;
  let previous = '';
  for (const char of run) {
    const kind = char >= 'a' && char <= 'z' ? 'a' : char >= 'A' && char <= 'Z' ? 'A' : char >= '0' && char <= '9' ? '0' : '';
    if (kind && previous && kind !== previous) changes += 1;
    previous = kind;
  }
  return changes / (run.length - 1);
}

/** Long runs of letters and digits and mixed ones are made by a machine: nothing a person reads in a link. */
function looksRandom(value: string): boolean {
  return /[a-z0-9]{16}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(value)
    || (value.match(/[\w-]{10,}/g) ?? []).some((run) => mixture(run) > 0.25);
}

/** Whether a path ends on a page that signs in or receives the answer of one: "/oauth/callback", "/login". */
function isSignInPath(path: string): boolean {
  const last = decodePercentIteratively(path).split(/[?#;]/, 1)[0]!.split('/').filter(Boolean).at(-1) ?? '';
  const words = nameWords(last);
  return words.some((word, i) => SIGN_IN_PAGE_WORDS.has(word) || (word === 'sign' && words[i + 1] === 'in'));
}

function isSignInParam(
  rawKey: string,
  value: string,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): boolean {
  const key = decodePercentIteratively(rawKey.trim());
  if (redactLocalText(key, extraSecrets) !== key) return true;
  const words = nameWords(key);
  if (words.some((word, i) => SIGN_IN_WORD_RE.test(word) || SIGN_IN_WORD_PAIRS.has(`${word} ${words[i + 1] ?? ''}`))) return true;
  const name = words.join('');
  if (name === 'pass' || name === 'auth' || (name === 'pin' && /^\d{4,8}$/.test(value))) return true;
  return (onSignInPage && MAYBE_SIGN_IN_NAMES.has(name)) || (KEY_NAME_RE.test(name) && looksRandom(value));
}

function scrubMatrixParamsInSegment(
  rawSegment: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): string {
  const normalized = HAS_ENCODED_SEMICOLON_RE.test(rawSegment)
    ? rawSegment.replace(ENCODED_SEMICOLON_RE, ';')
    : rawSegment;
  if (!normalized.includes(';')) return rawSegment;
  const parts = normalized.split(';');
  if (!parts.slice(1).some((p) => decodePercentIteratively(p).includes('='))) return rawSegment;
  const kept: string[] = [parts[0] ?? ''];
  let changed = false;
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
      if (isSignInParam(key, val, onSignInPage, extraSecrets)) {
        changed = true;
        continue;
      }
      if (depth >= MAX_NESTED_URL_DEPTH) {
        changed = true;
        kept.push(`${key}=[REDACTED_NESTED_URL]`);
        continue;
      }
      const cleanVal = sanitizeQueryParamValue(val, depth + 1, onSignInPage, extraSecrets);
      if (cleanVal === val) {
        kept.push(part);
      } else {
        changed = true;
        kept.push(`${key}=${/[/?#;]/.test(cleanVal) ? encodeURIComponent(cleanVal) : cleanVal}`);
      }
    } else {
      const decoded = decodePercentIteratively(part);
      const redacted = redactLocalText(decoded, extraSecrets);
      changed ||= redacted !== decoded;
      kept.push(redacted !== decoded ? redacted : part);
    }
  }
  return changed ? kept.join(';') : rawSegment;
}

function scrubEncodedQueryInSegment(
  rawSegment: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): string {
  const qMatch = ENCODED_QUERY_RE.exec(rawSegment);
  if (!qMatch || qMatch.index === undefined) return rawSegment;
  const prefix = rawSegment.slice(0, qMatch.index);
  const rawQueryPart = rawSegment.slice(qMatch.index);
  const decodedQuery = decodePercentIteratively(rawQueryPart);
  if (!decodedQuery.startsWith('?') || !decodedQuery.includes('=')) return rawSegment;
  if (depth >= MAX_NESTED_URL_DEPTH) return `${prefix}[REDACTED_NESTED_URL]`;
  const cleanQuery = scrubUrlQueryString(decodedQuery, depth + 1, onSignInPage, extraSecrets);
  if (cleanQuery === decodedQuery) return rawSegment;
  return cleanQuery ? `${prefix}${encodeURIComponent(cleanQuery)}` : prefix;
}

/**
 * The part after '#' says which section or which page of an app to open, so it stays;
 * only sign-in data ("#access_token=…") and the key of a shared file ("#kY3…") are taken out.
 */
function scrubFragment(
  rawFragment: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): string {
  if (!rawFragment) return rawFragment;
  const withoutKeys = rawFragment.replace(/[\w-]{16,}/g, (run) =>
    (/(?:[a-z][^a-z]*){3}/.test(run) && /(?:[A-Z][^A-Z]*){3}/.test(run) && mixture(run) > 0.3 ? '[REDACTED]' : run));
  const decoded = decodePercentIteratively(withoutKeys);
  const fragment = !/[?=]/.test(withoutKeys) && /[?=]/.test(decoded) ? decoded : withoutKeys;
  // "/projects/42?tab=open" has a path and a query, "access_token=…&x=1" and "/access_token=…" a query without the '?'
  const queryIdx = fragment.indexOf('?');
  const eqIdx = fragment.indexOf('=');
  const nameIdx = fragment.lastIndexOf('/', eqIdx) + 1;
  const pathEnd = queryIdx >= 0
    ? queryIdx
    : eqIdx < 0 || fragment.slice(nameIdx, eqIdx).includes(';') ? fragment.length : nameIdx;
  const path = fragment.slice(0, pathEnd);
  const query = fragment.slice(queryIdx >= 0 ? pathEnd + 1 : pathEnd);
  const cleanPath = scrubUrlPath(path, depth, extraSecrets);
  const cleanQuery = scrubQueryPieces(query, depth, onSignInPage || isSignInPath(path), extraSecrets);
  if (cleanPath === path && cleanQuery === query) return withoutKeys;
  return `${cleanPath}${queryIdx >= 0 && cleanQuery ? '?' : ''}${cleanQuery}`;
}

function scrubUrlPath(
  pathname: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  const onSignInPage = isSignInPath(pathname);
  let workingPathname = pathname;
  if (hasEmbeddedSchemeUrl(workingPathname)) {
    workingPathname = replaceEmbeddedSchemeUrls(workingPathname, (match) => {
      if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
      return scrubEmbeddedUrl(match, depth + 1, extraSecrets) ?? '[REDACTED_NESTED_URL]';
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
        const clean = sanitizeQueryParamValue(segment, depth + 1, false, extraSecrets);
        scrubbedSegments.push(clean === segment ? segment : encodeURIComponent(clean));
      }
      continue;
    }

    // An encoded '#' belongs to the path ("/tagged/c%23"). What stands before and after it is looked at apart.
    const [beforeHash = '', ...afterHashes] = segment.split(/(%(?:25)*23|#)/);
    let clean = beforeHash && scrubPathSegment(beforeHash, depth, onSignInPage, extraSecrets);
    for (let k = 0; k + 1 < afterHashes.length; k += 2) {
      const after = afterHashes[k + 1]!;
      const cleanAfter = scrubFragment(after, depth, onSignInPage, extraSecrets);
      if (cleanAfter || !after) clean += `${afterHashes[k]!}${cleanAfter === after ? after : encodeURIComponent(cleanAfter)}`;
    }
    scrubbedSegments.push(clean);
  }
  return scrubbedSegments.join('/');
}

function scrubPathSegment(
  segment: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): string {
  const decodedRaw = decodePercentIteratively(segment);
  const qIdx = decodedRaw.indexOf('?');
  const semiIdx = decodedRaw.indexOf(';');
  const hasMatrixBeforeQuery = semiIdx >= 0 && (qIdx === -1 || semiIdx < qIdx);
  if (!hasMatrixBeforeQuery && qIdx >= 0 && decodedRaw.includes('=')) {
    if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
    const clean = sanitizeQueryParamValue(segment, depth + 1, false, extraSecrets);
    return clean === segment ? segment : encodeURIComponent(clean);
  }

  const matrixScrubbed = scrubMatrixParamsInSegment(segment, depth, onSignInPage, extraSecrets);
  const decodedAfterMatrix = decodePercentIteratively(matrixScrubbed);
  const finalSeg = decodedAfterMatrix.includes('?') && decodedAfterMatrix.includes('=')
    ? scrubEncodedQueryInSegment(matrixScrubbed, depth, onSignInPage, extraSecrets)
    : matrixScrubbed;
  const decoded = decodePercentIteratively(finalSeg);
  if (decoded.includes('@')) {
    const scrubbedAuth = tryScrubSingleUrlToken(decoded.trim(), depth + 1, extraSecrets);
    if (scrubbedAuth !== null) return scrubbedAuth === decoded.trim() ? finalSeg : scrubbedAuth;
  }
  const redacted = redactLocalText(decoded, extraSecrets);
  return redacted !== decoded ? redacted : redactLocalText(finalSeg, extraSecrets);
}

function scrubUrlQueryString(
  rawSearch: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
): string {
  const cleaned = scrubQueryPieces(rawSearch.replace(/^\?/, ''), depth, onSignInPage, extraSecrets);
  return cleaned ? `?${cleaned}` : '';
}

function decodeQueryPart(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

/**
 * Takes sign-in data out of "a=1&b=2" and leaves every other part exactly as it is written.
 * `inText` is for a query inside a title or a note: what changes there is not percent-encoded.
 */
function scrubQueryPieces(
  query: string,
  depth: number,
  onSignInPage: boolean,
  extraSecrets?: readonly string[],
  inText = false,
): string {
  if (!query) return '';
  const pieces = query.split('&').flatMap((part) => {
    const bySemicolon = part.split(';');
    const texts = bySemicolon.slice(1).some((p) => p.includes('=')) ? bySemicolon : [part];
    return texts.map((text, i) => {
      const eqIdx = text.indexOf('=');
      const rawKey = eqIdx < 0 ? '' : text.slice(0, eqIdx);
      // Without a name, or with an address for one, the whole piece is the value: "?https://…"
      const isPair = eqIdx >= 0 && !/^[a-z][a-z0-9+.-]*:|[@?#]/i.test(decodePercentIteratively(rawKey));
      return {
        separator: i > 0 ? ';' : '&',
        text,
        rawKey: isPair ? rawKey : '',
        value: decodeQueryPart(isPair ? text.slice(eqIdx + 1) : text),
        isPair,
      };
    });
  });
  const names = new Map(pieces.filter((p) => p.isPair).map((p) => [nameWords(decodeQueryPart(p.rawKey)).join(''), p.value]));
  const isSignInAnswer = (names.get('code')?.length ?? 0) >= 10
    && ['state', 'session', 'sessionstate', 'sid', 'nonce', 'iss', 'scope'].some((name) => names.has(name));
  let out = '';
  let dropped = false;
  for (const { separator, text, rawKey, value, isPair } of pieces) {
    if (!text) continue;
    if (isPair && isSignInParam(rawKey, value, onSignInPage || isSignInAnswer, extraSecrets)) {
      dropped = true;
      continue;
    }
    const clean = inText && isPair && depth >= MAX_NESTED_URL_DEPTH
      ? '[REDACTED_NESTED_URL]'
      : sanitizeQueryParamValue(value, inText ? depth + 1 : depth, onSignInPage, extraSecrets);
    let kept = text;
    if (clean !== value) {
      dropped = true;
      kept = `${isPair ? `${rawKey}=` : ''}${inText ? clean : encodeQueryValue(clean)}`;
    }
    if (kept) out += out ? `${separator}${kept}` : kept;
  }
  return dropped ? out : query;
}

function encodeQueryValue(value: string): string {
  return new URLSearchParams([['', value]]).toString().slice(1)
    .replace(/%5[Bb](REDACTED(?:_[A-Z0-9]+)*)%5[Dd]/g, '[$1]');
}

/** Sign-in data that follows text with spaces in it: "my page?code=…", "note &token=…", "docs#access_token=…". */
function scrubSpacePrefixedQueryOrHash(
  text: string,
  depth: number,
  extraSecrets?: readonly string[],
): string {
  const parts: string[] = [];
  const sections = text.split('#');
  for (const [i, part] of sections.entries()) {
    const queryAt = i > 0 && /^[a-zA-Z0-9_.%-]{1,128}=/.test(part)
      ? 0
      : /\?(?=[^?]*=)|[&;](?=[a-zA-Z0-9_.%-]{1,128}=)/.exec(part)?.index ?? -1;
    if (queryAt < 0) {
      parts.push(part);
      continue;
    }
    const mark = queryAt === 0 && /^[a-zA-Z0-9_.%-]/.test(part) ? '' : part.charAt(queryAt);
    const before = part.slice(0, queryAt);
    const query = part.slice(queryAt + mark.length);
    if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
    const cleaned = scrubQueryPieces(query, depth, isSignInPath(before), extraSecrets, true);
    parts.push(cleaned ? `${before}${mark}${cleaned}` : before);
  }
  // A '#' with nothing left behind it goes too, unless the text had it that way ("C#")
  return parts.filter((part, i) => i === 0 || part || !sections[i]).join('#');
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

/** `onSignInPage` is about the page the value stands on: a value that is only "?code=…" leads back to it. */
function sanitizeQueryParamValue(
  rawValue: string,
  depth: number,
  onSignInPage: boolean,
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
    // What needs no change is given back as it was written, not in the form URL would write it
    const asWritten = (clean: string): string => (clean === stepTrimmed ? rawValue : clean);
    if (HTTP_SCHEME_PREFIX_RE.test(stepTrimmed)) {
      return asWritten(scrubHttpUrl(stepTrimmed, depth + 1, extraSecrets) ?? '[REDACTED_NESTED_URL]');
    }
    if (/^\/\/[^/\s]/.test(stepTrimmed)) {
      const nested = scrubHttpUrl(`https:${stepTrimmed}`, depth + 1, extraSecrets);
      return asWritten(nested ? nested.replace(/^https:/i, '') : '[REDACTED_NESTED_URL]');
    }
    if (isBareQueryOrHash) {
      const hashIdx = stepTrimmed.indexOf('#');
      const query = hashIdx >= 0 ? stepTrimmed.slice(0, hashIdx) : stepTrimmed;
      const fragment = hashIdx >= 0 ? stepTrimmed.slice(hashIdx + 1) : '';
      const cleanFragment = scrubFragment(fragment, depth + 1, onSignInPage, extraSecrets);
      return asWritten(redactLocalText([
        query.length > 1 ? scrubUrlQueryString(query, depth + 1, onSignInPage, extraSecrets) : query,
        hashIdx >= 0 && (cleanFragment || !fragment) ? `#${cleanFragment}` : '',
      ].join(''), extraSecrets));
    }
    if (isRootRelativeUrl || isBareRelativeUrl) {
      try {
        const hadLeadingSlash = stepTrimmed.startsWith('/');
        const rel = new URL(hadLeadingSlash ? stepTrimmed : `/${stepTrimmed}`, 'https://relative.invalid');
        const before = rel.toString();
        const clean = scrubParsedUrl(rel, depth + 1, extraSecrets);
        if (clean === before) return rawValue;
        return clean.slice(rel.origin.length + (hadLeadingSlash ? 0 : 1));
      } catch {
        return '[REDACTED_NESTED_URL]';
      }
    }
    try {
      const custom = new URL(stepTrimmed);
      const before = custom.toString();
      if (!scrubCustomSchemeHost(custom, depth, extraSecrets)) {
        return '[REDACTED_NESTED_URL]';
      }
      const clean = scrubParsedUrl(custom, depth + 1, extraSecrets);
      return clean === before ? rawValue : clean;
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
      if (tolerantPairs.some((pair) => pair.value !== undefined)) {
        return '[REDACTED_NESTED_URL]';
      }
    } else {
      const clean = scrubQueryPieces(fullTrimmed, depth, onSignInPage, extraSecrets, true);
      if (clean !== fullTrimmed) return redactLocalText(clean, extraSecrets);
    }
  }

  let sanitized = fullyDecoded;
  if (hasEmbeddedSchemeUrl(sanitized)) {
    if (depth >= MAX_NESTED_URL_DEPTH) {
      return '[REDACTED_NESTED_URL]';
    }
    sanitized = replaceEmbeddedSchemeUrls(sanitized, (match) =>
      scrubEmbeddedUrl(match, depth + 1, extraSecrets) ?? '[REDACTED_NESTED_URL]');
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

function scrubAnySchemeUrl(
  raw: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
  const trimmed = raw.trim();
  if (HTTP_SCHEME_PREFIX_RE.test(trimmed)) {
    return scrubHttpUrl(trimmed, depth, extraSecrets);
  }
  if (!ANY_SCHEME_PREFIX_RE.test(trimmed)) return null;
  try {
    const custom = new URL(trimmed);
    const before = custom.toString();
    if (!scrubCustomSchemeHost(custom, depth, extraSecrets)) {
      return '[REDACTED_NESTED_URL]';
    }
    const clean = scrubParsedUrl(custom, depth, extraSecrets);
    return clean === before ? trimmed : clean;
  } catch {
    return null;
  }
}

/** An address found inside a longer text; one that can't be read as it stands is tried again decoded. */
function scrubEmbeddedUrl(match: string, depth: number, extraSecrets?: readonly string[]): string | null {
  const clean = scrubAnySchemeUrl(match, depth, extraSecrets);
  if (clean !== null) return clean;
  const decoded = decodePercentIteratively(match);
  return decoded !== match ? scrubAnySchemeUrl(decoded, depth, extraSecrets) : null;
}

function tryScrubSingleUrlToken(
  token: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  if (!token) return null;
  if (ANY_SCHEME_PREFIX_RE.test(token)) {
    if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
    return scrubAnySchemeUrl(token, depth, extraSecrets) ?? '[REDACTED_URL]';
  }
  if (token.startsWith('//') && token.length > 2 && token[2] !== '/') {
    if (token.includes('@') || /\?[^?\s]/.test(token) || token.includes('#') || /;[a-zA-Z0-9_.%-]+=/.test(token)) {
      if (depth >= MAX_NESTED_URL_DEPTH) return '[REDACTED_NESTED_URL]';
      const clean = scrubHttpUrl(`https:${token}`, depth, extraSecrets);
      return clean ? clean.replace(/^https:/i, '') : null;
    }
    return null;
  }
  if (token.startsWith('/') && !token.startsWith('//')) {
    if (/[?#]|;[a-zA-Z0-9_.%-]+=/.test(token)) {
      return sanitizeQueryParamValue(token, depth, false, extraSecrets);
    }
    return null;
  }
  if (token.startsWith('?') && token.includes('=')) {
    const clean = scrubSpacePrefixedQueryOrHash(token, depth, extraSecrets);
    return clean === token ? null : clean;
  }
  if (token.startsWith('#')) {
    const clean = scrubFragment(token.slice(1), depth, false, extraSecrets);
    return clean === token.slice(1) ? null : clean && `#${clean}`;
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
  const clean = scrubHttpUrl(`https://${token}`, depth, extraSecrets);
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

function scrubHttpUrl(
  raw: string,
  depth: number,
  extraSecrets?: readonly string[],
): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const before = parsed.toString();
    const clean = scrubParsedUrl(parsed, depth, extraSecrets);
    return clean === before ? raw.trim() : clean;
  } catch {
    return null;
  }
}

/** Takes sign-in data out of every part of an address and leaves the rest as it is. */
function scrubParsedUrl(url: URL, depth: number, extraSecrets?: readonly string[]): string {
  const isWeb = url.protocol === 'http:' || url.protocol === 'https:';
  // In "myapp://callback?code=…" the page is what stands in the place of the host
  const onSignInPage = isSignInPath(isWeb ? url.pathname : `${url.host}${url.pathname}`);
  const { pathname, search, hash } = url;
  url.username = '';
  url.password = '';
  const cleanPath = scrubUrlPath(pathname, depth, extraSecrets);
  if (cleanPath !== pathname) url.pathname = cleanPath;
  const cleanSearch = scrubUrlQueryString(search, depth, onSignInPage, extraSecrets);
  if (cleanSearch !== search) url.search = cleanSearch;
  const cleanHash = scrubFragment(hash.slice(1), depth, onSignInPage, extraSecrets);
  if (cleanHash !== hash.slice(1)) url.hash = cleanHash;
  return redactLocalText(url.toString(), extraSecrets);
}
