import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { MAY_ONLY, notAllowed } from '@goodvibes/contracts';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { ToldRows } from './observable-rows.ts';

const MOD_STEPUP_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_stepup_credentials (
    credential_id TEXT PRIMARY KEY,
    public_key_cose TEXT NOT NULL,
    algorithm TEXT NOT NULL DEFAULT 'ES256',
    sign_count INTEGER NOT NULL DEFAULT 0,
    label TEXT NOT NULL,
    principal_id TEXT NOT NULL DEFAULT 'owner',
    device_id TEXT,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS mod_stepup_reg_offers (
    principal_id TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
`;

const MOD_STEPUP_V1_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_stepup_creds_principal ON mod_stepup_credentials(principal_id);
  CREATE INDEX IF NOT EXISTS idx_stepup_creds_device ON mod_stepup_credentials(device_id);
`;

const MOD_STEPUP_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_remote_access_stepup_v1_baseline',
    checksumSource: `${MOD_STEPUP_V1_DDL}\n-- additive-v1:principal_id,device_id\n${MOD_STEPUP_V1_INDEXES}`,
    up(db: Database): void {
      runStatements(db, MOD_STEPUP_V1_DDL);
      const credCols = db.query<{ name: string }, []>('PRAGMA table_info(mod_stepup_credentials)').all();
      if (!credCols.some((c) => c.name === 'principal_id')) {
        db.exec("ALTER TABLE mod_stepup_credentials ADD COLUMN principal_id TEXT NOT NULL DEFAULT 'owner';");
      }
      if (!credCols.some((c) => c.name === 'device_id')) {
        db.exec('ALTER TABLE mod_stepup_credentials ADD COLUMN device_id TEXT;');
      }
      runStatements(db, MOD_STEPUP_V1_INDEXES);
    },
  },
];
import { base64UrlDecode, base64UrlEncode } from './relay-crypto.ts';
import {
  decodeCosePublicKey,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  type WebAuthnAssertionInput,
  type WebAuthnKeyAlgorithm,
  type WebAuthnRefusalCode,
  type WebAuthnRegistrationInput,
} from './step-up-webauthn.ts';

/**
 * WebAuthn Step-Up Service, Registration Ceremony, Bound Single-Use Challenge Store,
 * Method/Scope Policy Evaluator & Lockout Guard.
 */

export const STEP_UP_ASSERTION_HEADER = 'x-goodvibes-stepup-assertion';
export const MAX_LIVE_STEP_UP_CHALLENGES = 256;
export const MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL = 16;
export const PASSKEY_REGISTRATION_OFFER_MS = 30 * 60_000;

/**
 * Thrown when the live step-up challenge store reaches either its per-principal or global cap.
 * Refuses new mints instead of evicting another principal's unexpired challenge (v3 parity).
 */
export class StepUpChallengeLimitError extends Error {
  readonly limit: number;

  constructor(limit: number = MAX_LIVE_STEP_UP_CHALLENGES) {
    super(`Your passkey was asked for ${limit} times and not used yet. Use it for one of them, or wait a few minutes.`);
    this.name = 'StepUpChallengeLimitError';
    this.limit = limit;
  }
}

