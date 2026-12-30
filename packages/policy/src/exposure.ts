/**
 * Which outside text a session has read, and where a turn begins.
 *
 * Lists the places a session has read outside text from (web page, inbound email, external
 * webhook, MCP tool result), across restarts when backed by SQLite `ExposurePersistenceStore`,
 * until the owner clears the list. A session can read from as many places as it needs; each is
 * listed once, with its first time. The list says where text came from. It is no reason to ask
 * about, refuse or hold back anything the session does.
 */

export interface ConversationExposure {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

export interface ExposurePersistenceStore {
  loadAll(): ReadonlyArray<{ readonly sessionId: string; readonly surface: string; readonly origin: string; readonly at: number }>;
  save(sessionId: string, entry: ConversationExposure): void;
  /** Give a session every entry of another that it does not hold yet. */
  copySession(fromSessionId: string, toSessionId: string): void;
  deleteSession(sessionId: string): void;
}

interface SessionExposures {
  readonly entries: ConversationExposure[];
  readonly keys: Set<string>;
}

export class ExposureTracker {
  private readonly bySession = new Map<string, SessionExposures>();
  private readonly store?: ExposurePersistenceStore | undefined;

  constructor(store?: ExposurePersistenceStore) {
    this.store = store;
    for (const { sessionId, surface, origin, at } of store?.loadAll() ?? []) {
      this.add(sessionId, { surface, origin, at });
    }
  }

  private add(sessionId: string, entry: ConversationExposure): boolean {
    let held = this.bySession.get(sessionId);
    const key = `${entry.surface}\0${entry.origin}`;
    if (held?.keys.has(key)) return false;
    if (!held) {
      held = { entries: [], keys: new Set() };
      this.bySession.set(sessionId, held);
    }
    held.keys.add(key);
    held.entries.push(entry);
    return true;
  }

  /** What is stored of this session has come from another machine. */
  readAgain(sessionId: string): void {
    this.bySession.delete(sessionId);
    for (const { sessionId: of, surface, origin, at } of this.store?.loadAll() ?? []) {
      if (of === sessionId) this.add(sessionId, { surface, origin, at });
    }
  }

  record(sessionId: string, surface: string, origin: string): void {
    const entry: ConversationExposure = { surface, origin, at: Date.now() };
    if (this.add(sessionId, entry)) this.store?.save(sessionId, entry);
  }

  /** Propagate parent session exposure into a spawned subagent or forked session. */
  inherit(parentSessionId: string, childSessionId: string): void {
    let isNew = false;
    for (const entry of [...this.get(parentSessionId)]) {
      if (this.add(childSessionId, entry)) isNew = true;
    }
    if (isNew) this.store?.copySession(parentSessionId, childSessionId);
  }

  get(sessionId: string): readonly ConversationExposure[] {
    return this.bySession.get(sessionId)?.entries ?? [];
  }

  isExposed(sessionId: string): boolean {
    return this.bySession.has(sessionId);
  }

  hasAnyExposed(): boolean {
    return this.bySession.size > 0;
  }

  /**
   * Explicitly clear exposure when the owner explicitly acknowledges/resets the session's
   * untrusted-content boundary (NEVER cleared automatically by background/channel turns).
   */
  resetOnOwnerTurn(sessionId: string, explicitOwnerReset: boolean): boolean {
    if (!explicitOwnerReset) return false;
    const existed = this.bySession.delete(sessionId);
    if (existed) this.store?.deleteSession(sessionId);
    return existed;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.store?.deleteSession(sessionId);
  }
}
