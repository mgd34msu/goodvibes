import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { createECDH, randomBytes } from 'node:crypto';
import { REMOVED_ELSEWHERE, RemoteAccessService } from './index.ts';
import { sharedDevices, sharedPlaces } from './shared-devices.ts';

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

/** One machine of a group, with what it gives to the others and takes from them. */
function machine() {
  const db = new Database(':memory:');
  open.push(db);
  const kept = new Map<string, string>();
  const signedWith: string[] = [];
  const service: RemoteAccessService = new RemoteAccessService(db, () => Date.now(), undefined, {
    secretStore: { get: (key) => kept.get(key), set: (key, value) => { kept.set(key, value); }, delete: (key) => kept.delete(key) },
    pushDnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    pushRequestFn: async (_url, _addresses, init) => {
      signedWith.push(new Headers(init?.headers).get('authorization')?.split('k=')[1] ?? '');
      return new Response(null, { status: 201 });
    },
  });
  return {
    service, signedWith,
    devices: sharedDevices(db, () => service, (id) => { service.revokeDevice(id, REMOVED_ELSEWHERE, { isAlone: true }); }, () => {}),
    places: sharedPlaces(db, () => service),
  };
}

const pair = ({ service }: ReturnType<typeof machine>): { readonly id: string; readonly token: string } => {
  const { code } = service.createPairingCode({ scopes: ['session:read', 'admin'] });
  const { device, bearerToken } = service.redeemPairingCode({ code, deviceName: 'Phone', principalId: 'me' });
  return { id: device.id, token: bearerToken };
};

test('a device that was removed on one machine is not let in again by what another one still knows of it', () => {
  const [first, second] = [machine(), machine()];
  const { id, token } = pair(first);
  const known = first.devices.get(id);
  expect(second.devices.put(id, known)).toBe('put');
  expect(second.service.verifyAnyDeviceToken(token)).toMatchObject({ valid: true, deviceId: id });

  second.service.revokeDevice(id);
  expect(second.devices.put(id, known)).toBe('declined');
  expect(second.service.verifyAnyDeviceToken(token).valid).toBe(false);
  // The same on the one it was paired with, once it hears of the removal.
  first.devices.remove(id);
  expect(first.service.verifyAnyDeviceToken(token).valid).toBe(false);
  expect(first.devices.put(id, known)).toBe('declined');
});

test('another machine tells the browser something with the pair of keys that browser was asked with', async () => {
  const [first, second] = [machine(), machine()];
  const { id } = pair(first);
  const ecdh = createECDH('prime256v1');
  first.service.registerPushSubscription({
    deviceId: id, endpoint: 'https://push.example.com/send/one', p256dh: ecdh.generateKeys('base64url'), auth: randomBytes(16).toString('base64url'),
  });
  second.devices.put(id, first.devices.get(id));
  for (const [placeId, place] of first.places.all()) expect(second.places.put(placeId, place)).toBe('put');

  expect((await second.service.dispatchPush({ deviceId: id, title: 'Your assistant', body: 'The train is late' })).sent).toBe(1);
  expect(second.signedWith).toEqual([first.service.getOrCreateVapidKeys().publicKeyBase64Url]);
  expect(second.service.getOrCreateVapidKeys().publicKeyBase64Url).not.toBe(second.signedWith[0]!);
});
