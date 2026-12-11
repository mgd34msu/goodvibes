/**
 * Untrusted-content exposure & turn-boundary tracking lifted from v3
 * (`security/conversation-exposure.ts` + `security/turn-boundary.ts`).
 *
 * When a session reads untrusted external text (web page, inbound email, external
 * webhook), it becomes exposed for the remainder of the current untrusted window.
 * Only an explicit fresh owner request (`resetOnOwnerTurn`) clears the turn window;
 * automated/background/channel inputs NEVER clear exposure.
 */

export interface ConversationExposure {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

const MAX_EXPOSURES_PER_SESSION = 16;

export class ExposureTracker {
  private readonly bySession = new Map<string, ConversationExposure[]>();

  record(sessionId: string, surface: string, origin: string): void {
    const list = this.bySession.get(sessionId) ?? [];
    if (list.some((e) => e.surface === surface && e.origin === origin)) return;
    if (list.length < MAX_EXPOSURES_PER_SESSION) {
      list.push({ surface, origin, at: Date.now() });
      this.bySession.set(sessionId, list);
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

  /** Only a fresh explicit owner turn resets the session's untrusted-content window. */
  resetOnOwnerTurn(sessionId: string, explicitOwnerRequest: boolean): boolean {
    if (!explicitOwnerRequest) return false;
    return this.bySession.delete(sessionId);
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
