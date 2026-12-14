import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  CalendarAccountRegistry,
  type CalendarAccountCredentials,
  type CalendarAccountProvider,
  type CalendarAccountRecord,
  type CalendarSecretStorePort,
} from './accounts.ts';
import {
  assertSafeAttendeeEmail,
  deleteCaldavEvent,
  discoverCaldavCalendars,
  getCaldavEvent,
  isSafeAttendeeEmail,
  patchAttendeePartstatInIcs,
  putCaldavEvent,
  reportCaldavEvents,
  type RsvpStatus,
} from './caldav.ts';
import {
  isValidCalendarDate,
  isValidIanaTimeZone,
  parseIcsZonedDateTime,
  stepZonedWallClock,
  utcToZonedWallClock,
  zonedWallClockToUtcMs,
} from './timezone.ts';

export * from './accounts.ts';
export * from './caldav.ts';
export * from './timezone.ts';

export interface CalendarAttendee {
  readonly email: string;
  readonly name?: string | undefined;
  readonly status: RsvpStatus;
}

export interface CalendarEventRecord {
  readonly id: string;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
  readonly exdates?: readonly string[] | undefined;
  readonly rdates?: readonly string[] | undefined;
  readonly recurrenceId?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees?: readonly CalendarAttendee[] | undefined;
  readonly etag?: string | undefined;
  readonly remoteHref?: string | undefined;
  readonly remoteUid?: string | undefined;
  readonly accountId?: string | undefined;
  readonly untrustedExternal?: boolean | undefined;
}

const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))$/;

function parseStrictIso(iso: string, label: string): { readonly ms: number; readonly canonical: string } {
  const m = STRICT_ISO_RE.exec(iso.trim());
  if (!m) throw new Error(`Invalid ISO-8601 timestamp for ${label}: "${iso}"`);
  const year = Number.parseInt(m[1]!, 10);
  const month = Number.parseInt(m[2]!, 10);
  const day = Number.parseInt(m[3]!, 10);
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() + 1 !== month
    || checkDate.getUTCDate() !== day
  ) {
    throw new Error(`Impossible calendar date in ${label}: "${iso}"`);
  }
  const ms = Date.parse(iso.trim());
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO timestamp for ${label}: "${iso}"`);
  return { ms, canonical: new Date(ms).toISOString() };
}

/**
 * Fold an RFC 5545 content line at 75 UTF-8 octets without splitting multi-byte codepoints.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxBytes = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      out.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      maxBytes = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) out.push(current);
  return out.join('\r\n');
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

function parseIcsPropertyParams(headerLeft: string): {
  readonly name: string;
  readonly params: Record<string, string>;
  readonly quotedParams: ReadonlySet<string>;
} {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < headerLeft.length; i += 1) {
    const ch = headerLeft[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      segments.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current);

  const name = segments[0]!.trim().toUpperCase();
  const params: Record<string, string> = {};
  const quotedParams = new Set<string>();
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq > 0) {
      const k = seg.slice(0, eq).trim().toUpperCase();
      const rawVal = seg.slice(eq + 1).trim();
      if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
        params[k] = rawVal.slice(1, -1);
        quotedParams.add(k);
      } else {
        params[k] = rawVal;
      }
    }
  }
  return { name, params, quotedParams };
}

function normalizeRsvpStatus(raw?: string): RsvpStatus {
  const upper = (raw ?? 'NEEDS-ACTION').trim().toUpperCase();
  if (upper === 'ACCEPTED' || upper === 'DECLINED' || upper === 'TENTATIVE' || upper === 'NEEDS-ACTION') {
    return upper;
  }
  return 'NEEDS-ACTION';
}

/** Parse VEVENT blocks from an RFC 5545 iCalendar (`.ics`) payload including TZID, EXDATE, RDATE, RECURRENCE-ID, ORGANIZER, and ATTENDEE. */
/**
 * Parse an RFC 5545 §3.3.6 DURATION (`P1D`, `PT1H30M`, `P2W`, `-PT15M`) into milliseconds.
 */
export function parseICalDuration(value: string): number {
  const trimmed = value.trim();
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(trimmed);
  if (!match || trimmed.endsWith('T') || trimmed.replace(/^[+-]/, '') === 'P') {
    throw new Error(`Unrecognised iCalendar DURATION value: ${value}`);
  }
  const [, sign, weeks, days, hours, minutes, seconds] = match;
  const ms = (((Number(weeks ?? 0) * 7 + Number(days ?? 0)) * 24 + Number(hours ?? 0)) * 60 + Number(minutes ?? 0)) * 60_000
    + Number(seconds ?? 0) * 1000;
  return sign === '-' ? -ms : ms;
}

export function icsEventId(calendarId: string, uid: string): string {
  const calScope = createHash('sha256').update(calendarId).digest('hex').slice(0, 10);
  return `ics_${calScope}_${uid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}`;
}

export function parseIcsEvents(icsText: string, calendarId = 'imported'): Array<{
  readonly id?: string | undefined;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly timeZone?: string | undefined;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
  readonly exdates?: readonly string[] | undefined;
  readonly rdates?: readonly string[] | undefined;
  readonly recurrenceId?: string | undefined;
  readonly organizer?: string | undefined;
  readonly attendees?: readonly CalendarAttendee[] | undefined;
  readonly remoteUid?: string | undefined;
}> {
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events: Array<{
    readonly id?: string | undefined;
    readonly calendarId: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly timeZone?: string | undefined;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly rrule?: string | undefined;
    readonly exdates?: readonly string[] | undefined;
    readonly rdates?: readonly string[] | undefined;
    readonly recurrenceId?: string | undefined;
    readonly organizer?: string | undefined;
    readonly attendees?: readonly CalendarAttendee[] | undefined;
    readonly remoteUid?: string | undefined;
  }> = [];

  let inEvent = false;
  let childDepth = 0;
  let uid = '';
  let summary = '';
  let dtStartRaw = '';
  let dtStartTzid: string | undefined;
  let dtEndRaw = '';
  let dtEndTzid: string | undefined;
  let durationRaw = '';
  let location = '';
  let description = '';
  let rrule = '';
  let exdates: string[] = [];
  let rdates: string[] = [];
  let recurrenceId: string | undefined;
  let organizer: string | undefined;
  let attendees: CalendarAttendee[] = [];

  const unescapeIcs = (s: string): string =>
    s.replace(/\\([nN,\\;])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^BEGIN:VEVENT$/i.test(line)) {
      inEvent = true;
      childDepth = 0;
      uid = ''; summary = ''; dtStartRaw = ''; dtStartTzid = undefined; dtEndRaw = ''; dtEndTzid = undefined; durationRaw = '';
      location = ''; description = ''; rrule = ''; exdates = []; rdates = [];
      recurrenceId = undefined; organizer = undefined; attendees = [];
      continue;
    }
    if (/^END:VEVENT$/i.test(line)) {
      inEvent = false;
      childDepth = 0;
      const startParsed = parseIcsZonedDateTime(dtStartRaw, dtStartTzid);
      const trimmedSummary = unescapeIcs(summary).trim();
      if (trimmedSummary && startParsed) {
        const startMs = Date.parse(startParsed.iso);
        if (Number.isNaN(startMs)) continue;
        const endParsed = parseIcsZonedDateTime(dtEndRaw, dtEndTzid ?? dtStartTzid);
        let durationMs: number | undefined;
        if (!endParsed && durationRaw) {
          try {
            const parsedDur = parseICalDuration(durationRaw);
            if (parsedDur >= 0) durationMs = parsedDur;
          } catch {
            // Fall back to default 1h duration if DURATION is malformed
          }
        }
        const endIso = endParsed?.iso ?? new Date(startMs + (durationMs ?? 3_600_000)).toISOString();
        const endMs = Date.parse(endIso);
        if (Number.isNaN(endMs) || endMs < startMs) continue;
        const baseId = uid ? icsEventId(calendarId, uid) : undefined;
        const id = baseId && recurrenceId ? `${baseId}@${Date.parse(recurrenceId)}` : baseId;
        events.push({
          ...(id ? { id } : {}),
          calendarId,
          title: trimmedSummary,
          startIso: startParsed.iso,
          endIso,
          ...(startParsed.timeZone ? { timeZone: startParsed.timeZone } : {}),
          ...(location ? { location: unescapeIcs(location) } : {}),
          ...(description ? { notes: unescapeIcs(description) } : {}),
          ...(rrule ? { rrule } : {}),
          ...(exdates.length > 0 ? { exdates } : {}),
          ...(rdates.length > 0 ? { rdates } : {}),
          ...(recurrenceId ? { recurrenceId } : {}),
          ...(organizer ? { organizer } : {}),
          ...(attendees.length > 0 ? { attendees } : {}),
          ...(uid ? { remoteUid: uid } : {}),
        });
      }
      continue;
    }
    if (!inEvent) continue;
    if (/^BEGIN:/i.test(line)) {
      childDepth += 1;
      continue;
    }
    if (/^END:/i.test(line) && childDepth > 0) {
      childDepth -= 1;
      continue;
    }
    if (childDepth > 0) continue;
    const colon = findUnquotedColon(line);
    if (colon <= 0) continue;
    const { name, params, quotedParams } = parseIcsPropertyParams(line.slice(0, colon));
    const val = line.slice(colon + 1);
    if (name === 'UID') uid = val;
    else if (name === 'SUMMARY') summary = val;
    else if (name === 'DTSTART') { dtStartRaw = val; dtStartTzid = params['TZID']; }
    else if (name === 'DTEND') { dtEndRaw = val; dtEndTzid = params['TZID']; }
    else if (name === 'DURATION') durationRaw = val;
    else if (name === 'LOCATION') location = val;
    else if (name === 'DESCRIPTION') description = val;
    else if (name === 'RRULE') rrule = val;
    else if (name === 'EXDATE') {
      for (const item of val.split(',')) {
        const p = parseIcsZonedDateTime(item, params['TZID']);
        if (p) exdates.push(p.iso);
      }
    } else if (name === 'RDATE') {
      for (const item of val.split(',')) {
        const p = parseIcsZonedDateTime(item, params['TZID']);
        if (p) rdates.push(p.iso);
      }
    } else if (name === 'RECURRENCE-ID') {
      const p = parseIcsZonedDateTime(val, params['TZID']);
      if (p) recurrenceId = p.iso;
    } else if (name === 'ORGANIZER') {
      organizer = val.replace(/^mailto:/i, '').trim();
    } else if (name === 'ATTENDEE') {
      const email = val.replace(/^mailto:/i, '').trim();
      if (email && isSafeAttendeeEmail(email)) {
        const cnVal = params['CN'];
        attendees.push({
          email,
          ...(cnVal ? { name: quotedParams.has('CN') ? cnVal : unescapeIcs(cnVal) } : {}),
          status: normalizeRsvpStatus(params['PARTSTAT']),
        });
      }
    }
  }
  return events;
}

/** Serialize calendar events into an RFC 5545 iCalendar (`.ics`) document with 75-octet UTF-8 line folding. */
export function exportEventsToIcs(events: readonly CalendarEventRecord[]): string {
  const fmtUtc = (iso: string): string => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const fmtZoned = (iso: string, tz: string): string => {
    const p = utcToZonedWallClock(Date.parse(iso), tz);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${p.year}${pad(p.month)}${pad(p.day)}T${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
  };
  const stripCtl = (s: string): string => s.replace(/[\r\n\0]+/g, '');
  const esc = (s: string): string =>
    s.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GoodVibes//v4 Calendar//EN'];
  for (const e of events) {
    out.push('BEGIN:VEVENT');
    const baseIdForUid = !e.remoteUid && e.recurrenceId && e.id.includes('@')
      ? e.id.slice(0, e.id.lastIndexOf('@'))
      : e.id;
    const icsUid = e.remoteUid?.trim()
      ? stripCtl(e.remoteUid.trim())
      : `${stripCtl(baseIdForUid)}@goodvibes.local`;
    out.push(foldIcsLine(`UID:${icsUid}`));
    if (e.recurrenceId) {
      if (e.timeZone && isValidIanaTimeZone(e.timeZone)) {
        out.push(foldIcsLine(`RECURRENCE-ID;TZID=${stripCtl(e.timeZone)}:${fmtZoned(e.recurrenceId, e.timeZone)}`));
      } else {
        out.push(foldIcsLine(`RECURRENCE-ID:${fmtUtc(e.recurrenceId)}`));
      }
    }
    if (e.timeZone && isValidIanaTimeZone(e.timeZone)) {
      out.push(foldIcsLine(`DTSTART;TZID=${stripCtl(e.timeZone)}:${fmtZoned(e.startIso, e.timeZone)}`));
      out.push(foldIcsLine(`DTEND;TZID=${stripCtl(e.timeZone)}:${fmtZoned(e.endIso, e.timeZone)}`));
    } else {
      out.push(foldIcsLine(`DTSTART:${fmtUtc(e.startIso)}`));
      out.push(foldIcsLine(`DTEND:${fmtUtc(e.endIso)}`));
    }
    out.push(foldIcsLine(`SUMMARY:${esc(e.title)}`));
    if (e.location) out.push(foldIcsLine(`LOCATION:${esc(e.location)}`));
    if (e.notes) out.push(foldIcsLine(`DESCRIPTION:${esc(e.notes)}`));
    if (e.rrule) out.push(foldIcsLine(`RRULE:${stripCtl(e.rrule)}`));
    if (e.exdates && e.exdates.length > 0) {
      out.push(foldIcsLine(`EXDATE:${e.exdates.map(fmtUtc).join(',')}`));
    }
    if (e.rdates && e.rdates.length > 0) {
      out.push(foldIcsLine(`RDATE:${e.rdates.map(fmtUtc).join(',')}`));
    }
    if (e.organizer) out.push(foldIcsLine(`ORGANIZER:mailto:${stripCtl(e.organizer)}`));
    for (const att of e.attendees ?? []) {
      let cn = '';
      if (att.name) {
        const cleanName = stripCtl(att.name).replace(/"/g, "'");
        cn = /[;:,]/.test(cleanName) ? `;CN="${cleanName}"` : `;CN=${cleanName}`;
      }
      out.push(foldIcsLine(`ATTENDEE${cn};PARTSTAT=${att.status}:mailto:${stripCtl(att.email)}`));
    }
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR', '');
  return out.join('\r\n');
}

const RRULE_DAYS: Readonly<Record<string, number>> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/**
 * DST-aware RFC 5545 RRULE expander (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` with `INTERVAL`, `COUNT`,
 * `UNTIL`, `BYDAY`), honoring `event.timeZone`, `event.exdates`, `event.rdates`, and optional `overrideEpochs`.
 */
