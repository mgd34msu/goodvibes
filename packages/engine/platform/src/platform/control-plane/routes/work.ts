/**
 * routes/work.ts, Work as every way in reads and changes it:
 *
 *  - `work.list`: every piece of work of this daemon's project, live and past,
 *    with where it stands, what done means, its plan as steps (and what each
 *    waits on), its results, the questions it waits on, its spending limit;
 *    and a plan that waits for the owner before it runs.
 *  - `work.target`: what an act on one piece of work sends, from the work
 *    alone (its attempt and revisions, or its run), so a person, an agent or a
 *    script names only the work.
 *  - `work.plan.*`: a plan that waits before it runs ("Show me the plan before
 *    it runs"): write it again, change, take out or move a step, approve it,
 *    throw it away.
 *
 * Where it stands comes from the ledger (the attempt, the reported state) and,
 * for the caller's own machine or a paired device, from the run of its current
 * attempt. A caller the native work rule does not admit still reads the works,
 * without the run.
 */
import { hostname } from 'node:os';
import { beadArgument, beadName, toolActivityFallback, toolCallActivity } from '@goodvibes/engine/contracts';
import type { GatewayMethodCatalog } from '../method-catalog.js';
import type { GatewayMethodInvocation } from '../method-catalog-shared.js';
import type { WorkLedgerReadClient } from '../../workflow/work-ledger/index.js';
import type { NativeWorkExecutionHost, NativeWorkExecutionObservation } from '../../workflow/work-ledger/native-execution.js';
import { WorkPlanRefusal, type WorkPlans, type WorkPlanView } from '../../workflow/work-ledger/work-plans.js';
import { nativeBoundRevisions } from '../../workflow/work-ledger/service.js';
import { isTerminalContractStatus, type Contract, type ContractUnitView, type ContractView } from '../../contract/types.js';
import { findZombieCause } from '../../contract/resume.js';
import { liveContractStatusLine } from '../../contract/live-progress.js';
import { canGoOnWithout, CONFLICT_ANSWERS, isConflictPause, type ConflictAnswer } from '../../contract/escalation.js';
import { branchPresent, discardConflictBranch, discardKeptBranch, KeptBranchRefusal, mergeKeptBranch, readKeptBranch, type KeptBranch } from '../../contract/completion.js';
import { renderContractAnswer } from '../../contract/answer.js';
import { allContractUnits } from '../../runtime/fleet/adapters/contract.js';
import type { ProcessNode, ProcessOrigin } from '../../runtime/fleet/types.js';
import { withEvaluatedOriginAlive } from '../origin-liveness.js';
import type { ConversationMessageSnapshot } from '../../core/conversation.js';
import type { AgentRecord } from '../../tools/agent/record.js';
import type { DelegatedWorkActivityEntry, DelegatedWorkChildSummary } from '../../tools/agent/work-delegation.js';
import { toolActivityOf } from '../../tools/registry.js';
import { WORK_LEDGER_READ_SCOPE } from '../method-catalog-work-ledger.js';
import { GatewayVerbError } from './gateway-verb-error.js';
import { readInvocationParams } from './invocation-params.js';
import { requireNativeOwner } from './native-owner.js';
import { isTheUser } from '../../daemon/method-owner-decision.js';
import { missingScopes } from '@goodvibes/engine/daemon-api/route-helpers';

const EXECUTION_SCOPES = ['read:work-ledger', 'write:fleet'] as const;

/**
 * Where a piece of work stands, in the words every surface shows. `interrupted`: the daemon stopped while it was
 * starting or while parts of it ran; it waits to be gone on with (those parts run again, finished ones are kept). `step-failed`: a step failed and the work stopped
 * at it, live, asking nothing of anyone; it waits for the step to be run again, gone on without, or the work stopped.
 */
export type WorkState = 'not-started' | 'plan-waiting' | 'starting' | 'interrupted' | 'running' | 'needs-you' | 'step-failed' | 'done' | 'failed' | 'stopped';

export interface WorkStepView {
  readonly id: string; readonly title: string; readonly status: string; readonly role: string; readonly dependsOn: readonly string[];
  /** Live agent running this step, when active. */
  readonly agentId?: string | undefined;
  /** Model running (or routed for) this step. */
  readonly model?: string | undefined;
  /** Current live activity text from the step's active agent, when running/nudged/checking. */
  readonly activity?: string | undefined;
  /** Its change to a conflicting file was dropped, the other side kept: "dropped: the other change to <file> was kept". */
  readonly dropped?: string | undefined;
  /**
   * While the step runs: when its agent was last heard from (epoch ms). A quiet step is never stopped for it; its row
   * says since when it has been quiet and offers the work's stop.
   */
  readonly heardAt?: number | undefined;
}
/** A question the work asks and needs an answer to before it goes on. */
export interface WorkQuestionView { readonly id: string; readonly question: string }
/** One answer a question takes, offered as a choice (the conflict question's three): `question` is its question's id. */
export interface WorkAnswerChoiceView { readonly question: string; readonly value: string; readonly label: string }

