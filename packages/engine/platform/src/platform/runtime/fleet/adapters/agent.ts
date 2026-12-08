import type { AgentRecord } from '../../../tools/agent/manager.js';
import type {
  ProcessActivity,
  ProcessAttention,
  ProcessNode,
  ProcessOrigin,
  ProcessState,
  ProcessUsage,
} from '../types.js';
import { contractNodeId, contractUnitNodeId } from './contract.js';
import { beadArgument, beadName, toolActivityFallback, toolActivityPhrase, toolCallActivity } from '@goodvibes/engine/contracts';
import { toolActivityOf } from '../../../tools/registry.js';
import { archetypeDisplayName } from '../../../agents/archetypes.js';

/**
 * One activity side-table entry. Registry-owned; populated from the EXISTING
 * runtime-bus 'agents' channel emitters (no new event contract).
 */
export interface AgentActivityEntry {
  readonly state: Extract<ProcessState, 'thinking' | 'executing-tool' | 'streaming' | 'retrying' | 'queued' | 'awaiting-approval' | 'done' | 'failed'>;
  readonly activity?: ProcessActivity | undefined;
  /** Epoch ms of the last observed bus event for this agent. */
  readonly at: number;
  /**
   * True only while the last event was a tool call starting. Any later event
   * (progress, streaming, a new model call) clears it, so silence after a tool
   * is judged like any other silence.
   */
  readonly toolInFlight?: boolean | undefined;
}

/** Assembly context the agent adapter needs to derive state and edges. */
export interface AgentAdapterContext {
  readonly now: number;
  readonly stalledThresholdMs: number;
  /** Side-table entries keyed by agentId. Empty map when no runtimeBus was provided. */
  readonly activity: ReadonlyMap<string, AgentActivityEntry>;
  /** True when a runtimeBus feeds the side-table, gates the stalled derivation. */
  readonly liveness: boolean;
  /** Agent ids that have a pending shared approval (metadata.agentId match). */
  readonly pendingApprovalAgentIds: ReadonlySet<string>;
  /** Session ids that have a pending shared approval (sessionRef cross-match). */
  readonly pendingApprovalSessionIds: ReadonlySet<string>;
  /** agentId → bound sessionId (from the session broker, when available). */
  readonly sessionIdByAgentId: ReadonlyMap<string, string>;
  /** Contract ids present in this snapshot. */
  readonly contractIds: ReadonlySet<string>;
  /** Unit node ids (`contractUnitNodeId`) present in this snapshot, attempt units included. */
  readonly unitNodeIds: ReadonlySet<string>;
  /** Planner agent id → owning contract id (planners run outsideContract without record.contractId). */
  readonly plannerContractByAgentId?: ReadonlyMap<string, string> | undefined;
  /** orchestrationNodeId → owning agentId, for parentNodeId edge resolution. */
  readonly agentIdByOrchestrationNodeId: ReadonlyMap<string, string>;
  /** All agent ids present in this snapshot. */
  readonly agentIds: ReadonlySet<string>;
  readonly priceUsage?: ((model: string | undefined, usage: ProcessUsage, provider?: string | undefined) => number | null) | undefined;
  /** Provenance for the same resolution priceUsage prices with, stamped onto the node at pricing time. */
  readonly priceProvenance?: ((model: string | undefined, provider?: string | undefined) => { readonly source: 'user' | 'provider' | 'catalog'; readonly asOf?: string | undefined } | null) | undefined;
  /**
   * True when the registry was constructed with a `messageBus` dep, gates
   * `steerable`. Without it, steering has no delivery mechanism, so every
   * agent (even a live one) honestly reports steerable=false.
   */
  readonly messageBusPresent: boolean;
  /** Optional per-agent message-bus availability (for attached per-project native fleet sources). */
  readonly messageBusForAgent?: ((agentId: string) => boolean) | undefined;
  /** Optional per-agent project root (for attached per-project native fleet sources). */
  readonly projectRootForAgent?: ((agentId: string) => string | undefined) | undefined;
  /** Optional contract origin lookup so contract agents inherit their contract's client origin. */
  readonly contractOriginFor?: ((contractId: string) => ProcessOrigin | undefined) | undefined;
}

