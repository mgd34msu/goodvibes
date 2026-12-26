import { notEncrypted, partHasLineBreak, partsNotRead } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  boundedPieces,
  freeMemory,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  requestUntilSilent,
  resolveSafeServiceDestination,
  TooLargeError,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { FilesTakenOut } from './ics-files.ts';
import { inMegabytes, MAX_CALENDAR_BYTES } from './ics-parts.ts';
import { createIcsTimeReader } from './ics-times.ts';
import { asSyncError, movedAway, refusedChange, refusedSync, whyRequestFailed, type CalendarSyncError } from './sync-errors.ts';

/**
 * Full CalDAV gateway (RFC 4791 / WebDAV RFC 4918) lifted from v3 `platform/calendar/caldav.ts`:
 * - `PROPFIND` calendar collection discovery
 * - `REPORT calendar-query` time-range sync handing over ICS text + ETags + hrefs as they arrive, and `calendar-multiget` for what did not
 * - `PUT` upsert with optional `If-Match` ETag optimistic concurrency
 * - `DELETE` with optional `If-Match`
 * - `rsvpCaldavEvent`: updates matching `ATTENDEE` `PARTSTAT` inside the remote VEVENT and `PUT`s back
 */

export interface CaldavConfig {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CaldavCollection {
  readonly href: string;
  readonly displayName: string;
}

export interface CaldavResource {
  readonly href: string;
  readonly etag?: string | undefined;
  readonly icsData: string;
}

const UNRESOLVED_CALDAV_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function assertResolvedCaldavCredential(value: string, part: 'username' | 'password'): void {
  if (/[\r\n\0]/.test(value)) throw new Error(partHasLineBreak(part));
  if (UNRESOLVED_CALDAV_SECRET_REF_RE.test(value.trim())) throw new Error(partsNotRead('this calendar', [part]));
}

function sanitizeHttpHeaderValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\r\n\0]+/g, '').trim();
  return cleaned || undefined;
}

function authHeaders(cfg: CaldavConfig, extra?: Record<string, string>): Record<string, string> {
  assertResolvedCaldavCredential(cfg.username, 'username');
  assertResolvedCaldavCredential(cfg.password, 'password');
  const basic = Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64');
  return {
    authorization: `Basic ${basic}`,
    ...extra,
  };
}

function unescapeXml(raw: string): string {
  return raw.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      }
      switch (named) {
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos': return "'";
        case 'amp': return '&';
        default: return match;
      }
    },
  );
}

/**
 * Find the closing `>` of an XML tag starting at `ltPos`, respecting single/double quoted attribute values.
 * Returns -1 if unclosed.
 */
function findXmlTagEnd(xml: string, ltPos: number): number {
  let quote: string | null = null;
  for (let i = ltPos + 1; i < xml.length; i += 1) {
    const ch = xml[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * Scan XML linearly while skipping `<![CDATA[...]]>`, `<!--...-->`, `<?...?>`, and `<!...>` declarations.
 * Invokes `onTag` for every real XML element tag outside CDATA/comments.
 * Stops cleanly (fail-closed) on unclosed CDATA/comment/PI/tag constructs, and gives where, to go on from there when more arrives.
 */
function scanXmlTags(
  xml: string,
  onTag: (tag: {
    readonly start: number;
    readonly end: number;
    readonly localNameLower: string;
    readonly isClosing: boolean;
    readonly isSelfClosing: boolean;
  }) => boolean | void,
  from = 0,
): number {
  let pos = from;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt === -1) return len;
    if (xml.startsWith('<![CDATA[', lt)) {
      const cdataEnd = xml.indexOf(']]>', lt + 9);
      if (cdataEnd === -1) return lt;
      pos = cdataEnd + 3;
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      const commentEnd = xml.indexOf('-->', lt + 4);
      if (commentEnd === -1) return lt;
      pos = commentEnd + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const piEnd = xml.indexOf('?>', lt + 2);
      if (piEnd === -1) return lt;
      pos = piEnd + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const declEnd = findXmlTagEnd(xml, lt);
      if (declEnd === -1) return lt;
      pos = declEnd + 1;
      continue;
    }
    const tagEnd = findXmlTagEnd(xml, lt);
    if (tagEnd === -1) return lt;
    const isClosing = xml[lt + 1] === '/';
    const nameStart = isClosing ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < tagEnd) {
      const code = xml.charCodeAt(nameEnd);
      const isNameChar =
        (code >= 0x41 && code <= 0x5a) // A-Z
        || (code >= 0x61 && code <= 0x7a) // a-z
        || (code >= 0x30 && code <= 0x39) // 0-9
        || code === 0x5f // _
        || code === 0x2d // -
        || code === 0x2e // .
        || code === 0x3a; // :
      if (!isNameChar) break;
      nameEnd += 1;
    }
    if (nameEnd > nameStart) {
      const rawName = xml.slice(nameStart, nameEnd);
      const colonIdx = rawName.lastIndexOf(':');
      const localNameLower = (colonIdx === -1 ? rawName : rawName.slice(colonIdx + 1)).toLowerCase();
      let isSelfClosing = false;
      if (!isClosing) {
        let p = tagEnd - 1;
        while (p >= nameEnd && (xml[p] === ' ' || xml[p] === '\t' || xml[p] === '\r' || xml[p] === '\n')) {
          p -= 1;
        }
        isSelfClosing = p >= nameEnd && xml[p] === '/';
      }
      const stop = onTag({ start: lt, end: tagEnd, localNameLower, isClosing, isSelfClosing });
      if (stop === true) return tagEnd + 1;
    }
    pos = tagEnd + 1;
  }
  return pos;
}

