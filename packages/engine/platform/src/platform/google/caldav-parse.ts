/**
 * Minimal, dependency-free parsing helpers for CalDAV wire formats.
 *
 * Two things are parsed here:
 *   1. WebDAV multistatus XML (the envelope every PROPFIND/REPORT response
 *      comes back in) into a flat list of `{ href, status, props }` records.
 *   2. The iCalendar (`text/calendar`) payload carried inside a
 *      `calendar-data` prop, into simple VEVENT records.
 *
 * No XML library is used. CalDAV servers only ever send a small, predictable
 * subset of XML (no CDATA sections, no processing instructions inside the
 * body, no mixed content beyond text + a handful of known child elements), so
 * a focused regex/state parser over that subset is enough, this mirrors how
 * the rest of the agent parses constrained wire formats (see
 * `src/agent/email/imap-client.ts`).
 *
 * Everything here is defensive: malformed or unexpected input yields empty
 * results, never a thrown exception. Real servers disagree on namespace
 * prefixes (`d:`, `D:`, `cal:`, `caldav:`, or none at all), so every lookup
 * matches on the element's local name and ignores whatever prefix is in
 * front of it.
 */

// ---------------------------------------------------------------------------
// WebDAV multistatus parsing
// ---------------------------------------------------------------------------

/** One `<response>` entry from a multistatus document, flattened. */
export interface DavMultistatusEntry {
  readonly href: string;
  /** The raw `<status>` text of the propstat used for `props` (e.g. "HTTP/1.1 200 OK"). */
  readonly status: string;
  readonly props: Readonly<Record<string, string>>;
}

