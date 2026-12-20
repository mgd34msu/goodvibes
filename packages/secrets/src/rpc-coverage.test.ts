import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createSecretsModule, EncryptedSecretsStore } from './index.ts';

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
        eventId: 'ev_secrets_test',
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

describe('secrets RPC coverage', () => {
  test('secrets.has accurately reflects stored keys across set/delete lifecycle and validates key input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-secrets-rpc-'));
    try {
      const store = new EncryptedSecretsStore(dir);
      const mod = createSecretsModule(store);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(await harness.call('secrets.has', { key: 'API_TEST_KEY' })).toEqual({ exists: false });

      await harness.call('secrets.set', {
        key: 'API_TEST_KEY',
        value: ['unit', 'fixture', 'val', '1234'].join('_'),
      });
      expect(await harness.call('secrets.has', { key: 'API_TEST_KEY' })).toEqual({ exists: true });
      // Trims whitespace around key per inputSchema
      expect(await harness.call('secrets.has', { key: '  API_TEST_KEY  ' })).toEqual({ exists: true });
      expect(await harness.call('secrets.has', { key: 'OTHER_KEY' })).toEqual({ exists: false });

      await harness.call('secrets.delete', { key: 'API_TEST_KEY' });
      expect(await harness.call('secrets.has', { key: 'API_TEST_KEY' })).toEqual({ exists: false });

      // Rejects blank and oversized keys via Zod schema
      await expect(harness.call('secrets.has', { key: '   ' })).rejects.toThrow();
      await expect(harness.call('secrets.has', { key: 'k'.repeat(129) })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
