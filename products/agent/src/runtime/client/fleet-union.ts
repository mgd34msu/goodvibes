/**
 * fleet-union.ts, the Activity modal shows work running anywhere, not only
 * the sub-agents this process spawned.
 *
 * This Agent's `processRegistry` answers for the agents, chains, workflows and
 * background processes started in THIS process. The daemon runs its own,
 * scheduled jobs, channel-driven runs, work other surfaces submitted, and none
 * of it appears in a registry this process owns.
 *
 * The policy lives in the platform's client seam:
 * `createDaemonFleetRowsPoller` (poll cadence, and keeping the last known rows
 * when a poll fails, so one bad request does not make half the fleet blink out)
 * and `mergeFleetNodes` (local-first, deduped by node id). This module is the
 * Agent's binding of it: a node source the renderer reads, and a stop handle
 * shutdown calls.
 *
 * Local rows win on a shared id. They are live, the registry pushes on every
 * state change, while the daemon's copy arrives on an interval and is
 * necessarily staler.
 *
 * Reading only. Every act the Activity modal can lead to (interrupt, resume, kill,
 * steer) reaches a child process of this one, and a daemon row has no child
 * here to signal; the Agent drives the daemon's own verbs for the acts the
 * daemon serves.
 */
import {
  createFleetUnionRowsPoller,
  DEFAULT_FLEET_REFRESH_MS,
  mergeFleetNodes,
  type DaemonVerbCaller,
} from '@goodvibes/engine/platform/platform/runtime/client';
import type { ProcessNode } from '@goodvibes/engine/platform/platform/runtime/fleet';
import type { logger } from '@goodvibes/engine/platform/platform/utils';

export { DEFAULT_FLEET_REFRESH_MS, mergeFleetNodes };

/** The narrow local source: whatever already answers this process's own nodes. */
export interface LocalFleetNodeSource {
  nodes(): readonly ProcessNode[];
  subscribe?(listener: () => void): () => void;
}

export interface AgentFleetUnionOptions {
  readonly local: LocalFleetNodeSource;
  readonly verbs: DaemonVerbCaller;
  readonly refreshIntervalMs?: number;
  readonly log?: Pick<typeof logger, 'debug'>;
}

export interface AgentFleetUnion {
  /** Local nodes, then every daemon node whose id no local node carries. */
  nodes(): readonly ProcessNode[];
  /** True once the daemon has answered at least one poll. */
  hasDaemonRows(): boolean;
  /** Set when the daemon capped its answer: `shown` of `total` daemon rows are in `nodes`. */
  partial(): { readonly shown: number; readonly total: number } | null;
  /** Re-read the daemon's rows now. Never throws. */
  refresh(): Promise<void>;
  /** Notify when the daemon poll updates or (when supported) the local source changes. */
  subscribe(listener: () => void): () => void;
  /** Stop the refresh timer. Idempotent. */
  stop(): void;
}

/**
 * Build the union node source over this process's registry and the adopted
 * daemon's rows.
 *
 * Inert until the first poll lands, and whenever no daemon is configured or one
 * cannot answer: the node list is then exactly the local one, which is the
 * honest answer rather than a degraded one.
 */
export function createAgentFleetUnion(options: AgentFleetUnionOptions): AgentFleetUnion {
  const poller = createFleetUnionRowsPoller(options);
  const listeners = new Set<() => void>();
  const unsubscribePoller = poller.subscribe(() => {
    for (const listener of listeners) listener();
  });

  return {
    nodes(): readonly ProcessNode[] {
      const local = options.local.nodes();
      return poller.mergedRows(local)?.nodes ?? local;
    },
    hasDaemonRows: () => poller.rows() !== null,
    partial: () => {
      const rows = poller.rows();
      return rows?.truncated && rows.totalCount !== undefined ? { shown: rows.nodes.length, total: rows.totalCount } : null;
    },
    refresh: () => poller.refresh(),
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      const unsubscribeLocal = options.local.subscribe?.(listener);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        listeners.delete(listener);
        unsubscribeLocal?.();
      };
    },
    stop: () => {
      poller.stop();
      unsubscribePoller();
      listeners.clear();
    },
  };
}
