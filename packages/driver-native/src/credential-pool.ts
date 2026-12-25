import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactKnownValues } from '@goodvibes/redaction';
import { writeFileAtomic } from '@goodvibes/sandbox';
import { extractChatGptAccountId } from './cloud-auth.ts';

/**
 * Per-Provider Multi-Credential Rotation Pool:
 * - Stores slot secrets strictly in vault under `provider.pool.<providerId>.<slotId>`
 *   with `'daemon-needed'` scope (classified in `packages/policy/src/credential-scope.ts`,
 *   automatically excluded from `browser.secretFill` and included in `secretValuesProvider`).
 * - Maintains sticky per-session slot affinity to preserve provider prompt caches across turns.
 * - Instantly rotates to the next healthy slot on HTTP 429, 401, or 403 (placing the failed
 *   slot in exponential cooldown and invoking `onSlotRotated` so slot-bound Gemini context
 *   caches are invalidated immediately) PRIOR to falling back to `fallbackModels`.
 * - Exposes safe RPC-ready management methods (`listSlots`, `addSlot`, `removeSlot`,
 *   `rotateSlot`, `testSlot`) that NEVER return raw secrets.
 */

export const CREDENTIAL_POOL_SECRET_PREFIX = 'provider.pool.';
export const ROTATABLE_CREDENTIAL_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 401, 403]);

const VALID_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_URI_PREFIXES = ['goodvibes://secrets/goodvibes/', 'goodvibes://secrets/', 'secret://'] as const;

const DEFAULT_BASE_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_AUTH_COOLDOWN_MS = 15 * 60_000;

export type CredentialSlotHealth = 'healthy' | 'cooldown' | 'auth_failed' | 'disabled';

export interface CredentialPoolSecretStore {
  get(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
  delete(key: string): boolean | void;
  listKeys?(): readonly string[];
}

export interface CredentialPoolSlotMetadata {
  readonly providerId: string;
  readonly slotId: string;
  label: string;
  priority: number;
  enabled: boolean;
  readonly createdAt: number;
  lastUsedAt?: number | undefined;
  failureCount: number;
  consecutiveFailures: number;
  lastErrorStatus?: number | undefined;
  lastErrorSummary?: string | undefined;
  cooldownUntil?: number | undefined;
  health: CredentialSlotHealth;
}

export interface CredentialPoolSlotSummary {
  readonly providerId: string;
  readonly slotId: string;
  readonly label: string;
  readonly priority: number;
  readonly enabled: boolean;
  readonly health: CredentialSlotHealth;
  readonly hasSecret: boolean;
  readonly createdAt: number;
  readonly lastUsedAt?: number | undefined;
  readonly failureCount: number;
  readonly consecutiveFailures: number;
  readonly lastErrorStatus?: number | undefined;
  readonly lastErrorSummary?: string | undefined;
  readonly cooldownUntil?: number | undefined;
  readonly activeSessionsCount: number;
}

export interface ResolvedCredentialSlot {
  readonly providerId: string;
  readonly slotId: string;
  readonly secretKey: string;
  readonly secretValue: string;
  readonly label: string;
  readonly priority: number;
}

export interface CredentialRotationResult {
  readonly rotated: boolean;
  readonly providerId: string;
  readonly oldSlotId: string;
  readonly newSlot?: ResolvedCredentialSlot | undefined;
  readonly cooldownUntil?: number | undefined;
}

export interface CredentialSlotTestResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly slotId: string;
  readonly health: CredentialSlotHealth;
  readonly statusCode?: number | undefined;
  readonly detail: string;
}

export type SlotRotatedCallback = (
  sessionId: string,
  providerId: string,
  oldSlotId: string,
  newSlotId: string,
  oldSecretValue?: string,
) => void;

export interface CredentialPoolManagerOptions {
  readonly secretStore: CredentialPoolSecretStore;
  readonly metadataPath?: string | undefined;
  readonly baseCooldownMs?: number | undefined;
  readonly maxCooldownMs?: number | undefined;
  readonly authCooldownMs?: number | undefined;
  readonly onSlotRotated?: SlotRotatedCallback | undefined;
  readonly now?: (() => number) | undefined;
}

export function normalizePoolProviderId(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || UNSAFE_KEYS.has(normalized) || !VALID_PROVIDER_ID_RE.test(normalized)) {
    throw new Error(`Invalid credential pool providerId "${raw}": must match [a-z0-9][a-z0-9._-]{0,63}`);
  }
  return normalized;
}

export function normalizePoolSlotId(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!normalized || UNSAFE_KEYS.has(normalized) || !VALID_SLOT_ID_RE.test(normalized)) {
    throw new Error(`Invalid credential pool slotId "${raw}": must match [a-z0-9][a-z0-9_-]{0,63}`);
  }
  return normalized;
}

export function buildPoolSecretKey(providerId: string, slotId: string): string {
  return `${CREDENTIAL_POOL_SECRET_PREFIX}${normalizePoolProviderId(providerId)}.${normalizePoolSlotId(slotId)}`;
}

