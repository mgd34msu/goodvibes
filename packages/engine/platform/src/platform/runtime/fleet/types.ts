/**
 * Fleet types, the normalized process-tree contract for the live process
 * registry. One queryable + subscribable aggregation surface that
 * enumerates every live/completed runtime process (agents with their contract
 * roles, contracts with their groups and units, workflow-tool
 * FSMs/hook actions/schedules, watchers, background processes) as flat
 * `ProcessNode` records with parentId edges.
 *
 * Consumers (the TUI fleet tree, session tabs, orchestration
 * nesting) build the tree from the flat list, this keeps the registry cheap
 * and lets each surface reorder/filter independently.
 */
import type { FleetAttentionReason, FleetNodeKind, FleetNodeState } from '../../../events/fleet.js';
import type { ScheduleCadence, ScheduleRunOutcome } from '@goodvibes/engine/contracts';
import type { AgentMessageBus } from '../../agents/message-bus.js';
import type { ContractRunner } from '../../contract/runner.js';
import type { AgentManager } from '../../tools/agent/manager.js';

/** The source family a ProcessNode was adapted from. */
export type ProcessKind = FleetNodeKind;

/**
 * Derived fine-grained process state.
 *
 * Superset of the coarse manager statuses: `idle` and `queued` exist because
 * ScheduleEntry-between-runs and pending agents need honest states rather
 * than being force-fit into an active state.
 *
 * `interrupted` is a distinct TERMINAL outcome
 * from `killed`: both come from AgentManager.cancel(), but a graceful
 * interrupt request and a hard kill are display-distinguishable via
 * AgentRecord.terminationKind. There is no resume path, `cancel()` is
 * terminal in the current platform, so 'interrupted' does NOT mean "process still
 * alive"; it means "the operator asked nicely" vs. "the operator killed it".
 *
 * `paused` is NOT terminal and NOT the same as
 * `killed`: a disabled trigger/schedule/automation-job still exists and can
 * be re-armed via `ProcessRegistry.resume()`, collapsing it into `killed`
 * (the previous behavior) was dishonest, since `killed` implies the
 * process is gone for good. See ProcessCapabilities.resumable.
 */
export type ProcessState = FleetNodeState;

/** Token/call usage aggregated onto a node. Mirrors AgentRecord.usage + toolCallCount. */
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

/** The most recent observable activity on a node (tool call, output line, or phase label). */
export interface ProcessActivity {
  readonly kind: 'tool' | 'output-line' | 'phase';
  readonly text: string;
  readonly toolName?: string | undefined;
  /** Epoch ms when this activity was observed. Stable per activity (not per query). */
  readonly at: number;
}

/** Which control operations the registry can dispatch for this node. */
export interface ProcessCapabilities {
  readonly interruptible: boolean;
  readonly killable: boolean;
  readonly pausable: boolean;
  /**
   * Whether `ProcessRegistry.resume()` can re-arm
   * this node. True only for a node currently in the `paused` state whose
   * source manager exposes an `enable` control (trigger, schedule,
   * automation job), false for every other kind/state, including a
   * `killed` node (kill is one-way; there is no un-kill).
   */
  readonly resumable: boolean;
  /**
   * Whether `ProcessRegistry.steer()` can queue a message for this
   * node. True only for a live in-process agent (or a contract unit with a
   * live agent) AND only when the registry was constructed with a
   * `messageBus` dep, false everywhere when that dep is absent (graceful
   * degrade, no crash). Terminal nodes and non-conversational kinds
   * (contract, contract group, workflow, trigger, schedule, watcher,
   * background-process) are never steerable.
   */
  readonly steerable: boolean;
}

/** Tab attach point: session/agent identity for transcript drill-downs. */
export interface ProcessSessionRef {
  readonly sessionId?: string | undefined;
  readonly agentId?: string | undefined;
}

/**
 * Whether `costUsd` is a real reading.
 * - 'priced'   , every contributing usage record resolved to catalog pricing.
 * - 'unpriced' , no pricing available; `costUsd` is null, never a fabricated zero.
 * - 'estimated', partial: some contributors priced, some not (aggregate nodes only).
 */
