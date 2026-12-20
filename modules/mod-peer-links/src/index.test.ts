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
});
