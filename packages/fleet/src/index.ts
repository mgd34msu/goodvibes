import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  DriverIdSchema,
  type DriverId,
  type FleetNodeRecord,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

export type ProcessState =
  | 'running'
  | 'idle'
  | 'queued'
  | 'paused'
  | 'awaiting-approval'
  | 'interrupted'
  | 'killed'
  | 'done'
  | 'error';

export type FleetControlVerb = 'interrupt' | 'kill' | 'pause' | 'resume' | 'steer';

export type ProcessAttentionReason = 'approval' | 'input' | 'pick' | 'conflict';

export interface ProcessAttention {
  readonly reason: ProcessAttentionReason;
  readonly detail?: string | undefined;
  readonly at: number;
}

export interface ProcessUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens?: number | undefined;
  readonly llmCallCount: number;
  readonly turnCount: number;
  readonly toolCallCount: number;
}

export type ProcessCostState = 'priced' | 'unpriced' | 'estimated';
export type ProcessCostSource = 'user' | 'provider' | 'catalog' | 'mixed';

export interface ProcessActivity {
  readonly kind: 'tool' | 'output-line' | 'phase';
  readonly text: string;
  readonly toolName?: string | undefined;
  readonly at: number;
}

export interface ProcessCapabilities {
  readonly interruptible: boolean;
  readonly killable: boolean;
  readonly pausable: boolean;
  readonly resumable: boolean;
  readonly steerable: boolean;
}

export interface ProcessControlFailure {
  readonly verb: FleetControlVerb;
  readonly message: string;
  readonly at: number;
}

export interface FleetProcessNode extends FleetNodeRecord {
  readonly state: ProcessState;
  readonly capabilities: ProcessCapabilities;
  readonly needsAttention?: ProcessAttention | undefined;
  readonly usage?: ProcessUsage | undefined;
  readonly costState: ProcessCostState;
  readonly costUsd: number | null;
  readonly costSource?: ProcessCostSource | undefined;
  readonly activity?: ProcessActivity | undefined;
  readonly controlFailure?: ProcessControlFailure | undefined;
  readonly observedPid?: number | undefined;
}

export interface ObservedExternalProcess {
  readonly pid: number;
  readonly driverId: DriverId;
  readonly command: string;
  readonly label: string;
}

export interface FleetControlHandlers {
  readonly onStopNode?: ((node: FleetNodeRecord) => void) | undefined;
  readonly onInterruptNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onKillNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onPauseNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onResumeNode?: ((node: FleetProcessNode) => void) | undefined;
  readonly onSteerNode?: ((node: FleetProcessNode, message: string) => void) | undefined;
  readonly maxArchivedNodes?: number | undefined;
}

interface NodeMeta {
  state: ProcessState;
  needsAttention?: ProcessAttention | undefined;
  usage?: ProcessUsage | undefined;
  costState: ProcessCostState;
  costUsd: number | null;
  costSource?: ProcessCostSource | undefined;
  activity?: ProcessActivity | undefined;
  controlFailure?: ProcessControlFailure | undefined;
  observedPid?: number | undefined;
}

const TERMINAL_STATES = new Set<ProcessState>(['done', 'error', 'interrupted', 'killed']);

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

const OBSERVED_HARNESS_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly driverId: DriverId; readonly label: string }> = [
  { re: /(?:^|[\/\s])claude(?:\s|$)/i, driverId: 'claude-code', label: 'Observed Claude Code' },
  { re: /(?:^|[\/\s])codex(?:\s|$)/i, driverId: 'codex', label: 'Observed Codex' },
  { re: /(?:^|[\/\s])opencode(?:\s|$)/i, driverId: 'opencode', label: 'Observed OpenCode' },
  { re: /(?:^|[\/\s])muse(?:\s|$)/i, driverId: 'muse', label: 'Observed Muse' },
];

/**
 * Parse `ps -eo pid,command` (or `ps -axo pid=,command=`) output to detect
 * external CLI coding harnesses running outside GoodVibes's own process tree.
 */