export type ProcessCostState = 'priced' | 'unpriced' | 'estimated';

/**
 * Where a node's priced dollars came from: 'user' (manual/registration price,
 * "your price"), 'provider' (provider-served rates), 'catalog' (the dated
 * pricing catalog), or 'mixed' when priced contributors disagree (aggregate
 * nodes). Absent when nothing was priced.
 */
export type ProcessCostSource = 'user' | 'provider' | 'catalog' | 'mixed';

/**
 * Why a node needs a human's attention. ONE state class: every way a node can
 * be waiting on a human is a first-class reason here, so every surface
 * inherits glyph, count, jump key, and push from the same classification.
 * - 'approval', a tool call on this node is blocked waiting for an
 *   approve/deny decision (derived from a pending shared approval).
 * - 'input'   , the node is otherwise blocked waiting for operator input.
 * - 'pick'    , a best-of-N attempt group is READY: every attempt settled,
 *   held candidates parked, and only a human's winner pick advances it.
 * - 'conflict', a merge conflict needs a human resolution before the work
 *   can land.
 */
export type ProcessAttentionReason = FleetAttentionReason;

/**
 * Derived attention marker for a node that is blocked on a human.
 *
 * This is a DERIVED view over the same authoritative signals the coarse
 * `state` is derived from (a pending shared approval), it is recomputed on
 * every `query()`/tick and never persisted. It mirrors the registry's own
 * recorded contract: "the registry is a view, not a second source of truth"
 * (CHANGELOG 0.38.0). `needsAttention` therefore adds NO new store state; it is
 * a convenience projection of `state === 'awaiting-approval'` (and, when wired,
 * session-input-waiting) that carries the reason so a surface can route
 * attention without re-deriving it.
 */
export interface ProcessAttention {
  readonly reason: ProcessAttentionReason;
  /** Optional one-line human-facing detail (e.g. the tool awaiting approval). */
  readonly detail?: string | undefined;
}

/**
 * A control request (kill, pause, resume) that was accepted but whose
 * asynchronous execution then failed. The verbs on `ProcessRegistry` answer
 * before such a request settles, so this is where its failure is visible.
 */
export interface ProcessControlFailure {
  readonly op: 'kill' | 'pause' | 'resume';
  readonly message: string;
  readonly at: number;
}

/**
 * Whom a node works for. `system`: the platform's own upkeep (its heartbeat
 * and poller watchers, the code index), shown only when unhealthy. `you`:
 * everything the person or an agent started (agents, contracts, workflows,
 * schedules, triggers, hook actions, background processes, observed agents).
 * Set by each adapter from a table, never inferred from a label.
 */
export type ProcessServes = 'you' | 'system';

/** What an agent has done so far, counted in memory from its settled read and write calls. */
export interface ProcessProgress {
  readonly filesRead: number;
  readonly filesChanged: number;
}

/**
 * When a scheduled node runs and how its last run went, for the work board's
 * schedule words (contracts/src/schedule-words.ts). Present on schedule,
 * trigger and hook-action nodes.
 */
export interface ProcessScheduleFacts {
  /** When it runs; absent for a node that runs on an event (a stream or on-exit trigger, a hook action). */
  readonly cadence?: ScheduleCadence | undefined;
  readonly lastRunAt?: number | undefined;
  readonly lastOutcome?: ScheduleRunOutcome | undefined;
  /** A trigger: how many times it fired, when it last did, and since when it has been watching. */
  readonly firedCount?: number | undefined;
  readonly lastFiredAt?: number | undefined;
  readonly since?: number | undefined;
}

/**
 * Origin provenance for a daemon-managed job or process: where it was started
 * from (machine/host, client program, OS PID, optional kernel process identity,
 * device/principal, session, project) and whether its same-host client process
 * is still alive.
 */