function extractXmlElements(xml: string, localTag: string, maxCount = Number.POSITIVE_INFINITY): string[] {
  const target = localTag.toLowerCase();
  const out: string[] = [];
  let depth = 0;
  let contentStart = -1;
  scanXmlTags(xml, (tag) => {
    if (tag.localNameLower !== target) return;
    if (!tag.isClosing && !tag.isSelfClosing) {
      if (depth === 0) contentStart = tag.end + 1;
      depth += 1;
    } else if (tag.isClosing && depth > 0) {
      depth -= 1;
      if (depth === 0 && contentStart !== -1) {
        out.push(xml.slice(contentStart, tag.start));
        contentStart = -1;
        if (out.length >= maxCount) return true;
      }
    }
  });
  return out;
}

function hasXmlElement(xml: string, localTag: string): boolean {
  const target = localTag.toLowerCase();
  let found = false;
  scanXmlTags(xml, (tag) => {
    if (!tag.isClosing && tag.localNameLower === target) {
      found = true;
      return true;
    }
  });
  return found;
}

function decodeXmlContent(raw: string): string {
  const parts: string[] = [];
  let pos = 0;
  const len = raw.length;
  while (pos < len) {
    const cdataIdx = raw.indexOf('<![CDATA[', pos);
    const commentIdx = raw.indexOf('<!--', pos);
    let nextSpecial = -1;
    let kind: 'cdata' | 'comment' | null = null;
    if (cdataIdx !== -1 && (commentIdx === -1 || cdataIdx < commentIdx)) {
      nextSpecial = cdataIdx;
      kind = 'cdata';
    } else if (commentIdx !== -1) {
      nextSpecial = commentIdx;
      kind = 'comment';
    }
    if (nextSpecial === -1) {
      parts.push(unescapeXml(raw.slice(pos)));
      break;
    }
    if (nextSpecial > pos) {
      parts.push(unescapeXml(raw.slice(pos, nextSpecial)));
    }
    if (kind === 'cdata') {
      const cdataEnd = raw.indexOf(']]>', nextSpecial + 9);
      if (cdataEnd === -1) {
        parts.push(raw.slice(nextSpecial + 9));
        break;
      }
      parts.push(raw.slice(nextSpecial + 9, cdataEnd));
      pos = cdataEnd + 3;
    } else {
      const commentEnd = raw.indexOf('-->', nextSpecial + 4);
      if (commentEnd === -1) break;
      pos = commentEnd + 3;
    }
  }
  return parts.join('');
}

function extractXmlTag(block: string, localTag: string): string | undefined {
  const first = extractXmlElements(block, localTag, 1)[0];
  if (first === undefined) return undefined;
  return decodeXmlContent(first).trim();
}

/** Only an answer that never stops is longer. */
const MAX_ANSWER_BYTES = 4 * 1024 ** 3;

/**
 * The `response` elements of a multistatus answer, each as soon as it has arrived, so that none of the others has to be kept.
 * The files in the events are left out: nothing here reads them.
 */
class ArrivingAnswer {
  /** Whether it is such an answer at all. */
  hasBegun = false;
  /** Whether it came to its proper end. */
  hasEnded = false;
  /** Why the rest of it never came. */
  problem: unknown;
  private text = '';
  /** How far `text` is read. */
  private at = 0;
  private depth = 0;

  constructor(private readonly resp: Response) {}

  async *responses(): AsyncGenerator<readonly string[], void, undefined> {
    const files = new FilesTakenOut('dropped');
    const decoder = new TextDecoder();
    try {
      for await (const bytes of boundedPieces(this.resp, MAX_ANSWER_BYTES, 'The answer of the CalDAV server')) {
        yield this.take(files.take(decoder.decode(bytes, { stream: true })));
      }
      yield this.take(files.take(decoder.decode()) + files.end());
    } catch (err) {
      this.problem = err;
    } finally {
      await this.resp.body?.cancel().catch(() => {});
    }
  }

  private take(piece: string): readonly string[] {
    const text = this.text + piece;
    const whole: string[] = [];
    let from = 0;
    this.at = scanXmlTags(text, ({ start, end, localNameLower, isClosing, isSelfClosing }) => {
      if (localNameLower === 'multistatus') {
        this.hasBegun = true;
        this.hasEnded ||= isClosing || isSelfClosing;
      }
      if (localNameLower !== 'response' || isSelfClosing) return;
      if (!isClosing) {
        if (this.depth === 0) from = end + 1;
        this.depth += 1;
      } else if (this.depth > 0) {
        this.depth -= 1;
        if (this.depth === 0) whole.push(text.slice(from, start));
      }
    }, this.at);
    const rest = this.depth > 0 ? from : this.at;
    this.text = text.slice(rest);
    this.at -= rest;
    // One event takes more than a whole calendar may, even without its files.
    if (this.text.length > MAX_CALENDAR_BYTES) throw new Error(`It has more than ${inMegabytes(MAX_CALENDAR_BYTES)} of text.`);
    return whole;
  }
}

