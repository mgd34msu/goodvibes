import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface CalendarEventRecord {
  readonly id: string;
  readonly calendarId: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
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

export class CalendarStore {
  constructor(private readonly db: Database) {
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
        notes TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_start ON mod_calendar_events(start_ms);
    `);
  }

  upsert(input: {
    readonly id?: string | undefined;
    readonly calendarId?: string | undefined;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
  }): CalendarEventRecord {
    const start = parseStrictIso(input.startIso, 'startIso');
    const end = parseStrictIso(input.endIso, 'endIso');
    if (end.ms < start.ms) throw new Error('Calendar event endIso cannot precede startIso');
    const id = input.id?.trim() || `cal_${randomUUID().slice(0, 10)}`;
    const calendarId = redactLocalText(input.calendarId?.trim() || 'primary');
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Calendar event title cannot be empty');
    const location = input.location !== undefined ? redactLocalText(input.location.trim()) : undefined;
    const notes = input.notes !== undefined ? redactLocalText(input.notes) : undefined;
    this.db.query(`
      INSERT INTO mod_calendar_events (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        calendar_id = excluded.calendar_id,
        title = excluded.title,
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        start_iso = excluded.start_iso,
        end_iso = excluded.end_iso,
        location = excluded.location,
        notes = excluded.notes
    `).run(id, calendarId, title, start.ms, end.ms, start.canonical, end.canonical, location ?? null, notes ?? null);
    return {
      id,
      calendarId,
      title,
      startIso: start.canonical,
      endIso: end.canonical,
      ...(location !== undefined ? { location } : {}),
      ...(notes !== undefined ? { notes } : {}),
    };
  }

  range(fromIso: string, toIso: string, calendarId?: string, limit = 500): CalendarEventRecord[] {
    const from = parseStrictIso(fromIso, 'fromIso');
    const to = parseStrictIso(toIso, 'toIso');
    if (to.ms < from.ms) throw new Error('Calendar range toIso cannot precede fromIso');
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 500)));
    const rows = this.db.query<
      { id: string; calendar_id: string; title: string; start_iso: string; end_iso: string; location: string | null; notes: string | null },
      [number, number, string | null, string | null, number]
    >(
      'SELECT * FROM mod_calendar_events WHERE end_ms >= ? AND start_ms <= ? AND (? IS NULL OR calendar_id = ?) ORDER BY start_ms ASC LIMIT ?',
    ).all(from.ms, to.ms, calendarId ?? null, calendarId ?? null, clampedLimit);
    return rows.map((r) => ({
      id: r.id,
      calendarId: r.calendar_id,
      title: r.title,
      startIso: r.start_iso,
      endIso: r.end_iso,
      ...(r.location !== null ? { location: r.location } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
    }));
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_calendar_events WHERE id = ?').run(id).changes > 0;
  }
}

export function createCalendarModule(db: Database): GoodVibesModule {
  let store: CalendarStore | null = null;
  const getStore = (): CalendarStore => {
    if (!store) store = new CalendarStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-calendar',
      name: 'Calendar (CalDAV / Google)',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Personal and team calendar event scheduling and range queries',
      capabilities: ['calendar.upsert', 'calendar.range', 'calendar.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'calendar.upsert',
        riskClass: 'write',
        description: 'Create or update a calendar event',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          calendarId: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          startIso: z.string().min(1),
          endIso: z.string().min(1),
          location: z.string().optional(),
          notes: z.string().optional(),
        }),
        handler: async (p) => getStore().upsert(p),
      });
      ctx.registerRpc({
        method: 'calendar.range',
        riskClass: 'read',
        description: 'Query calendar events overlapping a time range',
        inputSchema: z.object({
          fromIso: z.string().min(1),
          toIso: z.string().min(1),
          calendarId: z.string().optional(),
          limit: z.number().int().positive().max(500).optional(),
        }),
        handler: async (p) => ({ events: getStore().range(p.fromIso, p.toIso, p.calendarId, p.limit ?? 500) }),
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
        description: 'List calendar events in a date/time ISO range.',
        riskClass: 'read',
        inputSchema: z.object({ fromIso: z.string().min(1), toIso: z.string().min(1) }),
        activityLabel: () => 'Querying calendar events',
        execute: async (i) => {
          const p = i as { fromIso: string; toIso: string };
          const evs = getStore().range(p.fromIso, p.toIso);
          return { output: evs.map((e) => `- [${e.startIso}] ${e.title}${e.location ? ` @ ${e.location}` : ''}`).join('\n') || '(no events)', detail: `${evs.length} events` };
        },
      });
      ctx.registerTool?.({
        name: 'calendar_upsert',
        description: 'Create or update a calendar event.',
        riskClass: 'write',
        inputSchema: z.object({ title: z.string().min(1), startIso: z.string().min(1), endIso: z.string().min(1), location: z.string().optional(), notes: z.string().optional() }),
        activityLabel: (i) => `Scheduling calendar event: ${(i as { title?: string }).title ?? ''}`,
        execute: async (i) => {
          const ev = getStore().upsert(i as { title: string; startIso: string; endIso: string; location?: string; notes?: string });
          return { output: `Saved event ${ev.id}: ${ev.title} (${ev.startIso})`, detail: ev.id };
        },
      });
    },
  });
}