export interface ProcessOrigin {
  /** Machine hostname where the originating client ran (or daemon host for daemon-owned jobs). */
  readonly host?: string | undefined;
  /** Originating client program or source (e.g. 'goodvibes', 'goodvibes-agent', 'webui', 'cli', 'schedule', 'channel'). */
  readonly program?: string | undefined;
  /** OS process ID of the originating local client, when known. */
  readonly pid?: number | undefined;
  /** Client process start timestamp (epoch ms), when supplied by the client. */
  readonly startedAt?: number | undefined;
  /** Kernel-verified `<pid>:<startTicks>` identity on Linux (defeats PID reuse). */
  readonly processIdentity?: string | undefined;
  /** Originating paired device label or ID, when authenticated as a device. */
  readonly device?: string | undefined;
  /** Authenticated principal ID that started the job, when known. */
  readonly principal?: string | undefined;
  /** Session ID associated with the request, when known. */
  readonly sessionId?: string | undefined;
  /** Project directory the job operates in, when known. */
  readonly projectRoot?: string | undefined;
  /** True when the job is intentionally detached/backgrounded (schedule, channel, survive-session, detached work). */
  readonly detached?: boolean | undefined;
  /**
   * Live liveness of the originating client process, evaluated on the daemon host
   * when `host === daemonHost` and `pid` is known (`false` = exited/zombie/PID reused).
   * Omitted for remote hosts or sources without a client PID.
   */
  readonly alive?: boolean | undefined;
}

/** Executing daemon identity attached to `fleet.snapshot` responses. */
export interface FleetDaemonInfo {
  readonly host: string;
  readonly pid: number;
  readonly version: string;
  readonly startedAt: number;
}

/** One normalized process in the fleet. Flat record; `parentId` expresses the tree. */
export interface ProcessNode {
  readonly id: string;
  readonly kind: ProcessKind;
  readonly serves: ProcessServes;
  /** An agent's files read and changed so far; absent on every other kind. */
  readonly progress?: ProcessProgress | undefined;
  /** A schedule's or trigger's cadence and last run; absent on every other kind. */
  readonly schedule?: ProcessScheduleFacts | undefined;
  readonly parentId?: string | undefined;
  readonly label: string;
  readonly task?: string | undefined;
  readonly state: ProcessState;
  readonly startedAt?: number | undefined;
  readonly completedAt?: number | undefined;
  /** (completedAt ?? now) - startedAt when startedAt is known, else 0. */
  readonly elapsedMs: number;
  readonly usage?: ProcessUsage | undefined;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly costUsd?: number | null | undefined;
  readonly costState: ProcessCostState;
  readonly costSource?: ProcessCostSource | undefined;
  /** Oldest ISO date (YYYY-MM-DD) among the dated (catalog/provider) pricing snapshots that contributed to costUsd; absent when none carried a date. */
  readonly pricingAsOf?: string | undefined;
  readonly currentActivity?: ProcessActivity | undefined;
  readonly capabilities: ProcessCapabilities;
  /**
   * Derived attention marker, present only while this node is blocked on a
   * human (approve/deny or input). Absent otherwise. Purely a projection of
   * `state`; see {@link ProcessAttention}.
   */
  readonly needsAttention?: ProcessAttention | undefined;
  readonly sessionRef?: ProcessSessionRef | undefined;
  /**
   * Present when the last kill/pause/resume request for this node was accepted
   * but then failed (automation jobs, whose manager calls are asynchronous).
   * The node's `state` shows what is really true; a verb's `true`/id result for
   * these nodes means "requested", not "done".
   */
  readonly controlFailure?: ProcessControlFailure | undefined;
  /**
   * One-line headline for this node, derived from its task/phase identity at
   * the read-model (see headlines.ts). Regenerated ONLY on task/phase
   * transitions and replaced in place, while the identity is unchanged the
   * same object (same `updatedAt`) is returned, so it can never behave as a
   * streaming feed. Length-capped at the read-model (HEADLINE_MAX_CHARS).
   */
  readonly headline?: ProcessHeadline | undefined;
  /**
   * Quiet marker, present only on a live node whose last observed activity
   * is older than the stall-tell threshold. Pure timestamp comparison, no
   * generated text; see headlines.ts deriveStallTell.
   */
  readonly stall?: ProcessStallTell | undefined;
  /**
   * Best-of-N grouping, present only on a contract-unit node that is one
   * attempt of a best-of-N unit (see contract/best-of-n.ts). Lets the fleet surface render the N
   * siblings as one group and know which are candidates for a winner pick.
   * Absent on every ordinary (single-attempt) node.
   */
  readonly attemptGroup?: ProcessAttemptGroup | undefined;
  /**
   * Each judged criterion's latest reading, present ONLY on a contract,
   * contract-group or contract-unit node that has judged criteria. See
   * {@link ProcessCheckSummary}.
   */
  readonly check?: ProcessCheckSummary | undefined;
  /**
   * Observed foreign-agent facts, present ONLY on an `observed-external` node
   * (a coding-agent session goodvibes did not spawn or host). Absent on every
   * owned/hosted node. See {@link ProcessObserved}.
   */
  readonly observed?: ProcessObserved | undefined;
  /** Origin provenance (host, client program/PID, alive status) when known. */
  readonly origin?: ProcessOrigin | undefined;
  /** Project working directory this job belongs to, when known. */
  readonly projectRoot?: string | undefined;
  /** Opaque source record (AgentRecord, ContractView, …) for drill-downs. */
  readonly raw?: unknown;
}

