import { Database } from 'bun:sqlite';
import { createCipheriv, createECDH, createHash, createHmac, createPublicKey, createSign, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, isRestrictedHost } from '@goodvibes/sandbox';

export interface PairingOffer {
  readonly id: string;
  readonly code: string;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
}

export interface PairedDeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly createdAt: number;
}

export type PushDispatcherFn = (endpoint: string, payload: { readonly title: string; readonly body: string }) => Promise<{ readonly delivered: boolean }>;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validatePushEndpoint(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'https:') {
    throw new Error(`Push endpoint must use https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in push endpoint');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted push endpoint host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

export class RemoteAccessService {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly pushDispatcher?: PushDispatcherFn,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_pairing_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_paired_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_push_subscriptions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT,
        auth TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_vapid_keys (
        id TEXT PRIMARY KEY,
        public_key_pem TEXT NOT NULL,
        private_key_pem TEXT NOT NULL,
        public_key_b64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    try { this.db.exec('ALTER TABLE mod_push_subscriptions ADD COLUMN p256dh TEXT'); } catch { /* already exists */ }
    try { this.db.exec('ALTER TABLE mod_push_subscriptions ADD COLUMN auth TEXT'); } catch { /* already exists */ }
  }

  getOrCreateVapidKeys(): { readonly publicKeyBase64Url: string; readonly publicKeyPem: string; readonly privateKeyPem: string } {
    const existing = this.db.query<{ public_key_pem: string; private_key_pem: string; public_key_b64: string }, []>(
      "SELECT public_key_pem, private_key_pem, public_key_b64 FROM mod_vapid_keys WHERE id = 'default'",
    ).get();
    if (existing) {
      return {
        publicKeyBase64Url: existing.public_key_b64,
        publicKeyPem: existing.public_key_pem,
        privateKeyPem: existing.private_key_pem,
      };
    }
    const pair = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const spkiDer = createPublicKey(pair.publicKey).export({ type: 'spki', format: 'der' }) as Buffer;
    // Uncompressed P-256 public key is the trailing 65 bytes of SPKI DER (0x04 || X || Y)
    const rawPub = spkiDer.subarray(spkiDer.length - 65);
    const publicKeyBase64Url = rawPub.toString('base64url');
    this.db.query(
      "INSERT OR IGNORE INTO mod_vapid_keys (id, public_key_pem, private_key_pem, public_key_b64, created_at) VALUES ('default', ?, ?, ?, ?)",
    ).run(pair.publicKey, pair.privateKey, publicKeyBase64Url, this.nowFn());
    // Re-select so concurrent initializers always return the single persisted winning keypair
    const stored = this.db.query<{ public_key_pem: string; private_key_pem: string; public_key_b64: string }, []>(
      "SELECT public_key_pem, private_key_pem, public_key_b64 FROM mod_vapid_keys WHERE id = 'default'",
    ).get();
    if (stored) {
      return {
        publicKeyBase64Url: stored.public_key_b64,
        publicKeyPem: stored.public_key_pem,
        privateKeyPem: stored.private_key_pem,
      };
    }
    return { publicKeyBase64Url, publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
  }

  createPairingCode(input: { readonly scopes?: readonly string[] | undefined; readonly ttlMs?: number | undefined } = {}): PairingOffer {
    const id = `pair_${randomUUID().slice(0, 10)}`;
    const scopes = [...new Set((input.scopes ?? ['session:read', 'session:write']).map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) throw new Error('Pairing code must specify at least one scope');
    const ttlMs = Math.max(30_000, Math.min(900_000, Math.floor(Number.isFinite(input.ttlMs) ? input.ttlMs! : 300_000)));
    const now = this.nowFn();
    const expiresAt = now + ttlMs;
    const code = `GVP-${randomBytes(12).toString('base64url')}`;
    this.db.query(
      'INSERT INTO mod_pairing_codes (id, code_hash, scopes_json, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).run(id, sha256Hex(code), JSON.stringify(scopes), expiresAt, now);
    return { id, code, scopes, expiresAt };
  }

  redeemPairingCode(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly principalId: string;
  }): { readonly device: PairedDeviceRecord; readonly bearerToken: string } {
    const deviceName = redactLocalText(input.deviceName.trim());
    const principalId = redactLocalText(input.principalId.trim());
    if (!deviceName) throw new Error('deviceName cannot be empty');
    if (!principalId) throw new Error('principalId cannot be empty');
    const now = this.nowFn();
    const codeHash = sha256Hex(input.code.trim());

    return this.db.transaction(() => {
      const consumed = this.db.query<{ id: string; scopes_json: string }, [number, string, number]>(
        'UPDATE mod_pairing_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING id, scopes_json',
      ).get(now, codeHash, now);
      if (!consumed) {
        throw new Error('Pairing code is invalid, expired, or already used');
      }
      const scopes = JSON.parse(consumed.scopes_json) as string[];
      const deviceId = `dev_${randomUUID().slice(0, 10)}`;
      const bearerToken = `gvdev_${randomBytes(24).toString('base64url')}`;
      this.db.query(
        'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      ).run(deviceId, deviceName, principalId, JSON.stringify(scopes), sha256Hex(bearerToken), now);
      return {
        device: { id: deviceId, name: deviceName, principalId, scopes, createdAt: now },
        bearerToken,
      };
    })();
  }

  listDevices(limit = 200): PairedDeviceRecord[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    return this.db.query<
      { id: string; name: string; principal_id: string; scopes_json: string; revoked_at: number | null; created_at: number },
      [number]
    >('SELECT id, name, principal_id, scopes_json, revoked_at, created_at FROM mod_paired_devices ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      name: r.name,
      principalId: r.principal_id,
      scopes: JSON.parse(r.scopes_json) as string[],
      createdAt: r.created_at,
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }

  verifyDeviceToken(deviceId: string, bearerToken: string): { readonly valid: boolean; readonly scopes?: readonly string[]; readonly principalId?: string } {
    const r = this.db.query<{ token_hash: string; scopes_json: string; principal_id: string; revoked_at: number | null }, [string]>(
      'SELECT token_hash, scopes_json, principal_id, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(deviceId);
    if (!r || r.revoked_at !== null) return { valid: false };
    const presented = Buffer.from(sha256Hex(bearerToken), 'utf8');
    const stored = Buffer.from(r.token_hash, 'utf8');
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return { valid: false };
    return { valid: true, scopes: JSON.parse(r.scopes_json) as string[], principalId: r.principal_id };
  }

  revokeDevice(deviceId: string): boolean {
    const now = this.nowFn();
    return this.db.transaction(() => {
      const changed = this.db.query('UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, deviceId).changes > 0;
      if (changed) {
        this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(deviceId);
      }
      return changed;
    })();
  }

  registerPushSubscription(input: {
    readonly deviceId: string;
    readonly endpoint: string;
    readonly p256dh?: string | undefined;
    readonly auth?: string | undefined;
  }): PushSubscriptionRecord {
    const dev = this.db.query<{ id: string; revoked_at: number | null }, [string]>(
      'SELECT id, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(`Active paired device not found: ${input.deviceId}`);
    const endpoint = validatePushEndpoint(input.endpoint);
    const p256dh = input.p256dh?.trim();
    const auth = input.auth?.trim();
    if ((p256dh && !auth) || (!p256dh && auth)) {
      throw new Error('Web Push encryption requires both p256dh and auth keys together');
    }
    if (p256dh && auth) {
      const pubBuf = Buffer.from(p256dh, 'base64url');
      if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
        throw new Error('Invalid Web Push p256dh key (expected 65-byte uncompressed P-256 point in base64url)');
      }
      const authBuf = Buffer.from(auth, 'base64url');
      if (authBuf.length !== 16) {
        throw new Error('Invalid Web Push auth secret (expected 16-byte secret in base64url)');
      }
    }
    const existing = this.db.query<{ id: string; created_at: number }, [string, string]>(
      'SELECT id, created_at FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ? LIMIT 1',
    ).get(dev.id, endpoint);
    const now = this.nowFn();
    if (existing) {
      this.db.query(
        'UPDATE mod_push_subscriptions SET p256dh = ?, auth = ?, created_at = ? WHERE id = ?',
      ).run(p256dh ?? null, auth ?? null, now, existing.id);
      return { id: existing.id, deviceId: dev.id, endpoint, createdAt: now };
    }
    const existingCount = this.db.query<{ c: number }, [string]>(
      'SELECT COUNT(*) AS c FROM mod_push_subscriptions WHERE device_id = ?',
    ).get(dev.id)?.c ?? 0;
    if (existingCount >= 16) {
      throw new Error(`Push subscription limit (16) reached for device ${dev.id}`);
    }
    const id = `push_${randomUUID().slice(0, 10)}`;
    this.db.query('INSERT INTO mod_push_subscriptions (id, device_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, dev.id, endpoint, p256dh ?? null, auth ?? null, now);
    return { id, deviceId: dev.id, endpoint, createdAt: now };
  }

  unregisterPushSubscription(input: {
    readonly deviceId: string;
    readonly endpoint?: string | undefined;
  }): { readonly removed: number } {
    if (input.endpoint?.trim()) {
      const endpoint = validatePushEndpoint(input.endpoint);
      const res = this.db.query(
        'DELETE FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ?',
      ).run(input.deviceId, endpoint);
      return { removed: res.changes };
    }
    const res = this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(input.deviceId);
    return { removed: res.changes };
  }

  async dispatchPush(input: {
    readonly deviceId: string;
    readonly title: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, unknown>> | undefined;
  }): Promise<{ readonly sent: number }> {
    const dev = this.db.query<{ revoked_at: number | null }, [string]>('SELECT revoked_at FROM mod_paired_devices WHERE id = ?').get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(`Active paired device not found: ${input.deviceId}`);
    const subs = this.db.query<{ id: string; endpoint: string; p256dh: string | null; auth: string | null }, [string]>(
      'SELECT id, endpoint, p256dh, auth FROM mod_push_subscriptions WHERE device_id = ? LIMIT 16',
    ).all(input.deviceId);
    const safeTitle = redactLocalText(input.title.trim());
    const safeBody = redactLocalText(input.body);
    let sent = 0;
    const errors: string[] = [];
    for (const sub of subs) {
      try {
        const safeEndpoint = validatePushEndpoint(sub.endpoint);
        if (this.pushDispatcher) {
          const res = await this.pushDispatcher(safeEndpoint, {
            title: safeTitle,
            body: safeBody,
            ...(input.data ? { data: input.data } : {}),
          });
          if (res.delivered) sent++;
        } else {
          await assertSafePublicHttpUrlResolved(safeEndpoint);
          const payloadJson = JSON.stringify({
            title: safeTitle,
            body: safeBody,
            ...(input.data ? { data: input.data } : {}),
          });
          let resp: Response;
          if (sub.p256dh && sub.auth) {
            const vapid = this.getOrCreateVapidKeys();
            const enc = encryptWebPushPayload({
              plaintext: payloadJson,
              clientPublicKeyBase64Url: sub.p256dh,
              authSecretBase64Url: sub.auth,
            });
            const origin = new URL(safeEndpoint).origin;
            const subject = process.env['GOODVIBES_VAPID_SUBJECT']?.trim() || 'https://goodvibes.dev';
            const signed = signVapidJwt({
              audience: origin,
              subject,
              privateKeyPem: vapid.privateKeyPem,
            });
            resp = await fetch(safeEndpoint, {
              method: 'POST',
              redirect: 'error',
              headers: {
                'content-type': 'application/octet-stream',
                'content-encoding': 'aes128gcm',
                ttl: '300',
                urgency: 'normal',
                authorization: `vapid t=${signed.jwt}, k=${vapid.publicKeyBase64Url}`,
              },
              signal: AbortSignal.timeout(15_000),
              body: new Uint8Array(enc.ciphertext),
            });
          } else {
            resp = await fetch(safeEndpoint, {
              method: 'POST',
              redirect: 'error',
              headers: { 'content-type': 'application/json', ttl: '300' },
              signal: AbortSignal.timeout(15_000),
              body: payloadJson,
            });
          }
          if (resp.status === 404 || resp.status === 410) {
            // Prune dead browser push subscription per RFC 8030
            this.db.query('DELETE FROM mod_push_subscriptions WHERE id = ?').run(sub.id);
          } else if (resp.ok) {
            sent++;
          }
        }
      } catch (err) {
        errors.push(redactLocalText(err instanceof Error ? err.message : String(err)));
      }
    }
    if (sent === 0 && errors.length > 0 && subs.length === errors.length) {
      throw new Error(`Push dispatch failed: ${errors[0]}`);
    }
    return { sent };
  }

  verifyAnyDeviceToken(bearerToken: string): { readonly valid: boolean; readonly deviceId?: string | undefined; readonly scopes?: readonly string[] | undefined } {
    const trimmed = bearerToken.trim();
    if (!trimmed.startsWith('gvdev_')) return { valid: false };
    const candidate = Buffer.from(sha256Hex(trimmed), 'utf8');
    const rows = this.db.query<{ id: string; token_hash: string; scopes_json: string }, []>(
      'SELECT id, token_hash, scopes_json FROM mod_paired_devices WHERE revoked_at IS NULL',
    ).all();
    for (const row of rows) {
      const expected = Buffer.from(row.token_hash, 'utf8');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
        return { valid: true, deviceId: row.id, scopes: JSON.parse(row.scopes_json) as string[] };
      }
    }
    return { valid: false };
  }

  dispatchPushToAll(input: {
    readonly title: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, unknown>> | undefined;
  }): Promise<number> {
    const devices = this.listDevices(100).filter((d) => !d.revokedAt);
    return Promise.all(
      devices.map((d) => this.dispatchPush({
        deviceId: d.id,
        title: input.title,
        body: input.body,
        ...(input.data ? { data: input.data } : {}),
      }).then((r) => r.sent).catch(() => 0)),
    ).then((counts) => counts.reduce((a, b) => a + b, 0));
  }
}

interface QrVersionSpec {
  readonly version: number;
  readonly size: number;
  readonly totalCodewords: number;
  readonly ecPerBlock: number;
  readonly blocks: number;
  readonly alignments: readonly number[];
}

// ISO/IEC 18004 EC-Level L tables (versions 1..9, byte mode, up to 230 UTF-8 bytes)
const QR_EC_L_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, blocks: 1, alignments: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, blocks: 1, alignments: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, blocks: 1, alignments: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, blocks: 1, alignments: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, blocks: 1, alignments: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, blocks: 2, alignments: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 20, blocks: 2, alignments: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 24, blocks: 2, alignments: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 30, blocks: 2, alignments: [6, 26, 46] },
];

function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let r = 0;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) r ^= x;
    const hi = (x & 0x80) !== 0;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1d;
    y >>= 1;
  }
  return r;
}

function reedSolomonEcc(data: readonly number[], ecLen: number): number[] {
  let gen = [1];
  let root = 1;
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Array<number>(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j += 1) {
      next[j] = next[j]! ^ gen[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(gen[j]!, root);
    }
    gen = next;
    root = gfMul(root, 2);
  }
  const rem = new Array<number>(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.shift();
    rem.push(0);
    for (let i = 0; i < ecLen; i += 1) {
      rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
    }
  }
  return rem;
}

function encodeQrMatrix(payload: string): boolean[][] {
  const bytes = Buffer.from(payload, 'utf8');
  const spec = QR_EC_L_SPECS.find((s) => (s.totalCodewords - s.ecPerBlock * s.blocks) >= bytes.length + 2);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 230 bytes)`);
  }
  const dataCapacity = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxDataBits = dataCapacity * 8;
  for (let i = 0; i < 4 && bits.length < maxDataBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCodewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j]!;
    dataCodewords.push(b);
  }
  let padToggle = 0;
  while (dataCodewords.length < dataCapacity) {
    dataCodewords.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle += 1;
  }

  // Split into uniform EC blocks and interleave data + ECC codewords
  const blockLen = dataCapacity / spec.blocks;
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const slice = dataCodewords.slice(b * blockLen, (b + 1) * blockLen);
    dataBlocks.push(slice);
    eccBlocks.push(reedSolomonEcc(slice, spec.ecPerBlock));
  }
  const finalCodewords: number[] = [];
  for (let i = 0; i < blockLen; i += 1) {
    for (const blk of dataBlocks) finalCodewords.push(blk[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of eccBlocks) finalCodewords.push(blk[i]!);
  }
  const finalBits: number[] = [];
  for (const cw of finalCodewords) {
    for (let i = 7; i >= 0; i -= 1) finalBits.push((cw >> i) & 1);
  }

  const size = spec.size;
  const modules: boolean[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const setFunc = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    isFunc[r]![c] = true;
  };

  // Finder patterns + 1px white separators
  const drawFinder = (r0: number, c0: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const border = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6);
        const core = inside && dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r0 + dr, c0 + dc, border || core);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r of spec.alignments) {
    for (const c of spec.alignments) {
      if (isFunc[r]![c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const d = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, d !== 1);
        }
      }
    }
  }

  // Reserve format info strips & dark module
  setFunc(size - 8, 8, true);
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }

  // Version info (v >= 7, 18-bit BCH mod 0x1f25)
  if (spec.version >= 7) {
    let rem = spec.version << 12;
    for (let i = 17; i >= 12; i -= 1) {
      if (((rem >> i) & 1) !== 0) rem ^= 0x1f25 << (i - 12);
    }
    const verBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = ((verBits >> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward 2-column zig-zag with Mask 0 (`(r + c) % 2 === 0`)
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let colOff = 0; colOff < 2; colOff += 1) {
        const c = right - colOff;
        if (isFunc[r]![c]) continue;
        const dataBit = bitIdx < finalBits.length ? finalBits[bitIdx]! === 1 : false;
        bitIdx += 1;
        const maskBit = (r + c) % 2 === 0;
        modules[r]![c] = dataBit !== maskBit;
      }
    }
    upward = !upward;
  }

  // Write 15-bit BCH format info for EC-L (01) + Mask 0 (000) -> XOR 0x5412
  const fmtData = (0b01 << 3) | 0b000;
  let fmtRem = fmtData << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if (((fmtRem >> i) & 1) !== 0) fmtRem ^= 0x537 << (i - 10);
  }
  const fmtBits = ((fmtData << 10) | fmtRem) ^ 0x5412;
  const fBit = (idx: number): boolean => ((fmtBits >> idx) & 1) === 1;
  // Around top-left finder
  for (let i = 0; i <= 5; i += 1) modules[8]![i] = fBit(14 - i);
  modules[8]![7] = fBit(8);
  modules[8]![8] = fBit(7);
  modules[7]![8] = fBit(6);
  for (let i = 0; i <= 5; i += 1) modules[5 - i]![8] = fBit(5 - i);
  // Split copy on bottom-left & top-right
  for (let i = 0; i < 7; i += 1) modules[size - 1 - i]![8] = fBit(14 - i);
  for (let i = 0; i < 8; i += 1) modules[8]![size - 8 + i] = fBit(7 - i);

  return modules;
}

