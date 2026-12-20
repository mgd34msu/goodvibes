/**
 * Reference-counted work signals (`activeTurns`, `activeRemoteSessions`,
 * `activeClusterWork`, `activeSchedules`) plus named work holds.
 */
import { redactLocalText } from '@goodvibes/redaction';
import type { WorkSignalKind, WorkSignalsSnapshot } from './types.ts';

interface KeyedSignalEntry {
  reason: string;
  readonly startedAt: number;
  capped: boolean;
}

interface CategoryState {
  anonymousCount: number;
  anonymousReason: string | null;
  anonymousStartedAt: number | null;
  anonymousCapped: boolean;
  readonly keyed: Map<string, KeyedSignalEntry>;
}

const MAX_ANONYMOUS_COUNT = 10_000;
const MAX_KEYED_SIGNALS_PER_CATEGORY = 256;
const MAX_NAMED_HOLDS = 256;

const WORK_SIGNAL_KINDS: readonly WorkSignalKind[] = [
  'activeTurns',
  'activeRemoteSessions',
  'activeClusterWork',
  'activeSchedules',
];

const DEFAULT_CATEGORY_LABELS: Record<WorkSignalKind, { readonly singular: string; readonly plural: string }> = {
  activeTurns: { singular: 'active turn', plural: 'active turns' },
  activeRemoteSessions: { singular: 'active remote session', plural: 'active remote sessions' },
  activeClusterWork: { singular: 'active cluster job', plural: 'active cluster jobs' },
  activeSchedules: { singular: 'active scheduled run', plural: 'active scheduled runs' },
};

function makeCategory(): CategoryState {
  return {
    anonymousCount: 0,
    anonymousReason: null,
    anonymousStartedAt: null,
    anonymousCapped: false,
    keyed: new Map<string, KeyedSignalEntry>(),
  };
}

/**
 * Reference-counted tracker for all active GoodVibes work categories and
 * arbitrary named holds. Overlapping work increments/decrements naturally so
 * the OS inhibitor releases exactly when the last active signal drains.
 */
export class WorkSignalTracker {
  private readonly categories: Record<WorkSignalKind, CategoryState> = {
    activeTurns: makeCategory(),
    activeRemoteSessions: makeCategory(),
    activeClusterWork: makeCategory(),
    activeSchedules: makeCategory(),
  };