/**
 * A node's one-line headline. `updatedAt` moves only when the headline text
 * is regenerated (a task/phase transition), a stable headline keeps its
 * original timestamp across snapshots.
 */
export interface ProcessHeadline {
  readonly text: string;
  readonly updatedAt: number;
}

/** The quiet marker: how long a live node has been silent, from timestamps only. */
export interface ProcessStallTell {
  /** Epoch ms of the node's last observed activity. */
  readonly since: number;
  /** now - since at snapshot time. */
  readonly quietForMs: number;
}

/**
 * The honest external kind of an observed foreign coding-agent process. Derived
 * from the process's binary/argv shape by read-only detection; `unknown` is a
 * real, honest value (a known-shape match failed) rather than a guess.
 */
export type ObservedAgentKind = 'claude-code' | 'codex' | 'opencode' | 'unknown';

/**
 * How (or whether) an observed foreign row can be steered. A genuine channel
 * carries what a surface needs to dispatch through it; `none` carries the plain
 * reason there is no channel so a surface renders the reason, never a dead
 * action. STOP is NEVER represented here, observing and steering a foreign
 * session is not owning its lifecycle.
 */
export type ObservedSteerChannel =
  | {
      readonly kind: 'tmux';
      /** The tmux pane id (e.g. `%90`) send-keys targets. */
      readonly paneId: string;
      /** The controlling terminal that mapped the process to the pane (e.g. `/dev/pts/11`). */
      readonly tty: string;
    }
  | {
      readonly kind: 'none';
      /** Plain-language reason no steer channel exists (no controlling tty, no tmux pane for the tty). */
      readonly reason: string;
    };

/**
 * Recent-activity liveness for an observed process, from cheap read-only OS
 * signals only. `active` means the process's cumulative CPU time ADVANCED since
 * the previous detection snapshot; `quiet` means it did not, which is NOT proof
 * the agent is idle (it may be blocked on the network or on a human), only that
 * no CPU was burned in the interval. The detail states exactly that.
 */
export interface ObservedLiveness {
  readonly state: 'active' | 'quiet';
  /** Cumulative CPU seconds the OS reports for the process (monotonic per pid). */
  readonly cpuSeconds: number;
  /** Plain-language meaning, honest about what `quiet` can and cannot tell you. */
  readonly detail: string;
}

