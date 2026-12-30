import { unrefTimer } from '@goodvibes/contracts';
import { elapsedMs, type GroupTime } from '@goodvibes/kernel';

/**
 * Dual wall + monotonic clock abstraction:
 * - `now()`: wall-clock epoch ms (envelope timestamps, display)
 * - `monotonicNow()`: monotonic uptime ms (sleep-gap detection: `elapsed()` goes on without it = host suspend)
 * - `FakeClusterClock`: deterministic zero-sleep clock with `advance(ms)` and `advanceWallOnly(ms)` for tests
 */

export interface ClusterTimerHandle {
  cancel(): void;
}

export interface ClusterClock {
  now(): number;
  monotonicNow(): number;
  /** How much time has passed, with that in which the computer slept, and whatever is done to its clock. */
  elapsed(): number;
  setTimeout(fn: () => void, delayMs: number): ClusterTimerHandle;
  setInterval(fn: () => void, intervalMs: number): ClusterTimerHandle;
}

export function createSystemClusterClock(): ClusterClock {
  const startHr = process.hrtime.bigint();
  return {
    now: () => Date.now(),
    monotonicNow: () => Number((process.hrtime.bigint() - startHr) / 1_000_000n),
    elapsed: elapsedMs,
    setTimeout(fn, delayMs) {
      const id = setTimeout(fn, Math.max(0, delayMs));
      unrefTimer(id);
      return { cancel: () => clearTimeout(id) };
    },
    setInterval(fn, intervalMs) {
      const id = setInterval(fn, Math.max(1, intervalMs));
      unrefTimer(id);
      return { cancel: () => clearInterval(id) };
    },
  };
}

/** The same clock with the time of the group. */
export const withGroupTime = (clock: ClusterClock, time: GroupTime): ClusterClock => ({
  now: () => time.now(),
  monotonicNow: () => clock.monotonicNow(),
  elapsed: () => clock.elapsed(),
  setTimeout: (fn, delayMs) => clock.setTimeout(fn, delayMs),
  setInterval: (fn, intervalMs) => clock.setInterval(fn, intervalMs),
});

interface ScheduledTimer {
  readonly id: number;
  readonly fn: () => void;
  fireAt: number;
  readonly intervalMs: number | null;
  cancelled: boolean;
}

export class FakeClusterClock implements ClusterClock {
  private wallMs: number;
  private monoMs: number;
  /** By how much the clock was set, all in all. */
  private setMs = 0;
  private nextId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  constructor(initialWallMs = 1_700_000_000_000) {
    this.wallMs = initialWallMs;
    this.monoMs = 0;
  }

  now(): number {
    return this.wallMs;
  }

  monotonicNow(): number {
    return this.monoMs;
  }

  elapsed(): number {
    return this.wallMs - this.setMs;
  }

  pendingTimers(): number {
    return this.timers.size;
  }

  setTimeout(fn: () => void, delayMs: number): ClusterTimerHandle {
    const id = this.nextId++;
    const entry: ScheduledTimer = {
      id,
      fn,
      fireAt: this.monoMs + Math.max(0, delayMs),
      intervalMs: null,
      cancelled: false,
    };
    this.timers.set(id, entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        this.timers.delete(id);
      },
    };
  }

  setInterval(fn: () => void, intervalMs: number): ClusterTimerHandle {
    const id = this.nextId++;
    const step = Math.max(1, intervalMs);
    const entry: ScheduledTimer = {
      id,
      fn,
      fireAt: this.monoMs + step,
      intervalMs: step,
      cancelled: false,
    };
    this.timers.set(id, entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        this.timers.delete(id);
      },
    };
  }

  /** Advance both wall and monotonic clocks deterministically, firing due timers in chronological order. */
  advance(ms: number): void {
    const targetMono = this.monoMs + Math.max(0, ms);
    while (true) {
      let next: ScheduledTimer | null = null;
      for (const t of this.timers.values()) {
        if (!t.cancelled && t.fireAt <= targetMono) {
          if (!next || t.fireAt < next.fireAt) next = t;
        }
      }
      if (!next) break;
      const delta = next.fireAt - this.monoMs;
      this.monoMs = next.fireAt;
      this.wallMs += delta;
      if (next.intervalMs !== null) {
        next.fireAt += next.intervalMs;
      } else {
        this.timers.delete(next.id);
      }
      if (!next.cancelled) next.fn();
    }
    const rem = targetMono - this.monoMs;
    this.monoMs = targetMono;
    this.wallMs += rem;
  }

  /** Advance ONLY wall clock (simulating laptop/host suspend without monotonic progress). */
  advanceWallOnly(ms: number): void {
    this.wallMs += ms;
  }

  /** Somebody sets the clock of the computer forward by this, or back. No time passes with it. */
  setForward(ms: number): void {
    this.wallMs += ms;
    this.setMs += ms;
  }
}