export function assertSafeCaldavBaseUrl(
  rawUrl: string,
  options?: { readonly rejectPublicHttpHostname?: boolean | undefined },
): string {
  const typed = URL.canParse(rawUrl.trim()) ? new URL(rawUrl.trim()) : undefined;
  if (!typed || !/^https?:$/.test(typed.protocol) || typed.search || typed.hash) {
    throw new Error('That is no address of a CalDAV server. Write it like https://example.com/dav/.');
  }
  const { username, password } = typed;
  if (username || password) throw new Error("The address of a CalDAV server can't have a user name or password in it. Enter them on their own.");
  const normalized = assertSafeServiceBaseUrl(rawUrl, 'CalDAV URL', { preserveTrailingSlash: true });
  const parsed = new URL(normalized);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    const isPublicHost = !isRestrictedHost(host) || isCloudMetadataHost(host);
    if ((isIpLiteral || options?.rejectPublicHttpHostname) && isPublicHost) throw new Error(notEncrypted('CALDAV_PASSWORD', host));
  }
  return normalized;
}

async function resolveCaldavDestination(
  rawUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  // Always enforce synchronous metadata/scheme/credential validation even when fetchImpl is injected
  const normalized = assertSafeCaldavBaseUrl(rawUrl);
  const dest: ResolvedDestination = (fetchImpl === fetch || dnsLookupFn)
    ? await resolveSafeServiceDestination(normalized, 'CalDAV URL', {
        preserveTrailingSlash: true,
        ...(dnsLookupFn ? { dnsLookupFn } : {}),
      })
    : { url: new URL(normalized), addresses: [] };
  if (dest.url.protocol === 'http:') {
    const isPrivateTarget = dest.addresses.length > 0
      ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
      : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
    if (!isPrivateTarget) throw new Error(notEncrypted('CALDAV_PASSWORD', dest.url.hostname));
  }
  return dest;
}

const LARGE_BODY_CHARS = 64 * 1024;

async function caldavRequest(
  dest: ResolvedDestination,
  fetchImpl: typeof fetch,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string | undefined;
  },
  { password, signal: stop }: Pick<CaldavConfig, 'password' | 'signal'>,
): Promise<Response> {
  const { method, headers, body } = init;
  // How much of an event with files has gone out does not show, so it may take as long as the connection stands.
  const isOpenEnded = (body?.length ?? 0) > LARGE_BODY_CHARS;
  const ask = async (signal: AbortSignal | undefined): Promise<Response> => {
    const request = { method, headers, ...(body !== undefined ? { body } : {}), ...(signal ? { signal } : {}) };
    if (fetchImpl !== fetch || dest.addresses.length === 0) return fetchImpl(dest.url.toString(), { ...request, redirect: 'error' });
    // The ETag of a single event can be another one when it comes compressed, and would not fit any more when it is changed.
    const isPacked = method === 'REPORT' || method === 'PROPFIND';
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { ...request, isPacked, isOpenEnded });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw movedAway('The CalDAV server', resp, 'Connect this calendar with the address it has now.', dest.url);
    }
    return resp;
  };
  try {
    return await (isOpenEnded ? ask(stop) : requestUntilSilent('The CalDAV server', ask, stop));
  } catch (err) {
    throw asSyncError(err, redactKnownValues(whyRequestFailed(err, method), [password]));
  }
}

/**
 * H-19: Validate a CalDAV discovery `<d:href>` returned by PROPFIND against the discovery
 * base URL's origin and safe SSRF destination constraints, rejecting cross-origin URLs,
 * embedded credentials, query/fragment, non-HTTP(S) schemes, and path-traversal segments.
 */
function validateDiscoveredCaldavHref(baseUrl: URL, rawHref: string): URL | null {
  const trimmed = rawHref.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed)) return null;
  let candidate: URL;
  try {
    candidate = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return null;
  if (candidate.origin !== baseUrl.origin) return null;
  if (candidate.username || candidate.password) return null;
  if (candidate.search || candidate.hash) return null;
  // Reject raw `..`/`.` traversal segments before or after percent-decoding
  for (const seg of trimmed.split('?')[0]!.split('#')[0]!.split('/')) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') return null;
  }
  for (const seg of candidate.pathname.split('/')) {
    if (!seg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || /[\x00-\x1f\x7f]/.test(decoded)) {
      return null;
    }
  }
  try {
    assertSafeServiceBaseUrl(candidate.toString(), 'CalDAV collection URL', { preserveTrailingSlash: true });
  } catch {
    return null;
  }
  return candidate;
}

