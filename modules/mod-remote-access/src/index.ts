import { Database } from 'bun:sqlite';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import {
  defineModule, MAY_ONLY, notAllowed, RefusedError, unrefTimer,
  type GoodVibesModule, type SharedListHandle, type ShareList,
} from '@goodvibes/contracts';
import { NEXT_TRY_MS, regularJob, runStatements } from '@goodvibes/sandbox';
import {
  canonicalNativePushEndpoint,
  decodeAndValidateWebPushKeys,
  ensurePushSubscriptionPlatformColumns,
  isPushPlatform,
  MAX_PUSH_ENDPOINT_LENGTH,
  registerNativePushConfigRpcs,
  validateNativePushDeviceToken,
  validateNativePushTopic,
  validatePushEndpoint,
  validateUnregisterPushEndpoint,
  type PushPlatform,
} from './native-push.ts';
import {
  buildPairingHandoffUrl,
  detectGuidedHttpsOptions,
  evaluateOriginPosture,
  inspectGuidedHttps,
  resolveStableHost,
  validateHttpBaseUrl,
  type HandoffOfferKind,
  type PairingHandoffPayload,
} from './handoff-posture.ts';
import {
  CompanionTokenManager, expandEffectiveScopeSet, MOD_REMOTE_ACCESS_OWNED_TABLES,
  NativeContinuationStore, NOT_MORE_THAN_IT_HAS, PairingAuthorityStore, type PairingAuthoritySnapshot,
} from './pairing-authority.ts';
import { PushNotifier, type Notice, type NoticeHooks, type PushDispatcherFn, type PushMessage } from './push-notifier.ts';
import type { PushRequestOptions } from './push-service.ts';
import { markOfSignIn, RelayCodeStore, type RelayCodeRecord } from './relay-codes.ts';
import { base64UrlDecode, RelayIdentityStore, type RelaySecretStorePort } from './relay-crypto.ts';
import { encodeRelayPairingPayload, validateRelayUrl, type RelayPairingPayload } from './relay-protocol.ts';
import {
  describeRelayStatus,
  probeRelayReachability,
  type RelayReachabilitySnapshot,
} from './relay-reachability.ts';
import { PASSKEY_NOT_OVER_RELAY, StepUpService } from './step-up-service.ts';
import { decodeCosePublicKey } from './step-up-webauthn.ts';
import { sharedDevices, sharedPasskeys, sharedPlaces } from './shared-devices.ts';
import { VapidPairs } from './vapid-pairs.ts';

export * from './handoff-posture.ts';
export * from './native-push.ts';
export * from './oidc-sso.ts';
export * from './pairing-authority.ts';
export type { Notice, NoticeHooks, PushDispatcherFn, UndeliveredNotice } from './push-notifier.ts';
export * from './relay-codes.ts';
export * from './relay-crypto.ts';
export * from './relay-handshake.ts';
export * from './relay-protocol.ts';
export * from './relay-reachability.ts';
export * from './relay-server.ts';
export * from './relay-tunnel.ts';
export * from './share-links.ts';
export * from './step-up-service.ts';
export * from './step-up-webauthn.ts';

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
  /** It was paired with another machine of the group. */
  readonly isFromGroup?: true | undefined;
  /** When an app on it was last connected with this machine. */
  readonly lastSeenAt?: number | undefined;
}

interface PairedDeviceRow {
  readonly id: string;
  readonly name: string;
  readonly principal_id: string;
  readonly scopes_json: string;
  readonly revoked_at: number | null;
  readonly created_at: number;
  readonly is_from_group: number;
  readonly last_seen_at: number | null;
}

const PAIRED_DEVICES = 'SELECT id, name, principal_id, scopes_json, revoked_at, created_at, is_from_group, last_seen_at FROM mod_paired_devices';

const asPairedDevice = (r: PairedDeviceRow): PairedDeviceRecord => ({
  id: r.id,
  name: r.name,
  principalId: r.principal_id,
  scopes: JSON.parse(r.scopes_json) as string[],
  createdAt: r.created_at,
  ...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at }),
  ...(r.is_from_group ? { isFromGroup: true } : {}),
  ...(r.last_seen_at === null ? {} : { lastSeenAt: r.last_seen_at }),
});

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly platform?: PushPlatform | undefined;
  readonly deviceToken?: string | undefined;
  readonly topic?: string | undefined;
  readonly createdAt: number;
}

export const VAPID_KEYPAIR_SECRET_KEY = 'push.vapid.keypair';
/**
 * What a device paired without chosen scopes may do: the user's normal permissions, approvals
 * included. A device can still never hand out more than it has itself.
 */
export const DEFAULT_PAIRING_SCOPES = ['session:read', 'session:write', 'admin'] as const;

const NOT_PAIRED_ANY_MORE = 'This device isn\'t paired any more. Pair it again on the computer GoodVibes runs on.';
const CODE_OF_REMOVED_DEVICE = 'The device this pairing code was made on was removed. Make a new one.';
const OWN_RELAY_CODES = 'A paired device only has to do with its own codes for the relay, and those of devices it pairs.';

/** The reason that stands with a pairing which the device ended itself. */
export const SIGNED_OUT = 'signed out';
/** For one that was removed, or signed out, on another machine of the group, which tells the others why. */
export const REMOVED_ELSEWHERE = 'removed on another machine';