/** The conflict question's answers as choices, in the words a person presses. */
const CONFLICT_CHOICE_LABELS: Readonly<Record<ConflictAnswer, string>> = {
  first: 'first: keep the first change (the one already in the work)',
  second: 'second: keep the second change',
  stop: 'stop: stop the work',
};
/** A step that failed, where the work stopped: what failed, and whether the work can go on without its result. */
export interface WorkFailedStepView {
  readonly id: string; readonly title: string; readonly reason: string; readonly canGoOn: boolean;
  /** The run's record of the stop at this step (what running it again or going on without it answers). */
  readonly pause: string;
}
export interface WorkRunView {
  readonly contractId: string;
  readonly status: string;
  readonly statusLine?: string | undefined;
  /** Transient live planning / finalizing sub-phase while non-terminal. */
  readonly planningPhase?: string | undefined;
  /** Most recent activity timestamp across active children and live steps. */
  readonly lastActivityAt?: number | undefined;
  /** What last held a step's change back (a write its view refused), in words with what to do. */
  readonly held?: string | undefined;
  /** What the work found or did, in its own words, once it is done (what a conversation that handed it over receives). */
  readonly answer?: string | undefined;
  /** Partial drafted output preserved when a contract failed (never replaces `answer`, which is strictly for passed work). */
  readonly partialOutput?: string | undefined;
  readonly steps: readonly WorkStepView[];
  readonly activeChildren?: readonly DelegatedWorkChildSummary[] | undefined;
  readonly recentActivity?: readonly DelegatedWorkActivityEntry[] | undefined;
  readonly results: readonly { readonly text: string; readonly status: string }[];
  readonly questions: readonly WorkQuestionView[];
  /** The answers an open question takes as choices, when it takes only those (the stuck conflict's). */
  readonly answerChoices: readonly WorkAnswerChoiceView[];
  readonly failedSteps: readonly WorkFailedStepView[];
  readonly budget?: { readonly maxCostUsd?: number | undefined; readonly maxTokens?: number | undefined } | undefined;
  /** An ended work's own branch whose commits are not in the project's branch (`into`): what Work merges in or discards. */
  readonly keptBranch?: KeptBranch | undefined;
  readonly origin?: ProcessOrigin | undefined;
}
export interface WorkItemView {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly state: WorkState;
  /** Brought in from old planning records: history, never run here. */
  readonly imported: boolean;
  readonly reported: string;
  readonly verification: { readonly state: string; readonly reason: string };
  readonly attention: readonly string[];
  readonly attempt: { readonly id: string; readonly state: string; readonly report: string | null; readonly blocker: string | null } | null;
  readonly run: WorkRunView | null;
  /** Its plan before it runs, while one is held. */
  readonly plan: WorkPlanView | null;
  /** Proposed with its plan (`work.propose`) and not yet asked for: approving it asks for the work and starts it with this plan. */
  readonly proposed?: boolean | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type WorkExecution = Pick<NativeWorkExecutionHost, 'statusByAttempt'> & Partial<Pick<NativeWorkExecutionHost, 'planDropped'>>;

/** Narrow read-only inspection of one live or recent agent belonging to a work run. */
export interface WorkAgentInspection {
  readonly record: AgentRecord;
  readonly snapshot?: readonly ConversationMessageSnapshot[] | undefined;
  readonly node?: ProcessNode | undefined;
}

export interface WorkRouteHost {
  readonly projectId: string;
  readonly reader: WorkLedgerReadClient;
  readonly acquire: () => Promise<WorkExecution>;
  readonly plans?: WorkPlans | undefined;
  readonly inspectAgent?: ((id: string) => WorkAgentInspection | undefined) | undefined;
  readonly fleetNode?: ((id: string) => ProcessNode | undefined) | undefined;
}

function readable(invocation: GatewayMethodInvocation): void {
  // A caller below an admin reads the Work of a project given to it: the dispatch's project check held it there before
  // this (effect-authority.ts `work.read`).
  if (!invocation.context.principalId
    || missingScopes(invocation.context.scopes, [WORK_LEDGER_READ_SCOPE]).length > 0) {
    throw new GatewayVerbError('Reading your work needs read:work-ledger.', 'FORBIDDEN', 403);
  }
}

/**
 * A caller below an admin (a paired device, the outside agent, a member) acts only on work it caused itself: its cause on
 * the work's record names this caller (work-plans.ts `WorkCause.madeFor`). The owner's work and anyone else's in the same
 * project are read, never changed, by it. An admin's act is decided as before (the owner-only and project rules).
 */
function ownWork(invocation: GatewayMethodInvocation, plans: WorkPlans | undefined, workId: string, title: string): void {
  // What one credential of the user starts is the user's on every credential: any credential of the user acts on any
  // work. Only a caller that is not the user (a guest, a peer) acts on work it caused itself.
  if (isTheUser(invocation.context.actor)) return;
  if (invocation.context.admin === true) return;
  const cause = plans?.causeOf(workId);
  if (cause?.madeFor !== undefined && cause.madeFor === invocation.context.principalId) return;
  throw new GatewayVerbError(`"${title}" was left as it is: it is not work this caller asked for, and a caller that is not the user acts only on work it asked for itself. Nothing was changed.`,
    'WORK_NOT_YOURS', 403, 'work');
}

/**
 * An ended work's line as it stands now: one that offered its kept branch says, once that branch is gone (merged in or
 * discarded from Work), that it is, instead of offering it again.
 */
function settledLine(contract: ContractView): string {
  const line = ownBranchLine(contract);
  if (!isTerminalContractStatus(contract.status)) return line;
  // The other side of a conflict, kept on a branch of its own: once "discard it" took that branch with the work's, the
  // line says it went too.
  let said = line;
  for (const group of contract.groups) {
    const conflict = group.repairs?.conflict;
    if (conflict === undefined || conflict.branch === contract.branch || !said.includes(conflict.branch) || branchPresent(contract.projectRoot, conflict.branch)) continue;
    said = said
      .replace(`is kept on its own branch ${conflict.branch}.`, `was on its own branch ${conflict.branch}, which is gone: discarded with the work.`)
      .replace(`both changes are kept on their branches: the first on the work's own branch, the second on ${conflict.branch}`,
        `both changes were kept on their branches, the first on the work's own branch, the second on ${conflict.branch}; ${readKeptBranch(contract.projectRoot, contract.branch) === null ? 'both are gone: discarded from Work' : 'the second is gone'}`);
  }
  return said;
}

/** The line as it stands for the work's own branch (see settledLine). */
function ownBranchLine(contract: ContractView): string {
  const line = contract.statusLine ?? '';
  if (!isTerminalContractStatus(contract.status) || !contract.branch || !line.includes(`own branch ${contract.branch}`)) return line;
  if (readKeptBranch(contract.projectRoot, contract.branch) !== null) return line;
  // The files it left in the project uncommitted were committed by "merge it in" or taken away by "discard it": the
  // line no longer says they are there.
  const at = line.indexOf('; its changes are kept on its own branch');
  if (at >= 0) {
    const before = line.slice(0, at).replace(/; its \d+ changed files? (?:is|are) in the project, not committed, beside your own uncommitted edits, which stay as they were/u, '');
    return `${before}; its own branch is gone: merged in or discarded from Work`;
  }
  // A failed work's line: its kept branch went, so it no longer offers it.
  const failedKept = /Kept: \d+ changed files? on its own branch \S+\. Next: in Work, on this work, merge its branch into the project's branch or discard it; or /u;
  if (failedKept.test(line)) return line.replace(failedKept, 'Its own branch is gone: merged in or discarded from Work. Next: ');
  const stopped = line.match(/^(The work was stopped; .*?) (is|are) kept on its own branch /u);
  // A conflict's other change, kept on a branch of its own, is still said after the work's own branch went.
  const other = line.match(/ (The other change to .*)$/u)?.[1];
  if (stopped) return `${stopped[1]} ${stopped[2] === 'is' ? 'was' : 'were'} on its own branch, which is gone: merged in or discarded from Work.${other ? ` ${other}` : ''}`;
  return line;
}

function isDeadUnresumable(observed: NativeWorkExecutionObservation | null): boolean {
  if (observed?.kind !== 'execution' || observed.recovery !== 'required' || observed.contract === null) return false;
  if (isTerminalContractStatus(observed.contract.status)) return false;
  return findZombieCause(observed.contract as Contract) !== null;
}

const MAX_ACTIVITY_CHARS = 140;
const MAX_CHILD_RECENT_ACTIVITY = 10;
const MAX_RUN_RECENT_ACTIVITY = 15;

function clipText(raw: string, max = MAX_ACTIVITY_CHARS): string {
  const clean = raw.replace(/\s+/gu, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 3)}...`;
}

function formatToolCallText(call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> }): string {
  const activity = toolActivityOf(call.name);
  const argument = beadArgument(call);
  const words = toolCallActivity(activity, call.arguments) ?? toolActivityFallback(call.name);
  return clipText(argument ? `${words.doing} ${argument}` : beadName({ ...call, activity }));
}

function formatCompactTokens(totalTokens: number): string {
  if (totalTokens >= 1_000_000) return `${(totalTokens / 1_000_000).toFixed(1)}M tok`;
  if (totalTokens >= 1_000) return `${(totalTokens / 1_000).toFixed(1)}k tok`;
  return `${totalTokens} tok`;
}

function extractChildRecentActivity(
  agentId: string,
  agentLabel: string,
  record: AgentRecord,
  snapshot: readonly ConversationMessageSnapshot[] | undefined,
  lastActivityAt: number,
): readonly DelegatedWorkActivityEntry[] {
  const rawEntries: Array<{ readonly text: string; readonly kind: 'phase' | 'tool' | 'message' | 'check'; readonly state?: string | undefined }> = [];
  if (snapshot && snapshot.length > 0) {
    const outcomesByCallId = new Map<string, string>();
    for (const msg of snapshot) {
      if (msg.role === 'tool' && msg.outcome) outcomesByCallId.set(msg.callId, msg.outcome);
    }
    for (const msg of snapshot) {
      if (msg.role !== 'assistant') continue;
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const call of msg.toolCalls) {
          const outcome = outcomesByCallId.get(call.id);
          const base = formatToolCallText(call);
          const text = outcome === 'error'
            ? clipText(`${base} (failed)`)
            : outcome === 'cancelled'
              ? clipText(`${base} (cancelled)`)
              : base;
          rawEntries.push({ text, kind: 'tool', ...(outcome ? { state: outcome } : {}) });
        }
      } else if (msg.content.trim()) {
        const firstLine = msg.content.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? msg.content.trim();
        rawEntries.push({ text: clipText(firstLine), kind: 'message' });
      }
    }
  }
  if (record.activeCall) {
    const activeText = formatToolCallText(record.activeCall);
    const last = rawEntries[rawEntries.length - 1];
    if (!last || last.text !== activeText) {
      rawEntries.push({ text: activeText, kind: 'tool', state: 'running' });
    }
  }
  const bounded = rawEntries.slice(-MAX_CHILD_RECENT_ACTIVITY);
  if (bounded.length === 0) return [];
  const endAt = lastActivityAt;
  const startAt = Math.min(record.startedAt, endAt);
  return bounded.map((entry, index) => ({
    at: bounded.length <= 1 ? endAt : Math.round(startAt + ((endAt - startAt) * index) / (bounded.length - 1)),
    text: entry.text,
    kind: entry.kind,
    ...(entry.state !== undefined ? { state: entry.state } : {}),
    agentId,
    agentLabel,
  }));
}

function inspectWorkAgent(host: WorkRouteHost | undefined, agentId: string): WorkAgentInspection | undefined {
  const inspected = host?.inspectAgent?.(agentId);
  const node = inspected?.node ?? host?.fleetNode?.(agentId);
  if (inspected) return node && inspected.node === undefined ? { ...inspected, node } : inspected;
  if (node && node.kind === 'agent' && node.raw !== null && typeof node.raw === 'object') {
    const candidate = node.raw as Partial<AgentRecord>;
    if (typeof candidate.id === 'string' && typeof candidate.status === 'string' && typeof candidate.startedAt === 'number') {
      return { record: candidate as AgentRecord, node };
    }
  }
  return undefined;
}

function buildChildSummary(
  inspected: WorkAgentInspection,
  options: { readonly label: string; readonly role?: string | undefined; readonly unit?: ContractUnitView | undefined; readonly now: number },
): DelegatedWorkChildSummary {
  const { record, snapshot, node } = inspected;
  const { label, role, unit, now } = options;
  const state = node?.state ?? record.status;
  const model = record.model ?? node?.model ?? unit?.route?.model;
  const activity = node?.currentActivity?.text?.trim()
    || (record.activeCall ? formatToolCallText(record.activeCall) : undefined)
    || record.progress?.trim()
    || undefined;
  const elapsedMs = node?.elapsedMs ?? Math.max(0, (record.completedAt ?? now) - record.startedAt);
  const startedAt = record.startedAt;
  const lastActivityAt = node?.currentActivity?.at ?? record.completedAt ?? unit?.heardAt ?? record.startedAt;
  const contractUnitId = unit?.id ?? record.contractUnitId;
  const toolCalls = record.toolCallCount ?? node?.usage?.toolCallCount;
  const turnCount = record.usage?.turnCount ?? node?.usage?.turnCount;
  const inputTokens = record.usage?.inputTokens ?? node?.usage?.inputTokens;
  const outputTokens = record.usage?.outputTokens ?? node?.usage?.outputTokens;
  const cacheReadTokens = record.usage?.cacheReadTokens ?? node?.usage?.cacheReadTokens;
  const filesRead = record.filesRead ?? node?.progress?.filesRead;
  const filesChanged = record.filesChanged ?? node?.progress?.filesChanged;
  const recentActivity = extractChildRecentActivity(record.id, label, record, snapshot, lastActivityAt);
  return {
    id: record.id,
    label,
    ...(role !== undefined ? { role } : {}),
    ...(model !== undefined ? { model } : {}),
    state,
    ...(activity !== undefined ? { activity: clipText(activity) } : {}),
    elapsedMs,
    startedAt,
    lastActivityAt,
    ...(contractUnitId !== undefined ? { contractUnitId } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(filesRead !== undefined ? { filesRead } : {}),
    ...(filesChanged !== undefined ? { filesChanged } : {}),
    ...(recentActivity.length > 0 ? { recentActivity } : {}),
  };
}

function enrichPlanningStatusLine(base: string, planner: DelegatedWorkChildSummary | undefined): string {
  if (!planner) return base;
  const telemetry: string[] = [];
  if (planner.model && !base.includes(planner.model)) telemetry.push(planner.model);
  if (planner.toolCalls !== undefined && planner.toolCalls > 0) {
    telemetry.push(`${planner.toolCalls} ${planner.toolCalls === 1 ? 'tool' : 'tools'}`);
  }
  const totalTokens = (planner.inputTokens ?? 0) + (planner.outputTokens ?? 0);
  if (totalTokens > 0) telemetry.push(formatCompactTokens(totalTokens));
  if (telemetry.length === 0) return base;
  if (base.endsWith(')')) return `${base.slice(0, -1)} · ${telemetry.join(' · ')})`;
  return `${base} (${telemetry.join(' · ')})`;
}

function runOf(contract: ContractView, deadAfterRestart = false, host?: WorkRouteHost, daemonHost?: string, originCache?: Map<string, boolean | undefined>): WorkRunView {
  const terminal = deadAfterRestart || isTerminalContractStatus(contract.status);
  const planningPhase = !terminal ? contract.planningPhase?.trim() || undefined : undefined;
  const now = Date.now();
  const activeChildren: DelegatedWorkChildSummary[] = [];
  const seenChildIds = new Set<string>();
  const childByUnitId = new Map<string, DelegatedWorkChildSummary>();
  let latestPlannerChild: DelegatedWorkChildSummary | undefined;

  const isLiveUnitStatus = (status: ContractUnitView['status']): boolean => (
    status === 'running' || status === 'nudged' || status === 'checking' || status === 'held' || status === 'fixing'
  );

  if (!terminal && (host?.inspectAgent || host?.fleetNode)) {
    // Planner agents run with outsideContract=true and do not set record.contractId; inspect by ID.
    let foundLivePlanner = false;
    for (const plannerId of contract.plannerAgentIds) {
      if (seenChildIds.has(plannerId)) continue;
      const inspected = inspectWorkAgent(host, plannerId);
      if (!inspected) continue;
      const live = inspected.record.status === 'running' || inspected.record.status === 'pending';
      if (!live) continue;
      foundLivePlanner = true;
      seenChildIds.add(plannerId);
      const summary = buildChildSummary(inspected, { label: 'Planner', role: 'planner', now });
      activeChildren.push(summary);
      latestPlannerChild = summary;
    }
    if (!foundLivePlanner && contract.units.length === 0 && contract.plannerAgentIds.length > 0) {
      const lastPlannerId = contract.plannerAgentIds[contract.plannerAgentIds.length - 1]!;
      if (!seenChildIds.has(lastPlannerId)) {
        const inspected = inspectWorkAgent(host, lastPlannerId);
        if (inspected) {
          seenChildIds.add(lastPlannerId);
          const summary = buildChildSummary(inspected, { label: 'Planner', role: 'planner', now });
          activeChildren.push(summary);
          latestPlannerChild = summary;
        }
      }
    }
    for (const unit of allContractUnits(contract)) {
      const activeUnit = isLiveUnitStatus(unit.status);
      const candidateId = unit.activeAgentId ?? (activeUnit && unit.agentIds.length > 0 ? unit.agentIds[unit.agentIds.length - 1] : undefined);
      if (!candidateId) continue;
      const inspected = inspectWorkAgent(host, candidateId);
      if (!inspected) continue;
      const live = inspected.record.status === 'running' || inspected.record.status === 'pending';
      if (!live && !activeUnit && unit.activeAgentId !== inspected.record.id) continue;
      const label = clipText(unit.title || unit.brief || unit.id, 64);
      const summary = buildChildSummary(inspected, { label, role: unit.role, unit, now });
      childByUnitId.set(unit.id, summary);
      if (!seenChildIds.has(summary.id)) {
        seenChildIds.add(summary.id);
        activeChildren.push(summary);
      }
    }
  }

  const steps: WorkStepView[] = contract.units.map((unit) => {
    const isLiveStep = !terminal && isLiveUnitStatus(unit.status);
    const unitChild = childByUnitId.get(unit.id);
    const agentId = isLiveStep ? (unit.activeAgentId ?? unitChild?.id) : undefined;
    const model = unitChild?.model ?? unit.route?.model;
    const activity = isLiveStep ? unitChild?.activity : undefined;
    const heardAt = unit.heardAt !== undefined && !terminal && (unit.status === 'running' || unit.status === 'nudged')
      ? unit.heardAt
      : undefined;
    return {
      id: unit.id,
      title: unit.title || unit.brief || unit.id,
      status: unit.status,
      role: unit.role,
      dependsOn: [...unit.dependsOn],
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(activity !== undefined ? { activity } : {}),
      ...(unit.dropped !== undefined ? { dropped: unit.dropped } : {}),
      ...(heardAt !== undefined ? { heardAt } : {}),
    };
  });

  const mergedActivity: DelegatedWorkActivityEntry[] = [];
  for (const child of activeChildren) {
    if (child.recentActivity && child.recentActivity.length > 0) {
      mergedActivity.push(...child.recentActivity);
    } else if (child.activity) {
      mergedActivity.push({
        at: child.lastActivityAt ?? child.startedAt ?? contract.createdAt,
        text: clipText(child.activity),
        kind: 'phase',
        state: child.state,
        agentId: child.id,
        agentLabel: child.label,
      });
    }
  }
  mergedActivity.sort((a, b) => a.at - b.at);
  const recentActivity = mergedActivity.slice(-MAX_RUN_RECENT_ACTIVITY);

  let lastActivityAt: number | undefined;
  const noteActivityAt = (at: number | undefined): void => {
    if (typeof at === 'number' && Number.isFinite(at) && (lastActivityAt === undefined || at > lastActivityAt)) {
      lastActivityAt = at;
    }
  };
  for (const child of activeChildren) noteActivityAt(child.lastActivityAt);
  for (const step of steps) noteActivityAt(step.heardAt);

  const baseLiveStatusLine = liveContractStatusLine(contract);
  const enrichedLiveStatusLine = baseLiveStatusLine && contract.units.length === 0
    ? enrichPlanningStatusLine(baseLiveStatusLine, latestPlannerChild)
    : baseLiveStatusLine;
  const statusLine = deadAfterRestart
    ? 'The work failed: it could not resume after the daemon stopped.'
    : (contract.statusLine ? settledLine(contract) : enrichedLiveStatusLine);

  const rawPartial = contract.status === 'failed'
    ? (host?.inspectAgent?.(contract.ownerAgentId)?.record.fullOutput || renderContractAnswer(contract as Contract))
    : '';
  const partialOutput = rawPartial.trim() ? rawPartial : undefined;

  return {
    contractId: contract.id,
    status: deadAfterRestart ? 'failed' : contract.status,
    ...(statusLine ? { statusLine } : {}),
    ...(planningPhase ? { planningPhase } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    // What last held a step's change back, while the work is live or after it failed: in words, with what to do.
    ...(contract.heldChange && contract.status !== 'passed' && contract.status !== 'cancelled' ? { held: contract.heldChange.said } : {}),
    ...(contract.status === 'passed' && contract.answer ? { answer: contract.answer } : {}),
    ...(partialOutput !== undefined ? { partialOutput } : {}),
    steps,
    ...(activeChildren.length > 0 ? { activeChildren } : {}),
    ...(recentActivity.length > 0 ? { recentActivity } : {}),
    results: contract.criteria.map((criterion) => ({ text: criterion.text, status: String((criterion as { status?: unknown }).status ?? 'unshown') })),
    // Only live work waits on a question: one left open when the run ended (or died across a restart) is history, and
    // the work is not said to ask anything.
    questions: terminal ? [] : contract.escalations.filter((entry) => entry.resolvedAt === undefined && !isStepFailure(entry)).map((entry) => ({ id: entry.id, question: entry.question })),
    // The stuck conflict takes only its three answers: offered as choices, pressed, not typed.
    answerChoices: terminal ? [] : contract.escalations
      .filter((entry) => entry.resolvedAt === undefined && isConflictPause(entry))
      .flatMap((entry) => CONFLICT_ANSWERS.map((value) => ({ question: entry.id, value, label: CONFLICT_CHOICE_LABELS[value] }))),
    // Only live work stops at a failed step: once the run ended, its step's pause is history.
    failedSteps: terminal ? [] : contract.escalations.filter((entry) => entry.resolvedAt === undefined && isStepFailure(entry)).map((entry) => {
      const unit = contract.units.find((candidate) => candidate.id === entry.targetId);
      return { id: entry.targetId, title: unit?.title || unit?.brief || entry.targetId, reason: unit?.failureReason ?? '', canGoOn: canGoOnWithout(contract, entry.targetId), pause: entry.id };
    }),
    ...(contract.budget ? { budget: { ...contract.budget } } : {}),
    // Read from git only for ended work that has a branch of its own (a finished one's is removed once it is in).
    ...(() => {
      if (!isTerminalContractStatus(contract.status) || contract.isolation !== 'worktree' || !contract.branch) return {};
      const kept = readKeptBranch(contract.projectRoot, contract.branch);
      return kept ? { keptBranch: kept } : {};
    })(),
    ...(contract.clientOrigin ? { origin: withEvaluatedOriginAlive(contract.clientOrigin, daemonHost ?? hostname(), originCache) } : {}),
  };
}

/** A failed step's pause: the work stopped at that step; it is not a question (the Work place shows it with its controls). */
function isStepFailure(entry: ContractView['escalations'][number]): boolean {
  return entry.failurePause === true && entry.scope === 'unit';
}

function stateOf(reported: string, attemptState: string | undefined, observed: NativeWorkExecutionObservation | null, plan: WorkPlanView | null, blocker: string | null = null): WorkState {
  if (reported === 'complete') return 'done';
  if (reported === 'cancelled') return 'stopped';
  // "Blocked" in the ledger is either a run that ended failed (the blocker says "The work failed: ...") or a live run
  // waiting for the owner (a question, a failed step, cut off by a stop): the run says which; unread, the words do.
  if (reported === 'blocked' && (observed === null || (observed.kind === 'execution' && observed.contract === null))) {
    if (blocker?.startsWith('Its plan waits')) return plan && plan.state !== 'approved' ? 'plan-waiting' : 'not-started';
    if (observed?.kind === 'execution' && observed.execution.state === 'cancelled') return 'stopped';
    // When we explicitly observed an execution whose contract is gone, or the attempt is no longer active, it cannot
    // take an owner reply and must settle to `failed` (or `interrupted` if cut off), never stay stuck in `needs-you`.
    if ((observed?.kind === 'execution' && observed.contract === null) || (attemptState !== undefined && attemptState !== 'active')) {
      if (attemptState === 'cancelled') return 'stopped';
      return blocker?.startsWith('Cut off') ? 'interrupted' : 'failed';
    }
    return blocker !== null && !blocker.startsWith('The work failed') ? (blocker.startsWith('Cut off') ? 'interrupted' : blocker.startsWith('Stopped at the failed step') ? 'step-failed' : 'needs-you') : 'failed';
  }
  // A start cut off (by a restart of the daemon) waits to be gone on with; one still under way is starting.
  if (observed?.kind === 'intent') return observed.intent.state === 'cancelled' ? 'stopped' : observed.recovery === 'required' ? 'interrupted' : 'starting';
  if (observed?.kind === 'execution') {
    if (observed.execution.state === 'cancelled') return 'stopped';
    const contract = observed.contract;
    if (contract) {
      if (isTerminalContractStatus(contract.status)) return contract.status === 'passed' ? 'done' : contract.status === 'cancelled' ? 'stopped' : 'failed';
      // A run dead after a restart (missing worktree/workstream) always settles to `failed`, even if it previously
      // held open owner escalations ("needs you"). A resumable non-live run after restart reads `interrupted`.
      if (observed.recovery === 'required') {
        return findZombieCause(contract as Contract) !== null ? 'failed' : 'interrupted';
      }
      const open = contract.escalations.filter((entry) => entry.resolvedAt === undefined);
      // A question the work asks needs you; a failed step alone asks nothing: the work stopped at that step.
      if (open.some((entry) => !isStepFailure(entry))) return 'needs-you';
      if (open.length > 0) return 'step-failed';
      return 'running';
    }
    if (observed.recovery === 'required') return 'interrupted';
    return observed.execution.state === 'prepared' ? 'starting' : 'running';
  }
  if (attemptState === 'cancelled') return 'stopped';
  if (attemptState === 'complete') return 'done';
  if (plan && plan.state !== 'approved') return 'plan-waiting';
  return 'not-started';
}

async function observe(host: WorkRouteHost, invocation: GatewayMethodInvocation, workId: string, attemptId: string | null): Promise<NativeWorkExecutionObservation | null> {
  if (!attemptId) return null;
  let authority;
  // A paired device below an admin reads the runs bound to it (a run is bound to the credential that started it); another's
  // run is left unread.
  try { authority = requireNativeOwner(invocation, EXECUTION_SCOPES, 'Reading a run', { projectAct: true }); } catch { return null; }
  try {
    const execution = await host.acquire();
    return execution.statusByAttempt(workId, attemptId, authority);
  } catch {
    // An attempt never started has no execution record; any other failure leaves the run unread, never the list.
    return null;
  }
}

async function works(host: WorkRouteHost, invocation: GatewayMethodInvocation): Promise<readonly WorkItemView[]> {
  const snapshot = await host.reader.readSnapshot();
  if (snapshot.projectId !== host.projectId) throw new GatewayVerbError('The work ledger read another project.', 'WORK_LEDGER_PROJECT_MISMATCH', 409);
  const items: WorkItemView[] = [];
  const daemonHost = hostname(), originCache = new Map<string, boolean | undefined>();
  for (const view of snapshot.works) {
    const work = view.work;
    const observed = await observe(host, invocation, work.id, work.currentAttemptId);
    const contract = observed?.kind === 'execution' ? observed.contract : null;
    const plan = host.plans?.get(work.id) ?? null;
    items.push({
      id: work.id, title: work.title, goal: work.goal, criteria: [...work.criteria],
      state: stateOf(work.reportedState, view.attempt?.state, observed, plan, view.attempt?.blocker ?? null),
      imported: work.source === null,
      reported: work.reportedState,
      verification: { state: view.verification.state, reason: view.verification.reason },
      attention: view.attention.map((entry) => entry.reason),
      attempt: view.attempt ? { id: view.attempt.id, state: view.attempt.state, report: view.attempt.report, blocker: view.attempt.blocker } : null,
      run: contract ? runOf(contract, isDeadUnresumable(observed), host, daemonHost, originCache) : null,
      plan,
      createdAt: work.createdAt, updatedAt: work.updatedAt,
    });
  }
  // A piece of work proposed with its plan waits beside the rest, its plan waiting for the owner.
  for (const proposal of host.plans?.proposals() ?? []) {
    const { goal, criteria, at, ...plan } = proposal;
    items.push({
      id: plan.workId, title: goal.split('\n')[0]!.trim() || goal, goal, criteria: [...criteria], state: 'plan-waiting', imported: false,
      reported: 'pending', verification: { state: 'unverified', reason: '' }, attention: [], attempt: null, run: null, plan, proposed: true,
      createdAt: at, updatedAt: at,
    });
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function workNamed(host: WorkRouteHost, workId: unknown) {
  if (typeof workId !== 'string' || workId.trim() === '') throw new GatewayVerbError('Name the work: work is required.', 'INVALID_ARGUMENT', 400, 'work');
  const snapshot = await host.reader.readSnapshot();
  const view = snapshot.works.find((entry) => entry.work.id === workId.trim());
  if (!view) throw new GatewayVerbError(`No work ${workId} in this project.`, 'WORK_NOT_FOUND', 404, 'work', { next: ['work.list names every piece of work.'] });
  return view;
}

function plansOf(host: WorkRouteHost): WorkPlans {
  if (!host.plans) throw new GatewayVerbError('This daemon holds no plans before they run.', 'WORK_PLANS_UNAVAILABLE', 503);
  return host.plans;
}

async function planAct<T>(act: () => T | Promise<T>): Promise<T> {
  try { return await act(); } catch (error) {
    if (error instanceof WorkPlanRefusal) throw new GatewayVerbError(error.message, 'WORK_PLAN_REFUSED', 409, 'work');
    throw error;
  }
}

/** Attach `work.list`, `work.target` and `work.plan.*` (method-catalog-work-ledger.ts) to the daemon's ledger, runner and plans. */
export function registerWorkGatewayMethods(catalog: GatewayMethodCatalog, host: WorkRouteHost): void {
  const attach = (id: string, handler: (invocation: GatewayMethodInvocation) => Promise<unknown>) => {
    const descriptor = catalog.get(id);
    if (!descriptor) throw new Error(`Missing work method descriptor: ${id}`);
    catalog.register(descriptor, handler, { replace: true });
  };
  attach('work.list', async (invocation) => {
    readable(invocation);
    return { projectId: host.projectId, works: await works(host, invocation) };
  });
  attach('work.target', async (invocation) => {
    readable(invocation);
    const params = readInvocationParams(invocation);
    const { work: workId, operation, zone: _zone, ...rest } = params as Record<string, unknown>;
    // A proposed piece of work is named by its proposal's id (for `own` only: it has no run).
    const proposal = operation === 'own' && typeof workId === 'string' ? host.plans?.proposal(workId) : undefined;
    if (proposal) {
      const title = proposal.goal.split('\n')[0]!.trim() || proposal.goal;
      ownWork(invocation, host.plans, workId as string, title);
      return { summary: `"${title}"`, title, input: {} };
    }
    const view = await workNamed(host, workId);
    const work = view.work;
    const attempt = view.attempt;
    // Whether this caller may act on the work (`ownWork`): read before anything is asked (builtin/work.ts `refusedBefore`).
    if (operation === 'own') {
      ownWork(invocation, host.plans, work.id, work.title);
      return { summary: `"${work.title}"`, title: work.title, input: {} };
    }
    if (operation === 'execution') {
      if (!work.currentAttemptId || !attempt) throw new GatewayVerbError(`"${work.title}" has ended: it was finished or stopped, so there is nothing to start or stop.`, 'WORK_NO_ATTEMPT', 409, 'work');
      // The revisions its run is bound to: the host's own reports of where the run stands ("waits for you", "goes on")
      // are not changes a caller must catch up with (work-ledger/service.ts `nativeBoundRevisions`).
      const bound = nativeBoundRevisions(await host.reader.history(0), work, attempt);
      return {
        summary: `"${work.title}"`, title: work.title,
        input: { projectId: host.projectId, workId: work.id, attemptId: attempt.id,
          expectedRevision: { work: bound.workRevision, criteria: work.criteriaRevision, attempt: bound.attemptRevision } },
      };
    }
    if (operation === 'contract') {
      const observed = await observe(host, invocation, work.id, work.currentAttemptId);
      const contractId = observed?.kind === 'execution' ? observed.execution.receipt?.contractId : undefined;
      if (!contractId) throw new GatewayVerbError(`"${work.title}" is not running, so there is no run to act on.`, 'WORK_NOT_RUNNING', 409, 'work', { next: ['Start it first.'] });
      return { summary: `"${work.title}"`, title: work.title, input: { ...rest, contractId } };
    }
    throw new GatewayVerbError('operation is "execution", "contract" or "own".', 'INVALID_ARGUMENT', 400, 'operation');
  });
  // `own`: the act changes the work, so a caller below an admin makes it only on work it caused (`ownWork`). Approving
  // answers the owner's question instead (refused for anyone but the owner answering, before this).
  const subject = async (invocation: GatewayMethodInvocation, own = true) => {
    readable(invocation);
    const params = readInvocationParams(invocation);
    // A proposed piece of work is named by its proposal's id; its plan acts are the same.
    const proposed = typeof params['work'] === 'string' ? host.plans?.proposal(params['work']) : undefined;
    if (proposed) {
      const id = params['work'] as string;
      const title = proposed.goal.split('\n')[0]!.trim() || proposed.goal;
      if (own) ownWork(invocation, host.plans, id, title);
      return { params, work: { id, goal: proposed.goal, criteria: proposed.criteria, title }, proposed: true };
    }
    const view = await workNamed(host, params['work']);
    if (own) ownWork(invocation, host.plans, view.work.id, view.work.title);
    return { params, work: { id: view.work.id, goal: view.work.goal, criteria: view.work.criteria, title: view.work.title } };
  };
  const text = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || value.trim() === '') throw new GatewayVerbError(`${field} is required.`, 'INVALID_ARGUMENT', 400, field);
    return value;
  };
  attach('work.plan.redo', async (invocation) => {
    const { work } = await subject(invocation);
    return { title: work.title, plan: await planAct(() => plansOf(host).redo(work)) };
  });
  attach('work.plan.step.edit', async (invocation) => {
    const { params, work } = await subject(invocation);
    return { title: work.title, plan: await planAct(() => plansOf(host).editStep(work.id, text(params['step'], 'step'), text(params['brief'], 'brief'))) };
  });
  attach('work.plan.step.drop', async (invocation) => {
    const { params, work } = await subject(invocation);
    return { title: work.title, plan: await planAct(() => plansOf(host).dropStep(work.id, text(params['step'], 'step'))) };
  });
  attach('work.plan.step.move', async (invocation) => {
    const { params, work } = await subject(invocation);
    const position = Number(params['position']);
    if (!Number.isInteger(position) || position < 1) throw new GatewayVerbError('position is a place in the plan, counting from 1.', 'INVALID_ARGUMENT', 400, 'position');
    return { title: work.title, plan: await planAct(() => plansOf(host).moveStep(work.id, text(params['step'], 'step'), position)) };
  });
  attach('work.plan.approve', async (invocation) => {
    const { params, work, proposed } = await subject(invocation, false);
    if (proposed) {
      // A proposal is approved as the piece of work it was asked for as (`as`): its plan becomes that work's.
      const as = await workNamed(host, params['as']);
      return { title: work.title, plan: await planAct(() => { plansOf(host).adopt(work.id, as.work.id); return plansOf(host).approve(as.work.id); }) };
    }
    return { title: work.title, plan: await planAct(() => plansOf(host).approve(work.id)) };
  });
  attach('work.plan.discard', async (invocation) => {
    const { work, proposed } = await subject(invocation);
    const discarded = await planAct(() => plansOf(host).discard(work.id));
    // Back to not started: the ledger says so too (it read "its plan waits" while the plan waited).
    if (!proposed) {
      const view = await workNamed(host, work.id);
      if (view.attempt) await (await host.acquire()).planDropped?.(work.id, view.attempt.id);
    }
    return { title: work.title, discarded };
  });
  /** The ended work's kept branch, from its run: refused in words when it has none. */
  const keptOf = async (invocation: GatewayMethodInvocation) => {
    readable(invocation);
    const view = await workNamed(host, readInvocationParams(invocation)['work']);
    ownWork(invocation, host.plans, view.work.id, view.work.title);
    const observed = await observe(host, invocation, view.work.id, view.work.currentAttemptId);
    const contract = observed?.kind === 'execution' ? observed.contract : null;
    if (!contract || !isTerminalContractStatus(contract.status) || !contract.branch) {
      throw new GatewayVerbError(`"${view.work.title}" has no branch of its own to act on: it has not ended, or it changed nothing.`, 'WORK_NO_KEPT_BRANCH', 409, 'work');
    }
    // The other side of a conflict the work did not take, kept on a branch of its own (after "stop", or a failure).
    const others = [...new Set(contract.groups.flatMap((group) => group.repairs?.conflict?.branch ?? []))].filter((branch) => branch !== contract.branch);
    return { title: view.work.title, root: contract.projectRoot, branch: contract.branch, inputCommit: contract.inputSnapshot?.inputCommit, others };
  };
  const branchAct = <T>(act: () => T): T => {
    try { return act(); } catch (error) {
      if (error instanceof KeptBranchRefusal) throw new GatewayVerbError(`${error.message}.`, 'WORK_KEPT_BRANCH_REFUSED', 409, 'work', { next: [error.next] });
      throw error;
    }
  };
  attach('work.branch.merge', async (invocation) => {
    const kept = await keptOf(invocation);
    const merged = branchAct(() => mergeKeptBranch(kept.root, kept.branch, kept.title, kept.inputCommit));
    return { title: kept.title, branch: kept.branch, into: merged.into, commit: merged.commit };
  });
  attach('work.branch.discard', async (invocation) => {
    const kept = await keptOf(invocation);
    const discarded = branchAct(() => discardKeptBranch(kept.root, kept.branch, kept.inputCommit));
    // Discarding the work takes the other change of its conflict with it: nothing of the work is left on disk.
    const others = branchAct(() => kept.others.filter((branch) => discardConflictBranch(kept.root, branch)));
    return { title: kept.title, branch: kept.branch, left: [...discarded.left], ...(others.length > 0 ? { others } : {}) };
  });
}
