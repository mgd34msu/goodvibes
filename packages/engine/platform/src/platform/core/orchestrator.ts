import { revalidateNativeConversationTurnPermit, type NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import {
  failNativeConversationTurn,
  NativeConversationTurnAdmissionError,
  readNativeConversationTurnStatus,
  settleNativeConversationTurn,
  startNativeConversationTurn,
  validateNativeConversationTurn,
  type NativeConversationTurnAdmission,
} from './native-turn-admission.js';
import {
  phaseIsCompacting,
  phaseIsInFlight,
  phaseIsOccupied,
  phaseIsThinking,
  phaseWithCompacting,
  phaseWithStreaming,
  phaseWithThinking,
  phaseWithoutThinking,
  type TurnPhase,
} from './turn-phase.js';
import { withNativeConversationTurn, withoutNativeConversationTurn } from './native-turn-scope.js';
import { TurnCancellationFence, type TurnCancellationResult } from './turn-cancellation.js';
import { inheritClassicDecisionFallback, withDecisionModelPolicy } from '../runtime/decision-policy.js';
import type { ConversationManager } from './conversation.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ContentPart } from '../providers/interface.js';
import type { PromptCacheWarmer } from '../providers/prompt-cache-warming.js';
import { logger } from '../utils/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import { currentTurn, inputOriginIsOwnerDirect, startTurnForOwnerInput, turnSurfaceOf, withTurn } from '../security/turn-boundary.js';
import { noteExposure, withConversation } from '../security/conversation-exposure.js';
import { markedInputParty, turnInputParty } from '../security/turn-input-party.js';
import {
  isPassiveCodeInjectionEnabled,
  isPassiveKnowledgeInjectionEnabled,
  isReconciliationEnabled,
  turnFlagSources,
  type TurnFlagSources,
} from './orchestrator-turn-flags.js';
import type { AcpManager } from '../acp/manager.js';
import { SessionLineageTracker } from './session-lineage.js';
import type { ConversationFollowUpItem } from './conversation-follow-ups.js';
import type { OrchestratorFollowUpRuntime } from './orchestrator-follow-up-runtime.js';
import { ToolCallAbortRegistry, listQueuedMessages } from './orchestrator-live-turn.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ContractIntake, ContractRunner } from '../contract/index.js';
import { randomUUID } from 'node:crypto';
import { TurnSubmissionOwner } from './turn-submission.js';
import { CacheHitTracker } from '../providers/cache-strategy.js';
import { IdempotencyStore } from '../runtime/idempotency/index.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { CompactionManager } from '../runtime/compaction/index.js';
import { createSessionCompactionManager } from './compaction-lifecycle-route.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { HelperModel } from '../config/helper-model.js';
import {
  requireConfigManager,
  requireProviderRegistry,
  type OrchestratorCoreServices,
} from './orchestrator-runtime.js';
import type { TurnFailoverMove } from './orchestrator-turn-loop.js';
import type { VerificationStore } from './verification/store.js';
import type { TurnInjectionRecord } from '../agents/turn-knowledge-injection.js';
import type { OrchestratorUsageTotals } from './orchestrator-usage.js';
import {
  createOrchestratorTurnState,
  QueuedInputUndeliveredError,
  THINKING_SPINNER_FRAMES,
  type FailedTurnInput,
  type GuestCaller,
  type HookDispatcherLike,
  type LowPrioritySystemMessageSink,
  type OrchestratorOptions,
  type OrchestratorTurnState,
  type OrchestratorUserInputOptions,
  type QueuedInputSettlement,
  type TurnRequest,
  type TurnSteerEntry,
} from './orchestrator-types.js';
import {
  buildOrchestratorSystemPromptResolver,
  createOrchestratorFollowUpRuntime,
  createOrchestratorPromptCacheWarmer,
  registerOrchestratorDelegateTool,
  resolveSessionVerificationStore,
} from './orchestrator-attachments.js';
import {
  deleteOrchestratorQueuedMessage,
  disposeOrchestratorMessageQueue,
  drainOrchestratorMessageQueue,
  editOrchestratorQueuedMessage,
  handleOrchestratorUserInput,
  recordOrchestratorTurnRequest,
  resumeOrchestratorBackgroundWork,
  steerOrchestratorRunningTurn,
  takeOrchestratorTurnSteers,
  type OrchestratorQueueHost,
} from './orchestrator-queue.js';
import { tellOrchestratorDecisionModelUse } from './orchestrator-turn-errors.js';
import { runOrchestratorTurnBody, type OrchestratorTurnExecutionHost } from './orchestrator-turn-execution.js';

export {
  QueuedInputUndeliveredError,
  type FailedTurnInput,
  type OrchestratorOptions,
  type OrchestratorUserInputOptions,
  type QueuedInputSettlement,
};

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
  private _usage: OrchestratorUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  public get usage(): OrchestratorUsageTotals {
    return this._usage;
  }
  public set usage(value: OrchestratorUsageTotals) {
    this._usage = value;
    this.promptCacheWarmer?.reset({ preservePaused: this.isTurnInFlight });
  }
  /**
   * Input tokens from the most recent LLM response (incl. cache read/write),
   * current context-window usage; 0 before the first response.
   */
  public lastInputTokens = 0;
  private lastEffectiveSystemPrompt: string | undefined;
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
   * request to the model. One the turn had no next request for runs as the next turn.
   */
  private turnSteers: TurnSteerEntry[] = [];

  private animInterval: ReturnType<typeof setInterval> | null = null;
  private abortController: AbortController | null = null;
  /** When the current turn's abort was first asked for; TURN_CANCEL carries it so the cancel latency is measured. */
  private abortRequestedAt: number | undefined;
  private disposed = false;
  /** Per-tool-call abort registry (per-call cancel; see orchestrator-live-turn.ts). */
  private readonly toolCallAborts = new ToolCallAbortRegistry();
  /** Monotonic id source for queued-message ids. */
  private queuedMessageSeq = 0;
  /** The request of each recent turn, by turn id: background work names the turn that started it. */
  private readonly turnRequests = new Map<string, TurnRequest>();
  private nativeConversationProjectId: string | undefined;
  private activeNativeConversationPermit: NativeConversationTurnPermit | undefined;
  private nativeAdmissionAbort: AbortController | null = null;
  private acpManager: AcpManager | null = null;
  /** Whether auto-compaction is currently in progress (prevents re-entry). */
  public get isCompacting(): boolean { return phaseIsCompacting(this.phase); }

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
  private readonly turnFailoverListeners = new Set<(move: TurnFailoverMove) => void>();
  private readonly turnCancellation = new TurnCancellationFence();
  private readonly turnState: OrchestratorTurnState = createOrchestratorTurnState();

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
  private readonly requestRender: () => void;
  private systemMessageRouter: LowPrioritySystemMessageSink | null = null;
  private readonly followUpRuntime: OrchestratorFollowUpRuntime;
  private readonly promptCacheWarmer: PromptCacheWarmer;
  private readonly unsubscribeConversationReset: () => void;

  private conversation: ConversationManager;
  private getViewportHeight: () => number;
  private scrollToEnd: (vHeight: number) => void;
  private toolRegistry: ToolRegistry;
  private permissionManager: PermissionManager;
  private getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>;
  private getDynamicSystemPrompt: ((signal?: AbortSignal) => string | undefined | Promise<string | undefined>) | undefined;
  private hookDispatcher: HookDispatcherLike | null;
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
      getDynamicSystemPrompt,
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
    this.getSystemPrompt = buildOrchestratorSystemPromptResolver(permissionManager, getSystemPrompt);
    this.getDynamicSystemPrompt = getDynamicSystemPrompt;
    this.hookDispatcher = hookDispatcher;
    this.flagManager = flagManager;
    this.requestRender = requestRender ?? (() => {});
    this.runtimeBus = runtimeBus;
    this.compactionSessionId = this.currentSessionId;
    this.compactionManager = createSessionCompactionManager(
      this.currentSessionId,
      runtimeBus,
      flagManager,
      () => this.coreServices.providerRegistry,
    );
    // A program that runs no contracts reads none (its work runs on the daemon, read in Work).
    this.agentManager = services.agentManager;
    this.contractRunner = services.contractRunner ?? { list: () => [] };
    this.contractIntake = services.contractIntake;
    this.followUpRuntime = createOrchestratorFollowUpRuntime({
      conversation: this.conversation,
      getThinkingState: () => ({ isThinking: this.isThinking || this.isTurnInFlight, isCompacting: this.isCompacting }),
      getQueuedUserMessageCount: () => this.messageQueue.length,
      getSystemMessageRouter: () => this.systemMessageRouter,
      resumeWork: (items, signal) => resumeOrchestratorBackgroundWork(this.queueHost(), items, signal),
    });
    this.promptCacheWarmer = createOrchestratorPromptCacheWarmer({
      conversation: this.conversation,
      toolRegistry: this.toolRegistry,
      getUsage: () => this.usage,
      getLastInputTokens: () => this.lastInputTokens,
      getLastEffectiveSystemPrompt: () => this.lastEffectiveSystemPrompt,
      getSessionId: () => this.currentSessionId,
      getCoreServices: () => this.coreServices,
      getSystemPrompt: (signal) => this.getSystemPrompt(signal),
    });
    this.unsubscribeConversationReset = typeof this.conversation.onReset === 'function'
      ? this.conversation.onReset(() => {
          this.lastEffectiveSystemPrompt = undefined;
          this.promptCacheWarmer.reset({ preservePaused: this.isTurnInFlight });
        })
      : () => {};
  }

  /** This session's CompactionManager, or null when composed without a runtime bus or capability gates. */
  public getCompactionManager(): CompactionManager | null {
    const sessionId = this.currentSessionId;
    if (this.compactionSessionId !== sessionId) {
      this.compactionManager?.dispose();
      this.compactionManager = createSessionCompactionManager(
        sessionId,
        this.runtimeBus,
        this.flagManager,
        () => this.coreServices.providerRegistry,
      );
      this.compactionSessionId = sessionId;
      this.lastEffectiveSystemPrompt = undefined;
      this.promptCacheWarmer.reset({ preservePaused: this.isTurnInFlight });
    }
    return this.compactionManager;
  }

  public setCoreServices(services: OrchestratorCoreServices): void {
    this.coreServices = {
      ...this.coreServices,
      ...services,
    };
    const cfg = this.coreServices.configManager as (
      OrchestratorCoreServices['configManager']
      & Partial<Pick<import('../config/manager.js').ConfigManager, 'subscribe'>>
    ) | undefined;
    if (cfg && typeof cfg.subscribe === 'function') {
      const unsubs = [
        cfg.subscribe('provider.promptCacheWarming.enabled', () => this.promptCacheWarmer.refreshSettings()),
        cfg.subscribe('provider.promptCacheWarming.maxIdleWindowMinutes', () => this.promptCacheWarmer.refreshSettings()),
        cfg.subscribe('provider.promptCacheWarming.intervalMinutes', () => this.promptCacheWarmer.refreshSettings()),
        cfg.subscribe('behavior.budgetAlertUsd', () => this.promptCacheWarmer.refreshSettings()),
      ];
      this.promptCacheWarmer.bindSettingsSubscription(() => {
        for (const unsub of unsubs) unsub();
      });
    }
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
    registerOrchestratorDelegateTool({
      owner: this,
      toolRegistry: this.toolRegistry,
      getAcpManager: () => this.acpManager,
      setAcpManager: (next) => { this.acpManager = next; },
      isDisposed: () => this.disposed,
      getSessionId: () => this.currentSessionId,
      getCoreServices: () => this.coreServices,
    }, manager);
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
    return this.turnState.turnInjectionRing;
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

  /** Mid-turn steering prompts submitted while this turn is running that have not dequeued yet. */
  public listPendingSteers(): ReadonlyArray<{ readonly text: string }> {
    return this.turnSteers.map((steer) => ({ text: steer.text }));
  }

  /** Every pending user prompt submitted mid-turn (steers first, then queued follow-ups), in delivery order. */
  public listPendingUserPrompts(): ReadonlyArray<{ readonly kind: 'steer' | 'queued'; readonly text: string }> {
    return [
      ...this.turnSteers.map((steer) => ({ kind: 'steer' as const, text: steer.text })),
      ...this.messageQueue.map((entry) => ({ kind: 'queued' as const, text: entry.text })),
    ];
  }

  /** Replace a still-queued message's text; false once delivered (immutable). */
  public editQueuedMessage(id: string, text: string): boolean {
    return editOrchestratorQueuedMessage(this.queueHost(), id, text);
  }

  /** Remove a still-queued message before delivery; false once delivered. */
  public deleteQueuedMessage(id: string): boolean {
    return deleteOrchestratorQueuedMessage(this.queueHost(), id);
  }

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
    this.turnSteers.length = 0;
    disposeOrchestratorMessageQueue(this.messageQueue);
    if (this.animInterval) {
      clearInterval(this.animInterval);
      this.animInterval = null;
    }
    this.isThinking = false;
    this.phase = phaseWithStreaming(this.phase, false);
    this.streamingInputTokens = 0;
    this.streamingOutputTokens = 0;
    this.unsubscribeConversationReset();
    this.followUpRuntime.dispose();
    this.promptCacheWarmer.dispose();
    this.compactionManager?.dispose();
  }

  /**
   * The failover in force for the running turn: the model it started on and
   * the one answering now, or null. A display reads it each frame to name the
   * model that answers; it is cleared when the turn ends.
   */
  public turnFailoverInForce(): { readonly configuredRegistryKey: string; readonly servingRegistryKey: string } | null {
    return this.turnState.turnFailover;
  }

  /** Told of each failover move inside a turn, after the engine's [Failover] line. Returns the unsubscribe. */
  public onTurnFailover(listener: (move: TurnFailoverMove) => void): () => void {
    this.turnFailoverListeners.add(listener);
    return () => { this.turnFailoverListeners.delete(listener); };
  }

  /**
   * handleUserInput - Entry point for a user-submitted message.
   * Queues if already thinking, otherwise kicks off the LLM turn.
   * @param text - Plain text representation (for display and queuing).
   * @param content - Optional ContentPart[] for multimodal messages.
   * @param options - Optional origin metadata for external surfaces.
   */
  public async handleUserInput(
    text: string,
    content?: ContentPart[],
    options?: OrchestratorUserInputOptions | undefined,
  ): Promise<void> {
    return handleOrchestratorUserInput(this.queueHost(), text, content, options);
  }

  /** The most recent failed user turn's own input and rollback point, or null when none failed. */
  public failedTurnInput(): FailedTurnInput | null {
    const failed = this.turnState.lastFailedUserTurn;
    if (!failed) return null;
    const { seq, clearsAfterSeq: _clearsAfterSeq, ...input } = failed;
    return { ...input, superseded: seq !== this.turnState.userTurnSeq };
  }

  /** Forget the failed turn once it has been sent again (or the person moved on). */
  public clearFailedTurnInput(turnId: string): void {
    if (this.turnState.lastFailedUserTurn?.turnId === turnId) this.turnState.lastFailedUserTurn = null;
  }

  /** A native owner may cancel only its exact active, nonserialized permit. */
  public cancelNativeConversationTurn(permit: NativeConversationTurnPermit): boolean {
    if (this.activeNativeConversationPermit !== permit) return false;
    this.abort();
    return true;
  }

  /** Provider failover may preserve this exact binding only before effects. */
  public canRetryNativeConversationTurn(permit: NativeConversationTurnPermit): boolean {
    return readNativeConversationTurnStatus(permit) === 'retryable';
  }

  /** Product composition calls this from its authenticated native host selection. */
  public bindNativeConversationProject(projectId: string): void {
    if (
      !projectId.trim()
      || projectId.length > 200
      || (
        this.nativeConversationProjectId !== projectId
        && (this.activeNativeConversationPermit !== undefined || this.messageQueue.some((message) => message.nativeTurn))
      )
    ) {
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
    return steerOrchestratorRunningTurn(this.queueHost(), text, options);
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
    if (wasCompacting && !value && !this.isTurnOccupied && (this.messageQueue.length > 0 || this.turnSteers.length > 0)) {
      void drainOrchestratorMessageQueue(this.queueHost()).catch((err) => logger.error('Orchestrator: queued message drain after compaction failed', {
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
  public get isBusy(): boolean { return this.isTurnOccupied || this.messageQueue.length > 0 || this.turnSteers.length > 0; }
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
    const markedParty = markedInputParty();
    // A recovery turn continues the same request, so work it starts is recovered against that request too.
    recordOrchestratorTurnRequest(this.turnRequests, turnId, {
      text,
      ...(content ? { content } : {}),
      origin,
      ownerRequest,
      ...(guest ? { guest } : {}),
      ...(markedParty !== undefined ? { party: markedParty } : {}),
    });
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
        await runOrchestratorTurnBody(this.turnExecutionHost(), text, content, options, nativeTurn, resume, turnId);
      } catch (error) {
        if (nativeTurn) failNativeConversationTurn(nativeTurn, false);
        throw error;
      } finally {
        if (nativeTurn) {
          settleNativeConversationTurn(nativeTurn);
          this.activeNativeConversationPermit = undefined;
          this.nativeAdmissionAbort = null;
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
      tellOrchestratorDecisionModelUse({
        conversation: this.conversation,
        requestRender: this.requestRender,
        state: this.turnState,
      });
      this.promptCacheWarmer.touch();
    }
  }

  /** The per-turn flag reads, and their differing defaults: ./orchestrator-turn-flags.ts. */
  private get turnFlags(): TurnFlagSources { return turnFlagSources(this.flagManager, this.coreServices); }

  private queueHost(): OrchestratorQueueHost {
    return {
      conversation: this.conversation,
      runtimeBus: this.runtimeBus,
      messageQueue: this.messageQueue,
      turnSteers: this.turnSteers,
      turnRequests: this.turnRequests,
      ownedSessionLineageTracker: this.ownedSessionLineageTracker,
      followUpRuntime: this.followUpRuntime,
      requestRender: this.requestRender,
      getSessionId: () => this.currentSessionId,
      getCoreServices: () => this.coreServices,
      isDisposed: () => this.disposed,
      isTurnOccupied: () => this.isTurnOccupied,
      isTurnInFlight: () => this.isTurnInFlight,
      getNativeConversationProjectId: () => this.nativeConversationProjectId,
      nextQueuedMessageId: () => {
        this.queuedMessageSeq += 1;
        return `qm-${this.queuedMessageSeq}`;
      },
      runScopedTurn: (text, content, options, nativeTurn, resume, guest) =>
        this.runScopedTurn(text, content, options, nativeTurn, resume, guest),
    };
  }

  private turnExecutionHost(): OrchestratorTurnExecutionHost {
    return {
      conversation: this.conversation,
      permissionManager: this.permissionManager,
      toolRegistry: this.toolRegistry,
      runtimeBus: this.runtimeBus,
      turnCancellation: this.turnCancellation,
      requestRender: this.requestRender,
      state: this.turnState,
      getSessionId: () => this.currentSessionId,
      getCoreServices: () => this.coreServices,
      getPhase: () => this.phase,
      setPhase: (phase) => { this.phase = phase; },
      getAbortSignal: () => this.abortController?.signal,
      getAbortRequestedAt: () => this.abortRequestedAt,
      getViewportHeight: this.getViewportHeight,
      scrollToEnd: this.scrollToEnd,
      getSystemPrompt: this.getSystemPrompt,
      ...(this.getDynamicSystemPrompt ? { getDynamicSystemPrompt: this.getDynamicSystemPrompt } : {}),
      hookDispatcher: this.hookDispatcher,
      flagManager: this.flagManager,
      agentManager: this.agentManager,
      contractRunner: this.contractRunner,
      contractIntake: this.contractIntake,
      ownedSessionLineageTracker: this.ownedSessionLineageTracker,
      ownedIdempotencyStore: this.ownedIdempotencyStore,
      ownedCacheHitTracker: this.ownedCacheHitTracker,
      submissionOwner: this.submissionOwner,
      toolCallAborts: this.toolCallAborts,
      followUpRuntime: this.followUpRuntime,
      usage: this.usage,
      turnFailoverListeners: this.turnFailoverListeners,
      passiveKnowledgeInjectionBudgetTokens: this.passiveKnowledgeInjectionBudgetTokens,
      passiveKnowledgeInjectionRelevanceFloor: this.passiveKnowledgeInjectionRelevanceFloor,
      getHelperModel: () => this.helperModel,
      getCompactionManager: () => this.getCompactionManager(),
      getMessageQueueLength: () => this.messageQueue.length,
      takeTurnSteers: () => takeOrchestratorTurnSteers(this.turnSteers),
      getActiveNativeConversationPermit: () => this.activeNativeConversationPermit,
      getCurrentSubmissionKey: () => this.currentSubmissionKey,
      setCurrentSubmissionKey: (key) => { this.currentSubmissionKey = key; },
      getCompletionActivity: () => this.completionActivity,
      setCompletionActivity: (activity) => { this.completionActivity = activity; },
      getLastInputTokens: () => this.lastInputTokens,
      setLastInputTokens: (value) => { this.lastInputTokens = value; },
      setLastEffectiveSystemPrompt: (value) => { this.lastEffectiveSystemPrompt = value; },
      setLastRequestInputTokens: (value) => { this.lastRequestInputTokens = value; },
      setStreamingInputTokens: (value) => { this.streamingInputTokens = value; },
      addStreamingOutputTokens: (value) => { this.streamingOutputTokens += value; },
      setCompacting: (value) => { this.setCompacting(value); },
      startThinking: (estimatedInputTokens, resume) => { this.startThinking(estimatedInputTokens, resume); },
      stopThinking: () => { this.stopThinking(); },
      abort: () => { this.abort(); },
      isReconciliationEnabled: () => isReconciliationEnabled(this.turnFlags),
      isPassiveKnowledgeInjectionEnabled: () => isPassiveKnowledgeInjectionEnabled(this.turnFlags),
      isPassiveCodeInjectionEnabled: () => isPassiveCodeInjectionEnabled(this.turnFlags),
      sessionVerificationStore: (workingDirectory, sessionId, onNotice): VerificationStore =>
        resolveSessionVerificationStore(
          this.turnState.heldVerificationStore,
          (next) => { this.turnState.heldVerificationStore = next; },
          workingDirectory,
          sessionId,
          onNotice,
        ),
    };
  }
}
