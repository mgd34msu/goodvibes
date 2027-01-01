/**
 * Remote keep-awake policy engine, bounded-TTL lease store (max 24h, `.unref()`'d
 * auto-expiry timer), and battery/AC policy enforcement.
 */
import type {
  KeepAwakeCondition,
  KeepAwakeLease,
  KeepAwakePolicyMode,
  PowerInhibitorView,
  PowerPolicyConfig,
  PowerSourceKind,
  PowerTimerApi,
} from './types.ts';
import { unrefTimer } from '@goodvibes/contracts';

/** Hard maximum TTL for any keep-awake lease: 24 hours. */
export const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

/** Minimum TTL for a keep-awake lease: 1 second. */
export const MIN_LEASE_TTL_MS = 1_000;

/** Default keep-awake lease TTL when caller omits `ttlMs`: 1 hour. */
export const DEFAULT_LEASE_TTL_MS = 60 * 60 * 1000;

/** Default maximum concurrent keep-awake leases tracked by one store. */
export const MAX_KEEP_AWAKE_LEASES = 64;

/** Default work-inhibitor hard cap in minutes. */
export const DEFAULT_WORK_INHIBIT_MAX_MINUTES = 180;

/** Default power policy configuration. */
export const DEFAULT_POWER_POLICY: PowerPolicyConfig = Object.freeze({
  mode: 'while-active',
  allowOnBattery: false,
  inhibitWhileWorking: true,
  workInhibitMaxMinutes: DEFAULT_WORK_INHIBIT_MAX_MINUTES,
  defaultLeaseTtlMs: DEFAULT_LEASE_TTL_MS,
  maxLeaseTtlMs: MAX_LEASE_TTL_MS,
  inhibitMode: 'block',
  remoteEnabled: false,
});

/** Honest-split note when lid-switch block is denied by OS/polkit. */
export const LID_SWITCH_HONEST_SPLIT =
  'It stays awake when nothing is done on it. Whether it sleeps when the lid is closed is set in its system.';

/** Note when keep-awake is requested but OS refused the inhibitor. */
export const KEEP_AWAKE_NOT_HELD =
  'The system refused to keep this computer awake, so it can still go to sleep. GoodVibes tries again when it wakes up, and when you switch this on again.';

/** Note when the host has no sleep-inhibit support at all. */
export function keepAwakeUnsupportedNote(platform: string): string {
  return `GoodVibes can't keep this computer awake (${platform}), so it can still go to sleep.`;
}

/** Note when it is set to stay awake, or was kept awake for a while, in the mode that never does it. */
export const KEEP_AWAKE_NEVER_CHOSEN =
  'It can still go to sleep, because "Never" is chosen for when GoodVibes keeps it awake.';

/** Note when a change counts now but could not be stored. */
export const KEEP_AWAKE_NOT_SAVED =
  'This could not be saved. When GoodVibes starts again, it is as it was before.';

/** Note when a toggle request arrived after manager stop/dispose. */
export const KEEP_AWAKE_REQUEST_NOT_APPLIED =
  'GoodVibes is stopping, so nothing was changed.';

/** Note when sleep inhibition is paused due to battery power policy. */
export const BATTERY_POLICY_BLOCK_NOTE =
  'It runs on battery, so it can still go to sleep. On mains power it is kept awake.';

/** Derive canonical keep-awake condition from view state. */
export function keepAwakeCondition(
  view: Pick<PowerInhibitorView, 'held' | 'deniedClasses'> & {
    readonly enabled: boolean;
    readonly paused?: boolean | undefined;
  },
): KeepAwakeCondition {
  if (!view.enabled) return 'off';
  if (view.paused) return 'paused';
  if (!view.held) return 'refused';
  return view.deniedClasses.length > 0 ? 'held-partial' : 'held';
}

export interface AcquireLeaseInput {
  readonly leaseId?: string | undefined;
  readonly reason?: string | undefined;
  readonly source?: string | undefined;
  readonly ttlMs?: number | undefined;
}

export interface KeepAwakeLeaseStoreOptions {
  readonly now?: (() => number) | undefined;
  readonly timers?: PowerTimerApi | undefined;
  readonly defaultTtlMs?: number | undefined;
  readonly maxTtlMs?: number | undefined;
  readonly maxLeases?: number | undefined;
  readonly onExpired?: ((expiredIds: readonly string[]) => void) | undefined;
}

/**
 * Bounded-TTL keep-awake lease store with idempotent acquire/renew and a
 * single `.unref()`'d earliest-expiry timer.
 */
export class KeepAwakeLeaseStore {
  private readonly leases = new Map<string, KeepAwakeLease>();
  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly maxLeases: number;
  private defaultTtlMs: number;
  private maxTtlMs: number;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly options: KeepAwakeLeaseStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.setTimer = options.timers?.setTimeout ?? setTimeout;
    this.clearTimer = options.timers?.clearTimeout ?? clearTimeout;
    this.maxLeases =
      options.maxLeases !== undefined && Number.isFinite(options.maxLeases) && options.maxLeases >= 1
        ? Math.floor(options.maxLeases)
        : MAX_KEEP_AWAKE_LEASES;
    this.maxTtlMs = clampTtlBounds(options.maxTtlMs ?? MAX_LEASE_TTL_MS, MIN_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
    this.defaultTtlMs = clampTtlBounds(options.defaultTtlMs ?? DEFAULT_LEASE_TTL_MS, MIN_LEASE_TTL_MS, this.maxTtlMs);
  }

