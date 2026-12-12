import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, readBoundedJsonStrict, readBoundedTextStrict } from '@goodvibes/sandbox';
import {
  CalendarAccountRegistry,
  type CalendarAccountCredentials,
  type CalendarAccountProvider,
  type CalendarSecretStorePort,
} from './accounts.ts';
import {
  discoverCaldavCalendars,
  reportCaldavEvents,
  type RsvpStatus,
} from './caldav.ts';
import {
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

function parseIcsPropertyParams(headerLeft: string): { readonly name: string; readonly params: Record<string, string> } {
  const segments = headerLeft.split(';');
  const name = segments[0]!.trim().toUpperCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq > 0) {
      const k = seg.slice(0, eq).trim().toUpperCase();
      const v = seg.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
      params[k] = v;
    }
  }
  return { name, params };
}

function normalizeRsvpStatus(raw?: string): RsvpStatus {
  const upper = (raw ?? 'NEEDS-ACTION').trim().toUpperCase();
  if (upper === 'ACCEPTED' || upper === 'DECLINED' || upper === 'TENTATIVE' || upper === 'NEEDS-ACTION') {
    return upper;
  }
  return 'NEEDS-ACTION';
}

/** Parse VEVENT blocks from an RFC 5545 iCalendar (`.ics`) payload including TZID, EXDATE, RDATE, RECURRENCE-ID, ORGANIZER, and ATTENDEE. */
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
  }> = [];

  let inEvent = false;
  let uid = '';
  let summary = '';
  let dtStartRaw = '';
  let dtStartTzid: string | undefined;
  let dtEndRaw = '';
  let dtEndTzid: string | undefined;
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
    if (line === 'BEGIN:VEVENT') {
      inEvent = true;
      uid = ''; summary = ''; dtStartRaw = ''; dtStartTzid = undefined; dtEndRaw = ''; dtEndTzid = undefined;
      location = ''; description = ''; rrule = ''; exdates = []; rdates = [];
      recurrenceId = undefined; organizer = undefined; attendees = [];
      continue;
    }
    if (line === 'END:VEVENT') {
      inEvent = false;
      const startParsed = parseIcsZonedDateTime(dtStartRaw, dtStartTzid);
      if (summary && startParsed) {
        const endParsed = parseIcsZonedDateTime(dtEndRaw, dtEndTzid ?? dtStartTzid);
        const endIso = endParsed?.iso ?? new Date(Date.parse(startParsed.iso) + 3_600_000).toISOString();
        const baseId = uid ? `ics_${uid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}` : undefined;
        const id = baseId && recurrenceId ? `${baseId}@${Date.parse(recurrenceId)}` : baseId;
        events.push({
          ...(id ? { id } : {}),
          calendarId,
          title: unescapeIcs(summary),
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
        });
      }
      continue;
    }
    if (!inEvent) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const { name, params } = parseIcsPropertyParams(line.slice(0, colon));
    const val = line.slice(colon + 1);
    if (name === 'UID') uid = val;
    else if (name === 'SUMMARY') summary = val;
    else if (name === 'DTSTART') { dtStartRaw = val; dtStartTzid = params['TZID']; }
    else if (name === 'DTEND') { dtEndRaw = val; dtEndTzid = params['TZID']; }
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
      if (email) {
        attendees.push({
          email,
          ...(params['CN'] ? { name: unescapeIcs(params['CN']) } : {}),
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
    out.push(foldIcsLine(`UID:${stripCtl(e.id)}@goodvibes.local`));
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
      const cn = att.name ? `;CN=${esc(att.name)}` : '';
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
  if (!event.rrule) return [];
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
  const untilParsed = untilRaw ? parseIcsZonedDateTime(untilRaw, event.timeZone) : null;
  const untilMs = untilParsed ? Date.parse(untilParsed.iso) : toMs;
  const effectiveEndMs = Math.min(toMs, untilMs);
  const wkst = RRULE_DAYS[parts.get('WKST') ?? 'MO'] ?? 1;
  const byDaySpecs = parts.get('BYDAY')?.split(',').map((raw) => {
    const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(raw.trim());
    if (!m) return null;
    return { ord: m[1] ? Number.parseInt(m[1], 10) : undefined, dow: RRULE_DAYS[m[2]!]! };
  }).filter((x): x is { ord: number | undefined; dow: number } => x !== null);

  const tz = event.timeZone && isValidIanaTimeZone(event.timeZone) ? event.timeZone : 'UTC';
  const baseStart = Date.parse(event.startIso);
  const durationMs = Math.max(0, Date.parse(event.endIso) - baseStart);
  const baseWall = utcToZonedWallClock(baseStart, tz);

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
  let produced = 0;

  let startStep = 0;
  if (!Number.isFinite(count) && fromMs > baseStart + durationMs) {
    const gapMs = fromMs - baseStart - durationMs;
    if (freq === 'DAILY') startStep = Math.max(0, Math.floor(gapMs / (86_400_000 * interval)) - 1);
    else if (freq === 'WEEKLY') startStep = Math.max(0, Math.floor(gapMs / (7 * 86_400_000 * interval)) - 1);
    else if (freq === 'MONTHLY') startStep = Math.max(0, Math.floor(gapMs / (31 * 86_400_000 * interval)) - 1);
    else if (freq === 'YEARLY') startStep = Math.max(0, Math.floor(gapMs / (366 * 86_400_000 * interval)) - 1);
  }

  for (let step = startStep; step < startStep + 5_000 && produced < count && results.length < maxOccurrences; step += 1) {
    const anchorMs = stepZonedWallClock(baseWall, freq as 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY', step * interval, tz);
    const candidateMsList: number[] = [];

    if (freq === 'WEEKLY' && byDaySpecs && byDaySpecs.length > 0) {
      const anchorWall = utcToZonedWallClock(anchorMs, tz);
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
        if (occMs >= baseStart) candidateMsList.push(occMs);
      }
    } else if (freq === 'MONTHLY' && byDaySpecs && byDaySpecs.length > 0) {
      const anchorWall = utcToZonedWallClock(anchorMs, tz);
      const daysInMonth = new Date(Date.UTC(anchorWall.year, anchorWall.month, 0)).getUTCDate();
      const matchedDays = new Set<number>();
      for (const spec of byDaySpecs) {
        const matching: number[] = [];
        for (let day = 1; day <= daysInMonth; day++) {
          if (new Date(Date.UTC(anchorWall.year, anchorWall.month - 1, day, 12, 0, 0)).getUTCDay() === spec.dow) {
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
      for (const day of [...matchedDays].sort((a, b) => a - b)) {
        const occMs = zonedWallClockToUtcMs(
          { year: anchorWall.year, month: anchorWall.month, day, hour: baseWall.hour, minute: baseWall.minute, second: baseWall.second },
          tz,
        );
        if (occMs >= baseStart) candidateMsList.push(occMs);
      }
    } else {
      candidateMsList.push(anchorMs);
    }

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
      readonly fetchImpl?: typeof fetch | undefined;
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
    this.accounts = new CalendarAccountRegistry(this.db, this.options?.secretStore, this.options?.fetchImpl ?? fetch);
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
      ['account_id', 'TEXT'],
      ['untrusted_external', 'INTEGER DEFAULT 0'],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) this.db.exec(`ALTER TABLE mod_calendar_events ADD COLUMN ${col} ${def}`);
    }
  }

  private lookup(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim() || process.env[key]?.trim() || undefined;
  }

  private mapRow(r: {
    id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
    location: string | null; notes: string | null; rrule: string | null; time_zone?: string | null;
    exdates_json?: string | null; rdates_json?: string | null; recurrence_id?: string | null;
    organizer?: string | null; attendees_json?: string | null; etag?: string | null;
    account_id?: string | null; untrusted_external?: number | null;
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
      ...(r.account_id ? { accountId: r.account_id } : {}),
      ...(r.untrusted_external ? { untrustedExternal: true } : {}),
    };
  }

  private recordReadExposure(ev: CalendarEventRecord, sessionId?: string): void {
    if (!sessionId) return;
    if (ev.untrustedExternal || ev.organizer) {
      const origin = ev.organizer ? `calendar:${ev.organizer}` : `calendar:${ev.calendarId}`;
      this.options?.exposure?.record(sessionId, 'calendar', origin);
      this.options?.taintLedger?.recordRead(sessionId, 'calendar', origin, `${ev.title}\n${ev.location ?? ''}\n${ev.notes ?? ''}`);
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
    readonly accountId?: string | undefined;
    readonly untrustedExternal?: boolean | undefined;
  }): CalendarEventRecord {
    const start = parseStrictIso(input.startIso, 'startIso');
    const end = parseStrictIso(input.endIso, 'endIso');
    if (end.ms < start.ms) throw new Error('Calendar event endIso cannot precede startIso');
    const id = input.id?.trim() || `cal_${randomUUID().slice(0, 10)}`;
    if (/[\r\n\0]/.test(id)) throw new Error('Calendar event id cannot contain control characters');
    const calendarId = redactLocalText(input.calendarId?.trim() || 'primary');
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Calendar event title cannot be empty');
    const location = input.location !== undefined ? redactLocalText(input.location.trim()) : undefined;
    const notes = input.notes !== undefined ? redactLocalText(input.notes) : undefined;
    const rawRrule = input.rrule !== undefined && input.rrule.trim() ? input.rrule.trim().toUpperCase() : undefined;
    if (rawRrule && /[\r\n\0]/.test(rawRrule)) throw new Error('Calendar event rrule cannot contain control characters');
    const timeZone = input.timeZone && isValidIanaTimeZone(input.timeZone) ? input.timeZone.trim() : undefined;

    this.db.query(`
      INSERT INTO mod_calendar_events
        (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes, rrule, time_zone, exdates_json, rdates_json, recurrence_id, organizer, attendees_json, etag, account_id, untrusted_external)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        account_id = excluded.account_id,
        untrusted_external = excluded.untrusted_external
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
      input.exdates && input.exdates.length > 0 ? JSON.stringify(input.exdates) : null,
      input.rdates && input.rdates.length > 0 ? JSON.stringify(input.rdates) : null,
      input.recurrenceId ?? null,
      input.organizer ? redactLocalText(input.organizer.trim()) : null,
      input.attendees && input.attendees.length > 0 ? JSON.stringify(input.attendees) : null,
      input.etag ?? null,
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
        account_id: string | null; untrusted_external: number | null;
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
    const rows = this.db.query<
      {
        id: string; calendar_id: string; title: string; start_iso: string; end_iso: string;
        location: string | null; notes: string | null; rrule: string | null; time_zone: string | null;
        exdates_json: string | null; rdates_json: string | null; recurrence_id: string | null;
        organizer: string | null; attendees_json: string | null; etag: string | null;
        account_id: string | null; untrusted_external: number | null;
      },
      [number, number, number, string | null, string | null, number]
    >(
      'SELECT * FROM mod_calendar_events WHERE ((end_ms >= ? AND start_ms <= ?) OR (rrule IS NOT NULL AND start_ms <= ?)) AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC LIMIT ?',
    ).all(from.ms, to.ms, to.ms, calendarId ?? null, calendarId ?? null, clampedLimit);

    const mapped = rows.map((r) => this.mapRow(r));
    // Also fetch RECURRENCE-ID overrides whose rescheduled time moved outside [from, to] so we never emit ghost original slots
    const overrideRows = this.db.query<{ id: string; recurrence_id: string }, [string | null, string | null]>(
      'SELECT id, recurrence_id FROM mod_calendar_events WHERE recurrence_id IS NOT NULL AND (? IS NULL OR calendar_id = ?)',
    ).all(calendarId ?? null, calendarId ?? null);
    const overridesByBase = new Map<string, Set<number>>();
    for (const ov of overrideRows) {
      const atIdx = ov.id.lastIndexOf('@');
      const base = atIdx > 0 ? ov.id.slice(0, atIdx) : ov.id;
      const set = overridesByBase.get(base) ?? new Set<number>();
      const ms = Date.parse(ov.recurrence_id);
      if (!Number.isNaN(ms)) set.add(ms);
      overridesByBase.set(base, set);
    }

    const out: CalendarEventRecord[] = [];
    for (const rec of mapped) {
      if (rec.rrule) {
        out.push(...expandRruleOccurrences(rec, from.ms, to.ms, 200, overridesByBase.get(rec.id)));
      } else {
        out.push(rec);
      }
    }
    const sorted = out.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso)).slice(0, clampedLimit);
    if (sessionId) {
      for (const ev of sorted) this.recordReadExposure(ev, sessionId);
    }
    return sorted;
  }

  rsvp(eventId: string, attendeeEmail: string, status: RsvpStatus): CalendarEventRecord {
    const existing = this.get(eventId);
    if (!existing) throw new Error(`Calendar event not found: ${eventId}`);
    const target = attendeeEmail.trim().toLowerCase();
    const list = [...(existing.attendees ?? [])];
    const idx = list.findIndex((a) => a.email.toLowerCase() === target);
    if (idx !== -1) {
      list[idx] = { ...list[idx]!, status };
    } else {
      list.push({ email: attendeeEmail.trim(), status });
    }
    return this.upsert({ ...existing, attendees: list });
  }

  importIcs(icsText: string, calendarId = 'imported', untrustedExternal = false): { readonly imported: number } {
    const parsed = parseIcsEvents(icsText, calendarId);
    for (const ev of parsed) {
      this.upsert({ ...ev, untrustedExternal });
    }
    return { imported: parsed.length };
  }

  exportIcs(fromIso: string, toIso: string, calendarId?: string): string {
    return exportEventsToIcs(this.range(fromIso, toIso, calendarId));
  }

  async syncSubscription(subscriptionId: string): Promise<{ readonly notModified: boolean; readonly imported: number }> {
    const res = await this.accounts.fetchSubscriptionIcs(subscriptionId);
    if (res.notModified || !res.icsText) return { notModified: true, imported: 0 };
    const imp = this.importIcs(res.icsText, res.calendarId, true);
    return { notModified: false, imported: imp.imported };
  }

  /** Sync events from a CalDAV endpoint (`REPORT calendar-query`) with SSRF validation. */
  async syncCalDav(input: {
    readonly url: string;
    readonly username?: string | undefined;
    readonly password?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly fromIso?: string | undefined;
    readonly toIso?: string | undefined;
  }): Promise<{ readonly synced: number }> {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const safeUrl = await assertSafeServiceBaseUrlResolved(input.url, 'CalDAV URL', {
      preserveTrailingSlash: true,
      ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
    });
    const user = input.username ?? this.lookup('CALDAV_USERNAME') ?? '';
    const pass = input.password ?? this.lookup('CALDAV_PASSWORD') ?? '';
    const resources = await reportCaldavEvents(
      { baseUrl: safeUrl, username: user, password: pass, fetchImpl },
      { ...(input.fromIso ? { fromIso: input.fromIso } : {}), ...(input.toIso ? { toIso: input.toIso } : {}) },
    );
    let synced = 0;
    for (const res of resources) {
      const parsed = parseIcsEvents(res.icsData, input.calendarId ?? 'caldav');
      for (const ev of parsed) {
        this.upsert({ ...ev, ...(res.etag ? { etag: res.etag } : {}), untrustedExternal: true });
        synced += 1;
      }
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
      const resp = await fetchImpl(url, {
        redirect: 'error',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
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
        // Google Calendar all-day `end.date` is exclusive (next day); subtract 1 second so 1-day events stay 1 day
        const endIso = item.end?.dateTime
          ?? (item.end?.date ? new Date(Math.max(Date.parse(startIso), Date.parse(`${item.end.date}T00:00:00Z`) - 1000)).toISOString() : '');
        if (!item.summary || !startIso || !endIso) continue;
        const mapGcalStatus = (s?: string): RsvpStatus =>
          s === 'accepted' ? 'ACCEPTED' : s === 'declined' ? 'DECLINED' : s === 'tentative' ? 'TENTATIVE' : 'NEEDS-ACTION';
        const attendees: CalendarAttendee[] = (item.attendees ?? [])
          .filter((a) => Boolean(a.email))
          .map((a) => ({
            email: a.email!,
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
}

export function createCalendarModule(
  db: Database,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly secretStore?: CalendarSecretStorePort | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly exposure?: ExposureTracker | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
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
        'calendar.syncCalDav', 'calendar.caldav.discover', 'calendar.syncGoogle',
        'calendar.accounts.register', 'calendar.accounts.list', 'calendar.accounts.remove',
        'calendar.subscriptions.add', 'calendar.subscriptions.list', 'calendar.subscriptions.sync',
        'calendar.delete',
      ],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'calendar.upsert',
        riskClass: 'write',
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
        riskClass: 'read',
        description: 'Query calendar events overlapping a time range (DST-aware RRULE expansion + read-time exposure tainting)',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().positive().max(500).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => ({ events: getStore().range(p.fromIso, p.toIso, p.calendarId, p.limit ?? 500, p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'calendar.rsvp',
        riskClass: 'write',
        description: 'Update an attendee RSVP status (`ACCEPTED`, `DECLINED`, `TENTATIVE`, `NEEDS-ACTION`)',
        inputSchema: z.object({
          eventId: z.string().min(1),
          attendeeEmail: z.string().min(1),
          status: z.enum(['ACCEPTED', 'DECLINED', 'TENTATIVE', 'NEEDS-ACTION']),
        }),
        handler: async (p) => getStore().rsvp(p.eventId, p.attendeeEmail, p.status),
      });
      ctx.registerRpc({
        method: 'calendar.importIcs',
        riskClass: 'write',
        description: 'Import RFC 5545 iCalendar (.ics) events into the local store (defaults untrustedExternal=true for prompt-injection defense)',
        inputSchema: z.object({ ics: z.string().min(1), calendarId: z.string().optional(), untrustedExternal: z.boolean().optional() }),
        handler: async (p) => getStore().importIcs(p.ics, p.calendarId ?? 'imported', p.untrustedExternal ?? true),
      });
      ctx.registerRpc({
        method: 'calendar.exportIcs',
        riskClass: 'read',
        description: 'Export calendar events in a date range as RFC 5545 iCalendar (.ics)',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1), calendarId: z.string().optional() }),
        handler: async (p) => ({ ics: getStore().exportIcs(p.fromIso, p.toIso, p.calendarId) }),
      });
      ctx.registerRpc({
        method: 'calendar.syncCalDav',
        riskClass: 'network',
        description: 'Sync calendar events from a CalDAV server endpoint',
        inputSchema: z.object({
          url: z.string().url(),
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
        riskClass: 'network',
        description: 'Discover CalDAV calendar collections via PROPFIND',
        inputSchema: z.object({ url: z.string().url(), username: z.string(), password: z.string() }),
        handler: async (p) => ({
          calendars: await discoverCaldavCalendars({
            baseUrl: p.url,
            username: p.username,
            password: p.password,
            fetchImpl: options?.fetchImpl,
          }),
        }),
      });
      ctx.registerRpc({
        method: 'calendar.syncGoogle',
        riskClass: 'network',
        description: 'Sync upcoming events from Google Calendar REST API (supports registered OAuth account or env token)',
        inputSchema: z.object({ calendarId: z.string().optional(), accountId: z.string().optional() }).optional(),
        handler: async (p) => getStore().syncGoogleCalendar(p?.calendarId ?? 'primary', p?.accountId),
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
        riskClass: 'read',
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
        riskClass: 'write',
        description: 'Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL stored in SQLite)',
        inputSchema: z.object({ label: z.string().min(1), url: z.string().url(), calendarId: z.string().optional() }),
        handler: async (p) => getStore().accounts.addSubscription(p),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.list',
        riskClass: 'read',
        description: 'List subscribed ICS feeds (masked URLs)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ subscriptions: getStore().accounts.listSubscriptions() }),
      });
      ctx.registerRpc({
        method: 'calendar.subscriptions.sync',
        riskClass: 'network',
        description: 'Sync an ICS subscription using ETag / If-None-Match conditional GET',
        inputSchema: z.object({ subscriptionId: z.string().min(1) }),
        handler: async (p) => getStore().syncSubscription(p.subscriptionId),
      });
      ctx.registerRpc({
        method: 'calendar.delete',
        riskClass: 'write',
        description: 'Delete a calendar event',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
      ctx.registerTool?.({
        name: 'calendar_range',
        description: 'List calendar events in a date/time ISO range (including DST-aware recurring events; external invites taint the reading session).',
        riskClass: 'read',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1) }),
        activityLabel: (input) => `Checking calendar ${(input as { fromIso?: string }).fromIso ?? ''}`,
        execute: async (input, toolCtx) => {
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
        activityLabel: (input) => `Scheduling ${(input as { title?: string }).title ?? 'event'}`,
        execute: async (input) => {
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
