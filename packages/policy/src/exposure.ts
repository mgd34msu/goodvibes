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

export class ExposureTracker {
  private readonly bySession = new Map<string, ConversationExposure[]>();
  private readonly revisions = new Map<string, number>();
  private readonly store?: ExposurePersistenceStore | undefined;

  constructor(store?: ExposurePersistenceStore) {
    this.store = store;
    if (store) {
      for (const row of store.loadAll()) {
        const list = this.bySession.get(row.sessionId) ?? [];
        if (list.length < MAX_EXPOSURES_PER_SESSION && !list.some((e) => e.surface === row.surface && e.origin === row.origin)) {
          list.push({ surface: row.surface, origin: row.origin, at: row.at });
          this.bySession.set(row.sessionId, list);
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
    }
  }

  /** Propagate parent session exposure into a spawned subagent or forked session. */
  inherit(parentSessionId: string, childSessionId: string): void {
    const parent = this.bySession.get(parentSessionId);
    if (!parent || parent.length === 0) return;
    for (const entry of parent) {
      this.record(childSessionId, entry.surface, entry.origin);
    }
  }

  get(sessionId: string): readonly ConversationExposure[] {
    return this.bySession.get(sessionId) ?? [];
  }

  isExposed(sessionId: string): boolean {
    return (this.bySession.get(sessionId)?.length ?? 0) > 0;
  }

  hasAnyExposed(): boolean {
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
    const existed = this.bySession.delete(sessionId);
    if (existed) {
      this.bumpRevision(sessionId);
      this.store?.deleteSession(sessionId);
    }
    return existed;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.bumpRevision(sessionId);
    this.store?.deleteSession(sessionId);
  }
}