export interface StepUpCredentialRecord {
  readonly credentialId: string;
  readonly publicKeyCoseBase64Url: string;
  readonly algorithm: WebAuthnKeyAlgorithm;
  readonly signCount: number;
  readonly label: string;
  readonly principalId: string;
  readonly deviceId?: string | undefined;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

function isOwnerPasskey(cred: Pick<StepUpCredentialRecord, 'principalId' | 'deviceId'>): boolean {
  return cred.deviceId === undefined && cred.principalId === 'owner';
}

function isCredentialAllowedForPrincipal(
  cred: Pick<StepUpCredentialRecord, 'principalId' | 'deviceId'>,
  targetPrincipalId: string,
): boolean {
  if (cred.deviceId !== undefined) {
    return cred.deviceId === targetPrincipalId || (cred.principalId === targetPrincipalId && cred.principalId !== 'owner');
  }
  return cred.principalId === targetPrincipalId || cred.principalId === 'owner';
}

export interface StepUpChallengeBinding {
  readonly method: string;
  readonly path: string;
  readonly principalId: string;
  readonly sessionId?: string | undefined;
  readonly rendezvousId?: string | undefined;
}

export interface StepUpChallengeRecord {
  readonly challengeId: string;
  readonly challenge: string;
  readonly binding: StepUpChallengeBinding;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
}

export interface StepUpRegistrationChallengeRecord {
  readonly challenge: string;
  readonly principalId: string;
  readonly rpId: string;
  readonly label: string;
  readonly offeredTo?: string | undefined;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export type StepUpNextAction = 'sign' | 'mint-again' | 're-sign' | 'register-locally';

export interface StepUpMethodFacts {
  readonly effect?: 'read' | 'write' | 'admin' | 'exec' | 'network' | 'mutation' | undefined;
  readonly riskClass?: 'read' | 'write' | 'admin' | 'exec' | 'network' | undefined;
  readonly scopes?: readonly string[] | undefined;
}

export interface StepUpPolicyDecision {
  readonly allowed: boolean;
  readonly required: boolean;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: StepUpNextAction | undefined;
  readonly next?: readonly string[] | undefined;
  readonly reason: string;
}

const NON_MUTATING_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isMutatingMethod(httpMethod: string): boolean {
  return !NON_MUTATING_HTTP_METHODS.has(httpMethod.trim().toUpperCase());
}

/**
 * Determine whether an RPC/HTTP call changes state and therefore requires fresh WebAuthn step-up
 * when arriving over a relay tunnel:
 * - Explicit `effect` / `riskClass` wins (`'read'` -> false; anything else -> true)
 * - Otherwise scopes: pure `read:*` scopes -> false; any non-`read:` scope -> true
 * - Otherwise HTTP verb (`GET`/`HEAD`/`OPTIONS` -> false; `POST`/`PUT`/`PATCH`/`DELETE` -> true)
 */
export function callNeedsStepUp(method: StepUpMethodFacts | null | undefined, httpMethod: string): boolean {
  if (method?.effect !== undefined) return method.effect !== 'read';
  if (method?.riskClass !== undefined) return method.riskClass !== 'read';
  if (method?.scopes && method.scopes.length > 0) {
    return method.scopes.some((s) => !s.startsWith('read:') && s !== 'session:read');
  }
  return isMutatingMethod(httpMethod);
}

export function encodeStepUpAssertionHeader(assertion: WebAuthnAssertionInput): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(assertion)));
}

export function parseStepUpAssertionHeader(rawHeader: string): WebAuthnAssertionInput | null {
  try {
    const bytes = base64UrlDecode(rawHeader.trim());
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Partial<WebAuthnAssertionInput>;
    if (
      typeof obj.credentialId !== 'string'
      || typeof obj.clientDataJSONBase64Url !== 'string'
      || typeof obj.authenticatorDataBase64Url !== 'string'
      || typeof obj.signatureBase64Url !== 'string'
    ) {
      return null;
    }
    return {
      credentialId: obj.credentialId,
      clientDataJSONBase64Url: obj.clientDataJSONBase64Url,
      authenticatorDataBase64Url: obj.authenticatorDataBase64Url,
      signatureBase64Url: obj.signatureBase64Url,
    };
  } catch {
    return null;
  }
}

export type StepUpRefusalCode =
  | WebAuthnRefusalCode
  | 'missing-assertion'
  | 'challenge-expired'
  | 'binding-mismatch'
  | 'unknown-credential'
  | 'no-credentials-registered';

export function mapRefusalToNextAction(code: StepUpRefusalCode): StepUpNextAction {
  if (code === 'no-credentials-registered') return 'register-locally';
  if (code === 'missing-assertion') return 'sign';
  if (code === 'challenge-expired' || code === 'challenge-mismatch' || code === 'binding-mismatch') return 'mint-again';
  return 're-sign';
}

const NEXT_ACTION_GUIDANCE: Readonly<Record<StepUpNextAction, string>> = {
  sign: 'Mint a challenge for this call (stepup.challenge.mint with its method and path), sign it with a registered passkey, and retry with the x-goodvibes-stepup-assertion header.',
  'mint-again': 'Mint a fresh challenge for exactly this call (stepup.challenge.mint), sign it, and retry.',
  're-sign': 'Sign the challenge again with a passkey registered on this daemon from an allowed origin with user verification.',
  'register-locally': 'Register a passkey while connected directly to the daemon (same network), then retry.',
};