// ---------------------------------------------------------------------------
// Lamport Logical Clock & Vector Clock (Causality, Merge & Deterministic Tie-Break)
// ---------------------------------------------------------------------------

export interface LamportTimestamp {
  readonly time: number;
  readonly nodeId: string;
}

export class LamportClock {
  private counter: number;

  constructor(
    readonly nodeId: string,
    initialTime = 0,
  ) {
    if (!nodeId.trim()) throw new Error('LamportClock nodeId cannot be empty');
    const safeInitial = Number.isFinite(initialTime) && initialTime >= 0
      ? Math.min(Math.floor(initialTime), Number.MAX_SAFE_INTEGER)
      : 0;
    this.counter = safeInitial;
  }

  value(): number {
    return this.counter;
  }

  /** Advance logical clock for a local event or outbound message. */
  tick(): LamportTimestamp {
    if (this.counter < Number.MAX_SAFE_INTEGER) {
      this.counter += 1;
    }
    return { time: this.counter, nodeId: this.nodeId };
  }

  /** Merge an incoming remote Lamport timestamp: `max(local, remote) + 1` (saturated at `MAX_SAFE_INTEGER`). */
  receive(remoteTime: number): LamportTimestamp {
    const safeRemote =
      Number.isFinite(remoteTime) && remoteTime >= 0
        ? Math.min(Math.floor(remoteTime), Number.MAX_SAFE_INTEGER)
        : 0;
    const base = Math.max(this.counter, safeRemote);
    this.counter = base >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : base + 1;
    return { time: this.counter, nodeId: this.nodeId };
  }
}

/** Total deterministic ordering over Lamport timestamps (`< 0` means `a` precedes `b`). */
export function compareLamport(a: LamportTimestamp, b: LamportTimestamp): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  if (a.nodeId === b.nodeId) return 0;
  return a.nodeId < b.nodeId ? -1 : 1;
}

export type VectorClock = Readonly<Record<string, number>>;
export type CausalRelation = 'equal' | 'before' | 'after' | 'concurrent';

const VECTOR_CLOCK_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeVectorClockKey(key: string): boolean {
  return key.length > 0 && !VECTOR_CLOCK_PROTOTYPE_KEYS.has(key);
}

function readVectorClockEntry(clock: VectorClock, key: string): number {
  if (!isSafeVectorClockKey(key) || !Object.prototype.hasOwnProperty.call(clock, key)) {
    return 0;
  }
  const value = clock[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER)
    : 0;
}

/** Pointwise maximum merge of two vector clocks (commutative, associative, idempotent). */
export function mergeVectorClocks(a: VectorClock, b: VectorClock): VectorClock {
  const merged: Record<string, number> = {};
  for (const [k, v] of Object.entries(a)) {
    if (!isSafeVectorClockKey(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      merged[k] = Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER);
    }
  }
  for (const [k, v] of Object.entries(b)) {
    if (!isSafeVectorClockKey(k)) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    const iv = Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER);
    const prev = Object.prototype.hasOwnProperty.call(merged, k) ? merged[k]! : 0;
    if (iv > prev) merged[k] = iv;
  }
  return merged;
}

/**
 * Determine causal ordering between two vector clocks:
 * - `'equal'`: identical for every node
 * - `'before'`: `a` strictly happens-before `b` (`a <= b` and `a != b`)
 * - `'after'`: `b` strictly happens-before `a`
 * - `'concurrent'`: incomparable concurrent events
 */