export function detectObservedExternalProcesses(
  psOutput: string,
  excludePids: ReadonlySet<number> = new Set([process.pid]),
): ObservedExternalProcess[] {
  const out: ObservedExternalProcess[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    if (!Number.isInteger(pid) || pid <= 0 || excludePids.has(pid)) continue;
    const cmd = m[2]!.trim();
    if (!cmd) continue;
    for (const pat of OBSERVED_HARNESS_PATTERNS) {
      if (pat.re.test(cmd)) {
        out.push({ pid, driverId: pat.driverId, command: cmd, label: `${pat.label} (pid ${pid})` });
        break;
      }
    }
  }
  return out;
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
  }

  private computeCapabilities(record: FleetNodeRecord, meta: NodeMeta): ProcessCapabilities {
    const terminal = TERMINAL_STATES.has(meta.state);
    const live = !terminal;
    const isConversational = record.kind === 'session' || record.kind === 'subagent';
    return {
      interruptible: live && meta.state !== 'paused',
      killable: live,
      pausable: live && meta.state !== 'paused' && Boolean(this.handlers.onPauseNode),
      resumable: meta.state === 'paused' && Boolean(this.handlers.onResumeNode),
      steerable: live && isConversational && Boolean(this.handlers.onSteerNode),
    };
  }

  private deriveAttention(meta: NodeMeta): ProcessAttention | undefined {
    if (meta.needsAttention) return meta.needsAttention;
    if (meta.state === 'awaiting-approval') {
      return { reason: 'approval', at: Date.now() };
    }
    return undefined;
  }

  private project(record: FleetNodeRecord): FleetProcessNode {
    const meta = this.metaById.get(record.id) ?? {
      state: coarseStatusToProcessState(record.status),
      costState: 'unpriced' as const,
      costUsd: null,
    };
    const attention = this.deriveAttention(meta);
    return {
      ...record,
      state: meta.state,
      capabilities: this.computeCapabilities(record, meta),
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
        costState: 'unpriced',
        costUsd: null,
      };
      this.metaById.set(node.id, meta);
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
    readonly needsAttention?: ProcessAttention | undefined;
    readonly usage?: ProcessUsage | undefined;
    readonly costUsd?: number | null | undefined;
    readonly costState?: ProcessCostState | undefined;
    readonly costSource?: ProcessCostSource | undefined;
    readonly activity?: ProcessActivity | undefined;
    readonly observedPid?: number | undefined;
  }): FleetNodeRecord {
    const id = input.id ?? `fleet_${randomUUID().slice(0, 8)}`;
    const resolvedState: ProcessState = input.state
      ?? (input.status ? coarseStatusToProcessState(input.status) : 'running');
    const resolvedStatus: FleetNodeRecord['status'] = input.status ?? toCoarseStatus(resolvedState);

    const prevMeta = this.metaById.get(id);
    const costUsd = input.costUsd !== undefined ? input.costUsd : (prevMeta?.costUsd ?? null);
    const costState: ProcessCostState = input.costState
      ?? (costUsd !== null ? 'priced' : (prevMeta?.costState ?? 'unpriced'));

    this.metaById.set(id, {
      state: resolvedState,
      needsAttention: input.needsAttention ?? (resolvedState === 'awaiting-approval' ? { reason: 'approval', at: Date.now() } : undefined),
      usage: input.usage ?? prevMeta?.usage,
      costState,
      costUsd,
      costSource: input.costSource ?? prevMeta?.costSource,
      activity: input.activity ?? prevMeta?.activity,
      controlFailure: prevMeta?.controlFailure,
      observedPid: input.observedPid ?? prevMeta?.observedPid,
    });

    const node: FleetNodeRecord = {
      id,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      label: input.label,
      kind: input.kind,
      ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
      status: resolvedStatus,
      isBackgroundService: input.isBackgroundService ?? input.kind === 'background-service',
      updatedAt: Date.now(),
    };
    this.sink.commit([{ event: { type: 'fleet.upserted', node } }]);
    return node;
  }

  listNodes(includeBackground = false): FleetNodeRecord[] {
    const all = this.sink.listFleetNodes();
    return includeBackground ? all : all.filter((n) => !n.isBackgroundService);
  }

  listProcessNodes(includeBackground = false): FleetProcessNode[] {
    return this.listNodes(includeBackground).map((n) => this.project(n));
  }

  getProcessNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    return existing ? this.project(existing) : undefined;
  }

  listArchivedNodes(): FleetProcessNode[] {
    return [...this.archive];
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
    meta.needsAttention = {
      reason: attention.reason,
      ...(attention.detail ? { detail: attention.detail } : {}),
      at: attention.at ?? Date.now(),
    };
    if (attention.reason === 'approval' && !TERMINAL_STATES.has(meta.state)) {
      meta.state = 'awaiting-approval';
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
    const nodes = this.listProcessNodes(includeBackground);
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    let llmCallCount = 0;
    let turnCount = 0;
    let toolCallCount = 0;
    let pricedCount = 0;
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
      if (n.costState === 'priced' && n.costUsd !== null) {
        pricedCount += 1;
        totalCost += n.costUsd;
        if (n.costSource) sources.add(n.costSource);
      } else if (n.usage) {
        unpricedCount += 1;
      }
    }

    const costState: ProcessCostState = pricedCount === 0
      ? 'unpriced'
      : unpricedCount > 0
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
      costUsd: pricedCount > 0 ? totalCost : null,
      ...(costSource ? { costSource } : {}),
    };
  }

  /** Synchronize externally observed CLI harness processes into the fleet registry. */
  syncObservedExternalProcesses(observed: readonly ObservedExternalProcess[]): FleetProcessNode[] {
    const activeIds = new Set<string>();
    for (const proc of observed) {
      const id = `obs_${proc.driverId}_${proc.pid}`;
      activeIds.add(id);
      this.upsertNode({
        id,
        label: proc.label,
        kind: 'external-harness',
        driverId: proc.driverId,
        state: 'running',
        observedPid: proc.pid,
        activity: { kind: 'phase', text: proc.command.slice(0, 120), at: Date.now() },
      });
    }
    for (const existing of this.sink.listFleetNodes()) {
      if (existing.id.startsWith('obs_') && !activeIds.has(existing.id)) {
        const projected = this.project(existing);
        this.archiveNode({ ...projected, state: 'done', status: 'done' });
        this.removeNode(existing.id);
      }
    }
    return this.listProcessNodes(false).filter((n) => n.id.startsWith('obs_'));
  }

  /** Mark a node finished (e.g. turn settled) without firing operator cancellation. */
  finishNode(nodeId: string, outcome: 'done' | 'error' = 'done'): FleetNodeRecord | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    meta.state = outcome;
    meta.needsAttention = undefined;
    const finished: FleetNodeRecord = { ...existing, status: outcome, updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: finished } }]);
    return finished;
  }

  /** Graceful operator interrupt (`state: 'interrupted'`, distinct from hard `killNode`). */
  interruptNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot interrupt terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    try {
      if (this.handlers.onInterruptNode) {
        this.handlers.onInterruptNode(projected);
      } else {
        this.handlers.onStopNode?.(existing);
      }
    } catch (err) {
      meta.controlFailure = {
        verb: 'interrupt',
        message: err instanceof Error ? err.message : String(err),
        at: Date.now(),
      };
      throw err;
    }
    meta.controlFailure = undefined;
    meta.needsAttention = undefined;
    meta.state = 'interrupted';
    const stopped: FleetNodeRecord = { ...existing, status: 'done', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: stopped } }]);
    return this.project(stopped);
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
    try {
      if (this.handlers.onKillNode) {
        this.handlers.onKillNode(projected);
      } else {
        this.handlers.onStopNode?.(existing);
      }
    } catch (err) {
      meta.controlFailure = {
        verb: 'kill',
        message: err instanceof Error ? err.message : String(err),
        at: Date.now(),
      };
      throw err;
    }
    meta.controlFailure = undefined;
    meta.needsAttention = undefined;
    meta.state = 'killed';
    const stopped: FleetNodeRecord = { ...existing, status: 'done', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: stopped } }]);
    return this.project(stopped);
  }

  /** Non-terminal operator pause (`state: 'paused'`, resumable when `onResumeNode` is wired). */
  pauseNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (TERMINAL_STATES.has(meta.state)) {
      throw new Error(`Cannot pause terminal node ${nodeId} (state=${meta.state})`);
    }
    const projected = this.project(existing);
    if (!projected.capabilities.pausable || !this.handlers.onPauseNode) {
      throw new Error(`Node ${nodeId} is not pausable`);
    }
    try {
      this.handlers.onPauseNode(projected);
    } catch (err) {
      meta.controlFailure = {
        verb: 'pause',
        message: err instanceof Error ? err.message : String(err),
        at: Date.now(),
      };
      throw err;
    }
    meta.controlFailure = undefined;
    meta.state = 'paused';
    const paused: FleetNodeRecord = { ...existing, status: 'waiting', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: paused } }]);
    return this.project(paused);
  }

  /** Re-arm a paused node back to `'running'`. Refuses killed/interrupted/terminal nodes. */
  resumeNode(nodeId: string): FleetProcessNode | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    if (meta.state !== 'paused') {
      throw new Error(`Cannot resume node ${nodeId} from state "${meta.state}" (only paused nodes can be resumed)`);
    }
    const projected = this.project(existing);
    if (!projected.capabilities.resumable || !this.handlers.onResumeNode) {
      throw new Error(`Node ${nodeId} is not resumable`);
    }
    try {
      this.handlers.onResumeNode(projected);
    } catch (err) {
      meta.controlFailure = {
        verb: 'resume',
        message: err instanceof Error ? err.message : String(err),
        at: Date.now(),
      };
      throw err;
    }
    meta.controlFailure = undefined;
    meta.state = 'running';
    const resumed: FleetNodeRecord = { ...existing, status: 'running', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: resumed } }]);
    return this.project(resumed);
  }

  /** Queue an operator steering message for a live conversational node. */
  steerNode(nodeId: string, message: string): FleetProcessNode | undefined {
    const clean = message.trim();
    if (!clean) throw new Error('Steer message cannot be empty');
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const meta = this.ensureMeta(existing);
    const projected = this.project(existing);
    if (!projected.capabilities.steerable || !this.handlers.onSteerNode) {
      throw new Error(`Node ${nodeId} is not steerable`);
    }
    try {
      this.handlers.onSteerNode(projected, clean);
    } catch (err) {
      meta.controlFailure = {
        verb: 'steer',
        message: err instanceof Error ? err.message : String(err),
        at: Date.now(),
      };
      throw err;
    }
    meta.controlFailure = undefined;
    meta.activity = { kind: 'phase', text: `Steered: ${clean.slice(0, 80)}`, at: Date.now() };
    return this.project(existing);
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

  cleanFinishedNodes(): number {
    const finished = this.listProcessNodes(false).filter((n) => TERMINAL_STATES.has(n.state) || n.status === 'done' || n.status === 'error');
    for (const node of finished) {
      this.archiveNode(node);
      this.removeNode(node.id);
    }
    return finished.length;
  }
}

