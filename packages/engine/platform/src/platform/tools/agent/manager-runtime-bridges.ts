import type { ConversationMessageSnapshot } from '../../core/conversation.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';

/**
 * Live and bounded-frozen conversation-snapshot bridge for fleet agents.
 * While an agent runs, snapshots are read on demand from its registered live source;
 * once released, a single final snapshot is retained in an LRU ring bounded by `retention`.
 */
export class AgentConversationBridge {
  private readonly sources = new Map<string, (last?: number) => ConversationMessageSnapshot[]>();
  private readonly frozenSnapshots = new Map<string, ConversationMessageSnapshot[]>();

  constructor(private readonly retention: number) {}

  register(agentId: string, source: (last?: number) => ConversationMessageSnapshot[]): void {
    this.sources.set(agentId, source);
  }

  release(agentId: string): void {
    const source = this.sources.get(agentId);
    if (!source) return;
    this.sources.delete(agentId);
    let finalSnapshot: ConversationMessageSnapshot[];
    try {
      finalSnapshot = source();
    } catch (error) {
      logger.warn('AgentManager: conversation source threw on release', { agentId, error: summarizeError(error) });
      return;
    }
    // Re-insert at the end (freshest) even if already present, so the ring's
    // insertion order tracks recency of completion, not first appearance.
    this.frozenSnapshots.delete(agentId);
    this.frozenSnapshots.set(agentId, finalSnapshot);
    while (this.frozenSnapshots.size > this.retention) {
      const oldestKey = this.frozenSnapshots.keys().next().value;
      if (oldestKey === undefined) break;
      this.frozenSnapshots.delete(oldestKey);
    }
  }

  getSnapshot(agentId: string, options: { readonly last?: number | undefined } = {}): ConversationMessageSnapshot[] {
    const last = options.last !== undefined ? Math.max(0, Math.floor(options.last)) : undefined;
    const liveSource = this.sources.get(agentId);
    if (liveSource) {
      try {
        return liveSource(last);
      } catch (error) {
        logger.warn('AgentManager: conversation source threw', { agentId, error: summarizeError(error) });
        return [];
      }
    }
    const frozen = this.frozenSnapshots.get(agentId) ?? [];
    return last === undefined ? frozen : frozen.slice(frozen.length - Math.min(last, frozen.length));
  }

  /** Build an honest prior-context summary from the frozen transcript tail for a wake. */
  summarizeTranscriptTailForWake(agentId: string): string | undefined {
    const snapshot = this.getSnapshot(agentId);
    if (!snapshot || snapshot.length === 0) return undefined;
    const tail = snapshot.slice(-6).map((message) => {
      const raw = (message as { content?: unknown }).content;
      const text = typeof raw === 'string' ? raw : '[structured content]';
      const preview = text.replace(/\s+/g, ' ').trim().slice(0, 200);
      return `${message.role}: ${preview}`;
    });
    return `Prior run before this steer, last ${tail.length} transcript message(s):\n${tail.join('\n')}`;
  }

  delete(agentId: string): void {
    this.sources.delete(agentId);
    this.frozenSnapshots.delete(agentId);
  }

  clear(): void {
    this.sources.clear();
    this.frozenSnapshots.clear();
  }
}

/**
 * Cooperative cancellation bridge pairing external orchestration signals with
 * manager-owned AbortControllers so either source aborts in-flight work.
 */
export class AgentCancellationBridge {
  private readonly externalSignals = new Map<string, AbortSignal>();
  private readonly combinedSignals = new Map<string, { external: AbortSignal; owned: AbortSignal; signal: AbortSignal }>();
  private readonly ownedControllers = new Map<string, AbortController>();

  register(agentId: string, signal: AbortSignal): void {
    this.externalSignals.set(agentId, signal);
    this.combinedSignals.delete(agentId);
  }

  release(agentId: string, hasLiveExecution: boolean, expectedSignal?: AbortSignal): void {
    if (expectedSignal !== undefined && this.externalSignals.get(agentId) !== expectedSignal) return;
    this.externalSignals.delete(agentId);
    this.combinedSignals.delete(agentId);
    // A delayed prior phase release must not delete a newly admitted wake's
    // owned controller. Its actual execution settlement reclaims that itself.
    if (!hasLiveExecution) this.ownedControllers.delete(agentId);
  }

  get(agentId: string): AbortSignal | undefined {
    const external = this.externalSignals.get(agentId);
    let controller = this.ownedControllers.get(agentId);
    if (!controller) {
      controller = new AbortController();
      this.ownedControllers.set(agentId, controller);
    }
    if (external) {
      const retained = this.combinedSignals.get(agentId);
      if (retained?.external === external && retained.owned === controller.signal) return retained.signal;
      const signal = AbortSignal.any([external, controller.signal]);
      this.combinedSignals.set(agentId, { external, owned: controller.signal, signal });
      return signal;
    }
    return controller.signal;
  }

  setOwnedController(agentId: string, controller: AbortController): void {
    this.ownedControllers.set(agentId, controller);
  }

  abortOwnedController(agentId: string): void {
    let controller = this.ownedControllers.get(agentId);
    if (!controller) {
      controller = new AbortController();
      this.ownedControllers.set(agentId, controller);
    }
    controller.abort();
  }

  clearAbortedExternal(agentId: string): void {
    if (this.externalSignals.get(agentId)?.aborted) this.externalSignals.delete(agentId);
  }

  deleteOwned(agentId: string): void {
    this.ownedControllers.delete(agentId);
    this.combinedSignals.delete(agentId);
  }

  deleteAll(agentId: string): void {
    this.externalSignals.delete(agentId);
    this.combinedSignals.delete(agentId);
    this.ownedControllers.delete(agentId);
  }
}
