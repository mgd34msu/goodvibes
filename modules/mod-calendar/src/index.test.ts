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
      expect(store.delete(ev.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
