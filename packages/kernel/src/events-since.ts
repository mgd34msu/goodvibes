import type { Database } from 'bun:sqlite';
import type { EventEnvelope } from '@goodvibes/contracts';
import { readArchivedThroughSeqFromDb, readCurrentSeqFromDb } from './event-retention.ts';
import { storedEvent, textLengthOf } from './stored-events.ts';

/** Who comes back and has missed more than this gets the state as a whole instead. */
const MOST_MISSED = 1000;
/** So much is read at once, however much there is. */
const PAGE_CHARS = 262_144;

export interface ReadEventsSinceResult {
  /** The log doesn't have all of them any more, or they are too many. */
  readonly gap: boolean;
  readonly events: EventEnvelope[];
  /** These are all the events up to here. There may be more. */
  readonly upTo: number;
}

interface EventRow {
  readonly seq: number;
  readonly event_id: string;
  readonly ts: number;
  readonly session_id: string | null;
  readonly payload_json: string;
}

/** The next events after `since`, of one session and of none, or of all. */
export function readEventsSince(db: Database, since: number, sessionId?: string, mostMissed = MOST_MISSED): ReadEventsSinceResult {
  const current = readCurrentSeqFromDb(db);
  using first = db.prepare<{ seq: number | null }, []>('SELECT MIN(seq) AS seq FROM events');
  if (
    !Number.isSafeInteger(since)
    || since > current
    || since < Math.max(readArchivedThroughSeqFromDb(db), (first.get()?.seq ?? current + 1) - 1)
  ) return { gap: true, events: [], upTo: since };

  const which = `FROM events WHERE seq > ?1 ${sessionId ? 'AND (session_id IS NULL OR session_id = ?2)' : ''} ORDER BY seq`;
  const values: [number, ...string[]] = sessionId ? [since, sessionId] : [since];
  if (Number.isFinite(mostMissed)) {
    using tooMany = db.prepare<{ seq: number }, typeof values>(`SELECT seq ${which} LIMIT 1 OFFSET ${mostMissed}`);
    if (tooMany.get(...values)) return { gap: true, events: [], upTo: since };
  }

  using rows = db.prepare<EventRow, typeof values>(`SELECT seq, event_id, ts, session_id, payload_json ${which}`);
  const events: EventEnvelope[] = [];
  let chars = 0;
  let upTo = since;
  for (const row of rows.iterate(...values)) {
    if (chars >= PAGE_CHARS) return { gap: false, events, upTo };
    const event = storedEvent(db, row.payload_json);
    events.push({ seq: row.seq, eventId: row.event_id, ts: row.ts, ...(row.session_id ? { sessionId: row.session_id } : {}), event });
    // A very long text is stored beside it
    chars += row.payload_json.length + textLengthOf(event);
    upTo = row.seq;
  }
  return { gap: false, events, upTo: current };
}