export async function discoverCaldavCalendars(cfg: CaldavConfig): Promise<CaldavCollection[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveCaldavDestination(cfg.baseUrl, fetchImpl, cfg.dnsLookupFn);
  const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`;

  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'PROPFIND',
    headers: authHeaders(cfg, { depth: '1', 'content-type': 'application/xml; charset=utf-8' }),
    body,
  }, cfg);
  if (!resp.ok && resp.status !== 207) {
    await resp.body?.cancel().catch(() => {});
    throw refusedSync('The CalDAV server', resp.status, CHECK_SIGN_IN);
  }
  const answer = new ArrivingAnswer(resp);
  const out: CaldavCollection[] = [];
  for await (const blocks of answer.responses()) {
    for (const block of blocks) {
      if (!hasXmlElement(block, 'calendar')) continue;
      const rawHref = extractXmlTag(block, 'href');
      if (!rawHref) continue;
      const validated = validateDiscoveredCaldavHref(dest.url, rawHref);
      if (!validated) continue;
      out.push({ href: validated.pathname, displayName: extractXmlTag(block, 'displayname') || validated.pathname });
    }
  }
  if (answer.problem !== undefined) throw answer.problem;
  return out;
}

const CHECK_SIGN_IN = 'Connect this calendar again with the right address, user name and password.';

/**
 * What the server says about the state of the whole calendar: it is another one as soon as anything in it has changed.
 * `null` when the server has no such thing, or does not answer the question.
 */
export async function caldavCalendarMark(cfg: CaldavConfig): Promise<string | null> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveCaldavDestination(cfg.baseUrl, fetchImpl, cfg.dnsLookupFn);
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'PROPFIND',
    headers: authHeaders(cfg, { depth: '0', 'content-type': 'application/xml; charset=utf-8' }),
    body: `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">
  <d:prop>
    <d:sync-token/>
    <cs:getctag/>
  </d:prop>
</d:propfind>`,
  }, cfg);
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    if (resp.status === 401) throw refusedSync('The CalDAV server', resp.status, CHECK_SIGN_IN);
    return null;
  }
  const { text: xml, truncated } = await readBoundedTextStream(resp, 64 * 1024);
  if (truncated) return null;
  const marks = extractXmlElements(xml, 'response', 1).flatMap((block) => ['sync-token', 'getctag'].map((name) => extractXmlTag(block, name)?.trim() ?? ''));
  return marks.some(Boolean) ? marks.join(' ') : null;
}

/** Is handed the events of a calendar as they arrive. */
export type OnCaldavEvents = (events: readonly CaldavResource[]) => void;

export interface CaldavListing {
  /** The address of every event the server listed, also of one it gave no contents for. */
  readonly listedHrefs: readonly string[];
  /** Whether the server listed all of them and did not cut the list short. */
  readonly complete: boolean;
  /** Why single events of them could not be read, a reason for each. */
  readonly leftOut: readonly CalendarSyncError[];
}

const CALDAV_PART_EVENTS = 100;
const CALDAV_PARTS_AT_ONCE = 4;
/** What a server answers that had to do too much for one request. It can well do less. */
const ASKED_TOO_MUCH: ReadonlySet<number> = new Set([500, 502, 504]);

interface CaldavReport {
  readonly listedHrefs: readonly string[];
  readonly complete: boolean;
  /** Why the rest of the answer never came. */
  readonly problem?: CalendarSyncError | undefined;
}

/** One reading of a calendar, in as many requests as it takes. */
class CaldavReading {
  readonly leftOut: CalendarSyncError[] = [];
  private arrived = 0;

  constructor(
    private readonly cfg: CaldavConfig,
    private readonly dest: ResolvedDestination,
    private readonly onEvents: OnCaldavEvents,
  ) {}

  /** One `REPORT`. An answer that is none at all is an error. */
  async report(body: string): Promise<CaldavReport> {
    const resp = await caldavRequest(this.dest, this.cfg.fetchImpl ?? fetch, {
      method: 'REPORT',
      headers: authHeaders(this.cfg, { depth: '1', 'content-type': 'application/xml; charset=utf-8' }),
      body,
    }, this.cfg);
    if (!resp.ok && resp.status !== 207) {
      await resp.body?.cancel().catch(() => {});
      const problem = refusedSync('The CalDAV server', resp.status, CHECK_SIGN_IN);
      if (ASKED_TOO_MUCH.has(resp.status)) return { listedHrefs: [], complete: false, problem };
      throw problem;
    }
    const answer = new ArrivingAnswer(resp);
    const listedHrefs: string[] = [];
    let cutShort = false;
    for await (const blocks of answer.responses()) {
      const events: CaldavResource[] = [];
      for (const block of blocks) {
        // RFC 6578 §3.6: a server that does not list everything says so with status 507 for the calendar itself.
        if (block.includes('507') && / 507\b/.test(extractXmlTag(block, 'status') ?? '')) {
          cutShort = true;
          continue;
        }
        const href = extractXmlTag(block, 'href')?.trim();
        if (!href) continue;
        listedHrefs.push(href);
        const icsData = extractXmlTag(block, 'calendar-data');
        if (!icsData) continue;
        const etag = sanitizeHttpHeaderValue(extractXmlTag(block, 'getetag'));
        events.push({ href, ...(etag ? { etag } : {}), icsData });
      }
      this.arrived += events.length;
      if (events.length > 0) this.onEvents(events);
    }
    const { hasBegun, hasEnded, problem } = answer;
    if (problem === undefined && hasEnded) return { listedHrefs, complete: !cutShort };
    const why = asSyncError(problem ?? new Error(hasBegun
      ? 'The CalDAV server stopped in the middle of its answer.'
      : 'The CalDAV server answered with something other than a list of events.'));
    if (!hasBegun || this.cfg.signal?.aborted) throw why;
    return { listedHrefs, complete: false, problem: why };
  }

  /** Gets the contents of these events (RFC 4791 §7.9 `calendar-multiget`), those that do not come in ever smaller parts. */
  async fetch(hrefs: readonly string[]): Promise<void> {
    const escapeXml = (raw: string): string => raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const { listedHrefs, problem } = await this.report(`<?xml version="1.0" encoding="utf-8"?>
<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
${hrefs.map((href) => `  <d:href>${escapeXml(href)}</d:href>`).join('\n')}
</c:calendar-multiget>`);
    const missing = problem ? this.without(listedHrefs, hrefs) : [];
    if (!problem || missing.length === 0) return;
    if (hrefs.length === 1) {
      this.leftOut.push(problem);
      // When more fail than arrive, it is not the events.
      if (this.leftOut.length > 1 && this.leftOut.length > this.arrived) throw problem;
      return;
    }
    if (missing.length < hrefs.length) return this.fetch(missing);
    const half = Math.ceil(missing.length / 2);
    await this.fetch(missing.slice(0, half));
    await this.fetch(missing.slice(half));
  }

  /** Those of `hrefs` that are events of this calendar and not in `known`, however the server writes them. */
  without(known: readonly string[], hrefs: readonly string[]): string[] {
    const addressOf = (href: string): string | null => {
      try {
        return decodeURIComponent(resolveContainedCaldavResourceUrl(this.dest.url.toString(), href).pathname);
      } catch {
        return null;
      }
    };
    const addresses = new Set([null, ...known.map(addressOf)]);
    return hrefs.filter((href) => !addresses.has(addressOf(href)));
  }
}

/**
 * Hands over the events of a calendar without the files in them. One request gives them all. What does not come with it is
 * asked for in parts, so that a line that breaks off, or one event that is too large, does not keep back the others.
 */
export async function reportCaldavEvents(
  cfg: CaldavConfig,
  onEvents: OnCaldavEvents,
  params?: { readonly fromIso?: string | undefined; readonly toIso?: string | undefined },
): Promise<CaldavListing> {
  const dest = await resolveCaldavDestination(cfg.baseUrl, cfg.fetchImpl ?? fetch, cfg.dnsLookupFn);
  const fmtIcsUtc = (iso: string, label: string): string => {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) {
      throw new Error(`Invalid CalDAV ${label} ISO timestamp: "${iso}"`);
    }
    return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  };
  const timeRangeAttr = params?.fromIso && params?.toIso
    ? `<c:time-range start="${fmtIcsUtc(params.fromIso, 'fromIso')}" end="${fmtIcsUtc(params.toIso, 'toIso')}"/>`
    : '';

  const query = (contents: string): string => `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>${contents}
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">${timeRangeAttr}</c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const reading = new CaldavReading(cfg, dest, onEvents);
  const whole = await reading.report(query('\n    <c:calendar-data/>'));
  if (whole.complete) return { listedHrefs: whole.listedHrefs, complete: true, leftOut: [] };
  const list = await reading.report(query(''));
  const hrefs = reading.without(whole.listedHrefs, list.listedHrefs);
  const parts: string[][] = [];
  for (let i = 0; i < hrefs.length; i += CALDAV_PART_EVENTS) parts.push(hrefs.slice(i, i + CALDAV_PART_EVENTS));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CALDAV_PARTS_AT_ONCE, parts.length) }, async () => {
    while (next < parts.length) {
      const part = parts[next]!;
      next += 1;
      try {
        await reading.fetch(part);
      } catch (err) {
        next = parts.length;
        throw err;
      }
    }
  }));
  if (list.problem) throw list.problem;
  return { listedHrefs: list.listedHrefs, complete: list.complete, leftOut: reading.leftOut };
}

