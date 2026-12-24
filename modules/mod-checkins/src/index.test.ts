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

  test('redacts custom getExtraSecrets values and refuses forged/mismatched sessionIds', () => {
    const db = new Database(':memory:');
    const customSecret = 'corp_opaque_checkin_secret_9876543210';
    let callerSid: string | undefined;
    try {
      const store = new CheckinStore(db, {
        getExtraSecrets: () => [customSecret],
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-other',
        resolveCallerSessionId: () => callerSid,
      });

      // Forged unknown sessionId is refused
      expect(() =>
        store.record({ mood: 'fine', note: 'injected', sessionId: 'sess-forged-clean' }),
      ).toThrow(/unknown or closed sessionId/i);

      // Verified session succeeds and redacts custom vault secrets from mood and note
      const rec = store.record({
        mood: `mood-${customSecret}`,
        energy: 7,
        note: `Journal with ${customSecret}`,
        sessionId: 'sess-clean',
      });
      expect(rec.mood).not.toContain(customSecret);
      expect(rec.note).not.toContain(customSecret);
      expect(rec.note).toContain('[REDACTED]');

      // Caller-bound sessionId mismatch is refused
      callerSid = 'sess-other';
      expect(() => store.delete(rec.id, 'sess-clean')).toThrow(/does not match caller session/i);
      expect(store.delete(rec.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
