import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createRemoteAccessModule, RemoteAccessService, type RemoteAccessCallerPrincipal } from './index.ts';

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
        eventId: 'ev_remote_test',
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

describe('mod-remote-access RPC coverage', () => {
  test('pairing.companion.list and pairing.companion.revoke enforce owner-only access and track revocation state', async () => {
    const db = new Database(':memory:');
    let caller: RemoteAccessCallerPrincipal = { kind: 'owner' };
    try {
      const mod = createRemoteAccessModule(db, undefined, undefined, undefined, () => caller);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(await harness.call('pairing.companion.list', {})).toEqual({ tokens: [] });

      const minted = await harness.call('pairing.companion.mint', { surface: 'desktop', peerId: 'peer_1' });
      const record = isRecord(minted) && isRecord(minted.record) ? minted.record : minted;
      if (!isRecord(record) || typeof record.id !== 'string') {
        throw new Error('Unexpected pairing.companion.mint response');
      }

      const activeList = await harness.call('pairing.companion.list', {});
      expect(isRecord(activeList) && Array.isArray(activeList.tokens) && activeList.tokens.length).toBe(1);

      // Device callers cannot list or revoke companion tokens
      caller = { kind: 'device', deviceId: 'dev_1', scopes: ['read'] };
      await expect(harness.call('pairing.companion.list', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(harness.call('pairing.companion.revoke', { id: record.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Owner revokes token and sees it only when includeRevoked is true
      caller = { kind: 'owner' };
      expect(await harness.call('pairing.companion.revoke', { id: record.id })).toEqual({ revoked: true });
      expect(await harness.call('pairing.companion.revoke', { id: record.id })).toEqual({ revoked: false });
      expect(await harness.call('pairing.companion.list', {})).toEqual({ tokens: [] });

      const withRevoked = await harness.call('pairing.companion.list', { includeRevoked: true });
      expect(isRecord(withRevoked) && Array.isArray(withRevoked.tokens) && withRevoked.tokens.length).toBe(1);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('asking for a passkey is refused while the owner has none, and can always be switched off', () => {
    const db = new Database(':memory:');
    try {
      const { stepUp } = new RemoteAccessService(db);
      expect(stepUp.admitStepUpRequirement(true)).toMatchObject({ admitted: false, activeCredentials: 0 });
      expect(stepUp.admitStepUpRequirement(false)).toMatchObject({ admitted: true, activeCredentials: 0 });
    } finally {
      db.close();
    }
  });
});
