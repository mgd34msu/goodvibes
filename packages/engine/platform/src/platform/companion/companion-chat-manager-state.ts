/**
 * companion-chat-manager-state.ts
 *
 * Shared types, constants, pure helpers, and refusal builders for
 * CompanionChatManager and its sibling modules (store, turn runner, messaging).
 * Leaf module: imports nothing from companion-chat-manager.ts.
 */

import { captureOwnedJson } from '../gate/judgment-input.js';
import { assertSynchronousJudgmentGuard, drainOwned } from '@goodvibes/judgment/decisions';
import { readReasoningEffortLevel } from '../providers/reasoning-effort.js';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import { EngineErrorCodes, RefusalError, refusal } from '@goodvibes/engine/errors';
import type { Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { ConversationManager } from '../core/conversation.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import type { ConfigManager } from '../config/manager.js';
import type {
  HostedHarnessId,
  HostedHarnessManager,
  HostedHarnessSession,
} from '../harnesses/index.js';
import type { ApprovalRaiser, UserPermissionRuleAccess } from '../runtime/permissions/permission-composition.js';
import type {
  CompanionChatMessage,
  CompanionChatMessageAttachmentInput,
  CompanionChatSession,
  CompanionChatTurnEvent,
  UpdateCompanionChatSessionInput,
} from './companion-chat-types.js';
import type { CompanionChatArtifactStore } from './companion-chat-attachments.js';
import type { CompanionSessionBrokerBridge } from './companion-chat-broker-bridge.js';
import type { CompanionChatRateLimiterOptions } from './companion-chat-rate-limiter.js';
import type {
  ActiveCompanionTurn,
  CompanionLLMProvider,
  QueuedCompanionTurn,
} from './companion-chat-turn-control.js';

export type HookDispatcherLike = {
  fire(event: HookEvent): Promise<HookResult>;
};

/**
 * A chat turn's environment in its project, from the host's one turn assembly (agents/orchestrator.ts
 * `acquireTurnEnvironment`): the registry rooted there, the project's hooks, and the step after the turn.
 */
export interface CompanionTurnEnvironment {
  readonly workingDirectory: string;
  readonly registry: ToolRegistry;
  readonly toolCallHooks?: HookDispatcherLike | undefined;
  /** Resolves once the project's hooks are read and its checkpoint baseline is taken (awaited before the first tool call). */
  ready?(): Promise<void>;
  /** The turn's knowledge (the owner's memory for this project and their own, the project's code context), as a terminal turn's. */
  knowledge?(input: {
    readonly task: string;
    readonly conversationTail: ReturnType<ConversationManager['getMessagesForLLM']>;
    readonly alreadyInjectedIds: readonly string[];
    readonly turn: number;
    readonly contextWindow: number;
  }): Promise<{ readonly block: string; readonly injectedIds: readonly string[] } | null>;
  afterTurn(turn: { readonly sessionId?: string | undefined; readonly turnId?: string | undefined }): void;
  release(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Event publisher interface (subset of ControlPlaneGateway)
// ---------------------------------------------------------------------------

export interface CompanionChatEventPublisher {
  publishEvent(
    event: string,
    payload: unknown,
    filter?: { clientId?: string; clientIdPrefix?: string },
  ): void;
}

// ---------------------------------------------------------------------------
// Memory and pagination constants (customisable for tests)
// ---------------------------------------------------------------------------

export const DEFAULT_IDLE_ACTIVE_MS = 30 * 60 * 1_000; // drop an idle chat's history from memory after 30 minutes
export const DEFAULT_IDLE_EMPTY_MS = 5 * 60 * 1_000;   // 5 minutes for an empty chat
export const DEFAULT_CLOSED_MEMORY_GRACE_MS = 5 * 60 * 1_000; // evict closed bodies from RAM after 5 min
export const MAX_REMEMBERED_CLIENT_MESSAGE_IDS = 500; // per session
export const GC_INTERVAL_MS = 60 * 1_000;               // sweep every minute
export const DEFAULT_MESSAGE_PAGE = 100;
export const MAX_MESSAGE_PAGE = 1_000;

/**
 * Most model/tool rounds one reply may take. A model that keeps asking for
 * tools would otherwise spend provider budget forever and leave the chat
 * "replying"; past this the model is asked, once more and without tools, to
 * answer with what it has.
 */
export const COMPANION_MAX_TOOL_ROUNDS = 24;

export const TOOL_EXHAUSTION_FINALIZER_PROMPT =
  'You have used all the tool rounds available for this reply. Do not call any more tools. Answer now with what you already have, and say plainly what you could not finish.';

// ---------------------------------------------------------------------------
// Manager config and internal session structures
// ---------------------------------------------------------------------------

export interface CompanionChatReplyResult {
  readonly messageId: string;
  readonly assistantMessageId?: string | undefined;
  readonly response?: string | undefined;
  readonly error?: string | undefined;
  /** Set only by the local reply deadline, never inferred from failure prose. */
  readonly timedOut?: true | undefined;
}

export interface PendingReply {
  readonly resolve: (result: CompanionChatReplyResult) => void;
  readonly timeout: ReturnType<typeof setTimeout> | undefined;
}

/** How a message is posted into a chat (send, steer, a channel's turn). */
export interface CompanionPostOptions {
  readonly pendingReply?: PendingReply | undefined;
  readonly attachments?: readonly CompanionChatMessageAttachmentInput[] | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly onTurnEvent?: ((event: CompanionChatTurnEvent) => void) | undefined;
  /** Steer: jump the pending queue (the caller cancels the active turn). */
  readonly steer?: boolean | undefined;
  readonly ownerDirect?: boolean | undefined;
  /** See CompanionPostMessageOptions.ownerParty. */
  readonly ownerParty?: boolean | undefined;
  /** Idempotency key chosen by the sender: a second post with the same key returns the first message's id and starts nothing. */
  readonly clientMessageId?: string | undefined;
  /** Called synchronously as the message joins the queue, with the turn running at that instant. */
  readonly onEnqueued?: ((activeTurn: ActiveCompanionTurn | null) => void) | undefined;
}

export interface InternalSession {
  meta: CompanionChatSession;
  /** The transcript; null while it is only on disk (an idle or closed chat). */
  messages: CompanionChatMessage[] | null;
  /** The model-facing history; null until it is rebuilt from the transcript for the next turn. */
  conversation: ConversationManager | null;
  /** Aborts everything the chat runs; replaced when a closed chat is reopened. */
  abortController: AbortController;
  /** The in-flight turn, when one is running (see ActiveCompanionTurn). */
  activeTurn?: ActiveCompanionTurn | null;
  /** Live hosted CLI harness session bound to this chat when a non-native harness is selected. */
  harnessSession?: HostedHarnessSession | null;
  /** The harness id that `harnessSession` was started for. */
  harnessSessionId?: HostedHarnessId | null;
  /** The resolved model that `harnessSession` was started with. */
  harnessSessionModel?: string | undefined;
  /** The client whose message the running turn answers, when a client sent it (counted as waiting, waitingFor). */
  activeTurnClient?: string | undefined;
  /** Memory records already given to this chat's turns (not given again), and how many turns asked (environment.knowledge). */
  knowledgeGiven?: string[];
  knowledgeTurns?: number;
  /** User messages whose turns have not started yet (queue-when-busy + steer-to-front). */
  pendingTurns?: QueuedCompanionTurn[];
  preparingTurns?: number;
  /** Sends being prepared or saved that have not joined `pendingTurns` yet. */
  acceptingSends?: number;
  /** Stops that landed with no turn running while a send was accepting: such a send is saved and its turn never starts. */
  stopsBeforeStart?: number;
  /**
   * Client-chosen send ids already accepted (clientMessageId -> message id), so
   * a re-sent request answers with the first message instead of a second turn.
   * Each key is on the line that saved its message, and is read back with the
   * transcript, so a resend after a restart finds the first too.
   */
  clientMessageIds?: Map<string, string>;
  /** Sends with a client key whose save is not yet synced: a resend arriving meanwhile waits for it and answers as it does. */
  clientMessagesSaving?: Map<string, Promise<string>>;
  /** Steers by message id with the turn each one cancelled, so a resent steer answers as the first did. Memory only. */
  steerCancelled?: Map<string, string>;
  lastActivityAt: number;
  /** Messages whose save failed after they were already in memory; the next save of this chat writes them. */
  unsaved?: Set<string>;
  metaUnsaved?: boolean;
  /**
   * The saved summary's `messageCount` and `updatedAt` are behind memory. Both
   * are derived from the transcript log (one appended line per message), so a
   * message does not rewrite the summary; the summary catches up when it is
   * next written for another reason, when the chat leaves memory, or at close.
   */
  countBehind?: boolean;
  /**
   * The user message whose turn-start mark was written with the message itself
   * (one batch sync for both), so the turn does not write it again.
   */
  turnStartMarked?: string;
  /** Why the last of those saves failed. */
  saveError?: unknown;
}

export type MutableSessionMeta = {
  -readonly [K in keyof CompanionChatSession]: CompanionChatSession[K];
};

export interface CompanionChatManagerConfig {
  readonly provider: CompanionLLMProvider;
  /** Resolve historical null routes once at admission, never per tool round. */
  readonly resolveDefaultRoute?: (() => QueuedCompanionTurn['route']) | undefined;
  /**
   * Whether the model a turn's route names accepts images, so pictures in tool
   * results (an image file read, a phone capture) reach it. Absent: they are
   * not attached and the model is told so.
   */
  readonly modelReadsImages?: ((route: QueuedCompanionTurn['route']) => boolean) | undefined;
  /**
   * The registry a provider failure is decided against (providers/failover.ts):
   * the turn moves to the next model of `provider.fallbackModels` (read from
   * `configManager`). Absent: a provider failure ends the turn.
   */
  readonly failoverRegistry?: Pick<ProviderRegistry, 'listModels' | 'tryGet' | 'resolveProviderReference' | 'getCurrentModel' | 'resolveModelPricing'> | undefined;
  readonly eventPublisher: CompanionChatEventPublisher;
  /**
   * ToolRegistry to use for executing tool calls emitted by the LLM.
   * When omitted, tool_call chunks are published as events but not executed;
   * the LLM receives no tool result and must degrade gracefully.
   */
  readonly toolRegistry?: ToolRegistry | undefined;
  /**
   * The host's one turn assembly: a turn's environment in the chat's project (its tools rooted there, the project's
   * tool servers, hooks and checkpoint after the turn), made once per project and reused. When given, every turn takes
   * its tools and hooks from it instead of `toolRegistry` and `hookDispatcher`.
   */
  readonly turnEnvironment?: ((project: string | undefined) => CompanionTurnEnvironment) | undefined;
  /**
   * The project made for a chat that has none (workspace/automatic-projects.ts), asked the first time the owner's own
   * message there needs somewhere to work: its folder and the sentence that says where its files are. Absent: such a
   * call is refused (nothing is ever done in the daemon's own folder).
   */
  readonly automaticProject?: ((ask: { readonly key: string; readonly kind: string; readonly message: string; readonly signal?: AbortSignal | undefined }) => Promise<{ readonly folder: string; readonly said: string }>) | undefined;
  /** The sign-in user the user store records as the owner: an older chat the owner made (no maker kept) is their model's. */
  readonly ownerUsername?: (() => string | null) | undefined;
  /**
   * Permission boundary used when executing model-originated tool calls.
   * Tool calls are denied when a registry is present without this manager.
   */
  readonly permissionManager?: PermissionManager | null | undefined;
  /** Unified manager for ToS-safe hosted CLI harnesses (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`). */
  readonly hostedHarnesses?: HostedHarnessManager | undefined;
  /** Daemon approval broker callback used when hosted CLI harnesses request interactive confirmation. */
  readonly requestApproval?: ApprovalRaiser | undefined;
  /** Durable user-origin permission rules (enforces never-run rules across every mode for hosted harnesses). */
  readonly userRuleStore?: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  /** Fallback working directory for hosted CLI harnesses when a chat has no explicit project yet. */
  readonly workingDirectory?: string | undefined;
  /** Optional hook dispatcher for Pre/Post/Fail tool hooks. */
  readonly hookDispatcher?: HookDispatcherLike | null | undefined;
  /** Optional runtime event bus for typed tool telemetry. */
  readonly runtimeBus?: RuntimeEventBus | null | undefined;
  /** Source of `runtime.toolBudget.*`; omitted means tool calls run without a budget. */
  readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
  /** Optional artifact store used to resolve and inline chat attachments. */
  readonly artifactStore?: CompanionChatArtifactStore | null | undefined;
  /** Directory for session files. Default `<homeDirectory>/.goodvibes/companion-chat/sessions/`
   * (else OS home). Prefer passing this (or `homeDirectory`) so an isolated-home daemon stays in. */
  readonly sessionsDir?: string | undefined;
  /** Injected home dir; when `sessionsDir` is omitted, the persistence root is
   * derived from THIS home (not the OS home) so an isolated-home daemon stays in. */
  readonly homeDirectory?: string | undefined;
  /**
   * Optional bridge to the shared session broker. When supplied, companion
   * sessions register INTO the broker at write time (create/close/reopen), so
   * `/api/sessions` reflects companion activity immediately (same-process, no
   * restart). The boot-time importer fold remains the reconciliation path.
   */
  readonly sessionBroker?: CompanionSessionBrokerBridge | null | undefined;
  /** Age (ms past closedAt) at which a CLOSED session's transcript leaves memory
   * while its summary stays listable (bounds resident memory). Default 5 min. */
  readonly closedSessionMemoryGraceMs?: number | undefined;
  /** Age (ms past closedAt) at which a CLOSED session's files are PERMANENTLY
   * deleted, or a reader of it that is asked on every sweep (a setting). Closed
   * sessions are HISTORY: absent or undefined = retain indefinitely. */
  readonly closedSessionRetentionMs?: number | (() => number | undefined) | undefined;
  /** Pass `false` to disable disk persistence entirely (useful in tests). Default: true */
  readonly persist?: boolean | undefined;
  /** Actual installed writer declares retained session-effort semantics before publication. */
  readonly nativeDataWriter?: NativeDataWriteOwner | undefined;
  /** Bounds on messages waiting to be answered. Defaults: 30 per client, 10 per chat. */
  readonly rateLimiter?: CompanionChatRateLimiterOptions | false | undefined;
  /** Override for tests */
  readonly idleActiveMs?: number | undefined;
  /** Override for tests */
  readonly idleEmptyMs?: number | undefined;
  /** Override for tests */
  readonly gcIntervalMs?: number | undefined;
}

// ---------------------------------------------------------------------------
// Pure helpers, guards, and refusal builders
// ---------------------------------------------------------------------------

/**
 * A chat list cursor (`<updatedAt>:<id>`, the last chat of the page before):
 * undefined when absent, null when it is not one this list wrote.
 */
export function parseSessionListCursor(cursor: string | undefined): { readonly updatedAt: number; readonly id: string } | undefined | null {
  if (cursor === undefined || cursor === '') return undefined;
  const colon = cursor.indexOf(':');
  const updatedAt = colon > 0 ? Number(cursor.slice(0, colon)) : Number.NaN;
  const id = colon > 0 ? cursor.slice(colon + 1) : '';
  return Number.isFinite(updatedAt) && id ? { updatedAt, id } : null;
}

/** The untrusted-content scope a chat's turns run in. */
export function companionChatContentScope(sessionId: string): string {
  return `companion-chat:${sessionId}`;
}

export function assertCompleteProviderModelRoute(
  input: { readonly model?: string | undefined; readonly provider?: string | undefined },
): void {
  if ((input.model !== undefined) === (input.provider !== undefined)) return;
  throw Object.assign(new Error('provider and model must be supplied together'), {
    code: 'INVALID_MODEL_ROUTE',
    status: 400,
  });
}

/** What a storage failure is called in a refusal: its error code, never a path. */
export function storageFailureName(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'a storage error';
}

export function saveFailedRefusal(error: unknown): RefusalError {
  return new RefusalError(refusal({
    code: 'CHAT_SAVE_FAILED',
    status: 503,
    retryAfterMs: 1_000,
    state: 'this change to the chat was not saved and did not take effect',
    reason: `Saving the chat failed (${storageFailureName(error)})`,
    next: [
      'Send the same request again',
      'If it keeps failing, check that the companion chat storage directory is writable and has free space',
    ],
  }), { cause: error });
}

export function serviceStoppingRefusal(): RefusalError {
  return new RefusalError(refusal({
    code: 'SERVICE_STOPPING',
    status: 503,
    retryable: true,
    state: 'the companion chat service is stopping',
    reason: 'The daemon is shutting down, so the chat accepts no changes',
    next: ['Send the request again once the daemon has restarted'],
  }));
}

export function chatClosedRefusal(reason: string): RefusalError {
  return new RefusalError(refusal({
    code: EngineErrorCodes.SESSION_CLOSED,
    status: 409,
    retryable: false,
    state: 'the chat is closed',
    reason,
    next: ['Reopen the chat (companion.chat.sessions.reopen), then send again', 'Or start a new chat'],
  }));
}

/**
 * Whom the chat's model acts for: the user, from whichever credential made the chat (a second sign-in, a device, the
 * machine's token), whoever sends a message there: undefined, their model as before. Only a chat a guest or a peer made
 * keeps that maker as the one its model acts for.
 */
export function makerActorOf(meta: CompanionChatSession): Actor | undefined {
  const by = meta.createdBy;
  if (by === undefined || by === 'local' || by === 'shared-token') return undefined;
  const maker = meta.maker;
  if (maker === undefined) return undefined;
  if (maker.class !== 'guest' && maker.class !== 'peer') return undefined;
  return Object.freeze({ class: maker.class, id: by, scopes: maker.scopes === 'all' ? 'all' as const : new Set(maker.scopes), via: 'http' as const });
}

export function captureTurnRoute(
  meta: CompanionChatSession,
  resolveDefaultRoute: CompanionChatManagerConfig['resolveDefaultRoute'],
): QueuedCompanionTurn['route'] {
  if ((meta.model === null) !== (meta.provider === null)) throw new Error('The saved chat route is incomplete');
  let fallback: QueuedCompanionTurn['route'] | undefined;
  if (meta.model === null && resolveDefaultRoute) {
    const value: unknown = resolveDefaultRoute();
    try {
      fallback = captureOwnedJson(value) as QueuedCompanionTurn['route'];
      if (!fallback || typeof fallback.provider !== 'string' || !fallback.provider || typeof fallback.model !== 'string' || !fallback.model) throw new Error();
    } catch { drainOwned(value); throw new Error('The default chat route is unavailable'); }
  }
  const effort = meta.reasoningEffort !== undefined ? meta.reasoningEffort : fallback?.reasoningEffort;
  return Object.freeze({
    model: meta.model ?? fallback?.model ?? null,
    provider: meta.provider ?? fallback?.provider ?? null,
    systemPrompt: meta.systemPrompt,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  });
}

export function assertEffortPublication(
  effort: string | null | undefined,
  hasPersistence: boolean,
  nativeDataWriter: NativeDataWriteOwner | undefined,
): void {
  if (effort === undefined) return;
  if (effort !== null && readReasoningEffortLevel(effort) === undefined) {
    throw Object.assign(new Error('Invalid chat reasoning effort.'), { code: 'INVALID_ARGUMENT', status: 400 });
  }
  if (!hasPersistence) return;
  try {
    assertSynchronousJudgmentGuard(
      () => nativeDataWriter?.declare('companion-chat-effort-v1'),
      () => new Error('Session effort publication requires a synchronous native writer'),
    );
  } catch (error) {
    drainOwned(error);
    throw error instanceof Error ? error : new Error('Session effort publication is unavailable');
  }
}

/**
 * Regenerate and edit replace the conversation and start a turn of their
 * own, so they cannot run beside a reply, a message being prepared or saved,
 * or queued sends: the older turn would keep streaming into the new branch,
 * and a send still being saved would land in the transcript the branch replaced.
 */
export function assertNoTurnInFlight(session: InternalSession, action: string): void {
  const queued = session.pendingTurns?.length ?? 0;
  if (!session.activeTurn && !session.preparingTurns && !session.acceptingSends && !queued) return;
  const state = session.activeTurn ? 'is still replying' : queued ? `has ${String(queued)} queued message${queued === 1 ? '' : 's'} waiting` : 'is still preparing or saving a message';
  throw Object.assign(
    new Error(`This chat ${state}, so it cannot ${action} now. Stop the current reply (or wait for it and any queued messages to finish), then try again.`),
    { code: 'CHAT_TURN_BUSY', status: 409 },
  );
}

export function prepareSessionPatch(
  session: InternalSession,
  input: UpdateCompanionChatSessionInput,
  assertEffort: (effort: string | null | undefined) => void,
): Partial<MutableSessionMeta> {
  assertCompleteProviderModelRoute(input);
  if ((session.activeTurn || session.preparingTurns)
    && (input.model !== undefined || input.provider !== undefined || input.reasoningEffort !== undefined)) {
    throw Object.assign(new Error('Wait for this chat’s current reply to finish before changing its model or effort.'), { code: 'CHAT_ROUTE_BUSY', status: 409 });
  }
  assertEffort(input.reasoningEffort);
  const patch: Partial<MutableSessionMeta> = { updatedAt: Date.now() };
  if (input.title !== undefined) patch.title = input.title;
  if (input.model !== undefined) patch.model = input.model;
  if (input.provider !== undefined) patch.provider = input.provider;
  if (input.reasoningEffort !== undefined) patch.reasoningEffort = input.reasoningEffort;
  if (input.systemPrompt !== undefined) patch.systemPrompt = input.systemPrompt;
  return patch;
}
