/**
 * companion-chat-turn-runner.ts
 *
 * Turn execution, scheduling, streaming, tool execution, automatic project
 * placement, failover, usage accounting, checkpointing, and failure recording
 * for CompanionChatManager.
 */

import { randomUUID } from 'node:crypto';
import type { ConversationManager } from '../core/conversation.js';
import { currentExecutionModeOwner, type ExecutionModeOwner } from '../gate/execution-context.js';
import { effectivePermissionMode, type GatePresetName } from '../gate/presets.js';
import {
  assertProviderCompatibleWithHarness,
  isHarnessPaused,
  resolveHarnessForProvider,
  type HostedHarnessEvent,
  type HostedHarnessId,
  type HostedHarnessManager,
  type HostedHarnessSelectionId,
  type HostedHarnessSession,
  type ProviderHarnessRoutingMap,
} from '../harnesses/index.js';
import { resolveModelForHostedHarness } from '../agents/harness-agent-runner.js';
import { createDaemonHostedHarnessApprovalHandler } from '../hosted-sessions/harness-turn-bridge.js';
import type { ApprovalRaiser, UserPermissionRuleAccess } from '../runtime/permissions/permission-composition.js';
import { startTurnForOwnerInput } from '../security/turn-boundary.js';
import { turnInputParty, withOtherPartyInput, withOwnerInput, type TurnInputParty } from '../security/turn-input-party.js';
import { callNeedsProject } from '../workspace/call-needs-project.js';
import { inChannelWithoutProject } from '../channels/channel-project.js';
import { HOME_ASSISTANT_SURFACE } from '../channels/builtin/homeassistant.js';
import { isHomeAssistantChatSession } from '../daemon/homeassistant-chat.js';
import { withUntrustedContentScope } from '../security/untrusted-content.js';
import type {
  CompanionChatSession,
  CompanionChatTurnEvent,
  ConversationMessageEnvelope,
} from './companion-chat-types.js';
import {
  TurnHistoryWriter,
  turnFailureNote,
} from './companion-chat-history.js';
import { executeCompanionToolCalls } from './companion-chat-turn-execution.js';
import {
  createTurnAbortScope,
  finalizeCancelledTurn,
  type CompanionLLMProvider,
  type QueuedCompanionTurn,
} from './companion-chat-turn-control.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolCall, ToolResult } from '../types/tools.js';
import { toolCallActivity } from '@goodvibes/engine/contracts';
import { projectToolInputBatch } from '../core/tool-input-ingress.js';
import { runTurn, type TurnModelResponse, type TurnRequest } from '../core/turn-loop.js';
import { readTurnFailure, turnFailureText, type TurnChanges } from '../core/turn-failure.js';
import { TurnAttemptRecord, TurnChangeRecord } from '../core/turn-changes.js';
import { providerDisplayLabel } from '../providers/provider-labels.js';
import { createTurnFailover, describeFailoverCost, readFallbackOrder, type TurnFailoverModel } from '../providers/failover.js';
import type { DecisionRouterRouteInfo } from '../providers/decision-router.js';
import { attachToolResultImages } from '../core/tool-result-images.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { appendGoodVibesRuntimeAwarenessPrompt } from '../tools/goodvibes-runtime/index.js';
import { normalizeError, summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { noteModelUsage, spendingName } from '../runtime/cost/model-usage.js';
import type { ConfigManager } from '../config/manager.js';
import { SCREENLESS_TURN_LINE, environmentBlock, placelessEnvironment, sessionEnvironment } from '../core/environment-block.js';
import { emitTurnCancel, emitTurnCompleted, emitTurnError } from '../runtime/emitters/index.js';
import {
  COMPANION_MAX_TOOL_ROUNDS,
  TOOL_EXHAUSTION_FINALIZER_PROMPT,
  companionChatContentScope,
  makerActorOf,
  type CompanionChatManagerConfig,
  type CompanionTurnEnvironment,
  type HookDispatcherLike,
  type InternalSession,
} from './companion-chat-manager-state.js';
import type { CompanionChatSessionStore } from './companion-chat-session-store.js';

const HARNESS_OUTPUT_CAP_CHARS = 64_000;
const HARNESS_OUTPUT_TRUNCATION_MARKER = `\n[output truncated at ${HARNESS_OUTPUT_CAP_CHARS} characters]`;

export interface CompanionChatTurnRunnerDeps {
  readonly store: CompanionChatSessionStore;
  readonly provider: CompanionLLMProvider;
  readonly modelReadsImages?: CompanionChatManagerConfig['modelReadsImages'];
  readonly failoverRegistry?: CompanionChatManagerConfig['failoverRegistry'];
  readonly toolRegistry: ToolRegistry | null;
  readonly turnEnvironment?: CompanionChatManagerConfig['turnEnvironment'];
  readonly automaticProject?: CompanionChatManagerConfig['automaticProject'];
  readonly permissionManager: PermissionManager | null;
  readonly hostedHarnesses?: HostedHarnessManager | undefined;
  readonly requestApproval?: ApprovalRaiser | undefined;
  readonly userRuleStore?: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  readonly workingDirectory?: string | undefined;
  readonly hookDispatcher: HookDispatcherLike | null;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
  readonly moveSessionToProject: (sessionId: string, project: string | undefined) => CompanionChatSession;
}

export class CompanionChatTurnRunner {
  private readonly store: CompanionChatSessionStore;
  private readonly provider: CompanionLLMProvider;
  private readonly modelReadsImages: CompanionChatManagerConfig['modelReadsImages'];
  private readonly failoverRegistry: CompanionChatManagerConfig['failoverRegistry'];
  private readonly toolRegistry: ToolRegistry | null;
  private readonly turnEnvironment: CompanionChatManagerConfig['turnEnvironment'];
  private readonly automaticProject: CompanionChatManagerConfig['automaticProject'];
  private readonly permissionManager: PermissionManager | null;
  private readonly hostedHarnesses: HostedHarnessManager | undefined;
  private readonly requestApproval: ApprovalRaiser | undefined;
  private readonly userRuleStore: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  private readonly workingDirectory: string | undefined;
  private readonly hookDispatcher: HookDispatcherLike | null;
  private readonly runtimeBus: RuntimeEventBus | null;
  private readonly configManager: Pick<ConfigManager, 'get'> | undefined;
  private readonly moveSessionToProject: (sessionId: string, project: string | undefined) => CompanionChatSession;
  private readonly activeHarnessTurnParty = new Map<string, TurnInputParty>();
  private readonly activeHarnessTurnModeOwner = new Map<string, ExecutionModeOwner>();

  constructor(deps: CompanionChatTurnRunnerDeps) {
    this.store = deps.store;
    this.provider = deps.provider;
    this.modelReadsImages = deps.modelReadsImages;
    this.failoverRegistry = deps.failoverRegistry;
    this.toolRegistry = deps.toolRegistry;
    this.turnEnvironment = deps.turnEnvironment;
    this.automaticProject = deps.automaticProject;
    this.permissionManager = deps.permissionManager;
    this.hostedHarnesses = deps.hostedHarnesses;
    this.requestApproval = deps.requestApproval;
    this.userRuleStore = deps.userRuleStore;
    this.workingDirectory = deps.workingDirectory;
    this.hookDispatcher = deps.hookDispatcher;
    this.runtimeBus = deps.runtimeBus;
    this.configManager = deps.configManager;
    this.moveSessionToProject = deps.moveSessionToProject;
  }

  /**
   * The single turn-start funnel: runs the next pending turn iff no turn is
   * active and the session is open. Every turn exit drains through here, so
   * queued sends and steers can never race into concurrent turns.
   */
  startNextTurn(session: InternalSession): void {
    if (this.store.disposed || session.activeTurn || session.meta.status === 'closed') return;
    const next = session.pendingTurns?.shift();
    if (!next) return;
    // Its sender's message still waits to be answered while its turn runs (waitingFor).
    session.activeTurnClient = next.clientId;
    const messages = this.store.transcript(session);
    const idx = messages.findIndex((m) => m.id === next.userMessageId);
    const queuedMsg = idx >= 0 ? messages[idx] : undefined;
    if (queuedMsg?.deliveryState === 'queued') {
      const { deliveryState: _cleared, ...rest } = queuedMsg;
      const delivered = this.store.normalizeMessage(rest);
      messages[idx] = delivered;
      this.store.saveInBackground(session, [delivered], false);
    }
    this.launchTurn(session, next.ownerDirect === true, () => this.runTurnForSession(session, next.userMessageId, next.onTurnEvent, next.route, async () => {
      const conversation = await this.store.ensureConversation(session, next.userMessageId);
      conversation.addUserMessage(next.providerContent);
      return conversation;
    }), next.ownerParty === true);
  }

  /**
   * Start a turn in the chat's own untrusted-content scope. The scope is what
   * keeps the owner's message here from ending another session's exposure
   * window, and what this chat's tools read from counting against another
   * session's sends. Cost: one AsyncLocalStorage.run per turn.
   */
  launchTurn(session: InternalSession, ownerDirect: boolean, run: () => Promise<void>, ownerParty = false): void {
    const sessionId = session.meta.id;
    const work = withUntrustedContentScope(companionChatContentScope(sessionId), () => {
      // The companion/webui turn boundary: this manager runs its own turn loop,
      // so the one in Orchestrator.runTurn never reached it. See turn-boundary.ts.
      startTurnForOwnerInput({ ownerDirect });
      // A message the owner did not send (Home Assistant's room, a signed-in person or device that is not the owner)
      // drives a turn on someone else's input: no command outside a real sandbox, no file written
      // (security/turn-input-party.ts).
      // The owner's own message on a channel where they chose to be treated as themselves, in a conversation proven theirs alone
      // (`ownerParty`), is their input too, though it opens no new untrusted-content turn.
      // Someone else's turn here runs for whoever made this chat: it reaches that caller's chats and sessions, never the
      // owner's or another caller's in the same project (control-plane/caller-reach.ts).
      const party = (): Promise<void> => ownerDirect || ownerParty ? withOwnerInput(run)
        : withOtherPartyInput('a message to this chat that the owner did not send', run, session.meta.createdBy);
      // A chat with no project (Home Assistant's, when no "Project for this channel" is chosen; a web chat started with
      // none) is given its own project by the owner's own message the first time it needs one (placeChat); anyone
      // else's message there changes nothing: a write or a command is refused naming the control (channels/channel-project.ts).
      const someoneElse = !(ownerDirect || ownerParty);
      return !session.meta.project && someoneElse && isHomeAssistantChatSession(session.meta) ? inChannelWithoutProject(HOME_ASSISTANT_SURFACE, party) : party();
    });
    this.store.activeWork.add(work);
    void work.then(() => { this.store.activeWork.delete(work); }, (error: unknown) => {
      this.store.activeWork.delete(work);
      logger.warn('[companion-chat] turn execution failed', { sessionId, error: summarizeError(error) });
    });
  }

  /**
   * The project a chat with none works in from now on, made for it on the owner's own message the first time it needs
   * somewhere to work (workspace/automatic-projects.ts), and kept as the chat's project. Anyone else's message makes none
   * and changes nothing; a project that cannot be made is said, and nothing runs in the daemon's own folder.
   */
  private async placeChat(
    session: InternalSession,
    message: string,
    signal: AbortSignal,
  ): Promise<{ readonly folder: string; readonly said: string } | { readonly refused: string }> {
    const kind = isHomeAssistantChatSession(session.meta) ? HOME_ASSISTANT_SURFACE : 'chat';
    if (turnInputParty().party !== 'owner') {
      return { refused: `Not done: this ${kind === 'chat' ? 'chat' : `${kind} conversation`} has no project, and a message the owner did not send makes none, so nothing is read, written, run or kept for later from it (never in the daemon's own folder). The owner's own message here gets the chat its project.` };
    }
    if (!this.automaticProject) return { refused: 'Not done: this chat has no project and none can be made for it here, so nothing is read, written, run or kept for later from it (never in the daemon\'s own folder).' };
    try {
      const made = await this.automaticProject({ key: session.meta.id, kind, message, signal });
      this.moveSessionToProject(session.meta.id, made.folder);
      return made;
    } catch (error) {
      return { refused: `Not done: ${summarizeError(error)} Nothing was written or run.` };
    }
  }

  async runTurnForSession(
    session: InternalSession,
    userMessageId: string,
    onTurnEvent: ((event: CompanionChatTurnEvent) => void) | undefined,
    route: QueuedCompanionTurn['route'],
    /** Runs inside the turn, after it owns the active slot: brings the history to the point the turn answers. */
    prepareConversation: () => Promise<ConversationManager>,
  ): Promise<void> {
    const turnId = randomUUID();
    const sessionId = session.meta.id;

    // Per-turn abort scope chained under the session controller, see
    // companion-chat-turn-control.ts for why the session controller must
    // never be aborted for a single-turn stop.
    const scope = createTurnAbortScope(turnId, session.abortController.signal);
    const abortSignal = scope.abortSignal;

    // Track announced-but-unresolved tool calls so a cancelled turn can close
    // them (every turn.tool_call gets a turn.tool_result before the terminal
    // event, no client is ever left rendering a wedged tool block).
    const openToolCalls = new Map<string, string>();

    const publish = (event: CompanionChatTurnEvent): void => {
      if (event.type === 'turn.tool_call' && event.toolCallId) {
        openToolCalls.set(event.toolCallId, event.toolName);
      } else if (event.type === 'turn.tool_result' && event.toolCallId) {
        openToolCalls.delete(event.toolCallId);
      }
      this.store.eventPublisher.publishEvent(
        `companion-chat.${event.type}`,
        event,
        // Never unfiltered: with no stream open the gateway would deliver the turn to every client.
        // Streams register as `companion-chat:<sessionId>:<suffix>`, so the prefix reaches every
        // reader of this session, including one that opens later, and no one else's.
        { clientIdPrefix: `companion-chat:${session.meta.id}:` },
      );
      // In-process tap (e.g. the HA SSE route); a throwing listener must not break the turn.
      try { onTurnEvent?.(event); } catch { /* isolate listener */ }
    };

    // Build user-message envelope for turn.started
    const userMsg = this.store.transcript(session).find((m) => m.id === userMessageId);
    const startEnvelope: ConversationMessageEnvelope = {
      sessionId,
      messageId: userMessageId,
      body: userMsg?.content ?? '',
      source: 'companion-chat-user',
      timestamp: userMsg?.createdAt ?? Date.now(),
      ...(userMsg?.attachments?.length ? { attachments: userMsg.attachments } : {}),
    };

    let assistantContent = '';
    // The tail not yet committed to the conversation history (completed tool
    // rounds commit as they finish), what a cancel or failure hands to the
    // model-facing history so later turns can reason about the interruption.
    let uncommittedContent = '';
    // A round that ended in tool calls: the next round's text starts a new paragraph,
    // so the reply does not run two rounds' sentences together ("first.Sorting").
    let roundEnded = false;
    const assistantMessageId = randomUUID();
    let writer: TurnHistoryWriter | null = null;

    const finalizeCancelled = (): void => finalizeCancelledTurn({
      sessionId,
      turnId,
      assistantMessageId,
      userMessageId,
      getAssistantContent: () => assistantContent,
      getUncommittedContent: () => uncommittedContent,
      commitPartialToHistory: (content) => { writer?.addAssistantMessage(content); },
      openToolCalls,
      wasCancelRequested: () => scope.activeTurn.cancelRequested,
      isShutdown: () => this.store.disposed,
      publish,
      persistPartial: (message) => {
        const history = writer?.entriesToSave();
        return this.store.recordReply(session, { ...message, ...(history ? { modelHistory: history } : {}) });
      },
      resolveReply: (extra) => this.store.resolvePendingReply(userMessageId, { messageId: userMessageId, ...extra, error: 'Turn cancelled' }),
      settle: scope.settle,
    });

    let decisionRoute: DecisionRouterRouteInfo | undefined;
    // Failover moves this turn made, their [Failover] lines, and why it stopped when nothing was left to try.
    const failoverMoves: { readonly from: string; readonly to: string; readonly because: string }[] = [];
    const failoverLines: string[] = [];
    let failoverStop: string | undefined;
    // What the failure row says about this turn: the requests to the model that failed last, and what its tools changed.
    const turnAttempts = new TurnAttemptRecord();
    const turnChanges = new TurnChangeRecord();
    let actualUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // The turn's environment in the chat's project, from the host's one turn assembly; released when the turn ends.
    let environment: CompanionTurnEnvironment | undefined;
    // The project this turn works in, taken as it starts: a move of the chat to another project while it runs takes
    // effect for the next turn; this one finishes where it started, its decisions and its files that project's.
    let turnProject = session.meta.project;

    /**
     * A turn that changed something and then failed, was cancelled or was cut off by the daemon's stop ends as every
     * turn does: its session bound to its project's checkpoint store, then TURN_ERROR or TURN_CANCEL, which that store
     * snapshots as a terminal turn's are. Its changes are its own checkpoint, never the next turn's.
     */
    const checkpointUnfinishedTurn = (ended: { readonly error: unknown } | 'cancelled'): void => {
      if (!environment || !turnProject) return;
      const changed = turnChanges.changes;
      if (changed.files.length + changed.commands + changed.messages + changed.unknown === 0) return;
      try {
        environment.afterTurn({ sessionId, turnId });
        const context = { sessionId, traceId: `${sessionId}:${turnId}`, source: 'companion-chat' };
        if (this.runtimeBus && ended === 'cancelled') emitTurnCancel(this.runtimeBus, context, { turnId, stopReason: 'cancelled' });
        else if (this.runtimeBus && ended !== 'cancelled') emitTurnError(this.runtimeBus, context, { turnId, error: summarizeError(ended.error), stopReason: 'unexpected_error' });
      } catch (error) {
        logger.warn('[companion-chat] an unfinished turn\'s checkpoint was not asked for', { sessionId, error: summarizeError(error) });
      }
    };

    try {
      // Inside the try so a throwing publisher still releases the slot and drains the queue.
      session.activeTurn = scope.activeTurn;
      if (session.turnStartMarked === userMessageId) delete session.turnStartMarked;
      else this.store.markTurn(session, userMessageId, 'started');
      publish({ type: 'turn.started', sessionId, messageId: userMessageId, turnId, envelope: startEnvelope });
      const conversation = await prepareConversation();
      environment = this.turnEnvironment?.(turnProject);
      // A chat with no project is given one on the first call that needs somewhere to work (placeChat below): from
      // then on the turn runs in that project's environment.
      let toolRegistry = environment?.registry ?? this.toolRegistry;
      let turnHooks = environment ? environment.toolCallHooks ?? null : this.hookDispatcher;
      const environmentReady = (): Promise<void> => environment?.ready?.() ?? Promise.resolve();
      // The facts every turn is told, in the host channel a terminal turn uses: the folder it works in, the system,
      // today's date and the repository there (read once per chat, kept with its conversation). A chat with no project
      // works in no folder (never the daemon's own): it is told so, and nothing is read there.
      if (environment && !turnProject) {
        conversation.hostInstructions.set('environment', `${environmentBlock(placelessEnvironment(), new Date())}\n${SCREENLESS_TURN_LINE}`);
        conversation.hostInstructions.clear('knowledge');
      } else if (environment) {
        conversation.hostInstructions.set('environment', `${environmentBlock(await sessionEnvironment(conversation, environment.workingDirectory), new Date())}\n${SCREENLESS_TURN_LINE}`);
        // The turn's knowledge, as a terminal turn in the project is given it (agents/orchestrator.ts turnKnowledge):
        // the owner's memory for this project and their own, the project's code context when it is on. A record given
        // on an earlier turn of this chat is not given again.
        const knowledge = await environment.knowledge?.({
          task: userMsg?.content ?? '', conversationTail: conversation.getMessagesForLLM(),
          alreadyInjectedIds: session.knowledgeGiven ?? [], turn: (session.knowledgeTurns = (session.knowledgeTurns ?? 0) + 1), contextWindow: 0,
        });
        if (knowledge) {
          conversation.hostInstructions.set('knowledge', knowledge.block);
          session.knowledgeGiven = [...(session.knowledgeGiven ?? []), ...knowledge.injectedIds];
        } else conversation.hostInstructions.clear('knowledge');
      }
      const history = new TurnHistoryWriter(conversation, (name, args) => toolCallActivity(toolRegistry?.definitionOf(name)?.activity, args));
      writer = history;

      // Route the turn through HostedHarnessManager when this chat or the
      // active model's `provider.harnesses` entry selects a hosted CLI harness
      // (e.g. Claude Code, Codex, Antigravity, OpenCode, ACP), enforcing strict
      // cross-provider safety and stopping stale CLI subprocesses on native fallback.
      const resolvedTarget = this.resolveCompanionHarnessTarget(session.meta, route);
      const selectedHarness: HostedHarnessSelectionId = resolvedTarget.harness;
      if (selectedHarness === 'native' && session.harnessSession) {
        const staleHarness = session.harnessSession;
        session.harnessSession = null;
        session.harnessSessionId = null;
        session.harnessSessionModel = undefined;
        await staleHarness.stop().catch(() => {});
      }
      if (selectedHarness !== 'native') {
        if (!turnProject) {
          const placed = await this.placeChat(session, userMsg?.content ?? '', abortSignal);
          if (abortSignal.aborted) {
            finalizeCancelled();
            checkpointUnfinishedTurn('cancelled');
            return;
          }
          if ('refused' in placed) {
            assistantContent = placed.refused;
            uncommittedContent = placed.refused;
            publish({ type: 'turn.delta', sessionId, turnId, delta: placed.refused });
            history.addAssistantMessage(assistantContent);
            const now = Date.now();
            const modelHistory = history.entriesToSave();
            this.store.recordReply(session, {
              id: assistantMessageId,
              sessionId,
              role: 'assistant',
              content: assistantContent,
              attachments: [],
              createdAt: now,
              inReplyTo: userMessageId,
              metadata: { harness: selectedHarness },
              ...(modelHistory ? { modelHistory } : {}),
            });
            const refusedEnvelope: ConversationMessageEnvelope = {
              sessionId,
              messageId: assistantMessageId,
              body: assistantContent,
              source: 'companion-chat-assistant',
              timestamp: now,
              metadata: { harness: selectedHarness },
            };
            publish({ type: 'turn.completed', sessionId, turnId, assistantMessageId, envelope: refusedEnvelope });
            this.store.resolvePendingReply(userMessageId, { messageId: userMessageId, assistantMessageId, response: assistantContent });
            return;
          }
          const previous = environment;
          turnProject = placed.folder;
          environment = this.turnEnvironment?.(placed.folder);
          void previous?.release().catch(() => { /* the own folder's environment stays made */ });
          toolRegistry = environment?.registry ?? this.toolRegistry;
          turnHooks = environment ? environment.toolCallHooks ?? null : this.hookDispatcher;
          const said = `${placed.said}\n\n`;
          uncommittedContent += said;
          assistantContent += said;
          publish({ type: 'turn.delta', sessionId, turnId, delta: said });
        }
        let harnessStreamed = false;
        const harnessOutput = await this.executeHostedHarnessTurn({
          session,
          harnessId: selectedHarness,
          ...(resolvedTarget.model !== undefined ? { model: resolvedTarget.model } : {}),
          turnRoute: route,
          promptText: userMsg?.content ?? '',
          turnId,
          cwd: turnProject,
          abortSignal,
          publish,
          onDelta: (delta) => {
            harnessStreamed = true;
            uncommittedContent += delta;
            assistantContent += delta;
          },
        });
        if (abortSignal.aborted) {
          finalizeCancelled();
          checkpointUnfinishedTurn('cancelled');
          return;
        }
        if (harnessOutput && !harnessStreamed) {
          uncommittedContent += harnessOutput;
          assistantContent += harnessOutput;
          publish({ type: 'turn.delta', sessionId, turnId, delta: harnessOutput });
        }
        history.addAssistantMessage(assistantContent);
        const now = Date.now();
        const modelHistory = history.entriesToSave();
        this.store.recordReply(session, {
          id: assistantMessageId,
          sessionId,
          role: 'assistant',
          content: assistantContent,
          attachments: [],
          createdAt: now,
          inReplyTo: userMessageId,
          metadata: { harness: selectedHarness },
          ...(modelHistory ? { modelHistory } : {}),
        });
        const completedEnvelope: ConversationMessageEnvelope = {
          sessionId,
          messageId: assistantMessageId,
          body: assistantContent,
          source: 'companion-chat-assistant',
          timestamp: now,
          metadata: { harness: selectedHarness },
        };
        publish({ type: 'turn.completed', sessionId, turnId, assistantMessageId, envelope: completedEnvelope });
        environment?.afterTurn({ sessionId, turnId });
        if (this.runtimeBus && environment) {
          emitTurnCompleted(this.runtimeBus, { sessionId, traceId: `${sessionId}:${turnId}`, source: `hosted-harness:${selectedHarness}` }, { turnId, response: assistantContent, stopReason: assistantContent ? 'completed' : 'empty_response' });
        }
        this.store.resolvePendingReply(userMessageId, { messageId: userMessageId, assistantMessageId, response: assistantContent });
        return;
      }

      // A provider failure moves the turn along provider.fallbackModels (providers/failover.ts); the
      // reply's metadata says which model answered, and a stop says why on the error.
      const registry = this.failoverRegistry;
      const currentModel = (): TurnFailoverModel => {
        if (route.model === null || route.provider === null) {
          const selected = registry!.getCurrentModel();
          return { registryKey: selected.registryKey, provider: selected.provider, displayName: selected.displayName };
        }
        const registryKey = route.model.startsWith(`${route.provider}:`) ? route.model : `${route.provider}:${route.model}`;
        return { registryKey, provider: route.provider, displayName: route.model };
      };
      const turnFailover = registry ? createTurnFailover({
        registry,
        fallbackOrder: () => readFallbackOrder(this.configManager?.get('provider.fallbackModels')),
        current: currentModel,
        switchTo: (choice) => {
          failoverMoves.push({ from: currentModel().registryKey, to: choice.registryKey, because: choice.because });
          route = { ...route, provider: choice.provider, model: choice.registryKey.slice(choice.registryKey.indexOf(':') + 1) };
        },
        notify: (line, level) => {
          if (level === 'error') failoverStop = line;
          else failoverLines.push(line);
        },
        describeCost: (from, to) => describeFailoverCost((modelId, providerId) => registry.resolveModelPricing(modelId, providerId), from, to),
      }) : undefined;

      // What one request of this turn cost, recorded by the daemon as this chat's (Money, Spending; runtime/cost/model-usage.ts).
      const noteTurnUsage = (usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined }): void => {
        let provider = route.provider ?? undefined;
        let model = route.model ?? undefined;
        if ((provider === undefined || model === undefined) && registry) {
          const chosen = currentModel();
          provider = chosen.provider;
          model = chosen.registryKey.slice(chosen.registryKey.indexOf(':') + 1);
        } else if (provider !== undefined && model !== undefined && model.startsWith(`${provider}:`)) {
          model = model.slice(provider.length + 1);
        }
        noteModelUsage({
          at: Date.now(), ...(provider !== undefined ? { provider } : {}), ...(model !== undefined ? { model } : {}), sessionId,
          source: `chat "${spendingName(session.meta.title) || 'untitled'}"`,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0,
        });
      };

      // The text a failed attempt streamed is not the answer: the next model's replaces it.
      let attemptBase = '';
      // One request of the turn. The closing request after the round limit asks
      // for an answer without tools, under the finalizer prompt.
      const request = async ({ tools, signal, onDelta }: TurnRequest): Promise<TurnModelResponse> => {
        uncommittedContent = '';
        attemptBase = assistantContent;
        // The history and, when set, the host channel's facts (as a terminal turn's request carries them).
        const stream = this.provider.chatStream([...(environment ? conversation.getMessagesForRequest() : conversation.getMessagesForLLM())], {
          routingContext: { sessionId, turnId, ...(tools && userMsg ? { prompt: userMsg.content } : {}) },
          systemPrompt: appendGoodVibesRuntimeAwarenessPrompt(tools
            ? route.systemPrompt
            : [route.systemPrompt, TOOL_EXHAUSTION_FINALIZER_PROMPT].filter(Boolean).join('\n\n')),
          model: route.model,
          provider: route.provider,
          reasoningEffort: route.reasoningEffort,
          // Core tools in full, the rest one line each (tool_schema loads them), read per request.
          ...(tools ? { tools: toolRegistry?.getModelToolDefinitions() ?? [] } : {}),
          abortSignal: signal,
        });
        let content = '';
        const toolCalls: ToolCall[] = [];
        for await (const chunk of stream) {
          if (signal.aborted) break;
          switch (chunk.type) {
            case 'text_delta': {
              const delta = chunk.delta ?? '';
              content += delta;
              onDelta(delta);
              break;
            }
            case 'tool_call': {
              if (!tools) break;
              const toolCallId = chunk.toolCallId ?? '';
              const toolName = chunk.toolName ?? '';
              const toolInput = (chunk.toolInput ?? {}) as Record<string, unknown>;
              // Shown (turn.tool_call) once the round's calls are projected below: a projected call is what every
              // client, the history and the gate see (a secret input hidden), never the model's raw arguments.
              if (toolCallId && toolName) toolCalls.push({ id: toolCallId, name: toolName, arguments: toolInput });
              else publish({ type: 'turn.tool_call', sessionId, turnId, toolCallId, toolName, toolInput });
              break;
            }
            case 'tool_result': {
              if (!tools) break;
              publish({
                type: 'turn.tool_result',
                sessionId,
                turnId,
                toolCallId: chunk.toolCallId ?? '',
                toolName: chunk.toolName ?? '',
                result: chunk.result ?? null,
                isError: chunk.isError ?? false,
              });
              break;
            }
            case 'error':
              // The failure itself when the stream kept it, so a provider failure can fail over.
              throw chunk.failure instanceof Error ? chunk.failure : new Error(chunk.error ?? 'Provider streaming error');
            case 'done':
              if (chunk.decisionRoute) decisionRoute = chunk.decisionRoute;
              if (chunk.usage) {
                actualUsage = {
                  inputTokens: actualUsage.inputTokens + chunk.usage.inputTokens,
                  outputTokens: actualUsage.outputTokens + chunk.usage.outputTokens,
                  cacheReadTokens: actualUsage.cacheReadTokens + (chunk.usage.cacheReadTokens ?? 0),
                  cacheWriteTokens: actualUsage.cacheWriteTokens + (chunk.usage.cacheWriteTokens ?? 0),
                };
                noteTurnUsage(chunk.usage);
              }
              break;
          }
        }
        if (toolCalls.length === 0 || !toolRegistry) return { content, toolCalls };
        // The registry projects each call before anything keeps or shows it, as a terminal turn does
        // (core/tool-input-ingress.ts); execution reuses these projections, and they are released after it.
        const batch = await projectToolInputBatch(toolRegistry, toolCalls, { signal });
        projectedBatches.push(batch);
        for (const call of batch.calls) {
          const activity = toolCallActivity(toolRegistry.definitionOf(call.name)?.activity, call.arguments);
          publish({ type: 'turn.tool_call', sessionId, turnId, toolCallId: call.id, toolName: call.name, toolInput: call.arguments, ...(activity ? { activity } : {}) });
        }
        return { content, toolCalls: [...batch.calls] };
      };
      const projectedBatches: Array<{ release(): Promise<void> }> = [];

      try {
        await runTurn({
          signal: abortSignal,
          request: async (turnRequest) => {
            turnAttempts.sent(`${route.provider ?? ''}:${route.model ?? ''}`, Date.now());
            const response = await request(turnRequest);
            turnAttempts.answered();
            return response;
          },
          ...(turnFailover ? {
            failoverAvailable: () => turnFailover.available(),
            failOver: (error: unknown) => {
              const moved = turnFailover(error);
              if (moved) { assistantContent = attemptBase; uncommittedContent = ''; }
              return moved;
            },
          } : {}),
          conversation: {
            addAssistantMessage: (content, options) => {
              history.addAssistantMessage(content, options);
              if (!options?.toolCalls?.length) uncommittedContent = '';
              else roundEnded = true;
            },
            addToolResults: (results) => {
              history.addToolResults(results);
              attachToolResultImages(conversation, results, this.modelReadsImages?.(route) ?? false);
              uncommittedContent = '';
            },
          },
          ...(toolRegistry ? {
            // The project's hooks are read and its checkpoint baseline taken before the first call changes anything.
            executeTools: async (calls: ToolCall[], { signal, onSettled }: { signal: AbortSignal; onSettled(result: ToolResult): void }) => {
              // A chat with no project never works in the daemon's own folder: the owner's own message gets the chat
              // its own project here, on the first call that needs one; anyone else's changes nothing.
              if (!turnProject && calls.some((call) => callNeedsProject(call.name, call.arguments))) {
                const placed = await this.placeChat(session, userMsg?.content ?? '', signal);
                if ('refused' in placed) {
                  return calls.map((call) => {
                    const refused: ToolResult = { callId: call.id, success: false, error: placed.refused };
                    publish({ type: 'turn.tool_result', sessionId, turnId, toolCallId: call.id, toolName: call.name, result: placed.refused, isError: true });
                    onSettled(refused);
                    return refused;
                  });
                }
                const previous = environment;
                turnProject = placed.folder;
                environment = this.turnEnvironment?.(placed.folder);
                void previous?.release().catch(() => { /* the own folder's environment stays made */ });
                toolRegistry = environment?.registry ?? this.toolRegistry;
                turnHooks = environment ? environment.toolCallHooks ?? null : this.hookDispatcher;
                if (environment) conversation.hostInstructions.set('environment', `${environmentBlock(await sessionEnvironment(conversation, environment.workingDirectory), new Date())}\n${SCREENLESS_TURN_LINE}`);
                // Its first answer says where its files are (and the chat's row, from its project).
                const said = `${placed.said}\n\n`;
                uncommittedContent += said;
                assistantContent += said;
                publish({ type: 'turn.delta', sessionId, turnId, delta: said });
              }
              const registryNow = toolRegistry;
              if (!registryNow) return [];
              return environmentReady().then(() => executeCompanionToolCalls(
                {
                  toolRegistry: registryNow,
                  permissionManager: this.permissionManager,
                  hookDispatcher: turnHooks,
                  runtimeBus: this.runtimeBus,
                  configManager: this.configManager,
                  autonomousSource: () => ({ goal: userMsg?.content ?? '', criteria: [] }),
                  // Every decision on this chat's calls is made for its project (rules, folder trust, "in this project").
                  ...(turnProject ? { workingDirectory: turnProject } : {}),
                  // Its model acts for whoever made the chat (a member's, a device's chat: theirs), whoever sent the message.
                  maker: makerActorOf(session.meta),
                },
                calls,
                publish,
                sessionId,
                turnId,
                {
                  signal,
                  onSettled: (result) => {
                    turnChanges.note(calls, [result], (name) => registryNow.definitionOf(name));
                    onSettled(result);
                  },
                },
              ));
            },
          } : {}),
        }, {
          speaker: 'owner',
          budget: { turns: COMPANION_MAX_TOOL_ROUNDS },
          completion: { maxRejectedDrafts: 0 },
          delegates: 'return',
          sink: {
            delta: (raw) => {
              const delta = roundEnded && assistantContent.length > 0 && !/\s$/.test(assistantContent) ? `\n\n${raw}` : raw;
              roundEnded = false;
              uncommittedContent += delta;
              assistantContent += delta;
              publish({ type: 'turn.delta', sessionId, turnId, delta });
            },
            unrunCalls: (calls, reason) => {
              for (const call of calls) {
                publish({ type: 'turn.tool_result', sessionId, turnId, toolCallId: call.id, toolName: call.name, result: reason, isError: true });
              }
            },
          },
        });
      } finally {
        // Every projection this turn made, run or not, is released once the turn is over.
        await Promise.allSettled(projectedBatches.splice(0).map((batch) => batch.release()));
      }

      // A detected abort (user cancel, session close, or shutdown) where the
      // provider ended its stream gracefully instead of throwing: finalize as
      // a cancellation, persist the honest partial and emit the terminal
      // turn.cancelled, never record it as a successful complete reply.
      if (abortSignal.aborted) {
        finalizeCancelled();
        checkpointUnfinishedTurn('cancelled');
        return;
      }

      const now = Date.now();
      const modelHistory = history.entriesToSave();
      this.store.recordReply(session, {
        id: assistantMessageId,
        sessionId,
        role: 'assistant',
        ...(decisionRoute || failoverMoves.length > 0 ? {
          metadata: {
            ...(decisionRoute ? { decisionRoute, usage: actualUsage } : {}),
            // Which model answered after a provider failure, and the [Failover] lines that say so.
            ...(failoverMoves.length > 0 ? { failover: { moves: failoverMoves, answeredBy: failoverMoves[failoverMoves.length - 1]!.to, notices: failoverLines } } : {}),
          },
        } : {}),
        content: assistantContent,
        attachments: [],
        createdAt: now,
        inReplyTo: userMessageId,
        ...(modelHistory ? { modelHistory } : {}),
      });

      const completedEnvelope: ConversationMessageEnvelope = {
        sessionId,
        messageId: assistantMessageId,
        body: assistantContent,
        source: 'companion-chat-assistant',
        timestamp: now,
        ...(failoverMoves.length > 0 ? { metadata: { failover: { moves: failoverMoves, answeredBy: failoverMoves[failoverMoves.length - 1]!.to, notices: failoverLines } } } : {}),
      };

      publish({ type: 'turn.completed', sessionId, turnId, assistantMessageId, envelope: completedEnvelope });
      // The turn ends as every turn does: its session bound to its project's checkpoint store, then TURN_COMPLETED on
      // the daemon's bus, which that store snapshots (the project's files, when the turn changed them).
      environment?.afterTurn({ sessionId, turnId });
      if (this.runtimeBus && environment) {
        emitTurnCompleted(this.runtimeBus, { sessionId, traceId: `${sessionId}:${turnId}`, source: 'companion-chat' }, { turnId, response: assistantContent, stopReason: assistantContent ? 'completed' : 'empty_response' });
      }
      this.store.resolvePendingReply(userMessageId, { messageId: userMessageId, assistantMessageId, response: assistantContent });
    } catch (err: unknown) {
      if (!abortSignal.aborted) {
        // A provider failure with nothing left in the fallback order says why nothing else was tried.
        this.recordFailedTurn(session, {
          error: err, ...(failoverStop ? { failoverStop } : {}), turnId, userMessageId, assistantMessageId, writer,
          assistantContent, uncommittedContent, publish, attempts: turnAttempts, changes: turnChanges.changes,
        });
        checkpointUnfinishedTurn({ error: err });
      } else {
        finalizeCancelled();
        checkpointUnfinishedTurn('cancelled');
      }
    } finally {
      // Release the active-turn slot only if this turn still owns it (a newer
      // concurrent turn may have taken it), detach the session-abort chain,
      // and settle for any exit path that did not run finalizeCancelled
      // (resolve is idempotent, a second call is a no-op).
      if (session.activeTurn === scope.activeTurn) { session.activeTurn = null; session.activeTurnClient = undefined; }
      // A reply whose save failed is in memory only: the turn stays marked as
      // started, so a daemon that stops before the next save of this chat
      // shows the question as cut off on reload instead of silently unanswered.
      if (!this.store.replyUnsaved(session, userMessageId)) this.store.markTurn(session, userMessageId, 'ended');
      scope.detach();
      scope.settle({ partialPersisted: false });
      // The project's environment stays made for the next turn there; this turn lets go of it.
      void environment?.release().catch((error: unknown) => {
        logger.warn('[companion-chat] a turn\'s environment was not released', { sessionId, error: summarizeError(error) });
      });
      // Drain: a queued send (or a steer that jumped the queue) starts now.
      this.startNextTurn(session);
    }
  }

  private resolveCompanionHarnessTarget(
    sessionMeta: CompanionChatSession,
    turnRoute?: QueuedCompanionTurn['route'],
  ): {
    readonly harness: HostedHarnessSelectionId;
    readonly model?: string | undefined;
  } {
    let activeProvider: string | undefined =
      (typeof turnRoute?.provider === 'string' && turnRoute.provider.trim() ? turnRoute.provider.trim() : undefined)
      ?? (typeof sessionMeta.provider === 'string' && sessionMeta.provider.trim() ? sessionMeta.provider.trim() : undefined);
    let activeModel: string | undefined =
      (typeof turnRoute?.model === 'string' && turnRoute.model.trim() ? turnRoute.model.trim() : undefined)
      ?? (typeof sessionMeta.model === 'string' && sessionMeta.model.trim() ? sessionMeta.model.trim() : undefined);
    if (!activeProvider || !activeModel) {
      try {
        const current = this.failoverRegistry?.getCurrentModel?.();
        if (current) {
          if (!activeProvider) activeProvider = current.provider;
          if (!activeModel) activeModel = current.registryKey;
        }
      } catch {
        // Fall back to config when no registry model is active.
      }
    }
    if (!activeModel) {
      const cfgModel = this.configManager?.get('provider.model');
      if (typeof cfgModel === 'string' && cfgModel.trim()) activeModel = cfgModel.trim();
    }

    const providerHarnesses = this.configManager?.get('provider.harnesses') as ProviderHarnessRoutingMap | undefined;
    const legacyDefaultHarness = this.configManager?.get('provider.harness') as HostedHarnessSelectionId | undefined;
    const explicitHarness = sessionMeta.harness !== undefined
      ? (isHarnessPaused(sessionMeta.harness) ? 'native' : sessionMeta.harness)
      : undefined;
    const resolvedHarness = resolveHarnessForProvider({
      ...(explicitHarness !== undefined ? { explicitHarness } : {}),
      ...(providerHarnesses !== undefined ? { providerHarnesses } : {}),
      ...(legacyDefaultHarness !== undefined ? { legacySessionHarness: legacyDefaultHarness } : {}),
      ...(activeProvider !== undefined ? { provider: activeProvider } : {}),
      ...(activeModel !== undefined ? { model: activeModel } : {}),
    });

    if (resolvedHarness === 'native') {
      return { harness: 'native' };
    }
    if (activeProvider || activeModel) {
      assertProviderCompatibleWithHarness(resolvedHarness, activeProvider, activeModel);
    }
    const compatModel = resolveModelForHostedHarness(resolvedHarness, {
      provider: activeProvider,
      model: activeModel,
    });
    return {
      harness: resolvedHarness,
      ...(compatModel !== undefined ? { model: compatModel } : {}),
    };
  }

  private async executeHostedHarnessTurn(input: {
    readonly session: InternalSession;
    readonly harnessId: HostedHarnessId;
    readonly model?: string | undefined;
    readonly turnRoute?: QueuedCompanionTurn['route'] | undefined;
    readonly promptText: string;
    readonly turnId: string;
    readonly cwd: string;
    readonly abortSignal: AbortSignal;
    readonly publish: (event: CompanionChatTurnEvent) => void;
    readonly onDelta: (delta: string) => void;
  }): Promise<string> {
    const manager = this.hostedHarnesses;
    if (!manager) {
      throw new Error(`Hosted CLI harness "${input.harnessId}" cannot run: no HostedHarnessManager is configured on this daemon.`);
    }
    const { session, harnessId, model, promptText, turnId, cwd, abortSignal, publish, onDelta } = input;
    const sessionId = session.meta.id;
    const readPermissionMode = (): GatePresetName => effectivePermissionMode(
      this.configManager?.get('permissions.mode'),
      this.configManager?.get('behavior.autoApprove') === true,
    );

    const turnParty = turnInputParty();
    const turnModeOwner = currentExecutionModeOwner();
    this.activeHarnessTurnParty.set(sessionId, turnParty);
    if (turnModeOwner) this.activeHarnessTurnModeOwner.set(sessionId, turnModeOwner);
    else this.activeHarnessTurnModeOwner.delete(sessionId);

    try {
      let harnessSession: HostedHarnessSession | null = session.harnessSession ?? null;
      if (harnessSession && session.harnessSessionId === harnessId && session.harnessSessionModel === model) {
        const snap = harnessSession.snapshot();
        if (snap.state === 'stopped' || snap.state === 'failed' || snap.cwd !== cwd) {
          session.harnessSession = null;
          session.harnessSessionId = null;
          session.harnessSessionModel = undefined;
          await harnessSession.stop().catch(() => {});
          harnessSession = null;
        }
      } else if (harnessSession) {
        session.harnessSession = null;
        session.harnessSessionId = null;
        session.harnessSessionModel = undefined;
        await harnessSession.stop().catch(() => {});
        harnessSession = null;
      }

      if (!harnessSession) {
        if (abortSignal.aborted || this.store.disposed || session.meta.status === 'closed') {
          return '';
        }
        const approvalHandler = createDaemonHostedHarnessApprovalHandler({
          sessionId,
          getPermissionMode: readPermissionMode,
          permissionManager: this.permissionManager ?? {
            checkDetailed: async (toolName) => ({
              approved: false,
              persisted: false,
              sourceLayer: 'runtime_mode',
              reasonCode: 'mode_denied',
              detail: `Permission manager is unavailable; refusing ${toolName}.`,
              analysis: {
                classification: 'hosted-harness:unavailable',
                riskLevel: 'high',
                summary: `Refused ${toolName}: no permission manager configured.`,
                reasons: ['No permission manager is configured for this companion chat session.'],
              },
            }),
          },
          requestApproval: this.requestApproval ?? (async () => ({
            approved: false,
            reason: 'No interactive approval broker is attached to this companion chat session.',
          })),
          workspaceRoot: cwd,
          sandboxEnabled: () => this.configManager?.get('sandbox.enabled'),
          getTurnAbortSignal: () => session.activeTurn?.controller.signal ?? session.abortController.signal,
          getTurnInputParty: () => (
            this.activeHarnessTurnParty.get(sessionId)
              ?? { party: 'other', who: 'an unsolicited harness request outside an active turn' }
          ),
          getExecutionModeOwner: () => this.activeHarnessTurnModeOwner.get(sessionId) ?? currentExecutionModeOwner(),
          ...(this.userRuleStore !== undefined ? { userRuleStore: this.userRuleStore } : {}),
        });

        const started = await manager.start({
          harness: harnessId,
          cwd,
          title: `Chat ${session.meta.title || sessionId} (${harnessId})`,
          approvalMode: 'interactive',
          permissionMode: readPermissionMode(),
          ...(model !== undefined ? { model } : {}),
          approvalHandler,
        });

        const latestMeta = this.store.sessions.get(sessionId)?.meta;
        let currentTarget: { readonly harness: HostedHarnessSelectionId; readonly model?: string | undefined } | null = null;
        let postStartError: unknown;
        if (latestMeta && !abortSignal.aborted && !this.store.disposed && latestMeta.status !== 'closed') {
          try {
            currentTarget = this.resolveCompanionHarnessTarget(latestMeta, input.turnRoute);
          } catch (err) {
            postStartError = err;
          }
        }
        if (
          abortSignal.aborted
          || this.store.disposed
          || !latestMeta
          || latestMeta.status === 'closed'
          || postStartError !== undefined
          || currentTarget?.harness !== harnessId
          || currentTarget.model !== model
        ) {
          await started.stop().catch(() => {});
          if (abortSignal.aborted) return '';
          if (postStartError !== undefined) throw postStartError;
          throw new Error(`Chat session ${sessionId} changed state while starting harness "${harnessId}".`);
        }
        session.harnessSession = started;
        session.harnessSessionId = harnessId;
        session.harnessSessionModel = model;
        harnessSession = started;
      }

      const onAbort = (): void => {
        void harnessSession?.interrupt().catch(() => false);
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      let streamed = '';
      let streamedTruncated = false;
      const openSyntheticToolCalls = new Map<string, string[]>();
      const unsubscribe = harnessSession.subscribe((event: HostedHarnessEvent) => {
        switch (event.type) {
          case 'text.delta': {
            let deltaToEmit = '';
            if (!streamedTruncated) {
              const room = HARNESS_OUTPUT_CAP_CHARS - streamed.length;
              if (room <= 0) {
                streamedTruncated = true;
                deltaToEmit = HARNESS_OUTPUT_TRUNCATION_MARKER;
              } else if (event.text.length <= room) {
                streamed += event.text;
                deltaToEmit = event.text;
              } else {
                streamed += event.text.slice(0, room);
                streamedTruncated = true;
                deltaToEmit = `${event.text.slice(0, room)}${HARNESS_OUTPUT_TRUNCATION_MARKER}`;
              }
            }
            if (deltaToEmit) {
              onDelta(deltaToEmit);
              publish({ type: 'turn.delta', sessionId, turnId, delta: deltaToEmit });
            }
            break;
          }
          case 'tool.started': {
            let toolCallId = event.toolCallId;
            if (!toolCallId) {
              toolCallId = `harness-tool-${randomUUID().slice(0, 8)}`;
              const queue = openSyntheticToolCalls.get(event.toolName);
              if (queue) queue.push(toolCallId);
              else openSyntheticToolCalls.set(event.toolName, [toolCallId]);
            }
            publish({
              type: 'turn.tool_call',
              sessionId,
              turnId,
              toolCallId,
              toolName: `${event.harnessId}:${event.toolName}`,
              toolInput: event.summary ? { summary: event.summary } : {},
            });
            break;
          }
          case 'tool.completed': {
            let toolCallId = event.toolCallId;
            if (!toolCallId) {
              const queue = openSyntheticToolCalls.get(event.toolName);
              toolCallId = queue?.shift() ?? `harness-tool-${event.toolName}`;
              if (queue && queue.length === 0) openSyntheticToolCalls.delete(event.toolName);
            }
            publish({
              type: 'turn.tool_result',
              sessionId,
              turnId,
              toolCallId,
              toolName: `${event.harnessId}:${event.toolName}`,
              result: event.summary ?? '',
              isError: !event.ok,
            });
            break;
          }
          default:
            break;
        }
      });

      try {
        const result = await harnessSession.prompt(promptText);
        const cappedStreamed = streamedTruncated
          ? `${streamed}${HARNESS_OUTPUT_TRUNCATION_MARKER}`
          : streamed;
        const rawFinalOutput = result.output || cappedStreamed;
        const alreadyCapped = rawFinalOutput.length === HARNESS_OUTPUT_CAP_CHARS + HARNESS_OUTPUT_TRUNCATION_MARKER.length
          && rawFinalOutput.endsWith(HARNESS_OUTPUT_TRUNCATION_MARKER);
        return rawFinalOutput.length > HARNESS_OUTPUT_CAP_CHARS && !alreadyCapped
          ? `${rawFinalOutput.slice(0, HARNESS_OUTPUT_CAP_CHARS)}${HARNESS_OUTPUT_TRUNCATION_MARKER}`
          : rawFinalOutput;
      } finally {
        unsubscribe();
        abortSignal.removeEventListener('abort', onAbort);
      }
    } finally {
      this.activeHarnessTurnParty.delete(sessionId);
      this.activeHarnessTurnModeOwner.delete(sessionId);
    }
  }

  /**
   * The error exit of a turn, recorded like a cancel: the partial text is
   * saved as a failed reply with the reason, the model-facing history gets the
   * partial and a failure note (so the next send is not two questions in a
   * row), and the waiter and every stream are told.
   */
  private recordFailedTurn(session: InternalSession, turn: {
    readonly error: unknown;
    /** Why the failover tried no other model, when it stopped. */
    readonly failoverStop?: string | undefined;
    /** The requests to the model that failed last, and what the turn's tools changed. */
    readonly attempts: TurnAttemptRecord;
    readonly changes: TurnChanges;
    readonly turnId: string;
    readonly userMessageId: string;
    readonly assistantMessageId: string;
    readonly writer: TurnHistoryWriter | null;
    readonly assistantContent: string;
    readonly uncommittedContent: string;
    readonly publish: (event: CompanionChatTurnEvent) => void;
  }): void {
    const sessionId = session.meta.id;
    // The model keeps the provider's own words; the person is told what happened in plain ones.
    const raw = turn.error instanceof Error ? turn.error.message : String(turn.error);
    const modelReason = turn.failoverStop ? `${raw}\n${turn.failoverStop}` : raw;
    const stopped = turn.failoverStop?.replace(/^\[Failover\]\s*/, '');
    const normalized = normalizeError(turn.error);
    const providerFailed = normalized.provider !== undefined || normalized.source === 'provider';
    // The same reading a terminal's failure row draws; the provider's own words go to its details.
    const failure = readTurnFailure({
      turnId: turn.turnId,
      error: raw,
      stopReason: providerFailed ? 'provider_error' : 'unexpected_error',
      ...(normalized.statusCode !== undefined ? { status: normalized.statusCode } : {}),
      // The provider's own code (a conversation too long for the model, a content filter): the row says what it was.
      ...(normalized.providerCode ? { providerCode: normalized.providerCode } : {}),
      ...(normalized.provider ? { provider: normalized.provider, providerName: providerDisplayLabel(normalized.provider) } : {}),
      ...(providerFailed && turn.attempts.count > 0 ? { attempts: turn.attempts.count, attemptTimes: [...turn.attempts.times] } : {}),
      changes: turn.changes,
      fallbackOrderSet: readFallbackOrder(this.configManager?.get('provider.fallbackModels')).some((entry) => entry.trim().length > 0),
      ...(stopped ? { fallbackNote: stopped } : {}),
    });
    const reason = turnFailureText(failure);
    if (turn.writer) {
      turn.writer.dropHeld();
      turn.writer.addAssistantMessage(turn.uncommittedContent + turnFailureNote(modelReason));
    } else {
      // The turn failed before its history was ready; the next turn rebuilds it from the transcript.
      session.conversation = null;
    }
    const modelHistory = turn.writer?.entriesToSave();
    try {
      this.store.recordReply(session, {
        id: turn.assistantMessageId,
        sessionId,
        role: 'assistant',
        content: turn.assistantContent,
        attachments: [],
        createdAt: Date.now(),
        inReplyTo: turn.userMessageId,
        deliveryState: 'failed',
        failureReason: failure,
        ...(modelHistory ? { modelHistory } : {}),
      });
    } catch (error) {
      logger.warn('[companion-chat] recording a failed reply failed', { sessionId, error: summarizeError(error) });
    }
    // The waiter is answered first: a publisher that threw once may throw again.
    this.store.resolvePendingReply(turn.userMessageId, {
      messageId: turn.userMessageId,
      assistantMessageId: turn.assistantMessageId,
      ...(turn.assistantContent ? { response: turn.assistantContent } : {}),
      error: reason,
    });
    turn.publish({ type: 'turn.error', sessionId, turnId: turn.turnId, error: reason, assistantMessageId: turn.assistantMessageId });
  }
}