export function compareVectorClocks(a: VectorClock, b: VectorClock): CausalRelation {
  const keys = new Set<string>();
  for (const k of Object.keys(a)) {
    if (isSafeVectorClockKey(k)) keys.add(k);
  }
  for (const k of Object.keys(b)) {
    if (isSafeVectorClockKey(k)) keys.add(k);
  }
  let aLess = false;
  let bLess = false;
  for (const k of keys) {
    const va = readVectorClockEntry(a, k);
    const vb = readVectorClockEntry(b, k);
    if (va < vb) aLess = true;
    else if (va > vb) bLess = true;
    if (aLess && bLess) return 'concurrent';
  }
  if (!aLess && !bLess) return 'equal';
  return aLess ? 'before' : 'after';
}

export function happensBefore(a: VectorClock, b: VectorClock): boolean {
  return compareVectorClocks(a, b) === 'before';
}

export function areConcurrent(a: VectorClock, b: VectorClock): boolean {
  return compareVectorClocks(a, b) === 'concurrent';
}

/**
 * Deterministic total tie-breaker over `(clock, nodeId)`:
 * - Respects causal order when one clock happens-before the other (`< 0` means `a` precedes `b`).
 * - When concurrent, orders deterministically by sum of ticks, then canonical entry comparison, then `nodeId`.
 */
export function breakVectorTie(
  a: { readonly clock: VectorClock; readonly nodeId: string },
  b: { readonly clock: VectorClock; readonly nodeId: string },
): number {
  const rel = compareVectorClocks(a.clock, b.clock);
  if (rel === 'before') return -1;
  if (rel === 'after') return 1;
  if (rel === 'equal') {
    if (a.nodeId === b.nodeId) return 0;
    return a.nodeId < b.nodeId ? -1 : 1;
  }
  // Concurrent: deterministic total order
  const allKeys = [
    ...new Set([
      ...Object.keys(a.clock).filter(isSafeVectorClockKey),
      ...Object.keys(b.clock).filter(isSafeVectorClockKey),
    ]),
  ].sort();
  let sumA = 0n;
  let sumB = 0n;
  for (const k of allKeys) {
    sumA += BigInt(readVectorClockEntry(a.clock, k));
    sumB += BigInt(readVectorClockEntry(b.clock, k));
  }
  if (sumA !== sumB) return sumA < sumB ? -1 : 1;
  for (const k of allKeys) {
    const va = readVectorClockEntry(a.clock, k);
    const vb = readVectorClockEntry(b.clock, k);
    if (va !== vb) return va < vb ? -1 : 1;
  }
  if (a.nodeId === b.nodeId) return 0;
  return a.nodeId < b.nodeId ? -1 : 1;
}

export class VectorClockTracker {
  private readonly clock = new Map<string, number>();

  constructor(
    readonly nodeId: string,
    initial?: VectorClock,
  ) {
    if (!nodeId.trim() || !isSafeVectorClockKey(nodeId)) {
      throw new Error('VectorClockTracker nodeId cannot be empty or a reserved prototype key');
    }
    if (initial) {
      for (const [k, v] of Object.entries(mergeVectorClocks({}, initial))) {
        this.clock.set(k, v);
      }
    }
  }

  get(nodeId: string): number {
    if (!isSafeVectorClockKey(nodeId)) return 0;
    return this.clock.get(nodeId) ?? 0;
  }

  snapshot(): VectorClock {
    const out: Record<string, number> = {};
    for (const [k, v] of this.clock.entries()) {
      out[k] = v;
    }
    return out;
  }

  /** Increment this node's own entry for a local event and return an immutable snapshot. */
  tick(): VectorClock {
    const cur = this.clock.get(this.nodeId) ?? 0;
    this.clock.set(this.nodeId, cur >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : cur + 1);
    return this.snapshot();
  }

  /** Merge a remote vector clock and advance this node's own entry by 1. */
  receive(remote: VectorClock): VectorClock {
    const merged = mergeVectorClocks(this.snapshot(), remote);
    this.clock.clear();
    for (const [k, v] of Object.entries(merged)) {
      this.clock.set(k, v);
    }
    const cur = this.clock.get(this.nodeId) ?? 0;
    this.clock.set(this.nodeId, cur >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : cur + 1);
    return this.snapshot();
  }

  /** Merge a remote vector clock without advancing local counter (passive gossip observation). */
  merge(remote: VectorClock): VectorClock {
    const merged = mergeVectorClocks(this.snapshot(), remote);
    this.clock.clear();
    for (const [k, v] of Object.entries(merged)) {
      this.clock.set(k, v);
    }
    return this.snapshot();
  }
}
