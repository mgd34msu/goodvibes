import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

/**
 * Full CalDAV gateway (RFC 4791 / WebDAV RFC 4918) lifted from v3 `platform/calendar/caldav.ts`:
 * - `PROPFIND` calendar collection discovery
 * - `REPORT calendar-query` time-range sync returning raw ICS payloads + ETags + hrefs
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
  readonly extraSecrets?: readonly string[] | undefined;
}

function caldavSecrets(cfg: CaldavConfig): readonly string[] {
  const secrets: string[] = [];
  if (cfg.password) secrets.push(cfg.password);
  if (cfg.extraSecrets) {
    for (const s of cfg.extraSecrets) {
      if (s) secrets.push(s);
    }
  }
  return secrets;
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

function authHeaders(cfg: CaldavConfig, extra?: Record<string, string>): Record<string, string> {
  const basic = Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64');
  return {
    authorization: `Basic ${basic}`,
    ...extra,
  };
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(block: string, localTag: string): string | undefined {
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${localTag}\\b[^>]*>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${localTag}>`, 'i');
  const m = re.exec(block);
  if (!m) return undefined;
  const decoded = m[1]!.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]+?)(?=<!\[CDATA\[|$)/g,
    (_seg, cdata: string | undefined, text: string | undefined) => (cdata !== undefined ? cdata : unescapeXml(text ?? '')),
  );
  return decoded.trim();
}

function splitXmlResponses(xml: string): string[] {
  const out: string[] = [];
  const re = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]!);
  }
  return out;
}

async function resolveCaldavDestination(
  rawUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  // Always enforce synchronous metadata/scheme/credential validation even when fetchImpl is injected
  const normalized = assertSafeServiceBaseUrl(rawUrl, 'CalDAV URL', { preserveTrailingSlash: true });
  if (fetchImpl === fetch || dnsLookupFn) {
    return resolveSafeServiceDestination(normalized, 'CalDAV URL', {
      preserveTrailingSlash: true,
      ...(dnsLookupFn ? { dnsLookupFn } : {}),
    });
  }
  return { url: new URL(normalized), addresses: [] };
}

async function caldavRequest(
  dest: ResolvedDestination,
  fetchImpl: typeof fetch,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string | undefined;
    readonly signal: AbortSignal;
  },
  secrets: readonly string[] = [],
): Promise<Response> {
  try {
    if (fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: init.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`CalDAV redirect rejected (HTTP ${resp.status})`);
      }
      return resp;
    }
    return await fetchImpl(dest.url.toString(), {
      method: init.method,
      redirect: 'error',
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: init.signal,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(redactLocalText(rawMsg, secrets));
  }
}

export async function discoverCaldavCalendars(cfg: CaldavConfig): Promise<CaldavCollection[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const secrets = caldavSecrets(cfg);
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
    signal: AbortSignal.timeout(15_000),
  }, secrets);
  if (!resp.ok && resp.status !== 207) {
    throw new Error(`CalDAV PROPFIND failed: HTTP ${resp.status}`);
  }
  const xml = await readBoundedTextStrict(resp, 512 * 1024, 'CalDAV PROPFIND');
  const out: CaldavCollection[] = [];
  for (const block of splitXmlResponses(xml)) {
    if (!/<(?:[a-zA-Z0-9_-]+:)?calendar\b/i.test(block)) continue;
    const rawHref = extractXmlTag(block, 'href');
    if (!rawHref) continue;
    const rawDisplayName = extractXmlTag(block, 'displayname') || rawHref;
    const href = redactLocalText(rawHref, secrets);
    const displayName = redactLocalText(rawDisplayName, secrets);
    out.push({ href, displayName });
  }
  return out;
}

export async function reportCaldavEvents(
  cfg: CaldavConfig,
  params?: { readonly fromIso?: string | undefined; readonly toIso?: string | undefined },
): Promise<CaldavResource[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveCaldavDestination(cfg.baseUrl, fetchImpl, cfg.dnsLookupFn);
  const url = dest.url.toString();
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

  const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">${timeRangeAttr}</c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'REPORT',
    headers: authHeaders(cfg, { depth: '1', 'content-type': 'application/xml; charset=utf-8' }),
    body,
    signal: AbortSignal.timeout(20_000),
  }, caldavSecrets(cfg));
  if (!resp.ok && resp.status !== 207) {
    throw new Error(`CalDAV REPORT failed: HTTP ${resp.status}`);
  }
  const xml = await readBoundedTextStrict(resp, 2 * 1024 * 1024, 'CalDAV REPORT');
  const out: CaldavResource[] = [];
  for (const block of splitXmlResponses(xml)) {
    const icsData = extractXmlTag(block, 'calendar-data');
    if (!icsData) continue;
    const href = extractXmlTag(block, 'href') ?? url;
    const etag = extractXmlTag(block, 'getetag');
    out.push({
      href,
      ...(etag ? { etag } : {}),
      icsData,
    });
  }
  return out;
}

async function resolveSameOriginCaldavResourceDest(
  baseUrl: string,
  resourceUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  const safeBase = await resolveCaldavDestination(baseUrl, fetchImpl, dnsLookupFn);
  const baseOrigin = safeBase.url.origin;
  let candidate: URL;
  try {
    candidate = new URL(resourceUrl, safeBase.url);
  } catch {
    throw new Error(`Invalid CalDAV resource URL: "${resourceUrl}"`);
  }
  if (candidate.origin !== baseOrigin) {
    throw new Error(
      `Refused cross-origin CalDAV resource URL "${candidate.origin}" (expected origin "${baseOrigin}")`,
    );
  }
  const safeResource = await resolveCaldavDestination(candidate.toString(), fetchImpl, dnsLookupFn);
  if (safeResource.url.origin !== baseOrigin) {
    throw new Error(
      `Refused cross-origin CalDAV resource URL "${safeResource.url.origin}" (expected origin "${baseOrigin}")`,
    );
  }
  return safeResource;
}

export async function getCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
): Promise<{ readonly icsData: string; readonly etag?: string | undefined }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'GET',
    headers: authHeaders(cfg, { accept: 'text/calendar, */*' }),
    signal: AbortSignal.timeout(15_000),
  }, caldavSecrets(cfg));
  if (!resp.ok) {
    throw new Error(`CalDAV GET failed: HTTP ${resp.status}`);
  }
  const icsData = await readBoundedTextStrict(resp, 2 * 1024 * 1024, 'CalDAV GET');
  const etag = resp.headers.get('etag') ?? undefined;
  return { icsData, ...(etag ? { etag } : {}) };
}

