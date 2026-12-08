// The agent record AgentManager keeps for every spawned agent. Split out of
// manager.ts, which re-exports it unchanged.
import type { HostedHarnessSelectionId } from '../../harnesses/types.js';
import type { ExecutionIntent } from '../../runtime/execution-intents.js';
import type { TurnInjectionRecord } from '../../agents/turn-knowledge-injection.js';
import type { ProgressBearingRecord } from '../../agents/progress-audience.js';
import type { ContractAgentRole } from '../../../events/contract.js';
import type { ProcessOrigin } from '../../runtime/fleet/types.js';
import type { AgentInput } from './schema.js';
import type { DelegatedWorkRunView } from './work-delegation.js';
import type { DecisionModelPolicyState } from '@goodvibes/engine/errors';
import { defineLifecycle } from '../../utils/lifecycle-machine.js';

export interface AgentRecord extends ProgressBearingRecord {
  decisionPolicy?: DecisionModelPolicyState;
  id: string;
  task: string;
  template: string;
  model?: string | undefined;
  provider?: string | undefined;
  /** Execution harness backing this agent when routed through a hosted CLI harness (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`). */
  harness?: HostedHarnessSelectionId | undefined;
  fallbackModels?: string[] | undefined;
  routing?: AgentInput['routing'] | undefined;
  executionIntent?: ExecutionIntent | undefined;
  reasoningEffort?: string | undefined;
  context?: string | undefined;
  tools: string[]; /** Bound write authority for this run's `profile` tool; see AgentInput.captureAuthority. */ captureAuthority?: import('../../personal-capture/index.js').CaptureAuthorityDecision | undefined;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  /**
   * Set by cancel(id, kind) when status transitions to 'cancelled'. Distinguishes
   * a graceful interrupt request from a hard kill for display purposes
   * (verb formalization) without overloading `status`, which is
   * consumed widely (ledger parse, orchestrator finalize, exportState/
   * importState). Absent on records cancelled before this field existed, and
   * on any record cancelled via the single-arg cancel(id) call, both default
   * to 'kill' at the read site (fleet/adapters/agent.ts deriveAgentState).
   */
  terminationKind?: 'interrupt' | 'kill' | undefined;
  startedAt: number;
  completedAt?: number | undefined;
  // `progress` and `progressAudience` come from ProgressBearingRecord: set them
  // together with `setAgentProgress`, never `progress` alone.
  toolCallCount: number;
  /**
   * Files this agent's settled read calls read and its settled write and edit
   * calls changed, counted in memory per call (agents/orchestrator-runner.ts);
   * the work board's "2 files read". Absent until the first such call.
   */
  filesRead?: number | undefined;
  filesChanged?: number | undefined;
  /** The call that started last and has not settled: the work board's title ("Writing docs/usage.md"). */
  activeCall?: { readonly id: string; readonly name: string; readonly arguments: Readonly<Record<string, unknown>> } | undefined;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens?: number | undefined;
    llmCallCount: number;
    turnCount: number;
    reasoningSummaryCount?: number | undefined;
  };
  error?: string | undefined;
  /**
   * Structured facts of the failure in `error`, set where the run failed: the
   * HTTP status, the error code (an errno name or a provider code) and the
   * provider's Retry-After. Absent when the failure carried none.
   */
  failureStatus?: number | undefined;
  failureCode?: string | undefined;
  failureRetryAfterMs?: number | undefined;
  /** Per-spawn turn-budget override; replaces the agents.maxTurns default for this run, capped by agents.maxTurnsCap. */
  maxTurns?: number | undefined;
  /** The applied turn budget + its source, stamped on a turn-budget-exhaustion failure so the outcome can report it. */
  turnBudget?: { limit: number; source: 'default' | 'spawn-override' | 'policy-bound' } | undefined;
  /** Machine-readable failure reason set at the source (e.g. 'max_turns'), not derived from prose. */
  failureReason?: string | undefined;
  fullOutput?: string | undefined;
  /**
   * The conversation session that started this agent (AgentInput.sessionId), or
   * that started its contract or its parent. Absent for work no session started
   * (automation, hooks); such an agent is listed to no session's model.
   */
  sessionId?: string | undefined;
  /** Originating client provenance (host, program, PID, principal), propagated from binding or parent. */
  clientOrigin?: ProcessOrigin | undefined;
  /**
   * What this run's spending is for, as Money, Spending names it (`schedule "Morning brief"`, `work "Add retries"`,
   * `shared session "Support"`): set by the host that started it, else taken from the agent that started it or the
   * work it is a step of (AgentManager.spawn). Absent: the run is named by its task.
   */
  spendingSource?: string | undefined;
  /** The contract this agent belongs to (its owner record, a unit's sub-agent, or the planner). */
  contractId?: string | undefined;
  /** The part this agent plays in its contract. */
  contractRole?: ContractAgentRole | undefined;
  /**
   * The contract unit this agent works on. Set only on a unit's sub-agent, and
   * the one field the turn loop reads to call the contract hooks (the turn-end
   * observer and the completion hold).
   */
  contractUnitId?: string | undefined;
  /** Why the route selector chose this agent's model, recorded with the spawn. */
  routeReason?: string | undefined;
  /** Units a spawn proposed for its contract (a batch-spawn's tasks), carried to the planner. */
  proposedUnits?: AgentInput['proposedUnits'] | undefined;
  /**
   * The piece of work on the daemon this record follows (a terminal program's delegation, work-delegation.ts): the
   * record runs while the work runs and settles with its result; the work is the daemon's and shows in Work.
   */
  delegatedWorkId?: string | undefined;
  /** While that work waits on the owner in Work (a question, its plan, a failed step): where it stands, in words. */
  delegatedWorkWaiting?: string | undefined;
  /** Latest structured run snapshot from daemon work delegation, so lanes and agent views show live steps/children. */
  delegatedRun?: DelegatedWorkRunView | undefined;
  outsideContract?: boolean | undefined;
  /** Completion report, or reply to a person; see AgentInput.replyStyle. Absent ⇒ 'report'. */
  replyStyle?: 'report' | 'conversational' | undefined;
  /**
   * Orchestration engine tag: set by phase-runner.ts when it
   * spawns an agent to run one WorkItem through one Phase. The fleet's agent
   * adapter uses it to parent this agent node under its work-item ProcessNode
   * (adapters/agent.ts resolveParentId).
   */
  workItemId?: string | undefined;
  /**
   * Overrides this agent's tool working directory (absolute path), see
   * AgentInput.workingDirectory. Copied from the spawn input at construction
   * (NOT settable post-hoc like workItemId: AgentOrchestrator.runAgent reads
   * it synchronously to select/build the per-cwd ToolRegistry before the
   * caller of spawn() gets its return value back). Absent ⇒ the
   * orchestrator's default working directory, unchanged from before this
   * field existed.
   */
  workingDirectory?: string | undefined;
  cohort?: string | undefined;
  orchestrationGraphId?: string | undefined;
  orchestrationNodeId?: string | undefined;
  orchestrationDepth: number;
  parentAgentId?: string | undefined;
  parentNodeId?: string | undefined;
  capabilityCeilingTools?: string[] | undefined;
  successCriteria?: string[] | undefined;
  requiredEvidence?: string[] | undefined;
  writeScope?: string[] | undefined;
  executionProtocol: 'direct' | 'gather-plan-apply';
  reviewMode: 'none' | 'contract';
  communicationLane: 'parent-only' | 'parent-and-children' | 'cohort' | 'direct';
  /** Appended verbatim to the system prompt when the agent runs (AgentInput.systemPromptAddendum). */
  systemPromptAddendum?: string | undefined;
  knowledgeInjections?: Array<{
    id: string;
    cls: string;
    summary: string;
    reason: string;
    confidence: number;
    reviewState: 'fresh' | 'reviewed' | 'stale' | 'contradicted';
  }>;
  /**
   * Bounded ring of per-turn passive-injection honesty
   * records, one entry per turn that actually ran retrieval (turns that
   * reused the prior turn's cached block, or that ran with the feature
   * flag/budget off, append nothing). See turn-knowledge-injection.ts for
   * the record shape and recordTurnInjection for the ring-eviction policy.
   * Deliberately a plain field (no new KnowledgeEvent contract member),
   * the same entries are also appended to the agent's session transcript
   * via `session.appendMessage({type:'knowledge_injection', ...})`.
   */
  turnInjections?: TurnInjectionRecord[] | undefined;
  /**
   * Transient wake seed set by {@link AgentManager.wakeWithSteer} when a steer
   * re-triggers a wedged (terminally-failed) agent. runAgentTask consumes it on
   * the next run, retaining prior context and whether this is owner input or
   * reference-only runtime feedback, then clears the field.
   */
  resumeSteer?: { readonly steer: string; readonly priorSummary?: string | undefined; readonly referenceOnly?: true } | undefined;
}

/**
 * The moves an agent run makes. A failed loop is woken with a steer
 * (`wakeWithSteer`) and a completed contract unit with `allowCompleted`, so both
 * can start again. A completed run can still become failed: its clean-up runs
 * after completion, and a clean-up that fails (owned processes not confirmed
 * stopped) must be visible on the record. A cancelled run is final.
 */
export const agentRunLifecycle = defineLifecycle<AgentRecord['status']>('agent run', {
  pending: ['running', 'failed', 'cancelled'],
  running: ['completed', 'failed', 'cancelled'],
  failed: ['pending', 'running'],
  completed: ['pending', 'running', 'failed'],
  cancelled: [],
});

/** Applies `to` when the lifecycle allows it from the record's current status; otherwise leaves the record untouched and returns false. */
export function moveAgentRun(record: Pick<AgentRecord, 'status'>, to: AgentRecord['status']): boolean {
  if (!agentRunLifecycle.can(record.status, to)) return false;
  record.status = to;
  return true;
}
