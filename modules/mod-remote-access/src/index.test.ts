import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { RemoteAccessService } from './index.ts';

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
      expect(svc.verifyDeviceToken(device.id, bearerToken).valid).toBe(true);
      // Replay must fail
      expect(() => svc.redeemPairingCode({ code: offer.code, deviceName: 'Clone', principalId: 'op-1' })).toThrow();

      // Expired code must fail
      const expired = svc.createPairingCode({ ttlMs: 30_000 });
      now += 40_000;
      expect(() => svc.redeemPairingCode({ code: expired.code, deviceName: 'Late', principalId: 'op-1' })).toThrow();

      // Push SSRF check
      expect(() => svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://169.254.169.254/push' })).toThrow();
      svc.registerPushSubscription({ deviceId: device.id, endpoint: 'https://fcm.googleapis.com/fcm/send/sub1' });
      const res = await svc.dispatchPush({ deviceId: device.id, title: 'Approval needed', body: 'Check session' });
      expect(res.sent).toBe(1);
      expect(delivered[0]).toContain('Approval needed');

      expect(svc.revokeDevice(device.id)).toBe(true);
      expect(svc.verifyDeviceToken(device.id, bearerToken).valid).toBe(false);
    } finally {
      db.close();
    }
  });
});