/** AgentRecord.usage + toolCallCount → ProcessUsage. */
export function usageFromAgentRecord(record: AgentRecord): ProcessUsage | undefined {
  if (!record.usage) return undefined;
  return {
    inputTokens: record.usage.inputTokens,
    outputTokens: record.usage.outputTokens,
    cacheReadTokens: record.usage.cacheReadTokens,
    cacheWriteTokens: record.usage.cacheWriteTokens,
    reasoningTokens: record.usage.reasoningTokens,
    llmCallCount: record.usage.llmCallCount,
    turnCount: record.usage.turnCount,
    toolCallCount: record.toolCallCount,
  };
}

/**
 * parentId precedence (stable): a unit's agent (contractUnitId) under its
 * `unit:<contractId>:<unitId>` node, else a contract's owner or planner
 * (contractId) under `contract:<contractId>`, else
 * orchestrationNodeId/parentNodeId (resolved to the owning agent), else
 * parentAgentId. Every step falls through when the referenced node is not
 * present in this snapshot, so edges always resolve or the node is a root.
 */
function resolveParentId(record: AgentRecord, ctx: AgentAdapterContext): string | undefined {
  if (record.contractId && record.contractUnitId) {
    const unitNodeId = contractUnitNodeId(record.contractId, record.contractUnitId);
    if (ctx.unitNodeIds.has(unitNodeId)) return unitNodeId;
  }
  const contractId = record.contractId ?? ctx.plannerContractByAgentId?.get(record.id);
  if (contractId && ctx.contractIds.has(contractId)) {
    return contractNodeId(contractId);
  }
  if (record.parentNodeId) {
    const owner = ctx.agentIdByOrchestrationNodeId.get(record.parentNodeId);
    if (owner && owner !== record.id && ctx.agentIds.has(owner)) return owner;
  }
  if (record.parentAgentId && ctx.agentIds.has(record.parentAgentId)) {
    return record.parentAgentId;
  }
  return undefined;
}

const TERMINAL_CHILD_STATES: ReadonlySet<string> = new Set([
  'done', 'failed', 'killed', 'interrupted', 'completed', 'cancelled',
]);