  private readonly namedHolds = new Map<string, { readonly reason: string; readonly startedAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Set an exact count for a work-signal category (clears keyed entries for that category). */
  setCount(kind: WorkSignalKind, count: number, reason?: string): number {
    const state = this.categories[kind];
    const safeCount = Number.isFinite(count) ? Math.max(0, Math.min(MAX_ANONYMOUS_COUNT, Math.floor(count))) : 0;
    const prevAnonymousCount = state.anonymousCount;
    state.keyed.clear();
    state.anonymousCount = safeCount;
    if (safeCount === 0) {
      state.anonymousReason = null;
      state.anonymousStartedAt = null;
      state.anonymousCapped = false;
    } else {
      state.anonymousReason = reason?.trim() ? redactLocalText(reason.trim()) : null;
      if (prevAnonymousCount === 0 || safeCount > prevAnonymousCount || state.anonymousStartedAt === null) {
        state.anonymousStartedAt = this.now();
        state.anonymousCapped = false;
      }
    }
    return this.countFor(kind);
  }

  /** Increment a work-signal category (idempotent per `id` when `id` is supplied). */
  increment(kind: WorkSignalKind, id?: string, reason?: string): number {
    const state = this.categories[kind];
    const cleanReason = reason?.trim() ? redactLocalText(reason.trim()) : undefined;
    if (id !== undefined && id.trim().length > 0) {
      const key = id.trim();
      const existing = state.keyed.get(key);
      if (existing) {
        if (cleanReason) existing.reason = cleanReason;
      } else {
        if (state.keyed.size >= MAX_KEYED_SIGNALS_PER_CATEGORY) {
          for (const [k, entry] of state.keyed.entries()) {
            if (entry.capped) {
              state.keyed.delete(k);
              break;
            }
          }
        }
        if (state.keyed.size >= MAX_KEYED_SIGNALS_PER_CATEGORY) {
          throw new Error(`Maximum active keyed work signals (${MAX_KEYED_SIGNALS_PER_CATEGORY}) reached for ${kind}`);
        }
        state.keyed.set(key, {
          reason: cleanReason ?? `${DEFAULT_CATEGORY_LABELS[kind].singular} ${key}`,
          startedAt: this.now(),
          capped: false,
        });
      }
    } else {
      const wasZeroOrCapped = state.anonymousCount === 0 || state.anonymousCapped;
      state.anonymousCount = Math.min(MAX_ANONYMOUS_COUNT, state.anonymousCount + 1);
      if (cleanReason) state.anonymousReason = cleanReason;
      if (wasZeroOrCapped || state.anonymousStartedAt === null) {
        state.anonymousStartedAt = this.now();
        state.anonymousCapped = false;
      }
    }
    return this.countFor(kind);
  }

  /** Decrement a work-signal category (never drops below zero). */
  decrement(kind: WorkSignalKind, id?: string): number {
    const state = this.categories[kind];
    if (id !== undefined && id.trim().length > 0) {
      state.keyed.delete(id.trim());
    } else if (state.anonymousCount > 0) {
      state.anonymousCount -= 1;
      if (state.anonymousCount === 0) {
        state.anonymousReason = null;
        state.anonymousStartedAt = null;
        state.anonymousCapped = false;
      }
    } else if (state.keyed.size > 0) {
      const firstKey = state.keyed.keys().next().value;
      if (firstKey !== undefined) state.keyed.delete(firstKey);
    }
    return this.countFor(kind);
  }

  /** Idempotently hold a named work reason. */
  holdNamed(id: string, reason: string, evictableIds?: Set<string>): boolean {
    const key = id.trim();
    if (!key) return false;
    const cleanReason = redactLocalText(reason.trim() || 'work running');
    const existing = this.namedHolds.get(key);
    if (!existing && this.namedHolds.size >= MAX_NAMED_HOLDS && evictableIds && evictableIds.size > 0) {
      for (const candidate of this.namedHolds.keys()) {
        if (evictableIds.has(candidate)) {
          this.namedHolds.delete(candidate);
          evictableIds.delete(candidate);
          break;
        }
      }
    }
    if (!existing && this.namedHolds.size >= MAX_NAMED_HOLDS) {
      throw new Error(`Maximum named work holds (${MAX_NAMED_HOLDS}) reached`);
    }
    this.namedHolds.set(key, {
      reason: cleanReason,
      startedAt: existing?.startedAt ?? this.now(),
    });
    return true;
  }

  /** Release a named work hold. Returns true if it was held. */
  releaseNamed(id: string): boolean {
    return this.namedHolds.delete(id.trim());
  }

  /** Timestamp when a named work hold started, if active. */
  getNamedStartedAt(id: string): number | undefined {
    return this.namedHolds.get(id.trim())?.startedAt;
  }

  /** Iterate active named hold entries. */
  namedEntries(): ReadonlyArray<readonly [string, { readonly reason: string; readonly startedAt: number }]> {
    return [...this.namedHolds.entries()];
  }

  countFor(kind: WorkSignalKind): number {
    const state = this.categories[kind];
    return state.anonymousCount + state.keyed.size;
  }

  snapshot(): WorkSignalsSnapshot {
    const activeTurns = this.countFor('activeTurns');
    const activeRemoteSessions = this.countFor('activeRemoteSessions');
    const activeClusterWork = this.countFor('activeClusterWork');
    const activeSchedules = this.countFor('activeSchedules');
    const namedHolds = [...this.namedHolds.entries()].map(([id, entry]) => ({
      id,
      reason: entry.reason,
    }));
    const totalActive =
      activeTurns + activeRemoteSessions + activeClusterWork + activeSchedules + namedHolds.length;
    return {
      activeTurns,
      activeRemoteSessions,
      activeClusterWork,
      activeSchedules,
      namedHolds,
      totalActive,
    };
  }

  /** Mark any category work signals (anonymous or keyed) that have exceeded `capMs` as capped. */
  capExpiredCategories(nowMs: number, capMs: number): number {
    let newlyCapped = 0;
    for (const kind of WORK_SIGNAL_KINDS) {
      const state = this.categories[kind];
      if (
        state.anonymousCount > 0
        && !state.anonymousCapped
        && state.anonymousStartedAt !== null
        && nowMs - state.anonymousStartedAt >= capMs
      ) {
        state.anonymousCapped = true;
        newlyCapped += 1;
      }
      for (const entry of state.keyed.values()) {
        if (!entry.capped && nowMs - entry.startedAt >= capMs) {
          entry.capped = true;
          newlyCapped += 1;
        }
      }
    }
    return newlyCapped;
  }

  /** True if any active category work signal (anonymous or keyed) is currently capped. */
  hasCappedCategorySignals(): boolean {
    for (const kind of WORK_SIGNAL_KINDS) {
      const state = this.categories[kind];
      if (state.anonymousCount > 0 && state.anonymousCapped) return true;
      for (const entry of state.keyed.values()) {
        if (entry.capped) return true;
      }
    }
    return false;
  }

  /** Earliest `startedAt` timestamp among all active uncapped work signals (category + named). */
  earliestUncappedStartedAt(excludedNamedIds?: ReadonlySet<string>): number | null {
    let earliest: number | null = null;
    const consider = (ts: number): void => {
      if (earliest === null || ts < earliest) earliest = ts;
    };
    for (const kind of WORK_SIGNAL_KINDS) {
      const state = this.categories[kind];
      if (state.anonymousCount > 0 && !state.anonymousCapped && state.anonymousStartedAt !== null) {
        consider(state.anonymousStartedAt);
      }
      for (const entry of state.keyed.values()) {
        if (!entry.capped) consider(entry.startedAt);
      }
    }
    for (const [id, entry] of this.namedHolds.entries()) {
      if (excludedNamedIds?.has(id)) continue;
      consider(entry.startedAt);
    }
    return earliest;
  }

  /** Human-readable redacted reasons for all active uncapped work signals. */
  activeReasons(excludedNamedIds?: ReadonlySet<string>): string[] {
    const reasons: string[] = [];
    for (const kind of WORK_SIGNAL_KINDS) {
      const state = this.categories[kind];
      const labels = DEFAULT_CATEGORY_LABELS[kind];
      if (state.anonymousCount > 0 && !state.anonymousCapped) {
        if (state.anonymousReason) {
          reasons.push(state.anonymousReason);
        } else {
          reasons.push(
            `${state.anonymousCount} ${state.anonymousCount === 1 ? labels.singular : labels.plural}`,
          );
        }
      }
      for (const entry of state.keyed.values()) {
        if (entry.capped) continue;
        reasons.push(entry.reason);
      }
    }
    for (const [id, entry] of this.namedHolds.entries()) {
      if (excludedNamedIds?.has(id)) continue;
      reasons.push(entry.reason);
    }
    return reasons;
  }

  hasActiveWork(excludedNamedIds?: ReadonlySet<string>): boolean {
    for (const kind of WORK_SIGNAL_KINDS) {
      const state = this.categories[kind];
      if (state.anonymousCount > 0 && !state.anonymousCapped) return true;
      for (const entry of state.keyed.values()) {
        if (!entry.capped) return true;
      }
    }
    for (const id of this.namedHolds.keys()) {
      if (!excludedNamedIds?.has(id)) return true;
    }
    return false;
  }

  clear(): void {
    for (const state of Object.values(this.categories)) {
      state.anonymousCount = 0;
      state.anonymousReason = null;
      state.anonymousStartedAt = null;
      state.anonymousCapped = false;
      state.keyed.clear();
    }
    this.namedHolds.clear();
  }
}
