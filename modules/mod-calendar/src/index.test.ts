import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CalendarStore } from './index.ts';

describe('mod-calendar', () => {
  test('upserts events, queries date ranges, rejects invalid intervals, and deletes', () => {
    const db = new Database(':memory:');
    try {
      const store = new CalendarStore(db);
      const ev = store.upsert({ title: 'Release review', startIso: '2026-12-15T14:00:00Z', endIso: '2026-12-15T15:00:00Z' });
      expect(() => store.upsert({ title: 'Bad', startIso: '2026-12-15T16:00:00Z', endIso: '2026-12-15T15:00:00Z' })).toThrow();
      expect(store.range('2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z').map((e) => e.id)).toEqual([ev.id]);
      // RRULE recurrence expansion + ICS export/import roundtrip
      store.upsert({ title: 'Daily Standup', startIso: '2026-12-15T09:00:00Z', endIso: '2026-12-15T09:15:00Z', rrule: 'FREQ=DAILY;COUNT=3' });
      const recur = store.range('2026-12-15T00:00:00Z', '2026-12-18T00:00:00Z');
      expect(recur.filter((e) => e.title === 'Daily Standup').length).toBe(3);
      const ics = store.exportIcs('2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z');
      expect(ics).toContain('BEGIN:VCALENDAR');
      expect(ics).toContain('SUMMARY:Release review');
      expect(store.importIcs(ics, 'roundtrip').imported).toBeGreaterThanOrEqual(1);
      expect(store.delete(ev.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
