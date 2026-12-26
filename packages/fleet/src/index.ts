import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  DriverIdSchema,
  firstChars,
  type DriverId,
  type FleetNodeRecord,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import {
  assertPrincipalCanControlNode,
  dispatchRemoteControl,
  filterFleetNodesForPrincipal,
  filterFleetProcessNodesForPrincipal,
  isGuestPrincipalFilter,
  isHostGlobalFleetNode,
  isNonOwnerUserPrincipalFilter,
  isPeerVisibleFleetNode,
  isRemoteFleetNode,
  isRestrictedFleetFilter,
  RESERVED_OBSERVED_ID_RE,
  RESERVED_SERVICE_ID_RE,
  sessionAllowedByList,
  type FleetControlVerb,
  type FleetProcessNode,
  type FleetReadFilterOptions,
  type FleetRemoteControlHandler,
  type ObservedExternalProcess,
  type ProcessActivity,
  type ProcessAttention,
  type ProcessCapabilities,
  type ProcessControlFailure,
  type ProcessCostSource,
  type ProcessCostState,
  type ProcessState,
  type ProcessUsage,
} from './remote-proxy.ts';

import {
  sanitizeObservedCommandSummary,
} from './observed-processes.ts';
import { TerminatedSessions } from './stopped-sessions.ts';

export { detectObservedExternalProcesses } from './observed-processes.ts';
export { PausedSessions } from './stopped-sessions.ts';

export {
  assertPrincipalCanControlNode,
  dispatchRemoteControl,
  filterFleetNodesForPrincipal,
  filterFleetProcessNodesForPrincipal,
  isGuestOrNonOwnerUserFilter,
  isGuestPrincipalFilter,
  isNonOwnerUserPrincipalFilter,
  isRemoteFleetNode,
  type FleetControlVerb,
  type FleetPrincipalRole,
  type FleetProcessNode,
  type FleetReadFilterOptions,
  type FleetRemoteControlHandler,
  type FleetRemoteControlPayload,
  type ObservedExternalProcess,
  type ProcessActivity,
  type ProcessAttention,
  type ProcessAttentionReason,
  type ProcessCapabilities,
  type ProcessControlFailure,
  type ProcessCostSource,
  type ProcessCostState,
  type ProcessState,
  type ProcessUsage,
} from './remote-proxy.ts';

export interface FleetControlHandlers {
  readonly onStopNode?: ((node: FleetNodeRecord) => void) | undefined;
  readonly onInterruptNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onKillNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onPauseNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onResumeNode?: ((node: FleetProcessNode) => Promise<boolean | void> | boolean | void) | undefined;
  readonly onSteerNode?: ((node: FleetProcessNode, message: string) => Promise<boolean | void> | boolean | void) | undefined;
  /** Optional remote cluster control hook invoked transparently when a node has `hostNodeId` set. */
  readonly onRemoteControl?: FleetRemoteControlHandler | undefined;
  /** The sessions that were paused when the service last ended. */
  readonly pausedSessions?: ReadonlySet<string> | undefined;
  readonly maxArchivedNodes?: number | undefined;
}

interface NodeMeta {
  state: ProcessState;
  generation: number;
  controlGen: number;
  steerSeq: number;
  sessionId?: string | undefined;
  hostNodeId?: string | undefined;
  remoteSessionId?: string | undefined;
  fencingToken?: number | undefined;
  needsAttention?: ProcessAttention | undefined;
  usage?: ProcessUsage | undefined;
  costState: ProcessCostState;
  costUsd: number | null;
  costSource?: ProcessCostSource | undefined;
  activity?: ProcessActivity | undefined;
  controlFailure?: ProcessControlFailure | undefined;
  observedPid?: number | undefined;
}

export interface CreateFleetModuleOptions {
  /** Optional live principal read-filter resolver used by fleet read, register, control, and cleanup RPCs. */
  readonly resolveReadFilter?: (() => FleetReadFilterOptions | undefined) | undefined;
}

const TERMINAL_STATES = new Set<ProcessState>(['done', 'error', 'interrupted', 'killed']);
const OPERATOR_CONTROL_STATES = new Set<ProcessState>(['killed', 'interrupted', 'paused']);
const PROTECTED_UPSERT_TRANSITION_STATES = new Set<ProcessState>([
  ...OPERATOR_CONTROL_STATES,
  ...TERMINAL_STATES,
]);
const RESERVED_ENGINE_MANAGED_ID_RE = /^(?:session:|turn_|sub_|svc_)/i;
const MAX_LIVE_FLEET_NODES = 256;
const MAX_LIVE_FLEET_NODES_PER_SESSION = 32;
const MAX_LIVE_FLEET_NODES_PER_PRINCIPAL = 32;
const MAX_FLEET_LABEL_CHARS = 200;
const MAX_CONTROL_FAILURE_CHARS = 300;

/**
 * A program started outside GoodVibes and found running on this machine. Turns of external programs
 * share the `external-harness` kind, so the kind alone does not say which this is.
 */
function isWatchedProgram(node: { readonly id: string; readonly kind: string }): boolean {
  return node.id.startsWith('obs_') && node.kind === 'external-harness';
}

function assertNotWatchedProgram(node: { readonly id: string; readonly kind: string; readonly label: string }): void {
  if (isWatchedProgram(node)) {
    throw new Error(`"${node.label}" was started outside GoodVibes, which only watches it. Stop it where it was started.`);
  }
}

function toCoarseStatus(state: ProcessState): FleetNodeRecord['status'] {
  switch (state) {
    case 'running':
      return 'running';
    case 'idle':
      return 'idle';
    case 'queued':
    case 'paused':
    case 'awaiting-approval':
      return 'waiting';
    case 'done':
    case 'interrupted':
    case 'killed':
      return 'done';
    case 'error':
      return 'error';
  }
}

function coarseStatusToProcessState(status: FleetNodeRecord['status']): ProcessState {
  switch (status) {
    case 'running':
      return 'running';
    case 'idle':
      return 'idle';
    case 'waiting':
      return 'queued';
    case 'done':
      return 'done';
    case 'error':
      return 'error';
  }
}

function isPromiseLike<T>(val: unknown): val is PromiseLike<T> {
  return val !== null && typeof val === 'object' && 'then' in val && typeof (val as { then?: unknown }).then === 'function';
}

/**
 * Compute aggregate token usage and cost summary across a list of fleet process nodes,
 * including both `'priced'` and `'estimated'` nodes with finite numeric `costUsd`.
 */
export function computeFleetAggregateUsage(nodes: readonly FleetProcessNode[]): {
  readonly usage: ProcessUsage;
  readonly costState: ProcessCostState;
  readonly costUsd: number | null;
  readonly costSource?: ProcessCostSource | undefined;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let llmCallCount = 0;
  let turnCount = 0;
  let toolCallCount = 0;
  let pricedCount = 0;
  let estimatedCount = 0;
  let unpricedCount = 0;
  let totalCost = 0;
  const sources = new Set<ProcessCostSource>();

  for (const n of nodes) {
    if (n.usage) {
      inputTokens += n.usage.inputTokens;
      outputTokens += n.usage.outputTokens;
      cacheReadTokens += n.usage.cacheReadTokens;
      cacheWriteTokens += n.usage.cacheWriteTokens;
      reasoningTokens += n.usage.reasoningTokens ?? 0;
      llmCallCount += n.usage.llmCallCount;
      turnCount += n.usage.turnCount;
      toolCallCount += n.usage.toolCallCount;
    }
    if (n.costState === 'priced' && n.costUsd !== null && Number.isFinite(n.costUsd)) {
      pricedCount += 1;
      totalCost += n.costUsd;
      if (n.costSource) sources.add(n.costSource);
    } else if (n.costState === 'estimated' && n.costUsd !== null && Number.isFinite(n.costUsd)) {
      estimatedCount += 1;
      totalCost += n.costUsd;
      if (n.costSource) sources.add(n.costSource);
    } else if (n.usage) {
      unpricedCount += 1;
    }
  }

  const contributedCount = pricedCount + estimatedCount;
  const costState: ProcessCostState = contributedCount === 0
    ? 'unpriced'
    : unpricedCount > 0 || estimatedCount > 0
      ? 'estimated'
      : 'priced';
  const costSource: ProcessCostSource | undefined = sources.size === 0
    ? undefined
    : sources.size === 1
      ? [...sources][0]
      : 'mixed';

  return {
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      llmCallCount,
      turnCount,
      toolCallCount,
    },
    costState,
    costUsd: contributedCount > 0 ? totalCost : null,
    ...(costSource ? { costSource } : {}),
  };
}

/**
 * Fleet Coordinator: tracks active subagents, open external CLI harnesses, and
 * background platform services with fine-grained process states, capabilities,
 * attention derivation, usage/cost aggregation, control verbs, observed process
 * detection, and bounded archive retention.
 */
export class FleetCoordinator {
  private readonly handlers: FleetControlHandlers;
  private readonly metaById = new Map<string, NodeMeta>();
  private readonly terminatedSessionStates: TerminatedSessions;
  private readonly pausingNodeIds = new Set<string>();
  private readonly resumingNodeIds = new Set<string>();
  private readonly terminatingNodeIds = new Set<string>();
  private readonly internalUpsertingIds = new Set<string>();
  private readonly archive: FleetProcessNode[] = [];
  private readonly maxArchivedNodes: number;

  constructor(
    private readonly sink: EventSink,
    onStopOrHandlers?: ((node: FleetNodeRecord) => void) | FleetControlHandlers,
  ) {
    if (typeof onStopOrHandlers === 'function') {
      this.handlers = { onStopNode: onStopOrHandlers };
    } else {
      this.handlers = onStopOrHandlers ?? {};
    }
    this.maxArchivedNodes = Math.max(1, this.handlers.maxArchivedNodes ?? 100);
    this.terminatedSessionStates = new TerminatedSessions(sink);
    for (const node of sink.listFleetNodes()) this.restoreStoppedState(node);
  }

  /** After a restart: what the user had stopped is still stopped, and what was paused can be resumed. */
  private restoreStoppedState(node: FleetNodeRecord): void {
    const sessionId = this.resolveSessionNodeSessionId(node);
    if (sessionId === undefined) return;
    // The node of a session ends only by being killed or interrupted.
    if (node.id.startsWith('session:') && node.status === 'done' && !this.terminatedSessionStates.has(sessionId)) {
      this.terminatedSessionStates.set(sessionId, 'interrupted');
    }
    const terminated = this.terminatedSessionStates.get(sessionId);
    if (terminated) this.ensureMeta(node).state = terminated;
    else if (this.handlers.pausedSessions?.has(sessionId) && node.status !== 'done') this.ensureMeta(node).state = 'paused';
  }

  private controlFailureMessage(err: unknown): string {
    return firstChars(err instanceof Error ? err.message : String(err), MAX_CONTROL_FAILURE_CHARS);
  }

  private resolveSessionNodeSessionId(node: {
    readonly id: string;
    readonly kind?: FleetNodeRecord['kind'] | undefined;
    readonly sessionId?: string | undefined;
  }): string | undefined {
    // Canonical engine-managed `session:<sessionId>` nodes represent authoritative session tombstones.
    if (node.id.startsWith('session:') && node.id.length > 'session:'.length) {
      const sidFromId = node.id.slice('session:'.length);
      if (node.sessionId !== undefined && node.sessionId.length > 0 && node.sessionId !== sidFromId) {
        return undefined;
      }
      return sidFromId;
    }
    // Canonical delegated subagent child-session nodes (`kind: 'subagent'`, `id: 'sub_' + childSessionId`)
    // also own their child session lifecycle and MUST tombstone that child session on kill/interrupt.
    if (
      node.kind === 'subagent'
      && node.id.startsWith('sub_')
      && node.id.length > 'sub_'.length
      && node.sessionId !== undefined
      && node.id === `sub_${node.sessionId}`
    ) {
      return node.sessionId;
    }
    return undefined;
  }