interface ExtractedElement {
  /** Full tag name as written, including any namespace prefix. */
  readonly tagName: string;
  readonly inner: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

const TEXT_PROP_NAMES = ['displayname', 'getetag', 'calendar-data'] as const;
const HREF_PROP_NAMES = ['current-user-principal', 'calendar-home-set'] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const XML_TAG_NAME_RE = /^(?:([A-Za-z0-9_.-]+):)?([A-Za-z0-9_.-]+)$/;

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/**
 * Parse a single `<...>` opening/self-closing tag slice (contents between `<` and `>`).
 * Returns null for closing tags, comments, declarations, processing instructions, or invalid names.
 */
function parseOpenTagHeader(inside: string): { readonly fullTagName: string; readonly localName: string; readonly selfClosing: boolean } | null {
  if (inside.length === 0) return null;
  const first = inside[0];
  if (first === '/' || first === '!' || first === '?') return null;
  const selfClosing = inside.endsWith('/');
  const trimmedEnd = selfClosing ? inside.length - 1 : inside.length;
  let nameEnd = 0;
  while (nameEnd < trimmedEnd && !isAsciiWhitespace(inside[nameEnd])) {
    nameEnd += 1;
  }
  const fullTagName = inside.slice(0, nameEnd);
  const parsed = XML_TAG_NAME_RE.exec(fullTagName);
  if (!parsed || !parsed[2]) return null;
  return { fullTagName, localName: parsed[2], selfClosing };
}

function findClosingTag(xml: string, fullTagName: string, fromIndex: number): { readonly start: number; readonly end: number } | null {
  let search = fromIndex;
  let closeGt = -1;
  while (search < xml.length) {
    const closeIdx = xml.indexOf('</', search);
    if (closeIdx === -1) return null;
    if (closeGt <= closeIdx + 1) {
      closeGt = xml.indexOf('>', closeIdx + 2);
      if (closeGt === -1) return null;
    }
    const nextLt = xml.indexOf('<', closeIdx + 2);
    if (nextLt !== -1 && nextLt < closeGt) {
      search = nextLt;
      continue;
    }
    if (xml.slice(closeIdx + 2, closeGt).trim() === fullTagName) {
      return { start: closeIdx, end: closeGt + 1 };
    }
    search = closeGt + 1;
  }
  return null;
}

/**
 * Finds every element with the given local name (any or no namespace
 * prefix) at any depth within `xml`, returning its inner content. Malformed
 * elements missing a closing tag fall back to "rest of the input" as their
 * inner content rather than throwing.
 */
function extractAllElements(xml: string, localName: string): ExtractedElement[] {
  const results: ExtractedElement[] = [];
  let cursor = 0;
  let gtIdx = -1;
  while (cursor < xml.length) {
    const openIdx = xml.indexOf('<', cursor);
    if (openIdx === -1) break;
    if (xml.startsWith('<!--', openIdx)) {
      const end = xml.indexOf('-->', openIdx + 4);
      if (end === -1) break;
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('<?', openIdx)) {
      const end = xml.indexOf('?>', openIdx + 2);
      if (end === -1) break;
      cursor = end + 2;
      continue;
    }
    if (gtIdx <= openIdx) {
      gtIdx = xml.indexOf('>', openIdx + 1);
      if (gtIdx === -1) break;
    }
    const nextLt = xml.indexOf('<', openIdx + 1);
    if (nextLt !== -1 && nextLt < gtIdx) {
      cursor = nextLt;
      continue;
    }
    const openEnd = gtIdx + 1;
    const header = parseOpenTagHeader(xml.slice(openIdx + 1, gtIdx));
    if (!header || header.localName !== localName) {
      cursor = openEnd;
      continue;
    }
    if (header.selfClosing) {
      results.push({ tagName: header.fullTagName, inner: '', startIndex: openIdx, endIndex: openEnd });
      cursor = openEnd;
      continue;
    }
    const close = findClosingTag(xml, header.fullTagName, openEnd);
    if (!close) {
      // Malformed: no matching close tag. Treat the remainder as inner
      // content and stop scanning, nothing useful lies past broken markup.
      results.push({ tagName: header.fullTagName, inner: xml.slice(openEnd), startIndex: openIdx, endIndex: xml.length });
      break;
    }
    results.push({
      tagName: header.fullTagName,
      inner: xml.slice(openEnd, close.start),
      startIndex: openIdx,
      endIndex: close.end,
    });
    cursor = close.end;
  }
  return results;
}

function extractElement(xml: string, localName: string): ExtractedElement | null {
  return extractAllElements(xml, localName)[0] ?? null;
}

/** Local names of every direct-or-nested opening/self-closing tag found in `xml`. */
function extractChildLocalNames(xml: string): string[] {
  const names: string[] = [];
  let cursor = 0;
  let gtIdx = -1;
  while (cursor < xml.length) {
    const openIdx = xml.indexOf('<', cursor);
    if (openIdx === -1) break;
    if (xml.startsWith('<!--', openIdx)) {
      const end = xml.indexOf('-->', openIdx + 4);
      if (end === -1) break;
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('<?', openIdx)) {
      const end = xml.indexOf('?>', openIdx + 2);
      if (end === -1) break;
      cursor = end + 2;
      continue;
    }
    if (gtIdx <= openIdx) {
      gtIdx = xml.indexOf('>', openIdx + 1);
      if (gtIdx === -1) break;
    }
    const nextLt = xml.indexOf('<', openIdx + 1);
    if (nextLt !== -1 && nextLt < gtIdx) {
      cursor = nextLt;
      continue;
    }
    const header = parseOpenTagHeader(xml.slice(openIdx + 1, gtIdx));
    if (header) names.push(header.localName);
    cursor = gtIdx + 1;
  }
  return names;
}

/** One out-of-range numeric entity must not throw away the whole response. */
function codePointOrReplacement(codePoint: number): string {
  return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\uFFFD';
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&amp;': '&',
};

function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(?:lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-fA-F]+));/g,
    (entity, digits: string | undefined, hex: string | undefined) => {
      if (digits !== undefined) return codePointOrReplacement(parseInt(digits, 10));
      if (hex !== undefined) return codePointOrReplacement(parseInt(hex, 16));
      return XML_ENTITIES[entity] ?? entity;
    },
  );
}

function isOkStatus(statusText: string): boolean {
  return /\s200(\s|$)/.test(` ${statusText}`);
}

function fillKnownProps(propInner: string, props: Record<string, string>): void {
  for (const name of TEXT_PROP_NAMES) {
    if (props[name] !== undefined) continue;
    const element = extractElement(propInner, name);
    if (element) props[name] = decodeXmlEntities(element.inner.trim());
  }
  for (const name of HREF_PROP_NAMES) {
    if (props[name] !== undefined) continue;
    const element = extractElement(propInner, name);
    if (!element) continue;
    const hrefElement = extractElement(element.inner, 'href');
    if (hrefElement) props[name] = decodeXmlEntities(hrefElement.inner.trim());
  }
  if (props['resourcetype'] === undefined) {
    const element = extractElement(propInner, 'resourcetype');
    if (element) props['resourcetype'] = extractChildLocalNames(element.inner).join(',');
  }
}

/**
 * Parses a WebDAV multistatus XML body into one flattened entry per
 * `<response>`. Each entry carries whichever of `current-user-principal`,
 * `calendar-home-set`, `displayname`, `resourcetype`, `getetag`, and
 * `calendar-data` were present, keyed under exactly those names.
 *
 * When a response has more than one `<propstat>` (a mix of successful and
 * failed property lookups, e.g. a 200 batch plus a 404 batch), only the
 * `200`-status propstat(s) contribute properties; `status` reflects that
 * outcome. If none reports 200, every propstat is scanned anyway so a
 * caller still gets whatever was returned instead of nothing.
 *
 * Never throws: malformed input yields an empty array.
 */