/** Generate a standards-compliant ISO/IEC 18004 QR code (SVG + ASCII) for a `#pair=` handoff URL. */
export function generatePairingQr(payload: string): { readonly url: string; readonly svg: string; readonly ascii: string } {
  const grid = encodeQrMatrix(payload);
  const size = grid.length;
  const quiet = 4;
  const rects: string[] = [];
  const asciiLines: string[] = [];
  for (let r = 0; r < size; r += 1) {
    let rowStr = '';
    for (let c = 0; c < size; c += 1) {
      const on = grid[r]![c]!;
      rowStr += on ? '██' : '  ';
      if (on) rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" fill="#111"/>`);
    }
    asciiLines.push(rowStr);
  }
  const total = size + quiet * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="200" height="200"><rect width="100%" height="100%" fill="#fff"/>${rects.join('')}</svg>`;
  return { url: payload, svg, ascii: asciiLines.join('\n') };
}

/** RFC 8291 + RFC 8188 AES-128-GCM Web Push payload encryption using P-256 ECDH & HKDF-SHA256. */
export function encryptWebPushPayload(input: {
  readonly plaintext: string;
  readonly clientPublicKeyBase64Url: string;
  readonly authSecretBase64Url: string;
}): { readonly ciphertext: Buffer; readonly serverPublicKeyBase64Url: string; readonly saltBase64Url: string } {
  const clientPub = Buffer.from(input.clientPublicKeyBase64Url, 'base64url');
  if (clientPub.length !== 65 || clientPub[0] !== 0x04) {
    throw new Error('Invalid Web Push clientPublicKeyBase64Url (expected 65-byte uncompressed P-256 point)');
  }
  const authSecret = Buffer.from(input.authSecretBase64Url, 'base64url');
  if (authSecret.length !== 16) {
    throw new Error('Invalid Web Push authSecretBase64Url (expected 16-byte secret)');
  }
  const plaintextBuf = Buffer.from(input.plaintext, 'utf8');
  if (plaintextBuf.length > 4079) {
    throw new Error(`Web Push plaintext exceeds single-record RFC 8188 limit (${plaintextBuf.length} > 4079 bytes)`);
  }
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(clientPub);
  const salt = randomBytes(16);

  const hkdfExtract = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest();
  const hkdfExpand = (prk: Buffer, info: Buffer, len: number): Buffer =>
    createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);

  const prkKey = hkdfExtract(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\u0000', 'utf8'), clientPub, serverPub]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\u0000', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\u0000', 'utf8'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const padded = Buffer.concat([plaintextBuf, Buffer.from([2])]);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.concat([salt, Buffer.from([0, 0, 16, 0, serverPub.length]), serverPub]);
  return {
    ciphertext: Buffer.concat([header, encrypted]),
    serverPublicKeyBase64Url: serverPub.toString('base64url'),
    saltBase64Url: salt.toString('base64url'),
  };
}

/** Sign a VAPID ES256 JWT (RFC 8292) for Web Push endpoint authentication. */
export function signVapidJwt(input: { readonly audience: string; readonly subject: string; readonly privateKeyPem?: string | undefined }): { readonly jwt: string; readonly publicKeyPem: string } {
  const pair = input.privateKeyPem
    ? {
        privateKey: input.privateKeyPem,
        publicKey: createPublicKey(input.privateKeyPem).export({ type: 'spki', format: 'pem' }).toString(),
      }
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: input.audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: input.subject,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { jwt: `${signingInput}.${sig}`, publicKeyPem: pair.publicKey };
}

export interface RemoteAccessCallerPrincipal {
  readonly kind: 'owner' | 'device';
  readonly deviceId?: string | undefined;
}

export function createRemoteAccessModule(
  db: Database,
  pushDispatcher?: PushDispatcherFn,
  onServiceReady?: (svc: RemoteAccessService | null) => void,
  onDeviceRevoked?: (deviceId: string) => void,
  getCallerPrincipal?: () => RemoteAccessCallerPrincipal | undefined,
): GoodVibesModule {
  let service: RemoteAccessService | null = null;
  const getService = (): RemoteAccessService => {
    if (!service) service = new RemoteAccessService(db, undefined, pushDispatcher);
    return service;
  };
  const assertDeviceAccess = (targetDeviceId: string): RemoteAccessCallerPrincipal | undefined => {
    const caller = getCallerPrincipal?.();
    if (caller && caller.kind !== 'owner' && caller.deviceId !== targetDeviceId) {
      throw new Error('Forbidden: paired devices may only manage push subscriptions for their own deviceId');
    }
    return caller;
  };
  return defineModule({
    manifest: {
      id: 'mod-remote-access',
      name: 'Remote Access & Pairing',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'One-time pairing codes, paired device/principal registry, token revocation, and HTTPS push relay dispatch',
      capabilities: [
        'remote.createPairingCode',
        'remote.redeemPairingCode',
        'remote.listDevices',
        'remote.verifyDeviceToken',
        'remote.revokeDevice',
        'remote.registerPush',
        'remote.unregisterPush',
        'remote.dispatchPush',
      ],
    },
    setup(ctx) {
      onServiceReady?.(getService());
      ctx.registerRpc({
        method: 'remote.pairingQr',
        riskClass: 'admin',
        description: 'Mint a single-use pairing code with SVG and terminal ASCII QR matrix for `#pair=` handoff',
        inputSchema: z.object({ baseUrl: z.string().url().optional(), ttlMs: z.number().int().positive().max(3_600_000).optional() }).optional(),
        handler: async (p) => {
          const minted = getService().createPairingCode({ ttlMs: p?.ttlMs ?? 300_000 });
          const handoffUrl = `${(p?.baseUrl ?? 'http://127.0.0.1:4878').replace(/\/$/, '')}/#pair=${encodeURIComponent(minted.code)}`;
          return { ...minted, ...generatePairingQr(handoffUrl) };
        },
      });
      ctx.registerRpc({
        method: 'remote.createPairingCode',
        riskClass: 'admin',
        description: 'Mint a short-lived one-time device pairing code',
        inputSchema: z.object({ scopes: z.array(z.string().min(1)).optional(), ttlMs: z.number().int().positive().optional() }).optional(),
        handler: async (p) => getService().createPairingCode(p ?? {}),
      });
      ctx.registerRpc({
        method: 'remote.redeemPairingCode',
        riskClass: 'admin',
        description: 'Redeem a one-time pairing code to register a device and mint a bearer token',
        inputSchema: z.object({ code: z.string().min(1), deviceName: z.string().trim().min(1), principalId: z.string().trim().min(1) }),
        handler: async (p) => getService().redeemPairingCode(p),
      });
      ctx.registerRpc({
        method: 'remote.listDevices',
        riskClass: 'read',
        description: 'List paired remote devices (without bearer tokens)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ devices: getService().listDevices() }),
      });
      ctx.registerRpc({
        method: 'remote.verifyDeviceToken',
        riskClass: 'read',
        description: 'Verify a paired device bearer token',
        inputSchema: z.object({ deviceId: z.string().min(1), bearerToken: z.string().min(1) }),
        handler: async (p) => getService().verifyDeviceToken(p.deviceId, p.bearerToken),
      });
      ctx.registerRpc({
        method: 'remote.revokeDevice',
        riskClass: 'admin',
        description: 'Revoke a paired device and remove its push subscriptions',
        inputSchema: z.object({ deviceId: z.string().min(1) }),
        handler: async (p) => {
          const revoked = getService().revokeDevice(p.deviceId);
          if (revoked) onDeviceRevoked?.(p.deviceId);
          return { revoked };
        },
      });
      ctx.registerRpc({
        method: 'remote.vapidKey',
        riskClass: 'read',
        description: 'Return the daemon VAPID P-256 public key (applicationServerKey) for RFC 8291/8292 Web Push subscriptions',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const k = getService().getOrCreateVapidKeys();
          return { publicKeyBase64Url: k.publicKeyBase64Url, publicKeyPem: k.publicKeyPem };
        },
      });
      ctx.registerRpc({
        method: 'remote.registerPush',
        riskClass: 'write',
        description: 'Register or update an HTTPS push notification subscription (RFC 8291 p256dh + auth keys) for an active paired device',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          endpoint: z.string().min(1),
          p256dh: z.string().min(16).optional(),
          auth: z.string().min(8).optional(),
        }),
        handler: async (p) => {
          const caller = assertDeviceAccess(p.deviceId);
          if (caller && caller.kind !== 'owner' && (!p.p256dh?.trim() || !p.auth?.trim())) {
            throw new Error('Paired devices must supply RFC 8291 p256dh and auth encryption keys when registering push subscriptions');
          }
          return getService().registerPushSubscription(p);
        },
      });
      ctx.registerRpc({
        method: 'remote.unregisterPush',
        riskClass: 'write',
        description: 'Remove one or all Web Push subscriptions for a paired device',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          endpoint: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return getService().unregisterPushSubscription(p);
        },
      });
      ctx.registerRpc({
        method: 'remote.dispatchPush',
        riskClass: 'network',
        description: 'Dispatch a redacted push notification to a paired device',
        inputSchema: z.object({ deviceId: z.string().min(1), title: z.string().trim().min(1), body: z.string() }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return getService().dispatchPush(p);
        },
      });
    },
    dispose() {
      onServiceReady?.(null);
    },
  });
}
