import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { PaymentVaultStore } from './index.ts';

describe('mod-payments', () => {
  test('stores tokenized last4 profiles only and enforces spend caps', () => {
    const db = new Database(':memory:');
    try {
      const store = new PaymentVaultStore(db);
      expect(() => store.registerProfile({ label: 'Bad', brand: 'Visa', last4: '4111111111111111', expMonth: 12, expYear: 2028, spendLimitUsd: 50 })).toThrow();
      const prof = store.registerProfile({ label: 'Cloud card', brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2028, spendLimitUsd: 100 });
      expect(store.checkSpendCap(prof.id, 45).allowed).toBe(true);
      expect(store.checkSpendCap(prof.id, 150).allowed).toBe(false);
      // Cumulative daily ledger enforcement
      const fixedDay = new Date('2026-12-15T12:00:00Z');
      store.recordPurchase({ profileId: prof.id, merchant: 'CloudHost', amountUsd: 60, now: fixedDay });
      expect(store.budgetStatus(prof.id, fixedDay).dailySpentUsd).toBe(60);
      expect(store.checkSpendCap(prof.id, 50, fixedDay).allowed).toBe(false);
      expect(store.checkSpendCap(prof.id, 40, fixedDay).allowed).toBe(true);
      expect(store.deleteProfile(prof.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
