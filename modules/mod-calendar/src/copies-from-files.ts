/**
 * 4.7.1 stored the events of a calendar file once more for each calendar name it was imported with, and an event that was made
 * here once more when it came back in a file. Of copies that say the same in everything one stays: the event that was made here,
 * or else the one that was imported last with a name. Copies that say different things all stay.
 */
import type { Database } from 'bun:sqlite';
import { OWN_UID_END } from './ics-writing.ts';

const KEPT_HERE = 'account_id IS NULL AND subscription_id IS NULL AND remote_href IS NULL';
const FROM_A_FILE = "id GLOB 'ics_*'";

const UIDS_TO_LOOK_AT = `
  SELECT remote_uid AS uid FROM mod_calendar_events
   WHERE ${KEPT_HERE} AND remote_uid IS NOT NULL AND ${FROM_A_FILE}
   GROUP BY remote_uid HAVING COUNT(DISTINCT calendar_id) > 1 OR substr(remote_uid, -${OWN_UID_END.length}) = '${OWN_UID_END}'
`;
/** An event with all its dates: what begins with its id and "@". */
const ofWhole = (id: string): string => `(id = ${id} OR (id > ${id} || '@' AND id < ${id} || 'A'))`;
/** All events of one UID, those of the copy that should stay first. `?2` is the id of the event that was made here. */
const EVENTS_OF_UID = `
  SELECT CASE WHEN recurrence_id IS NULL THEN id ELSE substr(id, 1, instr(id || '@', '@') - 1) END AS whole,
         json_array(title, start_ms, end_ms, location, notes, rrule, time_zone, exdates_json, rdates_json, recurrence_id, organizer, attendees_json, all_day, cancelled) AS says
    FROM mod_calendar_events
   WHERE rowid IN (
     SELECT rowid FROM mod_calendar_events INDEXED BY idx_calendar_file_uid WHERE ${KEPT_HERE} AND remote_uid = ?1 AND ${FROM_A_FILE}
     UNION SELECT rowid FROM mod_calendar_events WHERE +account_id IS NULL AND subscription_id IS NULL AND remote_href IS NULL AND ${ofWhole('?2')})
   ORDER BY ${FROM_A_FILE}, calendar_id = 'imported', rowid DESC
`;
const REMOVE_WHOLE = `DELETE FROM mod_calendar_events WHERE ${ofWhole('?1')}`;

export const COPIES_FROM_FILES = [UIDS_TO_LOOK_AT, EVENTS_OF_UID, REMOVE_WHOLE].join(';');

export function keepOneOfEachCopy(db: Database): void {
  const eventsOf = db.query<{ whole: string; says: string }, [string, string | null]>(EVENTS_OF_UID);
  const remove = db.query<unknown, [string]>(REMOVE_WHOLE);
  for (const { uid } of db.query<{ uid: string }, []>(UIDS_TO_LOOK_AT).all()) {
    const copies = new Map<string, string[]>();
    for (const { whole, says } of eventsOf.all(uid, uid.endsWith(OWN_UID_END) ? uid.slice(0, -OWN_UID_END.length) : null)) {
      copies.set(whole, [...copies.get(whole) ?? [], says]);
    }
    const kept = new Set<string>();
    for (const [whole, dates] of copies) {
      const says = JSON.stringify(dates.sort());
      if (kept.has(says)) remove.run(whole);
      kept.add(says);
    }
  }
}
