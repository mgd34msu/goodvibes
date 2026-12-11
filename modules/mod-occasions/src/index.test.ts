import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { OccasionStore } from './index.ts';

describe('mod-occasions', () => {
  test('validates calendar dates and calculates upcoming occasions across year wrap', () => {
    const db = new Database(':memory:');
    try {
      const store = new OccasionStore(db);
      expect(() => store.save({ title: 'Bad', month: 2, day: 31 })).toThrow();
      store.save({ title: 'New Year', kind: 'holiday', month: 1, day: 1 });
      const up = store.upcoming(10, new Date('2026-12-28T00:00:00Z'));
      expect(up[0]?.title).toBe('New Year');
      expect(up[0]?.daysUntil).toBe(4);
    } finally {
      db.close();
    }
  });
});
