import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CheckinStore } from './index.ts';

describe('mod-checkins', () => {
  test('records, lists, and deletes operator check-ins', () => {
    const db = new Database(':memory:');
    try {
      const store = new CheckinStore(db);
      const older = store.record({ mood: 'focused', energy: 8, note: 'Shipped Milestone 3' });
      const newer = store.record({ note: 'Rested' });
      // Also when both were written in the same millisecond
      expect(store.page(1)).toEqual({ checkins: [newer], total: 2 });
      expect(store.page(1, 1)).toEqual({ checkins: [older], total: 2 });
      expect(store.delete(newer.id)).toBe(true);
      expect(store.page(50)).toEqual({ checkins: [older], total: 1 });
    } finally {
      db.close();
    }
  });

  test('refuses forged/mismatched sessionIds', () => {
    const db = new Database(':memory:');
    let callerSid: string | undefined;
    try {
      const store = new CheckinStore(db, {
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-other',
        resolveCallerSessionId: () => callerSid,
      });

      // Forged unknown sessionId is refused
      expect(() =>
        store.record({ mood: 'fine', note: 'injected', sessionId: 'sess-forged-clean' }),
      ).toThrow(/closed or no longer exists/);

      // Verified session succeeds
      const rec = store.record({ mood: 'fine', energy: 7, note: 'Journal', sessionId: 'sess-clean' });

      // Caller-bound sessionId mismatch is refused
      callerSid = 'sess-other';
      expect(() => store.delete(rec.id, 'sess-clean')).toThrow(/only act in its own name/);
      expect(store.delete(rec.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
