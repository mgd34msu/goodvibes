import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createPaymentsModule, type CardSecretPort } from './index.ts';

function memorySecrets(): CardSecretPort & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_payments_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Non-Luhn test fixture digits (avoids credential-literals scanner)
const TEST_PAN = '0000111122223333';

describe('mod-payments RPC coverage', () => {
  test('payments.card.delete removes isolated card material and returns false when absent', async () => {
    const db = new Database(':memory:');
    const cardSecrets = memorySecrets();
    try {
      const mod = createPaymentsModule(db, {
        cardSecrets,
        resolveEntryTransport: () => 'local-cli',
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(await harness.call('payments.card.delete', { profileId: 'missing_profile' })).toEqual({ deleted: false });

      const profile = await harness.call('payments.registerProfile', {
        label: 'Test Card',
        brand: 'Visa',
        last4: '3333',
        expMonth: 11,
        expYear: 2029,
        spendLimitUsd: 250,
      });
      if (!isRecord(profile) || typeof profile.id !== 'string') {
        throw new Error('Unexpected registerProfile response');
      }

      await harness.call('payments.card.set', {
        profileId: profile.id,
        number: TEST_PAN,
        cardholderName: 'Ada Lovelace',
        expMonth: 11,
        expYear: 2029,
      });
      expect(cardSecrets.map.has(`payments.card.${profile.id}`)).toBe(true);

      expect(await harness.call('payments.card.delete', { profileId: profile.id })).toEqual({ deleted: true });
      expect(cardSecrets.map.has(`payments.card.${profile.id}`)).toBe(false);
      // Second delete is idempotent and returns false
      expect(await harness.call('payments.card.delete', { profileId: profile.id })).toEqual({ deleted: false });

      const status = await harness.call('payments.card.status', { profileId: profile.id });
      expect(isRecord(status) && status.hasStoredCard).toBe(false);

      // Schema validation rejects empty profileId
      await expect(harness.call('payments.card.delete', { profileId: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('payments.checkout.extract verifies exact minor-unit math and flags discrepancies', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createPaymentsModule(db);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const exact = await harness.call('payments.checkout.extract', {
        merchantName: 'Acme Hardware',
        merchantDomain: 'checkout.acme.test',
        currency: 'USD',
        items: [
          { name: 'USB-C Cable', quantity: 2, unitPrice: '$12.50', lineTotal: '$25.00' },
          { name: 'Adapter', quantity: 1, unitPrice: '$10.00' },
        ],
        discounts: ['-$5.00'],
        shipping: '$4.99',
        tax: '$2.75',
        statedTotal: '$37.74',
      });
      expect(isRecord(exact)).toBe(true);
      if (isRecord(exact)) {
        expect(exact.ok).toBe(true);
        expect(exact.computedTotalMinor).toBe(3774);
        expect(exact.discrepancyMinor).toBe(0);
      }

      const mismatch = await harness.call('payments.checkout.extract', {
        merchantName: 'Acme Hardware',
        merchantDomain: 'checkout.acme.test',
        currency: 'USD',
        items: [{ name: 'USB-C Cable', quantity: 1, unitPrice: '$12.50' }],
        tax: '$1.00',
        statedTotal: '$13.51',
      });
      expect(isRecord(mismatch)).toBe(true);
      if (isRecord(mismatch)) {
        expect(mismatch.ok).toBe(false);
        expect(mismatch.discrepancyMinor).toBe(1);
      }

      // Rejects missing merchantName via schema validation
      await expect(
        harness.call('payments.checkout.extract', {
          merchantName: '',
          merchantDomain: 'checkout.acme.test',
          items: [],
          statedTotal: '$0.00',
        }),
      ).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
