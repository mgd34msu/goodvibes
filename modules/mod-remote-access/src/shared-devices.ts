/**
 * The paired devices as every machine of the group knows them: how each is let in, where it is told something, and the
 * passkeys made on it. So a device that was paired with one machine is let in by the others when that one is off.
 */
import type { Database } from 'bun:sqlite';
import type { SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { RemoteAccessService } from './index.ts';
import { isPushPlatform, type PushPlatform } from './native-push.ts';
import { VapidPairSchema } from './vapid-pairs.ts';

const DeviceSchema = z.object({
  name: z.string(),
  principalId: z.string(),
  scopes: z.array(z.string()),
  /** Of its token, which only the device has. */
  tokenHash: z.string().min(1),
  mintedBy: z.string().optional(),
  createdAt: z.number(),
});
type Device = z.infer<typeof DeviceSchema>;

const PlaceSchema = z.object({
  deviceId: z.string(),
  endpoint: z.string(),
  p256dh: z.string().optional(),
  auth: z.string().optional(),
  platform: z.custom<PushPlatform>((name) => typeof name === 'string' && isPushPlatform(name)),
  deviceToken: z.string().optional(),
  topic: z.string().optional(),
  /** A browser takes notifications only from whoever has the pair it was asked with. */
  vapid: VapidPairSchema.optional(),
});
type Place = z.infer<typeof PlaceSchema>;

const PasskeySchema = z.object({
  publicKey: z.string(),
  algorithm: z.string(),
  label: z.string(),
  deviceId: z.string(),
  createdAt: z.number(),
});
type Passkey = z.infer<typeof PasskeySchema>;

interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly principal_id: string;
  readonly scopes_json: string;
  readonly token_hash: string;
  readonly minted_by: string | null;
  readonly created_at: number;
}

interface PlaceRow {
  readonly id: string;
  readonly device_id: string;
  readonly endpoint: string;
  readonly p256dh: string | null;
  readonly auth: string | null;
  readonly platform: PushPlatform;
  readonly device_token: string | null;
  readonly topic: string | null;
  readonly vapid_key: string | null;
}

interface PasskeyRow {
  readonly credential_id: string;
  readonly public_key_cose: string;
  readonly algorithm: string;
  readonly label: string;
  readonly device_id: string;
  readonly created_at: number;
}

const byId = <Row, Value>(rows: readonly Row[], idOf: (row: Row) => string, read: (row: Row) => Value | undefined): Map<string, Value> =>
  new Map(rows.flatMap((row) => {
    const value = read(row);
    return value === undefined ? [] : [[idOf(row), value] as const];
  }));

/** `endAlone` ends the pairing of one device without that of the others that were paired from its screen. */
export function sharedDevices(db: Database, service: () => RemoteAccessService, endAlone: (deviceId: string) => void, onPut: () => void): SharedList {
  const asShared = (row: DeviceRow): Device => ({
    name: row.name,
    principalId: row.principal_id,
    scopes: JSON.parse(row.scopes_json) as string[],
    tokenHash: row.token_hash,
    ...(row.minted_by === null ? {} : { mintedBy: row.minted_by }),
    createdAt: row.created_at,
  });
  const PAIRED = 'SELECT id, name, principal_id, scopes_json, token_hash, minted_by, created_at FROM mod_paired_devices WHERE revoked_at IS NULL';
  return {
    name: 'devices',
    isSealed: true,
    all: () => byId(db.query<DeviceRow, []>(PAIRED).all(), ({ id }) => id, asShared),
    get: (id) => {
      const row = db.query<DeviceRow, [string]>(`${PAIRED} AND id = ?`).get(id);
      return row ? asShared(row) : undefined;
    },
    put: (id, value) => {
      const { name, principalId, scopes, tokenHash, mintedBy, createdAt } = DeviceSchema.parse(value);
      // Once removed it stays removed, whatever else was changed about it.
      if (service().getDeviceScopes(id).revoked) return 'declined';
      const isKnown = db.query('UPDATE mod_paired_devices SET name = ?, scopes_json = ?, minted_by = ? WHERE id = ?')
        .run(name, JSON.stringify(scopes), mintedBy ?? null, id).changes > 0;
      if (!isKnown) {
        db.query(`INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at, minted_by, is_from_group)
          VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1)`).run(id, name, principalId, JSON.stringify(scopes), tokenHash, createdAt, mintedBy ?? null);
      }
      service().authority.bumpRevision();
      return 'put';
    },
    // Whether the others go with it depends on why it went, which the group's list of what has ended says.
    remove: endAlone,
    onPut,
  };
}

