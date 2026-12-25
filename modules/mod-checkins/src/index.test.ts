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
      ).toThrow(/unknown or closed sessionId/i);

      // Verified session succeeds
      const rec = store.record({ mood: 'fine', energy: 7, note: 'Journal', sessionId: 'sess-clean' });

      // Caller-bound sessionId mismatch is refused
      callerSid = 'sess-other';
      expect(() => store.delete(rec.id, 'sess-clean')).toThrow(/does not match caller session/i);
      expect(store.delete(rec.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