export function expandRruleOccurrences(
  event: CalendarEventRecord,
  fromMs: number,
  toMs: number,
  maxOccurrences = 200,
  overrideEpochs?: ReadonlySet<number>,
): CalendarEventRecord[] {
  const hasRdates = Boolean(event.rdates && event.rdates.length > 0);
  if (!event.rrule && !hasRdates) return [];

  const baseStart = Date.parse(event.startIso);
  const durationMs = Math.max(0, Date.parse(event.endIso) - baseStart);
  const excludedMs = new Set<number>();
  for (const ex of event.exdates ?? []) {
    const ms = Date.parse(ex);
    if (!Number.isNaN(ms)) excludedMs.add(ms);
  }
  if (overrideEpochs) {
    for (const ov of overrideEpochs) excludedMs.add(ov);
  }

  const results: CalendarEventRecord[] = [];
  const seenStarts = new Set<number>();

  if (!event.rrule) {
    if (!Number.isNaN(baseStart) && !excludedMs.has(baseStart)) {
      const seedEnd = baseStart + durationMs;
      if (seedEnd >= fromMs && baseStart <= toMs && results.length < maxOccurrences) {
        seenStarts.add(baseStart);
        results.push({
          ...event,
          id: event.id,
          startIso: new Date(baseStart).toISOString(),
          endIso: new Date(seedEnd).toISOString(),
        });
      }
    }
    const rdateEpochs = (event.rdates ?? [])
      .map((iso) => Date.parse(iso))
      .filter((ms) => !Number.isNaN(ms))
      .sort((a, b) => a - b);
    for (const ms of rdateEpochs) {
      if (excludedMs.has(ms) || seenStarts.has(ms)) continue;
      const occEnd = ms + durationMs;
      if (occEnd >= fromMs && ms <= toMs && results.length < maxOccurrences) {
        seenStarts.add(ms);
        results.push({
          ...event,
          id: ms === baseStart ? event.id : `${event.id}#${ms}`,
          startIso: new Date(ms).toISOString(),
          endIso: new Date(occEnd).toISOString(),
        });
      }
    }
    return results.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  }

  const parts = new Map<string, string>();
  for (const seg of event.rrule.toUpperCase().split(';')) {
    const eq = seg.indexOf('=');
    if (eq > 0) parts.set(seg.slice(0, eq).trim(), seg.slice(eq + 1).trim());
  }
  const freq = parts.get('FREQ');
  if (!freq || !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return [];
  const interval = Math.max(1, Number.parseInt(parts.get('INTERVAL') ?? '1', 10) || 1);
  const count = parts.has('COUNT') ? Math.max(1, Number.parseInt(parts.get('COUNT')!, 10) || 1) : Number.POSITIVE_INFINITY;
  const untilRaw = parts.get('UNTIL');
  let untilMs = toMs;
  if (untilRaw) {
    if (/^\d{8}$/.test(untilRaw)) {
      // Date-only UNTIL=YYYYMMDD is inclusive of the entire day (23:59:59.999)
      const y = Number.parseInt(untilRaw.slice(0, 4), 10);
      const mo = Number.parseInt(untilRaw.slice(4, 6), 10);
      const d = Number.parseInt(untilRaw.slice(6, 8), 10);
      if (isValidCalendarDate(y, mo, d)) {
        const tzUntil = event.timeZone && isValidIanaTimeZone(event.timeZone) ? event.timeZone : 'UTC';
        untilMs = zonedWallClockToUtcMs({ year: y, month: mo, day: d, hour: 23, minute: 59, second: 59 }, tzUntil) + 999;
      }
    } else {
      const untilParsed = parseIcsZonedDateTime(untilRaw, event.timeZone);
      if (untilParsed) untilMs = Date.parse(untilParsed.iso);
    }
  }
  const effectiveEndMs = Math.min(toMs, untilMs);
  const wkst = RRULE_DAYS[parts.get('WKST') ?? 'MO'] ?? 1;
  const byDaySpecs = parts.get('BYDAY')?.split(',').map((raw) => {
    const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(raw.trim());
    if (!m) return null;
    return { ord: m[1] ? Number.parseInt(m[1], 10) : undefined, dow: RRULE_DAYS[m[2]!]! };
  }).filter((x): x is { ord: number | undefined; dow: number } => x !== null);
  const parseIntList = (key: string): number[] | undefined => {
    const raw = parts.get(key);
    if (!raw) return undefined;
    const nums = raw.split(',').map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n !== 0);
    return nums.length > 0 ? nums : undefined;
  };
  const byMonth = parseIntList('BYMONTH')?.filter((m) => m >= 1 && m <= 12);
  const byMonthDay = parseIntList('BYMONTHDAY')?.filter((d) => d >= -31 && d <= 31);
  const byYearDay = parseIntList('BYYEARDAY')?.filter((d) => d >= -366 && d <= 366);
  const bySetPos = parseIntList('BYSETPOS')?.filter((p) => p >= -366 && p <= 366);

  const tz = event.timeZone && isValidIanaTimeZone(event.timeZone) ? event.timeZone : 'UTC';
  const baseWall = utcToZonedWallClock(baseStart, tz);

  let produced = 0;

  let startStep = 0;
  if (!Number.isFinite(count) && fromMs > baseStart + durationMs) {
    const gapMs = fromMs - baseStart - durationMs;
    if (freq === 'DAILY') startStep = Math.max(0, Math.floor(gapMs / (86_400_000 * interval)) - 1);
    else if (freq === 'WEEKLY') startStep = Math.max(0, Math.floor(gapMs / (7 * 86_400_000 * interval)) - 1);
    else if (freq === 'MONTHLY') startStep = Math.max(0, Math.floor(gapMs / (31 * 86_400_000 * interval)) - 1);
    else if (freq === 'YEARLY') startStep = Math.max(0, Math.floor(gapMs / (366 * 86_400_000 * interval)) - 1);
  }

  const resolveMonthDays = (year: number, month: number, specs: readonly number[]): number[] => {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const set = new Set<number>();
    for (const d of specs) {
      const resolved = d > 0 ? d : daysInMonth + 1 + d;
      if (resolved >= 1 && resolved <= daysInMonth) set.add(resolved);
    }
    return [...set].sort((a, b) => a - b);
  };

  const resolveByDayInMonth = (
    year: number,
    month: number,
    specs: readonly { readonly ord: number | undefined; readonly dow: number }[],
  ): Set<number> => {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const matchedDays = new Set<number>();
    for (const spec of specs) {
      const matching: number[] = [];
      for (let day = 1; day <= daysInMonth; day++) {
        if (new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay() === spec.dow) {
          matching.push(day);
        }
      }
      if (spec.ord === undefined) {
        for (const d of matching) matchedDays.add(d);
      } else if (spec.ord > 0 && spec.ord <= matching.length) {
        matchedDays.add(matching[spec.ord - 1]!);
      } else if (spec.ord < 0 && Math.abs(spec.ord) <= matching.length) {
        matchedDays.add(matching[matching.length + spec.ord]!);
      }
    }
    return matchedDays;
  };

  for (let step = startStep; step < startStep + 5_000 && produced < count && results.length < maxOccurrences; step += 1) {
    const anchorMs = stepZonedWallClock(baseWall, freq as 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY', step * interval, tz);
    const periodPadMs = freq === 'DAILY' ? 0 : freq === 'WEEKLY' ? 7 * 86_400_000 : freq === 'MONTHLY' ? 31 * 86_400_000 : 366 * 86_400_000;
    if (anchorMs - periodPadMs > effectiveEndMs) break;
    const anchorWall = utcToZonedWallClock(anchorMs, tz);
    let candidateMsList: number[] = [];

    if (freq === 'YEARLY' && byYearDay && byYearDay.length > 0) {
      const isLeap = (anchorWall.year % 4 === 0 && anchorWall.year % 100 !== 0) || anchorWall.year % 400 === 0;
      const daysInYear = isLeap ? 366 : 365;
      const jan1 = Date.UTC(anchorWall.year, 0, 1, 12, 0, 0);
      const days = [...new Set(byYearDay.map((d) => (d > 0 ? d : daysInYear + 1 + d)).filter((d) => d >= 1 && d <= daysInYear))].sort((a, b) => a - b);
      for (const yd of days) {
        const d = new Date(jan1 + (yd - 1) * 86_400_000);
        const occMs = zonedWallClockToUtcMs(
          { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: baseWall.hour, minute: baseWall.minute, second: baseWall.second },
          tz,
        );
        candidateMsList.push(occMs);
      }
      if (byMonth && byMonth.length > 0) {
        const mSet = new Set(byMonth);
        candidateMsList = candidateMsList.filter((ms) => mSet.has(utcToZonedWallClock(ms, tz).month));
      }
      if (byMonthDay && byMonthDay.length > 0) {
        candidateMsList = candidateMsList.filter((ms) => {
          const w = utcToZonedWallClock(ms, tz);
          return resolveMonthDays(w.year, w.month, byMonthDay).includes(w.day);
        });
      }
      if (byDaySpecs && byDaySpecs.length > 0) {
        const allowedDows = new Set(byDaySpecs.map((s) => s.dow));
        candidateMsList = candidateMsList.filter((ms) => {
          const w = utcToZonedWallClock(ms, tz);
          const dow = new Date(Date.UTC(w.year, w.month - 1, w.day, 12, 0, 0)).getUTCDay();
          return allowedDows.has(dow);
        });
      }
    } else if (freq === 'YEARLY' && !byMonth && !byMonthDay && byDaySpecs && byDaySpecs.length > 0) {
      const isLeap = (anchorWall.year % 4 === 0 && anchorWall.year % 100 !== 0) || anchorWall.year % 400 === 0;
      const daysInYear = isLeap ? 366 : 365;
      const jan1 = Date.UTC(anchorWall.year, 0, 1, 12, 0, 0);
      const matchedDayOffsets = new Set<number>();
      for (const spec of byDaySpecs) {
        const matching: number[] = [];
        for (let offset = 0; offset < daysInYear; offset += 1) {
          const d = new Date(jan1 + offset * 86_400_000);
          if (d.getUTCDay() === spec.dow) {
            matching.push(offset);
          }
        }
        if (spec.ord === undefined) {
          for (const off of matching) matchedDayOffsets.add(off);
        } else if (spec.ord > 0 && spec.ord <= matching.length) {
          matchedDayOffsets.add(matching[spec.ord - 1]!);
        } else if (spec.ord < 0 && Math.abs(spec.ord) <= matching.length) {
          matchedDayOffsets.add(matching[matching.length + spec.ord]!);
        }
      }
      for (const offset of [...matchedDayOffsets].sort((a, b) => a - b)) {
        const d = new Date(jan1 + offset * 86_400_000);
        candidateMsList.push(zonedWallClockToUtcMs(
          {
            year: d.getUTCFullYear(),
            month: d.getUTCMonth() + 1,
            day: d.getUTCDate(),
            hour: baseWall.hour,
            minute: baseWall.minute,
            second: baseWall.second,
          },
          tz,
        ));
      }
    } else if (freq === 'YEARLY' && (byMonth || byMonthDay || (byDaySpecs && byDaySpecs.length > 0))) {
      const targetMonths = byMonth ?? [baseWall.month];
      for (const mo of [...new Set(targetMonths)].sort((a, b) => a - b)) {
        const daysInMonth = new Date(Date.UTC(anchorWall.year, mo, 0)).getUTCDate();
        let days: number[];
        if (byMonthDay && byMonthDay.length > 0 && byDaySpecs && byDaySpecs.length > 0) {
          const mdDays = resolveMonthDays(anchorWall.year, mo, byMonthDay);
          const bdSet = resolveByDayInMonth(anchorWall.year, mo, byDaySpecs);
          days = mdDays.filter((d) => bdSet.has(d));
        } else if (byMonthDay && byMonthDay.length > 0) {
          days = resolveMonthDays(anchorWall.year, mo, byMonthDay);
        } else if (byDaySpecs && byDaySpecs.length > 0) {
          days = [...resolveByDayInMonth(anchorWall.year, mo, byDaySpecs)].sort((a, b) => a - b);
        } else {
          days = [Math.min(baseWall.day, daysInMonth)];
        }
        for (const day of days) {
          candidateMsList.push(zonedWallClockToUtcMs(
            { year: anchorWall.year, month: mo, day, hour: baseWall.hour, minute: baseWall.minute, second: baseWall.second },
            tz,
          ));
        }
      }
    } else if (freq === 'WEEKLY' && byDaySpecs && byDaySpecs.length > 0) {
      const anchorDayUtc = new Date(Date.UTC(anchorWall.year, anchorWall.month - 1, anchorWall.day, 12, 0, 0));
      const weekStartOffset = -((anchorDayUtc.getUTCDay() - wkst + 7) % 7);
      const uniqueDows = [...new Set(byDaySpecs.map((s) => s.dow))].sort((a, b) => ((a - wkst + 7) % 7) - ((b - wkst + 7) % 7));
      for (const dow of uniqueDows) {
        const d = new Date(anchorDayUtc.getTime());
        d.setUTCDate(d.getUTCDate() + weekStartOffset + ((dow - wkst + 7) % 7));
        const occMs = zonedWallClockToUtcMs(
          { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: baseWall.hour, minute: baseWall.minute, second: baseWall.second },
          tz,
        );
        candidateMsList.push(occMs);
      }
      if (byMonthDay && byMonthDay.length > 0) {
        candidateMsList = candidateMsList.filter((ms) => {
          const w = utcToZonedWallClock(ms, tz);
          return resolveMonthDays(w.year, w.month, byMonthDay).includes(w.day);
        });
      }
    } else if (freq === 'MONTHLY' && ((byMonthDay && byMonthDay.length > 0) || (byDaySpecs && byDaySpecs.length > 0))) {
      let days: number[];
      if (byMonthDay && byMonthDay.length > 0 && byDaySpecs && byDaySpecs.length > 0) {
        const mdDays = resolveMonthDays(anchorWall.year, anchorWall.month, byMonthDay);
        const bdSet = resolveByDayInMonth(anchorWall.year, anchorWall.month, byDaySpecs);
        days = mdDays.filter((d) => bdSet.has(d));
      } else if (byMonthDay && byMonthDay.length > 0) {
        days = resolveMonthDays(anchorWall.year, anchorWall.month, byMonthDay);
      } else {
        days = [...resolveByDayInMonth(anchorWall.year, anchorWall.month, byDaySpecs!)].sort((a, b) => a - b);
      }
      for (const day of days) {
        const occMs = zonedWallClockToUtcMs(
          { year: anchorWall.year, month: anchorWall.month, day, hour: baseWall.hour, minute: baseWall.minute, second: baseWall.second },
          tz,
        );
        candidateMsList.push(occMs);
      }
    } else {
      candidateMsList.push(anchorMs);
      if (byMonthDay && byMonthDay.length > 0) {
        candidateMsList = candidateMsList.filter((ms) => {
          const w = utcToZonedWallClock(ms, tz);
          return resolveMonthDays(w.year, w.month, byMonthDay).includes(w.day);
        });
      }
      if (byDaySpecs && byDaySpecs.length > 0) {
        const allowedDows = new Set(byDaySpecs.map((s) => s.dow));
        candidateMsList = candidateMsList.filter((ms) => {
          const w = utcToZonedWallClock(ms, tz);
          const dow = new Date(Date.UTC(w.year, w.month - 1, w.day, 12, 0, 0)).getUTCDay();
          return allowedDows.has(dow);
        });
      }
    }

    // Apply BYMONTH filter when combined with non-YEARLY frequencies
    if (byMonth && freq !== 'YEARLY') {
      const monthSet = new Set(byMonth);
      candidateMsList = candidateMsList.filter((ms) => monthSet.has(utcToZonedWallClock(ms, tz).month));
    }

    // Apply BYSETPOS slicing over the sorted period candidates
    candidateMsList = [...new Set(candidateMsList)].sort((a, b) => a - b);
    if (bySetPos && bySetPos.length > 0 && candidateMsList.length > 0) {
      const selected: number[] = [];
      for (const pos of bySetPos) {
        const idx = pos > 0 ? pos - 1 : candidateMsList.length + pos;
        if (idx >= 0 && idx < candidateMsList.length) {
          selected.push(candidateMsList[idx]!);
        }
      }
      candidateMsList = [...new Set(selected)].sort((a, b) => a - b);
    }
    candidateMsList = candidateMsList.filter((ms) => ms >= baseStart);

    for (const occStart of candidateMsList) {
      if (occStart > effectiveEndMs) break;
      produced += 1;
      if (produced > count) break;
      if (excludedMs.has(occStart) || seenStarts.has(occStart)) continue;
      const occEnd = occStart + durationMs;
      if (occEnd >= fromMs && occStart <= toMs) {
        seenStarts.add(occStart);
        results.push({
          ...event,
          id: step === 0 && occStart === baseStart ? event.id : `${event.id}#${occStart}`,
          startIso: new Date(occStart).toISOString(),
          endIso: new Date(occEnd).toISOString(),
        });
      }
    }
    if (candidateMsList.length > 0 && candidateMsList[candidateMsList.length - 1]! > effectiveEndMs) break;
  }

  // Include explicit RDATE additions
  for (const rdateIso of event.rdates ?? []) {
    const ms = Date.parse(rdateIso);
    if (Number.isNaN(ms) || excludedMs.has(ms) || seenStarts.has(ms)) continue;
    const occEnd = ms + durationMs;
    if (occEnd >= fromMs && ms <= toMs && results.length < maxOccurrences) {
      seenStarts.add(ms);
      results.push({
        ...event,
        id: `${event.id}#${ms}`,
        startIso: new Date(ms).toISOString(),
        endIso: new Date(occEnd).toISOString(),
      });
    }
  }

  return results.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
}

export class CalendarStore {
  readonly accounts: CalendarAccountRegistry;

  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly secretStore?: CalendarSecretStorePort | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly exposure?: ExposureTracker | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
    },
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_calendar_events (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL,
        title TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        start_iso TEXT NOT NULL,
        end_iso TEXT NOT NULL,
        location TEXT,
        notes TEXT,
        rrule TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_start ON mod_calendar_events(start_ms);
    `);
    this.ensureAdditiveColumns();
    this.accounts = new CalendarAccountRegistry(
      this.db,
      this.options?.secretStore,
      this.options?.fetchImpl ?? fetch,
      this.options?.dnsLookupFn,
      this.options?.getExtraSecrets,
    );
  }

  private ensureAdditiveColumns(): void {
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_calendar_events)').all().map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ['rrule', 'TEXT'],
      ['time_zone', 'TEXT'],
      ['exdates_json', 'TEXT'],
      ['rdates_json', 'TEXT'],
      ['recurrence_id', 'TEXT'],
      ['organizer', 'TEXT'],
      ['attendees_json', 'TEXT'],
      ['etag', 'TEXT'],
      ['remote_href', 'TEXT'],
      ['remote_uid', 'TEXT'],
      ['account_id', 'TEXT'],
      ['untrusted_external', 'INTEGER DEFAULT 0'],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE mod_calendar_events ADD COLUMN ${col} ${def}`);
    }
  }

  private lookupVault(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim()
      || this.options?.secretStore?.get(key)?.trim()
      || undefined;
  }

  private lookupEnv(key: string): string | undefined {
    return process.env[key]?.trim() || undefined;
  }

  private lookup(key: string): string | undefined {
    return this.lookupVault(key) ?? this.lookupEnv(key);
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  private mapRow(r: {
    id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
    location: string | null; notes: string | null; rrule: string | null; time_zone?: string | null;
    exdates_json?: string | null; rdates_json?: string | null; recurrence_id?: string | null;
    organizer?: string | null; attendees_json?: string | null; etag?: string | null;
    remote_href?: string | null; remote_uid?: string | null; account_id?: string | null; untrusted_external?: number | null;
  }): CalendarEventRecord {
    const parseJson = <T>(raw: string | null | undefined): T | undefined => {
      if (!raw) return undefined;
      try { return JSON.parse(raw) as T; } catch { return undefined; }
    };
    const exdates = parseJson<string[]>(r.exdates_json);
    const rdates = parseJson<string[]>(r.rdates_json);
    const attendees = parseJson<CalendarAttendee[]>(r.attendees_json);
    return {
      id: r.id,
      calendarId: r.calendar_id,
      title: r.title,
      startIso: r.start_iso,
      endIso: r.end_iso,
      ...(r.time_zone ? { timeZone: r.time_zone } : {}),
      ...(r.location !== null ? { location: r.location } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
      ...(r.rrule !== null ? { rrule: r.rrule } : {}),
      ...(exdates && exdates.length > 0 ? { exdates } : {}),
      ...(rdates && rdates.length > 0 ? { rdates } : {}),
      ...(r.recurrence_id ? { recurrenceId: r.recurrence_id } : {}),
      ...(r.organizer ? { organizer: r.organizer } : {}),
      ...(attendees && attendees.length > 0 ? { attendees } : {}),
      ...(r.etag ? { etag: r.etag } : {}),
      ...(r.remote_href ? { remoteHref: r.remote_href } : {}),
      ...(r.remote_uid ? { remoteUid: r.remote_uid } : {}),
      ...(r.account_id ? { accountId: r.account_id } : {}),
      ...(r.untrusted_external ? { untrustedExternal: true } : {}),
    };
  }

  private recordReadExposure(ev: CalendarEventRecord, sessionId?: string): void {
    if (!sessionId) return;
    if (ev.untrustedExternal || ev.organizer) {
      const origin = ev.organizer ? `calendar:${ev.organizer}` : `calendar:${ev.calendarId}`;
      this.options?.exposure?.record(sessionId, 'calendar', origin);
      const taintText = [
        ev.title,
        ev.location,
        ev.notes,
        ev.organizer,
        ...(ev.attendees ?? []).flatMap((a) => [a.name, a.email]),
      ].filter(Boolean).join('\n');
      this.options?.taintLedger?.recordRead(sessionId, 'calendar', origin, taintText);
    }
  }

  upsert(input: {
    readonly id?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly timeZone?: string | undefined;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly rrule?: string | undefined;
    readonly exdates?: readonly string[] | undefined;
    readonly rdates?: readonly string[] | undefined;
    readonly recurrenceId?: string | undefined;
    readonly organizer?: string | undefined;
    readonly attendees?: readonly CalendarAttendee[] | undefined;
    readonly etag?: string | undefined;
    readonly remoteHref?: string | undefined;
    readonly remoteUid?: string | undefined;
    readonly accountId?: string | undefined;
    readonly untrustedExternal?: boolean | undefined;
  }): CalendarEventRecord {
    const start = parseStrictIso(input.startIso, 'startIso');
    const end = parseStrictIso(input.endIso, 'endIso');
    if (end.ms < start.ms) throw new Error('Calendar event endIso cannot precede startIso');
    const extra = this.extraSecrets();
    const id = input.id?.trim() || `cal_${randomUUID().slice(0, 10)}`;
    if (/[\r\n\0]/.test(id)) throw new Error('Calendar event id cannot contain control characters');
    const calendarId = redactLocalText(input.calendarId?.trim() || 'primary', extra);
    const title = redactLocalText(input.title.trim(), extra);
    if (!title) throw new Error('Calendar event title cannot be empty');
    const location = input.location !== undefined ? redactLocalText(input.location.trim(), extra) : undefined;
    const notes = input.notes !== undefined ? redactLocalText(input.notes, extra) : undefined;
    const rawRrule = input.rrule !== undefined && input.rrule.trim() ? input.rrule.trim().toUpperCase() : undefined;
    if (rawRrule && /[\r\n\0]/.test(rawRrule)) throw new Error('Calendar event rrule cannot contain control characters');
    const timeZone = input.timeZone && isValidIanaTimeZone(input.timeZone) ? input.timeZone.trim() : undefined;
    const exdates = input.exdates && input.exdates.length > 0
      ? input.exdates.map((ex, i) => parseStrictIso(ex, `exdates[${i}]`).canonical)
      : undefined;
    const rdates = input.rdates && input.rdates.length > 0
      ? input.rdates.map((rd, i) => parseStrictIso(rd, `rdates[${i}]`).canonical)
      : undefined;
    const recurrenceId = input.recurrenceId !== undefined
      ? parseStrictIso(input.recurrenceId, 'recurrenceId').canonical
      : undefined;
    const attendees = input.attendees && input.attendees.length > 0
      ? input.attendees.map((att) => ({
          ...att,
          email: assertSafeAttendeeEmail(att.email),
          ...(att.name !== undefined ? { name: redactLocalText(att.name.trim(), extra) } : {}),
        }))
      : undefined;

    const existingCal = this.db.query<{ calendar_id: string }, [string]>(
      'SELECT calendar_id FROM mod_calendar_events WHERE id = ?',
    ).get(id);
    if (existingCal && existingCal.calendar_id !== calendarId) {
      throw new Error(
        `Refused overwriting calendar event "${id}" owned by calendar "${existingCal.calendar_id}" from calendar "${calendarId}".`,
      );
    }

    this.db.query(`
      INSERT INTO mod_calendar_events
        (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes, rrule, time_zone, exdates_json, rdates_json, recurrence_id, organizer, attendees_json, etag, remote_href, remote_uid, account_id, untrusted_external)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        calendar_id = excluded.calendar_id,
        title = excluded.title,
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        start_iso = excluded.start_iso,
        end_iso = excluded.end_iso,
        location = excluded.location,
        notes = excluded.notes,
        rrule = excluded.rrule,
        time_zone = excluded.time_zone,
        exdates_json = excluded.exdates_json,
        rdates_json = excluded.rdates_json,
        recurrence_id = excluded.recurrence_id,
        organizer = excluded.organizer,
        attendees_json = excluded.attendees_json,
        etag = excluded.etag,
        remote_href = excluded.remote_href,
        remote_uid = excluded.remote_uid,
        account_id = excluded.account_id,
        untrusted_external = CASE WHEN mod_calendar_events.untrusted_external = 1 THEN 1 ELSE excluded.untrusted_external END
    `).run(
      id,
      calendarId,
      title,
      start.ms,
      end.ms,
      start.canonical,
      end.canonical,
      location ?? null,
      notes ?? null,
      rawRrule ?? null,
      timeZone ?? null,
      exdates ? JSON.stringify(exdates) : null,
      rdates ? JSON.stringify(rdates) : null,
      recurrenceId ?? null,
      input.organizer ? redactLocalText(input.organizer.trim(), extra) : null,
      attendees ? JSON.stringify(attendees) : null,
      input.etag ?? null,
      input.remoteHref ?? null,
      input.remoteUid ?? null,
      input.accountId ?? null,
      input.untrustedExternal ? 1 : 0,
    );
    return this.get(id)!;
  }

  get(id: string, sessionId?: string): CalendarEventRecord | null {
    const r = this.db.query<
      {
        id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
        location: string | null; notes: string | null; rrule: string | null; time_zone: string | null;
        exdates_json: string | null; rdates_json: string | null; recurrence_id: string | null;
        organizer: string | null; attendees_json: string | null; etag: string | null;
        remote_href: string | null; remote_uid: string | null; account_id: string | null; untrusted_external: number | null;
      },
      [string]
    >('SELECT * FROM mod_calendar_events WHERE id = ?').get(id);
    if (!r) return null;
    const ev = this.mapRow(r);
    this.recordReadExposure(ev, sessionId);
    return ev;
  }

  range(fromIso: string, toIso: string, calendarId?: string, limit = 500, sessionId?: string): CalendarEventRecord[] {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 500)));
    type RawEventRow = {
      id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
      location: string | null; notes: string | null; rrule: string | null; time_zone: string | null;
      exdates_json: string | null; rdates_json: string | null; recurrence_id: string | null;
      organizer: string | null; attendees_json: string | null; etag: string | null;
      remote_href: string | null; remote_uid: string | null; account_id: string | null; untrusted_external: number | null;
    };

    const nonRecurringRows = this.db.query<RawEventRow, [number, number, string | null, string | null, number]>(
      'SELECT * FROM mod_calendar_events WHERE rrule IS NULL AND rdates_json IS NULL AND end_ms >= ? AND start_ms <= ? AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC LIMIT ?',
    ).all(from.ms, to.ms, calendarId ?? null, calendarId ?? null, clampedLimit);

    const recurringRows = this.db.query<RawEventRow, [number, string | null, string | null, number]>(
      'SELECT * FROM mod_calendar_events WHERE ((rrule IS NOT NULL AND start_ms <= ?) OR rdates_json IS NOT NULL) AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC LIMIT ?',
    ).all(to.ms, calendarId ?? null, calendarId ?? null, 2000);

    // Also fetch RECURRENCE-ID overrides whose rescheduled time moved outside [from, to] so we never emit ghost original slots
    const overrideRows = this.db.query<
      { id: string; recurrence_id: string; remote_uid: string | null },
      [string | null, string | null]
    >(
      'SELECT id, recurrence_id, remote_uid FROM mod_calendar_events WHERE recurrence_id IS NOT NULL AND (? IS NULL OR calendar_id = ?)',
    ).all(calendarId ?? null, calendarId ?? null);
    const overridesByBase = new Map<string, Set<number>>();
    const addOverrideKey = (key: string, ms: number): void => {
      const set = overridesByBase.get(key) ?? new Set<number>();
      set.add(ms);
      overridesByBase.set(key, set);
    };
    for (const ov of overrideRows) {
      const ms = Date.parse(ov.recurrence_id);
      if (Number.isNaN(ms)) continue;
      const atIdx = ov.id.lastIndexOf('@');
      const base = atIdx > 0 ? ov.id.slice(0, atIdx) : ov.id;
      addOverrideKey(base, ms);
      if (ov.remote_uid) {
        addOverrideKey(ov.remote_uid, ms);
      }
    }

    const out: CalendarEventRecord[] = nonRecurringRows.map((r) => this.mapRow(r));
    for (const row of recurringRows) {
      const rec = this.mapRow(row);
      if (rec.rrule || (rec.rdates && rec.rdates.length > 0)) {
        const byId = overridesByBase.get(rec.id);
        const byRemoteUid = rec.remoteUid ? overridesByBase.get(rec.remoteUid) : undefined;
        let mergedOverrides: ReadonlySet<number> | undefined;
        if (byId && byRemoteUid) {
          mergedOverrides = new Set<number>([...byId, ...byRemoteUid]);
        } else {
          mergedOverrides = byId ?? byRemoteUid;
        }
        out.push(...expandRruleOccurrences(rec, from.ms, to.ms, 200, mergedOverrides));
      } else if (Date.parse(rec.endIso) >= from.ms && Date.parse(rec.startIso) <= to.ms) {
        out.push(rec);
      }
    }
    const sorted = out
      .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso) || a.id.localeCompare(b.id))
      .slice(0, clampedLimit);
    if (sessionId) {
      for (const ev of sorted) this.recordReadExposure(ev, sessionId);
    }
    return sorted;
  }

  rsvp(eventId: string, attendeeEmail: string, status: RsvpStatus): CalendarEventRecord {
    const safeEmail = assertSafeAttendeeEmail(attendeeEmail);
    const existing = this.get(eventId);
    if (!existing) throw new Error(`Calendar event not found: ${eventId}`);
    const target = safeEmail.toLowerCase();
    const list = [...(existing.attendees ?? [])];
    const idx = list.findIndex((a) => a.email.toLowerCase() === target);
    if (idx !== -1) {
      list[idx] = { ...list[idx]!, status };
    } else {
      list.push({ email: safeEmail, status });
    }
    return this.upsert({ ...existing, attendees: list });
  }

  private resolvePinnedGlobalCaldavCreds(targetOrigin: string): { readonly username: string; readonly password: string } | null {
    const vaultPassword = this.lookupVault('CALDAV_PASSWORD');
    if (vaultPassword) {
      const vaultUrl = this.lookupVault('CALDAV_URL');
      if (!vaultUrl) return null;
      const safeVaultUrl = assertSafeServiceBaseUrl(vaultUrl, 'CALDAV_URL', { preserveTrailingSlash: true });
      if (new URL(safeVaultUrl).origin !== targetOrigin) return null;
      return {
        username: this.lookupVault('CALDAV_USERNAME') ?? this.lookupEnv('CALDAV_USERNAME') ?? '',
        password: vaultPassword,
      };
    }
    const envUrl = this.lookupEnv('CALDAV_URL');
    if (!envUrl) return null;
    const safeEnvUrl = assertSafeServiceBaseUrl(envUrl, 'CALDAV_URL', { preserveTrailingSlash: true });
    if (new URL(safeEnvUrl).origin !== targetOrigin) return null;
    return {
      username: this.lookupEnv('CALDAV_USERNAME') ?? '',
      password: this.lookupEnv('CALDAV_PASSWORD') ?? '',
    };
  }

  private resolveAccountCaldavConfig(acc: CalendarAccountRecord): {
    readonly baseUrl: string;
    readonly username: string;
    readonly password: string;
    readonly fetchImpl: typeof fetch | undefined;
    readonly dnsLookupFn: DnsLookupFn | undefined;
    readonly extraSecrets: readonly string[] | undefined;
  } {
    if (!acc.caldavUrl?.trim()) {
      throw new Error(
        `CalDAV account "${acc.id}" is missing a configured caldavUrl; refusing to send credentials to an unpinned endpoint.`,
      );
    }
    const safeBaseUrl = assertSafeServiceBaseUrl(acc.caldavUrl, 'CalDAV URL', { preserveTrailingSlash: true });
    const creds = this.accounts.readCredentials(acc.id);
    const pinnedGlobal = creds ? null : this.resolvePinnedGlobalCaldavCreds(new URL(safeBaseUrl).origin);
    return {
      baseUrl: safeBaseUrl,
      username: creds?.username ?? pinnedGlobal?.username ?? '',
      password: creds?.password ?? pinnedGlobal?.password ?? '',
      fetchImpl: this.options?.fetchImpl,
      dnsLookupFn: this.options?.dnsLookupFn,
      extraSecrets: this.extraSecrets(),
    };
  }

  /** Update attendee RSVP locally AND propagate to remote provider (Google Calendar / MS Graph / CalDAV PUT) when linked to an account. */
  async rsvpWithSync(eventId: string, attendeeEmail: string, status: RsvpStatus): Promise<CalendarEventRecord> {
    const safeEmail = assertSafeAttendeeEmail(attendeeEmail);
    const existing = this.get(eventId);
    if (!existing) throw new Error(`Calendar event not found: ${eventId}`);
    let updatedEtag = existing.etag;
    if (existing.accountId) {
      const acc = this.accounts.getAccount(existing.accountId);
      if (acc?.provider === 'google-oauth' && existing.id.startsWith('gcal_')) {
        await this.accounts.rsvpGoogleEvent(acc.id, existing.id.slice(5), safeEmail, status, existing.calendarId || 'primary');
      } else if (acc?.provider === 'msgraph-oauth' && existing.id.startsWith('msgraph_')) {
        await this.accounts.rsvpMicrosoftGraphEvent(acc.id, existing.id.slice(8), status);
      } else if (acc?.provider === 'caldav' && existing.remoteHref) {
        const caldavCfg = this.resolveAccountCaldavConfig(acc);
        const remote = await getCaldavEvent(caldavCfg, existing.remoteHref);
        const baseIcs = /BEGIN:VEVENT/i.test(remote.icsData) ? remote.icsData : exportEventsToIcs([existing]);
        const ics = patchAttendeePartstatInIcs(baseIcs, safeEmail, status);
        const putRes = await putCaldavEvent(
          caldavCfg,
          existing.remoteHref,
          ics,
          remote.etag ?? existing.etag,
        );
        if (putRes.etag) updatedEtag = putRes.etag;
      }
    }
    const updated = this.rsvp(eventId, safeEmail, status);
    return updatedEtag !== updated.etag ? this.upsert({ ...updated, etag: updatedEtag }) : updated;
  }

  importIcs(icsText: string, calendarId = 'imported', untrustedExternal = false): { readonly imported: number } {
    const parsed = parseIcsEvents(icsText, calendarId);
    for (const ev of parsed) {
      this.upsert({ ...ev, untrustedExternal });
    }
    return { imported: parsed.length };
  }

  exportIcs(fromIso: string, toIso: string, calendarId?: string, sessionId?: string): string {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');

    type RawRow = {
      id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
      location: string | null; notes: string | null; rrule: string | null; time_zone: string | null;
      exdates_json: string | null; rdates_json: string | null; recurrence_id: string | null;
      organizer: string | null; attendees_json: string | null; etag: string | null;
      remote_href: string | null; remote_uid: string | null; account_id: string | null; untrusted_external: number | null;
    };

    // Export raw stored events overlapping [from, to] + recurring masters (without expanding occurrences
    // so RRULE is never duplicated onto every instance) + any RECURRENCE-ID overrides of those masters.
    const baseRows = this.db.query<RawRow, [number, number, number, string | null, string | null]>(
      'SELECT * FROM mod_calendar_events WHERE ((end_ms >= ? AND start_ms <= ?) OR (rrule IS NOT NULL AND start_ms <= ?) OR rdates_json IS NOT NULL) AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC',
    ).all(from.ms, to.ms, to.ms, calendarId ?? null, calendarId ?? null);

    const byId = new Map<string, CalendarEventRecord>();
    const masterIds = new Set<string>();
    const masterUids = new Set<string>();
    for (const row of baseRows) {
      const ev = this.mapRow(row);
      byId.set(ev.id, ev);
      if (ev.rrule || (ev.rdates && ev.rdates.length > 0)) {
        masterIds.add(ev.id);
        if (ev.remoteUid) masterUids.add(ev.remoteUid);
      }
    }

    if (masterIds.size > 0) {
      const overrideRows = this.db.query<RawRow, [string | null, string | null]>(
        'SELECT * FROM mod_calendar_events WHERE recurrence_id IS NOT NULL AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC',
      ).all(calendarId ?? null, calendarId ?? null);
      for (const row of overrideRows) {
        if (byId.has(row.id)) continue;
        const atIdx = row.id.lastIndexOf('@');
        const baseId = atIdx > 0 ? row.id.slice(0, atIdx) : row.id;
        if (masterIds.has(baseId) || (row.remote_uid !== null && masterUids.has(row.remote_uid))) {
          byId.set(row.id, this.mapRow(row));
        }
      }
    }

    const exportedEvents = [...byId.values()];
    if (sessionId) {
      for (const ev of exportedEvents) this.recordReadExposure(ev, sessionId);
    }
    return exportEventsToIcs(exportedEvents);
  }

  async syncSubscription(subscriptionId: string): Promise<{ readonly notModified: boolean; readonly imported: number }> {
    const res = await this.accounts.fetchSubscriptionIcs(subscriptionId);
    if (res.notModified || !res.icsText) return { notModified: true, imported: 0 };
    const imp = this.importIcs(res.icsText, res.calendarId, true);
    return { notModified: false, imported: imp.imported };
  }

  /** Sync events from a CalDAV endpoint (`REPORT calendar-query`) with SSRF validation and credential origin pinning, preserving remoteHref & account credentials. */
  async syncCalDav(input: {
    readonly url?: string | undefined;
    readonly accountId?: string | undefined;
    readonly username?: string | undefined;
    readonly password?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly fromIso?: string | undefined;
    readonly toIso?: string | undefined;
  }): Promise<{ readonly synced: number }> {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const validateCaldavUrl = async (raw: string, label: string): Promise<string> =>
      fetchImpl === fetch || this.options?.dnsLookupFn
        ? assertSafeServiceBaseUrlResolved(raw, label, {
            preserveTrailingSlash: true,
            ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
          })
        : assertSafeServiceBaseUrl(raw, label, { preserveTrailingSlash: true });

    let acc: CalendarAccountRecord | null = null;
    let safeUrl: string;
    let user: string;
    let pass: string;

    if (input.accountId) {
      acc = this.accounts.getAccount(input.accountId);
      if (!acc) throw new Error(`Unknown calendar account: ${input.accountId}`);
      if (acc.provider !== 'caldav') {
        throw new Error(`Calendar account "${input.accountId}" is not a CalDAV account (provider="${acc.provider}")`);
      }
      if (!acc.caldavUrl?.trim()) {
        throw new Error(
          `CalDAV account "${input.accountId}" is missing a configured caldavUrl; refusing to send credentials to an unpinned endpoint.`,
        );
      }
      const pinnedUrl = assertSafeServiceBaseUrl(acc.caldavUrl, 'CalDAV URL', { preserveTrailingSlash: true });
      const pinnedOrigin = new URL(pinnedUrl).origin;
      const rawUrl = input.url ?? pinnedUrl;
      safeUrl = await validateCaldavUrl(rawUrl, 'CalDAV URL');
      const targetOrigin = new URL(safeUrl).origin;
      if (targetOrigin !== pinnedOrigin) {
        throw new Error(
          `Refused CalDAV sync: target URL origin "${targetOrigin}" does not match account "${acc.id}" pinned CalDAV origin "${pinnedOrigin}".`,
        );
      }
      const creds = this.accounts.readCredentials(acc.id);
      const pinnedGlobal = creds ? null : this.resolvePinnedGlobalCaldavCreds(targetOrigin);
      user = input.username ?? creds?.username ?? pinnedGlobal?.username ?? '';
      pass = input.password ?? creds?.password ?? pinnedGlobal?.password ?? '';
    } else {
      const vaultPassword = this.lookupVault('CALDAV_PASSWORD');
      const vaultUrl = this.lookupVault('CALDAV_URL');
      const envUrl = this.lookupEnv('CALDAV_URL');
      const envPassword = this.lookupEnv('CALDAV_PASSWORD');
      const hasExplicitCreds = input.username !== undefined && input.password !== undefined;
      if (hasExplicitCreds) {
        const rawUrl = input.url ?? vaultUrl ?? envUrl;
        if (!rawUrl) {
          throw new Error('CalDAV URL is required (provide url, configure CALDAV_URL, or pass a registered caldav accountId)');
        }
        safeUrl = await validateCaldavUrl(rawUrl, 'CalDAV URL');
        user = input.username!;
        pass = input.password!;
      } else if (vaultPassword) {
        if (!vaultUrl) {
          throw new Error(
            'Refused CalDAV sync: vault CALDAV_PASSWORD requires a pinned vault CALDAV_URL (will not send vault password to process.env CALDAV_URL or unpinned URL).',
          );
        }
        const rawUrl = input.url ?? vaultUrl;
        safeUrl = await validateCaldavUrl(rawUrl, 'CalDAV URL');
        const targetOrigin = new URL(safeUrl).origin;
        const safeVaultUrl = assertSafeServiceBaseUrl(vaultUrl, 'CALDAV_URL', { preserveTrailingSlash: true });
        const pinnedVaultOrigin = new URL(safeVaultUrl).origin;
        if (targetOrigin !== pinnedVaultOrigin) {
          throw new Error(
            `Refused CalDAV sync: target URL origin "${targetOrigin}" does not match configured CALDAV_URL origin "${pinnedVaultOrigin}".`,
          );
        }
        user = input.username ?? this.lookupVault('CALDAV_USERNAME') ?? this.lookupEnv('CALDAV_USERNAME') ?? '';
        pass = input.password ?? vaultPassword;
      } else if (envPassword) {
        if (!envUrl) {
          throw new Error(
            'Refused CalDAV sync: env CALDAV_PASSWORD requires a pinned process.env CALDAV_URL (will not send env password to vault CALDAV_URL or unpinned URL).',
          );
        }
        const rawUrl = input.url ?? envUrl;
        safeUrl = await validateCaldavUrl(rawUrl, 'CalDAV URL');
        const targetOrigin = new URL(safeUrl).origin;
        const safeEnvUrl = assertSafeServiceBaseUrl(envUrl, 'CALDAV_URL', { preserveTrailingSlash: true });
        const pinnedEnvOrigin = new URL(safeEnvUrl).origin;
        if (targetOrigin !== pinnedEnvOrigin) {
          throw new Error(
            `Refused CalDAV sync: target URL origin "${targetOrigin}" does not match configured CALDAV_URL origin "${pinnedEnvOrigin}".`,
          );
        }
        user = input.username ?? this.lookupEnv('CALDAV_USERNAME') ?? '';
        pass = input.password ?? envPassword;
      } else {
        const useVaultTier = Boolean(vaultUrl);
        const configuredGlobalUrl = useVaultTier ? vaultUrl : envUrl;
        const rawUrl = input.url ?? configuredGlobalUrl;
        if (!rawUrl) {
          throw new Error('CalDAV URL is required (provide url, configure CALDAV_URL, or pass a registered caldav accountId)');
        }
        safeUrl = await validateCaldavUrl(rawUrl, 'CalDAV URL');
        const targetOrigin = new URL(safeUrl).origin;
        if (!configuredGlobalUrl) {
          throw new Error(
            'Refused CalDAV sync without explicit credentials or CALDAV_URL origin pin: configure CALDAV_URL before sending vault CALDAV_USERNAME/CALDAV_PASSWORD.',
          );
        }
        const safeGlobalUrl = assertSafeServiceBaseUrl(configuredGlobalUrl, 'CALDAV_URL', { preserveTrailingSlash: true });
        const pinnedGlobalOrigin = new URL(safeGlobalUrl).origin;
        if (targetOrigin !== pinnedGlobalOrigin) {
          throw new Error(
            `Refused CalDAV sync: target URL origin "${targetOrigin}" does not match configured CALDAV_URL origin "${pinnedGlobalOrigin}".`,
          );
        }
        user = input.username ?? (useVaultTier ? this.lookupVault('CALDAV_USERNAME') : this.lookupEnv('CALDAV_USERNAME')) ?? '';
        pass = input.password ?? '';
      }
    }

    const resources = await reportCaldavEvents(
      {
        baseUrl: safeUrl,
        username: user,
        password: pass,
        fetchImpl,
        dnsLookupFn: this.options?.dnsLookupFn,
        extraSecrets: this.extraSecrets(),
      },
      { ...(input.fromIso ? { fromIso: input.fromIso } : {}), ...(input.toIso ? { toIso: input.toIso } : {}) },
    );
    const baseOrigin = new URL(safeUrl).origin;
    let synced = 0;
    for (const res of resources) {
      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(res.href, safeUrl);
      } catch {
        throw new Error(`Refused invalid CalDAV resource href during sync: "${res.href}"`);
      }
      if (resolvedUrl.origin !== baseOrigin) {
        throw new Error(
          `Refused cross-origin CalDAV resource href "${resolvedUrl.origin}" during sync (expected origin "${baseOrigin}")`,
        );
      }
      const resolvedHref = resolvedUrl.toString();
      const parsed = parseIcsEvents(res.icsData, input.calendarId ?? 'caldav');
      for (const ev of parsed) {
        this.upsert({
          ...ev,
          ...(res.etag ? { etag: res.etag } : {}),
          remoteHref: resolvedHref,
          ...(acc ? { accountId: acc.id } : {}),
          untrustedExternal: true,
        });
        synced += 1;
      }
    }
    return { synced };
  }

  /** Sync upcoming events from Microsoft Graph Calendar (`/v1.0/me/events`) for a registered `msgraph-oauth` account. */
  async syncMicrosoftGraphCalendar(accountId: string, calendarId = 'msgraph', limit = 50): Promise<{ readonly synced: number }> {
    const events = await this.accounts.fetchMicrosoftGraphEvents(accountId, limit);
    let synced = 0;
    for (const ev of events) {
      this.upsert({
        id: `msgraph_${ev.id}`,
        calendarId,
        title: ev.title,
        startIso: ev.startIso,
        endIso: ev.endIso,
        ...(ev.timeZone ? { timeZone: ev.timeZone } : {}),
        ...(ev.location ? { location: ev.location } : {}),
        ...(ev.notes ? { notes: ev.notes } : {}),
        ...(ev.organizer ? { organizer: ev.organizer } : {}),
        ...(ev.attendees ? { attendees: ev.attendees } : {}),
        ...(ev.etag ? { etag: ev.etag } : {}),
        accountId,
        untrustedExternal: true,
      });
      synced += 1;
    }
    return { synced };
  }

  /** Sync upcoming events from Google Calendar REST API using `GOOGLE_CALENDAR_ACCESS_TOKEN` or a registered `google-oauth` account. */
  async syncGoogleCalendar(calendarId = 'primary', accountId?: string): Promise<{ readonly synced: number }> {
    const token = accountId
      ? await this.accounts.resolveFreshAccessToken(accountId)
      : this.lookup('GOOGLE_CALENDAR_ACCESS_TOKEN');
    if (!token) throw new Error('GOOGLE_CALENDAR_ACCESS_TOKEN is not configured');
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    let pageToken: string | undefined;
    let synced = 0;
    for (let page = 0; page < 5; page++) {
      const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?maxResults=100&singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(new Date().toISOString())}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      let resp: Response;
      if (fetchImpl === fetch || this.options?.dnsLookupFn) {
        const dest = await resolveSafePublicDestination(assertSafePublicHttpsUrl(url).toString(), this.options?.dnsLookupFn, { requireHttps: true });
        if (fetchImpl === fetch && dest.addresses.length > 0) {
          resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'GET',
            headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
          if (resp.status >= 300 && resp.status < 400) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`Google Calendar redirect rejected (HTTP ${resp.status})`);
          }
        } else {
          resp = await fetchImpl(dest.url.toString(), {
            redirect: 'error',
            headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
        }
      } else {
        resp = await fetchImpl(url, {
          redirect: 'error',
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
      }
      if (!resp.ok) throw new Error(`Google Calendar sync failed: HTTP ${resp.status}`);
      const data = (await readBoundedJsonStrict(resp, 1024 * 1024, 'Google Calendar')) as {
        nextPageToken?: string;
        items?: Array<{
          id?: string;
          etag?: string;
          summary?: string;
          location?: string;
          description?: string;
          organizer?: { email?: string };
          attendees?: Array<{ email?: string; displayName?: string; responseStatus?: string }>;
          start?: { dateTime?: string; date?: string; timeZone?: string };
          end?: { dateTime?: string; date?: string; timeZone?: string };
        }>;
      };
      for (const item of data.items ?? []) {
        const startIso = item.start?.dateTime ?? (item.start?.date ? `${item.start.date}T00:00:00Z` : '');
        const startMs = startIso ? Date.parse(startIso) : Number.NaN;
        // Google Calendar all-day `end.date` is exclusive (next day); subtract 1 second so 1-day events stay 1 day
        const endDateMs = item.end?.date ? Date.parse(`${item.end.date}T00:00:00Z`) : Number.NaN;
        const endIso = item.end?.dateTime
          ?? (Number.isFinite(endDateMs) && Number.isFinite(startMs)
            ? new Date(Math.max(startMs, endDateMs - 1000)).toISOString()
            : '');
        const endMs = endIso ? Date.parse(endIso) : Number.NaN;
        if (!item.summary?.trim() || !startIso || !endIso || Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) continue;
        const mapGcalStatus = (s?: string): RsvpStatus =>
          s === 'accepted' ? 'ACCEPTED' : s === 'declined' ? 'DECLINED' : s === 'tentative' ? 'TENTATIVE' : 'NEEDS-ACTION';
        const attendees: CalendarAttendee[] = (item.attendees ?? [])
          .filter((a) => typeof a.email === 'string' && isSafeAttendeeEmail(a.email))
          .map((a) => ({
            email: a.email!.trim(),
            ...(a.displayName ? { name: a.displayName } : {}),
            status: mapGcalStatus(a.responseStatus),
          }));
        this.upsert({
          ...(item.id ? { id: `gcal_${item.id}` } : {}),
          calendarId,
          title: item.summary,
          startIso,
          endIso,
          ...(item.start?.timeZone ? { timeZone: item.start.timeZone } : {}),
          ...(item.location ? { location: item.location } : {}),
          ...(item.description ? { notes: item.description } : {}),
          ...(item.organizer?.email ? { organizer: item.organizer.email } : {}),
          ...(attendees.length > 0 ? { attendees } : {}),
          ...(item.etag ? { etag: item.etag } : {}),
          ...(accountId ? { accountId } : {}),
          untrustedExternal: true,
        });
        synced += 1;
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return { synced };
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_calendar_events WHERE id = ?').run(id).changes > 0;
  }

  /** Delete an event locally AND propagate DELETE to remote provider (CalDAV / Google / MS Graph) when linked to an account. */
  async deleteWithSync(id: string): Promise<boolean> {
    const existing = this.get(id);
    if (!existing) return false;
    if (existing.accountId) {
      const acc = this.accounts.getAccount(existing.accountId);
      if (acc?.provider === 'caldav' && existing.remoteHref) {
        const caldavCfg = this.resolveAccountCaldavConfig(acc);
        await deleteCaldavEvent(
          caldavCfg,
          existing.remoteHref,
          existing.etag,
        );
      } else if (acc?.provider === 'msgraph-oauth' && existing.id.startsWith('msgraph_')) {
        await this.accounts.deleteMicrosoftGraphEvent(acc.id, existing.id.slice(8));
      } else if (acc?.provider === 'google-oauth' && existing.id.startsWith('gcal_')) {
        await this.accounts.deleteGoogleEvent(acc.id, existing.id.slice(5), existing.calendarId || 'primary');
      }
    }
    return this.delete(id);
  }
}

export function createCalendarModule(
  db: Database,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly secretStore?: CalendarSecretStorePort | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  },
): GoodVibesModule {
  let store: CalendarStore | null = null;
  const getStore = (): CalendarStore => {
    if (!store) store = new CalendarStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-calendar',
      name: 'Calendar (CalDAV / Google / ICS)',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Multi-account calendar (Google OAuth / Graph / CalDAV), DST-accurate TZID RRULE recurrences, attendee RSVP, ICS subscriptions, and read-time exposure tainting',
      capabilities: [
        'calendar.upsert', 'calendar.range', 'calendar.rsvp', 'calendar.importIcs', 'calendar.exportIcs',
        'calendar.syncCalDav', 'calendar.caldav.discover', 'calendar.syncGoogle', 'calendar.syncMicrosoftGraph',
        'calendar.accounts.register', 'calendar.accounts.list', 'calendar.accounts.remove',
        'calendar.subscriptions.add', 'calendar.subscriptions.list', 'calendar.subscriptions.sync', 'calendar.subscriptions.remove',
        'calendar.delete',
      ],
    },
    setup(ctx) {
      getStore();
      const assertOwnerSession = (method: string, sessionId?: string): void => {
        if (sessionId !== undefined && options?.isNonOwnerSession?.(sessionId)) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${sessionId}" cannot access private owner calendar.`,
          );
        }
      };
      ctx.registerRpc({
        method: 'calendar.upsert',
        riskClass: 'admin',
        description: 'Create or update a calendar event (supports IANA timeZone, RRULE, EXDATE, RDATE, and attendees)',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          calendarId: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          timeZone: z.string().optional(),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().optional(),
          exdates: z.array(z.string()).optional(),
          rdates: z.array(z.string()).optional(),
          organizer: z.string().optional(),
          attendees: z.array(z.object({
            email: z.string().min(1),
            name: z.string().optional(),
            status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE', 'NEEDS-ACTION']).default('NEEDS-ACTION'),
          })).optional(),
        }),
        handler: async (p) => {
          const { attendees, ...rest } = p;
          return getStore().upsert({
            ...rest,
            ...(attendees ? {
              attendees: attendees.map((a) => ({
                email: a.email,
                ...(a.name ? { name: a.name } : {}),
                status: a.status ?? 'NEEDS-ACTION',
              })),
            } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'calendar.range',
        riskClass: 'admin',
        description: 'Query calendar events overlapping a time range (DST-aware RRULE expansion + read-time exposure tainting)',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().positive().max(500).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('calendar.range', p.sessionId);
          return { events: getStore().range(p.fromIso, p.toIso, p.calendarId, p.limit ?? 500, p.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'calendar.rsvp',
        riskClass: 'admin',
        description: 'Update an attendee RSVP status (`ACCEPTED`, `DECLINED`, `TENTATIVE`, `NEEDS-ACTION`) and propagate remotely when account-linked',
        inputSchema: z.object({
          eventId: z.string().min(1),
          attendeeEmail: z.string().min(1),
          status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE', 'NEEDS-ACTION']),
        }),
        handler: async (p) => getStore().rsvpWithSync(p.eventId, p.attendeeEmail, p.status),
      });
      ctx.registerRpc({
        method: 'calendar.importIcs',
        riskClass: 'admin',
        description: 'Import RFC 5545 iCalendar (.ics) events into the local store (always marks untrustedExternal=true for prompt-injection defense)',
        inputSchema: z.object({ ics: z.string().min(1), calendarId: z.string().optional() }),
        handler: async (p) => getStore().importIcs(p.ics, p.calendarId ?? 'imported', true),
      });
      ctx.registerRpc({
        method: 'calendar.exportIcs',
        riskClass: 'admin',
        description: 'Export calendar events in a date range as RFC 5545 iCalendar (.ics)',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('calendar.exportIcs', p.sessionId);
          return { ics: getStore().exportIcs(p.fromIso, p.toIso, p.calendarId, p.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'calendar.syncCalDav',
        riskClass: 'admin',
        description: 'Sync calendar events from a CalDAV server endpoint or registered CalDAV account',
        inputSchema: z.object({
          url: z.string().url().optional(),
          accountId: z.string().min(1).optional(),
          username: z.string().optional(),
          password: z.string().optional(),
          calendarId: z.string().optional(),
          fromIso: z.string().optional(),
          toIso: z.string().optional(),
        }),
        handler: async (p) => getStore().syncCalDav(p),
      });
      ctx.registerRpc({
        method: 'calendar.caldav.discover',
        riskClass: 'admin',
        description: 'Discover CalDAV calendar collections via PROPFIND',
        inputSchema: z.object({ url: z.string().url(), username: z.string(), password: z.string() }),
        handler: async (p) => ({
          calendars: await discoverCaldavCalendars({
            baseUrl: p.url,
            username: p.username,
            password: p.password,
            fetchImpl: options?.fetchImpl,
            dnsLookupFn: options?.dnsLookupFn,
            extraSecrets: options?.getExtraSecrets?.(),
          }),
        }),
      });
      ctx.registerRpc({
        method: 'calendar.syncGoogle',
        riskClass: 'admin',
        description: 'Sync upcoming events from Google Calendar REST API (supports registered OAuth account or env token)',
        inputSchema: z.object({ calendarId: z.string().optional(), accountId: z.string().optional() }).optional(),
        handler: async (p) => getStore().syncGoogleCalendar(p?.calendarId ?? 'primary', p?.accountId),
      });
      ctx.registerRpc({
        method: 'calendar.syncMicrosoftGraph',
        riskClass: 'admin',
        description: 'Sync upcoming events from Microsoft Graph Calendar for a registered msgraph-oauth account',
        inputSchema: z.object({
          accountId: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
        handler: async (p) => getStore().syncMicrosoftGraphCalendar(p.accountId, p.calendarId ?? 'msgraph', p.limit ?? 50),
      });
      ctx.registerRpc({
        method: 'calendar.accounts.register',
        riskClass: 'admin',
        description: 'Register a Google OAuth, Microsoft Graph OAuth, or CalDAV calendar account',
        inputSchema: z.object({
          id: z.string().optional(),
          label: z.string().min(1),
          provider: z.enum(['google-oauth', 'msgraph-oauth', 'caldav']),
          emailOrUser: z.string().min(1),
          caldavUrl: z.string().optional(),
          tokenEndpoint: z.string().optional(),
          tenantId: z.string().optional(),
          credentials: z.object({
            username: z.string().optional(),
            password: z.string().optional(),
            accessToken: z.string().optional(),
            refreshToken: z.string().optional(),
            clientId: z.string().optional(),
            clientSecret: z.string().optional(),
            expiresAt: z.number().optional(),
          }).optional(),
        }),
        handler: async (p) => getStore().accounts.registerAccount({
          ...p,
          provider: p.provider as CalendarAccountProvider,
          ...(p.credentials ? { credentials: p.credentials as CalendarAccountCredentials } : {}),
        }),
      });
      ctx.registerRpc({
        method: 'calendar.accounts.list',
        riskClass: 'admin',
        description: 'List configured calendar accounts (metadata only)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ accounts: getStore().accounts.listAccounts() }),
      });
      ctx.registerRpc({
        method: 'calendar.accounts.remove',
        riskClass: 'admin',
        description: 'Remove a calendar account and its encrypted credentials',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: getStore().accounts.removeAccount(p.id) }),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.add',
        riskClass: 'admin',
        description: 'Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL stored in SQLite)',
        inputSchema: z.object({ label: z.string().min(1), url: z.string().url(), calendarId: z.string().optional() }),
        handler: async (p) => getStore().accounts.addSubscription(p),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.list',
        riskClass: 'admin',
        description: 'List subscribed ICS feeds (masked URLs)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ subscriptions: getStore().accounts.listSubscriptions() }),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.sync',
        riskClass: 'admin',
        description: 'Sync an ICS subscription using ETag / If-None-Match conditional GET',
        inputSchema: z.object({ subscriptionId: z.string().min(1) }),
        handler: async (p) => getStore().syncSubscription(p.subscriptionId),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.remove',
        riskClass: 'admin',
        description: 'Remove a calendar ICS subscription and its stored URL secret',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: getStore().accounts.removeSubscription(p.id) }),
      });
      ctx.registerRpc({
        method: 'calendar.delete',
        riskClass: 'admin',
        description: 'Delete a calendar event locally and propagate DELETE remotely when linked to an account',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: await getStore().deleteWithSync(p.id) }),
      });
      ctx.registerTool?.({
        name: 'calendar_range',
        description: 'List calendar events in a date/time ISO range (including DST-aware recurring events; external invites taint the reading session).',
        riskClass: 'read',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1) }),
        activityLabel: (input) => `Checking calendar ${(input as { fromIso?: string }).fromIso ?? ''}`,
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused calendar_range: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          const p = input as { fromIso: string; toIso: string };
          const evs = getStore().range(p.fromIso, p.toIso, undefined, 500, toolCtx.sessionId);
          return {
            output: evs.map((e) => `- ${e.startIso} → ${e.endIso}: ${e.title}${e.location ? ` (${e.location})` : ''}`).join('\n') || '(no events)',
            detail: `${evs.length} events`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'calendar_upsert',
        description: 'Create or update a calendar event (supports IANA timeZone and RFC 5545 rrule).',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          timeZone: z.string().optional(),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().optional(),
        }),
        activityLabel: (input) => `Scheduling ${redactLocalText((input as { title?: string }).title ?? 'event', options?.getExtraSecrets?.())}`,
        execute: async (input, toolCtx) => {
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused calendar_upsert: non-owner / peer-exposed session cannot modify private owner calendar.',
              isError: true,
            };
          }
          const p = input as { title: string; startIso: string; endIso: string; timeZone?: string; location?: string; notes?: string; rrule?: string };
          const ev = getStore().upsert(p);
          return { output: `Scheduled ${ev.id}: ${ev.title} (${ev.startIso} → ${ev.endIso})`, detail: ev.id };
        },
      });
    },
    dispose() {
      store = null;
    },
  });
}