export function sharedPlaces(db: Database, service: () => RemoteAccessService): SharedList {
  const PLACES = 'SELECT id, device_id, endpoint, p256dh, auth, platform, device_token, topic, vapid_key FROM mod_push_subscriptions';
  const asShared = (row: PlaceRow): Place | undefined => {
    const needsPair = row.platform === 'webpush' && row.p256dh !== null;
    const vapid = needsPair ? service().vapidPairs.madeWith(row.vapid_key) : undefined;
    // Without the pair no machine can send anything there, this one neither.
    if (needsPair && !vapid) return undefined;
    return {
      deviceId: row.device_id,
      endpoint: row.endpoint,
      ...(row.p256dh === null ? {} : { p256dh: row.p256dh }),
      ...(row.auth === null ? {} : { auth: row.auth }),
      platform: row.platform,
      ...(row.device_token === null ? {} : { deviceToken: row.device_token }),
      ...(row.topic === null ? {} : { topic: row.topic }),
      ...(vapid ? { vapid } : {}),
    };
  };
  return {
    name: 'devicePlaces',
    isSealed: true,
    all: () => byId(db.query<PlaceRow, []>(PLACES).all(), ({ id }) => id, asShared),
    get: (id) => {
      const row = db.query<PlaceRow, [string]>(`${PLACES} WHERE id = ?`).get(id);
      return row ? asShared(row) : undefined;
    },
    put: (id, value) => {
      const { deviceId, endpoint, p256dh, auth, platform, deviceToken, topic, vapid } = PlaceSchema.parse(value);
      const device = service().getDeviceScopes(deviceId);
      if (!device.active) return device.revoked ? 'declined' : 'later';
      if (db.query('SELECT 1 FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ? AND id <> ?').get(deviceId, endpoint, id)) return 'declined';
      const madeWith = vapid ? service().vapidPairs.keep(vapid) : null;
      db.query(`INSERT OR REPLACE INTO mod_push_subscriptions (id, device_id, endpoint, p256dh, auth, platform, device_token, topic, vapid_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, deviceId, endpoint, p256dh ?? null, auth ?? null, platform, deviceToken ?? null, topic ?? null, madeWith, Date.now());
      return 'put';
    },
    remove: (id) => { db.query('DELETE FROM mod_push_subscriptions WHERE id = ?').run(id); },
  };
}

/** Only those that were made on a paired device. The others belong to the address of this computer. */
export function sharedPasskeys(db: Database, service: () => RemoteAccessService): SharedList {
  const PASSKEYS = `SELECT credential_id, public_key_cose, algorithm, label, device_id, created_at FROM mod_stepup_credentials
    WHERE revoked_at IS NULL AND device_id IS NOT NULL`;
  const asShared = (row: PasskeyRow): Passkey =>
    ({ publicKey: row.public_key_cose, algorithm: row.algorithm, label: row.label, deviceId: row.device_id, createdAt: row.created_at });
  return {
    name: 'devicePasskeys',
    all: () => byId(db.query<PasskeyRow, []>(PASSKEYS).all(), ({ credential_id: id }) => id, asShared),
    get: (id) => {
      const row = db.query<PasskeyRow, [string]>(`${PASSKEYS} AND credential_id = ?`).get(id);
      return row ? asShared(row) : undefined;
    },
    put: (id, value) => {
      const { publicKey, algorithm, label, deviceId, createdAt } = PasskeySchema.parse(value);
      const device = service().getDeviceScopes(deviceId);
      if (!device.active) return device.revoked ? 'declined' : 'later';
      const added = db.query(`INSERT OR IGNORE INTO mod_stepup_credentials
        (credential_id, public_key_cose, algorithm, sign_count, label, principal_id, device_id, created_at, revoked_at)
        VALUES (?, ?, ?, 0, ?, ?, ?, ?, NULL)`).run(id, publicKey, algorithm, label, deviceId, deviceId, createdAt).changes > 0;
      if (added) service().stepUp.passkeyChanges.look();
      // It was removed here.
      return added ? 'put' : 'declined';
    },
    remove: (id) => { service().stepUp.removeCredential(id, { requireStepUp: false }); },
  };
}
