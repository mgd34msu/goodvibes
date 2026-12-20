import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  createPeerLinksModule,
  intersectModeCeiling,
  PeerLinkStore,
  type PeerLinksCallerPrincipal,
} from './index.ts';

describe('mod-peer-links', () => {
  test('never elevates above host ceiling, verifies hashed tokens in constant time, and supports revocation', () => {
    const db = new Database(':memory:');
    try {
      expect(intersectModeCeiling('ask', 'yolo')).toBe('ask');
      expect(intersectModeCeiling('just-vibes', 'plan')).toBe('plan');

      const store = new PeerLinkStore(db);
      const { link, bearerToken } = store.createLink({
        label: 'gpu-node',
        url: 'https://gpu.tail.ts.net:4410',
        linkOrigin: 'tailnet:gpu-node',
        requestedCeiling: 'yolo',
        hostCeiling: 'jev-decides',
      });
      expect(link.modeCeiling).toBe('jev-decides');
      expect(JSON.stringify(store.listLinks())).not.toContain(bearerToken);

      const ok = store.verifyToken(link.id, bearerToken, 'ask');
      expect(ok.valid).toBe(true);
      expect(ok.effectiveCeiling).toBe('ask');
      expect(store.verifyToken(link.id, 'wrong-token', 'yolo').valid).toBe(false);

      expect(store.revokeLink(link.id)).toBe(true);
      expect(store.verifyToken(link.id, bearerToken, 'yolo').valid).toBe(false);
    } finally {
      db.close();
    }
  });

  test('peers.createLink rejects expiring and continuation callers while allowing permanent callers', async () => {
    const db = new Database(':memory:');
    let caller: PeerLinksCallerPrincipal | undefined;
    const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
    const mod = createPeerLinksModule(
      db,
      () => 'ask',
      undefined,
      undefined,
      () => caller,
    );
    const ctx: ModuleContext = {
      registerRpc: (def) => {
        rpcs.set(def.method, async (raw: unknown) => {
          const parsed = def.inputSchema ? def.inputSchema.parse(raw) : raw;
          return def.handler(parsed as never);
        });
      },
      publishEvent: () => { throw new Error('Unexpected publishEvent'); },
    };
    void mod.setup(ctx);
    const createLink = rpcs.get('peers.createLink')!;
    const payload = {
      label: 'peer-host',
      url: 'https://peer.example.test:4410',
      linkOrigin: 'tailnet:peer-host',
      requestedCeiling: 'ask',
    };
    try {
      caller = { kind: 'owner', authSource: 'token', credentialExpiresAt: Date.now() + 300_000 };
      await expect(createLink(payload)).rejects.toThrow(/short-lived or continuation/i);

      caller = { kind: 'owner', authSource: 'continuation', credentialExpiresAt: Date.now() + 60_000 };
      await expect(createLink(payload)).rejects.toThrow(/short-lived or continuation/i);

      caller = { kind: 'device', deviceId: 'dev-1', scopes: ['admin'], authSource: 'continuation' };
      await expect(createLink(payload)).rejects.toThrow(/short-lived or continuation/i);

      // Permanent owner caller succeeds
      caller = { kind: 'owner', authSource: 'token' };
      const res = (await createLink(payload)) as { readonly bearerToken: string; readonly link: { readonly id: string } };
      expect(res.bearerToken.startsWith('gvpeer_')).toBe(true);
      expect(res.link.id).toBeTruthy();

      // peers.verifyToken rejects short-lived / continuation credentials with an accurate error message
      const verifyToken = rpcs.get('peers.verifyToken')!;
      caller = { kind: 'owner', authSource: 'continuation', credentialExpiresAt: Date.now() + 60_000 };
      await expect(
        verifyToken({ linkId: res.link.id, presentedToken: res.bearerToken }),
      ).rejects.toThrow('Forbidden: short-lived or continuation credentials cannot verify peer link tokens');

      caller = { kind: 'owner', authSource: 'token' };
      const verified = (await verifyToken({
        linkId: res.link.id,
        presentedToken: res.bearerToken,
      })) as { readonly valid: boolean };
      expect(verified.valid).toBe(true);
    } finally {
      void mod.dispose?.();
      db.close();
    }
  });

  test('forwardHandoffChunks forwards init -> chunks -> commit over DNS-pinned HTTPS, enforces allowInsecureHttp, and never leaks bearer tokens', async () => {
    const db = new Database(':memory:');
    try {
      const store = new PeerLinkStore(db);
      const { link, bearerToken } = store.createLink({
        label: 'build-box',
        url: 'https://build.tail.example:4410/gv',
        linkOrigin: 'tailnet:build-box',
        requestedCeiling: 'ask',
        hostCeiling: 'ask',
      });

      const calls: Array<{
        readonly url: string;
        readonly addresses: readonly string[];
        readonly authHeader: string;
        readonly body: { readonly method: string; readonly params: unknown };
      }> = [];

      const res = await store.forwardHandoffChunks(
        link.id,
        { handoffId: 'ho_1', totalChunks: 2 },
        [{ index: 0, data: 'chunk-0' }, { index: 1, data: 'chunk-1' }],
        { handoffId: 'ho_1', digest: 'abc123' },
        {
          bearerToken,
          dnsLookupFn: async () => [{ address: '100.64.10.5' }],
          requestFn: async (targetUrl, addresses, init) => {
            const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown };
            calls.push({
              url: targetUrl.toString(),
              addresses,
              authHeader: init?.headers?.['authorization'] ?? '',
              body: parsedBody,
            });
            return Response.json({ ok: true, step: parsedBody.method });
          },
        },
      );

      expect(res.chunksForwarded).toBe(2);
      expect(calls.length).toBe(4);
      expect(calls.map((c) => c.body.method)).toEqual([
        'session.handoff.init',
        'session.handoff.chunk',
        'session.handoff.chunk',
        'session.handoff.commit',
      ]);
      expect(calls[0]?.url).toBe('https://build.tail.example:4410/gv/api/rpc');
      expect(calls[0]?.addresses).toEqual(['100.64.10.5']);
      expect(calls[0]?.authHeader).toBe(`Bearer ${bearerToken}`);
      expect(res.chunkResponses.length).toBe(2);

      // Error echoing bearer token MUST scrub the token before throwing
      let caughtError = '';
      try {
        await store.forwardHandoffChunks(
          link.id,
          { handoffId: 'ho_2' },
          [{ index: 0 }],
          { handoffId: 'ho_2' },
          {
            bearerToken,
            dnsLookupFn: async () => [{ address: '100.64.10.5' }],
            requestFn: async () => {
              throw new Error(`transport failed with Authorization: Bearer ${bearerToken}`);
            },
          },
        );
      } catch (err) {
        caughtError = err instanceof Error ? err.message : String(err);
      }
      expect(caughtError).toContain('transport failed');
      expect(caughtError).not.toContain(bearerToken);

      // Plaintext http:// resolving to non-loopback is blocked unless allowInsecureHttp is set
      const { link: loopbackLink, bearerToken: loopTok } = store.createLink({
        label: 'local-peer',
        url: 'http://localhost:4410',
        linkOrigin: 'local',
        requestedCeiling: 'ask',
        hostCeiling: 'ask',
      });
      // Inject a non-loopback http link row bypassing createLink to confirm runtime policy enforcement
      db.query(
        'UPDATE mod_peer_links SET url = ? WHERE id = ?',
      ).run('http://lan.example:4410', loopbackLink.id);
      await expect(
        store.forwardHandoffChunks(
          loopbackLink.id,
          { handoffId: 'ho_3' },
          [],
          { handoffId: 'ho_3' },
          {
            bearerToken: loopTok,
            dnsLookupFn: async () => [{ address: '192.168.1.50' }],
            requestFn: async () => Response.json({ ok: true }),
          },
        ),
      ).rejects.toThrow(/https:\/\//i);

      // Explicit allowInsecureHttp permits the call
      const allowedHttp = await store.forwardHandoffChunks(
        loopbackLink.id,
        { handoffId: 'ho_4' },
        [],
        { handoffId: 'ho_4' },
        {
          bearerToken: loopTok,
          allowInsecureHttp: true,
          dnsLookupFn: async () => [{ address: '192.168.1.50' }],
          requestFn: async () => Response.json({ ok: true }),
        },
      );
      expect(allowedHttp.chunksForwarded).toBe(0);

      // Revoked link fails closed
      store.revokeLink(link.id);
      await expect(
        store.forwardHandoffChunks(link.id, {}, [], {}, { bearerToken }),
      ).rejects.toThrow(/Active peer link not found/i);
    } finally {
      db.close();
    }
  });

  test('peers.rpc and peers.revokeLink reject continuation and short-lived credentials', async () => {
    const db = new Database(':memory:');
    try {
      let caller: { kind: 'owner' | 'device'; authSource?: 'cookie' | 'token' | 'continuation'; credentialExpiresAt?: number } = {
        kind: 'owner',
        authSource: 'token',
      };
      const mod = createPeerLinksModule(db, () => 'ask', undefined, undefined, () => caller);
      const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
      await mod.setup({
        registerRpc(reg) {
          handlers.set(reg.method, async (raw: unknown) => reg.handler(reg.inputSchema.parse(raw)));
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent');
        },
      });

      const created = await handlers.get('peers.createLink')!({
        label: 'worker-peer',
        url: 'https://peer.example.test:4410',
        linkOrigin: 'test',
        requestedCeiling: 'ask',
      }) as { link: { id: string }; bearerToken: string };

      // Continuation caller rejected on peers.rpc and peers.revokeLink
      caller = { kind: 'owner', authSource: 'continuation' };
      await expect(handlers.get('peers.rpc')!({
        linkId: created.link.id,
        method: 'system.ping',
        bearerToken: created.bearerToken,
      })).rejects.toThrow(/continuation/i);
      await expect(handlers.get('peers.revokeLink')!({
        linkId: created.link.id,
      })).rejects.toThrow(/continuation/i);

      // Short-lived (credentialExpiresAt) caller also rejected
      caller = { kind: 'owner', authSource: 'token', credentialExpiresAt: Date.now() + 60_000 };
      await expect(handlers.get('peers.rpc')!({
        linkId: created.link.id,
        method: 'system.ping',
        bearerToken: created.bearerToken,
      })).rejects.toThrow(/short-lived|continuation/i);
      await expect(handlers.get('peers.revokeLink')!({
        linkId: created.link.id,
      })).rejects.toThrow(/short-lived|continuation/i);

      // Normal owner succeeds
      caller = { kind: 'owner', authSource: 'token' };
      expect(await handlers.get('peers.revokeLink')!({ linkId: created.link.id })).toEqual({ revoked: true });

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
