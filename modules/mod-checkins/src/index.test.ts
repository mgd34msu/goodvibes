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

  test('redacts custom getExtraSecrets values and refuses forged/mismatched sessionIds under active exposure', () => {
    const db = new Database(':memory:');
    const customSecret = 'corp_opaque_checkin_secret_9876543210';
    const exposed = new Set<string>(['sess-exposed']);
    let callerSid: string | undefined;
    try {
      const store = new CheckinStore(db, {
        getExtraSecrets: () => [customSecret],
        exposure: {
          isExposed: (sid) => exposed.has(sid),
          hasAnyExposed: () => exposed.size > 0,
        },
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-exposed',
        resolveCallerSessionId: () => callerSid,
      });

      // Forged unknown sessionId cannot bypass active exposure
      expect(() =>
        store.record({ mood: 'fine', note: 'injected', sessionId: 'sess-forged-clean' }),
      ).toThrow(/unverified sessionId/i);

      // Verified clean session succeeds and redacts custom vault secrets from mood and note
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
      callerSid = 'sess-exposed';
      expect(() => store.delete(rec.id, 'sess-clean')).toThrow(/does not match caller session/i);
      expect(() => store.delete(rec.id)).toThrow(/exposed/i);
    } finally {
      db.close();
    }
  });
});