/**
 * Resolve a CalDAV resource `<d:href>` relative to its calendar collection `baseUrl`
 * and strictly enforce same-origin AND collection path-prefix containment (no empty/root
 * fallback, no `..` / percent-encoded path traversal, no query/hash/credentials).
 */
export function resolveContainedCaldavResourceUrl(baseUrl: string, resourceUrl: string): URL {
  const trimmedHref = resourceUrl.trim();
  if (!trimmedHref) {
    throw new Error('Refused empty CalDAV resource URL');
  }
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid CalDAV collection base URL: "${baseUrl}"`);
  }
  const collectionPrefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const baseWithSlash = new URL(base.toString());
  baseWithSlash.pathname = collectionPrefix;
  let candidate: URL;
  try {
    candidate = new URL(trimmedHref, baseWithSlash);
  } catch {
    throw new Error(`Invalid CalDAV resource URL: "${resourceUrl}"`);
  }
  if (candidate.origin !== base.origin) {
    throw new Error(
      `Refused cross-origin CalDAV resource URL "${candidate.origin}" (expected origin "${base.origin}")`,
    );
  }
  if (candidate.username || candidate.password) {
    throw new Error('Refused CalDAV resource URL with embedded credentials');
  }
  if (candidate.search || candidate.hash) {
    throw new Error('Refused CalDAV resource URL with query string or fragment');
  }
  for (const seg of candidate.pathname.split('/')) {
    if (!seg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new Error(`Refused malformed percent-encoded CalDAV resource path: "${candidate.pathname}"`);
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\') || /[\x00-\x1f\x7f]/.test(decoded)) {
      throw new Error(`Refused CalDAV resource path traversal: "${candidate.pathname}"`);
    }
  }
  if (!candidate.pathname.startsWith(collectionPrefix) || candidate.pathname.length <= collectionPrefix.length) {
    throw new Error(
      `Refused CalDAV resource URL "${candidate.pathname}" outside calendar collection "${collectionPrefix}"`,
    );
  }
  const relativePart = candidate.pathname.slice(collectionPrefix.length);
  if (relativePart.endsWith('/')) {
    throw new Error(
      `Refused CalDAV collection/trailing-slash resource URL "${candidate.pathname}" inside "${collectionPrefix}"`,
    );
  }
  if (relativePart.split('/').some((seg) => seg.length === 0)) {
    throw new Error(
      `Refused CalDAV resource URL "${candidate.pathname}" containing empty path segment`,
    );
  }
  const normalizedBase = collectionPrefix.replace(/\/+/g, '/').replace(/\/+$/, '');
  const normalizedCandidate = candidate.pathname.replace(/\/+/g, '/').replace(/\/+$/, '');
  if (normalizedCandidate === normalizedBase || !normalizedCandidate.startsWith(`${normalizedBase}/`)) {
    throw new Error(
      `Refused CalDAV resource URL "${candidate.pathname}" resolving to or outside calendar collection "${collectionPrefix}"`,
    );
  }
  return candidate;
}

async function resolveSameOriginCaldavResourceDest(
  baseUrl: string,
  resourceUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  const safeBase = await resolveCaldavDestination(baseUrl, fetchImpl, dnsLookupFn);
  const candidate = resolveContainedCaldavResourceUrl(safeBase.url.toString(), resourceUrl);
  const safeResource = await resolveCaldavDestination(candidate.toString(), fetchImpl, dnsLookupFn);
  // Re-verify origin + collection prefix after destination normalization
  resolveContainedCaldavResourceUrl(safeBase.url.toString(), safeResource.url.toString());
  return safeResource;
}

export class CaldavHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'CaldavHttpError';
    this.status = status;
  }
}

async function askForCaldavEvent(cfg: CaldavConfig, resourceUrl: string): Promise<Response> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'GET',
    headers: authHeaders(cfg, { accept: 'text/calendar, */*' }),
  }, cfg);
  if (resp.ok) return resp;
  throw new CaldavHttpError(resp.status, (await refusedChange('The CalDAV server', resp, true)).message);
}

const etagOf = (resp: Response): string | undefined => sanitizeHttpHeaderValue(resp.headers.get('etag') ?? undefined);

export interface CaldavEvent {
  /** Its text, with a line in the place of each file in it. */
  readonly icsData: string;
  readonly etag?: string | undefined;
  /** Puts the files back into this text, for it goes to the server as a whole. */
  readonly withFiles: (icsData: string) => string;
}

/** What the text of an event takes while it is changed and sent, times its size. */
const EVENT_MEMORY = 4;

/** An event of the server, to be changed there. */
export async function getCaldavEvent(cfg: CaldavConfig, resourceUrl: string): Promise<CaldavEvent> {
  const resp = await askForCaldavEvent(cfg, resourceUrl);
  const files = new FilesTakenOut('kept');
  const decoder = new TextDecoder();
  const text: string[] = [];
  try {
    for await (const bytes of boundedPieces(resp, Math.floor(freeMemory() / EVENT_MEMORY), 'The event')) {
      text.push(files.take(decoder.decode(bytes, { stream: true })));
    }
  } catch (err) {
    await resp.body?.cancel().catch(() => {});
    throw err instanceof TooLargeError ? new Error('This event and the files in it need more memory than this computer has free.') : err;
  }
  text.push(files.take(decoder.decode()), files.end());
  const etag = etagOf(resp);
  return { icsData: text.join(''), ...(etag ? { etag } : {}), withFiles: (icsData) => files.putBack(icsData) };
}

/** Which version of an event the server has now. */
export async function getCaldavEtag(cfg: CaldavConfig, resourceUrl: string): Promise<string | undefined> {
  const resp = await askForCaldavEvent(cfg, resourceUrl);
  await resp.body?.cancel().catch(() => {});
  return etagOf(resp);
}

export async function putCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
  icsBody: string,
  ifMatchEtag?: string,
): Promise<{ readonly ok: boolean; readonly etag?: string | undefined }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const safeIfMatch = sanitizeHttpHeaderValue(ifMatchEtag);
  const headers = authHeaders(cfg, {
    'content-type': 'text/calendar; charset=utf-8',
    ...(safeIfMatch ? { 'if-match': safeIfMatch } : {}),
  });
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'PUT',
    headers,
    body: icsBody,
  }, cfg);
  if (!resp.ok) throw await refusedChange('The CalDAV server', resp);
  const etag = etagOf(resp);
  await resp.body?.cancel().catch(() => {});
  return { ok: true, ...(etag ? { etag } : {}) };
}

export async function deleteCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
  ifMatchEtag?: string,
): Promise<{ readonly deleted: boolean }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const safeIfMatch = sanitizeHttpHeaderValue(ifMatchEtag);
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'DELETE',
    headers: authHeaders(cfg, safeIfMatch ? { 'if-match': safeIfMatch } : {}),
  }, cfg);
  const alreadyGone = resp.status === 404 || resp.status === 410;
  if (!resp.ok && !alreadyGone) throw await refusedChange('The CalDAV server', resp);
  await resp.body?.cancel().catch(() => {});
  return { deleted: !alreadyGone };
}

export type RsvpStatus = 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';

export const SAFE_ATTENDEE_EMAIL_RE = /^[^\s\r\n\0;:,<>]+@[^\s\r\n\0;:,<>]+$/;

export function isSafeAttendeeEmail(rawEmail: string): boolean {
  if (/[\r\n\0]/.test(rawEmail)) return false;
  const trimmed = rawEmail.trim();
  return Boolean(trimmed) && SAFE_ATTENDEE_EMAIL_RE.test(trimmed);
}

/**
 * Validate an attendee email string before interpolating into RFC 5545 `ATTENDEE:...mailto:<email>`
 * properties or remote RSVP requests, rejecting CR/LF/NUL control characters and ICS parameter delimiters.
 */
export function assertSafeAttendeeEmail(rawEmail: string): string {
  if (/[\r\n\0]/.test(rawEmail)) {
    throw new Error('Invalid attendee email: control characters (CR/LF/NUL) are not allowed');
  }
  const trimmed = rawEmail.trim();
  if (!trimmed || !SAFE_ATTENDEE_EMAIL_RE.test(trimmed)) {
    throw new Error(`Invalid attendee email: "${trimmed}"`);
  }
  return trimmed;
}

function foldIcsContentLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > 75 && current.length > 0) {
      out.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) out.push(current);
  return out.join('\r\n');
}

function findUnquotedColonInIcsLine(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

function parseIcsLineHeader(headerLeft: string): { readonly name: string; readonly tzid?: string | undefined } {
  const segments: string[] = [];
  let segStart = 0;
  let inQuotes = false;
  for (let i = 0; i < headerLeft.length; i += 1) {
    const ch = headerLeft[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ';' && !inQuotes) {
      segments.push(headerLeft.slice(segStart, i));
      segStart = i + 1;
    }
  }
  segments.push(headerLeft.slice(segStart));
  const name = (segments[0] ?? '').trim().toUpperCase();
  let tzid: string | undefined;
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq > 0 && seg.slice(0, eq).trim().toUpperCase() === 'TZID') {
      const rawVal = seg.slice(eq + 1).trim();
      tzid = rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')
        ? rawVal.slice(1, -1)
        : rawVal;
    }
  }
  return { name, ...(tzid ? { tzid } : {}) };
}

/**
 * Update a specific attendee's `PARTSTAT` inside a target VEVENT ICS block cleanly (without duplicating lines
 * or clobbering unrelated master/override VEVENTs in a recurring CalDAV resource).
 */
export function patchAttendeePartstatInIcs(
  icsData: string,
  attendeeEmail: string,
  status: RsvpStatus,
  options?: {
    readonly recurrenceId?: string | undefined;
    readonly remoteUid?: string | undefined;
    readonly localTimeZone?: string | undefined;
    readonly fold?: boolean | undefined;
  },
): string {
  const target = assertSafeAttendeeEmail(attendeeEmail).toLowerCase();
  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactMailtoRe = new RegExp(`^:mailto:${escapedTarget}(?:$|\\s)`, 'i');
  const lines = icsData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const times = createIcsTimeReader(lines, options?.localTimeZone);

  interface VeventBlock {
    readonly startIdx: number;
    readonly endIdx: number;
    readonly uid: string;
    readonly recurrenceMs: number | null;
  }

  const blocks: VeventBlock[] = [];
  let inEvent = false;
  let blockStart = -1;
  let childDepth = 0;
  let blockUid = '';
  let blockDtStart: { readonly value: string; readonly tzid: string | undefined } | undefined;
  let blockRecurrence: { readonly value: string; readonly tzid: string | undefined } | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!inEvent) {
      if (/^BEGIN:VEVENT$/i.test(trimmed)) {
        inEvent = true;
        blockStart = i;
        childDepth = 0;
        blockUid = '';
        blockDtStart = undefined;
        blockRecurrence = undefined;
      }
      continue;
    }
    if (/^END:VEVENT$/i.test(trimmed)) {
      const recurrence = blockRecurrence
        ? times.readRecurrenceId(
            blockRecurrence.value,
            blockRecurrence.tzid,
            blockDtStart ? times.read(blockDtStart.value, blockDtStart.tzid) : null,
          )
        : null;
      blocks.push({
        startIdx: blockStart,
        endIdx: i,
        uid: blockUid,
        recurrenceMs: recurrence ? Date.parse(recurrence.iso) : null,
      });
      inEvent = false;
      blockStart = -1;
      childDepth = 0;
      continue;
    }
    if (/^BEGIN:/i.test(trimmed)) {
      childDepth += 1;
      continue;
    }
    if (/^END:/i.test(trimmed) && childDepth > 0) {
      childDepth -= 1;
      continue;
    }
    if (childDepth > 0) continue;
    const colon = findUnquotedColonInIcsLine(line);
    if (colon <= 0) continue;
    const { name, tzid } = parseIcsLineHeader(line.slice(0, colon));
    const val = line.slice(colon + 1);
    if (name === 'UID') {
      blockUid = val.trim();
    } else if (name === 'DTSTART') {
      blockDtStart = { value: val, tzid };
    } else if (name === 'RECURRENCE-ID') {
      blockRecurrence = { value: val, tzid };
    }
  }

  let targetBlocks: VeventBlock[];
  if (options?.recurrenceId !== undefined) {
    const targetRecurrenceMs = Date.parse(options.recurrenceId);
    if (!Number.isFinite(targetRecurrenceMs)) {
      throw new Error(`Invalid RECURRENCE-ID for RSVP patch: "${options.recurrenceId}"`);
    }
    targetBlocks = blocks.filter(
      (b) => b.recurrenceMs === targetRecurrenceMs && (!options.remoteUid || !b.uid || b.uid === options.remoteUid),
    );
    if (targetBlocks.length === 0) {
      throw new Error(
        `Refused RSVPing to CalDAV RECURRENCE-ID override "${options.recurrenceId}": matching VEVENT override not found in remote ICS resource.`,
      );
    }
  } else if (blocks.length > 0) {
    const masterBlocks = blocks.filter(
      (b) => b.recurrenceMs === null && (!options?.remoteUid || !b.uid || b.uid === options.remoteUid),
    );
    if (masterBlocks.length > 0) {
      targetBlocks = masterBlocks;
    } else if (options?.remoteUid) {
      const uidBlocks = blocks.filter((b) => !b.uid || b.uid === options.remoteUid);
      if (uidBlocks.length === 0) {
        throw new Error(`Refused RSVPing to CalDAV event: matching VEVENT for UID "${options.remoteUid}" not found in remote ICS resource.`);
      }
      targetBlocks = uidBlocks;
    } else {
      targetBlocks = blocks;
    }
  } else {
    targetBlocks = [];
  }

  const updated = [...lines];
  const insertions: Array<{ readonly beforeIdx: number; readonly line: string }> = [];

  for (const blk of targetBlocks) {
    let foundInBlock = false;
    let nestedDepth = 0;
    for (let i = blk.startIdx + 1; i < blk.endIdx; i += 1) {
      const line = updated[i]!;
      const trimmed = line.trim();
      if (/^BEGIN:/i.test(trimmed)) {
        nestedDepth += 1;
        continue;
      }
      if (/^END:/i.test(trimmed) && nestedDepth > 0) {
        nestedDepth -= 1;
        continue;
      }
      if (nestedDepth > 0) continue;
      const colon = findUnquotedColonInIcsLine(line);
      if (colon === -1) continue;
      const header = line.slice(0, colon);
      if (!/^ATTENDEE(?:;|$)/i.test(header)) continue;
      const value = line.slice(colon);
      if (!exactMailtoRe.test(value.trim())) continue;
      foundInBlock = true;

      const segments: string[] = [];
      let segStart = 0;
      let inQuotes = false;
      for (let j = 0; j < header.length; j += 1) {
        const ch = header[j];
        if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === ';' && !inQuotes) {
          segments.push(header.slice(segStart, j));
          segStart = j + 1;
        }
      }
      segments.push(header.slice(segStart));

      let replaced = false;
      const nextSegments: string[] = [segments[0]!];
      for (let j = 1; j < segments.length; j += 1) {
        const seg = segments[j]!;
        if (/^PARTSTAT=/i.test(seg)) {
          if (!replaced) {
            nextSegments.push(`PARTSTAT=${status}`);
            replaced = true;
          }
        } else {
          nextSegments.push(seg);
        }
      }
      if (!replaced) {
        nextSegments.push(`PARTSTAT=${status}`);
      }
      updated[i] = `${nextSegments.join(';')}${value}`;
    }
    if (!foundInBlock) {
      insertions.push({ beforeIdx: blk.endIdx, line: `ATTENDEE;PARTSTAT=${status}:mailto:${target}` });
    }
  }

  if (targetBlocks.length === 0) {
    const endIdx = updated.findIndex((l) => /^END:VEVENT$/i.test(l.trim()));
    const newLine = `ATTENDEE;PARTSTAT=${status}:mailto:${target}`;
    if (endIdx !== -1) updated.splice(endIdx, 0, newLine);
    else updated.push(newLine);
  } else {
    insertions.sort((a, b) => b.beforeIdx - a.beforeIdx);
    for (const ins of insertions) {
      updated.splice(ins.beforeIdx, 0, ins.line);
    }
  }

  const finalLines = options?.fold ? updated.map(foldIcsContentLine) : updated;
  return finalLines.join('\r\n');
}
