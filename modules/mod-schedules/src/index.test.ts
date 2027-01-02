import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { cronMatchesDate, isValidCron, ScheduleStore } from './index.ts';

describe('mod-schedules', () => {
  test('validates 5-field cron, detects due jobs once per minute bucket, and toggles state', () => {
    expect(isValidCron('*/15 9-17 * * 1-5')).toBe(true);
    expect(isValidCron('invalid')).toBe(false);
    const t = new Date('2026-12-11T09:30:00Z'); // Friday
    expect(cronMatchesDate('*/15 9-17 * * 1-5', t)).toBe(true);

    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const s = store.create({ name: 'Standup', cron: '30 9 * * *', prompt: 'Summarize PRs' });
      expect(store.findDue(t).map((x) => x.id)).toEqual([s.id]);
      store.markRunRecord(s.id, t.getTime());
      expect(store.findDue(t).length).toBe(0);
      expect(store.setEnabled(s.id, false)).toBe(true);
      expect(store.delete(s.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
