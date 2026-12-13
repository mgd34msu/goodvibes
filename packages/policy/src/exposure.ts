/**
 * Untrusted-content exposure & turn-boundary tracking lifted from v3
 * (`security/conversation-exposure.ts` + `security/turn-boundary.ts`).
 *
 * When a session reads untrusted external text (web page, inbound email, external
 * webhook, MCP tool result), it becomes exposed and stays exposed across restarts
 * (when backed by SQLite `ExposurePersistenceStore`) until explicitly cleared by the
 * owner or a new session is started. Automated/background/channel inputs NEVER clear exposure.
 */

export interface ConversationExposure {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

export interface ExposurePersistenceStore {
  loadAll(): ReadonlyArray<{ readonly sessionId: string; readonly surface: string; readonly origin: string; readonly at: number }>;
  save(sessionId: string, entry: ConversationExposure): void;
  deleteSession(sessionId: string): void;
}

const MAX_EXPOSURES_PER_SESSION = 16;
const OVERFLOW_SENTINEL_SURFACE = '__overflow__';
const OVERFLOW_SENTINEL_ORIGIN = 'truncated';

export class ExposureTracker {
  private readonly bySession = new Map<string, ConversationExposure[]>();
  private readonly revisions = new Map<string, number>();
  private readonly overflowed = new Set<string>();
  private readonly store?: ExposurePersistenceStore | undefined;

  constructor(store?: ExposurePersistenceStore) {
    this.store = store;
    if (store) {
      for (const row of store.loadAll()) {
        if (row.surface === OVERFLOW_SENTINEL_SURFACE && row.origin === OVERFLOW_SENTINEL_ORIGIN) {
          this.overflowed.add(row.sessionId);
          this.bumpRevision(row.sessionId);
          continue;
        }
        const list = this.bySession.get(row.sessionId) ?? [];
        if (list.some((e) => e.surface === row.surface && e.origin === row.origin)) continue;
        if (list.length < MAX_EXPOSURES_PER_SESSION) {
          list.push({ surface: row.surface, origin: row.origin, at: row.at });
          this.bySession.set(row.sessionId, list);
          this.bumpRevision(row.sessionId);
        } else {
          this.overflowed.add(row.sessionId);
          this.bumpRevision(row.sessionId);
        }
      }
    }
  }

  private bumpRevision(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
  }

  /** Monotonic per-session revision incremented on every exposure state change (invalidates semantic verdict caches). */
  getRevision(sessionId: string): number {
    return this.revisions.get(sessionId) ?? 0;
  }

  record(sessionId: string, surface: string, origin: string): void {
    const list = this.bySession.get(sessionId) ?? [];
    if (list.some((e) => e.surface === surface && e.origin === origin)) return;
    if (list.length < MAX_EXPOSURES_PER_SESSION) {
      const entry: ConversationExposure = { surface, origin, at: Date.now() };
      list.push(entry);
      this.bySession.set(sessionId, list);
      this.bumpRevision(sessionId);
      this.store?.save(sessionId, entry);
    } else {
      // Fail-closed: record and persist monotonic overflow so semantic taint cannot assume full coverage across restarts
      const newlyOverflowed = !this.overflowed.has(sessionId);
      this.overflowed.add(sessionId);
      this.bumpRevision(sessionId);
      if (newlyOverflowed) {
        this.store?.save(sessionId, {
          surface: OVERFLOW_SENTINEL_SURFACE,
          origin: OVERFLOW_SENTINEL_ORIGIN,
          at: Date.now(),
        });
      }
    }
  }

  /** True when one or more distinct exposures exceeded MAX_EXPOSURES_PER_SESSION and could not be retained individually. */
  isIncomplete(sessionId: string): boolean {
    return this.overflowed.has(sessionId);
  }

  /** Propagate parent session exposure into a spawned subagent or forked session. */
  inherit(parentSessionId: string, childSessionId: string): void {
    const parent = this.bySession.get(parentSessionId);
    if (parent && parent.length > 0) {
      for (const entry of parent) {
        this.record(childSessionId, entry.surface, entry.origin);
      }
    }
    if (this.overflowed.has(parentSessionId)) {
      const newlyOverflowed = !this.overflowed.has(childSessionId);
      this.overflowed.add(childSessionId);
      this.bumpRevision(childSessionId);
      if (newlyOverflowed) {
        this.store?.save(childSessionId, {
          surface: OVERFLOW_SENTINEL_SURFACE,
          origin: OVERFLOW_SENTINEL_ORIGIN,
          at: Date.now(),
        });
      }
    }
  }

  get(sessionId: string): readonly ConversationExposure[] {
    return this.bySession.get(sessionId) ?? [];
  }

  isExposed(sessionId: string): boolean {
    return (this.bySession.get(sessionId)?.length ?? 0) > 0 || this.overflowed.has(sessionId);
  }

  hasAnyExposed(): boolean {
    if (this.overflowed.size > 0) return true;
    for (const list of this.bySession.values()) {
      if (list.length > 0) return true;
    }
    return false;
  }

  /**
   * Explicitly clear exposure when the owner explicitly acknowledges/resets the session's
   * untrusted-content boundary (NEVER cleared automatically by background/channel turns).
   */
  resetOnOwnerTurn(sessionId: string, explicitOwnerReset: boolean): boolean {
    if (!explicitOwnerReset) return false;
    const hadEntries = this.bySession.delete(sessionId);
    const hadOverflow = this.overflowed.delete(sessionId);
    const existed = hadEntries || hadOverflow;
    if (existed) {
      this.bumpRevision(sessionId);
      this.store?.deleteSession(sessionId);
    }
    return existed;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.overflowed.delete(sessionId);
    this.bumpRevision(sessionId);
    this.store?.deleteSession(sessionId);
  }
}