  /**
   * Returns true if `sessionId` was explicitly terminated by an operator (`killed` or `interrupted`),
   * even after `cleanFinishedNodes()` has archived and removed its `session:<id>` or `sub_<id>` node.
   */
  isSessionTerminated(sessionId: string): boolean {
    if (this.terminatedSessionStates.has(sessionId)) return true;
    const liveMetaState = this.metaById.get(`session:${sessionId}`)?.state;
    if (liveMetaState === 'killed' || liveMetaState === 'interrupted') return true;
    const liveSubState = this.metaById.get(`sub_${sessionId}`)?.state;
    return liveSubState === 'killed' || liveSubState === 'interrupted';
  }

  /** Clear an operator termination tombstone for `sessionId` (e.g. when the owner explicitly starts a new turn). */
  clearSessionTerminated(sessionId: string): void {
    this.terminatedSessionStates.delete(sessionId);
    for (const nodeId of [`session:${sessionId}`, `sub_${sessionId}`]) {
      const meta = this.metaById.get(nodeId);
      if (meta && (meta.state === 'killed' || meta.state === 'interrupted')) {
        meta.state = 'idle';
        meta.generation += 1;
        meta.controlGen += 1;
        meta.needsAttention = undefined;
        meta.controlFailure = undefined;
      }
    }
  }

  private computeCapabilities(record: FleetNodeRecord, meta: NodeMeta): ProcessCapabilities {
    if (isWatchedProgram(record)) {
      return { interruptible: false, killable: false, pausable: false, resumable: false, steerable: false };
    }
    const terminal = TERMINAL_STATES.has(meta.state);
    const live = !terminal;
    const isConversational = record.kind === 'session' || record.kind === 'subagent';
    const boundSessionId = record.sessionId ?? meta.sessionId ?? this.resolveSessionNodeSessionId(record);
    const sessionTerminated = boundSessionId !== undefined && this.isSessionTerminated(boundSessionId);
    const remote = isRemoteFleetNode(record);
    const hasRemoteHook = Boolean(this.handlers.onRemoteControl);
    if (remote) {
      return {
        interruptible: live && hasRemoteHook,
        killable: live && hasRemoteHook,
        pausable: live && meta.state !== 'paused' && hasRemoteHook,
        resumable: meta.state === 'paused' && !sessionTerminated && hasRemoteHook,
        steerable: live && isConversational && !sessionTerminated && hasRemoteHook,
      };
    }
    return {
      interruptible: live,
      killable: live,
      pausable: live && meta.state !== 'paused' && Boolean(this.handlers.onPauseNode),
      resumable: meta.state === 'paused' && !sessionTerminated && Boolean(this.handlers.onResumeNode),
      steerable: live && isConversational && !sessionTerminated && Boolean(this.handlers.onSteerNode),
    };
  }

  private deriveAttention(meta: NodeMeta): ProcessAttention | undefined {
    if (meta.needsAttention) return meta.needsAttention;
    if (meta.state === 'awaiting-approval') {
      return { reason: 'approval', at: Date.now() };
    }
    return undefined;
  }

  private reconcileMetaWithStatus(
    nodeId: string,
    status: FleetNodeRecord['status'],
    meta: NodeMeta,
  ): void {
    if (this.pausingNodeIds.has(nodeId) || this.terminatingNodeIds.has(nodeId)) return;
    // One-way terminal operator states (`killed` / `interrupted`) must NEVER be revived or
    // overwritten by late/out-of-order coarse status events.
    if (meta.state === 'killed' || meta.state === 'interrupted') return;
    const isResuming = this.resumingNodeIds.has(nodeId);
    const prevState = meta.state;
    switch (status) {
      case 'running':
        if ((meta.state !== 'paused' || isResuming) && meta.state !== 'running') {
          meta.state = 'running';
          meta.needsAttention = undefined;
        }
        break;
      case 'idle':
        if (meta.state !== 'paused' && meta.state !== 'idle') {
          meta.state = 'idle';
          meta.needsAttention = undefined;
        }
        break;
      case 'waiting':
        if (meta.state !== 'paused' && meta.state !== 'awaiting-approval' && meta.state !== 'queued') {
          meta.state = 'queued';
        }
        break;
      case 'done':
        if (meta.state !== 'paused' && meta.state !== 'done') {
          meta.state = 'done';
          meta.needsAttention = undefined;
        }
        break;
      case 'error':
        if (meta.state !== 'paused' && meta.state !== 'error') {
          meta.state = 'error';
          meta.needsAttention = undefined;
        }
        break;
    }
    if (meta.state !== prevState) {
      meta.generation += 1;
    }
  }

  /**
   * Synchronize in-memory process state metadata when an external producer
   * (such as `SessionEngine`) commits `fleet.upserted`, `fleet.removed`, or
   * `session.deleted` events directly to `EventSink`.
   */
  syncFromEvent(
    ev:
      | { readonly type: 'fleet.upserted'; readonly node: FleetNodeRecord }
      | { readonly type: 'fleet.removed'; readonly nodeId: string }
      | { readonly type: 'session.deleted'; readonly sessionId: string },
  ): void {
    if (ev.type === 'fleet.removed') {
      this.metaById.delete(ev.nodeId);
      return;
    }
    if (ev.type === 'session.deleted') {
      this.pruneBySessionId(ev.sessionId);
      return;
    }
    const node = ev.node;
    const existingMeta = this.metaById.get(node.id);
    if (
      node.status === 'running'
      && !this.terminatingNodeIds.has(node.id)
      && !this.internalUpsertingIds.has(node.id)
    ) {
      const sid = this.resolveSessionNodeSessionId(node);
      if (sid !== undefined && (!existingMeta || (existingMeta.state !== 'killed' && existingMeta.state !== 'interrupted'))) {
        this.terminatedSessionStates.delete(sid);
      }
    }
    if (!existingMeta) {
      if (node.hostNodeId !== undefined || node.remoteSessionId !== undefined || node.fencingToken !== undefined) {
        this.metaById.set(node.id, {
          state: coarseStatusToProcessState(node.status),
          generation: 0,
          controlGen: 0,
          steerSeq: 0,
          ...(node.sessionId !== undefined ? { sessionId: node.sessionId } : {}),
          ...(node.hostNodeId !== undefined ? { hostNodeId: node.hostNodeId } : {}),
          ...(node.remoteSessionId !== undefined ? { remoteSessionId: node.remoteSessionId } : {}),
          ...(node.fencingToken !== undefined ? { fencingToken: node.fencingToken } : {}),
          costState: 'unpriced',
          costUsd: null,
        });
      }
      return;
    }
    if (node.sessionId !== undefined && existingMeta.sessionId === undefined) {
      existingMeta.sessionId = node.sessionId;
    }
    if (node.hostNodeId !== undefined && existingMeta.hostNodeId === undefined) {
      existingMeta.hostNodeId = node.hostNodeId;
    }
    if (node.remoteSessionId !== undefined && existingMeta.remoteSessionId === undefined) {
      existingMeta.remoteSessionId = node.remoteSessionId;
    }
    if (node.fencingToken !== undefined) {
      existingMeta.fencingToken = node.fencingToken;
    }
    const genBefore = existingMeta.generation;
    this.reconcileMetaWithStatus(node.id, node.status, existingMeta);
    // Bump generation on same-state `'running'` upserts from external producers so a stale
    // pending async `resumeNode()` settlement can never clobber a newer concurrent running turn.
    if (
      existingMeta.generation === genBefore
      && node.status === 'running'
      && existingMeta.state === 'running'
      && !this.pausingNodeIds.has(node.id)
      && !this.terminatingNodeIds.has(node.id)
    ) {
      existingMeta.generation += 1;
    }
  }

  private pruneOrphanMeta(liveNodes: readonly FleetNodeRecord[]): void {
    if (this.metaById.size === 0) return;
    const liveIds = new Set<string>();
    for (const n of liveNodes) {
      liveIds.add(n.id);
    }
    for (const id of [...this.metaById.keys()]) {
      if (!liveIds.has(id) && !this.pausingNodeIds.has(id) && !this.resumingNodeIds.has(id) && !this.terminatingNodeIds.has(id)) {
        this.metaById.delete(id);
      }
    }
  }

  private hydrateRecord(record: FleetNodeRecord): FleetNodeRecord {
    const meta = this.metaById.get(record.id);
    if (!meta) return record;
    const hostNodeId = record.hostNodeId ?? meta.hostNodeId;
    const remoteSessionId = record.remoteSessionId ?? meta.remoteSessionId;
    const fencingToken = record.fencingToken ?? meta.fencingToken;
    if (
      hostNodeId === record.hostNodeId
      && remoteSessionId === record.remoteSessionId
      && fencingToken === record.fencingToken
    ) {
      return record;
    }
    return {
      ...record,
      ...(hostNodeId !== undefined ? { hostNodeId } : {}),
      ...(remoteSessionId !== undefined ? { remoteSessionId } : {}),
      ...(fencingToken !== undefined ? { fencingToken } : {}),
    };
  }

  private project(record: FleetNodeRecord): FleetProcessNode {
    const hydrated = this.hydrateRecord(record);
    const existingMeta = this.metaById.get(hydrated.id);
    if (existingMeta) {
      this.reconcileMetaWithStatus(hydrated.id, hydrated.status, existingMeta);
    }
    const meta = existingMeta ?? {
      state: coarseStatusToProcessState(hydrated.status),
      generation: 0,
      controlGen: 0,
      steerSeq: 0,
      costState: 'unpriced' as const,
      costUsd: null,
    };
    const attention = this.deriveAttention(meta);
    return {
      ...hydrated,
      status: toCoarseStatus(meta.state),
      state: meta.state,
      capabilities: this.computeCapabilities(hydrated, meta),
      ...(attention ? { needsAttention: attention } : {}),
      ...(meta.usage ? { usage: meta.usage } : {}),
      costState: meta.costState,
      costUsd: meta.costUsd,
      ...(meta.costSource ? { costSource: meta.costSource } : {}),
      ...(meta.activity ? { activity: meta.activity } : {}),
      ...(meta.controlFailure ? { controlFailure: meta.controlFailure } : {}),
      ...(meta.observedPid !== undefined ? { observedPid: meta.observedPid } : {}),
    };
  }

  private ensureMeta(node: FleetNodeRecord): NodeMeta {
    let meta = this.metaById.get(node.id);
    if (!meta) {
      meta = {
        state: coarseStatusToProcessState(node.status),
        generation: 0,
        controlGen: 0,
        steerSeq: 0,
        ...(node.sessionId !== undefined ? { sessionId: node.sessionId } : {}),
        ...(node.hostNodeId !== undefined ? { hostNodeId: node.hostNodeId } : {}),
        ...(node.remoteSessionId !== undefined ? { remoteSessionId: node.remoteSessionId } : {}),
        ...(node.fencingToken !== undefined ? { fencingToken: node.fencingToken } : {}),
        costState: 'unpriced',
        costUsd: null,
      };
      this.metaById.set(node.id, meta);
    } else {
      if (node.sessionId !== undefined && meta.sessionId === undefined) {
        meta.sessionId = node.sessionId;
      }
      if (node.hostNodeId !== undefined && meta.hostNodeId === undefined) {
        meta.hostNodeId = node.hostNodeId;
      }
      if (node.remoteSessionId !== undefined && meta.remoteSessionId === undefined) {
        meta.remoteSessionId = node.remoteSessionId;
      }
      if (node.fencingToken !== undefined && meta.fencingToken === undefined) {
        meta.fencingToken = node.fencingToken;
      }
      this.reconcileMetaWithStatus(node.id, node.status, meta);
    }
    return meta;
  }

  private archiveNode(node: FleetProcessNode): void {
    const existingIdx = this.archive.findIndex((n) => n.id === node.id);
    if (existingIdx >= 0) this.archive.splice(existingIdx, 1);
    this.archive.push(node);
    while (this.archive.length > this.maxArchivedNodes) {
      this.archive.shift();
    }
  }

  upsertNode(input: {
    readonly id?: string | undefined;
    readonly parentId?: string | undefined;
    readonly label: string;
    readonly kind: FleetNodeRecord['kind'];
    readonly driverId?: DriverId | undefined;
    readonly status?: FleetNodeRecord['status'] | undefined;
    readonly state?: ProcessState | undefined;
    readonly isBackgroundService?: boolean | undefined;
    readonly sessionId?: string | undefined;
    readonly hostNodeId?: string | undefined;
    readonly remoteSessionId?: string | undefined;
    readonly fencingToken?: number | undefined;
    readonly needsAttention?: ProcessAttention | undefined;
    readonly usage?: ProcessUsage | undefined;
    readonly costUsd?: number | null | undefined;
    readonly costState?: ProcessCostState | undefined;
    readonly costSource?: ProcessCostSource | undefined;
    readonly activity?: ProcessActivity | undefined;
    readonly observedPid?: number | undefined;
  }): FleetNodeRecord {
    return this.upsertNodeInternal(input, false);
  }