function deriveAgentState(
  record: AgentRecord,
  entry: AgentActivityEntry | undefined,
  sessionId: string | undefined,
  ctx: AgentAdapterContext,
): ProcessState {
  switch (record.status) {
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      // terminationKind distinguishes a graceful interrupt request from a hard
      // kill for display purposes. Records
      // persisted before this field existed have no terminationKind and
      // default to 'killed', the historical behavior.
      return record.terminationKind === 'interrupt' ? 'interrupted' : 'killed';
    case 'pending':
      return 'queued';
    case 'running':
      break;
  }
  // running, fine-grained derivation.
  if (
    Boolean(record.delegatedWorkWaiting) ||
    ctx.pendingApprovalAgentIds.has(record.id) ||
    (sessionId !== undefined && ctx.pendingApprovalSessionIds.has(sessionId))
  ) {
    return 'awaiting-approval';
  }
  // Stalled: only derivable when a bus feeds the side-table (headless runtimes
  // degrade to the coarse state, never crash). Baseline is the last observed
  // event, or startedAt when the agent predates the registry.
  //
  // A tool call in flight is exempt: AGENT_AWAITING_TOOL stamps activity.at once
  // at tool start and no further 'agents' event fires until the tool returns, so
  // a long-running tool call (build, test suite, bash) would otherwise be
  // misread as silence and falsely flip a working agent to 'stalled'. A progress
  // line also reads as 'executing-tool' but says nothing about a tool running,
  // so silence after one may stall.
  // Waiting for the person's answer is not silence either.
  //
  // For a delegated wrapper agent (`record.delegatedWorkId !== undefined`), the
  // real work runs on the daemon. Do not trip the local 20s silence threshold
  // while `record.delegatedRun?.state` is 'running' | 'starting' unless either
  // all live daemon children are themselves 'stalled', or daemon activity has
  // been truly silent beyond the extended watchdog (at least 2 minutes).
  if (ctx.liveness && !entry?.toolInFlight && entry?.state !== 'awaiting-approval') {
    if (record.delegatedWorkId !== undefined) {
      const delegatedRun = record.delegatedRun;
      if (delegatedRun?.state === 'running' || delegatedRun?.state === 'starting') {
        const activeChildren = delegatedRun.activeChildren ?? [];
        const liveChildren = activeChildren.filter((child) => !TERMINAL_CHILD_STATES.has(child.state));
        if (liveChildren.length > 0 && liveChildren.every((child) => child.state === 'stalled')) {
          return 'stalled';
        }
        let maxChildActivityAt = 0;
        for (const child of activeChildren) {
          if (typeof child.lastActivityAt === 'number' && child.lastActivityAt > maxChildActivityAt) {
            maxChildActivityAt = child.lastActivityAt;
          }
        }
        const daemonActivityAt = Math.max(delegatedRun.lastActivityAt ?? 0, maxChildActivityAt);
        const extendedWatchdogMs = Math.max(ctx.stalledThresholdMs * 6, 120_000);
        const lastProgressAt = daemonActivityAt > 0
          ? daemonActivityAt
          : (entry?.at ?? record.startedAt);
        if (ctx.now - lastProgressAt > extendedWatchdogMs) return 'stalled';
      } else {
        const lastActivityAt = entry?.at ?? record.startedAt;
        if (ctx.now - lastActivityAt > ctx.stalledThresholdMs) return 'stalled';
      }
    } else {
      const lastActivityAt = entry?.at ?? record.startedAt;
      if (ctx.now - lastActivityAt > ctx.stalledThresholdMs) return 'stalled';
    }
  }
  if (entry && entry.state !== 'done' && entry.state !== 'failed') return entry.state;
  return 'executing-tool';
}

/**
 * Derive the attention marker from a node's already-derived coarse `state`.
 *
 * Pure projection, no new signal is consulted. `awaiting-approval` is the only
 * blocked-on-human state today, so it is the only one that yields an attention
 * marker; every other state yields `undefined`. Kept as a shared helper so any
 * adapter (or a roll-up) derives attention identically from state. The
 * `detail` (e.g. the tool awaiting approval) is passed by the caller when known.
 */
export function deriveNeedsAttention(state: ProcessState, detail?: string): ProcessAttention | undefined {
  if (state === 'awaiting-approval') {
    return detail ? { reason: 'approval', detail } : { reason: 'approval' };
  }
  return undefined;
}

/**
 * The call an agent is making, as a title: the tool's running verb and the
 * call's key argument ("Writing docs/usage.md"), or the whole running phrase
 * when the call names no argument ("Searching the web").
 */
function activityTitle(call: NonNullable<AgentRecord['activeCall']>): string {
  const activity = toolActivityOf(call.name);
  const argument = beadArgument(call);
  const words = toolCallActivity(activity, call.arguments) ?? toolActivityFallback(call.name);
  return argument ? `${words.doing} ${argument}` : beadName({ ...call, activity });
}

/**
 * A call the side table saw by its tool's name while the record holds no call
 * in flight (the runner clears `activeCall` when a call ends, whatever event
 * came last): what the agent last did, as a phase in the tool's finished words
 * ("Read files"), never the tool's name and never as what it is doing now.
 */
function endedCallActivity(seen: ProcessActivity): ProcessActivity {
  const name = seen.toolName ?? seen.text;
  const words = toolCallActivity(toolActivityOf(name), undefined) ?? toolActivityFallback(name);
  const done = toolActivityPhrase(words, 1, 'done');
  return { kind: 'phase', text: done.charAt(0).toUpperCase() + done.slice(1), at: seen.at };
}