export const PASSKEY_NOT_OVER_RELAY = 'A passkey can\'t be added over a relay. Add it on the computer GoodVibes runs on, or from its own network.';
const PASSKEY_BEGUN_ELSEWHERE = 'This passkey was begun on another device. Add it from the start here.';
const PASSKEY_UNKNOWN = 'That passkey isn\'t one you have added to GoodVibes, or it was removed.';
const UNREADABLE = 'what the browser sent for it can\'t be read';
const BEHIND = 'GoodVibes knows of a later use of it than the passkey does, so there may be a copy of it. Remove it and add a new one';
const OTHER_ADDRESS = 'it is for another address than the one GoodVibes is opened at';
const WHY_PASSKEY_REFUSED: Partial<Record<StepUpRefusalCode, string>> = {
  'challenge-mismatch': 'it was meant for something else. Use it once more',
  'invalid-signature': 'it isn\'t the one you have added to GoodVibes',
  'origin-mismatch': OTHER_ADDRESS,
  'rp-id-hash-mismatch': OTHER_ADDRESS,
  'sign-count-regression': BEHIND,
  'unsupported-key-algorithm': 'GoodVibes doesn\'t know its kind of key',
  'user-not-present': 'nobody has touched or confirmed it',
  'user-not-verified': 'it has to make sure that it is you, with a fingerprint, your face or a PIN, and it didn\'t',
};
const whyRefused = (code: StepUpRefusalCode | undefined): string => (code && WHY_PASSKEY_REFUSED[code]) ?? UNREADABLE;
const notAccepted = (why: string): string => `Your passkey was not accepted: ${why}.`;

export function describeStepUpRefusal(code: StepUpRefusalCode): {
  readonly nextAction: StepUpNextAction;
  readonly next: readonly string[];
} {
  const nextAction = mapRefusalToNextAction(code);
  return { nextAction, next: [NEXT_ACTION_GUIDANCE[nextAction]] };
}