export class VapidKeypairUnreadableError extends Error {
  constructor() {
    super(`The saved key for notifications to browsers is damaged. Delete ${VAPID_KEYPAIR_SECRET_KEY} under Keys and Passwords, and switch notifications on again on each device.`);
    this.name = 'VapidKeypairUnreadableError';
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class RemoteAccessService {
  readonly relayIdentity: RelayIdentityStore;
  readonly relayCodes: RelayCodeStore;
  readonly stepUp: StepUpService;
  readonly authority: PairingAuthorityStore;
  readonly companionTokens: CompanionTokenManager;
  readonly continuations: NativeContinuationStore;
  readonly vapidPairs: VapidPairs;
  /** Called when a device is told at another place than before, or at one less. */
  onPlacesChanged: (() => void) | undefined;
  private readonly secretStore?: RelaySecretStorePort | undefined;
  private readonly notifier: PushNotifier;
  private relayCodeTimer: ReturnType<typeof setTimeout> | undefined;
  private cachedVapidKeys: { readonly publicKeyBase64Url: string; readonly publicKeyPem: string; readonly privateKeyPem: string } | null = null;
  private readonly attemptCache = new Map<string, { readonly offer: PairingOffer; readonly scopesKey: string; readonly offersKey: string; readonly mintedBy?: string | undefined }>();
  private readonly handoffAttemptCache = new Map<string, {
    readonly payload: PairingHandoffPayload;
    readonly codeId: string;
    readonly scopesKey: string;
    readonly mintedBy?: string | undefined;
    readonly baseUrl: string;
    readonly relayUrl?: string | undefined;
    readonly offersKey: string;
  }>();
  private readonly inFlightHandoffs = new Map<string, {
    readonly promise: Promise<PairingHandoffPayload>;
    readonly scopesKey: string;
    readonly mintedBy?: string | undefined;
    readonly baseUrl: string;
    readonly relayUrl?: string | undefined;
    readonly offersKey: string;
  }>();

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    pushDispatcher?: PushDispatcherFn,
    options?: NoticeHooks & {
      readonly secretStore?: RelaySecretStorePort | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
      readonly isStepUpRequired?: (() => boolean) | undefined;
      readonly pushDnsLookupFn?: PushRequestOptions['dnsLookupFn'];
      readonly pushRequestFn?: PushRequestOptions['requestFn'];
      readonly authoritySigningKey?: Uint8Array | string | undefined;
    },
  ) {
    this.secretStore = options?.secretStore;
    this.vapidPairs = new VapidPairs(options?.secretStore, () => this.getOrCreateVapidKeys());
    runStatements(this.db, `
      CREATE TABLE IF NOT EXISTS mod_pairing_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL,
        attempt_id TEXT,
        minted_by TEXT,
        offers_json TEXT
      );
      CREATE TABLE IF NOT EXISTS mod_paired_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL,
        minted_by TEXT,
        last_seen_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS mod_push_subscriptions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT,
        auth TEXT,
        platform TEXT NOT NULL DEFAULT 'webpush',
        device_token TEXT,
        topic TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_vapid_keys (
        id TEXT PRIMARY KEY,
        public_key_pem TEXT NOT NULL,
        public_key_b64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    ensurePushSubscriptionPlatformColumns(this.db);
    this.notifier = new PushNotifier(this.db, {
      now: this.nowFn,
      vapidKeys: (madeWith) => this.vapidPairs.madeWith(madeWith),
      onPlacesChanged: () => this.onPlacesChanged?.(),
      secrets: options?.secretStore,
      extraSecrets: options?.getExtraSecrets ?? (() => []),
      dispatcher: pushDispatcher,
      dnsLookupFn: options?.pushDnsLookupFn,
      requestFn: options?.pushRequestFn,
      isStillSo: options?.isStillSo,
      onArrived: options?.onArrived,
      onUndelivered: options?.onUndelivered,
    });
    this.relayIdentity = new RelayIdentityStore(options?.secretStore);
    this.relayCodes = new RelayCodeStore(this.db, this.nowFn, {
      beforeQuery: (now) => {
        this.revokeExpiredPairingRelayCodes(now);
      },
    });
    this.stepUp = new StepUpService(this.db, this.nowFn, options?.isStepUpRequired);
    this.authority = new PairingAuthorityStore(this.db, this.nowFn, options?.authoritySigningKey);
    this.grantDefaultScopesToEarlierDevices();
    this.companionTokens = new CompanionTokenManager(this.db, this.nowFn);
    this.continuations = new NativeContinuationStore(this.db, this.nowFn);
    this.authority.onPairingCodesInvalidated((ev) => {
      this.evictPairingCaches(ev);
    });
    this.authority.onRevoked((ev) => {
      for (const deviceId of ev.deviceIds) {
        this.stepUp.revokeCredentialsForDevice(deviceId);
      }
    });
    this.companionTokens.onRevoked((ev) => {
      this.stepUp.revokeCredentialsForDevice(ev.deviceId);
    });
    // What another computer of the user's knows ends devices, and with them what is theirs, in one step
    this.authority.onChange(() => {
      this.stepUp.passkeyChanges.look();
      this.relayCodes.changes.look();
    });
  }

  /**
   * Once per data directory: devices paired before approvals were part of the default hold exactly
   * the old default. Give them the normal permissions so they need not be paired again. The
   * revision bump carries the change to other cluster nodes.
   */
  private grantDefaultScopesToEarlierDevices(): void {
    this.db.transaction(() => {
      const first = this.db.query(
        "INSERT OR IGNORE INTO mod_pairing_authority_meta (key, value) VALUES ('default_scopes_granted', '1')",
      ).run().changes > 0;
      if (!first) return;
      const changed = this.db.query(
        'UPDATE mod_paired_devices SET scopes_json = ? WHERE revoked_at IS NULL AND scopes_json = ?',
      ).run(JSON.stringify(DEFAULT_PAIRING_SCOPES), JSON.stringify(['session:read', 'session:write'])).changes;
      if (changed > 0) this.authority.bumpRevision();
    })();
  }

  private isMinterRevoked(minterId: string): boolean {
    const clean = minterId.trim();
    if (!clean) return false;
    const dev = this.db.query<{ revoked_at: number | null }, [string]>(
      'SELECT revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(clean);
    if (dev && dev.revoked_at !== null) return true;
    const tombstone = this.db.query<{ device_id: string }, [string]>(
      'SELECT device_id FROM mod_pairing_revocations WHERE device_id = ?',
    ).get(clean);
    return Boolean(tombstone);
  }

  private evictPairingCaches(filter: {
    readonly codeIds?: readonly string[] | undefined;
    readonly attemptIds?: readonly string[] | undefined;
    readonly minterIds?: readonly string[] | undefined;
  }): void {
    const codeSet = new Set(filter.codeIds ?? []);
    const attemptSet = new Set(filter.attemptIds ?? []);
    const minterSet = new Set(filter.minterIds ?? []);
    for (const aid of attemptSet) {
      this.attemptCache.delete(aid);
      this.handoffAttemptCache.delete(aid);
    }
    for (const [k, v] of this.attemptCache.entries()) {
      if (codeSet.has(v.offer.id) || (v.mintedBy && minterSet.has(v.mintedBy))) {
        this.attemptCache.delete(k);
      }
    }
    for (const [k, v] of this.handoffAttemptCache.entries()) {
      if (codeSet.has(v.codeId) || (v.mintedBy && minterSet.has(v.mintedBy))) {
        this.handoffAttemptCache.delete(k);
      }
    }
  }

  dispose(): void {
    clearTimeout(this.relayCodeTimer);
    this.notifier.dispose();
    this.cachedVapidKeys = null;
    this.attemptCache.clear();
    this.handoffAttemptCache.clear();
    this.inFlightHandoffs.clear();
    this.stepUp.dispose();
    this.authority.dispose();
    this.relayIdentity.clearCache();
  }

  getOrCreateVapidKeys(): { readonly publicKeyBase64Url: string; readonly publicKeyPem: string; readonly privateKeyPem: string } {
    if (this.cachedVapidKeys) return this.cachedVapidKeys;
    if (this.secretStore) {
      const raw = this.secretStore.get('push.vapid.keypair');
      if (raw !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new VapidKeypairUnreadableError();
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as {
            publicKeyBase64Url?: unknown;
            publicKeyPem?: unknown;
            privateKeyPem?: unknown;
          };
          if (
            typeof obj.publicKeyBase64Url === 'string'
            && typeof obj.publicKeyPem === 'string'
            && typeof obj.privateKeyPem === 'string'
            && obj.publicKeyBase64Url.length > 0
            && obj.publicKeyPem.length > 0
            && obj.privateKeyPem.length > 0
          ) {
            let derivedPublicKeyBase64Url: string;
            let derivedPublicKeyPem: string;
            let derivedSpkiDer: Buffer;
            let storedSpkiDer: Buffer;
            try {
              const privKey = createPrivateKey(obj.privateKeyPem);
              if (privKey.asymmetricKeyType !== 'ec' || privKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
                throw new Error('VAPID private key must be EC prime256v1');
              }
              const derivedPub = createPublicKey(privKey);
              derivedSpkiDer = derivedPub.export({ type: 'spki', format: 'der' }) as Buffer;
              if (derivedSpkiDer.length < 65) {
                throw new Error('Invalid derived VAPID SPKI DER');
              }
              const rawPub = derivedSpkiDer.subarray(derivedSpkiDer.length - 65);
              if (rawPub[0] !== 0x04) {
                throw new Error('Derived VAPID public key is not uncompressed');
              }
              derivedPublicKeyBase64Url = rawPub.toString('base64url');
              derivedPublicKeyPem = String(derivedPub.export({ type: 'spki', format: 'pem' }));
              const storedPub = createPublicKey(obj.publicKeyPem);
              if (storedPub.asymmetricKeyType !== 'ec' || storedPub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
                throw new Error('VAPID public key must be EC prime256v1');
              }
              storedSpkiDer = storedPub.export({ type: 'spki', format: 'der' }) as Buffer;
            } catch {
              throw new VapidKeypairUnreadableError();
            }
            const normalizedStoredPem = obj.publicKeyPem.replace(/\r\n/g, '\n').trim();
            const normalizedDerivedPem = derivedPublicKeyPem.replace(/\r\n/g, '\n').trim();
            if (
              !derivedSpkiDer.equals(storedSpkiDer)
              || derivedPublicKeyBase64Url !== obj.publicKeyBase64Url
              || normalizedStoredPem !== normalizedDerivedPem
            ) {
              throw new VapidKeypairUnreadableError();
            }
            this.cachedVapidKeys = {
              publicKeyBase64Url: obj.publicKeyBase64Url,
              publicKeyPem: obj.publicKeyPem,
              privateKeyPem: obj.privateKeyPem,
            };
            return this.cachedVapidKeys;
          }
        }
        throw new VapidKeypairUnreadableError();
      }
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
    const generated = { publicKeyBase64Url, publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
    if (this.secretStore) {
      this.secretStore.set('push.vapid.keypair', JSON.stringify(generated));
      // Store ONLY public metadata in SQLite; private key material lives strictly in secretStore
      this.db.query(
        "INSERT OR REPLACE INTO mod_vapid_keys (id, public_key_pem, public_key_b64, created_at) VALUES ('default', ?, ?, ?)",
      ).run(pair.publicKey, publicKeyBase64Url, this.nowFn());
    }
    this.cachedVapidKeys = generated;
    return generated;
  }

  /** Revoke any unredeemed `pair_...` relay codes whose underlying pairing code has expired. */
  revokeExpiredPairingRelayCodes(now = this.nowFn()): number {
    const { changes } = this.db.query(
      `UPDATE mod_relay_codes
       SET revoked_at = ?
       WHERE revoked_at IS NULL
         AND device_id IN (
           SELECT id FROM mod_pairing_codes
           WHERE consumed_at IS NULL AND expires_at <= ?
         )`,
    ).run(now, now);
    if (changes > 0) this.relayCodes.changes.look();
    return changes;
  }

  /** Ends the relay codes of new devices when their pairing codes are over, so that the open pages are told then too. */
  endRelayCodesInTime(): void {
    clearTimeout(this.relayCodeTimer);
    const at = this.db.query<{ at: number | null }, []>(
      `SELECT MIN(p.expires_at) AS at FROM mod_pairing_codes p JOIN mod_relay_codes r ON r.device_id = p.id
       WHERE p.consumed_at IS NULL AND r.revoked_at IS NULL`,
    ).get()?.at ?? undefined;
    if (at === undefined) return;
    this.endRelayCodesIn(Math.min(Math.max(at - this.nowFn(), 0), 3_600_000));
  }

  private readonly endDueRelayCodes = regularJob('Ending the relay codes of devices that were not paired in time', () => {
    if (this.revokeExpiredPairingRelayCodes() === 0) this.endRelayCodesInTime();
  });

  private endRelayCodesIn(ms: number): void {
    clearTimeout(this.relayCodeTimer);
    this.relayCodeTimer = setTimeout(() => { if (!this.endDueRelayCodes()) this.endRelayCodesIn(NEXT_TRY_MS); }, ms);
    unrefTimer(this.relayCodeTimer);
  }

  /**
   * Validate target deviceId before minting a relay code (rejects revoked devices, tombstones,
   * or expired/consumed/revoked-minter pairing IDs). When `callerDeviceId` is provided (non-owner
   * paired device caller), also enforces that the caller itself is active and may ONLY mint for
   * its own `deviceId` or an active unredeemed `pair_*` code whose `minted_by === callerDeviceId`.
   */
  assertRelayCodeTargetValid(deviceId: string, callerDeviceId?: string): void {
    const clean = deviceId.trim();
    if (!clean) throw new Error('deviceId cannot be empty');
    let cleanCaller: string | undefined;
    if (callerDeviceId !== undefined) {
      cleanCaller = callerDeviceId.trim();
      const callerRow = this.db.query<{ id: string; revoked_at: number | null }, [string]>(
        'SELECT id, revoked_at FROM mod_paired_devices WHERE id = ?',
      ).get(cleanCaller);
      if (!callerRow || callerRow.revoked_at !== null || this.isMinterRevoked(cleanCaller)) throw notAllowed(NOT_PAIRED_ANY_MORE);
    }
    if (this.isMinterRevoked(clean)) {
      throw new Error('That device was removed, so it gets no code for the relay.');
    }
    if (clean.startsWith('pair_')) {
      const now = this.nowFn();
      const pairRow = this.db.query<{ consumed_at: number | null; expires_at: number; minted_by: string | null }, [string]>(
        'SELECT consumed_at, expires_at, minted_by FROM mod_pairing_codes WHERE id = ?',
      ).get(clean);
      if (!pairRow || pairRow.consumed_at !== null || pairRow.expires_at <= now) {
        throw new Error('This pairing code was used already or is too old. Make a new one.');
      }
      if (pairRow.minted_by && this.isMinterRevoked(pairRow.minted_by)) {
        throw new Error(CODE_OF_REMOVED_DEVICE);
      }
      if (cleanCaller !== undefined && pairRow.minted_by !== cleanCaller) throw notAllowed(OWN_RELAY_CODES);
    } else if (cleanCaller !== undefined && clean !== cleanCaller) {
      throw notAllowed(OWN_RELAY_CODES);
    }
  }

  private createPairingCodeTx(input: {
    readonly scopes: readonly string[];
    readonly scopesKey: string;
    readonly offersKey: string;
    readonly ttlMs?: number | undefined;
    readonly trimmedAttempt?: string | undefined;
    readonly mintedBy?: string | undefined;
    readonly offers?: readonly HandoffOfferKind[] | undefined;
    readonly now: number;
  }): {
    readonly offer: PairingOffer;
    readonly cacheEntry?: { readonly key: string; readonly value: { readonly offer: PairingOffer; readonly scopesKey: string; readonly offersKey: string; readonly mintedBy?: string | undefined } } | undefined;
    readonly deleteAttemptKey?: string | undefined;
  } {
    if (input.mintedBy && this.isMinterRevoked(input.mintedBy)) {
      throw notAllowed(NOT_PAIRED_ANY_MORE);
    }
    let deleteAttemptKey: string | undefined;
    if (input.trimmedAttempt) {
      const existing = this.attemptCache.get(input.trimmedAttempt);
      if (existing) {
        const dbRow = this.db.query<{ consumed_at: number | null }, [string]>(
          'SELECT consumed_at FROM mod_pairing_codes WHERE id = ?',
        ).get(existing.offer.id);
        if (existing.offer.expiresAt > input.now && dbRow && dbRow.consumed_at === null) {
          if (existing.scopesKey !== input.scopesKey || existing.mintedBy !== input.mintedBy || existing.offersKey !== input.offersKey) {
            throw new Error(`Pairing attemptId "${input.trimmedAttempt}" already exists with different scopes, offers, or mintedBy`);
          }
          return { offer: existing.offer };
        }
        // Expired or consumed cached attempt — revoke any unredeemed relay code bound to it before minting fresh
        this.relayCodes.revokeByDevice(existing.offer.id);
        deleteAttemptKey = input.trimmedAttempt;
      }
    }
    const id = `pair_${randomUUID().slice(0, 10)}`;
    const ttlMs = Math.max(30_000, Math.min(900_000, Math.floor(Number.isFinite(input.ttlMs) ? input.ttlMs! : 300_000)));
    const expiresAt = input.now + ttlMs;
    const code = `GVP-${randomBytes(12).toString('base64url')}`;
    this.db.query(
      'INSERT INTO mod_pairing_codes (id, code_hash, scopes_json, expires_at, consumed_at, created_at, attempt_id, minted_by, offers_json) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)',
    ).run(
      id,
      sha256Hex(code),
      JSON.stringify(input.scopes),
      expiresAt,
      input.now,
      input.trimmedAttempt ?? null,
      input.mintedBy ?? null,
      input.offers ? JSON.stringify(input.offers) : null,
    );
    const offer: PairingOffer = { id, code, scopes: input.scopes, expiresAt };
    return {
      offer,
      ...(deleteAttemptKey ? { deleteAttemptKey } : {}),
      ...(input.trimmedAttempt
        ? {
            cacheEntry: {
              key: input.trimmedAttempt,
              value: {
                offer,
                scopesKey: input.scopesKey,
                offersKey: input.offersKey,
                ...(input.mintedBy ? { mintedBy: input.mintedBy } : {}),
              },
            },
          }
        : {}),
    };
  }

  private commitAttemptCacheUpdate(update: {
    readonly deleteAttemptKey?: string | undefined;
    readonly cacheEntry?: { readonly key: string; readonly value: { readonly offer: PairingOffer; readonly scopesKey: string; readonly offersKey: string; readonly mintedBy?: string | undefined } } | undefined;
  }): void {
    if (update.deleteAttemptKey) {
      this.attemptCache.delete(update.deleteAttemptKey);
    }
    if (update.cacheEntry) {
      if (this.attemptCache.size > 128) {
        const oldest = this.attemptCache.keys().next().value;
        if (oldest !== undefined) this.attemptCache.delete(oldest);
      }
      this.attemptCache.set(update.cacheEntry.key, update.cacheEntry.value);
    }
  }

  createPairingCode(input: {
    readonly scopes?: readonly string[] | undefined;
    readonly ttlMs?: number | undefined;
    readonly attemptId?: string | undefined;
    readonly mintedBy?: string | undefined;
    readonly offers?: readonly HandoffOfferKind[] | undefined;
  } = {}): PairingOffer {
    const now = this.nowFn();
    const scopes = [...new Set((input.scopes ?? DEFAULT_PAIRING_SCOPES).map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) throw new Error('Pairing code must specify at least one scope');
    const scopesKey = [...scopes].sort().join('\0');
    const offersKey = input.offers ? [...new Set(input.offers)].sort().join('\0') : '';
    const mintedBy = input.mintedBy?.trim() || undefined;
    if (mintedBy && this.isMinterRevoked(mintedBy)) {
      throw notAllowed(NOT_PAIRED_ANY_MORE);
    }
    const trimmedAttempt = input.attemptId?.trim() || undefined;
    const committed = this.db.transaction(() => this.createPairingCodeTx({
      scopes,
      scopesKey,
      offersKey,
      ttlMs: input.ttlMs,
      trimmedAttempt,
      mintedBy,
      offers: input.offers,
      now,
    }))();
    this.commitAttemptCacheUpdate(committed);
    return committed.offer;
  }

  createPairingQr(input: {
    readonly baseUrl?: string | undefined;
    readonly ttlMs?: number | undefined;
    readonly mintedBy?: string | undefined;
    readonly scopes?: readonly string[] | undefined;
  } = {}): PairingOffer & { readonly url: string; readonly svg: string; readonly ascii: string } {
    const safeBaseUrl = validateHttpBaseUrl(input.baseUrl ?? 'http://127.0.0.1:4878');
    const now = this.nowFn();
    const scopes = [...new Set((input.scopes ?? DEFAULT_PAIRING_SCOPES).map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) throw new Error('Pairing code must specify at least one scope');
    const scopesKey = [...scopes].sort().join('\0');
    const mintedBy = input.mintedBy?.trim() || undefined;
    // Only the owner can let a device make a passkey
    const offers: readonly HandoffOfferKind[] = mintedBy === undefined ? ['passkey'] : [];
    return this.db.transaction(() => {
      const mintedTx = this.createPairingCodeTx({
        scopes,
        scopesKey,
        offersKey: offers.join('\0'),
        ttlMs: input.ttlMs ?? 300_000,
        mintedBy,
        offers,
        now,
      });
      const handoffUrl = `${safeBaseUrl.replace(/\/+$/, '')}/#pair=${encodeURIComponent(mintedTx.offer.code)}`;
      const qr = generatePairingQr(handoffUrl);
      return { ...mintedTx.offer, ...qr };
    })();
  }