/** AgentRecord → ProcessNode. */
export function adaptAgent(record: AgentRecord, ctx: AgentAdapterContext): ProcessNode {
  const entry = ctx.activity.get(record.id);
  const sessionId = ctx.sessionIdByAgentId.get(record.id) ?? record.sessionId;
  const state = deriveAgentState(record, entry, sessionId, ctx);
  const usage = usageFromAgentRecord(record);
  const active = record.status === 'pending' || record.status === 'running';

  let costUsd: number | null = null;
  let costState: ProcessNode['costState'] = 'unpriced';
  let costSource: ProcessNode['costSource'];
  let pricingAsOf: string | undefined;
  const isHostedHarnessAgent = record.harness !== undefined && record.harness !== 'native';
  if (usage && ctx.priceUsage && !isHostedHarnessAgent) {
    let priced: number | null = null;
    try {
      // The provider too, so the fleet figure matches cost attribution's for the same run.
      priced = ctx.priceUsage(record.model, usage, record.provider);
    } catch {
      priced = null;
    }
    if (priced !== null) {
      costUsd = priced;
      costState = 'priced';
      // Same resolution instant as the dollars, never re-derived later.
      const provenance = ctx.priceProvenance?.(record.model, record.provider) ?? null;
      if (provenance) {
        costSource = provenance.source;
        pricingAsOf = provenance.asOf;
      }
    }
  }

  const plannerContractId = ctx.plannerContractByAgentId?.get(record.id);
  const effectiveRaw: AgentRecord = plannerContractId !== undefined
    ? {
      ...record,
      ...(record.contractId === undefined ? { contractId: plannerContractId } : {}),
      ...(record.contractRole === undefined ? { contractRole: 'planner' } : {}),
      template: record.template && record.template !== 'general' ? record.template : 'planner',
    }
    : record;

  // A cohort is how a team of agents is formed, so the fleet names it on each member.
  // The archetype's display name ("Helper agent"), never its id ("general").
  const name = archetypeDisplayName(effectiveRaw.template);
  const role = effectiveRaw.contractRole ? `${name} (${effectiveRaw.contractRole})` : name;
  const label = record.cohort ? `${role} · ${record.cohort}` : role;
  const elapsedMs = Math.max(0, (record.completedAt ?? ctx.now) - record.startedAt);

  // What it is doing now, in the tool's own words and the call's key argument ("Writing docs/usage.md");
  // a call the record no longer holds has ended (endedCallActivity).
  const call = active ? record.activeCall : undefined;
  const seen = entry?.activity;
  const currentActivity = call
    ? { kind: 'tool' as const, text: activityTitle(call), toolName: call.name, at: seen?.at ?? record.startedAt }
    : seen?.kind === 'tool' ? endedCallActivity(seen) : seen;
  const filesRead = record.filesRead ?? 0;
  const filesChanged = record.filesChanged ?? 0;
  const effectiveContractId = record.contractId ?? plannerContractId;
  const origin = record.clientOrigin ?? (effectiveContractId !== undefined ? ctx.contractOriginFor?.(effectiveContractId) : undefined);
  const projectRoot = record.workingDirectory ?? ctx.projectRootForAgent?.(record.id) ?? origin?.projectRoot;

  return {
    id: record.id,
    kind: 'agent',
    serves: 'you',
    ...(filesRead > 0 || filesChanged > 0 ? { progress: { filesRead, filesChanged } } : {}),
    parentId: resolveParentId(record, ctx),
    label,
    task: record.task,
    state,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    elapsedMs,
    usage,
    model: record.model,
    provider: record.harness && record.harness !== 'native' ? record.harness : record.provider,
    costUsd,
    costState,
    ...(costSource !== undefined ? { costSource } : {}),
    ...(pricingAsOf !== undefined ? { pricingAsOf } : {}),
    currentActivity,
    capabilities: { interruptible: active, killable: active, pausable: false, resumable: false, steerable: active && (ctx.messageBusForAgent ? ctx.messageBusForAgent(record.id) : ctx.messageBusPresent) },
    ...(deriveNeedsAttention(state) ? { needsAttention: deriveNeedsAttention(state) } : {}),
    sessionRef: { sessionId, agentId: record.id },
    ...(origin !== undefined ? { origin } : {}),
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    raw: effectiveRaw,
  };
}