/**
 * The observed-foreign-agent facts carried on an `observed-external` ProcessNode.
 * goodvibes did NOT spawn this process; the row's FIRST job is visibility, and
 * goodvibes never presents itself as the foreign session's cockpit. A steer verb
 * is offered only on the row's drill-in detail surface (see `steerDrillInOnly`),
 * only when `steer.kind` is a real channel, and stop is never offered at all.
 */
export interface ProcessObserved {
  readonly externalKind: ObservedAgentKind;
  readonly pid: number;
  /** The process's working directory, when derivable read-only. */
  readonly cwd?: string | undefined;
  readonly liveness: ObservedLiveness;
  readonly steer: ObservedSteerChannel;
  /**
   * UX weight (owner ruling): steering a foreign agent is a DRILL-IN capability,
   * available only once the row is opened in the visibility pane, never a
   * primary or bulk affordance. Always `true` on observed rows; a surface reads
   * it to keep the steer verb off the list and behind the row's detail view.
   */
  readonly steerDrillInOnly: true;
}

/** One judged criterion as the fleet shows it: its latest verdict and the reading behind it. */
export interface ProcessCheckCriterion {
  readonly id: string;
  readonly text: string;
  /** 'unread' until a check has read it. */
  readonly verdict: 'unread' | 'met' | 'unmet' | 'unshown';
  /** What the latest reading's band said to do: act, confirm with the owner, or escalate. */
  readonly outcome?: 'act' | 'confirm' | 'escalate' | undefined;
  readonly severity?: 'critical' | 'major' | 'minor' | undefined;
}

/**
 * Where a contract, group or unit stands against its criteria: each judged
 * criterion's latest reading, how many are met, how many corrections (nudges)
 * were sent, and when it was last checked. A unit passes only when every
 * criterion reads met; nothing else, not even the owner, marks unmet work
 * passed.
 */
export interface ProcessCheckSummary {
  readonly criteria: readonly ProcessCheckCriterion[];
  readonly met: number;
  readonly judged: number;
  readonly nudges: number;
  readonly lastCheckAt?: number | undefined;
}

/** A contract unit's best-of-N attempt grouping, surfaced on the wire. */
export interface ProcessAttemptGroup {
  readonly groupId: string;
  readonly index: number;
  readonly total: number;
  /** True while this sibling is a held (passed, parked) candidate awaiting the winner pick. */
  readonly held: boolean;
  /**
   * True while the owner is asked to pick among the attempts (the selection
   * could not settle it at act). The reply that picks goes to the contract's
   * escalation.
   */
  readonly ready: boolean;
}

/** A point-in-time capture of the whole fleet. */
export interface FleetSnapshot {
  readonly capturedAt: number;
  readonly nodes: readonly ProcessNode[];
}

/** Optional narrowing for `query()`. Omitted fields mean "no constraint". */
export interface FleetQueryFilter {
  readonly kinds?: readonly ProcessKind[] | undefined;
  readonly states?: readonly ProcessState[] | undefined;
}

/** Options for `ProcessRegistry.kill()`. */
export interface ProcessKillOptions {
  /** Also kill all killable descendant nodes (children first). Default false. */
  readonly cascade?: boolean | undefined;
}

/** How `ProcessRegistry.steer()` delivers text where the channel offers a choice. */
export interface SteerOptions {
  /** For an observed foreign session: press Enter after typing the text. Default false. */
  readonly submit?: boolean | undefined;
}

/**
 * Result of `ProcessRegistry.steer()`.
 *
 * `queued: true` means the message was accepted onto the target's inbox,
 * NOT that the agent has seen it yet. Consumption (drained at the target's
 * next turn boundary) is a separate, later, honest signal: a
 * `COMMUNICATION_CONSUMED` runtime-bus event on the `communication` domain
 * carrying the same `messageId`.
 */
export type SteerResult =
  | { readonly queued: true; readonly messageId: string; readonly woke?: boolean | undefined }
  | { readonly queued: false; readonly reason: string }
  /**
   * Some steps reached the target and a later one failed (an observed tmux
   * session: the text was typed, then an Enter send failed). `sent` lists the
   * steps that went out, in order; `failed` is the one that did not. Never
   * "nothing was sent": sending the whole steer again would type the text twice.
   */
  | { readonly queued: 'partial'; readonly sent: readonly SteerStep[]; readonly failed: SteerStep; readonly reason: string };