  private redeemPairingCodeTx(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly principalId: string;
    readonly now: number;
  }): {
    readonly consumedId: string;
    readonly attemptId: string | null;
    readonly result: { readonly device: PairedDeviceRecord; readonly bearerToken: string; readonly offers: readonly HandoffOfferKind[] };
  } {
    const deviceName = input.deviceName.trim();
    const principalId = input.principalId.trim();
    if (!deviceName) throw new Error('deviceName cannot be empty');
    if (!principalId) throw new Error('principalId cannot be empty');
    const codeHash = sha256Hex(input.code.trim());
    const consumed = this.db.query<
      { id: string; scopes_json: string; minted_by: string | null; offers_json: string | null; attempt_id: string | null },
      [number, string, number]
    >(
      'UPDATE mod_pairing_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING id, scopes_json, minted_by, offers_json, attempt_id',
    ).get(input.now, codeHash, input.now);
    if (!consumed) {
      throw new Error('Pairing code is invalid, expired, or already used');
    }
    if (consumed.minted_by && this.isMinterRevoked(consumed.minted_by)) {
      throw new Error(CODE_OF_REMOVED_DEVICE);
    }
    const scopes = JSON.parse(consumed.scopes_json) as string[];
    const offers = consumed.offers_json ? (JSON.parse(consumed.offers_json) as HandoffOfferKind[]) : [];
    const deviceId = `dev_${randomUUID().slice(0, 10)}`;
    const bearerToken = `gvdev_${randomBytes(24).toString('base64url')}`;
    this.db.query(
      'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at, minted_by) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
    ).run(deviceId, deviceName, principalId, JSON.stringify(scopes), sha256Hex(bearerToken), input.now, consumed.minted_by ?? null);
    // Re-bind any relay code minted during `createPairingHandoff` (device_id = pair_...) to the newly paired device
    // so revoking this device cascades revocation to its relay code!
    this.db.query('UPDATE mod_relay_codes SET device_id = ? WHERE device_id = ?').run(deviceId, consumed.id);
    // Grant a short-lived passkey registration offer when this pairing included the 'passkey' offer
    if (offers.includes('passkey')) {
      this.stepUp.createRegistrationOffer(deviceId);
    }
    return {
      consumedId: consumed.id,
      attemptId: consumed.attempt_id,
      result: {
        device: { id: deviceId, name: deviceName, principalId, scopes, createdAt: input.now },
        bearerToken,
        offers,
      },
    };
  }

  redeemPairingCode(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly principalId: string;
  }): { readonly device: PairedDeviceRecord; readonly bearerToken: string; readonly offers: readonly HandoffOfferKind[] } {
    const now = this.nowFn();
    this.revokeExpiredPairingRelayCodes(now);
    const out = this.db.transaction(() => {
      const redeemed = this.redeemPairingCodeTx({ ...input, now });
      this.authority.bumpRevision();
      return redeemed;
    })();
    this.evictPairingCaches({
      codeIds: [out.consumedId],
      ...(out.attemptId ? { attemptIds: [out.attemptId] } : {}),
    });
    return out.result;
  }

  renameDevice(deviceId: string, newName: string): boolean {
    const clean = newName.trim();
    if (!clean) throw new Error('Device name cannot be empty');
    const changed = this.db.query('UPDATE mod_paired_devices SET name = ? WHERE id = ? AND revoked_at IS NULL')
      .run(clean, deviceId).changes > 0;
    if (changed) this.authority.bumpRevision();
    return changed;
  }

  async createPairingHandoff(input: {
    readonly baseUrl: string;
    readonly offers?: readonly HandoffOfferKind[] | undefined;
    readonly relayUrl?: string | undefined;
    readonly label?: string | undefined;
    readonly scopes?: readonly string[] | undefined;
    readonly ttlMs?: number | undefined;
    readonly attemptId?: string | undefined;
    readonly mintedBy?: string | undefined;
    readonly includeQr?: boolean | undefined;
    readonly allowLoopbackRelay?: boolean | undefined;
  }): Promise<PairingHandoffPayload> {
    const validatedBaseUrl = validateHttpBaseUrl(input.baseUrl);
    const now = this.nowFn();
    this.revokeExpiredPairingRelayCodes(now);
    const offers: HandoffOfferKind[] = input.offers && input.offers.length > 0
      ? [...new Set(input.offers)]
      : ['notifications', 'passkey'];
    const trimmedRelayUrl = offers.includes('relay') && input.relayUrl?.trim() ? input.relayUrl.trim() : undefined;
    // Validate relayUrl BEFORE minting any pairing code or relay code DB rows!
    if (trimmedRelayUrl) {
      validateRelayUrl(trimmedRelayUrl, { allowLoopback: input.allowLoopbackRelay });
    }
    const scopes = [...new Set((input.scopes ?? DEFAULT_PAIRING_SCOPES).map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) throw new Error('Pairing code must specify at least one scope');
    const scopesKey = [...scopes].sort().join('\0');
    const mintedBy = input.mintedBy?.trim() || undefined;
    if (mintedBy && this.isMinterRevoked(mintedBy)) {
      throw notAllowed(NOT_PAIRED_ANY_MORE);
    }
    const offersKey = [...offers].sort().join('\0');
    const trimmedAttempt = input.attemptId?.trim() || undefined;
    if (trimmedAttempt) {
      const cached = this.handoffAttemptCache.get(trimmedAttempt);
      if (cached) {
        const dbRow = this.db.query<{ consumed_at: number | null }, [string]>(
          'SELECT consumed_at FROM mod_pairing_codes WHERE id = ?',
        ).get(cached.codeId);
        if (cached.payload.expiresAt > now && dbRow && dbRow.consumed_at === null) {
          if (
            cached.scopesKey !== scopesKey
            || cached.mintedBy !== mintedBy
            || cached.baseUrl !== validatedBaseUrl
            || cached.relayUrl !== trimmedRelayUrl
            || cached.offersKey !== offersKey
          ) {
            throw new Error(`Pairing handoff attemptId "${trimmedAttempt}" already exists with different parameters`);
          }
          return cached.payload;
        }
        this.relayCodes.revokeByDevice(cached.codeId);
        this.handoffAttemptCache.delete(trimmedAttempt);
      }
      const inFlight = this.inFlightHandoffs.get(trimmedAttempt);
      if (inFlight) {
        if (
          inFlight.scopesKey !== scopesKey
          || inFlight.mintedBy !== mintedBy
          || inFlight.baseUrl !== validatedBaseUrl
          || inFlight.relayUrl !== trimmedRelayUrl
          || inFlight.offersKey !== offersKey
        ) {
          throw new Error(`Pairing handoff attemptId "${trimmedAttempt}" already exists with different parameters`);
        }
        return inFlight.promise;
      }
    }

    const executeHandoff = async (): Promise<PairingHandoffPayload> => {
      // Resolve async relay identity and VAPID key BEFORE starting the atomic SQLite transaction
      const identity = trimmedRelayUrl ? await this.relayIdentity.getOrCreate() : undefined;
      const vapidPublicKey = offers.includes('notifications')
        ? this.getOrCreateVapidKeys().publicKeyBase64Url
        : undefined;

      // Atomically mint the pairing code, (optional) relay code, and (optional) QR matrix in a single
      // SQLite transaction so a relay mint or QR payload-size failure rolls back all DB rows cleanly.
      const committed = this.db.transaction(() => {
        const txNow = this.nowFn();
        this.revokeExpiredPairingRelayCodes(txNow);
        const mintedTx = this.createPairingCodeTx({
          scopes,
          scopesKey,
          offersKey,
          ttlMs: input.ttlMs,
          trimmedAttempt,
          mintedBy,
          offers,
          now: txNow,
        });
        let relayPairing: string | undefined;
        if (trimmedRelayUrl && identity) {
          const rc = this.relayCodes.mint({ deviceId: mintedTx.offer.id, name: input.label?.trim() || 'Paired Device' });
          relayPairing = encodeNamedPairing(
            { p: 1, u: trimmedRelayUrl, r: identity.rendezvousId, k: identity.publicKeyBase64Url, c: rc.code },
            input.label,
            { allowLoopback: input.allowLoopbackRelay },
          );
        }
        const handoffUrl = buildPairingHandoffUrl({ baseUrl: validatedBaseUrl, code: mintedTx.offer.code, offers });
        const qr = input.includeQr ? generatePairingQr(handoffUrl) : undefined;
        return { mintedTx, relayPairing, handoffUrl, qr };
      })();

      const minted = committed.mintedTx.offer;
      const handoffUrl = committed.handoffUrl;
      const posture = evaluateOriginPosture(validatedBaseUrl);
      const qr = committed.qr;
      const payload: PairingHandoffPayload = {
        code: minted.code,
        handoffUrl,
        offers,
        ...(vapidPublicKey ? { vapidPublicKey } : {}),
        ...(committed.relayPairing ? { relayPairing: committed.relayPairing } : {}),
        posture,
        ...(qr ? { qr } : {}),
        expiresAt: minted.expiresAt,
      };
      // Populate caches ONLY after the SQLite transaction has committed
      this.commitAttemptCacheUpdate(committed.mintedTx);
      if (trimmedAttempt) {
        if (this.handoffAttemptCache.size > 128) {
          const oldest = this.handoffAttemptCache.keys().next().value;
          if (oldest !== undefined) this.handoffAttemptCache.delete(oldest);
        }
        this.handoffAttemptCache.set(trimmedAttempt, {
          payload,
          codeId: minted.id,
          scopesKey,
          ...(mintedBy ? { mintedBy } : {}),
          baseUrl: validatedBaseUrl,
          ...(trimmedRelayUrl ? { relayUrl: trimmedRelayUrl } : {}),
          offersKey,
        });
      }
      return payload;
    };

    if (!trimmedAttempt) {
      return executeHandoff();
    }
    const promise = executeHandoff();
    this.inFlightHandoffs.set(trimmedAttempt, {
      promise,
      scopesKey,
      ...(mintedBy ? { mintedBy } : {}),
      baseUrl: validatedBaseUrl,
      ...(trimmedRelayUrl ? { relayUrl: trimmedRelayUrl } : {}),
      offersKey,
    });
    try {
      return await promise;
    } finally {
      if (this.inFlightHandoffs.get(trimmedAttempt)?.promise === promise) {
        this.inFlightHandoffs.delete(trimmedAttempt);
      }
    }
  }

  completePairingHandoff(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly principalId: string;
    readonly viaRelay?: boolean | undefined;
    readonly passkey?: { readonly credentialId: string; readonly publicKeyCoseBase64Url: string; readonly label?: string | undefined } | undefined;
  }): { readonly device: PairedDeviceRecord; readonly bearerToken: string; readonly passkeyRegistered: boolean } {
    if (input.passkey && input.viaRelay) {
      throw new Error(PASSKEY_NOT_OVER_RELAY);
    }
    // Validate passkey inputs up front BEFORE consuming the pairing code or writing to SQLite
    if (input.passkey) {
      if (!input.passkey.credentialId.trim()) {
        throw new Error('credentialId cannot be empty');
      }
      const decoded = decodeCosePublicKey(base64UrlDecode(input.passkey.publicKeyCoseBase64Url));
      if (!decoded.ok) {
        throw new Error(`Invalid passkey COSE public key (${decoded.code}): ${decoded.reason}`);
      }
    }
    const now = this.nowFn();
    this.revokeExpiredPairingRelayCodes(now);

    // Execute pairing code redemption AND passkey registration in a single atomic SQLite transaction
    const committed = this.db.transaction(() => {
      const out = this.redeemPairingCodeTx({
        code: input.code,
        deviceName: input.deviceName,
        principalId: input.principalId,
        now,
      });
      let passkeyRegistered = false;
      if (input.passkey && out.result.offers.includes('passkey')) {
        this.stepUp.registerCredential({
          credentialId: input.passkey.credentialId,
          publicKeyCoseBase64Url: input.passkey.publicKeyCoseBase64Url,
          label: input.passkey.label ?? out.result.device.name,
          principalId: out.result.device.id,
          deviceId: out.result.device.id,
          offeredTo: out.result.device.id,
          viaRelay: input.viaRelay,
        });
        passkeyRegistered = true;
      }
      this.authority.bumpRevision();
      return { out, passkeyRegistered };
    })();

    this.evictPairingCaches({
      codeIds: [committed.out.consumedId],
      ...(committed.out.attemptId ? { attemptIds: [committed.out.attemptId] } : {}),
    });
    return {
      device: committed.out.result.device,
      bearerToken: committed.out.result.bearerToken,
      passkeyRegistered: committed.passkeyRegistered,
    };
  }

  listDevices(options?: { readonly includeRevoked?: boolean | undefined }): PairedDeviceRecord[] {
    const which = options?.includeRevoked === false ? 'WHERE revoked_at IS NULL' : '';
    return this.db.query<PairedDeviceRow, []>(`${PAIRED_DEVICES} ${which} ORDER BY created_at DESC`).all().map(asPairedDevice);
  }

  /** An app on the device is connected with this machine. */
  noteSeen(deviceId: string): void {
    this.db.query('UPDATE mod_paired_devices SET last_seen_at = ? WHERE id = ?').run(this.nowFn(), deviceId);
  }

  getDevice(deviceId: string): PairedDeviceRecord | null {
    const clean = deviceId.trim();
    if (!clean) return null;
    const row = this.db.query<PairedDeviceRow, [string]>(`${PAIRED_DEVICES} WHERE id = ?`).get(clean);
    return row ? asPairedDevice(row) : null;
  }

  getDeviceScopes(deviceId: string): {
    readonly active: boolean;
    readonly revoked: boolean;
    readonly scopes?: readonly string[] | undefined;
  } {
    const clean = deviceId.trim();
    if (!clean) return { active: false, revoked: false };
    if (this.isMinterRevoked(clean)) return { active: false, revoked: true };
    const row = this.db.query<{ scopes_json: string; revoked_at: number | null }, [string]>(
      'SELECT scopes_json, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(clean);
    if (!row) return { active: false, revoked: false };
    if (row.revoked_at !== null) return { active: false, revoked: true };
    return { active: true, revoked: false, scopes: JSON.parse(row.scopes_json) as string[] };
  }

  listRelayCodesForCaller(includeRevoked = false, callerDeviceId?: string): RelayCodeRecord[] {
    const now = this.nowFn();
    this.revokeExpiredPairingRelayCodes(now);
    const names = new Map(this.db.query<{ id: string; name: string }, []>('SELECT id, name FROM mod_paired_devices').all().map(({ id, name }) => [id, name]));
    // A device may have been named or renamed after its code was made.
    const all = this.relayCodes.list(includeRevoked).map((code) => ({ ...code, name: names.get(code.deviceId) ?? code.name }));
    if (callerDeviceId === undefined) return all;
    const cleanCaller = callerDeviceId.trim();
    if (!cleanCaller) throw notAllowed(NOT_PAIRED_ANY_MORE);
    const ownedPairRows = includeRevoked
      ? this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_pairing_codes WHERE minted_by = ?',
        ).all(cleanCaller)
      : this.db.query<{ id: string }, [string, number]>(
          'SELECT id FROM mod_pairing_codes WHERE minted_by = ? AND consumed_at IS NULL AND expires_at > ?',
        ).all(cleanCaller, now);
    const ownedPairIds = new Set(ownedPairRows.map((r) => r.id));
    return all.filter(
      (c) => c.deviceId === cleanCaller || (c.deviceId.startsWith('pair_') && ownedPairIds.has(c.deviceId)),
    );
  }

  revokeRelayCodeForCaller(id: string, callerDeviceId?: string): boolean {
    const now = this.nowFn();
    this.revokeExpiredPairingRelayCodes(now);
    if (callerDeviceId === undefined) {
      return this.relayCodes.revoke(id);
    }
    const cleanCaller = callerDeviceId.trim();
    if (!cleanCaller) throw notAllowed(NOT_PAIRED_ANY_MORE);
    return this.db.transaction(() => {
      const row = this.db.query<{ id: string; device_id: string }, [string]>(
        'SELECT id, device_id FROM mod_relay_codes WHERE id = ?',
      ).get(id);
      if (!row) return false;
      let allowed = row.device_id === cleanCaller;
      if (!allowed && row.device_id.startsWith('pair_')) {
        const pairRow = this.db.query<{ minted_by: string | null }, [string]>(
          'SELECT minted_by FROM mod_pairing_codes WHERE id = ?',
        ).get(row.device_id);
        allowed = pairRow?.minted_by === cleanCaller;
      }
      if (!allowed) throw notAllowed(OWN_RELAY_CODES);
      return this.relayCodes.revoke(id);
    })();
  }

  isDeviceActive(deviceId: string): boolean {
    const row = this.db.query<{ id: string }, [string]>(
      'SELECT id FROM mod_paired_devices WHERE id = ? AND revoked_at IS NULL',
    ).get(deviceId);
    return row !== null && row !== undefined;
  }

  /** Whether a token or a code for the relay, which isn't accepted, is one of a device that was removed. One that signed out was not. */
  isOfRemovedDevice({ token, relayCode }: { readonly token?: string | undefined; readonly relayCode?: string | undefined }): boolean {
    const removed = (column: 'id' | 'token_hash', value: string): boolean =>
      this.db.query<{ id: string }, [string, string]>(
        `SELECT id FROM mod_paired_devices WHERE ${column} = ? AND revoked_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM mod_pairing_revocations WHERE device_id = mod_paired_devices.id AND reason = ?)`,
      ).get(value, SIGNED_OUT) !== null;
    if (token && removed('token_hash', sha256Hex(token.trim()))) return true;
    const deviceId = relayCode && this.relayCodes.deviceOf(relayCode);
    return deviceId ? removed('id', deviceId) : false;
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

  /** Ends the pairing of the device that was given this token, because it signs out. */
  signOutDevice(bearerToken: string): boolean {
    const device = this.db.query<{ id: string }, [string]>(
      'SELECT id FROM mod_paired_devices WHERE token_hash = ? AND revoked_at IS NULL',
    ).get(sha256Hex(bearerToken));
    return device ? this.revokeDevice(device.id, SIGNED_OUT) : false;
  }

  /** Why the pairing of a device has ended: it signed out itself, or it was removed, here or on another machine of the group. */
  endOf(deviceId: string): 'signed-out' | 'removed-here' | 'removed-elsewhere' | undefined {
    const reason = this.db.query<{ reason: string }, [string]>('SELECT reason FROM mod_pairing_revocations WHERE device_id = ?').get(deviceId)?.reason;
    if (reason === undefined) return this.getDevice(deviceId)?.revokedAt === undefined ? undefined : 'removed-here';
    return reason === SIGNED_OUT ? 'signed-out' : reason === REMOVED_ELSEWHERE ? 'removed-elsewhere' : 'removed-here';
  }

  /**
   * Ends the pairing of a device that another machine of the group says was removed, and of those that were paired from its
   * screen. Those can still be here although it isn't: a machine that was out of sight may have let them in.
   */
  endRemovedDevice(deviceId: string, hasSignedOut: boolean): void {
    if (this.isDeviceActive(deviceId)) {
      this.revokeDevice(deviceId, hasSignedOut ? SIGNED_OUT : undefined);
      return;
    }
    if (hasSignedOut) return;
    for (const { id } of this.db.query<{ id: string }, [string]>('SELECT id FROM mod_paired_devices WHERE minted_by = ? AND revoked_at IS NULL').all(deviceId)) {
      this.revokeDevice(id, 'cascade-revoked');
    }
  }

  /**
   * Those that were paired with a code from its screen go with it. When it only signs out they stay, as if they had been
   * paired where it was paired itself, and with `isAlone` they aren't touched.
   */
  revokeDevice(deviceId: string, reason = 'revoked by owner', { isAlone = false }: { readonly isAlone?: boolean | undefined } = {}): boolean {
    if (reason === SIGNED_OUT) {
      this.db.query('UPDATE mod_paired_devices SET minted_by = (SELECT minted_by FROM mod_paired_devices WHERE id = ?1) WHERE minted_by = ?1').run(deviceId);
    }
    const now = this.nowFn();
    const revokedIds: string[] = [];
    const revokedPrincipals: string[] = [];
    const invalidatedCodeIds: string[] = [];
    const invalidatedAttemptIds: string[] = [];
    const changed = this.db.transaction(() => {
      const target = this.db.query<{ principal_id: string }, [string]>(
        'SELECT principal_id FROM mod_paired_devices WHERE id = ? AND revoked_at IS NULL',
      ).get(deviceId);
      const updated = this.db.query('UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, deviceId).changes > 0;
      if (updated) {
        revokedIds.push(deviceId);
        if (target?.principal_id) revokedPrincipals.push(target.principal_id);
        this.authority.recordRevocation(deviceId, reason);
        this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(deviceId);
        this.relayCodes.revokeByDevice(deviceId);
        this.continuations.revokeByDevice(deviceId);

        // Full multi-level BFS cascade revoke over all descendants (`minted_by`)
        const queue: string[] = isAlone ? [] : [deviceId];
        const visited = new Set<string>([deviceId]);
        while (queue.length > 0) {
          const parentId = queue.shift()!;
          const children = this.db.query<{ id: string; principal_id: string }, [string]>(
            'SELECT id, principal_id FROM mod_paired_devices WHERE minted_by = ? AND revoked_at IS NULL',
          ).all(parentId);
          for (const ch of children) {
            if (visited.has(ch.id)) continue;
            visited.add(ch.id);
            const chUpdated = this.db.query(
              'UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
            ).run(now, ch.id).changes > 0;
            if (chUpdated) {
              this.authority.recordRevocation(ch.id, 'cascade-revoked', parentId);
              this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(ch.id);
              this.relayCodes.revokeByDevice(ch.id);
              this.continuations.revokeByDevice(ch.id);
              revokedIds.push(ch.id);
              revokedPrincipals.push(ch.principal_id);
              queue.push(ch.id);
            }
          }
        }

        // Invalidate ALL unconsumed pairing codes minted by any revoked device and revoke their bound `pair_...` relay codes and device passkeys
        for (const rid of revokedIds) {
          this.stepUp.revokeCredentialsForDevice(rid, now);
          const pendingCodes = this.db.query<{ id: string; attempt_id: string | null }, [string]>(
            'SELECT id, attempt_id FROM mod_pairing_codes WHERE minted_by = ? AND consumed_at IS NULL',
          ).all(rid);
          if (pendingCodes.length > 0) {
            this.db.query(
              'UPDATE mod_pairing_codes SET consumed_at = ? WHERE minted_by = ? AND consumed_at IS NULL',
            ).run(now, rid);
            for (const pc of pendingCodes) {
              invalidatedCodeIds.push(pc.id);
              if (pc.attempt_id) invalidatedAttemptIds.push(pc.attempt_id);
              this.relayCodes.revokeByDevice(pc.id);
            }
          }
        }

        this.authority.bumpRevision();
      }
      return updated;
    })();
    if (changed) {
      this.evictPairingCaches({
        codeIds: invalidatedCodeIds,
        attemptIds: invalidatedAttemptIds,
        minterIds: revokedIds,
      });
      this.authority.notifyRevocations(revokedIds, [...new Set(revokedPrincipals)]);
    }
    return changed;
  }

  registerPushSubscription(input: {
    readonly deviceId: string;
    readonly endpoint?: string | undefined;
    readonly p256dh?: string | undefined;
    readonly auth?: string | undefined;
    readonly platform?: PushPlatform | undefined;
    readonly deviceToken?: string | undefined;
    readonly topic?: string | undefined;
    /** The addresses that the same browser or app had before. They end, and what waits for them goes to the new one. */
    readonly replaces?: readonly string[] | undefined;
  }): PushSubscriptionRecord & {
    /** Also for one that had been here and was forgotten, as its service said that it is gone. */
    readonly isNew: boolean;
  } {
    const dev = this.db.query<{ id: string; revoked_at: number | null }, [string]>(
      'SELECT id, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(NOT_PAIRED_ANY_MORE);
    const platform: PushPlatform = input.platform ?? 'webpush';
    if (!isPushPlatform(platform)) throw new Error(`Unsupported push platform: ${String(platform)}`);
    let endpoint: string;
    let deviceToken: string | undefined;
    let topic: string | undefined;
    let p256dh: string | undefined;
    let auth: string | undefined;
    if (platform === 'webpush') {
      if (!input.endpoint?.trim()) throw new Error('Web Push subscription requires an https:// endpoint');
      endpoint = validatePushEndpoint(input.endpoint);
      p256dh = input.p256dh?.trim();
      auth = input.auth?.trim();
      if ((p256dh && !auth) || (!p256dh && auth)) {
        throw new Error('Web Push encryption requires both p256dh and auth keys together');
      }
      if (p256dh && auth) decodeAndValidateWebPushKeys(p256dh, auth);
    } else {
      if (!input.deviceToken?.trim()) throw new Error(`${platform.toUpperCase()} push subscription requires deviceToken`);
      deviceToken = validateNativePushDeviceToken(platform, input.deviceToken);
      topic = validateNativePushTopic(input.topic);
      endpoint = canonicalNativePushEndpoint(platform, deviceToken, topic);
    }
    const existing = this.db.query<{ id: string; created_at: number }, [string, string]>(
      'SELECT id, created_at FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ? LIMIT 1',
    ).get(dev.id, endpoint);
    const now = this.nowFn();
    const endFormer = (id: string): void => {
      const former = (input.replaces ?? []).filter((address) => address !== input.endpoint && address !== endpoint);
      if (former.length > 0) this.notifier.replacePlaces(dev.id, former, id);
    };
    if (existing) {
      this.db.query(
        'UPDATE mod_push_subscriptions SET p256dh = ?, auth = ?, platform = ?, device_token = ?, topic = ?, vapid_key = NULL, created_at = ? WHERE id = ?',
      ).run(p256dh ?? null, auth ?? null, platform, deviceToken ?? null, topic ?? null, now, existing.id);
      endFormer(existing.id);
      this.onPlacesChanged?.();
      return {
        id: existing.id, deviceId: dev.id, endpoint, platform,
        ...(deviceToken ? { deviceToken } : {}), ...(topic ? { topic } : {}), createdAt: now, isNew: false,
      };
    }
    const id = `push_${randomUUID().slice(0, 10)}`;
    this.db.query(
      'INSERT INTO mod_push_subscriptions (id, device_id, endpoint, p256dh, auth, platform, device_token, topic, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, dev.id, endpoint, p256dh ?? null, auth ?? null, platform, deviceToken ?? null, topic ?? null, now);
    endFormer(id);
    this.onPlacesChanged?.();
    return {
      id, deviceId: dev.id, endpoint, platform,
      ...(deviceToken ? { deviceToken } : {}), ...(topic ? { topic } : {}), createdAt: now, isNew: true,
    };
  }

  unregisterPushSubscription(input: {
    readonly deviceId: string;
    readonly endpoint?: string | undefined;
    readonly platform?: 'apns' | 'fcm' | undefined;
    readonly deviceToken?: string | undefined;
    readonly topic?: string | undefined;
  }): { readonly removed: number } {
    let endpoint: string | undefined;
    if (input.endpoint?.trim()) {
      endpoint = validateUnregisterPushEndpoint(input.endpoint);
    } else if (input.platform && input.deviceToken?.trim()) {
      const deviceToken = validateNativePushDeviceToken(input.platform, input.deviceToken);
      endpoint = canonicalNativePushEndpoint(input.platform, deviceToken, validateNativePushTopic(input.topic));
    }
    const { changes: removed } = endpoint === undefined
      ? this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(input.deviceId)
      : this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ? AND endpoint = ?').run(input.deviceId, endpoint);
    if (removed > 0) this.onPlacesChanged?.();
    return { removed };
  }

  /**
   * How a paired device gets to this machine over the relay: a code of its own, which its app keeps. With the id of a code
   * that still works and leads to this relay it needs no other one, and there is no `pairing` then.
   */
  async wayOverRelay({ deviceId, relayUrl, knownId }: {
    readonly deviceId: string;
    readonly relayUrl: string;
    readonly knownId?: string | undefined;
  }): Promise<{ readonly id: string; readonly pairing?: string | undefined } | undefined> {
    const device = this.getDevice(deviceId);
    if (!device || device.revokedAt !== undefined) return undefined;
    const known = this.relayCodes.list().find((code) => code.id === knownId && code.deviceId === deviceId);
    if (known?.relayUrl === relayUrl) return { id: known.id };
    const identity = await this.relayIdentity.getOrCreate();
    // The one it has leads to where the relay was before. Where that isn't known, one that was used may be in use right now.
    if (known && (known.relayUrl !== undefined || known.lastSeenAt === undefined)) this.relayCodes.revoke(known.id);
    const { record, code } = this.relayCodes.mint({ deviceId, name: device.name, relayUrl, isByItself: true });
    return {
      id: record.id,
      pairing: encodeNamedPairing({ p: 1, u: relayUrl, r: identity.rendezvousId, k: identity.publicKeyBase64Url, c: code }, undefined, { allowLoopback: true }),
    };
  }

  /** One try, for whoever waits to hear how it went. */
  async dispatchPush(input: PushMessage & { readonly deviceId: string }): Promise<{ readonly sent: number }> {
    const dev = this.db.query<{ revoked_at: number | null }, [string]>('SELECT revoked_at FROM mod_paired_devices WHERE id = ?').get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(NOT_PAIRED_ANY_MORE);
    return this.notifier.sendOnce(input.deviceId, input);
  }

  /** Tells a device, and goes on trying for a day when it can't be told now. Gives back how many places of it are told. */
  notify(notice: Notice): number {
    return this.notifier.notify(notice);
  }

  /** Goes on with the notifications that an earlier run has left. */
  resumeNotices(): void {
    this.notifier.resume();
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
}

interface QrVersionSpec {
  readonly version: number;
  readonly size: number;
  readonly totalCodewords: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1Data: number;
  readonly g2Blocks: number;
  readonly g2Data: number;
  readonly alignments: readonly number[];
}

// ISO/IEC 18004 EC-Level L tables (versions 1..15, byte mode, up to 520 UTF-8 bytes)
const QR_EC_L_SPECS: readonly QrVersionSpec[] = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, alignments: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, alignments: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, alignments: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, alignments: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, alignments: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, alignments: [6, 34] },
  { version: 7, size: 45, totalCodewords: 196, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, alignments: [6, 22, 38] },
  { version: 8, size: 49, totalCodewords: 242, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, alignments: [6, 24, 42] },
  { version: 9, size: 53, totalCodewords: 292, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, alignments: [6, 26, 46] },
  { version: 10, size: 57, totalCodewords: 346, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, alignments: [6, 28, 50] },
  { version: 11, size: 61, totalCodewords: 404, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, alignments: [6, 30, 54] },
  { version: 12, size: 65, totalCodewords: 466, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, alignments: [6, 32, 58] },
  { version: 13, size: 69, totalCodewords: 532, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, alignments: [6, 34, 62] },
  { version: 14, size: 73, totalCodewords: 581, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, alignments: [6, 26, 46, 66] },
  { version: 15, size: 77, totalCodewords: 655, ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88, alignments: [6, 26, 48, 70] },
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

const MAX_QR_BYTES = 520;

/**
 * A pairing over the relay, with the name the other device shows for this machine: the given one, or its own if there is
 * room for it.
 */
function encodeNamedPairing(payload: RelayPairingPayload, label: string | undefined, options?: { readonly allowLoopback?: boolean | undefined }): string {
  const given = label?.trim();
  // macOS adds `.local` to the name.
  const named = encodeRelayPairingPayload({ ...payload, l: given || hostname().replace(/\.local$/i, '') }, options);
  return given || Buffer.byteLength(named) <= MAX_QR_BYTES ? named : encodeRelayPairingPayload(payload, options);
}

function encodeQrMatrix(payload: string): boolean[][] {
  const bytes = Buffer.from(payload, 'utf8');
  const spec = QR_EC_L_SPECS.find((s) => {
    const cap = s.g1Blocks * s.g1Data + s.g2Blocks * s.g2Data;
    const headerBytes = s.version >= 10 ? 3 : 2;
    return cap >= bytes.length + headerBytes;
  });
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max ${MAX_QR_BYTES} bytes)`);
  }
  const dataCapacity = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8);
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

  // Split into Group 1 & Group 2 RS blocks and interleave data + ECC codewords per ISO/IEC 18004 §8.6
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let cwOffset = 0;
  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const slice = dataCodewords.slice(cwOffset, cwOffset + spec.g1Data);
    cwOffset += spec.g1Data;
    dataBlocks.push(slice);
    eccBlocks.push(reedSolomonEcc(slice, spec.ecPerBlock));
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const slice = dataCodewords.slice(cwOffset, cwOffset + spec.g2Data);
    cwOffset += spec.g2Data;
    dataBlocks.push(slice);
    eccBlocks.push(reedSolomonEcc(slice, spec.ecPerBlock));
  }
  const maxBlockLen = Math.max(spec.g1Data, spec.g2Data);
  const finalCodewords: number[] = [];
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalCodewords.push(blk[i]!);
    }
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

  // Alignment patterns (skip ONLY the 3 finder corners, never timing-pattern intersections on row/col 6)
  for (const r of spec.alignments) {
    for (const c of spec.alignments) {
      if ((r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9)) continue;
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

/** A code to scan, for a pairing link or a relay code: as a picture, and in characters for a terminal, with two rows of it in each line. */
export function generatePairingQr(payload: string): { readonly url: string; readonly svg: string; readonly ascii: string } {
  const grid = encodeQrMatrix(payload);
  const size = grid.length;
  const quiet = 4;
  /** The empty edge in a terminal, where there is less room. */
  const edge = 2;
  const isDark = (r: number, c: number): boolean => grid[r]?.[c] === true;
  const rects: string[] = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (isDark(r, c)) rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" fill="#111"/>`);
    }
  }
  const asciiLines: string[] = [];
  for (let r = -edge; r < size + edge; r += 2) {
    let line = '';
    for (let c = -edge; c < size + edge; c += 1) {
      const isLowerDark = isDark(r + 1, c);
      line += isDark(r, c) ? (isLowerDark ? '█' : '▀') : isLowerDark ? '▄' : ' ';
    }
    asciiLines.push(line);
  }
  const total = size + quiet * 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="200" height="200"><rect width="100%" height="100%" fill="#fff"/>${rects.join('')}</svg>`;
  return { url: payload, svg, ascii: asciiLines.join('\n') };
}

export interface RemoteAccessCallerPrincipal {
  readonly kind: 'owner' | 'device';
  readonly deviceId?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly authSource?: 'token' | 'continuation' | 'cookie' | undefined;
  readonly credentialExpiresAt?: number | undefined;
}

const HttpBaseUrlSchema = z.string().url().superRefine((val, ctx) => {
  try {
    validateHttpBaseUrl(val);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'baseUrl must use http:// or https:// without credentials',
    });
  }
});

export function createRemoteAccessModule(
  db: Database,
  pushDispatcher?: PushDispatcherFn,
  onServiceReady?: (svc: RemoteAccessService | null) => void,
  onDeviceRevoked?: (deviceId: string) => void,
  getCallerPrincipal?: () => RemoteAccessCallerPrincipal | undefined,
  options?: NoticeHooks & {
    readonly secretStore?: RelaySecretStorePort | undefined;
    readonly defaultRelayUrl?: (() => string | undefined) | undefined;
    readonly isRelayedCaller?: (() => boolean) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly getRelayReachabilitySnapshot?: (() => RelayReachabilitySnapshot | null | undefined) | undefined;
    readonly onRelayCodeRevoked?: ((event: { readonly codeId?: string | undefined; readonly deviceId?: string | undefined }) => void) | undefined;
    readonly onRelayIdentityRotated?: (() => void) | undefined;
    readonly resolveWebAuthnPolicy?: (() => { readonly rpId: string; readonly expectedOrigins: readonly string[] }) | undefined;
    readonly isStepUpRequired?: (() => boolean) | undefined;
    readonly authoritySigningKey?: Uint8Array | string | undefined;
    readonly trustedAuthorityIds?: readonly string[] | undefined;
    /** Has the other machines of the group know the same devices. */
    readonly shareList?: ShareList | undefined;
    /** Hears when devices came from another machine of the group, or were removed there. */
    readonly onDevicesOfGroup?: (() => void) | undefined;
  },
): GoodVibesModule {
  let service: RemoteAccessService | null = null;
  let shared: readonly SharedListHandle[] = [];
  let unsubRevoked: (() => void) | null = null;
  let unsubCompanionRevoked: (() => void) | null = null;
  let unsubDevices: (() => void) | null = null;
  const getService = (): RemoteAccessService => {
    if (!service) {
      service = new RemoteAccessService(db, undefined, pushDispatcher, {
        secretStore: options?.secretStore,
        getExtraSecrets: options?.getExtraSecrets,
        isStepUpRequired: options?.isStepUpRequired,
        authoritySigningKey: options?.authoritySigningKey,
        isStillSo: options?.isStillSo,
        onArrived: options?.onArrived,
        onUndelivered: options?.onUndelivered,
      });
    }
    return service;
  };
  const assertOwnerOnly = (): void => {
    const caller = getCallerPrincipal?.();
    if (caller && caller.kind !== 'owner') throw notAllowed(MAY_ONLY.onlyThere);
  };
  const requireCallerDeviceId = (caller: RemoteAccessCallerPrincipal): string => {
    const callerDeviceId = caller.deviceId?.trim();
    // A sign-in has none
    if (!callerDeviceId || callerDeviceId === 'owner') throw notAllowed(MAY_ONLY.onlyThere);
    return callerDeviceId;
  };
  const assertNonContinuationCaller = (): RemoteAccessCallerPrincipal | undefined => {
    const caller = getCallerPrincipal?.();
    if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) throw notAllowed(MAY_ONLY.shortTime);
    return caller;
  };
  const assertDeviceAccess = (targetDeviceId: string): RemoteAccessCallerPrincipal | undefined => {
    const caller = getCallerPrincipal?.();
    if (caller && caller.kind !== 'owner' && requireCallerDeviceId(caller) !== targetDeviceId.trim()) {
      throw notAllowed('A paired device can only change what belongs to itself. Do it on the computer GoodVibes runs on.');
    }
    return caller;
  };
  const resolvePairingMintedBy = (requestedMintedBy?: string): string | undefined => {
    const caller = getCallerPrincipal?.();
    if (caller && caller.kind !== 'owner') {
      const callerDeviceId = requireCallerDeviceId(caller);
      const requested = requestedMintedBy?.trim();
      if (requested && requested !== callerDeviceId) throw notAllowed('A paired device can only pair another one in its own name.');
      return callerDeviceId;
    }
    return requestedMintedBy?.trim() || undefined;
  };
  const resolvePairingScopesForCaller = (
    requestedScopes: readonly string[] | undefined,
    defaultScopes: readonly string[],
  ): readonly string[] | undefined => {
    const caller = getCallerPrincipal?.();
    if (!caller || caller.kind === 'owner') {
      return requestedScopes;
    }
    const callerDeviceId = requireCallerDeviceId(caller);
    const dbInfo = getService().getDeviceScopes(callerDeviceId);
    if (dbInfo.revoked) throw notAllowed(NOT_PAIRED_ANY_MORE);
    let effectiveCallerScopes: readonly string[] | undefined = caller.scopes;
    if (effectiveCallerScopes === undefined) {
      if (!dbInfo.active || !dbInfo.scopes) throw notAllowed(NOT_PAIRED_ANY_MORE);
      effectiveCallerScopes = dbInfo.scopes;
    }
    const effectiveCallerScopesSet = expandEffectiveScopeSet(effectiveCallerScopes);
    if (requestedScopes !== undefined) {
      const normalized = [...new Set(requestedScopes.map((s) => s.trim()).filter(Boolean))];
      if (normalized.length === 0) {
        throw new Error('Pairing code must specify at least one scope');
      }
      if (!normalized.every((s) => effectiveCallerScopesSet.has(s))) throw notAllowed(NOT_MORE_THAN_IT_HAS);
      return normalized;
    }
    const narrowed = defaultScopes.filter((s) => effectiveCallerScopesSet.has(s));
    if (narrowed.length === 0) throw notAllowed(NOT_MORE_THAN_IT_HAS);
    return narrowed;
  };
  return defineModule({
    manifest: {
      id: 'mod-remote-access',
      name: 'Remote Access, E2EE Relay & WebAuthn Step-Up',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Zero-knowledge E2EE relay, Noise-NK secure channel, WebAuthn passkey step-up, multi-offer pairing handoffs, guided HTTPS, and RFC 8291 Web Push',
      capabilities: [
        'remote.pairingQr',
        'remote.createPairingCode',
        'remote.redeemPairingCode',
        'remote.listDevices',
        'remote.renameDevice',
        'remote.verifyDeviceToken',
        'remote.revokeDevice',
        'remote.vapidKey',
        'remote.registerPush',
        'remote.unregisterPush',
        'remote.dispatchPush',
        'remote.push.configureApns',
        'remote.push.configureFcm',
        'relay.identity.get',
        'relay.identity.rotate',
        'relay.pairing.mint',
        'relay.codes.list',
        'relay.codes.revoke',
        'relay.reachability.status',
        'relay.reachability.probe',
        'stepup.registration.offer',
        'stepup.registration.begin',
        'stepup.registration.complete',
        'stepup.credentials.register',
        'stepup.credentials.list',
        'stepup.credentials.remove',
        'stepup.challenge.mint',
        'stepup.requirement.admit',
        'pairing.handoff.create',
        'pairing.handoff.complete',
        'pairing.posture.get',
        'pairing.guidedHttps',
        'pairing.stableHost',
        'pairing.authority.snapshot',
        'pairing.authority.sync',
        'pairing.companion.mint',
        'pairing.companion.rotate',
        'pairing.companion.revoke',
        'pairing.companion.list',
        'pairing.continuation.mint',
        'pairing.continuation.redeem',
      ],
    },
    setup(ctx) {
      ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_REMOTE_ACCESS_OWNED_TABLES);
      const svc = getService();
      onServiceReady?.(svc);
      const { shareList } = options ?? {};
      const [devices, places, passkeys] = shared = shareList ? [
        shareList(sharedDevices(db, getService, (deviceId) => { svc.revokeDevice(deviceId, REMOVED_ELSEWHERE, { isAlone: true }); }, () => {
          // They wait for their device.
          places?.changed();
          passkeys?.changed();
          options?.onDevicesOfGroup?.();
        })),
        shareList(sharedPlaces(db, getService)),
        shareList(sharedPasskeys(db, getService)),
      ] : [];
      const tellOfDevices = (): void => {
        ctx.listChanged?.('devices');
        devices?.changed();
        // What was theirs ends with them.
        places?.changed();
      };
      unsubDevices = svc.authority.onChange(tellOfDevices);
      svc.onPlacesChanged = () => places?.changed();
      // The open pages say that this is switched off, until they read the devices again
      tellOfDevices();
      svc.companionTokens.onListChanged = () => ctx.listChanged?.('accessKeys');
      svc.stepUp.passkeyChanges.onListChanged = () => {
        ctx.listChanged?.('passkeys');
        passkeys?.changed();
      };
      svc.relayCodes.changes.onListChanged = () => {
        ctx.listChanged?.('relay');
        svc.endRelayCodesInTime();
      };
      svc.endRelayCodesInTime();
      if (onDeviceRevoked) {
        unsubRevoked = svc.authority.onRevoked((ev) => {
          for (const deviceId of ev.deviceIds) {
            try { onDeviceRevoked(deviceId); } catch { /* observer error never aborts cascade revocation disconnects */ }
          }
        });
        unsubCompanionRevoked = svc.companionTokens.onRevoked((ev) => {
          try { onDeviceRevoked(ev.deviceId); } catch { /* observer error never aborts companion token revocation disconnects */ }
        });
      }
      ctx.registerRpc({
        method: 'remote.pairingQr',
        riskClass: 'admin',
        description: 'Mint a single-use pairing code with SVG and terminal ASCII QR matrix for `#pair=` handoff',
        inputSchema: z.object({
          baseUrl: HttpBaseUrlSchema.optional(),
          ttlMs: z.number().int().positive().max(3_600_000).optional(),
          scopes: z.array(z.string().min(1)).optional(),
        }).optional(),
        handler: async (p) => {
          assertNonContinuationCaller();
          const mintedBy = resolvePairingMintedBy();
          const effectiveScopes = resolvePairingScopesForCaller(p?.scopes, DEFAULT_PAIRING_SCOPES);
          return getService().createPairingQr({
            ...(p?.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
            ...(p?.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
            ...(mintedBy !== undefined ? { mintedBy } : {}),
            ...(effectiveScopes !== undefined ? { scopes: effectiveScopes } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'remote.createPairingCode',
        riskClass: 'admin',
        description: 'Mint a short-lived one-time device pairing code',
        inputSchema: z.object({ scopes: z.array(z.string().min(1)).optional(), ttlMs: z.number().int().positive().optional() }).optional(),
        handler: async (p) => {
          assertNonContinuationCaller();
          const mintedBy = resolvePairingMintedBy();
          const effectiveScopes = resolvePairingScopesForCaller(p?.scopes, DEFAULT_PAIRING_SCOPES);
          return getService().createPairingCode({
            ...(p ?? {}),
            ...(effectiveScopes !== undefined ? { scopes: effectiveScopes } : {}),
            ...(mintedBy !== undefined ? { mintedBy } : {}),
          });
        },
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
        riskClass: 'admin',
        description: 'List paired remote devices (without bearer tokens). A paired device gets only itself, and `isOnlyOwn` says so',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const caller = getCallerPrincipal?.();
          if (caller && caller.kind !== 'owner') {
            const callerDeviceId = requireCallerDeviceId(caller);
            const own = getService().getDevice(callerDeviceId);
            return { devices: own ? [own] : [], isOnlyOwn: true };
          }
          return { devices: getService().listDevices(), isOnlyOwn: false };
        },
      });
      ctx.registerRpc({
        method: 'remote.verifyDeviceToken',
        riskClass: 'admin',
        description: 'Verify a paired device bearer token',
        inputSchema: z.object({ deviceId: z.string().min(1), bearerToken: z.string().min(1) }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return getService().verifyDeviceToken(p.deviceId, p.bearerToken);
        },
      });
      ctx.registerRpc({
        method: 'remote.revokeDevice',
        riskClass: 'admin',
        description: 'Revoke a paired device and remove its push subscriptions, relay codes, and continuations',
        inputSchema: z.object({ deviceId: z.string().min(1), reason: z.string().optional() }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          const revoked = getService().revokeDevice(p.deviceId, p.reason);
          if (revoked) {
            options?.onRelayCodeRevoked?.({ deviceId: p.deviceId });
          }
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
        description: 'Register or update a push notification subscription (Web Push, APNs, or FCM) for an active paired device',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          platform: z.enum(['webpush', 'apns', 'fcm']).optional(),
          endpoint: z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH).optional(),
          deviceToken: z.string().min(16).max(1024).optional(),
          topic: z.string().min(1).max(256).optional(),
          p256dh: z.string().min(16).optional(),
          auth: z.string().min(8).optional(),
          replaces: z.array(z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH)).optional()
            .describe('Addresses the same browser or app had before. They end, and what waits for them goes to the new one.'),
        }),
        handler: async (p) => {
          const caller = assertDeviceAccess(p.deviceId);
          const platform = p.platform ?? 'webpush';
          if (platform === 'webpush' && caller && caller.kind !== 'owner' && (!p.p256dh?.trim() || !p.auth?.trim())) {
            throw new Error('This address came without its two keys, p256dh and auth, so its notifications could be read on the way. Only the computer that runs GoodVibes can add one like that.');
          }
          return getService().registerPushSubscription(p);
        },
      });
      ctx.registerRpc({
        method: 'remote.unregisterPush',
        riskClass: 'write',
        description: 'Remove one or all push notification subscriptions (Web Push, APNs, or FCM) for a paired device',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          endpoint: z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH).optional(),
          platform: z.enum(['apns', 'fcm']).optional(),
          deviceToken: z.string().min(16).max(1024).optional(),
          topic: z.string().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return getService().unregisterPushSubscription(p);
        },
      });
      registerNativePushConfigRpcs(ctx, {
        secretStore: options?.secretStore,
        assertOwnerOnly,
        assertNonContinuationCaller,
      });
      ctx.registerRpc({
        method: 'remote.dispatchPush',
        riskClass: 'network',
        description: 'Dispatch a push notification to a paired device',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          title: z.string().trim().min(1),
          body: z.string(),
          data: z.record(z.string(), z.unknown()).optional(),
        }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return getService().dispatchPush(p);
        },
      });
      ctx.registerRpc({
        method: 'remote.renameDevice',
        riskClass: 'admin',
        description: 'Rename an active paired remote device',
        inputSchema: z.object({ deviceId: z.string().min(1), name: z.string().trim().min(1) }),
        handler: async (p) => {
          assertDeviceAccess(p.deviceId);
          return { renamed: getService().renameDevice(p.deviceId, p.name) };
        },
      });
      ctx.registerRpc({
        method: 'relay.identity.get',
        riskClass: 'admin',
        description: 'Return the daemon self-certifying E2EE relay rendezvousId and static public keys',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const id = await getService().relayIdentity.getOrCreate();
          return { rendezvousId: id.rendezvousId, publicKeyBase64Url: id.publicKeyBase64Url };
        },
      });
      ctx.registerRpc({
        method: 'relay.identity.rotate',
        riskClass: 'admin',
        description: 'Rotate the daemon persistent E2EE relay identity keypair in encrypted secret storage, and revoke the relay codes that were made with the one before',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerOnly();
          assertNonContinuationCaller();
          const svc = getService();
          const id = await svc.relayIdentity.rotate();
          // Each code names the identity it was made with, so from now on it leads nowhere.
          for (const { id: codeId } of svc.listRelayCodesForCaller(false)) svc.revokeRelayCodeForCaller(codeId);
          svc.authority.bumpRevision();
          options?.onRelayIdentityRotated?.();
          return { rendezvousId: id.rendezvousId, publicKeyBase64Url: id.publicKeyBase64Url };
        },
      });
      ctx.registerRpc({
        method: 'relay.pairing.mint',
        riskClass: 'admin',
        description: 'Mint a per-device revocable relay code and compact `gvrelay1.*` QR payload',
        inputSchema: z.object({
          deviceId: z.string().trim().min(1),
          name: z.string().min(1),
          relayUrl: z.string().url().optional(),
          label: z.string().optional(),
        }),
        handler: async (p) => {
          const caller = assertNonContinuationCaller();
          let callerDeviceId: string | undefined;
          if (caller && caller.kind !== 'owner') {
            callerDeviceId = requireCallerDeviceId(caller);
          }
          const relayUrl = (p.relayUrl ?? options?.defaultRelayUrl?.() ?? '').trim();
          if (!relayUrl) {
            throw new Error('No relay is set up yet. Enter its address in Places, Remote Access.');
          }
          // Validate relayUrl and target device/caller BEFORE resolving identity or starting DB transaction!
          validateRelayUrl(relayUrl);
          const svc = getService();
          svc.revokeExpiredPairingRelayCodes();
          svc.assertRelayCodeTargetValid(p.deviceId, callerDeviceId);
          const identity = await svc.relayIdentity.getOrCreate();
          return db.transaction(() => {
            svc.revokeExpiredPairingRelayCodes();
            svc.assertRelayCodeTargetValid(p.deviceId, callerDeviceId);
            const minted = svc.relayCodes.mint({ deviceId: p.deviceId, name: p.name, relayUrl });
            const signIn = db.query<{ token_hash: string }, [string]>('SELECT token_hash FROM mod_paired_devices WHERE id = ?').get(p.deviceId);
            const payload = encodeNamedPairing({
              p: 1,
              u: relayUrl,
              r: identity.rendezvousId,
              k: identity.publicKeyBase64Url,
              c: minted.code,
              ...(signIn ? { h: markOfSignIn(signIn.token_hash) } : {}),
            }, p.label);
            const qr = generatePairingQr(payload);
            return { record: minted.record, payload, qr };
          })();
        },
      });
      ctx.registerRpc({
        method: 'relay.codes.list',
        riskClass: 'admin',
        description: 'List per-device relay access codes (metadata only)',
        inputSchema: z.object({ includeRevoked: z.boolean().optional() }).optional(),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          const svc = getService();
          const callerDeviceId = caller && caller.kind !== 'owner' ? requireCallerDeviceId(caller) : undefined;
          return { codes: svc.listRelayCodesForCaller(p?.includeRevoked ?? false, callerDeviceId) };
        },
      });
      ctx.registerRpc({
        method: 'relay.codes.revoke',
        riskClass: 'admin',
        description: 'Revoke a per-device relay access code and immediately sever any active pipes presenting it',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          const svc = getService();
          const callerDeviceId = caller && caller.kind !== 'owner' ? requireCallerDeviceId(caller) : undefined;
          const revoked = svc.revokeRelayCodeForCaller(p.id, callerDeviceId);
          if (revoked) {
            svc.authority.bumpRevision();
            options?.onRelayCodeRevoked?.({ codeId: p.id });
          }
          return { revoked };
        },
      });
      ctx.registerRpc({
        method: 'relay.reachability.status',
        riskClass: 'admin',
        description: 'Return live relay reachability controller snapshot, plain-language status, and configured relay URL',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          const live = options?.getRelayReachabilitySnapshot?.();
          if (live) return live;
          const url = options?.defaultRelayUrl?.() ?? '';
          return {
            enabled: false,
            status: 'disabled' as const,
            relayUrl: url,
            rendezvousId: null,
            activePipes: 0,
            lastRefusal: null,
            lastError: null,
            words: describeRelayStatus('disabled', url),
          };
        },
      });
      ctx.registerRpc({
        method: 'relay.reachability.probe',
        riskClass: 'admin',
        description: 'Probe a public relay URL /health endpoint via IP-pinned SSRF-safe HTTPS',
        inputSchema: z.object({ relayUrl: z.string().min(1), timeoutMs: z.number().int().positive().max(30_000).optional() }),
        handler: async (p) => probeRelayReachability(p.relayUrl, {
          timeoutMs: p.timeoutMs,
          getExtraSecrets: options?.getExtraSecrets,
        }),
      });
      ctx.registerRpc({
        method: 'stepup.registration.offer',
        riskClass: 'admin',
        description: 'Let a paired device make one passkey of its own within the next half hour',
        inputSchema: z.object({ deviceId: z.string().trim().min(1) }),
        handler: async ({ deviceId }) => {
          assertOwnerOnly();
          assertNonContinuationCaller();
          const svc = getService();
          if (!svc.getDeviceScopes(deviceId).active) throw new Error(NOT_PAIRED_ANY_MORE);
          return { expiresAt: svc.stepUp.createRegistrationOffer(deviceId).expiresAt };
        },
      });
      ctx.registerRpc({
        method: 'stepup.registration.begin',
        riskClass: 'admin',
        description: 'Begin a WebAuthn passkey registration ceremony (forbidden over relay)',
        inputSchema: z.object({
          principalId: z.string().min(1),
          rpId: z.string().min(1).optional(),
          label: z.string().min(1),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          const svc = getService();
          const caller = assertNonContinuationCaller();
          const policy = options?.resolveWebAuthnPolicy?.();
          let effectiveRpId: string;
          if (policy) {
            if (p.rpId !== undefined && p.rpId.trim().toLowerCase() !== policy.rpId.toLowerCase()) {
              throw new Error(`Passkeys for GoodVibes are made at ${policy.rpId}. Open it there to add one.`);
            }
            effectiveRpId = policy.rpId;
          } else {
            const suppliedRpId = p.rpId?.trim();
            if (!suppliedRpId) {
              throw new RefusedError('NO_ADDRESS', 'GoodVibes has no address of its own yet, so a passkey has to be made with the address it is opened at.');
            }
            effectiveRpId = suppliedRpId;
          }
          if (caller && caller.kind !== 'owner') {
            const callerDeviceId = requireCallerDeviceId(caller);
            if (!svc.stepUp.hasValidRegistrationOffer(callerDeviceId)) {
              throw notAllowed(MAY_ONLY.noPasskeyOffer);
            }
            return svc.stepUp.mintRegistrationChallenge({
              principalId: callerDeviceId,
              rpId: effectiveRpId,
              label: p.label,
              ttlMs: p.ttlMs,
              offeredTo: callerDeviceId,
              viaRelay: options?.isRelayedCaller?.() ?? false,
            });
          }
          return svc.stepUp.mintRegistrationChallenge({
            principalId: p.principalId,
            rpId: effectiveRpId,
            label: p.label,
            ttlMs: p.ttlMs,
            viaRelay: options?.isRelayedCaller?.() ?? false,
          });
        },
      });
      ctx.registerRpc({
        method: 'stepup.registration.complete',
        riskClass: 'admin',
        description: 'Complete a WebAuthn passkey registration ceremony after verifying attestationObject/authData (forbidden over relay)',
        inputSchema: z.object({
          challenge: z.string().min(1),
          expectedOrigin: HttpBaseUrlSchema.optional(),
          clientDataJSONBase64Url: z.string().min(1),
          attestationObjectBase64Url: z.string().min(1).optional(),
          authenticatorDataBase64Url: z.string().min(1).optional(),
          requireUserVerification: z.boolean().optional(),
        }),
        handler: async (p) => {
          const svc = getService();
          const caller = assertNonContinuationCaller();
          const isNonOwner = Boolean(caller && caller.kind !== 'owner');
          let callerDeviceId: string | undefined;
          if (isNonOwner && caller) {
            callerDeviceId = requireCallerDeviceId(caller);
            if (!svc.stepUp.hasValidRegistrationOffer(callerDeviceId)) {
              throw notAllowed(MAY_ONLY.noPasskeyOffer);
            }
          }
          const policy = options?.resolveWebAuthnPolicy?.();
          const normalizeWebAuthnOrigin = (origin: string): string | null => {
            const trimmed = origin.trim();
            if (!trimmed) return null;
            try {
              const parsed = new URL(trimmed);
              if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== 'null') {
                return parsed.origin.toLowerCase();
              }
              if (
                parsed.protocol === 'tauri:'
                && parsed.host
                && (parsed.pathname === '' || parsed.pathname === '/')
                && !parsed.search
                && !parsed.hash
              ) {
                return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
              }
            } catch {
              // Non-URL / non-special origin string falls through to trimmed case-preserving normalization.
            }
            const cleaned = trimmed.replace(/\/+$/, '');
            if (!cleaned || cleaned.toLowerCase() === 'null') return null;
            return cleaned;
          };
          let effectiveExpectedOrigin: string | readonly string[];
          if (policy) {
            const normalizedAllowed = policy.expectedOrigins
              .map((o) => normalizeWebAuthnOrigin(o))
              .filter((o): o is string => o !== null);
            if (p.expectedOrigin !== undefined) {
              const normalizedSupplied = normalizeWebAuthnOrigin(validateHttpBaseUrl(p.expectedOrigin));
              if (!normalizedSupplied || !normalizedAllowed.includes(normalizedSupplied)) {
                throw new Error(`A passkey can't be added at ${normalizedSupplied ?? p.expectedOrigin}. Open GoodVibes at ${normalizedAllowed.join(' or ')} for that.`);
              }
              effectiveExpectedOrigin = normalizedSupplied;
            } else {
              effectiveExpectedOrigin = normalizedAllowed;
            }
          } else {
            if (!p.expectedOrigin) {
              throw new Error('expectedOrigin is required when daemon WebAuthn policy is not configured');
            }
            const normalizedSupplied = normalizeWebAuthnOrigin(validateHttpBaseUrl(p.expectedOrigin));
            if (!normalizedSupplied) {
              throw new Error('expectedOrigin must be a valid non-opaque origin');
            }
            effectiveExpectedOrigin = normalizedSupplied;
          }
          return svc.stepUp.completeRegistration({
            challenge: p.challenge,
            expectedOrigin: effectiveExpectedOrigin,
            registration: {
              clientDataJSONBase64Url: p.clientDataJSONBase64Url,
              ...(p.attestationObjectBase64Url ? { attestationObjectBase64Url: p.attestationObjectBase64Url } : {}),
              ...(p.authenticatorDataBase64Url ? { authenticatorDataBase64Url: p.authenticatorDataBase64Url } : {}),
            },
            ...(isNonOwner && callerDeviceId ? { callerPrincipalId: callerDeviceId, callerIsNonOwner: true } : {}),
            requireUserVerification: isNonOwner ? true : (p.requireUserVerification ?? true),
            viaRelay: options?.isRelayedCaller?.() ?? false,
          });
        },
      });
      ctx.registerRpc({
        method: 'stepup.credentials.register',
        riskClass: 'admin',
        description: 'Register a WebAuthn passkey credential (ES256/EdDSA/RS256) for relayed mutation step-up (forbidden over relay)',
        inputSchema: z.object({
          credentialId: z.string().min(1),
          publicKeyCoseBase64Url: z.string().min(1),
          label: z.string().min(1),
          initialSignCount: z.number().int().min(0).optional(),
        }),
        handler: async (p) => {
          const svc = getService();
          const caller = assertNonContinuationCaller();
          if (caller && caller.kind !== 'owner') throw notAllowed(MAY_ONLY.onlyThere);
          return svc.stepUp.registerCredential({
            ...p,
            viaRelay: options?.isRelayedCaller?.() ?? false,
          });
        },
      });
      ctx.registerRpc({
        method: 'stepup.credentials.list',
        riskClass: 'admin',
        description: 'List registered WebAuthn step-up passkeys. A paired device gets its own, and `hasOwnerPasskey` says whether there is one that counts for every device',
        inputSchema: z.object({ includeRevoked: z.boolean().optional() }).optional(),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          const { stepUp } = getService();
          return {
            credentials: stepUp.listCredentials(
              p?.includeRevoked ?? false,
              caller && caller.kind !== 'owner' ? { deviceId: requireCallerDeviceId(caller) } : undefined,
            ),
            hasOwnerPasskey: stepUp.hasOwnerPasskey(),
          };
        },
      });
      ctx.registerRpc({
        method: 'stepup.credentials.remove',
        riskClass: 'admin',
        description: 'Revoke a WebAuthn step-up passkey credential',
        inputSchema: z.object({ credentialId: z.string().min(1) }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          if (caller && caller.kind !== 'owner') {
            const callerDeviceId = requireCallerDeviceId(caller);
            return {
              removed: getService().stepUp.removeCredential(p.credentialId, { callerDeviceId }),
            };
          }
          return { removed: getService().stepUp.removeCredential(p.credentialId) };
        },
      });
      ctx.registerRpc({
        method: 'stepup.challenge.mint',
        riskClass: 'read',
        description: 'Mint a short-lived single-use request-bound WebAuthn step-up challenge',
        inputSchema: z.object({
          method: z.string().min(1),
          path: z.string().min(1),
          principalId: z.string().min(1).optional(),
          sessionId: z.string().optional(),
          rendezvousId: z.string().optional(),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          let effectivePrincipalId: string;
          if (caller) {
            if (caller.kind === 'owner') {
              effectivePrincipalId = p.principalId?.trim() || 'owner';
            } else {
              effectivePrincipalId = requireCallerDeviceId(caller);
            }
          } else {
            effectivePrincipalId = p.principalId?.trim() || 'owner';
          }
          const liveRid = options?.getRelayReachabilitySnapshot?.()?.rendezvousId ?? undefined;
          const isRelayed = options?.isRelayedCaller?.() ?? false;
          const effectiveRendezvousId = p.rendezvousId?.trim() || (isRelayed ? liveRid : undefined);
          const policy = options?.resolveWebAuthnPolicy?.();
          return getService().stepUp.mintChallenge(
            {
              method: p.method,
              path: p.path,
              principalId: effectivePrincipalId,
              ...(p.sessionId ? { sessionId: p.sessionId } : {}),
              ...(effectiveRendezvousId ? { rendezvousId: effectiveRendezvousId } : {}),
            },
            p.ttlMs,
            {
              ...(policy?.rpId ? { rpId: policy.rpId } : {}),
              includeAllowCredentialIds: true,
              includeOwnerCredentials: !caller || caller.kind === 'owner',
            },
          );
        },
      });
      ctx.registerRpc({
        method: 'stepup.requirement.admit',
        riskClass: 'admin',
        description: 'Check lockout guard before enabling relay step-up requirement for mutations',
        inputSchema: z.object({ enable: z.boolean() }),
        handler: async (p) => getService().stepUp.admitStepUpRequirement(p.enable),
      });
      ctx.registerRpc({
        method: 'pairing.handoff.create',
        riskClass: 'admin',
        description: 'Create a multi-offer `#pair=` pairing handoff (notifications/VAPID, E2EE relay, passkey)',
        inputSchema: z.object({
          baseUrl: HttpBaseUrlSchema,
          offers: z.array(z.enum(['notifications', 'relay', 'passkey'])).optional(),
          relayUrl: z.string().url().optional(),
          label: z.string().optional(),
          scopes: z.array(z.string().min(1)).optional(),
          ttlMs: z.number().int().positive().optional(),
          attemptId: z.string().optional(),
          mintedBy: z.string().optional(),
          includeQr: z.boolean().optional(),
        }),
        handler: async (p) => {
          const caller = assertNonContinuationCaller();
          const mintedBy = resolvePairingMintedBy(p.mintedBy);
          const effectiveScopes = resolvePairingScopesForCaller(p.scopes, DEFAULT_PAIRING_SCOPES);
          let effectiveOffers = p.offers;
          if (caller && caller.kind !== 'owner') {
            if (p.offers?.includes('passkey')) throw notAllowed('A passkey can only be offered from the computer GoodVibes runs on.');
            if (!p.offers || p.offers.length === 0) {
              effectiveOffers = ['notifications'];
            }
          }
          return getService().createPairingHandoff({
            ...p,
            ...(effectiveScopes !== undefined ? { scopes: effectiveScopes } : {}),
            ...(effectiveOffers !== undefined ? { offers: effectiveOffers } : {}),
            mintedBy,
          });
        },
      });
      ctx.registerRpc({
        method: 'pairing.handoff.complete',
        riskClass: 'admin',
        description: 'Complete a one-pass multi-offer pairing handoff (forbids passkey registration over relay)',
        inputSchema: z.object({
          code: z.string().min(1),
          deviceName: z.string().min(1),
          principalId: z.string().min(1),
          passkey: z.object({
            credentialId: z.string().min(1),
            publicKeyCoseBase64Url: z.string().min(1),
            label: z.string().optional(),
          }).optional(),
        }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          if (p.passkey !== undefined) {
            assertNonContinuationCaller();
            if (caller && caller.kind !== 'owner') throw notAllowed(MAY_ONLY.onlyThere);
          }
          return getService().completePairingHandoff({
            ...p,
            viaRelay: options?.isRelayedCaller?.() ?? false,
          });
        },
      });
      ctx.registerRpc({
        method: 'pairing.posture.get',
        riskClass: 'read',
        description: 'Evaluate origin/TLS posture for phone reachability, Web Push, and passkeys',
        inputSchema: z.object({ origin: z.string().min(1), viaRelay: z.boolean().optional() }),
        handler: async (p) => evaluateOriginPosture(p.origin, { viaRelay: p.viaRelay }),
      });
      ctx.registerRpc({
        method: 'pairing.guidedHttps',
        riskClass: 'admin',
        description: 'The ways to open GoodVibes over HTTPS (Tailscale, Cloudflare) or without it',
        inputSchema: z.object({
          port: z.number().int().min(1).max(65535).optional(),
          inspect: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          if (p?.inspect) {
            return inspectGuidedHttps({
              port: p.port,
              getExtraSecrets: options?.getExtraSecrets,
            });
          }
          return { options: detectGuidedHttpsOptions(undefined, p?.port) };
        },
      });
      ctx.registerRpc({
        method: 'pairing.stableHost',
        riskClass: 'read',
        description: 'Resolve the most stable reachable host from Tailscale, mDNS, and interface inputs',
        inputSchema: z.object({
          hostname: z.string().min(1),
          gatewayInterfaceIp: z.string().optional(),
          firstNonInternalIp: z.string().optional(),
          mdnsResolvesToThisHost: z.boolean().optional(),
          tailscale: z.object({ up: z.boolean(), magicDnsName: z.string().optional() }).optional(),
        }),
        handler: async (p) => resolveStableHost(p),
      });
      ctx.registerRpc({
        method: 'pairing.authority.snapshot',
        riskClass: 'admin',
        description: 'Export an integrity-hashed versioned pairing authority snapshot for cluster/companion sync',
        inputSchema: z.object({ includeTokenHashes: z.boolean().optional() }).optional(),
        handler: async (p) => {
          assertOwnerOnly();
          return getService().authority.exportSnapshot({ includeTokenHashes: p?.includeTokenHashes });
        },
      });
      ctx.registerRpc({
        method: 'pairing.authority.sync',
        riskClass: 'admin',
        description: 'Apply a pairing authority snapshot with monotonic revocation-wins propagation',
        inputSchema: z.object({
          version: z.literal(1),
          authorityId: z.string().min(1),
          revision: z.number().int().min(0),
          updatedAt: z.number().int(),
          devices: z.array(z.object({
            id: z.string().min(1),
            name: z.string(),
            principalId: z.string(),
            scopes: z.array(z.string()),
            tokenHash: z.string().optional(),
            mintedBy: z.string().optional(),
            createdAt: z.number().int(),
            revokedAt: z.number().int().optional(),
            revokedReason: z.string().optional(),
          })),
          revocations: z.array(z.object({
            deviceId: z.string().min(1),
            revokedAt: z.number().int(),
            reason: z.string(),
            cascadeFrom: z.string().optional(),
          })),
          relayCodeRevocations: z.array(z.object({
            id: z.string().min(1),
            deviceId: z.string().min(1),
            revokedAt: z.number().int(),
          })),
          digest: z.string().min(64),
          signature: z.string().min(64).optional(),
        }),
        handler: async (p) => {
          assertOwnerOnly();
          assertNonContinuationCaller();
          const res = getService().authority.applySnapshot(
            p as PairingAuthoritySnapshot,
            options?.trustedAuthorityIds !== undefined
              ? { trustedAuthorityIds: options.trustedAuthorityIds }
              : undefined,
          );
          if (res.relayCodesRevoked > 0 || res.revocationsPropagated.length > 0) {
            options?.onRelayCodeRevoked?.({});
          }
          return res;
        },
      });
      ctx.registerRpc({
        method: 'pairing.companion.mint',
        riskClass: 'admin',
        description: 'Mint a companion operator token for a peer surface',
        inputSchema: z.object({ surface: z.string().min(1), peerId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerOnly();
          assertNonContinuationCaller();
          return getService().companionTokens.mint(p);
        },
      });
      ctx.registerRpc({
        method: 'pairing.companion.rotate',
        riskClass: 'admin',
        description: 'Atomically rotate an active companion operator token',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerOnly();
          assertNonContinuationCaller();
          return getService().companionTokens.rotate(p.id);
        },
      });
      ctx.registerRpc({
        method: 'pairing.companion.revoke',
        riskClass: 'admin',
        description: 'Revoke a companion operator token',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerOnly();
          return { revoked: getService().companionTokens.revoke(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'pairing.companion.list',
        riskClass: 'admin',
        description: 'List companion operator tokens (metadata only)',
        inputSchema: z.object({ includeRevoked: z.boolean().optional() }).optional(),
        handler: async (p) => {
          assertOwnerOnly();
          return { tokens: getService().companionTokens.list(p?.includeRevoked ?? false) };
        },
      });
      ctx.registerRpc({
        method: 'pairing.continuation.mint',
        riskClass: 'write',
        description: 'Mint a short-lived single-use scope-narrowed native continuation handoff token',
        inputSchema: z.object({
          deviceId: z.string().min(1),
          principalId: z.string().min(1),
          targetSurface: z.string().min(1),
          sessionId: z.string().optional(),
          scopes: z.array(z.string().min(1)).optional(),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          const caller = assertDeviceAccess(p.deviceId);
          if (caller && caller.kind !== 'owner' && p.deviceId.trim() === 'local-owner') throw notAllowed(MAY_ONLY.onlyThere);
          if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
            throw notAllowed('This connection only lasts for a short time, so nothing can be passed on from it.');
          }
          return getService().continuations.mint({
            ...p,
            isOwnerCaller: caller ? caller.kind === 'owner' : true,
            ...(caller?.scopes !== undefined ? { callerScopes: caller.scopes } : {}),
            ...(caller?.credentialExpiresAt !== undefined ? { maxExpiresAt: caller.credentialExpiresAt } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'pairing.continuation.redeem',
        riskClass: 'write',
        description: 'Atomically redeem a single-use native continuation handoff token',
        inputSchema: z.object({ continuationToken: z.string().min(1) }),
        handler: async (p) => getService().continuations.redeem(p.continuationToken),
      });
    },
    dispose() {
      for (const { stop } of shared) stop();
      shared = [];
      unsubRevoked?.();
      unsubRevoked = null;
      unsubCompanionRevoked?.();
      unsubCompanionRevoked = null;
      unsubDevices?.();
      unsubDevices = null;
      service?.dispose();
      onServiceReady?.(null);
      service = null;
    },
  });
}