export function parseMultistatus(xml: string): DavMultistatusEntry[] {
  if (typeof xml !== 'string' || xml.trim().length === 0) return [];
  try {
    const responses = extractAllElements(xml, 'response');
    const out: DavMultistatusEntry[] = [];
    for (const response of responses) {
      const propstats = extractAllElements(response.inner, 'propstat');
      const beforePropstat = propstats.length > 0 ? response.inner.slice(0, propstats[0]!.startIndex) : response.inner;
      const hrefElement = extractElement(beforePropstat, 'href') ?? extractElement(response.inner, 'href');
      const href = hrefElement ? decodeXmlEntities(hrefElement.inner.trim()) : '';

      let firstStatus = '';
      let okStatus = '';
      const okPropstats: ExtractedElement[] = [];
      for (const propstat of propstats) {
        const statusElement = extractElement(propstat.inner, 'status');
        const statusText = statusElement ? statusElement.inner.trim() : '';
        if (!firstStatus) firstStatus = statusText;
        if (isOkStatus(statusText)) {
          if (!okStatus) okStatus = statusText;
          okPropstats.push(propstat);
        }
      }
      const propSources = okPropstats.length > 0 ? okPropstats : propstats;
      const props: Record<string, string> = {};
      for (const propstat of propSources) fillKnownProps(propstat.inner, props);

      out.push({ href, status: okStatus || firstStatus, props });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * True when `xml` is a WebDAV multistatus document: its root element is
 * `multistatus` in the `DAV:` namespace. An HTML page or any other body is
 * not, even when the HTTP status was 2xx; a well-formed empty
 * `<multistatus/>` is.
 */
export function isMultistatusDocument(xml: string): boolean {
  if (typeof xml !== 'string') return false;
  let cursor = xml.startsWith('\uFEFF') ? 1 : 0;
  while (cursor < xml.length) {
    while (
      cursor < xml.length
      && (xml[cursor] === ' ' || xml[cursor] === '\t' || xml[cursor] === '\r' || xml[cursor] === '\n')
    ) {
      cursor += 1;
    }
    if (cursor >= xml.length) return false;
    if (xml.startsWith('<?', cursor)) {
      const end = xml.indexOf('?>', cursor + 2);
      if (end === -1) return false;
      cursor = end + 2;
      continue;
    }
    if (xml.startsWith('<!--', cursor)) {
      const end = xml.indexOf('-->', cursor + 4);
      if (end === -1) return false;
      cursor = end + 3;
      continue;
    }
    if (xml.slice(cursor, cursor + 9).toUpperCase() === '<!DOCTYPE') {
      const end = xml.indexOf('>', cursor + 9);
      if (end === -1) return false;
      cursor = end + 1;
      continue;
    }
    break;
  }
  if (cursor >= xml.length || xml[cursor] !== '<') return false;
  const gtIdx = xml.indexOf('>', cursor + 1);
  if (gtIdx === -1) return false;
  const openTag = xml.slice(cursor, gtIdx + 1);
  const root = /^<(?:([A-Za-z0-9_.-]+):)?multistatus(\s[^>]*)?\/?>$/.exec(openTag);
  if (!root) return false;
  const declaration = root[1] === undefined ? 'xmlns' : `xmlns:${root[1]}`;
  return new RegExp(`\\s${escapeRegExp(declaration)}\\s*=\\s*(["'])DAV:\\1`).test(root[2] ?? '');
}

/** True when a parsed `resourcetype` prop value (comma-joined local names) denotes a calendar collection. */
export function isCalendarResourceType(resourceTypeValue: string | undefined): boolean {
  if (!resourceTypeValue) return false;
  return resourceTypeValue.split(',').includes('calendar');
}

// ---------------------------------------------------------------------------
// iCalendar (calendar-data) parsing
// ---------------------------------------------------------------------------

/** One parsed VEVENT. `rrule` is the raw RRULE value, never expanded here. */
export interface CalDavEventRecord {
  readonly uid: string;
  readonly summary: string;
  /** Raw DTSTART value, e.g. "20260101T100000Z" or "20260101" for all-day. */
  readonly dtstart: string;
  /** Raw DTEND value; empty string when the event has no DTEND. */
  readonly dtend: string;
  readonly allDay: boolean;
  readonly location?: string;
  /** DTSTART's TZID parameter, when present (not applicable to UTC/all-day values). */
  readonly tzid?: string;
  readonly rrule?: string;
  /** Raw RECURRENCE-ID value: set on an override of one occurrence of a recurring event. */
  readonly recurrenceId?: string;
}

/**
 * Unfolds RFC 5545 folded lines: a CRLF (or bare LF/CR, servers are not all
 * strict) followed immediately by a single space or tab is a continuation
 * marker, not a line break. Removing exactly that newline-plus-one-character
 * sequence rejoins the folded line; anything after the fold point on the
 * continuation line is real content and must be preserved untouched.
 */
export function unfoldIcsLines(raw: string): string {
  return raw.replace(/(\r\n|\r|\n)[ \t]/g, '');
}

function unescapeIcsText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === 'n' || next === 'N') {
        out += '\n';
        i++;
        continue;
      }
      if (next === ',' || next === ';' || next === '\\') {
        out += next;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

interface IcsField {
  readonly value: string;
  readonly params: Readonly<Record<string, string>>;
}

function parseIcsLine(line: string): { readonly name: string; readonly field: IcsField } | null {
  if (!line) return null;
  const colonIndex = findUnquotedColon(line);
  if (colonIndex === -1) return null;
  const head = line.slice(0, colonIndex);
  const value = line.slice(colonIndex + 1);
  const parts = head.split(';');
  const name = (parts[0] ?? '').trim();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    let paramValue = part.slice(eq + 1).trim();
    if (paramValue.startsWith('"') && paramValue.endsWith('"') && paramValue.length >= 2) {
      paramValue = paramValue.slice(1, -1);
    }
    if (key) params[key] = paramValue;
  }
  return { name: name.toUpperCase(), field: { value, params } };
}

function buildEventRecord(fields: ReadonlyMap<string, IcsField>): CalDavEventRecord | null {
  const uid = fields.get('UID')?.value.trim();
  if (!uid) return null;
  const summaryField = fields.get('SUMMARY');
  const dtstartField = fields.get('DTSTART');
  const dtendField = fields.get('DTEND');
  const locationField = fields.get('LOCATION');
  const rruleField = fields.get('RRULE');
  const recurrenceIdField = fields.get('RECURRENCE-ID');

  const dtstart = dtstartField?.value ?? '';
  const allDay = dtstartField?.params['VALUE'] === 'DATE' || /^\d{8}$/.test(dtstart);
  const tzid = dtstartField?.params['TZID'];
  const location = locationField ? unescapeIcsText(locationField.value) : undefined;

  return {
    uid,
    summary: summaryField ? unescapeIcsText(summaryField.value) : '',
    dtstart,
    dtend: dtendField?.value ?? '',
    allDay,
    ...(location !== undefined ? { location } : {}),
    ...(tzid !== undefined ? { tzid } : {}),
    ...(rruleField !== undefined ? { rrule: rruleField.value } : {}),
    ...(recurrenceIdField !== undefined ? { recurrenceId: recurrenceIdField.value } : {}),
  };
}

/**
 * Parses every VEVENT block out of a raw iCalendar (`calendar-data`) payload.
 * Handles line unfolding first, then walks BEGIN:VEVENT/END:VEVENT blocks.
 * Events without a UID are dropped (UID is the only property this module
 * treats as mandatory). Never throws: malformed input yields an empty array.
 */
export function parseCalendarDataEvents(calendarData: string): CalDavEventRecord[] {
  if (typeof calendarData !== 'string' || calendarData.trim().length === 0) return [];
  try {
    const unfolded = unfoldIcsLines(calendarData);
    const lines = unfolded.split(/\r\n|\r|\n/);
    const events: CalDavEventRecord[] = [];
    let current: Map<string, IcsField> | null = null;
    // Lines inside a component nested in the VEVENT (a VALARM) carry their own
    // SUMMARY and DESCRIPTION, which must not replace the event's.
    let nestedDepth = 0;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (/^BEGIN:VEVENT$/i.test(line)) {
        current = new Map();
        nestedDepth = 0;
        continue;
      }
      if (/^END:VEVENT$/i.test(line)) {
        if (current) {
          const record = buildEventRecord(current);
          if (record) events.push(record);
        }
        current = null;
        continue;
      }
      if (!current || line.length === 0) continue;
      if (/^BEGIN:/i.test(line)) {
        nestedDepth += 1;
        continue;
      }
      if (/^END:/i.test(line)) {
        nestedDepth = Math.max(0, nestedDepth - 1);
        continue;
      }
      if (nestedDepth > 0) continue;
      const parsed = parseIcsLine(line);
      if (!parsed) continue;
      current.set(parsed.name, parsed.field);
    }
    return events;
  } catch {
    return [];
  }
}