/** One step of a steer into a terminal: the typed text, or an Enter key press. */
export type SteerStep = 'text' | 'Enter';

/** An attached live native work source (e.g. a per-project native work execution graph). */
export interface NativeFleetSource {
  readonly id: string;
  readonly projectRoot?: string | undefined;
  readonly agentManager: Pick<AgentManager, 'list' | 'cancel'> & Partial<Pick<AgentManager, 'wakeWithSteer'>>;
  readonly messageBus?: Pick<AgentMessageBus, 'send'> | undefined;
  readonly contractRunner?: (Pick<ContractRunner, 'list' | 'cancel'> & { readonly fleetControls?: ContractRunner['fleetControls'] | undefined }) | undefined;
}

/**
 * The live process registry surface.
 *
 * `query()` is a cheap idempotent aggregate-on-read over the already-composed
 * managers (no owned store state). `subscribe()` is an in-registry callback
 * fed by a coalesced tick, it is NOT a runtime-bus event contract.
 */
export interface ProcessRegistry {
  /** Snapshot the fleet now. Cheap O(n) in-memory scans; safe to call per render tick. */
  query(filter?: FleetQueryFilter): FleetSnapshot;
  /** Find one node by id, or null. */
  getNode(id: string): ProcessNode | null;
  /**
   * Be notified with a fresh snapshot whenever the fleet materially changes
   * (coalesced ~tick granularity; unchanged ticks are silent).
   * Returns an unsubscribe function.
   */
  subscribe(listener: (snapshot: FleetSnapshot) => void): () => void;
  /**
   * Graceful interruption where the source supports one:
   * agents → AgentManager.cancel; triggers/schedules → disable (pause).
   * Returns true when an owning control accepted the request.
   */
  interrupt(id: string): boolean;
  /**
   * Re-arm a `paused` node, triggers/schedules via
   * their manager's `enable()`, the inverse of `interrupt()`'s disable.
   * Honest refusal (returns false, no throw) for a node that is not
   * resumable: not found, not currently `paused`, or a kind whose source
   * manager exposes no `enable` control (e.g. an agent, there is no
   * resume path once cancelled, see ProcessState's `paused` doc).
   */
  resume(id: string): boolean;
  /**
   * Hard stop. Dispatches to the owning manager's control fn
   * (agent → cancel, background process → stop, watcher → stopWatcher,
   * workflow → cancel, trigger/schedule → remove, contract → cancel the
   * contract, contract group → cancel its working unit agents, contract unit →
   * cancel its agent, which the runner treats as an operator cancel of the
   * contract). Returns the node ids that were actually acted on.
   */
  kill(id: string, opts?: ProcessKillOptions): readonly string[];
  /**
   * Queue a human message for a live in-process agent (or the live agent of a
   * contract unit), delivered at the target's next turn boundary (next tool
   * round / turn top), never mid-token. Honest refusal (`queued: false`) for
   * anything that cannot take mid-run input: terminal nodes, non-agent kinds,
   * a contract or contract group (steer a unit instead), and any target when
   * the registry has no `messageBus` dep configured. `options.submit` applies
   * to an observed foreign session only: its text is typed into the pane and
   * submitted with Enter only when it is true.
   */
  steer(id: string, text: string, options?: SteerOptions): SteerResult;
  /**
   * Attach an additional live native work source (per-project AgentManager + AgentMessageBus +
   * optional ContractRunner) so its agents/contracts appear in snapshot/query/getNode, emit fleet
   * lifecycle deltas, and route kill/interrupt/steer to their owning manager/bus. Returns a detach fn.
   */
  attachNativeFleetSource?(source: NativeFleetSource): () => void;
  /** Stop the tick, detach runtime-bus taps, drop all listeners. Idempotent. */
  dispose(): void;
}