export class StepUpService {
  private readonly challenges = new Map<string, StepUpChallengeRecord>();
  private readonly registrationChallenges = new Map<string, StepUpRegistrationChallengeRecord>();
  /** Tells when a passkey was made, removed, or ended with its device. */
  readonly passkeyChanges: ToldRows;

  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly isStepUpRequired?: (() => boolean) | undefined,
  ) {
    runSchemaMigrations(this.db, 'mod-remote-access-stepup', MOD_STEPUP_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    this.passkeyChanges = new ToldRows(this.db, 'mod_stepup_credentials');
  }

  dispose(): void {
    this.challenges.clear();
    this.registrationChallenges.clear();
  }

  /** Whether there is one that counts for every device. One made on a paired device counts only there. */
  hasOwnerPasskey(): boolean {
    return this.listCredentials(false).some((c) => isOwnerPasskey(c));
  }

  /**
   * Lockout guard: NEVER allow turning `requireStepUpForMutations` ON when zero active passkeys exist.
   */
  admitStepUpRequirement(enable: boolean): { readonly admitted: boolean; readonly activeCredentials: number; readonly reason: string } {
    const passkeys = this.listCredentials(false);
    const activeOwnerCreds = passkeys.filter((c) => isOwnerPasskey(c)).length;
    if (enable && activeOwnerCreds === 0) {
      return {
        admitted: false,
        activeCredentials: 0,
        reason: passkeys.length === 0
          ? 'Add a passkey first. Without one, nothing could be changed from your other devices any more.'
          : 'First add a passkey on the computer GoodVibes runs on. One made on a paired device only confirms what is changed from that device, so nothing could be changed from your other ones any more.',
      };
    }
    return {
      admitted: true,
      activeCredentials: activeOwnerCreds,
      reason: enable ? 'What you change from your other devices needs a passkey now.' : 'What you change from your other devices needs no passkey any more.',
    };
  }

  createRegistrationOffer(principalId: string, ttlMs = PASSKEY_REGISTRATION_OFFER_MS): { readonly principalId: string; readonly expiresAt: number } {
    const expiresAt = this.nowFn() + Math.max(60_000, Math.min(ttlMs, PASSKEY_REGISTRATION_OFFER_MS));
    this.db.query(
      'INSERT OR REPLACE INTO mod_stepup_reg_offers (principal_id, expires_at) VALUES (?, ?)',
    ).run(principalId.trim(), expiresAt);
    return { principalId: principalId.trim(), expiresAt };
  }

  hasValidRegistrationOffer(principalId: string): boolean {
    const clean = principalId.trim();
    if (!clean) return false;
    const row = this.db.query<{ expires_at: number }, [string]>(
      'SELECT expires_at FROM mod_stepup_reg_offers WHERE principal_id = ?',
    ).get(clean);
    return Boolean(row && row.expires_at > this.nowFn());
  }

  consumeRegistrationOffer(principalId: string): boolean {
    const clean = principalId.trim();
    if (!clean) return false;
    const now = this.nowFn();
    this.db.query('DELETE FROM mod_stepup_reg_offers WHERE expires_at <= ?').run(now);
    return this.db.query(
      'DELETE FROM mod_stepup_reg_offers WHERE principal_id = ? AND expires_at > ?',
    ).run(clean, now).changes > 0;
  }

  revokeRegistrationOffer(principalId: string): boolean {
    const clean = principalId.trim();
    if (!clean) return false;
    return this.db.query('DELETE FROM mod_stepup_reg_offers WHERE principal_id = ?').run(clean).changes > 0;
  }

  /**
   * Begin a real WebAuthn registration ceremony (`webauthn.create`), issuing a single-use challenge.
   * Always refused over a relay tunnel.
   */
  mintRegistrationChallenge(input: {
    readonly principalId: string;
    readonly rpId: string;
    readonly label: string;
    readonly offeredTo?: string | undefined;
    readonly viaRelay?: boolean | undefined;
    readonly ttlMs?: number | undefined;
  }): StepUpRegistrationChallengeRecord {
    if (input.viaRelay) {
      throw new Error(PASSKEY_NOT_OVER_RELAY);
    }
    const offeredTo = input.offeredTo?.trim();
    if (input.offeredTo !== undefined) {
      if (!offeredTo || !this.hasValidRegistrationOffer(offeredTo)) {
        throw notAllowed(MAY_ONLY.noPasskeyOffer);
      }
    }
    const now = this.nowFn();
    for (const [k, rec] of this.registrationChallenges.entries()) {
      if (rec.expiresAt <= now) this.registrationChallenges.delete(k);
    }
    const principalId = input.principalId.trim() || 'owner';
    let owned = 0;
    for (const rec of this.registrationChallenges.values()) {
      if (rec.principalId === principalId) owned += 1;
    }
    if (owned >= MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL) {
      throw new StepUpChallengeLimitError(MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL);
    }
    if (this.registrationChallenges.size >= MAX_LIVE_STEP_UP_CHALLENGES) {
      throw new StepUpChallengeLimitError(MAX_LIVE_STEP_UP_CHALLENGES);
    }
    const challenge = base64UrlEncode(randomBytes(32));
    const ttl = Math.max(15_000, Math.min(input.ttlMs ?? 120_000, 300_000));
    const rec: StepUpRegistrationChallengeRecord = {
      challenge,
      principalId,
      rpId: input.rpId.trim(),
      label: input.label.trim() || 'Passkey',
      ...(offeredTo ? { offeredTo } : {}),
      issuedAt: now,
      expiresAt: now + ttl,
    };
    this.registrationChallenges.set(challenge, rec);
    return rec;
  }

  /**
   * Complete a WebAuthn registration ceremony (`webauthn.create`), verifying the attestationObject/authData,
   * extracting the embedded COSE public key, and persisting the credential locally.
   */
  completeRegistration(input: {
    readonly challenge: string;
    readonly registration: WebAuthnRegistrationInput;
    readonly expectedOrigin: string | readonly string[];
    readonly callerPrincipalId?: string | undefined;
    readonly callerIsNonOwner?: boolean | undefined;
    readonly viaRelay?: boolean | undefined;
    readonly requireUserVerification?: boolean | undefined;
  }): StepUpCredentialRecord {
    if (input.viaRelay) {
      throw new Error(PASSKEY_NOT_OVER_RELAY);
    }
    const now = this.nowFn();
    const pending = this.registrationChallenges.get(input.challenge.trim());
    if (!pending || pending.expiresAt <= now) {
      this.registrationChallenges.delete(input.challenge.trim());
      throw new Error('That took too long. Add the passkey once more.');
    }
    const callerPrincipal = input.callerPrincipalId?.trim() || undefined;
    if (pending.offeredTo !== undefined) {
      if (callerPrincipal !== pending.offeredTo) throw notAllowed(PASSKEY_BEGUN_ELSEWHERE);
      if (!this.hasValidRegistrationOffer(pending.offeredTo)) {
        this.registrationChallenges.delete(pending.challenge);
        throw notAllowed(MAY_ONLY.noPasskeyOffer);
      }
    } else if (input.callerIsNonOwner || (callerPrincipal !== undefined && callerPrincipal !== pending.principalId)) {
      throw notAllowed(PASSKEY_BEGUN_ELSEWHERE);
    }
    // Single-use consume before verification
    this.registrationChallenges.delete(pending.challenge);

    const verified = verifyWebAuthnRegistration({
      registration: input.registration,
      expectedChallengeBase64Url: pending.challenge,
      expectedOrigin: input.expectedOrigin,
      expectedRpId: pending.rpId,
      requireUserVerification: input.requireUserVerification,
    });
    if (!verified.ok || !verified.credentialId || !verified.publicKeyCoseBase64Url) {
      throw new Error(`The passkey was not added: ${whyRefused(verified.refusalCode)}.`);
    }
    return this.registerCredential({
      credentialId: verified.credentialId,
      publicKeyCoseBase64Url: verified.publicKeyCoseBase64Url,
      label: pending.label,
      initialSignCount: verified.signCount ?? 0,
      principalId: pending.offeredTo ?? pending.principalId,
      ...(pending.offeredTo !== undefined ? { offeredTo: pending.offeredTo, deviceId: pending.offeredTo } : {}),
      viaRelay: false,
    });
  }

  registerCredential(input: {
    readonly credentialId: string;
    readonly publicKeyCoseBase64Url: string;
    readonly label: string;
    readonly initialSignCount?: number | undefined;
    readonly principalId?: string | undefined;
    readonly deviceId?: string | undefined;
    readonly offeredTo?: string | undefined;
    readonly viaRelay?: boolean | undefined;
  }): StepUpCredentialRecord {
    // Hard security invariant: passkey registration is ALWAYS forbidden over relay
    if (input.viaRelay) {
      throw new Error(PASSKEY_NOT_OVER_RELAY);
    }
    const decoded = decodeCosePublicKey(base64UrlDecode(input.publicKeyCoseBase64Url));
    if (!decoded.ok) {
      throw new Error(`The passkey was not added: ${whyRefused(decoded.code)}.`);
    }
    const credentialId = input.credentialId.trim();
    if (!credentialId) throw new Error('credentialId cannot be empty');
    const label = input.label.trim() || 'Passkey';
    const signCount = Math.max(0, Math.floor(input.initialSignCount ?? 0));
    const algorithm = decoded.key.algorithm;
    const offeredTo = input.offeredTo?.trim();
    const explicitDeviceId = input.deviceId?.trim() || undefined;
    const effectiveDeviceId = offeredTo !== undefined ? (offeredTo || undefined) : explicitDeviceId;
    const effectivePrincipalId = effectiveDeviceId !== undefined
      ? effectiveDeviceId
      : (input.principalId?.trim() || 'owner');
    const made = this.db.transaction((): StepUpCredentialRecord => {
      if (input.offeredTo !== undefined) {
        if (!offeredTo || !this.consumeRegistrationOffer(offeredTo)) {
          throw notAllowed(MAY_ONLY.noPasskeyOffer);
        }
      }
      const existing = this.db.query<{ revoked_at: number | null }, [string]>(
        'SELECT revoked_at FROM mod_stepup_credentials WHERE credential_id = ?',
      ).get(credentialId);
      if (existing) {
        throw new Error(
          existing.revoked_at !== null
            ? 'This passkey was removed from GoodVibes. Make a new one.'
            : 'GoodVibes has this passkey already.',
        );
      }
      const now = this.nowFn();
      this.db.query(
        'INSERT INTO mod_stepup_credentials (credential_id, public_key_cose, algorithm, sign_count, label, principal_id, device_id, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      ).run(
        credentialId,
        input.publicKeyCoseBase64Url.trim(),
        algorithm,
        signCount,
        label,
        effectivePrincipalId,
        effectiveDeviceId ?? null,
        now,
      );
      return {
        credentialId,
        publicKeyCoseBase64Url: input.publicKeyCoseBase64Url.trim(),
        algorithm,
        signCount,
        label,
        principalId: effectivePrincipalId,
        ...(effectiveDeviceId !== undefined ? { deviceId: effectiveDeviceId } : {}),
        createdAt: now,
      };
    })();
    this.passkeyChanges.look();
    return made;
  }

  listCredentials(
    includeRevoked = false,
    filter?: { readonly principalId?: string | undefined; readonly deviceId?: string | undefined },
  ): StepUpCredentialRecord[] {
    const rows = this.db.query<
      {
        credential_id: string;
        public_key_cose: string;
        algorithm: string;
        sign_count: number;
        label: string;
        principal_id: string;
        device_id: string | null;
        created_at: number;
        revoked_at: number | null;
      },
      []
    >(includeRevoked
      ? 'SELECT credential_id, public_key_cose, algorithm, sign_count, label, principal_id, device_id, created_at, revoked_at FROM mod_stepup_credentials ORDER BY created_at DESC'
      : 'SELECT credential_id, public_key_cose, algorithm, sign_count, label, principal_id, device_id, created_at, revoked_at FROM mod_stepup_credentials WHERE revoked_at IS NULL ORDER BY created_at DESC').all();
    const mapped: StepUpCredentialRecord[] = rows.map((r) => ({
      credentialId: r.credential_id,
      publicKeyCoseBase64Url: r.public_key_cose,
      algorithm: (r.algorithm === 'EdDSA' || r.algorithm === 'RS256' ? r.algorithm : 'ES256') as WebAuthnKeyAlgorithm,
      signCount: r.sign_count,
      label: r.label,
      principalId: r.principal_id || 'owner',
      ...(r.device_id !== null ? { deviceId: r.device_id } : {}),
      createdAt: r.created_at,
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
    if (!filter?.principalId && !filter?.deviceId) return mapped;
    return mapped.filter((c) => {
      if (filter.deviceId !== undefined) {
        return c.deviceId === filter.deviceId || c.principalId === filter.deviceId;
      }
      if (filter.principalId !== undefined) {
        return c.principalId === filter.principalId || c.deviceId === filter.principalId;
      }
      return true;
    });
  }

  /**
   * Cascade-revoke all passkeys, registration offers, and pending in-memory challenges
   * owned by a revoked paired device. Bypasses the owner lockout guard because revoking
   * a compromised device must always succeed immediately.
   */
  revokeCredentialsForDevice(deviceId: string, revokedAt = this.nowFn()): number {
    const clean = deviceId.trim();
    if (!clean || clean === 'owner') return 0;
    this.revokeRegistrationOffer(clean);
    for (const [k, rec] of this.challenges.entries()) {
      if (rec.binding.principalId === clean) this.challenges.delete(k);
    }
    for (const [k, rec] of this.registrationChallenges.entries()) {
      if (rec.principalId === clean || rec.offeredTo === clean) {
        this.registrationChallenges.delete(k);
      }
    }
    const { changes } = this.db.query(
      'UPDATE mod_stepup_credentials SET revoked_at = ? WHERE (device_id = ? OR principal_id = ?) AND revoked_at IS NULL',
    ).run(revokedAt, clean, clean);
    this.passkeyChanges.look();
    return changes;
  }

  removeCredential(
    credentialId: string,
    options?: {
      readonly requireStepUp?: boolean | undefined;
      readonly callerDeviceId?: string | undefined;
    },
  ): boolean {
    const stepUpOn = options?.requireStepUp ?? (this.isStepUpRequired?.() === true);
    const isRemoved = this.db.transaction(() => {
      const target = this.db.query<{ credential_id: string; principal_id: string; device_id: string | null }, [string]>(
        'SELECT credential_id, principal_id, device_id FROM mod_stepup_credentials WHERE credential_id = ? AND revoked_at IS NULL',
      ).get(credentialId);
      if (!target) return false;
      if (options?.callerDeviceId !== undefined) {
        if (
          options.callerDeviceId === 'owner'
          || (target.device_id !== options.callerDeviceId && target.principal_id !== options.callerDeviceId)
        ) {
          throw notAllowed('On a paired device only its own passkeys can be removed.');
        }
      }
      if (stepUpOn && target.device_id === null && target.principal_id === 'owner') {
        const activeOwnerCount = this.db.query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM mod_stepup_credentials WHERE revoked_at IS NULL AND device_id IS NULL AND principal_id = 'owner'",
        ).get()?.c ?? 0;
        if (activeOwnerCount <= 1) {
          throw new Error(
            'This is your last active passkey, and what you change from your other devices needs one. Add another, or switch that off first.',
          );
        }
      }
      return this.db.query('UPDATE mod_stepup_credentials SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL')
        .run(this.nowFn(), credentialId).changes > 0;
    })();
    this.passkeyChanges.look();
    return isRemoved;
  }

  private pruneChallenges(now: number): void {
    for (const [k, rec] of this.challenges.entries()) {
      if (rec.expiresAt <= now) this.challenges.delete(k);
    }
  }

  mintChallenge(
    binding: StepUpChallengeBinding,
    ttlMs = 120_000,
    options?: {
      readonly rpId?: string | undefined;
      readonly includeAllowCredentialIds?: boolean | undefined;
      readonly includeOwnerCredentials?: boolean | undefined;
    },
  ): StepUpChallengeRecord {
    const now = this.nowFn();
    this.pruneChallenges(now);
    const clampedTtl = Math.max(5_000, Math.min(ttlMs, 300_000));

    // Refuse once per-principal or global cap is full (never evict another principal's unexpired challenge)
    let owned = 0;
    for (const c of this.challenges.values()) {
      if (c.binding.principalId === binding.principalId) owned += 1;
    }
    if (owned >= MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL) {
      throw new StepUpChallengeLimitError(MAX_LIVE_STEP_UP_CHALLENGES_PER_PRINCIPAL);
    }
    if (this.challenges.size >= MAX_LIVE_STEP_UP_CHALLENGES) {
      throw new StepUpChallengeLimitError(MAX_LIVE_STEP_UP_CHALLENGES);
    }

    const challenge = base64UrlEncode(randomBytes(32));
    const allowCredentialIds = options?.includeAllowCredentialIds === false
      ? undefined
      : this.listCredentials(false)
          .filter((c) => {
            if (options?.includeOwnerCredentials) {
              return isCredentialAllowedForPrincipal(c, binding.principalId);
            }
            if (c.deviceId !== undefined) {
              return c.deviceId === binding.principalId || (c.principalId === binding.principalId && c.principalId !== 'owner');
            }
            return c.principalId === binding.principalId;
          })
          .map((c) => c.credentialId);
    const rpId = options?.rpId?.trim() || undefined;
    const rec: StepUpChallengeRecord = {
      challengeId: challenge,
      challenge,
      binding: {
        method: binding.method.trim().toUpperCase(),
        path: binding.path,
        principalId: binding.principalId,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
        ...(binding.rendezvousId ? { rendezvousId: binding.rendezvousId } : {}),
      },
      issuedAt: now,
      expiresAt: now + clampedTtl,
      ...(rpId ? { rpId } : {}),
      ...(allowCredentialIds && allowCredentialIds.length > 0 ? { allowCredentialIds } : {}),
    };
    this.challenges.set(challenge, rec);
    return rec;
  }

  /**
   * Evaluate WebAuthn step-up policy for a request:
   * - Bites when `(viaRelay || remoteTransport) && isMutating && requireStepUp` (where `mutating` can be provided directly
   *   or derived from `methodFacts` + `binding.method` via `callNeedsStepUp`).
   * - Single-use consumes the bound challenge and persists the updated `signCount` on success.
   */
  async evaluateStepUp(params: {
    readonly viaRelay: boolean;
    readonly remoteTransport?: boolean | undefined;
    readonly mutating?: boolean | undefined;
    readonly methodFacts?: StepUpMethodFacts | null | undefined;
    readonly requireStepUp: boolean;
    readonly binding: StepUpChallengeBinding;
    readonly expectedOrigin: string | readonly string[];
    readonly expectedRpId: string;
    readonly assertionHeader?: string | undefined;
    readonly requireUserVerification?: boolean | undefined;
  }): Promise<StepUpPolicyDecision> {
    const needsStepUp = params.mutating !== undefined
      ? params.mutating
      : callNeedsStepUp(params.methodFacts, params.binding.method);

    const transportRequiresStepUp = params.viaRelay || params.remoteTransport === true;
    if (!transportRequiresStepUp || !needsStepUp || !params.requireStepUp) {
      return { allowed: true, required: false, reason: 'Step-up not required for this request.' };
    }

    const activeCreds = this.listCredentials(false).filter((c) =>
      isCredentialAllowedForPrincipal(c, params.binding.principalId),
    );
    if (activeCreds.length === 0) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'no-credentials-registered',
        ...describeStepUpRefusal('no-credentials-registered'),
        reason: 'On a computer other than the one GoodVibes runs on, this needs a passkey, and there is none yet. Add one in the web app on the computer it runs on, in Places, Remote Access.',
      };
    }

    if (!params.assertionHeader?.trim()) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'missing-assertion',
        ...describeStepUpRefusal('missing-assertion'),
        // For the terminal app and the command line, which can't use one. The web app asks for it.
        reason: 'On a computer other than the one GoodVibes runs on, this needs your passkey, and only the web app can use it.',
      };
    }

    const assertion = parseStepUpAssertionHeader(params.assertionHeader);
    if (!assertion) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'malformed-client-data',
        ...describeStepUpRefusal('malformed-client-data'),
        reason: notAccepted(UNREADABLE),
      };
    }

    const cred = activeCreds.find((c) => c.credentialId === assertion.credentialId);
    if (!cred) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'unknown-credential',
        ...describeStepUpRefusal('unknown-credential'),
        reason: PASSKEY_UNKNOWN,
      };
    }

    // Extract challenge from clientDataJSON to look up & single-use consume the bound challenge
    let claimedChallenge = '';
    try {
      const cdRaw: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(assertion.clientDataJSONBase64Url)));
      if (!cdRaw || typeof cdRaw !== 'object' || Array.isArray(cdRaw)) {
        return {
          allowed: false,
          required: true,
          refusalCode: 'malformed-client-data',
          ...describeStepUpRefusal('malformed-client-data'),
          reason: notAccepted(UNREADABLE),
        };
      }
      const cd = cdRaw as { challenge?: unknown };
      if (typeof cd.challenge === 'string') claimedChallenge = cd.challenge;
    } catch {
      return {
        allowed: false,
        required: true,
        refusalCode: 'malformed-client-data',
        ...describeStepUpRefusal('malformed-client-data'),
        reason: notAccepted(UNREADABLE),
      };
    }

    const now = this.nowFn();
    this.pruneChallenges(now);
    const stored = this.challenges.get(claimedChallenge);
    if (!stored || stored.expiresAt <= now) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'challenge-expired',
        ...describeStepUpRefusal('challenge-expired'),
        reason: 'That took too long. Use your passkey once more.',
      };
    }

    // Verify exact request binding BEFORE consuming (fail closed if either side specifies sessionId or rendezvousId)
    if (
      stored.binding.method !== params.binding.method.trim().toUpperCase()
      || stored.binding.path !== params.binding.path
      || stored.binding.principalId !== params.binding.principalId
      || ((stored.binding.sessionId || params.binding.sessionId) && stored.binding.sessionId !== params.binding.sessionId)
      || ((stored.binding.rendezvousId || params.binding.rendezvousId) && stored.binding.rendezvousId !== params.binding.rendezvousId)
    ) {
      return {
        allowed: false,
        required: true,
        refusalCode: 'binding-mismatch',
        ...describeStepUpRefusal('binding-mismatch'),
        reason: 'Your passkey was used for something else than this. Use it once more.',
      };
    }

    // Single-use consumption (delete before crypto verify so concurrent replay cannot race)
    this.challenges.delete(claimedChallenge);

    const verified = await verifyWebAuthnAssertion({
      assertion,
      publicKeyCoseBase64Url: cred.publicKeyCoseBase64Url,
      expectedChallengeBase64Url: stored.challenge,
      expectedOrigin: params.expectedOrigin,
      expectedRpId: params.expectedRpId,
      previousSignCount: cred.signCount,
      requireUserVerification: params.requireUserVerification,
    });
    if (!verified.ok) {
      const code = verified.refusalCode ?? 'invalid-signature';
      return {
        allowed: false,
        required: true,
        refusalCode: code,
        ...describeStepUpRefusal(code),
        reason: notAccepted(whyRefused(code)),
      };
    }

    if (typeof verified.nextSignCount === 'number' && verified.nextSignCount > cred.signCount) {
      const updated = this.db.query(
        'UPDATE mod_stepup_credentials SET sign_count = ? WHERE credential_id = ? AND sign_count < ? AND revoked_at IS NULL',
      ).run(verified.nextSignCount, cred.credentialId, verified.nextSignCount);
      if (updated.changes === 0) {
        const current = this.db.query<{ revoked_at: number | null }, [string]>(
          'SELECT revoked_at FROM mod_stepup_credentials WHERE credential_id = ?',
        ).get(cred.credentialId);
        if (!current || current.revoked_at !== null) {
          return {
            allowed: false,
            required: true,
            refusalCode: 'unknown-credential',
            ...describeStepUpRefusal('unknown-credential'),
            reason: PASSKEY_UNKNOWN,
          };
        }
        return {
          allowed: false,
          required: true,
          refusalCode: 'sign-count-regression',
          ...describeStepUpRefusal('sign-count-regression'),
          reason: notAccepted(BEHIND),
        };
      }
    } else {
      // Synced passkeys (signCount === 0 -> 0) bypass the atomic UPDATE above; re-check revocation
      // and concurrent sign_count advance after async crypto verification.
      const current = this.db.query<{ sign_count: number; revoked_at: number | null }, [string]>(
        'SELECT sign_count, revoked_at FROM mod_stepup_credentials WHERE credential_id = ?',
      ).get(cred.credentialId);
      if (!current || current.revoked_at !== null) {
        return {
          allowed: false,
          required: true,
          refusalCode: 'unknown-credential',
          ...describeStepUpRefusal('unknown-credential'),
          reason: PASSKEY_UNKNOWN,
        };
      }
      if (current.sign_count > 0) {
        return {
          allowed: false,
          required: true,
          refusalCode: 'sign-count-regression',
          ...describeStepUpRefusal('sign-count-regression'),
          reason: notAccepted(BEHIND),
        };
      }
    }

    return { allowed: true, required: true, reason: 'WebAuthn step-up verified.' };
  }
}