export async function putCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
  icsBody: string,
  ifMatchEtag?: string,
): Promise<{ readonly ok: boolean; readonly etag?: string | undefined }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const headers = authHeaders(cfg, {
    'content-type': 'text/calendar; charset=utf-8',
    ...(ifMatchEtag ? { 'if-match': ifMatchEtag } : {}),
  });
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'PUT',
    headers,
    body: icsBody,
    signal: AbortSignal.timeout(15_000),
  }, caldavSecrets(cfg));
  if (!resp.ok) {
    throw new Error(`CalDAV PUT failed: HTTP ${resp.status}`);
  }
  const etag = resp.headers.get('etag') ?? undefined;
  return { ok: true, ...(etag ? { etag } : {}) };
}

export async function deleteCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
  ifMatchEtag?: string,
): Promise<{ readonly deleted: boolean }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const dest = await resolveSameOriginCaldavResourceDest(cfg.baseUrl, resourceUrl, fetchImpl, cfg.dnsLookupFn);
  const resp = await caldavRequest(dest, fetchImpl, {
    method: 'DELETE',
    headers: authHeaders(cfg, ifMatchEtag ? { 'if-match': ifMatchEtag } : {}),
    signal: AbortSignal.timeout(15_000),
  }, caldavSecrets(cfg));
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`CalDAV DELETE failed: HTTP ${resp.status}`);
  }
  return { deleted: resp.status !== 404 };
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

/**
 * Update a specific attendee's `PARTSTAT` inside a VEVENT ICS payload cleanly (without duplicating lines).
 */
export function patchAttendeePartstatInIcs(icsData: string, attendeeEmail: string, status: RsvpStatus): string {
  const target = assertSafeAttendeeEmail(attendeeEmail).toLowerCase();
  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactMailtoRe = new RegExp(`^:mailto:${escapedTarget}(?:$|\\s)`, 'i');
  const lines = icsData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  let found = false;
  let inEvent = false;
  let childDepth = 0;
  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (/^BEGIN:VEVENT$/i.test(trimmed)) {
      inEvent = true;
      childDepth = 0;
      return line;
    }
    if (/^END:VEVENT$/i.test(trimmed)) {
      inEvent = false;
      childDepth = 0;
      return line;
    }
    if (!inEvent) return line;
    if (/^BEGIN:/i.test(trimmed)) {
      childDepth += 1;
      return line;
    }
    if (/^END:/i.test(trimmed) && childDepth > 0) {
      childDepth -= 1;
      return line;
    }
    if (childDepth > 0) return line;
    if (!/^ATTENDEE/i.test(line)) return line;
    let colon = -1;
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ':' && !inQuotes) {
        colon = i;
        break;
      }
    }
    if (colon === -1) return line;
    const header = line.slice(0, colon);
    const value = line.slice(colon);
    if (!exactMailtoRe.test(value.trim())) return line;
    found = true;

    const segments: string[] = [];
    let segStart = 0;
    inQuotes = false;
    for (let i = 0; i < header.length; i += 1) {
      const ch = header[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ';' && !inQuotes) {
        segments.push(header.slice(segStart, i));
        segStart = i + 1;
      }
    }
    segments.push(header.slice(segStart));

    let replaced = false;
    const nextSegments: string[] = [segments[0]!];
    for (let i = 1; i < segments.length; i += 1) {
      const seg = segments[i]!;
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
    return `${nextSegments.join(';')}${value}`;
  });
  if (!found) {
    const endIdx = updated.findIndex((l) => /^END:VEVENT$/i.test(l.trim()));
    const newLine = `ATTENDEE;PARTSTAT=${status}:mailto:${target}`;
    if (endIdx !== -1) updated.splice(endIdx, 0, newLine);
    else updated.push(newLine);
  }
  return updated.join('\r\n');
}