/**
 * Returns `true` for any vault key (or secret URI) belonging to `provider.pool.*`,
 * so `browser.secretFill` and generic autofill sinks exclude pool credentials unconditionally.
 */
export function isPoolSecretKey(rawKey: string): boolean {
  let stripped = rawKey.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const lower = stripped.toLowerCase();
    for (const prefix of SECRET_URI_PREFIXES) {
      if (lower.startsWith(prefix)) {
        stripped = stripped.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
  }
  return stripped.toLowerCase().startsWith(CREDENTIAL_POOL_SECRET_PREFIX);
}

/** Create a lightweight in-memory `CredentialPoolSecretStore` (useful for tests or ephemeral pools). */
export function createInMemoryPoolSecretStore(): CredentialPoolSecretStore & {
  readonly scopes: Map<string, 'daemon-needed' | 'surface-local'>;
} {
  const values = new Map<string, string>();
  const scopes = new Map<string, 'daemon-needed' | 'surface-local'>();
  return {
    scopes,
    get(key: string): string | undefined {
      return values.get(key);
    },
    set(key: string, value: string, scope: 'daemon-needed' | 'surface-local' = 'daemon-needed'): void {
      values.set(key, value);
      scopes.set(key, scope);
    },
    delete(key: string): boolean {
      scopes.delete(key);
      return values.delete(key);
    },
    listKeys(): readonly string[] {
      return [...values.keys()];
    },
  };
}

export class CredentialPoolManager {
  private readonly secretStore: CredentialPoolSecretStore;
  private readonly metadataPath?: string | undefined;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly authCooldownMs: number;
  private readonly now: () => number;
  private readonly rotationListeners = new Set<SlotRotatedCallback>();
  /** providerId -> Map<slotId, metadata> */
  private readonly slotsByProvider = new Map<string, Map<string, CredentialPoolSlotMetadata>>();
  /** sessionId -> Map<providerId, slotId> */
  private readonly sessionAffinity = new Map<string, Map<string, string>>();

  constructor(options: CredentialPoolManagerOptions) {
    this.secretStore = options.secretStore;
    this.metadataPath = options.metadataPath;
    this.baseCooldownMs = Math.max(100, options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS);
    this.maxCooldownMs = Math.max(this.baseCooldownMs, options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS);
    this.authCooldownMs = Math.max(100, options.authCooldownMs ?? DEFAULT_AUTH_COOLDOWN_MS);
    this.now = options.now ?? (() => Date.now());
    if (options.onSlotRotated) {
      this.rotationListeners.add(options.onSlotRotated);
    }
    this.loadMetadataFromDisk();
  }

  /** Subscribe an additional rotation listener (e.g., to invalidate slot-bound Gemini caches). */
  addRotationListener(listener: SlotRotatedCallback): () => void {
    this.rotationListeners.add(listener);
    return () => {
      this.rotationListeners.delete(listener);
    };
  }

  private emitSlotRotated(
    sessionId: string,
    providerId: string,
    oldSlotId: string,
    newSlotId: string,
    oldSecretValue?: string,
  ): void {
    for (const listener of this.rotationListeners) {
      try {
        listener(sessionId, providerId, oldSlotId, newSlotId, oldSecretValue);
      } catch {
        // Isolate observer errors so rotation completes cleanly
      }
    }
  }

  private loadMetadataFromDisk(): void {
    if (!this.metadataPath || !existsSync(this.metadataPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.metadataPath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const rec = raw as Record<string, unknown>;
      const list = Array.isArray(rec['slots']) ? rec['slots'] : [];
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const s = item as Record<string, unknown>;
        if (typeof s['providerId'] !== 'string' || typeof s['slotId'] !== 'string') continue;
        let providerId: string;
        let slotId: string;
        try {
          providerId = normalizePoolProviderId(s['providerId']);
          slotId = normalizePoolSlotId(s['slotId']);
        } catch {
          continue;
        }
        const meta: CredentialPoolSlotMetadata = {
          providerId,
          slotId,
          label: typeof s['label'] === 'string' && s['label'].trim() ? s['label'].trim() : slotId,
          priority: typeof s['priority'] === 'number' && Number.isFinite(s['priority']) ? Math.floor(s['priority']) : 100,
          enabled: s['enabled'] !== false,
          createdAt: typeof s['createdAt'] === 'number' && Number.isFinite(s['createdAt']) ? s['createdAt'] : this.now(),
          ...(typeof s['lastUsedAt'] === 'number' && Number.isFinite(s['lastUsedAt']) ? { lastUsedAt: s['lastUsedAt'] } : {}),
          failureCount: typeof s['failureCount'] === 'number' && Number.isFinite(s['failureCount']) ? Math.max(0, Math.floor(s['failureCount'])) : 0,
          consecutiveFailures: typeof s['consecutiveFailures'] === 'number' && Number.isFinite(s['consecutiveFailures']) ? Math.max(0, Math.floor(s['consecutiveFailures'])) : 0,
          ...(typeof s['lastErrorStatus'] === 'number' && Number.isFinite(s['lastErrorStatus']) ? { lastErrorStatus: Math.floor(s['lastErrorStatus']) } : {}),
          ...(typeof s['lastErrorSummary'] === 'string' ? { lastErrorSummary: s['lastErrorSummary'] } : {}),
          ...(typeof s['cooldownUntil'] === 'number' && Number.isFinite(s['cooldownUntil']) ? { cooldownUntil: s['cooldownUntil'] } : {}),
          health: s['health'] === 'cooldown' || s['health'] === 'auth_failed' || s['health'] === 'disabled'
            ? s['health']
            : 'healthy',
        };
        this.getProviderMap(providerId).set(slotId, meta);
      }
    } catch {
      // Ignore corrupt/unreadable metadata file
    }
  }

  private persistMetadataToDisk(): void {
    if (!this.metadataPath) return;
    try {
      const dir = dirname(this.metadataPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const allSlots: CredentialPoolSlotMetadata[] = [];
      for (const map of this.slotsByProvider.values()) {
        for (const meta of map.values()) {
          allSlots.push({
            providerId: meta.providerId,
            slotId: meta.slotId,
            label: meta.label,
            priority: meta.priority,
            enabled: meta.enabled,
            createdAt: meta.createdAt,
            ...(meta.lastUsedAt !== undefined ? { lastUsedAt: meta.lastUsedAt } : {}),
            failureCount: meta.failureCount,
            consecutiveFailures: meta.consecutiveFailures,
            ...(meta.lastErrorStatus !== undefined ? { lastErrorStatus: meta.lastErrorStatus } : {}),
            ...(meta.lastErrorSummary !== undefined ? { lastErrorSummary: meta.lastErrorSummary } : {}),
            ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
            health: meta.health,
          });
        }
      }
      writeFileAtomic(this.metadataPath, JSON.stringify({ version: 1, slots: allSlots }, null, 2), { mode: 0o600 });
    } catch {
      // Non-fatal metadata persistence error
    }
  }

  private getProviderMap(providerId: string): Map<string, CredentialPoolSlotMetadata> {
    let map = this.slotsByProvider.get(providerId);
    if (!map) {
      map = new Map<string, CredentialPoolSlotMetadata>();
      this.slotsByProvider.set(providerId, map);
    }
    return map;
  }

  private effectiveHealth(meta: CredentialPoolSlotMetadata, now: number): CredentialSlotHealth {
    if (!meta.enabled) return 'disabled';
    if (meta.cooldownUntil !== undefined && meta.cooldownUntil > now) {
      return meta.health === 'auth_failed' ? 'auth_failed' : 'cooldown';
    }
    if (meta.cooldownUntil !== undefined && meta.cooldownUntil <= now) {
      meta.cooldownUntil = undefined;
      meta.health = 'healthy';
    }
    return meta.health;
  }

  private activeSessionCountFor(providerId: string, slotId: string): number {
    let count = 0;
    for (const map of this.sessionAffinity.values()) {
      if (map.get(providerId) === slotId) count += 1;
    }
    return count;
  }

  private toSummary(meta: CredentialPoolSlotMetadata, now: number): CredentialPoolSlotSummary {
    const secretKey = buildPoolSecretKey(meta.providerId, meta.slotId);
    const val = this.secretStore.get(secretKey);
    const health = this.effectiveHealth(meta, now);
    return {
      providerId: meta.providerId,
      slotId: meta.slotId,
      label: meta.label,
      priority: meta.priority,
      enabled: meta.enabled,
      health,
      hasSecret: typeof val === 'string' && val.trim().length > 0,
      createdAt: meta.createdAt,
      ...(meta.lastUsedAt !== undefined ? { lastUsedAt: meta.lastUsedAt } : {}),
      failureCount: meta.failureCount,
      consecutiveFailures: meta.consecutiveFailures,
      ...(meta.lastErrorStatus !== undefined ? { lastErrorStatus: meta.lastErrorStatus } : {}),
      ...(meta.lastErrorSummary !== undefined ? { lastErrorSummary: meta.lastErrorSummary } : {}),
      ...(meta.cooldownUntil !== undefined ? { cooldownUntil: meta.cooldownUntil } : {}),
      activeSessionsCount: this.activeSessionCountFor(meta.providerId, meta.slotId),
    };
  }

  /** Add or update a credential slot in the vault under `provider.pool.<providerId>.<slotId>` (`daemon-needed`). */
  addSlot(input: {
    readonly providerId: string;
    readonly slotId?: string | undefined;
    readonly label?: string | undefined;
    readonly secretValue: string;
    readonly priority?: number | undefined;
    readonly enabled?: boolean | undefined;
  }): CredentialPoolSlotSummary {
    const providerId = normalizePoolProviderId(input.providerId);
    const slotId = input.slotId
      ? normalizePoolSlotId(input.slotId)
      : `slot_${randomUUID().slice(0, 8)}`;
    const trimmedSecret = input.secretValue.trim();
    if (!trimmedSecret) {
      throw new Error('Credential pool slot secretValue must be non-empty');
    }

    // Real runtime vault write with literal `provider.pool.` prefix and explicit `'daemon-needed'` scope
    const secretStore = this.secretStore;
    secretStore.set(`provider.pool.${providerId}.${slotId}`, trimmedSecret, 'daemon-needed');

    const map = this.getProviderMap(providerId);
    const existing = map.get(slotId);
    const now = this.now();
    const nextPriority = input.priority !== undefined && Number.isFinite(input.priority)
      ? Math.floor(input.priority)
      : existing?.priority ?? (map.size * 10);
    const meta: CredentialPoolSlotMetadata = existing
      ? {
          ...existing,
          label: input.label?.trim() || existing.label,
          priority: nextPriority,
          enabled: input.enabled ?? existing.enabled,
          consecutiveFailures: 0,
          cooldownUntil: undefined,
          health: (input.enabled ?? existing.enabled) ? 'healthy' : 'disabled',
        }
      : {
          providerId,
          slotId,
          label: input.label?.trim() || slotId,
          priority: nextPriority,
          enabled: input.enabled ?? true,
          createdAt: now,
          failureCount: 0,
          consecutiveFailures: 0,
          health: input.enabled === false ? 'disabled' : 'healthy',
        };
    map.set(slotId, meta);
    this.persistMetadataToDisk();
    return this.toSummary(meta, now);
  }

  /** Remove a credential slot from vault + metadata and clear any sticky session affinities pointing to it. */
  removeSlot(providerId: string, slotId: string): boolean {
    const normProv = normalizePoolProviderId(providerId);
    const normSlot = normalizePoolSlotId(slotId);
    const map = this.slotsByProvider.get(normProv);
    const secretKey = buildPoolSecretKey(normProv, normSlot);
    const oldSecretValue = this.secretStore.get(secretKey);
    const existed = Boolean(map?.delete(normSlot));
    const deletedSecret = this.secretStore.delete(secretKey);
    for (const [sessionId, affinity] of this.sessionAffinity.entries()) {
      if (affinity.get(normProv) === normSlot) {
        affinity.delete(normProv);
        const replacement = this.resolveSlotForSession(sessionId, normProv);
        this.emitSlotRotated(sessionId, normProv, normSlot, replacement?.slotId ?? '', oldSecretValue);
      }
    }
    if (map && map.size === 0) {
      this.slotsByProvider.delete(normProv);
    }
    if (existed) {
      this.persistMetadataToDisk();
    }
    return existed || deletedSecret === true;
  }

  /** List redacted credential pool slot summaries (NEVER exposes raw secrets). */
  listSlots(providerId?: string): readonly CredentialPoolSlotSummary[] {
    const now = this.now();
    const out: CredentialPoolSlotSummary[] = [];
    if (providerId !== undefined) {
      const normProv = normalizePoolProviderId(providerId);
      const map = this.slotsByProvider.get(normProv);
      if (!map) return out;
      const ordered = [...map.values()].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
      for (const meta of ordered) out.push(this.toSummary(meta, now));
      return out;
    }
    const providers = [...this.slotsByProvider.keys()].sort();
    for (const prov of providers) {
      const map = this.slotsByProvider.get(prov)!;
      const ordered = [...map.values()].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
      for (const meta of ordered) out.push(this.toSummary(meta, now));
    }
    return out;
  }

  /** True if `providerId` has at least one configured slot in the pool. */
  hasSlots(providerId: string): boolean {
    const normProv = providerId.trim().toLowerCase();
    const map = this.slotsByProvider.get(normProv);
    return Boolean(map && map.size > 0);
  }

  /** True if `providerId` has another healthy enabled slot besides `excludeSlotId`. */
  hasAlternateHealthySlot(providerId: string, excludeSlotId?: string, now = this.now()): boolean {
    const normProv = providerId.trim().toLowerCase();
    const map = this.slotsByProvider.get(normProv);
    if (!map || map.size === 0) return false;
    for (const meta of map.values()) {
      if (excludeSlotId && meta.slotId === excludeSlotId) continue;
      if (this.effectiveHealth(meta, now) !== 'healthy') continue;
      const val = this.secretStore.get(buildPoolSecretKey(normProv, meta.slotId));
      if (typeof val === 'string' && val.trim().length > 0) return true;
    }
    return false;
  }

  private findHealthyCandidates(
    providerId: string,
    now: number,
    excludeSlotIds?: ReadonlySet<string>,
  ): ResolvedCredentialSlot[] {
    const map = this.slotsByProvider.get(providerId);
    if (!map || map.size === 0) return [];
    const ordered = [...map.values()].sort(
      (a, b) => a.priority - b.priority || a.consecutiveFailures - b.consecutiveFailures || a.createdAt - b.createdAt,
    );
    const candidates: ResolvedCredentialSlot[] = [];
    for (const meta of ordered) {
      if (excludeSlotIds?.has(meta.slotId)) continue;
      if (this.effectiveHealth(meta, now) !== 'healthy') continue;
      const secretKey = buildPoolSecretKey(providerId, meta.slotId);
      const val = this.secretStore.get(secretKey);
      if (typeof val !== 'string' || !val.trim()) continue;
      candidates.push({
        providerId,
        slotId: meta.slotId,
        secretKey,
        secretValue: val.trim(),
        label: meta.label,
        priority: meta.priority,
      });
    }
    return candidates;
  }

  /**
   * Resolve the sticky slot for `(sessionId, providerId)`:
   * keeps the session pinned to the same healthy slot across turns (preserving prompt caches),
   * or binds the highest-priority healthy slot when no sticky slot is bound/healthy.
   */
  resolveSlotForSession(
    sessionId: string,
    providerId: string,
    now = this.now(),
  ): ResolvedCredentialSlot | undefined {
    const normProv = providerId.trim().toLowerCase();
    const map = this.slotsByProvider.get(normProv);
    if (!map || map.size === 0) return undefined;

    let sessionMap = this.sessionAffinity.get(sessionId);
    const stickySlotId = sessionMap?.get(normProv);
    if (stickySlotId) {
      const stickyMeta = map.get(stickySlotId);
      if (stickyMeta && this.effectiveHealth(stickyMeta, now) === 'healthy') {
        const secretKey = buildPoolSecretKey(normProv, stickySlotId);
        const val = this.secretStore.get(secretKey);
        if (typeof val === 'string' && val.trim()) {
          stickyMeta.lastUsedAt = now;
          return {
            providerId: normProv,
            slotId: stickySlotId,
            secretKey,
            secretValue: val.trim(),
            label: stickyMeta.label,
            priority: stickyMeta.priority,
          };
        }
      }
    }

    const candidates = this.findHealthyCandidates(normProv, now);
    const chosen = candidates[0];
    if (!chosen) return undefined;

    if (!sessionMap) {
      sessionMap = new Map<string, string>();
      this.sessionAffinity.set(sessionId, sessionMap);
    }
    const previousSlotId = sessionMap.get(normProv);
    sessionMap.set(normProv, chosen.slotId);
    const chosenMeta = map.get(chosen.slotId);
    if (chosenMeta) chosenMeta.lastUsedAt = now;
    if (previousSlotId && previousSlotId !== chosen.slotId) {
      const oldSecretValue = this.secretStore.get(buildPoolSecretKey(normProv, previousSlotId));
      this.emitSlotRotated(sessionId, normProv, previousSlotId, chosen.slotId, oldSecretValue);
    }
    return chosen;
  }

  /**
   * Instantly rotate a session away from a failed slot on HTTP 429, 401, or 403,
   * placing `failedSlotId` in exponential cooldown and invoking `onSlotRotated`.
   */
  rotateOnFailure(input: {
    readonly sessionId: string;
    readonly providerId: string;
    readonly failedSlotId: string;
    readonly statusCode: number;
    readonly retryAfterMs?: number | undefined;
    readonly errorMessage?: string | undefined;
    readonly excludeSlotIds?: ReadonlySet<string> | undefined;
    readonly now?: number | undefined;
  }): CredentialRotationResult {
    const normProv = input.providerId.trim().toLowerCase();
    const normSlot = input.failedSlotId.trim().toLowerCase();
    const now = input.now ?? this.now();
    const map = this.slotsByProvider.get(normProv);
    const failedMeta = map?.get(normSlot);
    const oldSecretValue = this.secretStore.get(buildPoolSecretKey(normProv, normSlot));

    let cooldownUntil: number | undefined;
    if (failedMeta) {
      failedMeta.failureCount += 1;
      failedMeta.consecutiveFailures += 1;
      failedMeta.lastErrorStatus = input.statusCode;
      if (input.errorMessage) {
        failedMeta.lastErrorSummary = redactKnownValues(input.errorMessage, this.getAllPoolSecretValues()).slice(0, 200);
      }
      if (input.statusCode === 401 || input.statusCode === 403) {
        cooldownUntil = now + this.authCooldownMs;
        failedMeta.health = 'auth_failed';
      } else {
        const expDelay = Math.min(
          this.maxCooldownMs,
          this.baseCooldownMs * (2 ** Math.min(failedMeta.consecutiveFailures - 1, 6)),
        );
        const effectiveDelay = Math.max(expDelay, Math.max(0, input.retryAfterMs ?? 0));
        cooldownUntil = now + effectiveDelay;
        failedMeta.health = 'cooldown';
      }
      failedMeta.cooldownUntil = cooldownUntil;
      this.persistMetadataToDisk();
    }

    const excluded = new Set<string>(input.excludeSlotIds ?? []);
    excluded.add(normSlot);
    const nextCandidates = this.findHealthyCandidates(normProv, now, excluded);
    const nextSlot = nextCandidates[0];
    let sessionMap = this.sessionAffinity.get(input.sessionId);
    if (!nextSlot) {
      if (sessionMap?.get(normProv) === normSlot) {
        sessionMap.delete(normProv);
      }
      return {
        rotated: false,
        providerId: normProv,
        oldSlotId: normSlot,
        ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
      };
    }

    if (!sessionMap) {
      sessionMap = new Map<string, string>();
      this.sessionAffinity.set(input.sessionId, sessionMap);
    }
    sessionMap.set(normProv, nextSlot.slotId);
    const nextMeta = map?.get(nextSlot.slotId);
    if (nextMeta) nextMeta.lastUsedAt = now;
    this.emitSlotRotated(input.sessionId, normProv, normSlot, nextSlot.slotId, oldSecretValue);
    return {
      rotated: true,
      providerId: normProv,
      oldSlotId: normSlot,
      newSlot: nextSlot,
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    };
  }

  /** Manual operator rotation for `providers.credentials.rotate` RPC. */
  rotateSlot(input: {
    readonly providerId: string;
    readonly sessionId?: string | undefined;
    readonly targetSlotId?: string | undefined;
  }): {
    readonly rotated: boolean;
    readonly providerId: string;
    readonly previousSlotId?: string | undefined;
    readonly activeSlotId?: string | undefined;
  } {
    const normProv = normalizePoolProviderId(input.providerId);
    const now = this.now();
    const map = this.slotsByProvider.get(normProv);
    if (!map || map.size === 0) {
      return { rotated: false, providerId: normProv };
    }

    if (input.sessionId) {
      let sessionMap = this.sessionAffinity.get(input.sessionId);
      const currentId = sessionMap?.get(normProv);
      const excluded = currentId ? new Set([currentId]) : undefined;
      let next: ResolvedCredentialSlot | undefined;
      if (input.targetSlotId) {
        const normTarget = normalizePoolSlotId(input.targetSlotId);
        const candidates = this.findHealthyCandidates(normProv, now);
        next = candidates.find((c) => c.slotId === normTarget);
      } else {
        next = this.findHealthyCandidates(normProv, now, excluded)[0];
      }
      if (!next || next.slotId === currentId) {
        return {
          rotated: false,
          providerId: normProv,
          ...(currentId ? { previousSlotId: currentId, activeSlotId: currentId } : {}),
        };
      }
      if (!sessionMap) {
        sessionMap = new Map<string, string>();
        this.sessionAffinity.set(input.sessionId, sessionMap);
      }
      sessionMap.set(normProv, next.slotId);
      const oldSecret = currentId ? this.secretStore.get(buildPoolSecretKey(normProv, currentId)) : undefined;
      if (currentId) {
        this.emitSlotRotated(input.sessionId, normProv, currentId, next.slotId, oldSecret);
      }
      return {
        rotated: true,
        providerId: normProv,
        ...(currentId ? { previousSlotId: currentId } : {}),
        activeSlotId: next.slotId,
      };
    }

    // Provider-wide rotation: promote targetSlotId (or next healthy slot) to lowest priority
    const candidates = this.findHealthyCandidates(normProv, now);
    if (candidates.length === 0) {
      return { rotated: false, providerId: normProv };
    }
    const previousSlotId = candidates[0]!.slotId;
    const chosen = input.targetSlotId
      ? candidates.find((c) => c.slotId === normalizePoolSlotId(input.targetSlotId!))
      : candidates[1] ?? candidates[0];
    if (!chosen || chosen.slotId === previousSlotId) {
      return {
        rotated: false,
        providerId: normProv,
        previousSlotId,
        activeSlotId: previousSlotId,
      };
    }
    const minPriority = Math.min(...[...map.values()].map((m) => m.priority));
    const chosenMeta = map.get(chosen.slotId)!;
    chosenMeta.priority = minPriority - 1;
    this.persistMetadataToDisk();

    // Update all live sessions pinned to `previousSlotId` so rotation takes effect cleanly
    const oldSecret = this.secretStore.get(buildPoolSecretKey(normProv, previousSlotId));
    for (const [sid, affinity] of this.sessionAffinity.entries()) {
      if (affinity.get(normProv) === previousSlotId) {
        affinity.set(normProv, chosen.slotId);
        this.emitSlotRotated(sid, normProv, previousSlotId, chosen.slotId, oldSecret);
      }
    }
    return {
      rotated: true,
      providerId: normProv,
      previousSlotId,
      activeSlotId: chosen.slotId,
    };
  }

  /** Test a specific slot's vault presence and optional live probe callback (`providers.credentials.test`). */
  async testSlot(input: {
    readonly providerId: string;
    readonly slotId: string;
    readonly testFn?: ((secretValue: string, providerId: string) => Promise<{
      readonly ok: boolean;
      readonly statusCode?: number | undefined;
      readonly detail?: string | undefined;
    }>) | undefined;
  }): Promise<CredentialSlotTestResult> {
    const normProv = normalizePoolProviderId(input.providerId);
    const normSlot = normalizePoolSlotId(input.slotId);
    const map = this.slotsByProvider.get(normProv);
    const meta = map?.get(normSlot);
    if (!meta) {
      return {
        ok: false,
        providerId: normProv,
        slotId: normSlot,
        health: 'disabled',
        detail: `Credential slot "${normSlot}" not found for provider "${normProv}"`,
      };
    }
    const secretKey = buildPoolSecretKey(normProv, normSlot);
    const val = this.secretStore.get(secretKey);
    if (typeof val !== 'string' || !val.trim()) {
      meta.health = 'auth_failed';
      this.persistMetadataToDisk();
      return {
        ok: false,
        providerId: normProv,
        slotId: normSlot,
        health: 'auth_failed',
        detail: 'Vault secret is missing or empty for this slot',
      };
    }
    if (!input.testFn) {
      return {
        ok: meta.enabled,
        providerId: normProv,
        slotId: normSlot,
        health: this.effectiveHealth(meta, this.now()),
        detail: meta.enabled ? 'Vault secret present and slot is enabled' : 'Slot is disabled',
      };
    }
    try {
      const probe = await input.testFn(val.trim(), normProv);
      const safeDetail = redactKnownValues(
        probe.detail ?? (probe.ok ? 'Credential probe succeeded' : 'Credential probe failed'),
        this.getAllPoolSecretValues(),
      ).slice(0, 200);
      if (probe.ok) {
        this.recordSuccess(normProv, normSlot);
        return {
          ok: true,
          providerId: normProv,
          slotId: normSlot,
          health: this.effectiveHealth(meta, this.now()),
          ...(probe.statusCode !== undefined ? { statusCode: probe.statusCode } : {}),
          detail: safeDetail,
        };
      }
      if (probe.statusCode === 401 || probe.statusCode === 403) {
        meta.health = 'auth_failed';
        meta.cooldownUntil = this.now() + this.authCooldownMs;
        meta.lastErrorStatus = probe.statusCode;
        meta.lastErrorSummary = safeDetail;
        this.persistMetadataToDisk();
      } else if (probe.statusCode === 429) {
        meta.health = 'cooldown';
        meta.cooldownUntil = this.now() + this.baseCooldownMs;
        meta.lastErrorStatus = 429;
        meta.lastErrorSummary = safeDetail;
        this.persistMetadataToDisk();
      }
      return {
        ok: false,
        providerId: normProv,
        slotId: normSlot,
        health: this.effectiveHealth(meta, this.now()),
        ...(probe.statusCode !== undefined ? { statusCode: probe.statusCode } : {}),
        detail: safeDetail,
      };
    } catch (err) {
      const safeDetail = redactKnownValues(
        err instanceof Error ? err.message : String(err),
        this.getAllPoolSecretValues(),
      ).slice(0, 200);
      return {
        ok: false,
        providerId: normProv,
        slotId: normSlot,
        health: this.effectiveHealth(meta, this.now()),
        detail: safeDetail,
      };
    }
  }

  /** Mark a slot healthy after a successful provider call. */
  recordSuccess(providerId: string, slotId: string, now = this.now()): void {
    const normProv = providerId.trim().toLowerCase();
    const normSlot = slotId.trim().toLowerCase();
    const meta = this.slotsByProvider.get(normProv)?.get(normSlot);
    if (!meta) return;
    meta.consecutiveFailures = 0;
    meta.cooldownUntil = undefined;
    meta.lastUsedAt = now;
    if (meta.enabled) {
      meta.health = 'healthy';
    }
  }

  /** Return sticky slot ID currently bound to `(sessionId, providerId)`, if any. */
  getSessionSlotId(sessionId: string, providerId: string): string | undefined {
    return this.sessionAffinity.get(sessionId)?.get(providerId.trim().toLowerCase());
  }

  /** Clear sticky session affinity when a session closes/evicts. */
  clearSessionAffinity(sessionId: string): void {
    this.sessionAffinity.delete(sessionId);
  }

  /** Return all non-empty pool secret values for `secretValuesProvider` redaction. */
  getAllPoolSecretValues(): string[] {
    const out = new Set<string>();
    for (const [prov, map] of this.slotsByProvider.entries()) {
      for (const slotId of map.keys()) {
        const val = this.secretStore.get(buildPoolSecretKey(prov, slotId));
        if (typeof val === 'string' && val.trim().length > 0) {
          out.add(val.trim());
        }
      }
    }
    const keys = this.secretStore.listKeys?.() ?? [];
    for (const key of keys) {
      if (isPoolSecretKey(key)) {
        const val = this.secretStore.get(key);
        if (typeof val === 'string' && val.trim().length > 0) {
          out.add(val.trim());
        }
      }
    }
    return [...out];
  }
}

/**
 * Retry a failed provider call across remaining healthy credential pool slots on
 * HTTP 429, 401, or 403 BEFORE triggering `fallbackModels`.
 */
export async function attemptCredentialPoolRotation<TResponse>(input: {
  readonly pool: CredentialPoolManager;
  readonly sessionId: string;
  readonly providerId: string;
  readonly initialSlotId: string;
  readonly initialError: unknown;
  readonly signal: AbortSignal;
  readonly isOutputDelivered: () => boolean;
  readonly extractHttpFailure: (err: unknown) => {
    readonly statusCode: number;
    readonly retryAfterMs?: number | undefined;
    readonly message: string;
  } | null;
  readonly invokeSlot: (slot: ResolvedCredentialSlot) => Promise<TResponse>;
}): Promise<{
  readonly recovered?: TResponse | undefined;
  readonly finalSlotId: string;
  readonly finalError: unknown;
}> {
  let effectiveErr = input.initialError;
  let currentSlotId = input.initialSlotId;
  const triedSlots = new Set<string>([currentSlotId]);
  while (!input.isOutputDelivered() && !input.signal.aborted) {
    const httpFailure = input.extractHttpFailure(effectiveErr);
    if (!httpFailure || !ROTATABLE_CREDENTIAL_HTTP_STATUSES.has(httpFailure.statusCode)) {
      break;
    }
    const rot = input.pool.rotateOnFailure({
      sessionId: input.sessionId,
      providerId: input.providerId,
      failedSlotId: currentSlotId,
      statusCode: httpFailure.statusCode,
      retryAfterMs: httpFailure.retryAfterMs,
      errorMessage: httpFailure.message,
      excludeSlotIds: triedSlots,
    });
    if (!rot.rotated || !rot.newSlot) break;
    currentSlotId = rot.newSlot.slotId;
    triedSlots.add(currentSlotId);
    try {
      const recovered = await input.invokeSlot(rot.newSlot);
      input.pool.recordSuccess(input.providerId, currentSlotId);
      return { recovered, finalSlotId: currentSlotId, finalError: effectiveErr };
    } catch (rotErr) {
      effectiveErr = rotErr;
    }
  }
  return { finalSlotId: currentSlotId, finalError: effectiveErr };
}

interface AccountEndpoint {
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/** The endpoint with the key of another account. ChatGPT is also told the ID of the account, which its key holds. */
function withAccount<TEndpoint extends AccountEndpoint>(ep: TEndpoint, providerId: string, secret: string): TEndpoint {
  if (providerId !== 'openai-codex') return { ...ep, apiKey: secret };
  const { 'chatgpt-account-id': _last, ...headers } = ep.headers ?? {};
  const accountId = extractChatGptAccountId(secret);
  return { ...ep, apiKey: secret, headers: { ...headers, ...(accountId ? { 'chatgpt-account-id': accountId } : {}) } };
}

/**
 * Bind a session's sticky credential pool slot onto a resolved endpoint when the provider
 * has active pool slots and the endpoint is not AWS SigV4.
 */
export function bindEndpointPoolCredential<TEndpoint extends AccountEndpoint & { readonly awsSigV4?: unknown }>(
  pool: CredentialPoolManager | undefined,
  sessionId: string,
  providerKey: string,
  rawEp: TEndpoint,
): { readonly ep: TEndpoint; readonly slotId?: string | undefined } {
  if (!pool || rawEp.awsSigV4 || !pool.hasSlots(providerKey)) return { ep: rawEp };
  const slot = pool.resolveSlotForSession(sessionId, providerKey);
  return slot ? { ep: withAccount(rawEp, providerKey, slot.secretValue), slotId: slot.slotId } : { ep: rawEp };
}

export interface RotateEndpointPoolSlotResult<TEndpoint, TResponse> {
  readonly recovered?: TResponse | undefined;
  readonly ep: TEndpoint;
  readonly slotId?: string | undefined;
  readonly err: unknown;
}

/**
 * Attempt credential pool rotation on a failed provider endpoint, updating the endpoint's
 * `apiKey` on each rotated slot until one succeeds or all healthy slots are exhausted.
 */
export async function rotateEndpointPoolSlot<
  TEndpoint extends AccountEndpoint,
  TResponse,
>(input: {
  readonly pool: CredentialPoolManager | undefined;
  readonly sessionId: string;
  readonly providerId: string;
  readonly slotId: string | undefined;
  readonly initialEp: TEndpoint;
  readonly initialErr: unknown;
  readonly signal: AbortSignal;
  readonly isOutputDelivered: () => boolean;
  readonly extractHttpFailure: (err: unknown) => {
    readonly statusCode: number;
    readonly retryAfterMs?: number | undefined;
    readonly message: string;
  } | null;
  readonly invokeEndpoint: (ep: TEndpoint, slotId: string) => Promise<TResponse>;
}): Promise<RotateEndpointPoolSlotResult<TEndpoint, TResponse>> {
  if (input.isOutputDelivered() || !input.pool || !input.slotId) {
    return { ep: input.initialEp, slotId: input.slotId, err: input.initialErr };
  }
  let curEp = input.initialEp;
  const rotOutcome = await attemptCredentialPoolRotation({
    pool: input.pool,
    sessionId: input.sessionId,
    providerId: input.providerId,
    initialSlotId: input.slotId,
    initialError: input.initialErr,
    signal: input.signal,
    isOutputDelivered: input.isOutputDelivered,
    extractHttpFailure: input.extractHttpFailure,
    invokeSlot: async (nextSlot) => {
      curEp = withAccount(curEp, input.providerId, nextSlot.secretValue);
      return input.invokeEndpoint(curEp, nextSlot.slotId);
    },
  });
  return {
    recovered: rotOutcome.recovered,
    ep: curEp,
    slotId: rotOutcome.finalSlotId,
    err: rotOutcome.finalError,
  };
}
