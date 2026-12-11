import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, readBoundedJsonStrict, readBoundedTextStrict } from '@goodvibes/sandbox';

export interface CalendarEventRecord {
  readonly id: string;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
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

/** Parse RFC 5545 iCalendar DTSTART/DTEND formats (`20261215T090000Z`, `20261215T090000`, `20261215`) into ISO-8601 UTC. */
function parseIcsDateToIso(raw: string): string | null {
  const clean = raw.trim();
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(clean);
  if (dt) {
    return `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}Z`;
  }
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(clean);
  if (dateOnly) {
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00Z`;
  }
  return null;
}

/** Parse VEVENT blocks from an RFC 5545 iCalendar (`.ics`) payload. */
export function parseIcsEvents(icsText: string, calendarId = 'imported'): Array<{
  readonly id?: string | undefined;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly rrule?: string | undefined;
}> {
  // Unfold RFC 5545 folded lines (CRLF + space/tab)
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events: Array<{
    readonly id?: string | undefined;
    readonly calendarId: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly rrule?: string | undefined;
  }> = [];

  let inEvent = false;
  let uid = '';
  let summary = '';
  let dtStart = '';
  let dtEnd = '';
  let location = '';
  let description = '';
  let rrule = '';

  const unescapeIcs = (s: string): string =>
    s.replace(/\\([nN,\\;])/g, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === 'BEGIN:VEVENT') {
      inEvent = true;
      uid = ''; summary = ''; dtStart = ''; dtEnd = ''; location = ''; description = ''; rrule = '';
      continue;
    }
    if (line === 'END:VEVENT') {
      inEvent = false;
      const startIso = parseIcsDateToIso(dtStart);
      if (summary && startIso) {
        const endIso = parseIcsDateToIso(dtEnd) ?? new Date(Date.parse(startIso) + 3_600_000).toISOString();
        events.push({
          ...(uid ? { id: `ics_${uid.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48)}` } : {}),
          calendarId,
          title: unescapeIcs(summary),
          startIso,
          endIso,
          ...(location ? { location: unescapeIcs(location) } : {}),
          ...(description ? { notes: unescapeIcs(description) } : {}),
          ...(rrule ? { rrule } : {}),
        });
      }
      continue;
    }
    if (!inEvent) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const keyPart = line.slice(0, colon).split(';')[0]!.toUpperCase();
    const val = line.slice(colon + 1);
    if (keyPart === 'UID') uid = val;
    else if (keyPart === 'SUMMARY') summary = val;
    else if (keyPart === 'DTSTART') dtStart = val;
    else if (keyPart === 'DTEND') dtEnd = val;
    else if (keyPart === 'LOCATION') location = val;
    else if (keyPart === 'DESCRIPTION') description = val;
    else if (keyPart === 'RRULE') rrule = val;
  }
  return events;
}

/** Serialize calendar events into an RFC 5545 iCalendar (`.ics`) document. */
export function exportEventsToIcs(events: readonly CalendarEventRecord[]): string {
  const fmt = (iso: string): string => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const stripCtl = (s: string): string => s.replace(/[\r\n\0]+/g, '');
  const esc = (s: string): string =>
    s.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const out = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GoodVibes//v4 Calendar//EN'];
  for (const e of events) {
    out.push('BEGIN:VEVENT');
    out.push(`UID:${stripCtl(e.id)}@goodvibes.local`);
    out.push(`DTSTART:${fmt(e.startIso)}`);
    out.push(`DTEND:${fmt(e.endIso)}`);
    out.push(`SUMMARY:${esc(e.title)}`);
    if (e.location) out.push(`LOCATION:${esc(e.location)}`);
    if (e.notes) out.push(`DESCRIPTION:${esc(e.notes)}`);
    if (e.rrule) out.push(`RRULE:${stripCtl(e.rrule)}`);
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR', '');
  return out.join('\r\n');
}

const RRULE_DAYS: Readonly<Record<string, number>> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** Expand an RFC 5545 RRULE (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` with `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`) within `[fromMs, toMs]`. */
export function expandRruleOccurrences(
  event: CalendarEventRecord,
  fromMs: number,
  toMs: number,
  maxOccurrences = 200,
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
  const untilIso = untilRaw ? parseIcsDateToIso(untilRaw) : null;
  const untilMs = untilIso ? Date.parse(untilIso) : toMs;
  const effectiveEndMs = Math.min(toMs, untilMs);
  const byDay = parts.get('BYDAY')?.split(',').map((d) => RRULE_DAYS[d.trim()]).filter((d): d is number => d !== undefined);

  const baseStart = Date.parse(event.startIso);
  const durationMs = Math.max(0, Date.parse(event.endIso) - baseStart);
  const results: CalendarEventRecord[] = [];
  let produced = 0;

  // Fast-forward step near `fromMs` when unbounded by COUNT so long-running series stay accurate & fast
  let startStep = 0;
  if (!Number.isFinite(count) && fromMs > baseStart + durationMs) {
    const gapMs = fromMs - baseStart - durationMs;
    if (freq === 'DAILY') startStep = Math.max(0, Math.floor(gapMs / (86_400_000 * interval)) - 1);
    else if (freq === 'WEEKLY') startStep = Math.max(0, Math.floor(gapMs / (7 * 86_400_000 * interval)) - 1);
    else if (freq === 'MONTHLY') startStep = Math.max(0, Math.floor(gapMs / (31 * 86_400_000 * interval)) - 1);
    else if (freq === 'YEARLY') startStep = Math.max(0, Math.floor(gapMs / (366 * 86_400_000 * interval)) - 1);
  }

  for (let step = startStep; step < startStep + 5_000 && produced < count && results.length < maxOccurrences; step += 1) {
    const d = new Date(baseStart);
    if (freq === 'DAILY') d.setUTCDate(d.getUTCDate() + step * interval);
    else if (freq === 'WEEKLY') d.setUTCDate(d.getUTCDate() + step * 7 * interval);
    else if (freq === 'MONTHLY') d.setUTCMonth(d.getUTCMonth() + step * interval);
    else if (freq === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + step * interval);

    const candidateDates: Date[] = [];
    if (freq === 'WEEKLY' && byDay && byDay.length > 0) {
      const weekStart = new Date(d.getTime());
      weekStart.setUTCDate(weekStart.getUTCDate() - weekStart.getUTCDay());
      for (const dow of [...new Set(byDay)].sort((a, b) => a - b)) {
        const occ = new Date(weekStart.getTime());
        occ.setUTCDate(weekStart.getUTCDate() + dow);
        if (occ.getTime() >= baseStart) candidateDates.push(occ);
      }
    } else {
      candidateDates.push(d);
    }

    for (const occ of candidateDates) {
      const occStart = occ.getTime();
      if (occStart > effectiveEndMs) return results;
      produced += 1;
      if (produced > count) return results;
      const occEnd = occStart + durationMs;
      if (occEnd >= fromMs && occStart <= toMs) {
        results.push({
          ...event,
          id: step === 0 && occStart === baseStart ? event.id : `${event.id}#${occStart}`,
          startIso: new Date(occStart).toISOString(),
          endIso: new Date(occEnd).toISOString(),
        });
      }
    }
  }
  return results;
}

export class CalendarStore {
  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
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
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_calendar_events)').all().map((c) => c.name),
    );
    if (!cols.has('rrule')) {
      this.db.exec('ALTER TABLE mod_calendar_events ADD COLUMN rrule TEXT');
    }
  }

  private lookup(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim() || process.env[key]?.trim() || undefined;
  }

  upsert(input: {
    readonly id?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly rrule?: string | undefined;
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
    const rrule = rawRrule;
    this.db.query(`
      INSERT INTO mod_calendar_events (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes, rrule)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        calendar_id = excluded.calendar_id,
        title = excluded.title,
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        start_iso = excluded.start_iso,
        end_iso = excluded.end_iso,
        location = excluded.location,
        notes = excluded.notes,
        rrule = excluded.rrule
    `).run(id, calendarId, title, start.ms, end.ms, start.canonical, end.canonical, location ?? null, notes ?? null, rrule ?? null);
    return {
      id,
      calendarId,
      title,
      startIso: start.canonical,
      endIso: end.canonical,
      ...(location !== undefined ? { location } : {}),
      ...(notes !== undefined ? { notes } : {}),
      ...(rrule !== undefined ? { rrule } : {}),
    };
  }

  range(fromIso: string, toIso: string, calendarId?: string, limit = 500): CalendarEventRecord[] {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 500)));
    const rows = this.db.query<
      { id: string; calendar_id: string; title: string; start_iso: string; end_iso: string; location: string | null; notes: string | null; rrule: string | null },
      [number, number, number, string | null, string | null, number]
    >(
      'SELECT * FROM mod_calendar_events WHERE ((end_ms >= ? AND start_ms <= ?) OR (rrule IS NOT NULL AND start_ms <= ?)) AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC LIMIT ?',
    ).all(from.ms, to.ms, to.ms, calendarId ?? null, calendarId ?? null, clampedLimit);
    const out: CalendarEventRecord[] = [];
    for (const r of rows) {
      const rec: CalendarEventRecord = {
        id: r.id,
        calendarId: r.calendar_id,
        title: r.title,
        startIso: r.start_iso,
        endIso: r.end_iso,
        ...(r.location !== null ? { location: r.location } : {}),
        ...(r.notes !== null ? { notes: r.notes } : {}),
        ...(r.rrule !== null ? { rrule: r.rrule } : {}),
      };
      if (rec.rrule) {
        out.push(...expandRruleOccurrences(rec, from.ms, to.ms));
      } else {
        out.push(rec);
      }
    }
    return out.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso)).slice(0, clampedLimit);
  }

  importIcs(icsText: string, calendarId = 'imported'): { readonly imported: number } {
    const parsed = parseIcsEvents(icsText, calendarId);
    for (const ev of parsed) {
      this.upsert(ev);
    }
    return { imported: parsed.length };
  }

  exportIcs(fromIso: string, toIso: string, calendarId?: string): string {
    return exportEventsToIcs(this.range(fromIso, toIso, calendarId));
  }

  /** Sync events from a CalDAV endpoint (`REPORT calendar-query`) with SSRF validation. */
  async syncCalDav(input: { readonly url: string; readonly username?: string | undefined; readonly password?: string | undefined; readonly calendarId?: string | undefined }): Promise<{ readonly synced: number }> {
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const safeUrl = await assertSafeServiceBaseUrlResolved(input.url, 'CalDAV URL', {
      preserveTrailingSlash: true,
      ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
    });
    const user = input.username ?? this.lookup('CALDAV_USERNAME') ?? '';
    const pass = input.password ?? this.lookup('CALDAV_PASSWORD') ?? '';
    const headers: Record<string, string> = {
      'content-type': 'application/xml; charset=utf-8',
      depth: '1',
    };
    if (user || pass) {
      headers['authorization'] = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
    }
    const xmlBody = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>`;
    const resp = await fetchImpl(safeUrl, {
      method: 'REPORT',
      redirect: 'error',
      headers,
      body: xmlBody,
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`CalDAV REPORT failed: HTTP ${resp.status}`);
    const xml = await readBoundedTextStrict(resp, 2 * 1024 * 1024, 'CalDAV response');
    const blocks = [...xml.matchAll(/BEGIN:VCALENDAR[\s\S]*?END:VCALENDAR/g)].map((m) => m[0]);
    let synced = 0;
    for (const block of blocks) {
      const unescaped = block
        .replace(/&#13;/gi, '\r')
        .replace(/&#10;/gi, '\n')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      synced += this.importIcs(unescaped, input.calendarId ?? 'caldav').imported;
    }
    return { synced };
  }

  /** Sync upcoming events from Google Calendar REST API using `GOOGLE_CALENDAR_ACCESS_TOKEN`. */
  async syncGoogleCalendar(calendarId = 'primary'): Promise<{ readonly synced: number }> {
    const token = this.lookup('GOOGLE_CALENDAR_ACCESS_TOKEN');
    if (!token) throw new Error('GOOGLE_CALENDAR_ACCESS_TOKEN is not configured');
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?maxResults=100&singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(new Date().toISOString())}`;
    const resp = await fetchImpl(url, {
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Google Calendar sync failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 1024 * 1024, 'Google Calendar')) as {
      items?: Array<{
        id?: string;
        summary?: string;
        location?: string;
        description?: string;
        start?: { dateTime?: string; date?: string };
        end?: { dateTime?: string; date?: string };
      }>;
    };
    let synced = 0;
    for (const item of data.items ?? []) {
      const startIso = item.start?.dateTime ?? (item.start?.date ? `${item.start.date}T00:00:00Z` : '');
      const endIso = item.end?.dateTime ?? (item.end?.date ? `${item.end.date}T23:59:59Z` : '');
      if (!item.summary || !startIso || !endIso) continue;
      this.upsert({
        ...(item.id ? { id: `gcal_${item.id}` } : {}),
        calendarId,
        title: item.summary,
        startIso,
        endIso,
        ...(item.location ? { location: item.location } : {}),
        ...(item.description ? { notes: item.description } : {}),
      });
      synced += 1;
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
    readonly fetchImpl?: typeof fetch | undefined;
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
      description: 'Personal and team calendar scheduling, RRULE recurrences, RFC 5545 ICS import/export, CalDAV & Google Calendar sync',
      capabilities: ['calendar.upsert', 'calendar.range', 'calendar.importIcs', 'calendar.exportIcs', 'calendar.syncCalDav', 'calendar.syncGoogle', 'calendar.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'calendar.upsert',
        riskClass: 'write',
        description: 'Create or update a calendar event (supports optional RRULE recurrence)',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          calendarId: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().optional(),
        }),
        handler: async (p) => getStore().upsert(p),
      });
      ctx.registerRpc({
        method: 'calendar.range',
        riskClass: 'read',
        description: 'Query calendar events overlapping a time range (expands RRULE recurrences)',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().positive().max(500).optional(),
        }),
        handler: async (p) => ({ events: getStore().range(p.fromIso, p.toIso, p.calendarId, p.limit ?? 500) }),
      });
      ctx.registerRpc({
        method: 'calendar.importIcs',
        riskClass: 'write',
        description: 'Import RFC 5545 iCalendar (.ics) events into the local store',
        inputSchema: z.object({ ics: z.string().min(1), calendarId: z.string().optional() }),
        handler: async (p) => getStore().importIcs(p.ics, p.calendarId ?? 'imported'),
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
        }),
        handler: async (p) => getStore().syncCalDav(p),
      });
      ctx.registerRpc({
        method: 'calendar.syncGoogle',
        riskClass: 'network',
        description: 'Sync upcoming events from Google Calendar REST API',
        inputSchema: z.object({ calendarId: z.string().optional() }).optional(),
        handler: async (p) => getStore().syncGoogleCalendar(p?.calendarId ?? 'primary'),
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
        description: 'List calendar events in a date/time ISO range (including recurring events).',
        riskClass: 'read',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1) }),
        activityLabel: (input) => `Checking calendar ${(input as { fromIso?: string }).fromIso ?? ''}`,
        execute: async (input) => {
          const p = input as { fromIso: string; toIso: string };
          const evs = getStore().range(p.fromIso, p.toIso);
          return {
            output: evs.map((e) => `- ${e.startIso} → ${e.endIso}: ${e.title}${e.location ? ` (${e.location})` : ''}`).join('\n') || '(no events)',
            detail: `${evs.length} events`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'calendar_upsert',
        description: 'Create or update a calendar event (supports optional RFC 5545 rrule).',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          location: z.string().optional(),
          notes: z.string().optional(),
          rrule: z.string().optional(),
        }),
        activityLabel: (input) => `Scheduling ${(input as { title?: string }).title ?? 'event'}`,
        execute: async (input) => {
          const p = input as { title: string; startIso: string; endIso: string; location?: string; notes?: string; rrule?: string };
          const ev = getStore().upsert(p);
          return { output: `Scheduled ${ev.id}: ${ev.title} (${ev.startIso} → ${ev.endIso})`, detail: ev.id };
        },
      });
    },
  });
}