  /** Update default/max TTL bounds (capped at 24h). */
  setBounds(defaultTtlMs?: number, maxTtlMs?: number): void {
    if (maxTtlMs !== undefined) {
      this.maxTtlMs = clampTtlBounds(maxTtlMs, MIN_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
    }
    if (defaultTtlMs !== undefined) {
      this.defaultTtlMs = clampTtlBounds(defaultTtlMs, MIN_LEASE_TTL_MS, this.maxTtlMs);
    } else if (this.defaultTtlMs > this.maxTtlMs) {
      this.defaultTtlMs = this.maxTtlMs;
    }
  }

  /** Acquire or idempotently renew a keep-awake lease with bounded TTL (max 24h). */
  acquire(input: AcquireLeaseInput = {}): KeepAwakeLease {
    if (this.disposed) {
      throw new Error(KEEP_AWAKE_REQUEST_NOT_APPLIED);
    }

    const id = input.leaseId?.trim() || 'operator:manual';
    const reason = input.reason?.trim() || 'GoodVibes keep-awake lease';
    const source = input.source?.trim() || 'manual';
    const requestedTtl = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
      throw new Error('Keep-awake lease ttlMs must be a positive number');
    }
    const ttlMs = clampTtlBounds(requestedTtl, MIN_LEASE_TTL_MS, this.maxTtlMs);
    const nowMs = this.now();
    const expiredOther: string[] = [];
    for (const [existingId, existingLease] of this.leases.entries()) {
      if (existingLease.expiresAt <= nowMs) {
        this.leases.delete(existingId);
        if (existingId !== id) expiredOther.push(existingId);
      }
    }
    const existing = this.leases.get(id);
    if (!existing && this.leases.size >= this.maxLeases) {
      this.rearmExpiryTimer();
      if (expiredOther.length > 0 && !this.disposed) {
        try {
          this.options.onExpired?.(expiredOther);
        } catch {
          // Isolate callback errors
        }
      }
      throw new Error(`Keep-awake lease limit (${this.maxLeases}) reached`);
    }

    const lease: KeepAwakeLease = {
      id,
      reason,
      source,
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      ttlMs,
    };
    this.leases.set(id, lease);
    this.rearmExpiryTimer();
    if (expiredOther.length > 0 && !this.disposed) {
      try {
        this.options.onExpired?.(expiredOther);
      } catch {
        // Isolate callback errors
      }
    }
    return lease;
  }

  /** Release one lease by id, or all leases if `leaseId` is omitted. Returns count removed. */
  release(leaseId?: string): number {
    const nowMs = this.now();
    const expired: string[] = [];
    for (const [existingId, existingLease] of this.leases.entries()) {
      if (existingLease.expiresAt <= nowMs) {
        this.leases.delete(existingId);
        expired.push(existingId);
      }
    }
    let removed: number;
    if (leaseId !== undefined) {
      removed = this.leases.delete(leaseId.trim()) ? 1 : 0;
      this.rearmExpiryTimer();
    } else {
      removed = this.leases.size;
      this.leases.clear();
      this.clearExpiryTimer();
    }
    if (expired.length > 0 && !this.disposed) {
      try {
        this.options.onExpired?.(expired);
      } catch {
        // Isolate callback errors
      }
    }
    return removed;
  }

  /** Prune expired leases now and notify `onExpired` if any expired. */
  pruneExpired(): readonly string[] {
    return this.pruneExpiredInternal(true);
  }

