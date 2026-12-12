import { assertSafeServiceBaseUrlResolved, readBoundedTextStrict } from '@goodvibes/sandbox';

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
  return m ? unescapeXml(m[1]!.trim()) : undefined;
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

async function resolveCaldavUrl(rawUrl: string, fetchImpl: typeof fetch): Promise<string> {
  return fetchImpl === fetch
    ? assertSafeServiceBaseUrlResolved(rawUrl, 'CalDAV URL', { preserveTrailingSlash: true })
    : rawUrl;
}

export async function discoverCaldavCalendars(cfg: CaldavConfig): Promise<CaldavCollection[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const url = await resolveCaldavUrl(cfg.baseUrl, fetchImpl);
  const body = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
  </d:prop>
</d:propfind>`;

  const resp = await fetchImpl(url, {
    method: 'PROPFIND',
    redirect: 'error',
    headers: authHeaders(cfg, { depth: '1', 'content-type': 'application/xml; charset=utf-8' }),
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok && resp.status !== 207) {
    throw new Error(`CalDAV PROPFIND failed: HTTP ${resp.status}`);
  }
  const xml = await readBoundedTextStrict(resp, 512 * 1024, 'CalDAV PROPFIND');
  const out: CaldavCollection[] = [];
  for (const block of splitXmlResponses(xml)) {
    if (!/<(?:[a-zA-Z0-9_-]+:)?calendar\b/i.test(block)) continue;
    const href = extractXmlTag(block, 'href');
    if (!href) continue;
    const displayName = extractXmlTag(block, 'displayname') || href;
    out.push({ href, displayName });
  }
  return out;
}

export async function reportCaldavEvents(
  cfg: CaldavConfig,
  params?: { readonly fromIso?: string | undefined; readonly toIso?: string | undefined },
): Promise<CaldavResource[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const url = await resolveCaldavUrl(cfg.baseUrl, fetchImpl);
  const fmtIcsUtc = (iso: string): string => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const timeRangeAttr = params?.fromIso && params?.toIso
    ? `<c:time-range start="${fmtIcsUtc(params.fromIso)}" end="${fmtIcsUtc(params.toIso)}"/>`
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

  const resp = await fetchImpl(url, {
    method: 'REPORT',
    redirect: 'error',
    headers: authHeaders(cfg, { depth: '1', 'content-type': 'application/xml; charset=utf-8' }),
    body,
    signal: AbortSignal.timeout(20_000),
  });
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

export async function putCaldavEvent(
  cfg: CaldavConfig,
  resourceUrl: string,
  icsBody: string,
  ifMatchEtag?: string,
): Promise<{ readonly ok: boolean; readonly etag?: string | undefined }> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const url = await resolveCaldavUrl(resourceUrl, fetchImpl);
  const headers = authHeaders(cfg, {
    'content-type': 'text/calendar; charset=utf-8',
    ...(ifMatchEtag ? { 'if-match': ifMatchEtag } : {}),
  });
  const resp = await fetchImpl(url, {
    method: 'PUT',
    redirect: 'error',
    headers,
    body: icsBody,
    signal: AbortSignal.timeout(15_000),
  });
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
  const url = await resolveCaldavUrl(resourceUrl, fetchImpl);
  const resp = await fetchImpl(url, {
    method: 'DELETE',
    redirect: 'error',
    headers: authHeaders(cfg, ifMatchEtag ? { 'if-match': ifMatchEtag } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok && resp.status !== 404) {
    throw new Error(`CalDAV DELETE failed: HTTP ${resp.status}`);
  }
  return { deleted: resp.status !== 404 };
}

export type RsvpStatus = 'ACCEPTED' | 'DECLINED' | 'TENTATIVE' | 'NEEDS-ACTION';

/**
 * Update a specific attendee's `PARTSTAT` inside a VEVENT ICS payload cleanly (without duplicating lines).
 */
export function patchAttendeePartstatInIcs(icsData: string, attendeeEmail: string, status: RsvpStatus): string {
  const target = attendeeEmail.trim().toLowerCase();
  const escapedTarget = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactMailtoRe = new RegExp(`:mailto:${escapedTarget}(?:$|\\s)`, 'i');
  const lines = icsData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  let found = false;
  const updated = lines.map((line) => {
    if (!/^ATTENDEE/i.test(line)) return line;
    if (!exactMailtoRe.test(line.trim())) return line;
    found = true;
    if (/;PARTSTAT=[^;:]+/i.test(line)) {
      return line.replace(/;PARTSTAT=[^;:]+/i, `;PARTSTAT=${status}`);
    }
    const colon = line.indexOf(':');
    return `${line.slice(0, colon)};PARTSTAT=${status}${line.slice(colon)}`;
  });
  if (!found) {
    const endIdx = updated.findIndex((l) => l.trim() === 'END:VEVENT');
    const newLine = `ATTENDEE;PARTSTAT=${status}:mailto:${target}`;
    if (endIdx !== -1) updated.splice(endIdx, 0, newLine);
    else updated.push(newLine);
  }
  return updated.join('\r\n');
}