  private upsertNodeInternal(
    input: {
      readonly id?: string | undefined;
      readonly parentId?: string | undefined;
      readonly label: string;
      readonly kind: FleetNodeRecord['kind'];
      readonly driverId?: DriverId | undefined;
      readonly status?: FleetNodeRecord['status'] | undefined;
      readonly state?: ProcessState | undefined;
      readonly isBackgroundService?: boolean | undefined;
      readonly sessionId?: string | undefined;
      readonly hostNodeId?: string | undefined;
      readonly remoteSessionId?: string | undefined;
      readonly fencingToken?: number | undefined;
      readonly needsAttention?: ProcessAttention | undefined;
      readonly usage?: ProcessUsage | undefined;
      readonly costUsd?: number | null | undefined;
      readonly costState?: ProcessCostState | undefined;
      readonly costSource?: ProcessCostSource | undefined;
      readonly activity?: ProcessActivity | undefined;
      readonly observedPid?: number | undefined;
    },
    allowReservedObservedId: boolean,
  ): FleetNodeRecord {
    let id: string;
    if (input.id !== undefined) {
      const trimmedId = input.id.trim();
      if (!trimmedId) {
        throw new Error('Fleet node id cannot be empty');
      }
      if (!allowReservedObservedId && RESERVED_OBSERVED_ID_RE.test(trimmedId)) {
        throw new Error(`Fleet node id "${trimmedId}" uses reserved "obs_" prefix`);
      }
      id = trimmedId;
    } else {
      id = `fleet_${randomUUID().slice(0, 8)}`;
    }
    const requestedState: ProcessState = input.state
      ?? (input.status ? coarseStatusToProcessState(input.status) : 'running');

    // Only reuse prior metadata if the node is still live in EventSink or currently inside an
    // operator control critical section; discard stale meta left over from externally removed nodes.
    const existingRecord = this.sink.listFleetNodes().find((n) => n.id === id);
    const existsInSink = existingRecord !== undefined;
    const inControlCriticalSection = this.pausingNodeIds.has(id) || this.terminatingNodeIds.has(id);
    const inResumeCriticalSection = this.resumingNodeIds.has(id);
    if (!existsInSink && !inControlCriticalSection && !inResumeCriticalSection) {
      this.metaById.delete(id);
    }
    const prevMeta = (existsInSink || inControlCriticalSection || inResumeCriticalSection) ? this.metaById.get(id) : undefined;
    const existingState: ProcessState | undefined =
      prevMeta?.state ?? (existingRecord ? coarseStatusToProcessState(existingRecord.status) : undefined);

    // Prevent unprivileged/direct `upsertNode` calls from transitioning live workers into
    // operator-controlled or terminal lifecycle states (`killed`, `interrupted`, `paused`, `done`, `error`)
    // without invoking runtime control/finish hooks, or mutating protected ownership/identity fields
    // (`kind`, `isBackgroundService`, `sessionId`, `parentId`).
    if (existingRecord !== undefined) {
      if (PROTECTED_UPSERT_TRANSITION_STATES.has(requestedState) && existingState !== requestedState) {
        throw new Error(
          `Cannot transition existing fleet node "${id}" to "${requestedState}" via upsertNode; use finishNode, killNode, interruptNode, or pauseNode instead`,
        );
      }
      if (input.kind !== existingRecord.kind) {
        throw new Error(
          `Cannot change kind of existing fleet node "${id}" from "${existingRecord.kind}" to "${input.kind}"`,
        );
      }
      if (
        input.isBackgroundService !== undefined
        && input.isBackgroundService !== existingRecord.isBackgroundService
      ) {
        throw new Error(
          `Cannot change isBackgroundService of existing fleet node "${id}"`,
        );
      }
      const existingSessionId = existingRecord.sessionId ?? prevMeta?.sessionId;
      if (input.sessionId !== undefined && input.sessionId !== existingSessionId) {
        throw new Error(
          `Cannot change sessionId of existing fleet node "${id}"`,
        );
      }
      if (input.parentId !== undefined && input.parentId !== existingRecord.parentId) {
        throw new Error(
          `Cannot change parentId of existing fleet node "${id}"`,
        );
      }
      if (input.driverId !== undefined && input.driverId !== existingRecord.driverId) {
        throw new Error(
          `Cannot change driverId of existing fleet node "${id}"`,
        );
      }
      const existingHostNodeId = existingRecord.hostNodeId ?? prevMeta?.hostNodeId;
      if (input.hostNodeId !== undefined && input.hostNodeId !== existingHostNodeId) {
        throw new Error(
          `Cannot change hostNodeId of existing fleet node "${id}"`,
        );
      }
      const existingRemoteSessionId = existingRecord.remoteSessionId ?? prevMeta?.remoteSessionId;
      if (input.remoteSessionId !== undefined && input.remoteSessionId !== existingRemoteSessionId) {
        throw new Error(
          `Cannot change remoteSessionId of existing fleet node "${id}"`,
        );
      }
      const existingFencingToken = existingRecord.fencingToken ?? prevMeta?.fencingToken;
      if (
        input.fencingToken !== undefined
        && existingFencingToken !== undefined
        && input.fencingToken < existingFencingToken
      ) {
        throw new Error(
          `Stale fencingToken ${input.fencingToken} for fleet node "${id}" (current=${existingFencingToken})`,
        );
      }
    }

    const boundSessionId =
      input.sessionId
      ?? existingRecord?.sessionId
      ?? prevMeta?.sessionId
      ?? this.resolveSessionNodeSessionId({ id, kind: input.kind, sessionId: input.sessionId });
    if (
      boundSessionId !== undefined
      && (input.kind === 'session' || input.kind === 'subagent')
      && !TERMINAL_STATES.has(requestedState)
      && this.isSessionTerminated(boundSessionId)
    ) {
      throw new Error(
        `Cannot register or revive live ${input.kind} fleet node "${id}" for terminated session "${boundSessionId}"`,
      );
    }

    // Enforce one-way operator lifecycle invariants:
    // - Never overwrite state/generation while pause/interrupt/kill critical section is in flight.
    // - Never revive one-way terminal (`killed` / `interrupted`) nodes.
    // - Never revive `paused` nodes via upsertNode (except synchronously inside `resumeNode`).
    // - Never allow non-internal `upsertNode` (e.g. `fleet.register`) to clear `awaiting-approval`.
    let effectiveState: ProcessState = requestedState;
    if (prevMeta) {
      if (inControlCriticalSection) {
        effectiveState = prevMeta.state;
      } else if (prevMeta.state === 'killed' || prevMeta.state === 'interrupted') {
        effectiveState = prevMeta.state;
      } else if (prevMeta.state === 'paused' && !inResumeCriticalSection) {
        effectiveState = 'paused';
      } else if (prevMeta.state === 'awaiting-approval') {
        effectiveState = 'awaiting-approval';
      }
    }

    // Always keep coarse `status` consistent with effective fine-grained `state` so contradictory pairs
    // like `{ state: 'killed', status: 'running' }` can never be persisted.
    const stateOverriddenByGuard = effectiveState !== requestedState;
    const resolvedStatus: FleetNodeRecord['status'] =
      stateOverriddenByGuard || input.state !== undefined
        ? toCoarseStatus(effectiveState)
        : (input.status ?? toCoarseStatus(effectiveState));

    const costUsd = input.costUsd !== undefined ? input.costUsd : (prevMeta?.costUsd ?? null);
    const costState: ProcessCostState = input.costState
      ?? (input.costUsd !== undefined
        ? (costUsd !== null ? 'priced' : 'unpriced')
        : (prevMeta?.costState ?? (costUsd !== null ? 'priced' : 'unpriced')));

    const stateChanged = prevMeta !== undefined && effectiveState !== prevMeta.state;
    const sameStateRunningBump =
      prevMeta !== undefined
      && !stateChanged
      && !inControlCriticalSection
      && effectiveState === 'running'
      && (input.state === 'running' || input.status === 'running');
    const label = firstChars(input.label, MAX_FLEET_LABEL_CHARS);

    const preserveApprovalAttention =
      prevMeta?.state === 'awaiting-approval' && effectiveState === 'awaiting-approval';
    const nextAttention: ProcessAttention | undefined = TERMINAL_STATES.has(effectiveState)
      ? undefined
      : preserveApprovalAttention
        ? (prevMeta?.needsAttention ?? input.needsAttention ?? { reason: 'approval', at: Date.now() })
        : input.needsAttention !== undefined
          ? input.needsAttention
          : effectiveState === 'awaiting-approval'
            ? (prevMeta?.needsAttention ?? { reason: 'approval', at: Date.now() })
            : stateChanged && (effectiveState === 'running' || effectiveState === 'idle')
              ? undefined
              : prevMeta?.needsAttention;

    const resolvedParentId = input.parentId !== undefined ? input.parentId : existingRecord?.parentId;
    const resolvedSessionId = input.sessionId !== undefined ? input.sessionId : (existingRecord?.sessionId ?? prevMeta?.sessionId);
    const resolvedDriverId = input.driverId !== undefined ? input.driverId : existingRecord?.driverId;
    const resolvedHostNodeId = input.hostNodeId !== undefined ? input.hostNodeId : (existingRecord?.hostNodeId ?? prevMeta?.hostNodeId);
    const resolvedRemoteSessionId = input.remoteSessionId !== undefined ? input.remoteSessionId : (existingRecord?.remoteSessionId ?? prevMeta?.remoteSessionId);
    const resolvedFencingToken = input.fencingToken !== undefined ? input.fencingToken : (existingRecord?.fencingToken ?? prevMeta?.fencingToken);
    const resolvedIsBackground = input.isBackgroundService !== undefined
      ? input.isBackgroundService
      : existingRecord !== undefined && existingRecord.kind === input.kind
        ? existingRecord.isBackgroundService
        : input.kind === 'background-service';

    if (prevMeta) {
      // Mutate `prevMeta` in place so in-flight control critical sections (`latestMeta === meta`)
      // never lose object identity when callbacks synchronously invoke `upsertNode`.
      prevMeta.state = effectiveState;
      if ((stateChanged || sameStateRunningBump) && !inControlCriticalSection) {
        prevMeta.generation += 1;
      }
      if (resolvedSessionId !== undefined) prevMeta.sessionId = resolvedSessionId;
      if (resolvedHostNodeId !== undefined) prevMeta.hostNodeId = resolvedHostNodeId;
      if (resolvedRemoteSessionId !== undefined) prevMeta.remoteSessionId = resolvedRemoteSessionId;
      if (resolvedFencingToken !== undefined) prevMeta.fencingToken = resolvedFencingToken;
      prevMeta.needsAttention = nextAttention;
      if (input.usage !== undefined) prevMeta.usage = input.usage;
      prevMeta.costState = costState;
      prevMeta.costUsd = costUsd;
      if (input.costSource !== undefined) prevMeta.costSource = input.costSource;
      if (input.activity !== undefined) prevMeta.activity = input.activity;
      if (input.observedPid !== undefined) prevMeta.observedPid = input.observedPid;
    } else {
      this.metaById.set(id, {
        state: effectiveState,
        generation: 1,
        controlGen: 0,
        steerSeq: 0,
        sessionId: resolvedSessionId,
        hostNodeId: resolvedHostNodeId,
        remoteSessionId: resolvedRemoteSessionId,
        fencingToken: resolvedFencingToken,
        needsAttention: nextAttention,
        usage: input.usage,
        costState,
        costUsd,
        costSource: input.costSource,
        activity: input.activity,
        controlFailure: undefined,
        observedPid: input.observedPid,
      });
    }

    const node: FleetNodeRecord = {
      id,
      ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
      ...(resolvedSessionId !== undefined ? { sessionId: resolvedSessionId } : {}),
      label,
      kind: input.kind,
      ...(resolvedDriverId !== undefined ? { driverId: resolvedDriverId } : {}),
      status: resolvedStatus,
      isBackgroundService: resolvedIsBackground,
      ...(resolvedHostNodeId !== undefined ? { hostNodeId: resolvedHostNodeId } : {}),
      ...(resolvedRemoteSessionId !== undefined ? { remoteSessionId: resolvedRemoteSessionId } : {}),
      ...(resolvedFencingToken !== undefined ? { fencingToken: resolvedFencingToken } : {}),
      updatedAt: Date.now(),
    };
    this.internalUpsertingIds.add(id);
    try {
      this.sink.commit([{ event: { type: 'fleet.upserted', node } }]);
    } finally {
      this.internalUpsertingIds.delete(id);
    }
    return node;
  }