export function createFleetModule(fleet: FleetCoordinator): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'fleet',
      name: 'Agent Fleet & Harnesses',
      version: '4.0.0-alpha.1',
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
        handler: async (p) => ({ nodes: fleet.listNodes(p?.includeBackground ?? false) }),
      });
      ctx.registerRpc({
        method: 'fleet.inspect',
        riskClass: 'read',
        description: 'List rich fleet process nodes including states, capabilities, attention, usage, and cost',
        inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
        handler: async (p) => ({
          nodes: fleet.listProcessNodes(p?.includeBackground ?? false),
          aggregate: fleet.getAggregateUsage(p?.includeBackground ?? false),
        }),
      });
      ctx.registerRpc({
        method: 'fleet.register',
        riskClass: 'write',
        description: 'Register or update a fleet node',
        inputSchema: z.object({
          id: z.string().optional(),
          parentId: z.string().optional(),
          label: z.string().min(1),
          kind: z.enum(['session', 'subagent', 'external-harness', 'background-service']),
          driverId: DriverIdSchema.optional(),
          status: z.enum(['running', 'idle', 'waiting', 'done', 'error']).optional(),
          state: z.enum(['running', 'idle', 'queued', 'paused', 'awaiting-approval', 'interrupted', 'killed', 'done', 'error']).optional(),
          isBackgroundService: z.boolean().optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => fleet.upsertNode(p),
      });
      ctx.registerRpc({
        method: 'fleet.stop',
        riskClass: 'exec',
        description: 'Gracefully stop an active fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const stopped = fleet.stopNode(p.nodeId);
          return { ok: Boolean(stopped), node: stopped };
        },
      });
      ctx.registerRpc({
        method: 'fleet.interrupt',
        riskClass: 'exec',
        description: 'Interrupt an active fleet worker gracefully',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const node = fleet.interruptNode(p.nodeId);
          return { ok: Boolean(node), node };
        },
      });
      ctx.registerRpc({
        method: 'fleet.kill',
        riskClass: 'exec',
        description: 'Force-kill an active fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const node = fleet.killNode(p.nodeId);
          return { ok: Boolean(node), node };
        },
      });
      ctx.registerRpc({
        method: 'fleet.pause',
        riskClass: 'exec',
        description: 'Pause a fleet worker without terminating it',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const node = fleet.pauseNode(p.nodeId);
          return { ok: Boolean(node), node };
        },
      });
      ctx.registerRpc({
        method: 'fleet.resume',
        riskClass: 'exec',
        description: 'Resume a paused fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const node = fleet.resumeNode(p.nodeId);
          return { ok: Boolean(node), node };
        },
      });
      ctx.registerRpc({
        method: 'fleet.steer',
        riskClass: 'write',
        description: 'Send a steering message to a live conversational fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1), message: z.string().min(1) }),
        handler: async (p) => {
          const node = fleet.steerNode(p.nodeId, p.message);
          return { ok: Boolean(node), node };
        },
      });
      ctx.registerRpc({
        method: 'fleet.clean',
        riskClass: 'write',
        description: 'Archive and remove finished (done/error/interrupted/killed) non-background fleet nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ cleaned: fleet.cleanFinishedNodes() }),
      });
      ctx.registerRpc({
        method: 'fleet.archive',
        riskClass: 'read',
        description: 'List archived terminal fleet nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ nodes: fleet.listArchivedNodes() }),
      });
    },
  });
}
