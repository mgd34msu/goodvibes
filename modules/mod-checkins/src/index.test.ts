import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CheckinStore } from './index.ts';

describe('mod-checkins', () => {
  test('records, lists, and deletes operator check-ins', () => {
    const db = new Database(':memory:');
    try {
      const store = new CheckinStore(db);
      const c = store.record({ mood: 'focused', energy: 8, note: 'Shipped Milestone 3' });
      expect(store.list().length).toBe(1);
      expect(c.energy).toBe(8);
      expect(store.delete(c.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