  listNodes(includeBackground = false): FleetNodeRecord[] {
    const all = this.sink.listFleetNodes().map((n) => this.hydrateRecord(n));
    this.pruneOrphanMeta(all);
    return includeBackground ? all : all.filter((n) => !n.isBackgroundService);
  }

  listNodesForPrincipal(includeBackground: boolean, filter: FleetReadFilterOptions): FleetNodeRecord[] {
    return filterFleetNodesForPrincipal(this.listNodes(includeBackground), filter);
  }

  listProcessNodes(includeBackground = false): FleetProcessNode[] {
    return this.listNodes(includeBackground).map((n) => this.project(n));
  }

  listProcessNodesForPrincipal(
    includeBackground: boolean,
    filter: FleetReadFilterOptions,
  ): {
    readonly nodes: FleetProcessNode[];
    readonly aggregate: ReturnType<typeof computeFleetAggregateUsage>;
  } {
    const nodes = filterFleetProcessNodesForPrincipal(this.listProcessNodes(includeBackground), filter);
    return {
      nodes,
      aggregate: computeFleetAggregateUsage(nodes),
    };
  }

  getProcessNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) {
      if (!this.pausingNodeIds.has(nodeId) && !this.resumingNodeIds.has(nodeId) && !this.terminatingNodeIds.has(nodeId)) {
        this.metaById.delete(nodeId);
      }
      return undefined;
    }
    return this.project(existing);
  }

  listArchivedNodes(): FleetProcessNode[] {
    return [...this.archive];
  }

  listArchivedNodesForPrincipal(filter: FleetReadFilterOptions): FleetProcessNode[] {
    return filterFleetProcessNodesForPrincipal(this.archive, filter);
  }

  recordActivity(nodeId: string, activity: Omit<ProcessActivity, 'at'> & { readonly at?: number | undefined }): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    meta.activity = {
      kind: activity.kind,
      text: activity.text,
      ...(activity.toolName ? { toolName: activity.toolName } : {}),
      at: activity.at ?? Date.now(),
    };
    return this.project(existing);
  }

  setAttention(nodeId: string, attention: Omit<ProcessAttention, 'at'> & { readonly at?: number | undefined }): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    // Never stamp persistent attention onto already-terminal (`done` / `error` / `interrupted` / `killed`) nodes.
    if (TERMINAL_STATES.has(meta.state)) {
      return this.project(existing);
    }
    meta.needsAttention = {
      reason: attention.reason,
      ...(attention.detail ? { detail: attention.detail } : {}),
      at: attention.at ?? Date.now(),
    };
    // Never overwrite `'paused'` states into `'awaiting-approval'` (prevents
    // `clearAttention()` from silently unpausing a paused node into `'running'`).
    if (attention.reason === 'approval' && meta.state !== 'paused') {
      if (meta.state !== 'awaiting-approval') {
        meta.state = 'awaiting-approval';
        meta.generation += 1;
      }
      this.sink.commit([{ event: { type: 'fleet.upserted', node: { ...existing, status: 'waiting', updatedAt: Date.now() } } }]);
    }
    return this.getProcessNode(nodeId);
  }

  clearAttention(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    meta.needsAttention = undefined;
    if (meta.state === 'awaiting-approval') {
      meta.state = 'running';
      meta.generation += 1;
      this.sink.commit([{ event: { type: 'fleet.upserted', node: { ...existing, status: 'running', updatedAt: Date.now() } } }]);
    }
    return this.getProcessNode(nodeId);
  }

  recordUsage(
    nodeId: string,
    delta: Partial<ProcessUsage> & { readonly costUsd?: number | null | undefined; readonly costSource?: ProcessCostSource | undefined },
  ): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    const prev = meta.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      llmCallCount: 0,
      turnCount: 0,
      toolCallCount: 0,
    };
    const nextReasoning = (prev.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0);
    meta.usage = {
      inputTokens: prev.inputTokens + (delta.inputTokens ?? 0),
      outputTokens: prev.outputTokens + (delta.outputTokens ?? 0),
      cacheReadTokens: prev.cacheReadTokens + (delta.cacheReadTokens ?? 0),
      cacheWriteTokens: prev.cacheWriteTokens + (delta.cacheWriteTokens ?? 0),
      ...(nextReasoning > 0 ? { reasoningTokens: nextReasoning } : {}),
      llmCallCount: prev.llmCallCount + (delta.llmCallCount ?? 0),
      turnCount: prev.turnCount + (delta.turnCount ?? 0),
      toolCallCount: prev.toolCallCount + (delta.toolCallCount ?? 0),
    };
    if (delta.costUsd !== undefined && delta.costUsd !== null) {
      meta.costUsd = (meta.costUsd ?? 0) + delta.costUsd;
      meta.costState = 'priced';
      if (delta.costSource) {
        meta.costSource = meta.costSource && meta.costSource !== delta.costSource ? 'mixed' : delta.costSource;
      }
    }
    return this.project(existing);
  }

  getAggregateUsage(includeBackground = false): {
    readonly usage: ProcessUsage;
    readonly costState: ProcessCostState;
    readonly costUsd: number | null;
    readonly costSource?: ProcessCostSource | undefined;
  } {
    return computeFleetAggregateUsage(this.listProcessNodes(includeBackground));
  }

  /** Synchronize externally observed CLI harness processes into the fleet registry. */
  syncObservedExternalProcesses(observed: readonly ObservedExternalProcess[]): FleetProcessNode[] {
    const currentNodes = this.sink.listFleetNodes();
    const existingById = new Map<string, FleetNodeRecord>();
    for (const node of currentNodes) {
      existingById.set(node.id, node);
    }

    const activeIds = new Set<string>();
    for (const proc of observed) {
      const id = `obs_${proc.driverId}_${proc.pid}`;
      const existing = existingById.get(id);
      if (existing !== undefined && existing.kind !== 'external-harness') {
        // Never allow a legacy or externally-inserted non-observed node with a colliding `obs_*` ID
        // to abort syncing remaining external harnesses or cleanup of dead observed processes.
        continue;
      }
      activeIds.add(id);
      const existingMeta = existing ? this.metaById.get(id) : undefined;
      const safeSummary = sanitizeObservedCommandSummary(proc.command);
      const activityText = safeSummary || proc.driverId;
      // GoodVibes only watches it, so one that is running is `running`.
      const desiredStatus = toCoarseStatus('running');
      if (
        existing !== undefined
        && existing.label === proc.label
        && existing.driverId === proc.driverId
        && existing.status === desiredStatus
        && existing.isBackgroundService === false
      ) {
        if (existingMeta !== undefined) {
          if (
            existingMeta.state === 'running'
            && existingMeta.observedPid === proc.pid
            && existingMeta.activity?.kind === 'phase'
            && existingMeta.activity.text === activityText
          ) {
            continue;
          }
        } else {
          // Hydrate in-memory metadata after restart without emitting a redundant `fleet.upserted` event.
          const hydrated = this.ensureMeta(existing);
          hydrated.state = 'running';
          hydrated.observedPid = proc.pid;
          hydrated.activity = { kind: 'phase', text: activityText, at: Date.now() };
          continue;
        }
      }

      this.upsertNodeInternal(
        {
          id,
          label: proc.label,
          kind: 'external-harness',
          driverId: proc.driverId,
          state: 'running',
          observedPid: proc.pid,
          activity: { kind: 'phase', text: activityText, at: Date.now() },
        },
        true,
      );
    }
    for (const existing of currentNodes) {
      if (existing.id.startsWith('obs_') && existing.kind === 'external-harness' && !activeIds.has(existing.id)) {
        const projected = this.project(existing);
        const archivedState: ProcessState = TERMINAL_STATES.has(projected.state) ? projected.state : 'done';
        this.archiveNode({
          ...projected,
          state: archivedState,
          status: toCoarseStatus(archivedState),
        });
        this.removeNode(existing.id);
      }
    }
    return this.listProcessNodes(false).filter((n) => n.id.startsWith('obs_') && n.kind === 'external-harness');
  }

  /**
   * Mark a node finished (e.g. turn settled) without firing operator cancellation.
   * Preserves `'paused'`, `'killed'`, and `'interrupted'` nodes by default so asynchronous
   * cancellation triggered by `pauseNode()` / `killNode()` / `interruptNode()` does not
   * overwrite those states to terminal `'done'`.
   */
  finishNode(
    nodeId: string,
    outcome: 'done' | 'error' = 'done',
    options?: {
      readonly allowOverwritePaused?: boolean | undefined;
      readonly allowOverwriteTerminal?: boolean | undefined;
    },
  ): FleetNodeRecord | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) {
      this.metaById.delete(nodeId);
      return undefined;
    }
    const meta = this.ensureMeta(existing);
    if (meta.state === 'paused' && options?.allowOverwritePaused !== true) {
      return existing;
    }
    if ((meta.state === 'killed' || meta.state === 'interrupted') && options?.allowOverwriteTerminal !== true) {
      return existing;
    }
    meta.state = outcome;
    meta.generation += 1;
    meta.controlGen += 1;
    meta.needsAttention = undefined;
    const finished: FleetNodeRecord = { ...existing, status: outcome, updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: finished } }]);
    return finished;
  }

  private revertRemoteControlFailure(
    nodeId: string,
    meta: NodeMeta,
    expectedGen: number,
    prevState: ProcessState,
    prevStatus: FleetNodeRecord['status'],
    verb: FleetControlVerb,
    message: string,
  ): void {
    let latestRecord: FleetNodeRecord | undefined;
    try {
      latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    } catch {
      return;
    }
    if (!latestRecord) {
      this.metaById.delete(nodeId);
      return;
    }
    const latestMeta = this.metaById.get(nodeId);
    if (!latestMeta || latestMeta !== meta || latestMeta.generation !== expectedGen) return;
    latestMeta.state = prevState;
    latestMeta.generation += 1;
    latestMeta.controlGen += 1;
    latestMeta.controlFailure = { verb, message, at: Date.now() };
    if (latestRecord.status !== prevStatus) {
      try {
        this.sink.commit([{ event: { type: 'fleet.upserted', node: { ...latestRecord, status: prevStatus, updatedAt: Date.now() } } }]);
      } catch {
        // Sink closed during teardown
      }
    }
  }

  private async runRemoteTerminalVerbAsync(
    nodeId: string,
    verb: 'interrupt' | 'kill',
  ): Promise<FleetProcessNode | undefined> {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot ${verb} terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    const prevState = meta.state;
    const prevStatus = existing.status;
    const targetState: ProcessState = verb === 'interrupt' ? 'interrupted' : 'killed';
    meta.generation += 1;
    meta.controlGen += 1;
    const opGen = meta.generation;
    this.terminatingNodeIds.add(nodeId);
    meta.state = targetState;
    try {
      let accepted: boolean;
      try {
        accepted = await dispatchRemoteControl(this.handlers.onRemoteControl, projected, verb);
      } catch (err) {
        this.revertRemoteControlFailure(nodeId, meta, opGen, prevState, prevStatus, verb, this.controlFailureMessage(err));
        throw err;
      }
      if (!accepted) {
        this.revertRemoteControlFailure(nodeId, meta, opGen, prevState, prevStatus, verb, `Remote ${verb} denied`);
        return undefined;
      }
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      if (this.metaById.get(nodeId) !== meta || meta.generation !== opGen) {
        return this.project(latestRecord);
      }
      meta.controlFailure = undefined;
      meta.needsAttention = undefined;
      meta.generation += 1;
      const stopped: FleetNodeRecord = { ...latestRecord, status: 'done', updatedAt: Date.now() };
      this.sink.commit([{ event: { type: 'fleet.upserted', node: stopped } }]);
      return this.project(stopped);
    } finally {
      this.terminatingNodeIds.delete(nodeId);
    }
  }

  /** Async counterpart to `interruptNode`, awaiting remote cluster control when `hostNodeId` is set. */
  async interruptNodeAsync(nodeId: string): Promise<FleetProcessNode | undefined> {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    if (isRemoteFleetNode(this.hydrateRecord(existing))) {
      return this.runRemoteTerminalVerbAsync(nodeId, 'interrupt');
    }
    return this.interruptNode(nodeId);
  }

  /** Graceful operator interrupt (`state: 'interrupted'`, distinct from hard `killNode`). Allows interrupting paused nodes cleanly. */
  interruptNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot interrupt terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!remote) assertNotWatchedProgram(projected);
    if (remote && !this.handlers.onRemoteControl) {
      throw new Error(
        `Remote fleet node "${nodeId}" on host "${projected.hostNodeId ?? 'unknown'}" cannot be controlled without onRemoteControl handler`,
      );
    }
    const prevState = meta.state;
    const prevStatus = existing.status;
    let remotePending: Promise<boolean> | undefined;
    const sessionSid = this.resolveSessionNodeSessionId(existing);
    const prevTerminated = sessionSid !== undefined ? this.terminatedSessionStates.get(sessionSid) : undefined;
    const companionNodeId =
      sessionSid !== undefined
        ? (nodeId === `sub_${sessionSid}` ? `session:${sessionSid}` : `sub_${sessionSid}`)
        : undefined;
    const companionRecord =
      companionNodeId !== undefined
        ? this.sink.listFleetNodes().find((n) => n.id === companionNodeId)
        : undefined;
    const companionMeta =
      companionRecord !== undefined
        ? this.ensureMeta(companionRecord)
        : companionNodeId !== undefined
          ? this.metaById.get(companionNodeId)
          : undefined;
    const prevCompanionState = companionMeta?.state;
    const prevCompanionAttention = companionMeta?.needsAttention;
    let companionMutated = false;
    let companionOpGen: number | undefined;
    let addedCompanionTerminating = false;
    meta.generation += 1;
    meta.controlGen += 1;
    const opGen = meta.generation;
    this.terminatingNodeIds.add(nodeId);
    meta.state = 'interrupted';
    if (sessionSid !== undefined) {
      this.terminatedSessionStates.set(sessionSid, 'interrupted');
      if (companionMeta && !TERMINAL_STATES.has(companionMeta.state)) {
        companionMeta.state = 'interrupted';
        companionMeta.generation += 1;
        companionMeta.controlGen += 1;
        companionOpGen = companionMeta.generation;
        companionMeta.needsAttention = undefined;
        companionMutated = true;
        if (companionNodeId !== undefined && !this.terminatingNodeIds.has(companionNodeId)) {
          this.terminatingNodeIds.add(companionNodeId);
          addedCompanionTerminating = true;
        }
      }
    }
    try {
      try {
        if (remote) {
          remotePending = dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'interrupt');
        } else if (this.handlers.onInterruptNode) {
          this.handlers.onInterruptNode(projected);
        } else {
          this.handlers.onStopNode?.(projected);
        }
      } catch (err) {
        if (sessionSid !== undefined) {
          if (prevTerminated === undefined) this.terminatedSessionStates.delete(sessionSid);
          else this.terminatedSessionStates.set(sessionSid, prevTerminated);
          if (
            companionMutated
            && companionMeta
            && prevCompanionState !== undefined
            && companionMeta.state === 'interrupted'
            && (companionNodeId === undefined || this.metaById.get(companionNodeId) === companionMeta)
            && companionMeta.generation === companionOpGen
          ) {
            companionMeta.state = prevCompanionState;
            companionMeta.needsAttention = prevCompanionAttention;
            companionMeta.generation += 1;
            companionMeta.controlGen += 1;
          }
        }
        const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
        if (!latestRecord) {
          this.metaById.delete(nodeId);
        } else if (this.metaById.get(nodeId) === meta && meta.generation === opGen) {
          meta.state = prevState;
          meta.generation += 1;
          meta.controlGen += 1;
          meta.controlFailure = {
            verb: 'interrupt',
            message: this.controlFailureMessage(err),
            at: Date.now(),
          };
        }
        throw err;
      }
      const now = Date.now();
      const eventsToCommit: Array<{ event: { type: 'fleet.upserted'; node: FleetNodeRecord } }> = [];
      if (companionMutated && companionNodeId !== undefined && companionMeta !== undefined) {
        const latestCompanionRecord = this.sink.listFleetNodes().find((n) => n.id === companionNodeId);
        if (!latestCompanionRecord) {
          this.metaById.delete(companionNodeId);
        } else if (
          this.metaById.get(companionNodeId) === companionMeta
          && companionMeta.generation === companionOpGen
        ) {
          companionMeta.controlFailure = undefined;
          companionMeta.needsAttention = undefined;
          companionMeta.generation += 1;
          const stoppedCompanion: FleetNodeRecord = {
            ...latestCompanionRecord,
            status: 'done',
            updatedAt: now,
          };
          eventsToCommit.push({ event: { type: 'fleet.upserted', node: stoppedCompanion } });
        }
      }
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        if (eventsToCommit.length > 0) {
          this.sink.commit(eventsToCommit);
        }
        return undefined;
      }
      const latestMeta = this.metaById.get(nodeId);
      if (!latestMeta || latestMeta !== meta || latestMeta.generation !== opGen) {
        if (eventsToCommit.length > 0) {
          this.sink.commit(eventsToCommit);
        }
        return this.project(latestRecord);
      }
      meta.controlFailure = undefined;
      meta.needsAttention = undefined;
      meta.generation += 1;
      const committedGen = meta.generation;
      const stopped: FleetNodeRecord = { ...latestRecord, status: 'done', updatedAt: now };
      eventsToCommit.unshift({ event: { type: 'fleet.upserted', node: stopped } });
      this.sink.commit(eventsToCommit);
      if (remotePending) {
        void remotePending.then(
          (accepted) => {
            if (!accepted) {
              this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'interrupt', 'Remote interrupt denied');
            }
          },
          (err) => {
            this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'interrupt', this.controlFailureMessage(err));
          },
        );
      }
      return this.project(stopped);
    } finally {
      this.terminatingNodeIds.delete(nodeId);
      if (addedCompanionTerminating && companionNodeId !== undefined) {
        this.terminatingNodeIds.delete(companionNodeId);
      }
    }
  }

  /** Async counterpart to `killNode`, awaiting remote cluster control when `hostNodeId` is set. */
  async killNodeAsync(nodeId: string): Promise<FleetProcessNode | undefined> {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    if (isRemoteFleetNode(this.hydrateRecord(existing))) {
      return this.runRemoteTerminalVerbAsync(nodeId, 'kill');
    }
    return this.killNode(nodeId);
  }

  /** Hard operator kill (`state: 'killed'`, one-way terminal). */
  killNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot kill terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!remote) assertNotWatchedProgram(projected);
    if (remote && !this.handlers.onRemoteControl) {
      throw new Error(
        `Remote fleet node "${nodeId}" on host "${projected.hostNodeId ?? 'unknown'}" cannot be controlled without onRemoteControl handler`,
      );
    }
    const prevState = meta.state;
    const prevStatus = existing.status;
    let remotePending: Promise<boolean> | undefined;
    const sessionSid = this.resolveSessionNodeSessionId(existing);
    const prevTerminated = sessionSid !== undefined ? this.terminatedSessionStates.get(sessionSid) : undefined;
    const companionNodeId =
      sessionSid !== undefined
        ? (nodeId === `sub_${sessionSid}` ? `session:${sessionSid}` : `sub_${sessionSid}`)
        : undefined;
    const companionRecord =
      companionNodeId !== undefined
        ? this.sink.listFleetNodes().find((n) => n.id === companionNodeId)
        : undefined;
    const companionMeta =
      companionRecord !== undefined
        ? this.ensureMeta(companionRecord)
        : companionNodeId !== undefined
          ? this.metaById.get(companionNodeId)
          : undefined;
    const prevCompanionState = companionMeta?.state;
    const prevCompanionAttention = companionMeta?.needsAttention;
    let companionMutated = false;
    let companionOpGen: number | undefined;
    let addedCompanionTerminating = false;
    meta.generation += 1;
    meta.controlGen += 1;
    const opGen = meta.generation;
    this.terminatingNodeIds.add(nodeId);
    meta.state = 'killed';
    if (sessionSid !== undefined) {
      this.terminatedSessionStates.set(sessionSid, 'killed');
      if (companionMeta && !TERMINAL_STATES.has(companionMeta.state)) {
        companionMeta.state = 'killed';
        companionMeta.generation += 1;
        companionMeta.controlGen += 1;
        companionOpGen = companionMeta.generation;
        companionMeta.needsAttention = undefined;
        companionMutated = true;
        if (companionNodeId !== undefined && !this.terminatingNodeIds.has(companionNodeId)) {
          this.terminatingNodeIds.add(companionNodeId);
          addedCompanionTerminating = true;
        }
      }
    }
    try {
      try {
        if (remote) {
          remotePending = dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'kill');
        } else if (this.handlers.onKillNode) {
          this.handlers.onKillNode(projected);
        } else {
          this.handlers.onStopNode?.(existing);
        }
      } catch (err) {
        if (sessionSid !== undefined) {
          if (prevTerminated === undefined) this.terminatedSessionStates.delete(sessionSid);
          else this.terminatedSessionStates.set(sessionSid, prevTerminated);
          if (
            companionMutated
            && companionMeta
            && prevCompanionState !== undefined
            && companionMeta.state === 'killed'
            && (companionNodeId === undefined || this.metaById.get(companionNodeId) === companionMeta)
            && companionMeta.generation === companionOpGen
          ) {
            companionMeta.state = prevCompanionState;
            companionMeta.needsAttention = prevCompanionAttention;
            companionMeta.generation += 1;
            companionMeta.controlGen += 1;
          }
        }
        const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
        if (!latestRecord) {
          this.metaById.delete(nodeId);
        } else if (this.metaById.get(nodeId) === meta && meta.generation === opGen) {
          meta.state = prevState;
          meta.generation += 1;
          meta.controlGen += 1;
          meta.controlFailure = {
            verb: 'kill',
            message: this.controlFailureMessage(err),
            at: Date.now(),
          };
        }
        throw err;
      }
      const now = Date.now();
      const eventsToCommit: Array<{ event: { type: 'fleet.upserted'; node: FleetNodeRecord } }> = [];
      if (companionMutated && companionNodeId !== undefined && companionMeta !== undefined) {
        const latestCompanionRecord = this.sink.listFleetNodes().find((n) => n.id === companionNodeId);
        if (!latestCompanionRecord) {
          this.metaById.delete(companionNodeId);
        } else if (
          this.metaById.get(companionNodeId) === companionMeta
          && companionMeta.generation === companionOpGen
        ) {
          companionMeta.controlFailure = undefined;
          companionMeta.needsAttention = undefined;
          companionMeta.generation += 1;
          const stoppedCompanion: FleetNodeRecord = {
            ...latestCompanionRecord,
            status: 'done',
            updatedAt: now,
          };
          eventsToCommit.push({ event: { type: 'fleet.upserted', node: stoppedCompanion } });
        }
      }
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        if (eventsToCommit.length > 0) {
          this.sink.commit(eventsToCommit);
        }
        return undefined;
      }
      const latestMeta = this.metaById.get(nodeId);
      if (!latestMeta || latestMeta !== meta || latestMeta.generation !== opGen) {
        if (eventsToCommit.length > 0) {
          this.sink.commit(eventsToCommit);
        }
        return this.project(latestRecord);
      }
      meta.controlFailure = undefined;
      meta.needsAttention = undefined;
      meta.generation += 1;
      const committedGen = meta.generation;
      const stopped: FleetNodeRecord = { ...latestRecord, status: 'done', updatedAt: now };
      eventsToCommit.unshift({ event: { type: 'fleet.upserted', node: stopped } });
      this.sink.commit(eventsToCommit);
      if (remotePending) {
        void remotePending.then(
          (accepted) => {
            if (!accepted) {
              this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'kill', 'Remote kill denied');
            }
          },
          (err) => {
            this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'kill', this.controlFailureMessage(err));
          },
        );
      }
      return this.project(stopped);
    } finally {
      this.terminatingNodeIds.delete(nodeId);
      if (addedCompanionTerminating && companionNodeId !== undefined) {
        this.terminatingNodeIds.delete(companionNodeId);
      }
    }
  }

  /** Async counterpart to `pauseNode`, awaiting remote cluster control when `hostNodeId` is set. */
  async pauseNodeAsync(nodeId: string): Promise<FleetProcessNode | undefined> {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    if (!isRemoteFleetNode(this.hydrateRecord(existing))) {
      return this.pauseNode(nodeId);
    }
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot pause terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    if (!projected.capabilities.pausable || !this.handlers.onRemoteControl) {
      throw new Error(`Node ${nodeId} is not pausable`);
    }
    const prevState = meta.state;
    const prevStatus = existing.status;
    meta.generation += 1;
    meta.controlGen += 1;
    const opGen = meta.generation;
    this.pausingNodeIds.add(nodeId);
    meta.state = 'paused';
    try {
      let accepted: boolean;
      try {
        accepted = await dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'pause');
      } catch (err) {
        this.revertRemoteControlFailure(nodeId, meta, opGen, prevState, prevStatus, 'pause', this.controlFailureMessage(err));
        throw err;
      }
      if (!accepted) {
        this.revertRemoteControlFailure(nodeId, meta, opGen, prevState, prevStatus, 'pause', 'Remote pause denied');
        return undefined;
      }
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      if (this.metaById.get(nodeId) !== meta || meta.generation !== opGen) {
        return this.project(latestRecord);
      }
      meta.controlFailure = undefined;
      meta.generation += 1;
      const paused: FleetNodeRecord = { ...latestRecord, status: 'waiting', updatedAt: Date.now() };
      this.sink.commit([{ event: { type: 'fleet.upserted', node: paused } }]);
      return this.project(paused);
    } finally {
      this.pausingNodeIds.delete(nodeId);
    }
  }

  /** Non-terminal operator pause (`state: 'paused'`, resumable when `onResumeNode` or `onRemoteControl` is wired). */
  pauseNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot pause terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!remote) assertNotWatchedProgram(projected);
    if (!projected.capabilities.pausable || (!remote && !this.handlers.onPauseNode) || (remote && !this.handlers.onRemoteControl)) {
      throw new Error(`Node ${nodeId} is not pausable`);
    }
    const prevState = meta.state;
    const prevStatus = existing.status;
    let remotePending: Promise<boolean> | undefined;
    meta.generation += 1;
    meta.controlGen += 1;
    const opGen = meta.generation;
    this.pausingNodeIds.add(nodeId);
    meta.state = 'paused';
    try {
      try {
        if (remote) {
          remotePending = dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'pause');
        } else {
          this.handlers.onPauseNode!(projected);
        }
      } catch (err) {
        const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
        if (!latestRecord) {
          this.metaById.delete(nodeId);
        } else if (this.metaById.get(nodeId) === meta && meta.generation === opGen) {
          meta.state = prevState;
          meta.generation += 1;
          meta.controlGen += 1;
          meta.controlFailure = {
            verb: 'pause',
            message: this.controlFailureMessage(err),
            at: Date.now(),
          };
        }
        throw err;
      }
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      const latestMeta = this.metaById.get(nodeId);
      if (!latestMeta || latestMeta !== meta || latestMeta.generation !== opGen) {
        return this.project(latestRecord);
      }
      meta.controlFailure = undefined;
      meta.generation += 1;
      const committedGen = meta.generation;
      const paused: FleetNodeRecord = { ...latestRecord, status: 'waiting', updatedAt: Date.now() };
      this.sink.commit([{ event: { type: 'fleet.upserted', node: paused } }]);
      if (remotePending) {
        void remotePending.then(
          (accepted) => {
            if (!accepted) {
              this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'pause', 'Remote pause denied');
            }
          },
          (err) => {
            this.revertRemoteControlFailure(nodeId, meta, committedGen, prevState, prevStatus, 'pause', this.controlFailureMessage(err));
          },
        );
      }
      return this.project(paused);
    } finally {
      this.pausingNodeIds.delete(nodeId);
    }
  }

  /**
   * The rows of a session show that it was paused or resumed, in another row or on the machine its agent works on
   * (`isElsewhere`).
   */
  showPause(
    sessionId: string,
    state: 'paused' | 'running' | 'idle',
    { exceptNodeId, isElsewhere = false }: { readonly exceptNodeId?: string; readonly isElsewhere?: boolean } = {},
  ): void {
    for (const record of this.sink.listFleetNodes()) {
      if (record.id === exceptNodeId || this.resolveSessionNodeSessionId(record) !== sessionId || isRemoteFleetNode(record) !== isElsewhere) continue;
      const meta = this.ensureMeta(record);
      if (state === 'paused' ? meta.state === 'paused' || TERMINAL_STATES.has(meta.state) : meta.state !== 'paused') continue;
      meta.state = state;
      meta.generation += 1;
      meta.controlGen += 1;
      meta.needsAttention = undefined;
      this.sink.commit([{ event: { type: 'fleet.upserted', node: { ...record, status: toCoarseStatus(state), updatedAt: Date.now() } } }]);
    }
  }

  /** What a resumed node is when nothing goes on in it. A session, also one of an agent, waits for the user. */
  private stateWithoutWork(record: FleetNodeRecord): ProcessState {
    return record.kind === 'session' || this.resolveSessionNodeSessionId(record) !== undefined ? 'idle' : 'done';
  }

  /**
   * Re-arm a paused node. Refuses killed/interrupted/terminal nodes.
   * When `onResumeNode` returns `false` (no queued/active work started), settles the node out of `'paused'`
   * into `'idle'` (for sessions, also those of agents) or `'done'` (for ephemeral `external-harness` / task nodes)
   * rather than leaving a zombie `'running'` node.
   */
  resumeNode(nodeId: string): FleetProcessNode | undefined {
    if (this.resumingNodeIds.has(nodeId) || this.pausingNodeIds.has(nodeId) || this.terminatingNodeIds.has(nodeId)) {
      throw new Error(`Control operation already in progress for node ${nodeId}`);
    }
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    this.reconcileMetaWithStatus(nodeId, existing.status, meta);
    if (meta.state !== 'paused') {
      throw new Error(`Cannot resume node ${nodeId} from state "${meta.state}" (only paused nodes can be resumed)`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!projected.capabilities.resumable || (!remote && !this.handlers.onResumeNode) || (remote && !this.handlers.onRemoteControl)) {
      throw new Error(`Node ${nodeId} is not resumable`);
    }
    const prevState: ProcessState = meta.state;
    const prevStatus: FleetNodeRecord['status'] = existing.status;
    meta.generation += 1;
    meta.controlGen += 1;
    const resumeGen = meta.generation;
    const resumeControlGen = meta.controlGen;
    let resumeResult: Promise<boolean | void> | boolean | void;
    this.resumingNodeIds.add(nodeId);
    try {
      resumeResult = remote
        ? dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'resume')
        : this.handlers.onResumeNode!(projected);
    } catch (err) {
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
      } else if (this.metaById.get(nodeId) === meta && meta.generation === resumeGen) {
        meta.state = prevState;
        meta.generation += 1;
        meta.controlFailure = {
          verb: 'resume',
          message: this.controlFailureMessage(err),
          at: Date.now(),
        };
      }
      throw err;
    } finally {
      this.resumingNodeIds.delete(nodeId);
    }

    const applyResumeOutcome = (started: boolean | void, expectedGen: number): FleetProcessNode | undefined => {
      const currentRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!currentRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      const currentMeta = this.metaById.get(nodeId);
      if (!currentMeta || currentMeta !== meta || currentMeta.generation !== expectedGen) {
        return this.project(currentRecord);
      }
      currentMeta.controlFailure = undefined;
      if (started === false) {
        const nextState = this.stateWithoutWork(currentRecord);
        currentMeta.state = nextState;
        currentMeta.generation += 1;
        currentMeta.needsAttention = undefined;
        const settled: FleetNodeRecord = {
          ...currentRecord,
          status: toCoarseStatus(nextState),
          updatedAt: Date.now(),
        };
        this.sink.commit([{ event: { type: 'fleet.upserted', node: settled } }]);
        return this.project(settled);
      }
      currentMeta.state = 'running';
      currentMeta.generation += 1;
      const resumed: FleetNodeRecord = { ...currentRecord, status: 'running', updatedAt: Date.now() };
      this.sink.commit([{ event: { type: 'fleet.upserted', node: resumed } }]);
      return this.project(resumed);
    };

    if (isPromiseLike<boolean | void>(resumeResult)) {
      const currentAfterCall = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      const unchangedSync =
        currentAfterCall !== undefined
        && this.metaById.get(nodeId) === meta
        && meta.generation === resumeGen;

      if (!unchangedSync) {
        // Node was deleted or transitioned synchronously inside `onResumeNode`: never overwrite it
        // and never allow later Promise settlement to mutate or stamp `controlFailure` onto it.
        // Still clear stale `controlFailure` if no newer control verb superseded this resume.
        void Promise.resolve(resumeResult).then(() => {}, () => {});
        if (!currentAfterCall) {
          this.metaById.delete(nodeId);
          return undefined;
        }
        if (this.metaById.get(nodeId) === meta && meta.controlGen === resumeControlGen) {
          meta.controlFailure = undefined;
        }
        return this.project(currentAfterCall);
      }

      const initial = applyResumeOutcome(true, resumeGen);
      const pendingGen =
        initial !== undefined && this.metaById.get(nodeId) === meta
          ? meta.generation
          : undefined;

      void Promise.resolve(resumeResult).then(
        (resolved) => {
          if (resolved === false && pendingGen !== undefined) {
            try {
              const latest = this.sink.listFleetNodes().find((n) => n.id === nodeId);
              if (!latest) {
                this.metaById.delete(nodeId);
                return;
              }
              const latestMeta = this.metaById.get(nodeId);
              if (!latestMeta || latestMeta !== meta) return;
              this.reconcileMetaWithStatus(nodeId, latest.status, latestMeta);
              if (latestMeta.generation === pendingGen && latestMeta.state === 'running') {
                if (remote) {
                  this.revertRemoteControlFailure(nodeId, meta, pendingGen, prevState, prevStatus, 'resume', 'Remote resume denied');
                } else {
                  applyResumeOutcome(false, pendingGen);
                }
              }
            } catch {
              // Sink closed during teardown; ignore
            }
          }
        },
        (err) => {
          if (pendingGen === undefined) return;
          let latestRecord: FleetNodeRecord | undefined;
          try {
            latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
          } catch {
            // Sink closed during teardown
            return;
          }
          if (!latestRecord) {
            this.metaById.delete(nodeId);
            return;
          }
          const latestMeta = this.metaById.get(nodeId);
          if (!latestMeta || latestMeta !== meta) return;
          this.reconcileMetaWithStatus(nodeId, latestRecord.status, latestMeta);
          if (latestMeta.generation !== pendingGen || latestMeta.state !== 'running') {
            return;
          }
          latestMeta.controlFailure = {
            verb: 'resume',
            message: this.controlFailureMessage(err),
            at: Date.now(),
          };
          latestMeta.state = prevState;
          latestMeta.generation += 1;
          try {
            const reverted: FleetNodeRecord = {
              ...latestRecord,
              status: prevStatus,
              updatedAt: Date.now(),
            };
            this.sink.commit([{ event: { type: 'fleet.upserted', node: reverted } }]);
          } catch {
            // Sink closed during teardown
          }
        },
      );
      return initial;
    }
    return applyResumeOutcome(resumeResult, resumeGen);
  }

  /**
   * Async counterpart to `resumeNode` used by `fleet.resume` RPC: holds `resumingNodeIds`
   * until `onResumeNode` settles, rolls back state and records `controlFailure` on rejection,
   * and returns the true post-settlement node state instead of an optimistic `'running'` state.
   */
  async resumeNodeAsync(nodeId: string): Promise<FleetProcessNode | undefined> {
    if (this.resumingNodeIds.has(nodeId) || this.pausingNodeIds.has(nodeId) || this.terminatingNodeIds.has(nodeId)) {
      throw new Error(`Control operation already in progress for node ${nodeId}`);
    }
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    this.reconcileMetaWithStatus(nodeId, existing.status, meta);
    if (meta.state !== 'paused') {
      throw new Error(`Cannot resume node ${nodeId} from state "${meta.state}" (only paused nodes can be resumed)`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!projected.capabilities.resumable || (!remote && !this.handlers.onResumeNode) || (remote && !this.handlers.onRemoteControl)) {
      throw new Error(`Node ${nodeId} is not resumable`);
    }
    const prevState: ProcessState = meta.state;
    const prevStatus: FleetNodeRecord['status'] = existing.status;
    meta.generation += 1;
    meta.controlGen += 1;
    const resumeGen = meta.generation;
    const resumeControlGen = meta.controlGen;
    this.resumingNodeIds.add(nodeId);
    let resumeResult: boolean | void;
    try {
      try {
        resumeResult = remote
          ? await dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'resume')
          : await this.handlers.onResumeNode!(projected);
      } catch (err) {
        let latestRecord: FleetNodeRecord | undefined;
        try {
          latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
        } catch {
          // Sink closed during teardown
          throw err;
        }
        if (!latestRecord) {
          this.metaById.delete(nodeId);
        } else if (this.metaById.get(nodeId) === meta && meta.generation === resumeGen) {
          meta.state = prevState;
          meta.generation += 1;
          meta.controlFailure = {
            verb: 'resume',
            message: this.controlFailureMessage(err),
            at: Date.now(),
          };
          if (latestRecord.status !== prevStatus) {
            try {
              const reverted: FleetNodeRecord = {
                ...latestRecord,
                status: prevStatus,
                updatedAt: Date.now(),
              };
              this.sink.commit([{ event: { type: 'fleet.upserted', node: reverted } }]);
            } catch {
              // Sink closed during teardown
            }
          }
        }
        throw err;
      }

      const currentRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!currentRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      const currentMeta = this.metaById.get(nodeId);
      if (!currentMeta || currentMeta !== meta) {
        return this.project(currentRecord);
      }
      if (currentMeta.generation !== resumeGen) {
        // Synchronous queue drain inside `onResumeNode` incremented `generation`; clear stale
        // `controlFailure` as long as no newer control verb superseded this resume.
        if (currentMeta.controlGen === resumeControlGen) {
          currentMeta.controlFailure = undefined;
        }
        return this.project(currentRecord);
      }
      currentMeta.controlFailure = undefined;
      if (resumeResult === false) {
        if (remote) {
          this.revertRemoteControlFailure(nodeId, meta, resumeGen, prevState, prevStatus, 'resume', 'Remote resume denied');
          return undefined;
        }
        const nextState = this.stateWithoutWork(currentRecord);
        currentMeta.state = nextState;
        currentMeta.generation += 1;
        currentMeta.needsAttention = undefined;
        const settled: FleetNodeRecord = {
          ...currentRecord,
          status: toCoarseStatus(nextState),
          updatedAt: Date.now(),
        };
        this.sink.commit([{ event: { type: 'fleet.upserted', node: settled } }]);
        return this.project(settled);
      }
      currentMeta.state = 'running';
      currentMeta.generation += 1;
      const resumed: FleetNodeRecord = { ...currentRecord, status: 'running', updatedAt: Date.now() };
      this.sink.commit([{ event: { type: 'fleet.upserted', node: resumed } }]);
      return this.project(resumed);
    } finally {
      this.resumingNodeIds.delete(nodeId);
    }
  }

  private applySteerSettlement(
    nodeId: string,
    meta: NodeMeta,
    opControlGen: number,
    opSteerSeq: number,
    cleanMessage: string,
    outcome: boolean | void,
  ): FleetProcessNode | undefined {
    let latestRecord: FleetNodeRecord | undefined;
    try {
      latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    } catch {
      return undefined;
    }
    if (!latestRecord) {
      this.metaById.delete(nodeId);
      return undefined;
    }
    const latestMeta = this.metaById.get(nodeId);
    if (
      !latestMeta
      || latestMeta !== meta
      || latestMeta.controlGen !== opControlGen
      || latestMeta.steerSeq !== opSteerSeq
      || TERMINAL_STATES.has(latestMeta.state)
    ) {
      return outcome === false ? undefined : this.project(latestRecord);
    }
    if (outcome === false) {
      meta.controlFailure = {
        verb: 'steer',
        message: 'Steer denied',
        at: Date.now(),
      };
      return undefined;
    }
    meta.controlFailure = undefined;
    meta.activity = { kind: 'phase', text: `Steered: ${firstChars(cleanMessage, 80)}`, at: Date.now() };
    return this.project(latestRecord);
  }

  private recordSteerFailure(
    nodeId: string,
    meta: NodeMeta,
    opControlGen: number,
    opSteerSeq: number,
    err: unknown,
  ): void {
    let latestRecord: FleetNodeRecord | undefined;
    try {
      latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    } catch {
      return;
    }
    if (!latestRecord) {
      this.metaById.delete(nodeId);
    } else if (
      this.metaById.get(nodeId) === meta
      && meta.controlGen === opControlGen
      && meta.steerSeq === opSteerSeq
      && !TERMINAL_STATES.has(meta.state)
    ) {
      meta.controlFailure = {
        verb: 'steer',
        message: this.controlFailureMessage(err),
        at: Date.now(),
      };
    }
  }

  /**
   * Queue an operator steering message for a live conversational node, awaiting async
   * `onSteerNode` hooks and delivery before clearing `controlFailure` or stamping `Steered:`.
   */
  async steerNodeAsync(nodeId: string, message: string): Promise<FleetProcessNode | undefined> {
    const clean = message.trim();
    if (!clean) throw new Error('Steer message cannot be empty');
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    const boundSessionId = existing.sessionId ?? meta.sessionId ?? this.resolveSessionNodeSessionId(existing);
    if (boundSessionId !== undefined && this.isSessionTerminated(boundSessionId)) {
      throw new Error(`Node ${nodeId} is bound to terminated session "${boundSessionId}" and is not steerable`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!projected.capabilities.steerable || (!remote && !this.handlers.onSteerNode) || (remote && !this.handlers.onRemoteControl)) {
      throw new Error(`Node ${nodeId} is not steerable`);
    }
    // Fence steering with `controlGen` + `steerSeq` (NOT coarse `generation`) so normal
    // `idle -> running` / `running -> running` transitions emitted by `onSteerNode` itself
    // do not drop `Steered:` activity updates or leave stale `controlFailure` stuck.
    const opControlGen = meta.controlGen;
    meta.steerSeq += 1;
    const opSteerSeq = meta.steerSeq;
    let outcome: boolean | void;
    try {
      outcome = remote
        ? await dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'steer', { text: clean })
        : await this.handlers.onSteerNode!(projected, clean);
    } catch (err) {
      this.recordSteerFailure(nodeId, meta, opControlGen, opSteerSeq, err);
      throw err;
    }
    return this.applySteerSettlement(nodeId, meta, opControlGen, opSteerSeq, clean, outcome);
  }

  /** Queue an operator steering message for a live conversational node. */
  steerNode(nodeId: string, message: string): FleetProcessNode | undefined {
    const clean = message.trim();
    if (!clean) throw new Error('Steer message cannot be empty');
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    const boundSessionId = existing.sessionId ?? meta.sessionId ?? this.resolveSessionNodeSessionId(existing);
    if (boundSessionId !== undefined && this.isSessionTerminated(boundSessionId)) {
      throw new Error(`Node ${nodeId} is bound to terminated session "${boundSessionId}" and is not steerable`);
    }
    const projected = this.project(existing);
    const remote = isRemoteFleetNode(projected);
    if (!projected.capabilities.steerable || (!remote && !this.handlers.onSteerNode) || (remote && !this.handlers.onRemoteControl)) {
      throw new Error(`Node ${nodeId} is not steerable`);
    }
    const opControlGen = meta.controlGen;
    meta.steerSeq += 1;
    const opSteerSeq = meta.steerSeq;
    let steerResult: Promise<boolean | void> | boolean | void;
    try {
      steerResult = remote
        ? dispatchRemoteControl(this.handlers.onRemoteControl, projected, 'steer', { text: clean })
        : this.handlers.onSteerNode!(projected, clean);
    } catch (err) {
      this.recordSteerFailure(nodeId, meta, opControlGen, opSteerSeq, err);
      throw err;
    }
    if (isPromiseLike<boolean | void>(steerResult)) {
      // Defer `Steered:` / `controlFailure` until async hook & delivery settle.
      void Promise.resolve(steerResult).then(
        (resolved) => {
          this.applySteerSettlement(nodeId, meta, opControlGen, opSteerSeq, clean, resolved);
        },
        (err) => {
          this.recordSteerFailure(nodeId, meta, opControlGen, opSteerSeq, err);
        },
      );
      const latestRecord = this.sink.listFleetNodes().find((n) => n.id === nodeId);
      if (!latestRecord) {
        this.metaById.delete(nodeId);
        return undefined;
      }
      return this.project(latestRecord);
    }
    return this.applySteerSettlement(nodeId, meta, opControlGen, opSteerSeq, clean, steerResult);
  }

  /** Async counterpart to `stopNode`, awaiting remote cluster control when `hostNodeId` is set. */
  async stopNodeAsync(nodeId: string): Promise<FleetNodeRecord | undefined> {
    const interrupted = await this.interruptNodeAsync(nodeId);
    if (!interrupted) return undefined;
    return this.sink.listFleetNodes().find((n) => n.id === nodeId);
  }

  /** Operator-initiated stop: delegates to `interruptNode` (never marks done if callback throws). */
  stopNode(nodeId: string): FleetNodeRecord | undefined {
    const interrupted = this.interruptNode(nodeId);
    if (!interrupted) return undefined;
    return this.sink.listFleetNodes().find((n) => n.id === nodeId);
  }

  removeNode(nodeId: string): void {
    this.metaById.delete(nodeId);
    this.sink.commit([{ event: { type: 'fleet.removed', nodeId } }]);
  }

  /**
   * Prune all in-memory metadata, termination tombstones, and archived entries belonging to
   * `sessionId` (including `session:<id>`, `sub_<id>`, and any `turn_*`/custom nodes tracked
   * with `sessionId`), even after SQLite `fleet_nodes` rows have already been deleted by `session.deleted`.
   */
  pruneBySessionId(sessionId: string): number {
    const sessionNodeId = `session:${sessionId}`;
    const subNodeId = `sub_${sessionId}`;
    let removed = 0;
    this.terminatedSessionStates.delete(sessionId);
    for (const [id, meta] of [...this.metaById.entries()]) {
      if (meta.sessionId === sessionId || id === sessionNodeId || id === subNodeId) {
        this.metaById.delete(id);
        removed += 1;
      }
    }
    for (let i = this.archive.length - 1; i >= 0; i -= 1) {
      const archived = this.archive[i]!;
      if (archived.sessionId === sessionId || archived.id === sessionNodeId || archived.id === subNodeId) {
        this.archive.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  cleanFinishedNodes(): number {
    const finished = this.listProcessNodes(false).filter((n) => {
      if (!TERMINAL_STATES.has(n.state)) return false;
      // Do not remove a `killed`/`interrupted` session node before its async turn cancellation settles,
      // preventing callers/SessionEngine from losing terminal state while `activeTurnId` is still unwinding.
      if (n.state === 'killed' || n.state === 'interrupted') {
        const sid = this.resolveSessionNodeSessionId(n);
        if (sid !== undefined && this.sink.getSession(sid)?.activeTurnId) {
          return false;
        }
      }
      return true;
    });
    for (const node of finished) {
      this.archiveNode(node);
      this.removeNode(node.id);
    }
    return finished.length;
  }
}

export function createFleetModule(
  fleet: FleetCoordinator,
  options?: CreateFleetModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'fleet',
      name: 'Agent Fleet & Harnesses',
      version: '4.4.0',
      kind: 'core',
      description: 'Active subagents and external CLI harnesses with fine-grained lifecycle control and telemetry',
      capabilities: [
        'fleet.list',
        'fleet.inspect',
        'fleet.register',
        'fleet.stop',
        'fleet.interrupt',
        'fleet.kill',
        'fleet.pause',
        'fleet.resume',
        'fleet.steer',
        'fleet.clean',
        'fleet.archive',
      ],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'fleet.list',
        riskClass: 'read',
        description: 'List active fleet nodes (hiding background services unless requested)',
        inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
        handler: async (p) => {
          const readFilter = options?.resolveReadFilter?.();
          const includeBackground = p?.includeBackground ?? false;
          return {
            nodes: readFilter
              ? fleet.listNodesForPrincipal(includeBackground, readFilter)
              : fleet.listNodes(includeBackground),
          };
        },
      });
      ctx.registerRpc({
        method: 'fleet.inspect',
        riskClass: 'read',
        description: 'List rich fleet process nodes including states, capabilities, attention, usage, and cost',
        inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
        handler: async (p) => {
          const readFilter = options?.resolveReadFilter?.();
          const includeBackground = p?.includeBackground ?? false;
          if (readFilter) {
            return fleet.listProcessNodesForPrincipal(includeBackground, readFilter);
          }
          return {
            nodes: fleet.listProcessNodes(includeBackground),
            aggregate: fleet.getAggregateUsage(includeBackground),
          };
        },
      });
      const filterProcessNode = (node: FleetProcessNode | undefined): FleetProcessNode | undefined => {
        if (!node) return undefined;
        const readFilter = options?.resolveReadFilter?.();
        if (!readFilter) return node;
        return filterFleetProcessNodesForPrincipal([node], readFilter)[0];
      };
      const filterNodeRecord = (node: FleetNodeRecord | undefined): FleetNodeRecord | undefined => {
        if (!node) return undefined;
        const readFilter = options?.resolveReadFilter?.();
        if (!readFilter) return node;
        return filterFleetNodesForPrincipal([node], readFilter)[0];
      };
      const registeredByPrincipal = new Map<string, Set<string>>();
      const getLivePrincipalNodes = (principalBucket: string): Set<string> => {
        let bucket = registeredByPrincipal.get(principalBucket);
        if (!bucket) {
          bucket = new Set<string>();
          registeredByPrincipal.set(principalBucket, bucket);
          return bucket;
        }
        for (const id of [...bucket]) {
          if (!fleet.getProcessNode(id)) {
            bucket.delete(id);
          }
        }
        return bucket;
      };
      const assertCanControlNode = (nodeId: string): void => {
        const readFilter = options?.resolveReadFilter?.();
        assertPrincipalCanControlNode(nodeId, fleet.getProcessNode(nodeId), readFilter);
      };

      ctx.registerRpc({
        method: 'fleet.register',
        riskClass: 'write',
        description: 'Register or update a fleet node',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128).optional(),
          parentId: z.string().trim().min(1).max(128).optional(),
          label: z.string().trim().min(1).max(MAX_FLEET_LABEL_CHARS),
          kind: z.enum(['session', 'subagent', 'external-harness', 'background-service']),
          driverId: DriverIdSchema.optional(),
          status: z.enum(['running', 'idle', 'waiting', 'done', 'error']).optional(),
          state: z.enum(['running', 'idle', 'queued', 'awaiting-approval', 'done', 'error']).optional(),
          isBackgroundService: z.boolean().optional(),
          sessionId: z.string().trim().min(1).max(128).optional(),
        }),
        handler: async (p) => {
          if (p.id !== undefined && RESERVED_OBSERVED_ID_RE.test(p.id)) {
            throw new Error(`Fleet node id "${p.id}" uses reserved "obs_" prefix`);
          }
          if (p.id !== undefined && RESERVED_ENGINE_MANAGED_ID_RE.test(p.id)) {
            throw new Error(`Fleet node id "${p.id}" uses reserved engine-managed prefix`);
          }
          if (p.isBackgroundService === true && p.kind !== 'background-service') {
            throw new Error('Only background-service fleet nodes may set isBackgroundService=true');
          }
          const readFilter = options?.resolveReadFilter?.();
          if (isGuestPrincipalFilter(readFilter)) {
            throw new Error('Forbidden: guest principals cannot register fleet nodes');
          }
          const isRestrictedCaller = isRestrictedFleetFilter(readFilter);
          if (isRestrictedCaller && (p.kind === 'background-service' || p.kind === 'external-harness')) {
            throw new Error(`Forbidden: only admin principals may register ${p.kind} fleet nodes`);
          }
          if (isRestrictedCaller && p.state === 'awaiting-approval') {
            throw new Error('Forbidden: only admin principals may register fleet nodes in awaiting-approval state');
          }
          const existing = p.id !== undefined ? fleet.getProcessNode(p.id) : undefined;
          if (existing && isRestrictedCaller && isHostGlobalFleetNode(existing)) {
            throw new Error(`Forbidden: only admin principals may update ${existing.kind} fleet nodes`);
          }
          if (isNonOwnerUserPrincipalFilter(readFilter)) {
            const hasScope = readFilter?.sessionId !== undefined || readFilter?.allowedSessionIds !== undefined;
            if (!hasScope || !p.sessionId) {
              throw new Error('Forbidden: non-owner user principal must bind registered fleet nodes to an allowed session');
            }
          }
          const parentNode = p.parentId !== undefined ? fleet.getProcessNode(p.parentId) : undefined;
          if (
            isRestrictedCaller && p.parentId !== undefined
            && (RESERVED_OBSERVED_ID_RE.test(p.parentId) || RESERVED_SERVICE_ID_RE.test(p.parentId) || (parentNode && isHostGlobalFleetNode(parentNode)))
          ) {
            throw new Error('Forbidden: restricted principals cannot attach fleet nodes to host-global or service parents');
          }
          const parentSidFromId =
            p.parentId !== undefined && p.parentId.startsWith('session:') && p.parentId.length > 'session:'.length
              ? p.parentId.slice('session:'.length)
              : undefined;
          if (readFilter?.allowedSessionIds !== undefined) {
            if (!sessionAllowedByList(p.sessionId, readFilter.allowedSessionIds)) {
              throw new Error('Forbidden: principal may only register fleet nodes within allowed sessions');
            }
            if (existing && !sessionAllowedByList(existing.sessionId, readFilter.allowedSessionIds)) {
              throw new Error('Forbidden: cannot update fleet node outside caller allowed sessions');
            }
            if (p.parentId !== undefined) {
              const parentAllowed = parentNode
                ? sessionAllowedByList(parentNode.sessionId, readFilter.allowedSessionIds)
                  && (!isRestrictedCaller || !isHostGlobalFleetNode(parentNode))
                : parentSidFromId !== undefined && sessionAllowedByList(parentSidFromId, readFilter.allowedSessionIds);
              if (!parentAllowed) {
                throw new Error('Forbidden: parentId must reference a fleet node or session within allowed sessions');
              }
            }
          }
          if (readFilter?.sessionId !== undefined) {
            if (p.sessionId !== readFilter.sessionId) {
              throw new Error('Forbidden: session-scoped principal may only register fleet nodes bound to its own session');
            }
            if (existing && existing.sessionId !== readFilter.sessionId) {
              throw new Error('Forbidden: cannot update fleet node outside caller session scope');
            }
            if (p.parentId !== undefined) {
              const parentAllowed = parentNode
                ? parentNode.sessionId === readFilter.sessionId && !isHostGlobalFleetNode(parentNode)
                : parentSidFromId === readFilter.sessionId;
              if (!parentAllowed) {
                throw new Error('Forbidden: parentId must reference a fleet node or session within caller session scope');
              }
            }
          }
          if (readFilter?.isPeer === true) {
            if (!p.sessionId) {
              throw new Error('Forbidden: peer principals must bind registered fleet nodes to a sessionId');
            }
            if (existing && !isPeerVisibleFleetNode(existing)) {
              throw new Error('Forbidden: peer principals may only update session-bound non-host fleet nodes');
            }
            if (p.parentId !== undefined && (RESERVED_OBSERVED_ID_RE.test(p.parentId) || RESERVED_SERVICE_ID_RE.test(p.parentId) || (parentNode && !isPeerVisibleFleetNode(parentNode)))) {
              throw new Error('Forbidden: peer principals may only attach fleet nodes to session-bound non-host parents');
            }
          }
          if (p.kind === 'session' && !existing) {
            throw new Error('Session fleet nodes are engine-managed and cannot be created via fleet.register');
          }
          const principalBucket = isRestrictedCaller
            ? (readFilter?.principalKey ?? (readFilter?.sessionId ? `session:${readFilter.sessionId}` : 'restricted'))
            : undefined;
          if (!existing) {
            const allLiveNodes = fleet.listNodes(true);
            if (allLiveNodes.length >= MAX_LIVE_FLEET_NODES) {
              throw new Error(`Maximum live fleet nodes (${MAX_LIVE_FLEET_NODES}) reached; clean finished nodes first`);
            }
            if (p.sessionId !== undefined) {
              const sessionNodeCount = allLiveNodes.filter((n) => n.sessionId === p.sessionId).length;
              if (sessionNodeCount >= MAX_LIVE_FLEET_NODES_PER_SESSION) {
                throw new Error(
                  `Maximum live fleet nodes per session (${MAX_LIVE_FLEET_NODES_PER_SESSION}) reached for session "${p.sessionId}"; clean finished nodes first`,
                );
              }
            }
            if (principalBucket !== undefined) {
              const principalNodes = getLivePrincipalNodes(principalBucket);
              if (principalNodes.size >= MAX_LIVE_FLEET_NODES_PER_PRINCIPAL) {
                throw new Error(
                  `Maximum live fleet nodes per principal (${MAX_LIVE_FLEET_NODES_PER_PRINCIPAL}) reached; clean finished nodes first`,
                );
              }
            }
          }
          const created = fleet.upsertNode(p);
          if (principalBucket !== undefined) {
            getLivePrincipalNodes(principalBucket).add(created.id);
          }
          return filterNodeRecord(created) ?? created;
        },
      });
      ctx.registerRpc({
        method: 'fleet.stop',
        riskClass: 'exec',
        description: 'Gracefully stop an active fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const stopped = await fleet.stopNodeAsync(p.nodeId);
          return { ok: Boolean(stopped), node: filterNodeRecord(stopped) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.interrupt',
        riskClass: 'exec',
        description: 'Interrupt an active fleet worker gracefully',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const node = await fleet.interruptNodeAsync(p.nodeId);
          return { ok: Boolean(node), node: filterProcessNode(node) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.kill',
        riskClass: 'exec',
        description: 'Force-kill an active fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const node = await fleet.killNodeAsync(p.nodeId);
          return { ok: Boolean(node), node: filterProcessNode(node) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.pause',
        riskClass: 'exec',
        description: 'Pause a fleet worker without terminating it',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const node = await fleet.pauseNodeAsync(p.nodeId);
          return { ok: Boolean(node), node: filterProcessNode(node) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.resume',
        riskClass: 'exec',
        description: 'Resume a paused fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const node = await fleet.resumeNodeAsync(p.nodeId);
          return { ok: Boolean(node), node: filterProcessNode(node) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.steer',
        riskClass: 'write',
        description: 'Send a steering message to a live conversational fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1), message: z.string().min(1) }),
        handler: async (p) => {
          assertCanControlNode(p.nodeId);
          const node = await fleet.steerNodeAsync(p.nodeId, p.message);
          return { ok: Boolean(node), node: filterProcessNode(node) };
        },
      });
      ctx.registerRpc({
        method: 'fleet.clean',
        riskClass: 'write',
        description: 'Archive and remove finished (done/error/interrupted/killed) non-background fleet nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const readFilter = options?.resolveReadFilter?.();
          if (isRestrictedFleetFilter(readFilter)) {
            throw new Error('Forbidden: only admin principals may clean finished fleet nodes');
          }
          return { cleaned: fleet.cleanFinishedNodes() };
        },
      });
      ctx.registerRpc({
        method: 'fleet.archive',
        riskClass: 'read',
        description: 'List archived terminal fleet nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const readFilter = options?.resolveReadFilter?.();
          return {
            nodes: readFilter
              ? fleet.listArchivedNodesForPrincipal(readFilter)
              : fleet.listArchivedNodes(),
          };
        },
      });
    },
  });
}
