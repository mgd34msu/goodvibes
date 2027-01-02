import { createECDH, randomBytes } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  createRemoteAccessModule,
  encryptWebPushPayload,
  generatePairingQr,
  RemoteAccessService,
  signVapidJwt,
  type RemoteAccessCallerPrincipal,
} from './index.ts';

describe('mod-remote-access', () => {
  test('enforces single-use expiring pairing codes, token revocation, and HTTPS SSRF-safe push dispatch', async () => {
    const db = new Database(':memory:');
    try {
      let now = 2_000_000;
      const delivered: string[] = [];
      const svc = new RemoteAccessService(db, () => now, async (ep, payload) => {
        delivered.push(`${ep}:${payload.title}`);
        return { delivered: true };
      });

      const offer = svc.createPairingCode({ scopes: ['session:read'], ttlMs: 60_000 });
      const { device, bearerToken } = svc.redeemPairingCode({ code: offer.code, deviceName: 'Phone', principalId: 'op-1' });
      expect(svc.verifyAnyDeviceToken(bearerToken)).toMatchObject({ valid: true, deviceId: device.id });
      // Replay must fail
      expect(() => svc.redeemPairingCode({ code: offer.code, deviceName: 'Clone', principalId: 'op-1' })).toThrow();

      // Expired code must fail
      const expired = svc.createPairingCode({ ttlMs: 30_000 });
      now += 40_000;
      expect(() => svc.redeemPairingCode({ code: expired.code, deviceName: 'Late', principalId: 'op-1' })).toThrow();

      // Push SSRF check
      expect(() => svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://169.254.169.254/push' })).toThrow();
      const firstSub = svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://fcm.googleapis.com/fcm/send/sub1' });
      // G-R3 #2: re-registering same (deviceId, endpoint) upserts in place instead of duplicating or exhausting 16 slots
      for (let i = 0; i < 20; i += 1) {
        const upserted = svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://fcm.googleapis.com/fcm/send/sub1' });
        expect(upserted.id).toBe(firstSub.id);
      }
      const res = await svc.dispatchPush({ deviceId: device.id, title: 'Approval needed', body: 'Check session' });
      expect(res.sent).toBe(1);
      expect(delivered[0]).toContain('Approval needed');
      expect(svc.unregisterPushSubscription({ deviceId: device.id, endpoint: 'https://fcm.googleapis.com/fcm/send/sub1' })).toEqual({ removed: 1 });
      expect((await svc.dispatchPush({ deviceId: device.id, title: 'After unsub', body: 'None' })).sent).toBe(0);

      expect(svc.revokeDevice(device.id)).toBe(true);
      expect(svc.verifyAnyDeviceToken(bearerToken).valid).toBe(false);

      // Pairing QR, RFC 8291 Web Push encryption, and VAPID ES256 JWT
      const qr = generatePairingQr('https://box.tailnet.ts.net/#pair=GVP-TEST');
      expect(qr.svg).toContain('<svg');
      expect(qr.ascii).toContain('██');
      const clientEcdh = createECDH('prime256v1');
      clientEcdh.generateKeys();
      const enc = encryptWebPushPayload({
        plaintext: '{"title":"Hello"}',
        clientPublicKeyBase64Url: clientEcdh.getPublicKey().toString('base64url'),
        authSecretBase64Url: randomBytes(16).toString('base64url'),
      });
      expect(enc.ciphertext.byteLength).toBeGreaterThan(32);
      const vapid = signVapidJwt({ audience: 'https://fcm.googleapis.com', subject: 'mailto:ops@goodvibes.local' });
      expect(vapid.jwt.split('.').length).toBe(3);
    } finally {
      db.close();
    }
  });

  test('createRemoteAccessModule RPC handlers enforce cross-device isolation, paired-device RFC 8291 keys, and remote.unregisterPush', async () => {
    const db = new Database(':memory:');
    try {
      const delivered: Array<{ readonly endpoint: string; readonly title: string }> = [];
      let caller: RemoteAccessCallerPrincipal | undefined = { kind: 'owner' };
      const mod = createRemoteAccessModule(
        db,
        async (endpoint, payload) => {
          delivered.push({ endpoint, title: payload.title });
          return { delivered: true };
        },
        undefined,
        undefined,
        () => caller,
      );

      type RegisteredRpc = {
        readonly parseAndInvoke: (raw: unknown) => Promise<unknown>;
      };
      const rpcs = new Map<string, RegisteredRpc>();
      const ctx: ModuleContext = {
        registerRpc<TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) {
          rpcs.set(reg.method, {
            parseAndInvoke: async (raw: unknown) => {
              const parsed = reg.inputSchema.parse(raw);
              return await reg.handler(parsed);
            },
          });
        },
        publishEvent() {
          throw new Error('Unexpected publishEvent call');
        },
      };
      await mod.setup(ctx);

      const callRpc = async <T>(method: string, params: unknown): Promise<T> => {
        const entry = rpcs.get(method);
        if (!entry) throw new Error(`Missing RPC handler: ${method}`);
        return (await entry.parseAndInvoke(params)) as T;
      };

      const makeKeys = (): { readonly p256dh: string; readonly auth: string } => {
        const ecdh = createECDH('prime256v1');
        ecdh.generateKeys();
        return {
          p256dh: ecdh.getPublicKey().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        };
      };

      // Pair two distinct devices as owner
      const offerA = await callRpc<{ code: string }>('remote.createPairingCode', { scopes: ['session:read'] });
      const redeemedA = await callRpc<{ device: { id: string } }>('remote.redeemPairingCode', {
        code: offerA.code,
        deviceName: 'Phone A',
        principalId: 'op-a',
      });
      const offerB = await callRpc<{ code: string }>('remote.createPairingCode', { scopes: ['session:read'] });
      const redeemedB = await callRpc<{ device: { id: string } }>('remote.redeemPairingCode', {
        code: offerB.code,
        deviceName: 'Phone B',
        principalId: 'op-b',
      });

      const deviceA = redeemedA.device.id;
      const deviceB = redeemedB.device.id;
      const keysA = makeKeys();
      const keysB = makeKeys();
      const endpointA = 'https://fcm.googleapis.com/fcm/send/device-a';
      const endpointB = 'https://fcm.googleapis.com/fcm/send/device-b';

      // Owner registers a subscription on Device B (manual fallback allowed for owner)
      await callRpc('remote.registerPush', { deviceId: deviceB, endpoint: endpointB });

      // Authenticate as Device A
      caller = { kind: 'device', deviceId: deviceA };

      // 1. Mandatory RFC 8291 p256dh + auth enforcement for paired devices
      await expect(
        callRpc('remote.registerPush', { deviceId: deviceA, endpoint: endpointA }),
      ).rejects.toThrow(/p256dh and auth/i);

      // Succeeds for own device once p256dh + auth are supplied
      const subA = await callRpc<{ id: string; deviceId: string; endpoint: string }>('remote.registerPush', {
        deviceId: deviceA,
        endpoint: endpointA,
        p256dh: keysA.p256dh,
        auth: keysA.auth,
      });
      expect(subA.deviceId).toBe(deviceA);
      expect(subA.endpoint).toBe(endpointA);

      // 2. Cross-device assertDeviceAccess isolation: Device A cannot touch Device B
      await expect(
        callRpc('remote.registerPush', {
          deviceId: deviceB,
          endpoint: 'https://fcm.googleapis.com/fcm/send/hijack',
          p256dh: keysB.p256dh,
          auth: keysB.auth,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        callRpc('remote.unregisterPush', { deviceId: deviceB, endpoint: endpointB }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      await expect(
        callRpc('remote.dispatchPush', { deviceId: deviceB, title: 'Cross-device', body: 'Blocked' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // 3. Device A can dispatch and unregister its own endpoint via remote.unregisterPush RPC
      const sentBefore = await callRpc<{ sent: number }>('remote.dispatchPush', {
        deviceId: deviceA,
        title: 'Own Ping',
        body: 'Hello A',
      });
      expect(sentBefore.sent).toBe(1);
      expect(delivered.some((d) => d.endpoint === endpointA && d.title === 'Own Ping')).toBe(true);

      const unreg = await callRpc<{ removed: number }>('remote.unregisterPush', {
        deviceId: deviceA,
        endpoint: endpointA,
      });
      expect(unreg).toEqual({ removed: 1 });

      const sentAfter = await callRpc<{ sent: number }>('remote.dispatchPush', {
        deviceId: deviceA,
        title: 'After Unregister',
        body: 'Should not send',
      });
      expect(sentAfter.sent).toBe(0);

      // Device B's subscription remains untouched
      caller = { kind: 'owner' };
      const sentB = await callRpc<{ sent: number }>('remote.dispatchPush', {
        deviceId: deviceB,
        title: 'Still Active',
        body: 'Hello B',
      });
      expect(sentB.sent).toBe(1);
      expect(delivered.some((d) => d.endpoint === endpointB && d.title === 'Still Active')).toBe(true);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
