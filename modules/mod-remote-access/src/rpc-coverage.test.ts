import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createRemoteAccessModule, type RemoteAccessCallerPrincipal } from './index.ts';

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
  test('pairing.stableHost ranks tailscale MagicDNS, mDNS, gateway IP, first interface, and loopback', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createRemoteAccessModule(db);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(
        await harness.call('pairing.stableHost', {
          hostname: 'devbox',
          gatewayInterfaceIp: '192.168.1.20',
          mdnsResolvesToThisHost: true,
          tailscale: { up: true, magicDnsName: 'devbox.tailnet.ts.net.' },
        }),
      ).toEqual({
        host: 'devbox.tailnet.ts.net',
        kind: 'tailscale-magicdns',
        stable: true,
        alternateHost: '192.168.1.20',
      });

      expect(
        await harness.call('pairing.stableHost', {
          hostname: 'devbox',
          firstNonInternalIp: '10.0.0.5',
          mdnsResolvesToThisHost: true,
          tailscale: { up: false },
        }),
      ).toEqual({
        host: 'devbox.local',
        kind: 'mdns-local',
        stable: true,
        alternateHost: '10.0.0.5',
      });

      expect(
        await harness.call('pairing.stableHost', {
          hostname: 'devbox',
          gatewayInterfaceIp: '192.168.1.20',
        }),
      ).toEqual({
        host: '192.168.1.20',
        kind: 'gateway-interface',
        stable: false,
      });

      expect(
        await harness.call('pairing.stableHost', {
          hostname: 'devbox',
          firstNonInternalIp: '10.0.0.5',
        }),
      ).toEqual({
        host: '10.0.0.5',
        kind: 'first-interface',
        stable: false,
      });

      expect(await harness.call('pairing.stableHost', { hostname: 'devbox' })).toEqual({
        host: '127.0.0.1',
        kind: 'loopback',
        stable: false,
      });

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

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

  test('pairing.continuation.redeem is single-use and rejects invalid tokens', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createRemoteAccessModule(db);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const minted = await harness.call('pairing.continuation.mint', {
        deviceId: 'local-owner',
        principalId: 'owner-1',
        targetSurface: 'mobile',
        scopes: ['read'],
      });
      if (!isRecord(minted) || typeof minted.continuationToken !== 'string') {
        throw new Error('Unexpected pairing.continuation.mint response');
      }

      const first = await harness.call('pairing.continuation.redeem', {
        continuationToken: minted.continuationToken,
      });
      expect(isRecord(first)).toBe(true);
      if (isRecord(first)) {
        expect(first.deviceId).toBe('local-owner');
        expect(first.targetSurface).toBe('mobile');
      }

      // Replay fails closed
      await expect(
        harness.call('pairing.continuation.redeem', { continuationToken: minted.continuationToken }),
      ).rejects.toThrow();

      // Bogus / empty token rejected
      await expect(
        harness.call('pairing.continuation.redeem', { continuationToken: 'invalid-tok-xyz' }),
      ).rejects.toThrow();
      await expect(
        harness.call('pairing.continuation.redeem', { continuationToken: '' }),
      ).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('stepup.requirement.admit prevents lockout when 0 owner passkeys exist and allows disabling', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createRemoteAccessModule(db);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const refused = await harness.call('stepup.requirement.admit', { enable: true });
      expect(isRecord(refused)).toBe(true);
      if (isRecord(refused)) {
        expect(refused.admitted).toBe(false);
        expect(refused.activeCredentials).toBe(0);
      }

      const disabled = await harness.call('stepup.requirement.admit', { enable: false });
      expect(isRecord(disabled)).toBe(true);
      if (isRecord(disabled)) {
        expect(disabled.admitted).toBe(true);
        expect(disabled.activeCredentials).toBe(0);
      }

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('relay.reachability.probe enforces SSRF/scheme restrictions, validates timeoutMs, and redacts secrets', async () => {
    const db = new Database(':memory:');
    const secretVal = ['relay', 'probe', 'secret', '9999'].join('_');
    try {
      const mod = createRemoteAccessModule(db, undefined, undefined, undefined, undefined, {
        getExtraSecrets: () => [secretVal],
      });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // Rejects loopback, metadata IP, and insecure ws:// scheme without outbound requests
      await expect(
        harness.call('relay.reachability.probe', { relayUrl: 'ws://relay.example.test/ws' }),
      ).rejects.toThrow();
      await expect(
        harness.call('relay.reachability.probe', { relayUrl: 'wss://127.0.0.1:443/ws' }),
      ).rejects.toThrow();
      await expect(
        harness.call('relay.reachability.probe', { relayUrl: 'wss://169.254.169.254/ws' }),
      ).rejects.toThrow();

      // Redacts extra secrets if echoed in an invalid relay URL error
      let errMsg = '';
      try {
        await harness.call('relay.reachability.probe', { relayUrl: `ws://${secretVal}/ws` });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg.length).toBeGreaterThan(0);
      expect(errMsg).not.toContain(secretVal);

      // Schema validation rejects empty relayUrl and excessive timeoutMs
      await expect(harness.call('relay.reachability.probe', { relayUrl: '' })).rejects.toThrow();
      await expect(
        harness.call('relay.reachability.probe', { relayUrl: 'wss://relay.example.test/ws', timeoutMs: 30_001 }),
      ).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
