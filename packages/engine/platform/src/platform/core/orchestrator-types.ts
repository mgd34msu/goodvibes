import type { Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import type { NativeConversationTurnAdmission } from './native-turn-admission.js';
import type { ConversationManager } from './conversation.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ProviderError } from '../types/errors.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import type { ContentPart } from '../providers/interface.js';
import type { PermissionManager } from '../permissions/manager.js';
import { currentTurn } from '../security/turn-boundary.js';
import type { TurnInputParty } from '../security/turn-input-party.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ContractIntake, ContractRunner } from '../contract/index.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { RuntimeEventBus, TurnInputOrigin } from '../runtime/events/index.js';
import type { TurnRefusalReason } from './turn-failure.js';
import type { TurnAttemptRecord, TurnChangeRecord } from './turn-changes.js';
import type { VerificationStore } from './verification/store.js';
import type { ToolCall } from '../types/tools.js';
import type { TurnHookOwner } from '../hooks/turn-ownership.js';
import type { ModelContextWarning } from './orchestrator-context-runtime.js';
import type { TurnInjectionRecord } from '../agents/turn-knowledge-injection.js';

/** Minimal interface for hook dispatch, allows any hook dispatcher implementation */
export interface HookDispatcherLike {
  fire(event: HookEvent): Promise<HookResult>;
}

/** Upper bound on the error text a failed turn publishes to other surfaces. */
export const MAX_TURN_ERROR_TEXT = 2_000;

/** The HTTP status and connection errno of a provider failure, for the TURN_ERROR payload. */
export function providerFailureFacts(err: ProviderError): { status?: number; code?: string; providerCode?: string } {
  const cause = err.cause && typeof err.cause === 'object' ? (err.cause as { code?: unknown }).code : undefined;
  return {
    ...(typeof err.statusCode === 'number' ? { status: err.statusCode } : {}),
    ...(typeof cause === 'string' ? { code: cause } : {}),
    // The provider's own code (never its message text): what the refusal was, read the same by every reader of TURN_ERROR.
    ...(typeof err.providerCode === 'string' && err.providerCode ? { providerCode: err.providerCode } : {}),
  };
}

/** Refused before any request: the selected model cannot be asked (core/turn-failure.ts words it). */
export class TurnNotReadyError extends Error {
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
export interface TurnFailureFacts {
  readonly turnId: string;
  provider?: string | undefined;
  model?: string | undefined;
  readonly attempts: TurnAttemptRecord;
  readonly changes: TurnChangeRecord;
  fallbackNote?: string | undefined;
  readonly stop: () => void;
}

export const THINKING_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** The key of the one notice a failing set decision model is said with; withdrawn when it answers again. */
export const DECISION_MODEL_FAILING_NOTICE = 'decision-model-failing';

export interface LowPrioritySystemMessageSink {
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
export interface TurnRequest {
  readonly text: string;
  readonly content?: ContentPart[] | undefined;
  readonly origin: TurnInputOrigin | undefined;
  readonly ownerRequest: boolean;
  readonly guest?: GuestCaller | undefined;
  readonly party?: TurnInputParty | undefined;
}

/** A channel guest whose turn a message arrived in (security/turn-boundary.ts withGuestTurn): who, and on which channel. */
export interface GuestCaller {
  readonly actor: Actor;
  readonly surface: string | undefined;
}

/** The guest of the turn in scope, or undefined when it is not a guest's. */
export function guestCaller(): GuestCaller | undefined {
  const turn = currentTurn();
  return turn?.actor?.class === 'guest' ? { actor: turn.actor, surface: turn.surface } : undefined;
}

/** How many turns' requests are kept for recovering the background work they started. */
export const MAX_TURN_REQUESTS = 32;

/** Whether a conversation's user message is the recorded request (same text, or the same parts). */
export function sameRequestContent(content: string | ContentPart[], request: TurnRequest): boolean {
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
  /** Resolves the current static system prompt before each request. Receives the operation's cancellation signal. Defaults to `() => ''`. */
  getSystemPrompt?: ((signal?: AbortSignal) => string | Promise<string>) | undefined;
  /** Optional per-turn dynamic system suffix (e.g. turn-ranked memory, live capability summary) sent uncached after the static prefix. */
  getDynamicSystemPrompt?: ((signal?: AbortSignal) => string | undefined | Promise<string | undefined>) | undefined;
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

/** Element shape of {@link Orchestrator.messageQueue}. */
export interface QueuedOrchestratorMessage {
  id: string;
  queuedAt: number;
  text: string;
  content?: ContentPart[] | undefined;
  options?: OrchestratorUserInputOptions | undefined;
  nativeTurn?: NativeConversationTurnAdmission | undefined;
  settlement?: QueuedInputSettlement | undefined;
  /** The channel guest the message was sent by, taken when it was queued. */
  guest?: GuestCaller | undefined;
}

/** Message sent into a running turn via steerRunningTurn. */
export interface TurnSteerEntry {
  readonly text: string;
  readonly options?: OrchestratorUserInputOptions | undefined;
}

/** Internal record for the most recent failed user turn, with sequence tracking. */
export type FailedUserTurnRecord = Omit<FailedTurnInput, 'superseded'> & {
  readonly seq: number;
  readonly clearsAfterSeq: number;
};

/** Failover state in force for the running turn. */
export interface TurnFailoverState {
  readonly configuredRegistryKey: string;
  readonly servingRegistryKey: string;
}

/** Outage state already communicated to this conversation about the decision model. */
export interface DecisionModelTold {
  readonly failingSince?: number;
}

/** Session-cached verification store keyed by working directory and session id. */
export interface HeldVerificationStore {
  readonly workingDirectory: string | undefined;
  readonly sessionId: string;
  readonly store: VerificationStore;
}

/**
 * Private mutable turn-execution state owned by one {@link Orchestrator} instance
 * and shared across its turn-execution and turn-error helpers.
 */
export interface OrchestratorTurnState {
  contractAnswer: string | undefined;
  decisionModelTold: DecisionModelTold;
  turnStartMessageCount: number;
  userTurnSeq: number;
  lastFailedUserTurn: FailedUserTurnRecord | null;
  lastWarningBracket: number;
  modelContextWarning: ModelContextWarning | null;
  turnFailed: boolean;
  turnFailureFacts: TurnFailureFacts | null;
  turnFailover: TurnFailoverState | null;
  pendingToolCalls: ToolCall[];
  turnHookOwner: TurnHookOwner | null;
  heldVerificationStore: HeldVerificationStore | undefined;
  readonly turnKnowledgeIdsAlreadySurfaced: Set<string>;
  turnInjectionRing: TurnInjectionRecord[];
  turnKnowledgeSequence: number;
}

/** Create the initial private turn-execution state for a new orchestrator. */
export function createOrchestratorTurnState(): OrchestratorTurnState {
  return {
    contractAnswer: undefined,
    decisionModelTold: {},
    turnStartMessageCount: 0,
    userTurnSeq: 0,
    lastFailedUserTurn: null,
    lastWarningBracket: 0,
    modelContextWarning: null,
    turnFailed: false,
    turnFailureFacts: null,
    turnFailover: null,
    pendingToolCalls: [],
    turnHookOwner: null,
    heldVerificationStore: undefined,
    turnKnowledgeIdsAlreadySurfaced: new Set<string>(),
    turnInjectionRing: [],
    turnKnowledgeSequence: 0,
  };
}