  /** Return all currently valid leases (without cancelling pending expiry notification). */
  list(): readonly KeepAwakeLease[] {
    const nowMs = this.now();
    const out: KeepAwakeLease[] = [];
    for (const lease of this.leases.values()) {
      if (lease.expiresAt > nowMs) out.push(lease);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  get size(): number {
    const nowMs = this.now();
    let count = 0;
    for (const lease of this.leases.values()) {
      if (lease.expiresAt > nowMs) count += 1;
    }
    return count;
  }

  /** Stop all timers and clear active leases. */
  dispose(): void {
    this.disposed = true;
    this.clearExpiryTimer();
    this.leases.clear();
  }

  private pruneExpiredInternal(notify: boolean): readonly string[] {
    const nowMs = this.now();
    const expired: string[] = [];
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAt <= nowMs) {
        this.leases.delete(id);
        expired.push(id);
      }
    }
    if (expired.length > 0) {
      this.rearmExpiryTimer();
      if (notify && !this.disposed) {
        try {
          this.options.onExpired?.(expired);
        } catch {
          // Isolate callback errors
        }
      }
    }
    return expired;
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      this.clearTimer(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private rearmExpiryTimer(): void {
    this.clearExpiryTimer();
    if (this.disposed || this.leases.size === 0) return;

    let earliest = Number.POSITIVE_INFINITY;
    for (const lease of this.leases.values()) {
      if (lease.expiresAt < earliest) earliest = lease.expiresAt;
    }
    if (!Number.isFinite(earliest)) return;

    const remaining = earliest - this.now();
    const delayMs = remaining > 0 ? Math.max(1, remaining) : 0;
    // Cap timer delay to signed 32-bit max (~24.8 days) for JS setTimeout safety
    const safeDelayMs = Math.min(delayMs, 2_147_483_647);
    this.expiryTimer = this.setTimer(() => {
      this.expiryTimer = null;
      this.pruneExpiredInternal(true);
      if (!this.disposed && this.leases.size > 0 && this.expiryTimer === null) {
        this.rearmExpiryTimer();
      }
    }, safeDelayMs);
    unrefTimer(this.expiryTimer);
  }
}

function clampTtlBounds(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export interface KeepAwakePolicyEvaluationInput {
  readonly policy: PowerPolicyConfig;
  readonly powerSource: PowerSourceKind;
  readonly hasActiveWork: boolean;
  readonly workReasons: readonly string[];
  readonly leases: readonly KeepAwakeLease[];
  readonly ownerKeepAwakeEnabled: boolean;
  /** Whether another device can open GoodVibes here right now. */
  readonly isRemoteAccessOn?: boolean | undefined;
}

export interface KeepAwakePolicyEvaluation {
  readonly shouldHoldWork: boolean;
  readonly shouldHoldKeepAwake: boolean;
  readonly shouldHoldAny: boolean;
  readonly blockedByBattery: boolean;
  readonly batteryNote: string | null;
  readonly keepAwakeReasons: readonly string[];
  readonly workReasons: readonly string[];
}

/**
 * Pure policy evaluator reconciling `mode`, `allowOnBattery`, `inhibitWhileWorking`,
 * `remoteEnabled`, active work signals, manual leases, and owner keep-awake toggle.
 *
 * Modes:
 * - `'off'`: Disables all OS sleep inhibition (both automatic work & keep-awake).
 * - `'while-active'`: Inhibits while work signals are active (`inhibitWhileWorking`),
 *   or while any manual/remote lease or owner keep-awake toggle is active.
 * - `'always-while-remote-enabled'`: Inhibits as long as remote access is on, or `remoteEnabled`
 *   says so (keeping the host reachable remotely even when idle), plus active work/leases.
 * - `'manual'`: Ignores automatic work signals; inhibits ONLY for explicit manual
 *   leases or the owner keep-awake toggle.
 *
 * Battery enforcement:
 * - When `powerSource === 'battery'` and `!policy.allowOnBattery`, OS inhibition
 *   is suppressed (`blockedByBattery: true`) until plugged into AC or `allowOnBattery`
 *   is enabled.
 */
export function evaluateKeepAwakeDemand(
  input: KeepAwakePolicyEvaluationInput,
): KeepAwakePolicyEvaluation {
  const { policy, powerSource, hasActiveWork, workReasons, leases, ownerKeepAwakeEnabled } = input;
  const mode: KeepAwakePolicyMode = policy.mode;

  if (mode === 'off') {
    return {
      shouldHoldWork: false,
      shouldHoldKeepAwake: false,
      shouldHoldAny: false,
      blockedByBattery: false,
      batteryNote: null,
      keepAwakeReasons: [],
      workReasons: [],
    };
  }

  const wantsWork =
    policy.inhibitWhileWorking
    && (mode === 'while-active' || mode === 'always-while-remote-enabled')
    && hasActiveWork;

  const keepAwakeReasons: string[] = [];
  if (ownerKeepAwakeEnabled) {
    keepAwakeReasons.push('it is set to stay awake');
  }
  if (mode === 'always-while-remote-enabled' && (policy.remoteEnabled || input.isRemoteAccessOn === true)) {
    keepAwakeReasons.push('remote access is on');
  }
  for (const lease of leases) {
    keepAwakeReasons.push(lease.reason);
  }
  const wantsKeepAwake = keepAwakeReasons.length > 0;

  const blockedByBattery = (wantsWork || wantsKeepAwake) && powerSource === 'battery' && !policy.allowOnBattery;
  if (blockedByBattery) {
    return {
      shouldHoldWork: false,
      shouldHoldKeepAwake: false,
      shouldHoldAny: false,
      blockedByBattery: true,
      batteryNote: BATTERY_POLICY_BLOCK_NOTE,
      keepAwakeReasons,
      workReasons: wantsWork ? workReasons : [],
    };
  }

  return {
    shouldHoldWork: wantsWork,
    shouldHoldKeepAwake: wantsKeepAwake,
    shouldHoldAny: wantsWork || wantsKeepAwake,
    blockedByBattery: false,
    batteryNote: null,
    keepAwakeReasons,
    workReasons: wantsWork ? workReasons : [],
  };
}
