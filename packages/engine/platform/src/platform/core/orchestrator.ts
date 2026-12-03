import type { AutonomousToolSource } from '../permissions/autonomous.js';
import { decideDelegation } from '../agents/delegation-authority.js';
import { readDelegationRequest } from './delegation-request-context.js';
import { revalidateNativeConversationTurnPermit, type NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import { admitNativeConversationTurn, nativeTurnContent, failNativeConversationTurn, NativeConversationTurnAdmissionError, readNativeConversationTurnStatus, settleNativeConversationTurn, startNativeConversationTurn, validateNativeConversationTurn, type NativeConversationTurnAdmission } from './native-turn-admission.js';
import { phaseIsCompacting, phaseIsInFlight, phaseIsOccupied, phaseIsStreaming, phaseIsThinking, phaseWithCompacting, phaseWithStreaming, phaseWithThinking, phaseWithoutThinking, type TurnPhase } from './turn-phase.js';
import { isNativeConversationTurn, markNativeConversationTurnEffectsPossible, nativeConversationTurnCanRetry, NATIVE_TURN_EXECUTION_REFUSAL, withNativeConversationTurn, withoutNativeConversationTurn } from './native-turn-scope.js';
import { TurnHookOwner, bindTurnHookDispatcher } from '../hooks/turn-ownership.js';
import { TurnCancellationFence, type TurnCancellationResult } from './turn-cancellation.js';
import { resolveSystemPrompt } from './orchestrator-system-prompt.js';
import { JudgmentError } from '@goodvibes/judgment';
import { classifyFailure, JudgmentPortMissingError, judgmentPort } from '@goodvibes/engine/errors';
import { decisionModelUse, inheritClassicDecisionFallback, isClassicOperation, withDecisionModelPolicy } from '../runtime/decision-policy.js';
import { JudgmentInputError } from '../gate/judgment-input.js';
import { ResponseCompletionError } from './response-completion.js';
import { completedContractEvidence } from './response-completion-contracts.js';
import type { ConversationManager } from './conversation.js';
import { resolveCompactionStrategy } from './conversation-compaction.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolCall, ToolResult } from '../types/tools.js';
import { AppError, isContextRefusalCode, ProviderError } from '../types/errors.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import { formatError, readFormattedError, summarizeError } from '../utils/error-display.js';
import type { ModelDefinition } from '../providers/registry.js';
import type { ContentPart } from '../providers/interface.js';
import { PromptCacheWarmer, normalizePromptCacheWarmingSettings } from '../providers/prompt-cache-warming.js';
import { notifyCompletion } from '../utils/notify.js';
import { logger } from '../utils/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import { currentTurn, inputOriginIsOwnerDirect, startTurnForOwnerInput, turnSurfaceOf, withTurn } from '../security/turn-boundary.js';
import { noteExposure, withConversation } from '../security/conversation-exposure.js';
import { turnInputParty } from '../security/turn-input-party.js';
import type { Actor } from '@goodvibes/engine/daemon-api/http-policy';
import {
  isPassiveCodeInjectionEnabled,
  isPassiveKnowledgeInjectionEnabled,
  isReconciliationEnabled,
  turnFlagSources,
  type TurnFlagSources,
} from './orchestrator-turn-flags.js';
import { appendPlanModeInstruction } from '../permissions/plan-mode-instructions.js';
import type { AcpManager } from '../acp/manager.js';
import type { SubagentTask } from '../acp/protocol.js';
import { estimateConversationTokens } from './context-compaction.js';
import { SessionLineageTracker } from './session-lineage.js';
import type { ConversationFollowUpItem } from './conversation-follow-ups.js';
import { OrchestratorFollowUpRuntime } from './orchestrator-follow-up-runtime.js';
import { ToolCallAbortRegistry, listQueuedMessages, editQueuedMessage, deleteQueuedMessage } from './orchestrator-live-turn.js';
import { AgentManager } from '../tools/agent/index.js';
import type { ContractIntake, ContractRunner } from '../contract/index.js';
import { isWaitingForPlannerRoute } from '../contract/planner-route-wait.js';
import { randomUUID } from 'node:crypto';
import { TurnSubmissionOwner } from './turn-submission.js';
import { CacheHitTracker } from '../providers/cache-strategy.js';
import { IdempotencyStore, type IdempotencyClaim } from '../runtime/idempotency/index.js';
import { toolFormatTelemetry } from '../runtime/telemetry/tool-format-telemetry.js';
import { type ReconciliationReason } from './tool-reconciliation.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { CompactionManager } from '../runtime/compaction/index.js';
import { createSessionCompactionManager } from './compaction-lifecycle-route.js';
import type { RuntimeEventBus, TurnEvent, TurnInputOrigin } from '../runtime/events/index.js';
import { readTurnFailure, turnFailureText, type TurnRefusalReason } from './turn-failure.js';
import { resolveDefaultModelReadiness } from '../providers/keyless-default.js';
import { readFallbackOrder } from '../providers/failover.js';
import { modelPriceTier } from '../providers/model-catalog-facts.js';
import { keepPaidModel, priceChangeState } from '../providers/batteries/price-change.js';
import { TurnAttemptRecord, TurnChangeRecord } from './turn-changes.js';
import { HelperModel } from '../config/helper-model.js';
import {
  emitPreflightFail,
  emitProviderWarning,
  emitQueuedMessagesChanged,
  emitStreamEnd,
  emitTurnCancel,
  emitTurnError,
  emitTurnSubmitted,
} from '../runtime/emitters/index.js';
import {
  executeToolCalls,
  toolBudgetFromConfig,
  reconcileUnresolvedToolCalls,
} from './orchestrator-tool-runtime.js';
import { maxParallelToolCalls } from './tool-batch.js';
import {
  checkContextWindowPreflight,
  emitContextOverflowError,
  handlePostTurnContextMaintenance,
} from './orchestrator-context-runtime.js';
import {
  createEmitterContext,
  estimateFreshTurnInputTokens,
  getCacheHitTracker,
  getIdempotencyStore,
  getSessionLineageTracker,
  requireConfigManager,
  requireProviderRegistry,
  type OrchestratorCoreServices,
} from './orchestrator-runtime.js';
import {
  type ChatResponseWithReasoning,
  prepareConversationForTurn,
} from './orchestrator-turn-helpers.js';
import { executeOrchestratorTurnLoop, openVerificationStore, type TurnFailoverMove } from './orchestrator-turn-loop.js';
import type { VerificationStore } from './verification/store.js';
import { recordTurnInjection, type TurnInjectionRecord } from '../agents/turn-knowledge-injection.js';
import { permissionModeLine } from '../agents/orchestrator-prompts.js';
import type { OrchestratorUsageTotals } from './orchestrator-usage.js';

/** Minimal interface for hook dispatch, allows any hook dispatcher implementation */
interface HookDispatcherLike {
  fire(event: HookEvent): Promise<HookResult>;
}

/** Upper bound on the error text a failed turn publishes to other surfaces. */
const MAX_TURN_ERROR_TEXT = 2_000;

/** The HTTP status and connection errno of a provider failure, for the TURN_ERROR payload. */
function providerFailureFacts(err: ProviderError): { status?: number; code?: string; providerCode?: string } {
  const cause = err.cause && typeof err.cause === 'object' ? (err.cause as { code?: unknown }).code : undefined;
  return {
    ...(typeof err.statusCode === 'number' ? { status: err.statusCode } : {}),
    ...(typeof cause === 'string' ? { code: cause } : {}),
    // The provider's own code (never its message text): what the refusal was, read the same by every reader of TURN_ERROR.
    ...(typeof err.providerCode === 'string' && err.providerCode ? { providerCode: err.providerCode } : {}),
  };
}
/** Refused before any request: the selected model cannot be asked (core/turn-failure.ts words it). */
class TurnNotReadyError extends Error {
  constructor(readonly refusal: TurnRefusalReason) {
    super(refusal === 'no-model' ? 'No model is set up yet.' : 'The selected model\'s provider is not signed in.');
    this.name = 'TurnNotReadyError';
  }
}

/**
 * What the running turn did that its failure row reports, held in memory for
 * the turn only: the requests made to the provider that failed last (counted
 * from the turn's own LLM_REQUEST_STARTED events since its last answer) and
 * the files its successful tool calls changed.
 */
interface TurnFailureFacts {
  readonly turnId: string;
  provider?: string | undefined;
  model?: string | undefined;
  readonly attempts: TurnAttemptRecord;
  readonly changes: TurnChangeRecord;
  fallbackNote?: string | undefined;
  readonly stop: () => void;
}

const THINKING_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

interface LowPrioritySystemMessageSink {
  low(message: string): void;
}

export interface OrchestratorUserInputOptions {
  readonly origin?: TurnInputOrigin | undefined;
  readonly nativeConversationTurnPermit?: NativeConversationTurnPermit | undefined;
  /** Host-owned dispatch must wait for execution, never mistake queue acceptance for completion. */
  readonly requireImmediateNativeTurn?: boolean | undefined;
  /**
   * Settle only when this input's own turn ends, even when it is queued behind
   * another turn. Rejects with {@link QueuedInputUndeliveredError} when the
   * orchestrator is disposed before the queued input runs.
   */
  readonly awaitQueuedTurn?: boolean | undefined;
  /**
   * The open contract question (its escalation id) this message answers: the
   * composer showed it and the person did not dismiss it
   * (terminal-shell/contract-question-composer.ts), or a hosted operator message
   * named it. The message goes to the contract as the answer, with no model request.
   */
  readonly answersContractQuestion?: string | undefined;
  /**
   * An authenticated operator sent this text (a hosted session's operator
   * message): the turn's request is the owner's, as owner-direct input is.
   * Set by the host that authenticated the sender, never from a message body.
   */
  readonly ownerRequest?: boolean | undefined;
}

/** The request a turn answered, kept so work it started is recovered against it and nothing else. */
interface TurnRequest {
  readonly text: string;
  readonly content?: ContentPart[] | undefined;
  readonly origin: TurnInputOrigin | undefined;
  readonly ownerRequest: boolean;
  readonly guest?: GuestCaller | undefined;
}

/** A channel guest whose turn a message arrived in (security/turn-boundary.ts withGuestTurn): who, and on which channel. */
interface GuestCaller {
  readonly actor: Actor;
  readonly surface: string | undefined;
}

/** The guest of the turn in scope, or undefined when it is not a guest's. */
function guestCaller(): GuestCaller | undefined {
  const turn = currentTurn();
  return turn?.actor?.class === 'guest' ? { actor: turn.actor, surface: turn.surface } : undefined;
}

/** How many turns' requests are kept for recovering the background work they started. */
const MAX_TURN_REQUESTS = 32;

/** Whether a conversation's user message is the recorded request (same text, or the same parts). */
function sameRequestContent(content: string | ContentPart[], request: TurnRequest): boolean {
  if (typeof content !== 'string') return request.content !== undefined && JSON.stringify(content) === JSON.stringify(request.content);
  // Images a model cannot read are stripped when the message is added, leaving its text.
  const textOnly = request.content?.filter((part): part is { type: 'text'; text: string } => part.type === 'text').map((part) => part.text).join('');
  return content === request.text || (textOnly !== undefined && content === textOnly);
}

/**
 * The input of the most recent user turn that failed, as that turn received it.
 * `rollbackCount` is the message count before the turn added its prompt;
 * `superseded` is true once a later turn has started, so rolling back to it
 * would erase that later turn: a retry then sends the input again without
 * rolling back.
 */
export interface FailedTurnInput {
  readonly turnId: string;
  readonly text: string;
  readonly content?: ContentPart[] | undefined;
  readonly options?: OrchestratorUserInputOptions | undefined;
  readonly rollbackCount: number;
  readonly superseded: boolean;
}

/** A queued input that never ran because its orchestrator was disposed first. */
export class QueuedInputUndeliveredError extends Error {
  constructor() {
    super('The session closed before this queued message was delivered; it was not answered. Send it again on a live session.');
    this.name = 'QueuedInputUndeliveredError';
  }
}

/** How a queued input that asked to await its own turn is settled. */
export interface QueuedInputSettlement {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Options for constructing an {@link Orchestrator}: the conversation, viewport
 * callbacks, tool registry, permission manager, system-prompt getter, hook
 * dispatcher, flag manager, render callback, runtime bus, and services
 * (agentManager, contractRunner, contractIntake).
 */
export interface OrchestratorOptions {
  /** Manages the conversation message history. */
  conversation: ConversationManager;
  /** Returns the current viewport height in rows/px for scrolling calculations. */
  getViewportHeight: () => number;
  /** Scrolls the UI to the given viewport height after a turn. */
  scrollToEnd: (vHeight: number) => void;
  /** Registry of all available tools. */
  toolRegistry: ToolRegistry;
  /** Manages tool-use permission grants and denials. */
  permissionManager: PermissionManager;
  /** Resolves the current system prompt before each request. Receives the operation's cancellation signal. Defaults to `() => ''`. */
  getSystemPrompt?: ((signal?: AbortSignal) => string | Promise<string>) | undefined;
  /** Optional hook dispatcher for lifecycle events. */
  hookDispatcher?: HookDispatcherLike | null | undefined;
  /** Optional capability-gate manager. */
  flagManager?: FeatureFlagManager | null | undefined;
  /** Optional render request callback, called after state changes requiring a redraw. */
  requestRender?: (() => void) | null | undefined;
  /** Optional runtime event bus for cross-system event propagation. */
  runtimeBus?: RuntimeEventBus | null | undefined;
  /**
   * Stable session id used in runtime events, hook events, idempotency keys,
   * plans, and reply correlation. Defaults to a generated private id.
   */
  sessionId?: string | undefined;
  /** Live surface identity after a saved session is resumed or forked. */
  resolveSessionId?: (() => string) | undefined;
  /**
   * Per-turn passive-injection budget override for the main session,
   * mirroring agents/orchestrator-runner.ts's `passiveKnowledgeInjectionBudgetTokens`.
   * Omitted uses the derived default (defaultTurnKnowledgeBudgetTokens). `0` is a hard
   * no-op, independent of the capability gate's own state.
   */
  passiveKnowledgeInjectionBudgetTokens?: number | undefined;
  /**
   * Per-turn passive-injection relevance-floor override for the main
   * session, mirroring agents/orchestrator-runner.ts's
   * `passiveKnowledgeInjectionRelevanceFloor`. Omitted uses DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR.
   */
  passiveKnowledgeInjectionRelevanceFloor?: number | undefined;
  /** Required runtime service dependencies. */
  services: {
    readonly agentManager: Pick<AgentManager, 'list' | 'spawn'> & Partial<Pick<AgentManager, 'join'>>;
    /** Null in a terminal program: it runs no contracts (its work runs on the daemon). */
    readonly contractRunner: Pick<ContractRunner, 'list'> | null;
    /** Takes the person's answer to an open contract question (createContractIntake); absent where no contracts run. */
    readonly contractIntake?: ContractIntake | undefined;
  };
}

/** The key of the one notice a failing set decision model is said with; withdrawn when it answers again. */
const DECISION_MODEL_FAILING_NOTICE = 'decision-model-failing';

/**
 * Orchestrator - Manages LLM turn lifecycle with full tool-use loop.
 * Supports multi-turn agent loops: call LLM -> execute tools -> send results -> repeat.
 */
export class Orchestrator {
  /**
   * What occupies this orchestrator, as one value; every busy question below is derived from it
   * (see turn-phase.ts). Replaced as a whole when a turn ends, so no part of it can outlive the turn.
   */
  private phase: TurnPhase = 'idle';
  /** Whether the thinking indicator is on: a running turn, or a hosted turn's indicator the product turns on and off. */
  public get isThinking(): boolean { return phaseIsThinking(this.phase); }
  public set isThinking(value: boolean) { this.phase = value ? phaseWithThinking(this.phase) : phaseWithoutThinking(this.phase); }
  public completionActivity: { readonly phase: 'checking' | 'waiting'; readonly startedAtMs: number } | null = null;
  public thinkingFrame = 0;
  public usage: OrchestratorUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  /** The contract question the turn being run answers, set from its input options. */
  private contractAnswer: string | undefined;
  /**
   * Input tokens from the most recent LLM response (incl. cache read/write),
   * current context-window usage; 0 before the first response.
   */
  public lastInputTokens = 0;
  /** Fresh input tokens from the most recent turn (excluding cache-read reuse where applicable). */
  public lastRequestInputTokens = 0;
  /** Approximate input tokens for the current streaming turn (from prior turn's response). */
  public streamingInputTokens = 0;
  /** Output tokens received so far in the current streaming turn (one per delta chunk). */
  public streamingOutputTokens = 0;
  public messageQueue: { id: string; queuedAt: number; text: string; content?: ContentPart[] | undefined; options?: OrchestratorUserInputOptions | undefined; nativeTurn?: NativeConversationTurnAdmission | undefined; settlement?: QueuedInputSettlement | undefined;
    /** The channel guest the message was sent by, taken when it was queued. */
    guest?: GuestCaller | undefined }[] = [];
  /**
   * Messages sent into the running turn (`steerRunningTurn`): the turn adds them to its conversation before its next
   * request to the model. One the turn had no next request for runs as the next turn (`requeueUntakenSteers`).
   */
  private turnSteers: { readonly text: string; readonly options?: OrchestratorUserInputOptions | undefined }[] = [];

  private animInterval: ReturnType<typeof setInterval> | null = null;
  private abortController: AbortController | null = null;
  /** When the current turn's abort was first asked for; TURN_CANCEL carries it so the cancel latency is measured. */
  private abortRequestedAt: number | undefined;
  private disposed = false;
  /** What this conversation was last told about the decision model (see tellDecisionModelUse). */
  private decisionModelTold: { readonly failingSince?: number } = {};
  /** Per-tool-call abort registry (per-call cancel; see orchestrator-live-turn.ts). */
  private readonly toolCallAborts = new ToolCallAbortRegistry();
  /** Monotonic id source for queued-message ids. */
  private queuedMessageSeq = 0;
  /** Where the most recent user turn's input arrived, so a background-work recovery turn runs under the same authority. */
  /** The request of each recent turn, by turn id: background work names the turn that started it. */
  private readonly turnRequests = new Map<string, TurnRequest>();
  private nativeConversationProjectId: string | undefined;
  private activeNativeConversationPermit: NativeConversationTurnPermit | undefined;
  private nativeAdmissionAbort: AbortController | null = null;
  private acpManager: AcpManager | null = null;
  /** Message count at the start of a turn, used to rollback on cancel. */
  private turnStartMessageCount = 0;
  /** Counts user turns started, so a failed turn knows whether a later one has run since. */
  private userTurnSeq = 0;
  /**
   * The most recent failed user turn. `clearsAfterSeq` is the last user turn
   * already queued behind it when it failed: a later turn than that one
   * completing means the person moved on, and the failed turn is no longer
   * offered to be sent again.
   */
  private lastFailedUserTurn: (Omit<FailedTurnInput, 'superseded'> & { readonly seq: number; readonly clearsAfterSeq: number }) | null = null;
  /** Whether a streaming block is currently active (for cleanup on abort). */
  private get isStreaming(): boolean { return phaseIsStreaming(this.phase); }
  /** Last token warning bracket (multiples of 10%) to avoid repeat warnings at same level. */
  private lastWarningBracket = 0;
  /** Whether auto-compaction is currently in progress (prevents re-entry). */
  private get isCompacting(): boolean { return phaseIsCompacting(this.phase); }
  /**
   * Pending context-window warning reported by the model/provider itself
   * (stop reason, see isContextOverflowSignal). While set, the next preflight
   * or post-turn maintenance pass compacts immediately regardless of locally
   * estimated usage; cleared when that compaction starts.
   */
  private modelContextWarning: import('./orchestrator-context-runtime.js').ModelContextWarning | null = null;

  /** Session ID for runtime and hook events. */
  private readonly sessionId: string;
  private readonly resolveSessionId: (() => string) | undefined;
  private get currentSessionId(): string { return this.resolveSessionId?.() ?? this.sessionId; }

  private ownedHelperModel: HelperModel | null = null;
  /**
   * The helper route for supporting work: a compaction's summary, a session
   * title, a resumed session's summary. The runtime's one instance when the
   * core services carry it, else one built on first use; either is wired to
   * the runtime bus, so each call's spend is recorded and the turn reports
   * helper usage. An unset helper route inherits the main model.
   */
  get helperModel(): HelperModel {
    return this.coreServices.helperModel ?? (this.ownedHelperModel ??= new HelperModel({
      configManager: requireConfigManager(this.coreServices),
      providerRegistry: requireProviderRegistry(this.coreServices),
      runtimeBus: this.runtimeBus,
      sessionId: () => this.currentSessionId,
    }));
  }

  /**
   * Submission key for the active turn: generated per runTurn, used as the
   * idempotency key of the turn-level dedup fence (a duplicate in-flight
   * runTurn with the same text is rejected), reset to null on completion.
   */
  public currentSubmissionKey: string | null = null;
  private readonly submissionOwner = new TurnSubmissionOwner();

  /** True when the turn failed (set in catch; read in finally to settle the submission claim complete or failed). */
  private _turnFailed = false;
  /** The running turn's facts for its failure row; null between turns. */
  private turnFailureFacts: TurnFailureFacts | null = null;
  /** The failover move in force for the running turn (providers/failover.ts), cleared when the turn ends. */
  private turnFailover: { readonly configuredRegistryKey: string; readonly servingRegistryKey: string } | null = null;
  private readonly turnFailoverListeners = new Set<(move: TurnFailoverMove) => void>();

  private readonly runtimeBus: RuntimeEventBus | null;
  private readonly agentManager: Pick<AgentManager, 'list' | 'spawn'> & Partial<Pick<AgentManager, 'join'>>;
  /** The session's contracts as the turn reads them: none where this program runs no contracts. */
  private readonly contractRunner: Pick<ContractRunner, 'list'>;
  private readonly contractIntake: ContractIntake | undefined;
  private coreServices: OrchestratorCoreServices = {};
  private readonly ownedSessionLineageTracker = new SessionLineageTracker();
  private readonly ownedIdempotencyStore = new IdempotencyStore();
  private readonly ownedCacheHitTracker = new CacheHitTracker();

  /**
   * Optional capability-gate manager: the `tool-result-reconciliation` flag is
   * consulted at each turn end (enabled = full reconciliation); null defaults
   * to enabled, matching the flag's default state (its settings key's schema default).
   */
  private flagManager: FeatureFlagManager | null = null;

  /** This session's compaction lifecycle owner (compaction-lifecycle-route.ts); dispose() releases it. */
  private compactionManager: CompactionManager | null;
  private compactionSessionId: string;
  /**
   * Tracks the last provider response's tool calls within the current turn
   * iteration so the reconciliation pass can detect unresolved calls when
   * the loop exits early.
   */
  private _pendingToolCalls: ToolCall[] = [];
  private readonly requestRender: () => void;
  private systemMessageRouter: LowPrioritySystemMessageSink | null = null;
  private readonly followUpRuntime: OrchestratorFollowUpRuntime;
  private readonly promptCacheWarmer: PromptCacheWarmer;

  private conversation: ConversationManager;
  private getViewportHeight: () => number;
  private scrollToEnd: (vHeight: number) => void;
  private toolRegistry: ToolRegistry;
  private permissionManager: PermissionManager;
  private getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>;
  private hookDispatcher: HookDispatcherLike | null;

  /**
   * Per-turn passive-injection state for the MAIN interactive session,
   * see core/orchestrator-turn-loop.ts for the retrieval/budget wiring that reads and
   * mutates these. `turnKnowledgeIdsAlreadySurfaced` has no spawn-time baseline (unlike
   * an AgentRecord's `knowledgeInjections`) so it starts empty and grows monotonically
   * for the life of this Orchestrator. `turnInjectionRing` backs the public
   * `getTurnInjections()` accessor.
   */
  private readonly turnKnowledgeIdsAlreadySurfaced = new Set<string>();
  private turnInjectionRing: TurnInjectionRecord[] = [];
  private turnKnowledgeSequence = 0;
  private readonly passiveKnowledgeInjectionBudgetTokens: number | undefined;
  private readonly passiveKnowledgeInjectionRelevanceFloor: number | undefined;

  /** Construct an Orchestrator using a named-options object ({@link OrchestratorOptions}). */
  constructor(options: OrchestratorOptions) {
    const {
      conversation,
      getViewportHeight,
      scrollToEnd,
      toolRegistry,
      permissionManager,
      getSystemPrompt = () => '',
      hookDispatcher = null,
      flagManager = null,
      requestRender = null,
      runtimeBus = null,
      sessionId,
      resolveSessionId,
      passiveKnowledgeInjectionBudgetTokens,
      passiveKnowledgeInjectionRelevanceFloor,
      services,
    } = options;
    this.passiveKnowledgeInjectionBudgetTokens = passiveKnowledgeInjectionBudgetTokens;
    this.passiveKnowledgeInjectionRelevanceFloor = passiveKnowledgeInjectionRelevanceFloor;
    this.sessionId = sessionId?.trim() || randomUUID();
    this.resolveSessionId = resolveSessionId;
    this.conversation = conversation;
    this.getViewportHeight = getViewportHeight;
    this.scrollToEnd = scrollToEnd;
    this.toolRegistry = toolRegistry;
    this.permissionManager = permissionManager;
    // Plan-mode standing instruction rides on the system prompt (told every turn + re-injected through compaction).
    // Every mode is announced in one line, as a sub-agent's prompt does, so the model knows what will prompt or be refused.
    this.getSystemPrompt = async (signal) => {
      const mode = this.permissionManager.getMode?.();
      const prompt = appendPlanModeInstruction(await resolveSystemPrompt(getSystemPrompt, signal), mode);
      return mode === undefined ? prompt : `${prompt.trimEnd()}\n\n${permissionModeLine(mode)}`;
    };
    this.hookDispatcher = hookDispatcher;
    this.flagManager = flagManager; this.requestRender = requestRender ?? (() => {});
    this.runtimeBus = runtimeBus;
    this.compactionSessionId = this.currentSessionId;
    this.compactionManager = createSessionCompactionManager(this.currentSessionId, runtimeBus, flagManager, () => this.coreServices.providerRegistry);
    // A program that runs no contracts reads none (its work runs on the daemon, read in Work).
    this.agentManager = services.agentManager; this.contractRunner = services.contractRunner ?? { list: () => [] }; this.contractIntake = services.contractIntake;
    this.followUpRuntime = new OrchestratorFollowUpRuntime({
      // Compaction is reported separately: the follow-up runtime waits on it as its own condition.
      getThinkingState: () => ({ isThinking: this.isThinking || this.isTurnInFlight, isCompacting: this.isCompacting }),
      getQueuedUserMessageCount: () => this.messageQueue.length,
      routeLowPriorityMessage: (message) => {
        if (this.systemMessageRouter) this.systemMessageRouter.low(message);
        else this.conversation.addNotice(message, { level: 'info', priority: 'low' });
      },
      resumeWork: (items, signal) => this.resumeBackgroundWork(items, signal),
    });
    this.promptCacheWarmer = new PromptCacheWarmer({
      getSettings: () => {
        const cfg = this.coreServices.configManager;
        const maxIdle = cfg?.get('provider.promptCacheWarming.maxIdleWindowMinutes');
        const interval = cfg?.get('provider.promptCacheWarming.intervalMinutes');
        return normalizePromptCacheWarmingSettings({
          enabled: cfg?.get('provider.promptCacheWarming.enabled') === true,
          ...(typeof maxIdle === 'number' ? { maxIdleWindowMinutes: maxIdle } : {}),
          ...(typeof interval === 'number' ? { intervalMinutes: interval } : {}),
        });
      },
      getSessionSpendUsd: () => {
        const registry = this.coreServices.providerRegistry;
        if (!registry) return 0;
        try {
          const current = registry.getCurrentModel();
          const pricing = registry.resolveModelPricing(current.id, current.provider);
          if (pricing.status !== 'priced') return 0;
          const { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok } = pricing.rates;
          return (
            (this.usage.input * inputPerMTok)
            + (this.usage.output * outputPerMTok)
            + (this.usage.cacheRead * (cacheReadPerMTok ?? inputPerMTok * 0.1))
            + (this.usage.cacheWrite * (cacheWritePerMTok ?? inputPerMTok * 1.25))
          ) / 1_000_000;
        } catch {
          return 0;
        }
      },
      getBudgetAlertUsd: () => {
        const val = this.coreServices.configManager?.get('behavior.budgetAlertUsd');
        return typeof val === 'number' && Number.isFinite(val) ? val : 0;
      },
      sendWarmPing: async (signal) => {
        const registry = this.coreServices.providerRegistry;
        if (!registry) return;
        const current = registry.getCurrentModel();
        const provider = registry.getForModel(current.registryKey, current.provider);
        const sysPrompt = await this.getSystemPrompt(signal);
        const configuredProfile = this.coreServices.configManager?.get('tools.profile') === 'codemode-first'
          ? 'codemode-first'
          : 'full';
        const tools = this.toolRegistry.getModelToolDefinitions(configuredProfile);
        const messages = this.conversation.getMessagesForLLM();
        if (messages.length === 0) return;
        await provider.chat({
          model: current.id,
          messages,
          ...(sysPrompt ? { systemPrompt: sysPrompt } : {}),
          ...(tools.length > 0 ? { tools } : {}),
          maxTokens: 1,
          signal,
        });
      },
    });
  }

  /** This session's CompactionManager, or null when composed without a runtime bus or capability gates. */
  public getCompactionManager(): CompactionManager | null {
    const sessionId = this.currentSessionId;
    if (this.compactionSessionId !== sessionId) {
      this.compactionManager?.dispose();
      this.compactionManager = createSessionCompactionManager(sessionId, this.runtimeBus, this.flagManager, () => this.coreServices.providerRegistry);
      this.compactionSessionId = sessionId;
    }
    return this.compactionManager;
  }

  public setCoreServices(services: OrchestratorCoreServices): void {
    this.coreServices = {
      ...this.coreServices,
      ...services,
    };
    // Bind this orchestrator as the daemon's live-turn control target so remote
    // surfaces can cancel one in-flight tool call and manage the queued-message
    // list over the operator wire. dispose() unbinds.
    this.coreServices.sessionLiveTurnControls?.bind(this);
  }

  /**
   * Attach ACP lifecycle ownership; expose legacy delegation only without the agent tool.
   * Call this after construction, before the first turn.
   */
  public registerDelegateTool(manager: AcpManager): void {
    this.acpManager = manager;
    if (this.toolRegistry.has('agent')) {
      this.toolRegistry.unregister('delegate');
      return;
    }

    this.toolRegistry.register({
      definition: {
        name: 'delegate',
        description:
          'Delegate a task to a subagent child process via ACP. ' +
          'The subagent runs autonomously and reports results when complete. ' +
          'Returns the subagent ID immediately; results are delivered via subagent events.',
        parameters: {
          type: 'object',
          required: ['description', 'context', 'tools'],
          properties: {
            description: {
              type: 'string',
              description: 'Clear description of the task for the subagent to complete.',
            },
            context: {
              type: 'string',
              description: 'Additional context, constraints, or background information.',
            },
            tools: {
              type: 'array',
              items: { type: 'string' },
              description: 'Tool names the subagent is allowed to use.',
            },
            model: {
              type: 'string',
              description: 'Optional model override (e.g. "claude-sonnet-4-5").',
            },
            provider: {
              type: 'string',
              description: 'Optional provider override (e.g. "anthropic").',
            },
          },
        },
      },
      execute: async (args, options): Promise<{ success: boolean; output: string }> => {
        if (isNativeConversationTurn() && !isClassicOperation()) return { success: false, output: NATIVE_TURN_EXECUTION_REFUSAL };
        if (this.toolRegistry.has('agent')) return { success: false, output: 'Not run: this host has the agent tool; start agents with it (mode=spawn or batch-spawn).' };
        if (!this.acpManager) {
          return { success: false, output: 'ACP manager not initialized' };
        }
        const configManager = requireConfigManager(this.coreServices);
        const workingDirectory = configManager.getWorkingDirectory();
        if (!workingDirectory) {
          return { success: false, output: 'ACP manager requires an explicit working directory.' };
        }

        const source = readDelegationRequest();
        if (!source?.request.trim()) return { success: false, output: 'ACP delegation requires the original request captured by the active turn. A model-supplied task is insufficient.' };
        const acp = this.acpManager, session = this.currentSessionId;
        const assertCurrent = () => {
          options?.signal?.throwIfAborted(); source.signal?.throwIfAborted(); source.assertCurrent?.();
          if (this.disposed || this.acpManager !== acp || this.currentSessionId !== session || this.toolRegistry.has('agent')
            || readDelegationRequest() !== source || requireConfigManager(this.coreServices) !== configManager
            || configManager.getWorkingDirectory() !== workingDirectory) throw new Error('ACP delegation source changed');
        };

        const task: SubagentTask = {
          description: String(args.description ?? ''),
          context: String(args.context ?? ''),
          tools: Array.isArray(args.tools) ? args.tools.map(String) : [],
          workingDirectory,
          model: args.model ? String(args.model) : undefined,
          provider: args.provider ? String(args.provider) : undefined,
          // The subagent's progress events carry the session that delegated it.
          sessionId: session,
        };

        assertCurrent();
        // The same rule as the agent tool: what the owner said in this conversation decides.
        const verdict = await decideDelegation(this, { sessionId: session, ownerMessages: source.ownerMessages, tasks: [task.description] },
          { signal: options?.signal ?? source.signal, assertCurrent });
        assertCurrent();
        if (!verdict.start) return { success: false, output: verdict.refusal.reason };
        const id = await acp.spawn(task);
        return {
          success: true,
          output: `Subagent spawned with ID: ${id}. Task: "${task.description}". The subagent is running in the background.`,
        };
      },
    });
  }

  public getSpinner(): string {
    return THINKING_SPINNER_FRAMES[this.thinkingFrame % THINKING_SPINNER_FRAMES.length]!;
  }

  /**
   * Bounded ring of per-turn passive-injection honesty records for the
   * MAIN interactive session, the main-session counterpart to `AgentRecord.turnInjections`
   * on the agent path. There is no AgentRecord for the primary conversation, so this is the exact
   * accessor a `/recall`-style renderer should read as the main-session default when no
   * agent id is given. See agents/turn-knowledge-injection.ts for the record shape and
   * recordTurnInjection for the ring-eviction policy (same bounded size as the agent path).
   */
  public getTurnInjections(): readonly TurnInjectionRecord[] {
    return this.turnInjectionRing;
  }

  public setSystemMessageRouter(router: LowPrioritySystemMessageSink | null): void {
    this.systemMessageRouter = router;
  }

  public enqueueConversationFollowUp(item: ConversationFollowUpItem): void {
    // The live coordinator already observes the typed event and waits for its
    // own delegates. Do not schedule a second reply after its checked final.
    // Deliberately only execution ownership, not isThinking/isCompacting: the follow-up runtime
    // holds its own flush while those are set, so the item is kept rather than dropped.
    if (this.isTurnInFlight) return;
    this.followUpRuntime.enqueue(item);
  }

  private async resumeBackgroundWork(items: readonly ConversationFollowUpItem[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.disposed) return;
    // Work is recovered against the request of the turn that started it, never
    // against whatever user message happens to be the latest. That request must
    // still be in the conversation (not rewound or compacted away); work no turn
    // of this conversation started is reported and not rerun.
    // A batch holds the work of one turn (orchestrator-follow-up-runtime.ts takeBatch).
    const turnId = items[0]?.turnId;
    const request = turnId === undefined ? undefined : this.turnRequests.get(turnId);
    // The model reads the outcomes with the recovery turn below, whose answer reports them to the
    // person; when nothing is continued, the person is told what the work was in its own summaries.
    const outcomes = '[Background work evidence] ' + JSON.stringify(items.map(({ turnId: _turn, ...item }) => item));
    const what = items.map((item) => item.summary.replace(/[.\s]+$/, '')).join('; ');
    const present = request !== undefined && this.conversation.getMessageSnapshot().some((message) => message.role === 'user'
      && !message.cancelled && sameRequestContent(message.content, request));
    if (!present) {
      this.conversation.addNotice(turnId === undefined
        ? `[Background work] ${what}. This work was not started by a request in this conversation, so nothing was run again for it.`
        : `[Background work] ${what}. The request that started this work is no longer in the conversation (it was rewound, compacted or never here), so nothing was run again for it. Ask again if the work is still wanted.`,
      { level: 'info', kind: 'operational' });
      this.requestRender();
      return;
    }
    // Native execution still requires its owning host's live permit; a background
    // notice can never manufacture a fresh native grant.
    if (this.nativeConversationProjectId) {
      this.conversation.addNotice(`[Background work] ${what}. This work was not continued automatically: this conversation's turns run only on its host's permit. Send the request again from the host to continue it.`,
        { level: 'info', kind: 'operational' });
      this.requestRender();
      return;
    }
    const evidence = outcomes
      + '\nReconcile these outcomes with the original request. Recover unfinished authorized work using tools and deliver all requested output. An internal failure does not cancel the request.';
    // The recovery turn continues that request, under that request's own input surface and authority.
    try { await this.runScopedTurn(request.text, request.content, request.origin ? { origin: request.origin, ...(request.ownerRequest ? { ownerRequest: true } : {}) } : (request.ownerRequest ? { ownerRequest: true } : undefined), undefined, evidence, request.guest); }
    finally {
      // Retire the background batch before the queued user's startThinking()
      // cancels pending background work; otherwise it requeues this finished batch.
      if (this.messageQueue.length) setImmediate(() => {
        void this.drainMessageQueue().catch(error => logger.warn('Queued turn failed after background recovery', { error: summarizeError(error) }));
      });
    }
  }

  /**
   * Cancel ONE in-flight tool call by its callId, leaving the turn and any
   * other running calls untouched: the cancelled call settles as a structured
   * "cancelled by user" result the model adapts to in the same turn.
   */
  public cancelToolCall(callId: string): boolean {
    return this.toolCallAborts.cancel(callId);
  }

  /** The callIds of tool calls currently in flight (cancellable via cancelToolCall). */
  public listRunningToolCalls(): readonly string[] {
    return this.toolCallAborts.list();
  }

  /** The pending (undelivered, still editable) mid-turn messages, in delivery order. */
  public listQueuedMessages(): ReadonlyArray<{ id: string; queuedAt: number; text: string }> {
    return listQueuedMessages(this.messageQueue);
  }

  /** Replace a still-queued message's text; false once delivered (immutable). */
  public editQueuedMessage(id: string, text: string): boolean {
    if (this.messageQueue.some(message => message.id === id && message.nativeTurn)) return false;
    const edited = editQueuedMessage(this.messageQueue, id, text);
    if (edited) {
      this.emitQueueChange('edited', id);
      this.requestRender();
    }
    return edited;
  }

  /** Remove a still-queued message before delivery; false once delivered. */
  public deleteQueuedMessage(id: string): boolean {
    const queued = this.messageQueue.find(message => message.id === id);
    const deleted = deleteQueuedMessage(this.messageQueue, id);
    if (deleted && queued?.nativeTurn) settleNativeConversationTurn(queued.nativeTurn);
    // The owner removed it on purpose: its submitter's wait is over, not failed.
    if (deleted) queued?.settlement?.resolve();
    if (deleted) {
      this.emitQueueChange('deleted', id);
      this.requestRender();
    }
    return deleted;
  }

  /** Broadcast a pending-queue mutation as a runtime.session event (wire-honest). */
  private emitQueueChange(action: 'enqueued' | 'edited' | 'deleted' | 'delivered', messageId: string): void {
    if (!this.runtimeBus) return;
    emitQueuedMessagesChanged(this.runtimeBus, createEmitterContext(this.currentSessionId, 'queue'), {
      sessionId: this.currentSessionId, action, messageId, pendingCount: this.messageQueue.length,
    });
  }

  private readonly turnCancellation = new TurnCancellationFence();
  private turnHookOwner: TurnHookOwner | null = null;

  /** Compare and request cancellation synchronously; terminal events establish settlement. */
  public cancelTurn(expectedTurnId: string): TurnCancellationResult {
    return this.turnCancellation.cancel(expectedTurnId);
  }

  /** Abort the current in-flight LLM request, if any. */
  public abort(): void {
    if (this.abortController && !this.abortController.signal.aborted) this.abortRequestedAt = Date.now();
    this.nativeAdmissionAbort?.abort();
    this.abortController?.abort();
    this.followUpRuntime?.cancel();
    // A whole-turn abort also cancels every in-flight tool call, so cooperative
    // tools (exec children, fetches) stop instead of running to completion.
    // (Optional-chained: bare-prototype test fixtures skip field initializers.)
    this.toolCallAborts?.abortAll();
    // Clear the thinking-animation interval immediately on abort so the Node
    // event loop is not kept alive by a leaked timer. stopThinking() also
    // clears this in the finally block, but abort() can be called from
    // outside the turn loop (e.g. user keypress during startup) where
    // stopThinking() may never be reached.
    if (this.animInterval !== null) {
      clearInterval(this.animInterval);
      this.animInterval = null;
    }
    this.isThinking = false;
  }

  /**
   * Dispose long-lived runtime attachments owned by this orchestrator.
   *
   * Safe to call multiple times. Intended for process shutdown and tests that
   * construct transient orchestrators against a shared RuntimeEventBus.
   */
  public dispose(): void {
    this.disposed = true;
    this.submissionOwner.clear();
    this.coreServices.sessionLiveTurnControls?.unbind(this);
    this.abort();
    // Settle each queued entry once: a second dispose finds an empty queue, and a
    // disposed orchestrator no longer reports itself busy.
    for (const queued of this.messageQueue.splice(0)) {
      if (queued.nativeTurn) failNativeConversationTurn(queued.nativeTurn, false);
      queued.settlement?.reject(new QueuedInputUndeliveredError());
    }
    if (this.animInterval) {
      clearInterval(this.animInterval);
      this.animInterval = null;
    }
    this.isThinking = false;
    this.phase = phaseWithStreaming(this.phase, false);
    this.streamingInputTokens = 0;
    this.streamingOutputTokens = 0;
    this.followUpRuntime.dispose();
    this.promptCacheWarmer.dispose();
    this.compactionManager?.dispose();
  }

  /**
   * handleUserInput - Entry point for a user-submitted message.
   * Queues if already thinking, otherwise kicks off the LLM turn.
   * @param text - Plain text representation (for display and queuing).
   * @param content - Optional ContentPart[] for multimodal messages.
   * @param options - Optional origin metadata for external surfaces.
   */
  /**
   * The failover in force for the running turn: the model it started on and
   * the one answering now, or null. A display reads it each frame to name the
   * model that answers; it is cleared when the turn ends.
   */
  public turnFailoverInForce(): { readonly configuredRegistryKey: string; readonly servingRegistryKey: string } | null {
    return this.turnFailover;
  }

  /** Told of each failover move inside a turn, after the engine's [Failover] line. Returns the unsubscribe. */
  public onTurnFailover(listener: (move: TurnFailoverMove) => void): () => void {
    this.turnFailoverListeners.add(listener);
    return () => { this.turnFailoverListeners.delete(listener); };
  }

  public async handleUserInput(
    text: string,
    content?: ContentPart[],
    options?: OrchestratorUserInputOptions | undefined,
  ): Promise<void> {
    // Read now: a queued message runs later, inside whatever turn drains the queue.
    const callerGuest = guestCaller();
    // Authenticate and detach before any queue, transcript, or event mutation.
    if (options?.nativeConversationTurnPermit) {
      if (!this.nativeConversationProjectId) throw new NativeConversationTurnAdmissionError('identity_mismatch');
      validateNativeConversationTurn(options.nativeConversationTurnPermit, text, content, this.nativeConversationProjectId);
      if (options.requireImmediateNativeTurn && (this.disposed || this.isTurnOccupied)) {
        throw new NativeConversationTurnAdmissionError('recovery_required');
      }
    }
    if (this.disposed) return;
    if (!text.trim() && !content?.length) return;
    const nativeTurn = options?.nativeConversationTurnPermit
      ? admitNativeConversationTurn(options.nativeConversationTurnPermit, text, content, this.nativeConversationProjectId) : undefined;
    if (nativeTurn === null) return;
    options = options ? Object.freeze({ ...options, ...(options.origin ? { origin: Object.freeze({ ...options.origin }) } : {}) }) : undefined;
    if (nativeTurn && content && options?.nativeConversationTurnPermit) content = nativeTurnContent(options.nativeConversationTurnPermit, text, content);

    if (this.isTurnOccupied) {
      this.queuedMessageSeq += 1;
      const id = `qm-${this.queuedMessageSeq}`;
      let settled: Promise<void> | undefined, settlement: QueuedInputSettlement | undefined;
      if (options?.awaitQueuedTurn) settled = new Promise<void>((resolve, reject) => { settlement = { resolve, reject }; });
      this.messageQueue.push({ id, queuedAt: Date.now(), text, content, options, nativeTurn, settlement, ...(callerGuest ? { guest: callerGuest } : {}) });
      this.emitQueueChange('enqueued', id);
      this.requestRender();
      return settled;
    }

    // Set the original task on the first user message (idempotent, subsequent calls are no-ops)
    getSessionLineageTracker(this.coreServices, this.ownedSessionLineageTracker).setOriginalTask(text);

    // Run this turn, then any messages queued while it was occupied.
    try { await this.runScopedTurn(text, content, options, nativeTurn, undefined, callerGuest); }
    finally {
      if (options?.requireImmediateNativeTurn && nativeTurn) {
        // The native owner joins only this input. Other queued turns have their
        // own lifetime and must not become this dispatch's completion/cancel target.
        void this.drainMessageQueue().catch(error => logger.warn('Queued turn failed after native delivery', { error: summarizeError(error) }));
      } else await this.drainMessageQueue();
    }
  }

  /** The most recent failed user turn's own input and rollback point, or null when none failed. */
  public failedTurnInput(): FailedTurnInput | null {
    const failed = this.lastFailedUserTurn;
    if (!failed) return null;
    const { seq, clearsAfterSeq: _clearsAfterSeq, ...input } = failed;
    return { ...input, superseded: seq !== this.userTurnSeq };
  }

  /** Forget the failed turn once it has been sent again (or the person moved on). */
  public clearFailedTurnInput(turnId: string): void {
    if (this.lastFailedUserTurn?.turnId === turnId) this.lastFailedUserTurn = null;
  }

  /** A native owner may cancel only its exact active, nonserialized permit. */
  public cancelNativeConversationTurn(permit: NativeConversationTurnPermit): boolean {
    if (this.activeNativeConversationPermit !== permit) return false;
    this.abort(); return true;
  }

  /** Provider failover may preserve this exact binding only before effects. */
  public canRetryNativeConversationTurn(permit: NativeConversationTurnPermit): boolean {
    return readNativeConversationTurnStatus(permit) === 'retryable';
  }

  /** Product composition calls this from its authenticated native host selection. */
  public bindNativeConversationProject(projectId: string): void {
    if (!projectId.trim() || projectId.length > 200 || (this.nativeConversationProjectId !== projectId
      && (this.activeNativeConversationPermit !== undefined || this.messageQueue.some(message => message.nativeTurn)))) {
      throw new NativeConversationTurnAdmissionError('identity_mismatch');
    }
    this.nativeConversationProjectId = projectId;
  }

  /**
   * Put a message into the turn running now: it is added to the conversation before the turn's next request to the
   * model (after the tool calls running finish or are stopped). False when no turn runs, and the caller starts one
   * with it instead (`handleUserInput`). A turn that makes no further request leaves it to run as the next turn.
   */
  public steerRunningTurn(text: string, options?: OrchestratorUserInputOptions | undefined): boolean {
    if (this.disposed || !text.trim() || !this.isTurnInFlight) return false;
    this.turnSteers.push({ text, ...(options ? { options } : {}) });
    this.requestRender();
    return true;
  }

  /** The messages sent into the running turn since its last request, for the turn loop to add before its next one. */
  private takeTurnSteers(): readonly string[] {
    return this.turnSteers.splice(0).map((steer) => steer.text);
  }

  /** A message sent into a turn that ended before its next request runs as the next turn, ahead of the queue. */
  private requeueUntakenSteers(): void {
    if (this.isTurnInFlight) return;
    for (const steer of this.turnSteers.splice(0).reverse()) {
      this.queuedMessageSeq += 1;
      const id = `qm-${this.queuedMessageSeq}`;
      this.messageQueue.unshift({ id, queuedAt: Date.now(), text: steer.text, options: steer.options });
      this.emitQueueChange('enqueued', id);
    }
  }

  /**
   * Drain queued user messages sequentially while nothing occupies a turn.
   * Compaction only ever runs inside a turn, so the turn that owns it drains
   * the queue when it ends.
   */
  private async drainMessageQueue(): Promise<void> {
    let failure: unknown;
    this.requeueUntakenSteers();
    while (!this.disposed && this.messageQueue.length > 0 && !this.isTurnOccupied) {
      const next = this.messageQueue.shift()!;
      this.emitQueueChange('delivered', next.id);
      try {
        await this.runScopedTurn(next.text, next.content, next.options, next.nativeTurn, undefined, next.guest);
        next.settlement?.resolve();
      } catch (error) {
        next.settlement?.reject(error);
        failure ??= error;
      }
      this.requeueUntakenSteers();
    }
    this.followUpRuntime.scheduleFlush();
    if (failure !== undefined) throw failure;
  }

  /**
   * Single funnel for the compaction state. Compaction runs inside a turn,
   * whose own end drains the queue; the true->false drain here only matters if
   * compaction ever settles with no turn occupying the orchestrator.
   */
  private setCompacting(value: boolean): void {
    const wasCompacting = this.isCompacting;
    this.phase = phaseWithCompacting(this.phase, value);
    // Compaction was just cleared (wasCompacting && !value), so this is the same question as isTurnOccupied.
    if (wasCompacting && !value && !this.isTurnOccupied && this.messageQueue.length > 0) {
      void this.drainMessageQueue().catch((err) => logger.error('Orchestrator: queued message drain after compaction failed', {
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  /** Actual execution ownership, including cancellation and hook drainage. */
  public get isTurnInFlight(): boolean { return phaseIsInFlight(this.phase); }
  /**
   * True whenever a turn occupies this orchestrator: native admission,
   * thinking, streaming, tools, post-turn maintenance, hook drain and
   * cancellation. `isThinking` alone goes false on abort while the turn is
   * still settling; input sent then is queued, not started.
   */
  public get isTurnActive(): boolean { return this.isTurnOccupied; }
  /** Session replacement must wait for admission, streaming, compaction and queued input. */
  public get isBusy(): boolean { return this.isTurnOccupied || this.messageQueue.length > 0; }
  /** The one "a new turn cannot start now" question: execution owned, thinking, or compacting. Queued input is not part of it. */
  private get isTurnOccupied(): boolean { return phaseIsOccupied(this.phase); }

  private startThinking(estimatedInputTokens?: number, resume = false): void {
    if (!resume) this.followUpRuntime.cancel(true);
    this.isThinking = true;
    this.completionActivity = null;
    this.thinkingFrame = 0; // Reset each turn so gradient starts clean and frame never grows unbounded
    this.streamingInputTokens = estimatedInputTokens ?? this.lastRequestInputTokens;
    this.streamingOutputTokens = 0;
    this.abortController = new AbortController();
    this.abortRequestedAt = undefined;
    // animInterval is always (re)started on every think call to reset the frame
    // counter and ensure a fresh animation cycle, even if already running.
    if (this.animInterval) clearInterval(this.animInterval);
    // 250ms (4 Hz) keeps spinner animation smooth without burning CPU on full-screen redraws.
    this.animInterval = setInterval(() => {
      this.thinkingFrame++;
      this.requestRender();
    }, 250);
    // unref() prevents this timer from holding the event loop open after the
    // process has otherwise completed all work. The cast is required
    // because the TypeScript setInterval return type does not expose unref();
    // Bun and Node.js both implement it on their timer handle objects.
    (this.animInterval as unknown as { unref?: () => void }).unref?.();
    this.requestRender();
  }

  private stopThinking(): void {
    if (this.animInterval) clearInterval(this.animInterval);
    this.animInterval = null;
    this.abortController = null;
    this.isThinking = false;
    this.completionActivity = null;
    this.streamingInputTokens = 0;
    this.streamingOutputTokens = 0;
    this.scrollToEnd(this.getViewportHeight());
    this.requestRender();
  }

  /**
   * Run one turn inside its own turn record (security/turn-boundary.ts): its
   * id, session, input surface and origin, the request it answers and, when the
   * owner or an authenticated operator sent it, the same text as the owner's.
   * Tools read the turn from there, so a message queued behind it, or another
   * session's turn in the same process, can never change what this turn sees.
   */
  private runScopedTurn(
    text: string,
    content: ContentPart[] | undefined,
    options: OrchestratorUserInputOptions | undefined,
    nativeTurn?: NativeConversationTurnAdmission,
    resume?: string,
    guest?: GuestCaller,
  ): Promise<void> {
    const turnId = randomUUID();
    const origin = options?.origin;
    // A guest's message is never the owner's request, whatever its origin says.
    const ownerRequest = guest === undefined && (options?.ownerRequest === true || inputOriginIsOwnerDirect(origin));
    // A recovery turn continues the same request, so work it starts is recovered against that request too.
    this.turnRequests.set(turnId, Object.freeze({ text, ...(content ? { content } : {}), origin, ownerRequest, ...(guest ? { guest } : {}) }));
    while (this.turnRequests.size > MAX_TURN_REQUESTS) this.turnRequests.delete(this.turnRequests.keys().next().value!);
    // The conversation this turn is a turn of: what it reads stays read for its later turns (security/conversation-exposure.ts).
    return withConversation(this.currentSessionId ? `conversation:${this.currentSessionId}` : undefined, () => withTurn({
      turnId,
      sessionId: this.currentSessionId || null,
      // A guest's turn keeps the guest and the channel it came in on (the gate reads both).
      surface: guest ? guest.surface : turnSurfaceOf(origin),
      ...(guest ? { actor: guest.actor } : {}),
      origin,
      // The owner gave this input in person (their keyboard, input marked owner-direct): what makes a turn with no surface theirs.
      ...(ownerRequest ? { ownerInput: true as const } : {}),
      requestText: text,
      ownerRequestText: ownerRequest ? text : null,
      // A turn of this conversation runs as no agent; an agent's own loop sets its id.
      callerAgentId: currentTurn()?.callerAgentId ?? null,
      ownerSessionId: this.currentSessionId || null,
    }, () => {
      // Words someone other than the owner wrote (a channel message, a guest's, a device's or member's input, a message
      // an outside caller put into a session) are put into this conversation now: it has read outside text from this
      // moment, the same mark a fetched page sets, so its later turns, the owner's included, are decided with that fact.
      const party = turnInputParty();
      if (party.party === 'other' && text.trim() !== '') noteExposure('channel-message', party.who);
      return this.runTurn(text, content, options, nativeTurn, resume, turnId);
    }));
  }

  private async runTurn(
    text: string,
    content?: ContentPart[],
    options?: OrchestratorUserInputOptions | undefined,
    nativeTurn?: NativeConversationTurnAdmission,
    resume?: string,
    turnId: string = randomUUID(),
  ): Promise<void> {
    // Ordinary owner input begins a new exposure window even if configuration
    // cannot be read. Native deliveries acquire this boundary only after their
    // retained permit has been validated; recovery continues the existing turn.
    if (!nativeTurn && !resume) startTurnForOwnerInput(options?.origin);
    const execute = async () => {
      try {
        if (nativeTurn) {
          validateNativeConversationTurn(nativeTurn.permit, text, content, this.nativeConversationProjectId);
          startNativeConversationTurn(nativeTurn);
          this.phase = 'admitting';
          this.activeNativeConversationPermit = nativeTurn.permit;
          const admissionAbort = new AbortController();
          this.nativeAdmissionAbort = admissionAbort;
          await revalidateNativeConversationTurnPermit(nativeTurn.permit);
          admissionAbort.signal.throwIfAborted();
          if (this.disposed) throw new NativeConversationTurnAdmissionError('recovery_required');
          const classic = nativeTurn.source.sourceRef.classic;
          if (classic?.policy === 'Hybrid' && classic.reason === 'unavailable') inheritClassicDecisionFallback();
        }
        await this.runTurnBody(text, content, options, nativeTurn, resume, turnId);
      }
      catch (error) { if (nativeTurn) failNativeConversationTurn(nativeTurn, false); throw error; }
      finally {
        if (nativeTurn) {
          settleNativeConversationTurn(nativeTurn);
          this.activeNativeConversationPermit = undefined; this.nativeAdmissionAbort = null;
          // The permit was the last thing holding a finished turn's execution;
          // follow-ups queued behind it flush now.
          if (this.phase === 'admitting' || this.phase === 'settling') this.phase = 'idle';
          this.followUpRuntime.scheduleFlush();
        }
      }
    };
    try {
      this.promptCacheWarmer.pause();
      await withDecisionModelPolicy(() => requireConfigManager(this.coreServices).get('judgment.policy'), async () => {
        if (nativeTurn) await withNativeConversationTurn(nativeTurn.permit, execute);
        else await withoutNativeConversationTurn(execute);
      });
    } finally {
      this.tellDecisionModelUse();
      this.promptCacheWarmer.touch();
    }
  }

  /**
   * A set decision model that fails is said once per outage, in one sentence
   * naming it, what failed and the next step; the notice is withdrawn when the
   * model answers again. With none set, or the owner's choice of none, nothing
   * is said: every decision takes its fallback.
   */
  private tellDecisionModelUse(): void {
    const use = decisionModelUse();
    const told = this.decisionModelTold;
    if (use.failure !== undefined) {
      if (told.failingSince === use.failure.since) return;
      this.decisionModelTold = { failingSince: use.failure.since };
      // While it fails, the status bar's mode segment also says jev-decides asks the owner.
      this.conversation.addNotice(`[Decision model] ${use.line}`, { level: 'error', kind: 'operational', key: DECISION_MODEL_FAILING_NOTICE });
    } else if (told.failingSince !== undefined) {
      this.decisionModelTold = {};
      // It answers again: the failure is over, so its notice is taken back.
      this.conversation.withdrawNotice(DECISION_MODEL_FAILING_NOTICE);
    } else return;
    this.requestRender();
  }

  private async runTurnBody(
    text: string,
    content: ContentPart[] | undefined,
    options: OrchestratorUserInputOptions | undefined,
    nativeTurn: NativeConversationTurnAdmission | undefined,
    resume: string | undefined,
    scopedTurnId: string,
  ): Promise<void> {
    // Where "this turn" acquires a beginning: an owner-started turn ends the
    // previous untrusted-content window, a channel- or schedule-started one
    // deliberately does not. Here rather than in handleUserInput so a message
    // queued mid-thinking gets its own turn, and ahead of the config and
    // provider lookups because a turn the owner started is the owner's whether or not
    // this runtime can resolve a model for it, a boundary that depends on
    // unrelated resolution succeeding silently stops moving when it fails.
    // Reasoning and classification: security/turn-boundary.ts.
    if (nativeTurn && !resume) startTurnForOwnerInput(options?.origin);

    const turnStartTime = Date.now();
    const userTurnSeq = resume ? undefined : ++this.userTurnSeq;
    const rollbackCount = this.conversation.getMessageCount();
    const configManager = requireConfigManager(this.coreServices);
    const providerRegistry = requireProviderRegistry(this.coreServices);

    // --- Phase 1: Preflight, idempotency, event emission, plan injection ---
    const preflight = this.runTurnPreflight(text, content, options, !!resume, scopedTurnId);
    if (!preflight) return; // duplicate in-flight turn was rejected and reported
    const { submissionKey, submissionClaim, turnId } = preflight;
    const hookOwner = this.turnHookOwner!;
    this.watchTurnFailureFacts(turnId);
    // `answered`: the checked final answer is in the transcript and its
    // completion is registered. From then on the turn's outcome is that
    // answer; an abort stops only the maintenance that follows it.
    const terminal: { publish?: () => void; answered?: boolean } = {};
    // The request and the replies this turn appends name the request it was submitted as.
    const correlationId = options?.origin?.metadata?.['correlationId'];
    this.conversation.setTurnCorrelation(typeof correlationId === 'string' && correlationId ? correlationId : undefined);

    // Transcript preparation shares the same cancellation and cleanup as streaming.
    try {
      const signal = this.abortController?.signal;
      // Hooks may run external commands. A later provider error cannot prove
      // replay safe once that extensibility boundary has been entered.
      if (nativeTurn && this.hookDispatcher) markNativeConversationTurnEffectsPossible();
      if (!resume) await prepareConversationForTurn(
        this.conversation, providerRegistry, text, content, this.currentSessionId, this.coreServices.planManager ?? null,
        { ...(signal ? { signal } : {}), onMessageAdded: () => { this.turnStartMessageCount = this.conversation.getMessageCount(); } },
      );
      signal?.throwIfAborted();
      this.turnStartMessageCount = this.conversation.getMessageCount();
      // A model that cannot be asked refuses the turn before any request (the prompt stays as sent).
      const refusal = this.readinessRefusal(providerRegistry);
      if (refusal) throw new TurnNotReadyError(refusal);
      // A model whose price moved away from free since it was chosen is put to the owner before the first send to it.
      await this.confirmPriceChange(providerRegistry, signal);
      signal?.throwIfAborted();
      this.scrollToEnd(this.getViewportHeight());
      this.streamingInputTokens = estimateFreshTurnInputTokens(this.lastInputTokens, estimateConversationTokens(this.conversation.getMessagesForLLM()), text, content);
      this.contractAnswer = options?.answersContractQuestion;
      await this.runTurnStream(text, content, turnId, configManager, providerRegistry,
        (publish) => { terminal.publish = publish; }, () => { terminal.answered = true; }, resume);

      if (!terminal.answered) signal?.throwIfAborted();
      // What the stream left is settled output, an answer or a failure note. A
      // cancel during maintenance must not roll it back, nor roll back by a
      // position that maintenance compaction may have reordered.
      this.turnStartMessageCount = this.conversation.getMessageCount();
      // --- Phase 3: Post-turn reconciliation ---
      if (nativeTurn && this._turnFailed) failNativeConversationTurn(nativeTurn, false);
      markNativeConversationTurnEffectsPossible();
      try {
        await this.runTurnReconcile(turnId, configManager, providerRegistry);
      } catch (error) {
        if (!terminal.answered || !signal?.aborted) throw error;
      }
      await hookOwner.closeAndDrain();
      if (!terminal.answered) signal?.throwIfAborted();
      this.turnCancellation.end(turnId);
      terminal.publish?.();
    } catch (err: unknown) {
      this._turnFailed = true;
      // Recorded before TURN_ERROR is published, so a retry offered on that event
      // sends this turn's own input, never a prompt queued behind it.
      if (userTurnSeq !== undefined) {
        this.lastFailedUserTurn = Object.freeze({ turnId, text, rollbackCount, seq: userTurnSeq, clearsAfterSeq: userTurnSeq + this.messageQueue.length,
          ...(content ? { content } : {}), ...(options ? { options } : {}) });
      }
      await hookOwner.closeAndDrain();
      // Set before TURN_ERROR so a failover observer of that event reads this fence.
      if (nativeTurn) failNativeConversationTurn(nativeTurn, err instanceof ProviderError && !this.abortController?.signal.aborted && nativeConversationTurnCanRetry());
      await this.handleTurnError(err, turnId, providerRegistry);
    } finally {
      this.conversation.setTurnCorrelation(undefined);
      this.turnHookOwner = null;
      this.turnFailureFacts?.stop();
      this.turnFailureFacts = null;
      // A user turn sent after the failure completed: the failed prompt is no longer offered again.
      const failed = this.lastFailedUserTurn;
      if (failed && userTurnSeq !== undefined && !this._turnFailed && userTurnSeq > failed.clearsAfterSeq) this.lastFailedUserTurn = null;
      this.finalizeTurn(turnStartTime, submissionKey, submissionClaim, turnId, configManager);
    }
  }

  /** Phase 1: Idempotency fence, event emission, adaptive planner, plan injection, thinking start.
   *  Returns null when the turn is a duplicate in-flight submission that should not execute. */
  private runTurnPreflight(
    text: string,
    content: ContentPart[] | undefined,
    options: OrchestratorUserInputOptions | undefined,
    resume: boolean,
    turnId: string,
  ): { submissionKey: string; submissionClaim: IdempotencyClaim | undefined; turnId: string } | null {
    const idempotencyStore = getIdempotencyStore(this.coreServices, this.ownedIdempotencyStore);
    const submissionKey = this.submissionOwner.keyFor({
      sessionId: this.currentSessionId,
      position: this.conversation.getMessageCount(), text, content,
    }, !!options?.nativeConversationTurnPermit);
    const submissionCheck = idempotencyStore.checkAndRecord(submissionKey);
    // A retried prompt can have the same transcript position. Execution IDs
    // must never alias an old cancellation target, even before admission:
    // `turnId` is the fresh id the turn's own scope was opened with.

    if (submissionCheck.status === 'in-flight') {
      const reason = 'Duplicate turn submission rejected because an equivalent turn is already in flight.';
      logger.warn('Orchestrator: duplicate turn submission detected (in-flight), rejecting', {
        sessionId: this.currentSessionId,
        submissionKey,
      });
      if (this.runtimeBus) {
        const ctx = createEmitterContext(this.currentSessionId, turnId);
        emitTurnSubmitted(this.runtimeBus, ctx, {
          turnId,
          prompt: text,
          ...(options?.origin ? { origin: options.origin } : {}),
        });
        emitPreflightFail(this.runtimeBus, ctx, {
          turnId,
          reason,
          stopReason: 'preflight_failed',
        });
      }
      return null;
    }
    this.currentSubmissionKey = submissionKey;
    // This turn's hold on its submission record: only the record it created is settled by it.
    const submissionClaim = submissionCheck.status === 'new' ? submissionCheck.claim : undefined;

    // Reserve and bind before publishing TURN_SUBMITTED, so any observer of it
    // (the bus delivers on a microtask) already sees this turn as the owner.
    try {
      this.phase = 'thinking';
      this.startThinking(undefined, resume);
      this.turnHookOwner = new TurnHookOwner(this.currentSessionId, turnId, this.abortController!.signal);
      this.turnCancellation.begin(turnId, () => this.abort());

      if (this.runtimeBus) {
        emitTurnSubmitted(this.runtimeBus, createEmitterContext(this.currentSessionId, turnId), {
          turnId,
          prompt: text,
          ...(options?.origin ? { origin: options.origin } : {}),
        });
      }
    } catch (error) {
      // The turn's own clean-up has not been reached yet, so a throw here (a product's
      // render callback, say) must release what was reserved: otherwise the orchestrator
      // stays occupied and the same text is refused as an in-flight duplicate.
      this.turnCancellation.end(turnId);
      try { submissionClaim?.fail(); } finally {
        this.submissionOwner.release(submissionKey);
        if (this.currentSubmissionKey === submissionKey) this.currentSubmissionKey = null;
        try { this.stopThinking(); } finally { this.phase = this.activeNativeConversationPermit === undefined ? 'idle' : 'settling'; }
      }
      throw error;
    }

    return { submissionKey, submissionClaim, turnId };
  }

  /** Phase 2: Execute the LLM streaming loop and tool dispatch. */
  private async runTurnStream(
    text: string,
    content: ContentPart[] | undefined,
    turnId: string,
    configManager: ReturnType<typeof requireConfigManager>,
    providerRegistry: ReturnType<typeof requireProviderRegistry>,
    onTurnTerminal?: (publish: () => void) => void,
    onAnswerCommitted?: () => void,
    continuationEvidence?: string,
  ): Promise<void> {
    const sessionId = this.currentSessionId;
    await executeOrchestratorTurnLoop({
      onTurnTerminal,
      onAnswerCommitted,
      conversation: this.conversation,
      toolRegistry: this.toolRegistry,
      getSystemPrompt: this.getSystemPrompt,
      getAbortSignal: () => this.abortController?.signal,
      hookDispatcher: bindTurnHookDispatcher(this.hookDispatcher, this.turnHookOwner),
      requestRender: this.requestRender,
      setCompletionActivity: phase => {
        this.completionActivity = phase ? { phase, startedAtMs: this.completionActivity?.startedAtMs ?? Date.now() } : null;
        this.requestRender();
      },
      runtimeBus: this.runtimeBus,
      agentManager: this.agentManager,
      configManager,
      providerRegistry,
      favoritesStore: this.coreServices.favoritesStore,
      cacheHitTracker: getCacheHitTracker(this.coreServices, this.ownedCacheHitTracker),
      helperModel: this.helperModel,
      sessionId: this.currentSessionId,
      sessionOrchestration: this.coreServices.sessionOrchestration,
      planManager: isNativeConversationTurn() ? null : this.coreServices.planManager ?? null,
      text,
      content,
      turnId,
      emitterContext: (id) => createEmitterContext(this.currentSessionId, id),
      executeToolCalls: (id, calls, sourceOf) => this.executeToolCalls(id, calls, sourceOf ?? (() => ({ goal: text, criteria: [] }))),
      checkContextWindowPreflight: (id, model) => this.checkContextWindowPreflight(id, model),
      estimateFreshTurnInputTokens: (currentEstimatedTokens, nextText, nextContent) =>
        estimateFreshTurnInputTokens(this.lastInputTokens, currentEstimatedTokens, nextText, nextContent),
      getMessageQueueLength: () => this.messageQueue.length,
      takeSteers: () => this.takeTurnSteers(),
      isReconciliationEnabled: () => this.isReconciliationEnabled(),
      setPendingToolCalls: (calls) => { this._pendingToolCalls = calls; },
      setStreamingActive: (value) => { this.phase = phaseWithStreaming(this.phase, value); },
      setStreamingInputTokens: (value) => { this.streamingInputTokens = value; },
      addStreamingOutputTokens: (value) => { this.streamingOutputTokens += value; },
      setLastRequestInputTokens: (value) => { this.lastRequestInputTokens = value; },
      setLastInputTokens: (value) => { this.lastInputTokens = value; },
      markTurnFailed: () => { this._turnFailed = true; },
      onFailover: (move) => {
        // The selection the turn started on stays the configured one across a second move.
        this.turnFailover = { configuredRegistryKey: this.turnFailover?.configuredRegistryKey ?? move.fromRegistryKey, servingRegistryKey: move.toRegistryKey };
        for (const listener of [...this.turnFailoverListeners]) {
          try { listener(move); } catch (error) { logger.warn('Orchestrator: a failover listener failed', { error: summarizeError(error) }); }
        }
      },
      onFailoverStop: (line) => {
        if (this.turnFailureFacts) this.turnFailureFacts.fallbackNote = line.replace(/^\[Failover\]\s*/, '');
      },
      noteModelContextWindowWarning: (details) => {
        this.modelContextWarning = details;
        logger.warn('Orchestrator: model reported context window exhaustion - forcing compaction at next opportunity', details);
      },
      usage: this.usage,
      memoryRegistry: this.coreServices.memoryRegistry,
      isPassiveKnowledgeInjectionEnabled: () => this.isPassiveKnowledgeInjectionEnabled(),
      passiveKnowledgeInjectionBudgetTokens: this.passiveKnowledgeInjectionBudgetTokens,
      passiveKnowledgeInjectionRelevanceFloor: this.passiveKnowledgeInjectionRelevanceFloor,
      codeIndex: this.coreServices.codeIndex,
      codeReadAccessFilter: async path => (await this.permissionManager.readAccess(path, this.currentSessionId)) === 'allow',
      isPassiveCodeInjectionEnabled: () => this.isPassiveCodeInjectionEnabled(),
      onCodeSourcesChanged: (paths) => { for (const path of paths) this.coreServices.codeIndexReindexScheduler?.schedule?.(path); },
      verificationStoreFor: (workingDirectory, sessionId, onNotice) => this.sessionVerificationStore(workingDirectory, sessionId, onNotice),
      getAlreadyInjectedKnowledgeIds: () => this.getAlreadyInjectedKnowledgeIds(),
      addInjectedKnowledgeIds: (ids) => { this.addInjectedKnowledgeIds(ids); },
      recordTurnKnowledgeInjection: (record) => { this.recordTurnKnowledgeInjection(record); },
      nextTurnKnowledgeSequence: () => this.nextTurnKnowledgeSequence(), contractHooks: this.coreServices.contractHooks,
      contractIntake: this.contractIntake,
      answersContractQuestion: this.contractAnswer,
      continuationEvidence,
      // Asked when a delegate ends, a contract stops for its owner or waits for a route, not on a timer.
      canWaitForDelegate: (id) => {
        const record = this.agentManager.list().find(agent => agent.id === id);
        return !record?.contractId || !this.contractRunner.list({ sessionId }).some(contract => contract.id === record.contractId
          && (contract.status === 'awaiting-owner' || isWaitingForPlannerRoute(contract)));
      },
      getCompletedWork: () => completedContractEvidence(this.contractRunner, this.currentSessionId, configManager.getWorkingDirectory() ?? undefined),
      getCompletionRequirements: () => {
        const lineage = getSessionLineageTracker(this.coreServices, this.ownedSessionLineageTracker);
        // Only the work under way: an open work-plan item nobody started is not this answer's obligation.
        const plan = isNativeConversationTurn() ? null : this.coreServices.planManager?.getInProgress(this.currentSessionId);
        return {
          originalTask: lineage.getOriginalTask(), lineage: lineage.getEntries(),
          activePlan: plan ? this.coreServices.planManager!.toMarkdown(plan) : null,
          contracts: this.contractRunner.list().filter(contract => contract.sessionId === this.currentSessionId).map(contract => ({
            id: contract.id, goal: contract.originalSource?.goal ?? contract.goal, status: contract.status,
            criteria: contract.originalSource?.criteria ?? contract.criteria.map(criterion => criterion.text),
            units: contract.units.map(unit => ({ id: unit.id, goal: unit.goal, status: unit.status, answer: unit.answer ?? null })),
          })),
        };
      },
    });
  }

  /** Phase 3: Post-turn context maintenance (compaction, memory, plan updates). */
  private async runTurnReconcile(
    turnId: string,
    configManager: ReturnType<typeof requireConfigManager>,
    providerRegistry: ReturnType<typeof requireProviderRegistry>,
  ): Promise<void> {
    try {
      await handlePostTurnContextMaintenance({
        ...this.contextMaintenanceDeps(configManager, providerRegistry),
        lastWarningBracket: this.lastWarningBracket,
        setLastWarningBracket: (value) => { this.lastWarningBracket = value; },
      }, turnId, this.lastInputTokens);
    } finally { this.settleCompacting(); }
  }

  /** Compaction never outlives the maintenance pass that started it, whatever that pass threw. */
  private settleCompacting(): void {
    if (this.isCompacting) this.setCompacting(false);
  }

  /**
   * The session state and compaction seams the preflight and post-turn context
   * maintenance share. `isCompacting`, `signal` and `modelContextWarning` are
   * values captured at the start of one pass; build these deps per pass, never
   * cache them across passes or turns.
   */
  private contextMaintenanceDeps(configManager: ReturnType<typeof requireConfigManager>, providerRegistry: ReturnType<typeof requireProviderRegistry>) {
    return {
      conversation: this.conversation,
      agentManager: this.agentManager,
      contractRunner: this.contractRunner,
      planManager: isNativeConversationTurn() ? null : this.coreServices.planManager ?? null,
      sessionMemoryStore: this.coreServices.sessionMemoryStore ?? null,
      configManager,
      providerRegistry,
      sessionLineageTracker: getSessionLineageTracker(this.coreServices, this.ownedSessionLineageTracker),
      runtimeBus: this.runtimeBus,
      emitterContext: (id: string) => createEmitterContext(this.currentSessionId, id),
      hookDispatcher: bindTurnHookDispatcher(this.hookDispatcher, this.turnHookOwner),
      sessionId: this.currentSessionId,
      requestRender: this.requestRender,
      isCompacting: this.isCompacting,
      setIsCompacting: (value: boolean) => { this.setCompacting(value); },
      modelContextWarning: this.modelContextWarning,
      clearModelContextWarning: () => { this.modelContextWarning = null; },
      getSystemPrompt: this.getSystemPrompt,
      signal: this.abortController?.signal,
      compactionManager: this.getCompactionManager(),
      helperModel: this.helperModel,
      // Both compaction entry points (the pre-request check and the post-turn one) honour the strategy setting.
      getCompactionStrategy: () => resolveCompactionStrategy(
        configManager.get('behavior.compactionStrategy'),
        this.flagManager?.isEnabled('compaction-distiller-strategy') ?? false,
      ),
    };
  }

  /** Catch handler: route to abort path or error path. */
  private async handleTurnError(
    err: unknown,
    turnId: string,
    providerRegistry: ReturnType<typeof requireProviderRegistry>,
  ): Promise<void> {
    // What had streamed when the person interrupted stays on screen (never in the history).
    const interrupted = this.isStreaming ? this.conversation.streamingReplyText() : '';
    // Close a stream left open by the throw, aborted or not, so this turn does
    // not end with STREAM_START unmatched and the next turn starts clean.
    if (this.isStreaming) {
      this.phase = phaseWithStreaming(this.phase, false);
      this.conversation.finalizeStreamingBlock();
      if (this.runtimeBus) {
        emitStreamEnd(this.runtimeBus, createEmitterContext(this.currentSessionId, turnId), { turnId });
      }
    }
    if (this.abortController?.signal.aborted) {
      // Cancel the unpublished answer, retaining completed tool observations
      // so resuming the session cannot mistake executed work for missing work.
      // Settle admitted calls before rollback removes an unfinished call block.
      this.reconcileUnresolvedToolCalls([], 'exception-before-results');
      this.conversation.removeMessagesAfter(this.turnStartMessageCount, { preserveCompletedTools: true });
      this.conversation.markLastUserMessageCancelled(this.turnStartMessageCount);
      if (interrupted.trim().length > 0) this.conversation.keepInterruptedReply(interrupted);
      this.conversation.addEventNotice('[Response cancelled]', { type: 'TURN_CANCEL' });
      this.turnCancellation.end(turnId);
      if (this.runtimeBus) {
        emitTurnCancel(this.runtimeBus, createEmitterContext(this.currentSessionId, turnId), {
          turnId,
          reason: 'cancelled',
          stopReason: 'cancelled',
          requestedAt: this.abortRequestedAt,
        });
      }
      return;
    }

    if (err instanceof TurnNotReadyError) {
      this.refuseTurn(err.refusal, turnId, providerRegistry);
      return;
    }
    const error = err instanceof Error ? err : new Error(summarizeError(err));
    const judgmentFailed = error instanceof JudgmentError || error instanceof JudgmentPortMissingError || error instanceof JudgmentInputError || error instanceof ResponseCompletionError;
    const display = error instanceof ProviderError ? { provider: providerRegistry.getCurrentModel().provider, source: 'provider' as const } : {};
    // A failure with a status, errno or code is worded from it; only one with none is read, and a failed reading never replaces it.
    const structured = (error instanceof AppError && (error.statusCode !== undefined || error.category !== 'unknown')) || classifyFailure(error) !== undefined;
    const msg = judgmentFailed ? `[Decision model] ${error.message}` : structured ? formatError(error, display)
      : await readFormattedError(error, { site: 'core.orchestrator.turn-error', ...display }).catch(() => formatError(error, display));
    // The person's fallback order was already tried inside the turn (providers/failover.ts);
    // why it did not move the turn is in the facts, for the row's details.
    const wire = msg.length > MAX_TURN_ERROR_TEXT ? `${msg.slice(0, MAX_TURN_ERROR_TEXT - 1)}…` : msg;
    const facts = {
      turnId,
      // The same redacted text the local transcript keeps; the raw summary is never put on the wire.
      error: wire,
      stopReason: err instanceof ProviderError ? 'provider_error' as const : 'unexpected_error' as const,
      // The structured facts the reading words 401, 429 and network failures from; the text above cannot carry them.
      ...(err instanceof ProviderError ? providerFailureFacts(err) : {}),
      ...this.failureFactsOf(providerRegistry, err instanceof ProviderError),
    };
    // A refusal whose code says the conversation is too long for the model is worded as that, with shortening it next.
    const contextTooLong = err instanceof ProviderError && isContextRefusalCode(err.providerCode);
    this.conversation.addTurnFailure(readTurnFailure(contextTooLong ? { ...facts, contextTooLong } : facts));
    this.requestRender();
    this._turnFailed = true;
    this.turnCancellation.end(turnId);
    if (this.runtimeBus) emitTurnError(this.runtimeBus, createEmitterContext(this.currentSessionId, turnId), facts);
  }

  /** A turn refused before any request: the row says why and how to set a model up; TURN_ERROR ends it everywhere. */
  private refuseTurn(refusal: TurnRefusalReason, turnId: string, providerRegistry: ReturnType<typeof requireProviderRegistry>): void {
    const model = this.safeCurrentModel(providerRegistry);
    const facts = {
      turnId, refusal, stopReason: 'preflight_failed' as const,
      ...(model ? { provider: model.provider, model: model.id, providerName: providerRegistry.providerDisplayName(model.provider) } : {}),
    };
    const reading = readTurnFailure(facts);
    this.conversation.addTurnFailure(reading);
    this.requestRender();
    this._turnFailed = true;
    this.turnCancellation.end(turnId);
    if (this.runtimeBus) emitTurnError(this.runtimeBus, createEmitterContext(this.currentSessionId, turnId), { ...facts, error: turnFailureText(reading) });
  }

  /**
   * The ask before the first send to a model that is no longer free
   * (providers/model-price-changes.ts): a memory read when nothing changed; a
   * yes is remembered for this change; a no, or "Choose another model",
   * refuses the turn before any request with nothing sent.
   */
  private async confirmPriceChange(providerRegistry: ReturnType<typeof requireProviderRegistry>, signal: AbortSignal | undefined): Promise<void> {
    const model = this.safeCurrentModel(providerRegistry);
    const changes = providerRegistry.priceChanges;
    const change = model ? changes.pending(model.registryKey) : undefined;
    if (!model || !change) return;
    const price = change.tier === 'subscription' ? 'a subscription'
      : change.pricing ? `$${change.pricing.input} in and $${change.pricing.output} out per 1M tokens` : undefined;
    const name = model.displayName ?? change.name;
    const answer = await this.decidePriceChange({ registryKey: model.registryKey, name, provider: model.provider, tier: change.tier, ...(price ? { price } : {}) },
      providerRegistry, signal);
    // The change and what decided it are said in every program (the providers' PROVIDER_WARNING), whoever decided.
    if (this.runtimeBus) {
      emitProviderWarning(this.runtimeBus, createEmitterContext(this.currentSessionId, 'price-change'), { message: answer.kept
        ? `${name} is no longer free${price ? ` (about ${price})` : ''}; ${answer.by} kept using it, so this and the next messages are charged.`
        : `${name} is no longer free${price ? ` (about ${price})` : ''}; ${answer.by} did not keep using it, so nothing was sent. Choose another model with /model.` });
    }
    if (answer.kept) { changes.accept(model.registryKey); return; }
    throw new TurnNotReadyError('model-no-longer-free');
  }

  /**
   * Who decides a price change is the mode the person chose, as for any other
   * decision: Ask me (and Plan) asks the person; YOLO keeps it, as it runs
   * everything; Jev decides and Just vibes let the decision model decide
   * (providers/batteries/price-change.ts). Without a working decision model,
   * Jev decides asks the person (as it does for every decision) and Just vibes
   * holds it: nothing is sent to the paid model and the turn says so, with no
   * one waited on.
   */
  private async decidePriceChange(question: { readonly registryKey: string; readonly name: string; readonly provider: string; readonly tier: string; readonly price?: string },
    providerRegistry: ReturnType<typeof requireProviderRegistry>, signal: AbortSignal | undefined): Promise<{ readonly kept: boolean; readonly by: string }> {
    const mode = this.permissionManager.getMode?.() ?? 'ask-me';
    const ask = async (): Promise<{ kept: boolean; by: string }> => ({
      kept: await this.permissionManager.askModelPriceChange(question, signal ? { signal } : undefined) === 'keep', by: 'you',
    });
    if (mode === 'yolo') return { kept: true, by: 'YOLO' };
    if (mode !== 'jev-decides' && mode !== 'just-vibes') return ask();
    const freeAlternatives = providerRegistry.listModels().filter((entry) => entry.registryKey !== question.registryKey && modelPriceTier(entry) === 'free')
      .slice(0, 5).map((entry) => entry.displayName ?? entry.id);
    try {
      const site = 'core.orchestrator.price-change';
      const run = await keepPaidModel.run(judgmentPort(site), priceChangeState({ model: question.name, provider: question.provider, nowTier: question.tier,
        price: question.price ?? 'not listed', freeAlternatives }), { site, ...(signal ? { signal } : {}) });
      const reading = run.readings.keep;
      if (reading.outcome === 'act' && (reading.verdict === 'yes' || reading.verdict === 'no')) {
        run.recordAction(reading.verdict === 'yes' ? 'keep' : 'stop');
        return { kept: reading.verdict === 'yes', by: 'Jev, the decision model,' };
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn('Orchestrator: the decision model could not decide a price change; the mode\'s fallback decides it', { error: summarizeError(error) });
    }
    // The fallback: Jev decides asks the person, as without a decision model; Just vibes holds it (sends nothing, waits for no one).
    return mode === 'jev-decides' ? ask() : { kept: false, by: 'Just vibes (it holds what it cannot decide)' };
  }

  private safeCurrentModel(providerRegistry: ReturnType<typeof requireProviderRegistry>): ModelDefinition | undefined {
    try { return providerRegistry.getCurrentModel(); } catch { return undefined; }
  }

  /**
   * Why the selected model cannot be asked, from what the registry holds
   * (memory reads, no request): it names no provider that is registered, or
   * its provider needs a key or sign-in it does not have. Undefined when it
   * can be asked.
   */
  private readinessRefusal(providerRegistry: ReturnType<typeof requireProviderRegistry>): TurnRefusalReason | undefined {
    const model = this.safeCurrentModel(providerRegistry);
    if (!model || providerRegistry.isUnregisteredModel(model)) return 'no-model';
    const readiness = resolveDefaultModelReadiness(providerRegistry, model.registryKey);
    if (readiness.kind === 'unresolvable') return 'no-model';
    if (readiness.kind === 'needs-key') return 'no-provider';
    return undefined;
  }

  /** The running turn's facts for its failure reading: the provider that failed last, its attempts, what changed, the fallback order. */
  private failureFactsOf(providerRegistry: ReturnType<typeof requireProviderRegistry>, providerFailed: boolean) {
    const record = this.turnFailureFacts;
    const current = this.safeCurrentModel(providerRegistry);
    const provider = record?.provider ?? current?.provider;
    const model = record?.model ?? current?.id;
    const fallbackOrderSet = readFallbackOrder(requireConfigManager(this.coreServices).get('provider.fallbackModels'))
      .some((entry) => entry.trim().length > 0);
    return {
      ...(provider ? { provider, providerName: providerRegistry.providerDisplayName(provider) } : {}),
      ...(model ? { model } : {}),
      ...(providerFailed && record && record.attempts.count > 0 ? { attempts: record.attempts.count, attemptTimes: [...record.attempts.times] } : {}),
      ...(record ? { changes: record.changes.changes } : {}),
      ...(record?.fallbackNote ? { fallbackNote: record.fallbackNote } : {}),
      fallbackOrderSet,
    };
  }

  /**
   * Start holding the turn's facts for a failure row: each request to a
   * provider (LLM_REQUEST_STARTED of this turn) counts toward the attempts of
   * the request that fails; an answer (LLM_RESPONSE_RECEIVED), or a request to
   * another model, starts the count again. Two in-memory listeners per turn.
   */
  private watchTurnFailureFacts(turnId: string): void {
    this.turnFailureFacts?.stop();
    const bus = this.runtimeBus;
    const stops: (() => void)[] = [];
    const record: TurnFailureFacts = { turnId, attempts: new TurnAttemptRecord(), changes: new TurnChangeRecord(),
      stop: () => { for (const stop of stops.splice(0)) stop(); } };
    if (bus) {
      stops.push(bus.on<Extract<TurnEvent, { type: 'LLM_REQUEST_STARTED' }>>('LLM_REQUEST_STARTED', (envelope) => {
        const payload = envelope.payload;
        if (payload.turnId !== turnId) return;
        record.provider = payload.provider;
        record.model = payload.model;
        record.attempts.sent(`${payload.provider}:${payload.model}`, envelope.ts);
      }));
      stops.push(bus.on<Extract<TurnEvent, { type: 'LLM_RESPONSE_RECEIVED' }>>('LLM_RESPONSE_RECEIVED', (envelope) => {
        if (envelope.payload.turnId === turnId) record.attempts.answered();
      }));
    }
    this.turnFailureFacts = record;
  }

  /** Record what a batch of the running turn's tool calls changed (core/turn-changes.ts). */
  private recordTurnChanges(calls: readonly ToolCall[], results: readonly ToolResult[]): void {
    this.turnFailureFacts?.changes.note(calls, results, (name) => this.toolRegistry.definitionOf(name));
  }

  /** Finally handler: tool-call reconciliation, submission key finalization, notifications, replay queue. */
  private finalizeTurn(
    turnStartTime: number,
    submissionKey: string,
    submissionClaim: IdempotencyClaim | undefined,
    turnId: string,
    configManager: ReturnType<typeof requireConfigManager>,
  ): void {
    // ── Terminal-state tool-call reconciliation ───────────────────
    // If the turn threw an exception between addAssistantMessage (which sets
    // _pendingToolCalls) and addToolResults (which clears it), there are
    // unresolved tool-call blocks in the conversation. Reconcile them now
    // so the conversation is always in a valid state on turn exit.
    if (this._pendingToolCalls.length > 0) {
      this.reconcileUnresolvedToolCalls([], 'exception-before-results');
    }

    // Cancelled turns set the same flag; read it before the reset below, and
    // the abort state before stopThinking() releases the controller.
    const outcome = !this._turnFailed ? 'complete' : this.abortController?.signal.aborted ? 'cancelled' : 'failed';

    // --- Submission key: settle this turn's own record complete or failed ---
    // Success caches the result for duplicate callers; failure allows retry on the next submission.
    // The claim settles only the record this turn created, never one that replaced it.
    try {
      if (this._turnFailed) submissionClaim?.fail();
      else submissionClaim?.complete();
    } finally {
      this.submissionOwner.release(submissionKey);
      if (this.currentSubmissionKey === submissionKey) this.currentSubmissionKey = null;
      this._turnFailed = false;
    }
    this.turnCancellation.end(turnId);
    // A failover lasts for its turn only; the next turn starts on the selected model.
    this.turnFailover = null;
    // stopThinking() calls product render callbacks; a throw there must not
    // leave this orchestrator occupied by a turn that has ended.
    // The turn's whole phase ends here, whatever a stream or compaction left open. A native
    // turn's permit still holds execution until its owner settles it.
    // Queued follow-ups flush at the turn's end even when stopThinking(), the
    // render or the notification throws.
    try {
      try { this.stopThinking(); } finally { this.phase = this.activeNativeConversationPermit === undefined ? 'idle' : 'settling'; }
      // stopThinking() painted while the phase still held the turn, and its frame timer is gone:
      // paint the ended turn now, or the screen keeps showing it as working until the next key.
      this.requestRender();
      const durationMs = Date.now() - turnStartTime;
      const notifyEnabled = configManager.get('behavior.notifyOnComplete') as boolean | undefined;
      if (outcome !== 'cancelled' && notifyEnabled !== false) {
        notifyCompletion('GoodVibes', `Response ${outcome === 'complete' ? 'complete' : 'failed'} (${Math.round(durationMs / 1000)}s)`, durationMs);
      }
    } finally {
      this.followUpRuntime.scheduleFlush();
    }
  }

  /**
   * Pre-flight context window check: estimate the pending request's tokens vs
   * the model's window; over-limit compacts first (when enabled), then errors
   * with specific counts. Returns 'ok' | 'compacted' | 'error'.
   */
  private async checkContextWindowPreflight(
    turnId: string,
    model: ModelDefinition,
  ): Promise<'ok' | 'compacted' | 'error'> {
    let result: 'ok' | 'compacted' | 'error';
    try {
      result = await checkContextWindowPreflight({
        ...this.contextMaintenanceDeps(requireConfigManager(this.coreServices), requireProviderRegistry(this.coreServices)),
      }, turnId, model);
    } finally { this.settleCompacting(); }
    // Compaction replaced the transcript, so the old turn-start position no
    // longer names this turn's boundary. A later cancel rolls back only what
    // this turn adds after the compacted history.
    if (result === 'compacted') this.turnStartMessageCount = this.conversation.getMessageCount();
    return result;
  }

  /**
   * Returns `true` when context reconciliation is enabled.
   *
   * Defaults to `true` (the flag's default state is enabled) when no flag manager
   * has been wired in, safe for tests that omit the optional constructor arg.
   */
  /** The per-turn flag reads, and their differing defaults: ./orchestrator-turn-flags.ts. */
  private get turnFlags(): TurnFlagSources { return turnFlagSources(this.flagManager, this.coreServices); }

  private isReconciliationEnabled(): boolean { return isReconciliationEnabled(this.turnFlags); }

  private isPassiveKnowledgeInjectionEnabled(): boolean { return isPassiveKnowledgeInjectionEnabled(this.turnFlags); }

  private isPassiveCodeInjectionEnabled(): boolean { return isPassiveCodeInjectionEnabled(this.turnFlags); }

  /** The session's verification store, opened on its first checked turn and kept until the session or workspace changes. */
  private heldVerificationStore: { readonly workingDirectory: string | undefined; readonly sessionId: string; readonly store: VerificationStore } | undefined;
  private sessionVerificationStore(workingDirectory: string | undefined, sessionId: string, onNotice: (notice: string) => void): VerificationStore {
    const held = this.heldVerificationStore;
    // One stat: another process that wrote this session's journal since means it is read again.
    if (held && held.workingDirectory === workingDirectory && held.sessionId === sessionId && held.store.isCurrentOnDisk()) return held.store;
    const store = openVerificationStore(workingDirectory, sessionId, onNotice);
    this.heldVerificationStore = { workingDirectory, sessionId, store };
    return store;
  }

  /**
   * Ids never to re-surface in a later per-turn knowledge block. The main
   * session has no spawn-time `AgentRecord.knowledgeInjections` baseline, so this starts
   * empty and grows monotonically for the life of the Orchestrator.
   */
  private getAlreadyInjectedKnowledgeIds(): readonly string[] {
    return [...this.turnKnowledgeIdsAlreadySurfaced];
  }

  /** Mark ids as surfaced so they are never listed twice this session. */
  private addInjectedKnowledgeIds(ids: readonly string[]): void {
    for (const id of ids) this.turnKnowledgeIdsAlreadySurfaced.add(id);
  }

  /** Append one honesty record to the bounded ring behind {@link getTurnInjections}. */
  private recordTurnKnowledgeInjection(record: TurnInjectionRecord): void {
    this.turnInjectionRing = recordTurnInjection(this.turnInjectionRing, record);
  }

  /** Monotonic per-Orchestrator-lifetime sequence number for TurnInjectionRecord.turn. */
  private nextTurnKnowledgeSequence(): number {
    return ++this.turnKnowledgeSequence;
  }

  /**
   * Reconcile unresolved tool calls at turn end (non-empty _pendingToolCalls
   * or malformed provider response): inject synthetic error results, add a
   * system message, emit TOOL_RECONCILED. Gate-off logs and no-ops.
   */
  private reconcileUnresolvedToolCalls(
    resolvedResults: ToolResult[],
    reason: ReconciliationReason,
  ): void {
    reconcileUnresolvedToolCalls({
      conversation: this.conversation,
      runtimeBus: this.runtimeBus,
      emitterContext: (id) => createEmitterContext(this.currentSessionId, id),
      isReconciliationEnabled: () => this.isReconciliationEnabled(),
      currentSubmissionKey: this.currentSubmissionKey,
      pendingToolCalls: this._pendingToolCalls,
      setPendingToolCalls: (calls) => { this._pendingToolCalls = calls; },
      turnCancelled: this.abortController?.signal.aborted === true,
    }, resolvedResults, reason);
  }

  private async executeToolCalls(turnId: string, calls: ToolCall[], sourceOf: () => AutonomousToolSource): Promise<ToolResult[]> {
    if (calls.length > 0) markNativeConversationTurnEffectsPossible();
    const settled: ToolResult[] = [];
    const conversation = this.conversation, pendingAtStart = this._pendingToolCalls;
    let results: ToolResult[];
    try {
      results = await executeToolCalls({
        autonomousSource: sourceOf,
        turnSignal: this.abortController?.signal,
        hookOwner: this.turnHookOwner ?? undefined,
        toolRegistry: this.toolRegistry,
        permissionManager: this.permissionManager,
        hookDispatcher: bindTurnHookDispatcher(this.hookDispatcher, this.turnHookOwner),
        runtimeBus: this.runtimeBus,
        sessionId: this.currentSessionId,
        emitterContext: (id) => createEmitterContext(this.currentSessionId, id),
        onToolExecuted: this.coreServices.codeIndexReindexScheduler
          ? (toolName, args, success) => this.coreServices.codeIndexReindexScheduler!.onToolExecuted(toolName, args, success)
          : undefined,
        toolCallSignals: this.toolCallAborts,
        toolBudget: () => toolBudgetFromConfig(this.coreServices.configManager),
        maxParallel: () => maxParallelToolCalls(this.coreServices.configManager),
        workingDirectory: this.coreServices.configManager?.getWorkingDirectory() ?? undefined,
        onToolSettled: result => { settled.push(result); },
      }, turnId, calls);
    } catch (error) {
      if (settled.length) {
        // The batch did not return, but these effects already have real receipts.
        // Retain them before cancellation reconciliation synthesizes missing ones.
        conversation.addToolResults(settled);
        if (this._pendingToolCalls === pendingAtStart) {
          const resolved = new Set(settled.map(result => result.callId));
          this._pendingToolCalls = pendingAtStart.filter(call => !resolved.has(call.id));
        }
      }
      throw error;
    }
    // Per-model edit-failure + exec-expectation-miss telemetry (measurement only;
    // must never disturb the tool-execution path, so model resolution is defensive).
    let model = 'unknown';
    try {
      model = this.coreServices.providerRegistry?.getCurrentModel()?.registryKey ?? 'unknown';
    } catch {
      // No configured provider (e.g. a bare test harness), record under 'unknown'.
    }
    toolFormatTelemetry.observeToolResults(model, calls, results);
    this.recordTurnChanges(calls, results);
    return results;
  }
}
