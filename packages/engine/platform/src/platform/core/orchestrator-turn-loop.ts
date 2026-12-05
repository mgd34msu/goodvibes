/**
 * Main interactive turn loop coordinator for the orchestrator.
 */
import { decisionModelPolicyState } from '@goodvibes/engine/errors';
import type { AgentEvent } from '../../events/agents.js';
import type { ContractEvent } from '../../events/contract.js';
import { readRepeatStuck } from '../agents/orchestrator-observations.js';
import { describeIntake } from '../contract/intake-route.js';
import { selectedRoutingFiles } from '../providers/decision-router-context.js';
import { describeDecisionRoute, prepareDecisionRouterTurn } from '../providers/decision-router.js';
import { createTurnFailover, describeFailoverCost, readFallbackOrder } from '../providers/failover.js';
import { buildFallbackModelDefinition } from '../providers/fallback-model.js';
import { findModelDefinition } from '../providers/registry-models.js';
import {
  emitDraftWithdrawn,
  emitStreamEnd,
  emitStreamRetry,
  emitToolBatchReady,
  emitToolsDone,
  emitTurnError,
} from '../runtime/emitters/index.js';
import { describeAwaitingHandoffs } from '../sessions/orchestration/registry.js';
import { ProviderError, streamRetryFacts } from '../types/errors.js';
import { formatError, formatProviderError, summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { environmentBlock, sessionEnvironment } from './environment-block.js';
import {
  isNativeConversationTurn,
  readNativeConversationTurnActionSource,
  readNativeConversationTurnSelectedDiffContext,
  revalidateNativeConversationTurnScope,
} from './native-turn-scope.js';
import {
  bindContractSession,
  handleFinalResponseOutcome,
  handleToolResponseOutcome,
  holdSessionFinalResponse,
  type AnsweredBy,
  type ChatResponseWithReasoning,
} from './orchestrator-turn-helpers.js';
import { createTurnKnowledgeController } from './orchestrator-turn-knowledge.js';
import {
  PROGRESS_CHECK_RECENT_MESSAGES,
  TURN_HOST_KEYS,
  describeHeldForOwner,
  openVerificationStore,
  resolveEffectiveToolProfile,
  resolveTurnReasoning,
  type OrchestratorTurnLoopContext,
  type TurnFailoverMove,
} from './orchestrator-turn-loop-types.js';
import { attemptTurnModelRequest, type TurnAttemptMutableState } from './orchestrator-turn-request.js';
import { answerClaimsUndoneDelegatedWork, collectResponseDelegates, ResponseCompletionGuard, waitForResponseDelegates } from './response-completion.js';
import { publishTurnTerminal } from './turn-cancellation.js';
import { TURN_RETRY_DELAYS_MS, TurnEnded, runTurn, type TurnModelResponse } from './turn-loop.js';
import { createVerificationWriter, reportVerificationUsage } from './verification/writer.js';

export { openVerificationStore, type OrchestratorTurnLoopContext, type TurnFailoverMove };

export async function executeOrchestratorTurnLoop(context: OrchestratorTurnLoopContext): Promise<void> {
  const signal = context.getAbortSignal();
  const assertActiveTurn = (): void => {
    signal?.throwIfAborted();
    if (context.getAbortSignal() !== signal) {
      throw new DOMException('The turn changed while resolving its system prompt', 'AbortError');
    }
  };
  assertActiveTurn();
  const selectedModel = context.providerRegistry.getCurrentModel();
  const selectedProvider = context.providerRegistry.getForModel(selectedModel.registryKey, selectedModel.provider);
  const preparedDecisionRoute = await prepareDecisionRouterTurn(selectedProvider, {
    modelId: selectedModel.id,
    messages: context.conversation.getMessagesForLLM(),
    context: { sessionId: context.sessionId, turnId: context.turnId, prompt: context.text,
      selectedFiles: selectedRoutingFiles(isNativeConversationTurn() ? readNativeConversationTurnSelectedDiffContext()?.unifiedDiff : undefined) },
    ...(signal === undefined ? {} : { signal }), assertCurrent: assertActiveTurn,
    beforeAttempt: async () => {
      assertActiveTurn();
      if (isNativeConversationTurn()) await revalidateNativeConversationTurnScope();
      assertActiveTurn();
    },
  });
  assertActiveTurn();
  // Core tools in full, the rest as one-line entries loadable through tool_schema
  // (or lean codemode-first subset when tools.profile === 'codemode-first' and codemode is enabled).
  const initialCodemodeEnabled = context.configManager.get('tools.codemode.enabled') !== false;
  if (typeof context.toolRegistry.setCodemodeEnabled === 'function') {
    context.toolRegistry.setCodemodeEnabled(initialCodemodeEnabled);
  }
  const initialToolProfile = resolveEffectiveToolProfile(context.configManager);
  if (typeof context.toolRegistry.setToolProfile === 'function') {
    context.toolRegistry.setToolProfile(initialToolProfile);
  }
  const state: TurnAttemptMutableState = {
    // Mutable: a provider failure moves the rest of the turn to the next model of
    // the person's fallback order (turnFailover below), and every request after
    // it, the verification writer's included, reads these.
    model: preparedDecisionRoute?.model ?? selectedModel,
    provider: preparedDecisionRoute?.provider ?? selectedProvider,
    decisionRoute: preparedDecisionRoute,
    toolDefinitions: context.toolRegistry.getModelToolDefinitions(initialToolProfile),
    // The response's text as it arrives. It is provisional: a draft the
    // completion check sends back is withdrawn (its block is removed and the
    // next request streams afresh); interim text and an accepted answer stay.
    streamedText: '',
    streamBlockOpen: false,
    // One compact-and-retry per turn when the provider rejects a request
    // as exceeding the context window; a second rejection surfaces as an error.
    contextOverflowRetried: false,
    assertVerificationProvider: assertActiveTurn,
    // A sign-in move (OpenAI: subscription failed, API key answered) is told once per turn, not once per request.
    announcedSignInMoves: new Set<string>(),
  };
  const turnFailover = createTurnFailover({
    registry: context.providerRegistry,
    fallbackOrder: () => readFallbackOrder(context.configManager.get('provider.fallbackModels')),
    current: () => state.model,
    switchTo: (choice) => {
      const listed = findModelDefinition(choice.registryKey, context.providerRegistry.listModels());
      const next = listed ?? buildFallbackModelDefinition(choice.provider, choice.registryKey.slice(choice.registryKey.indexOf(':') + 1));
      const nextProvider = context.providerRegistry.getForModel(next.registryKey, choice.provider);
      context.onFailover?.({ fromRegistryKey: state.model.registryKey, fromProvider: state.model.provider, toRegistryKey: next.registryKey, toProvider: nextProvider.name, because: choice.because });
      state.provider = nextProvider;
      state.model = next;
      // The fallback model is asked directly; a decision route served the failed model only.
      state.decisionRoute = undefined;
    },
    notify: (line, level) => {
      // 'error' is the failover's stop: the turn's failure row says it, with this line in its details.
      if (level === 'error' && context.onFailoverStop) {
        context.onFailoverStop(line);
        return;
      }
      context.conversation.addNotice(line, { level, kind: 'operational' });
      context.requestRender();
    },
    describeCost: (from, to) => describeFailoverCost((modelId, providerId) => context.providerRegistry.resolveModelPricing(modelId, providerId), from, to),
  });
  const turnReasoning = () => state.decisionRoute
    ? { reasoningEffort: state.decisionRoute.effort.value, reasoningEffortSpec: state.decisionRoute.effort.spec }
    : resolveTurnReasoning(state.model, context.configManager.get('provider.reasoningEffort'));
  // The route a turn took is shown where the turn is (its row names the model that answers), not as a notice per turn.
  if (state.decisionRoute) logger.info(describeDecisionRoute(state.decisionRoute.info));
  const streamEnabled = context.configManager.get('display.stream') as boolean;

  const completionGuard = new ResponseCompletionGuard({ request: context.text, conversation: context.conversation,
    onCompletionRequired: () => { context.setCompletionActivity?.('checking'); context.requestRender(); },
    verificationStore: (context.verificationStoreFor ?? openVerificationStore)(context.configManager.getWorkingDirectory?.() ?? undefined, context.sessionId, notice => context.conversation.addNotice(notice, { level: 'warning' })),
    verificationWriter: createVerificationWriter({
      route: () => ({ provider: state.provider, model: state.model.id, reasoning: turnReasoning() }),
      beforeAttempt: () => state.assertVerificationProvider(),
      // A failed proposal request moves the turn like any of its requests.
      failOver: (error) => turnFailover(error),
      onUsage: (response, durationMs) => {
        context.usage.input += response.usage.inputTokens; context.usage.output += response.usage.outputTokens;
        context.usage.cacheRead += response.usage.cacheReadTokens ?? 0; context.usage.cacheWrite += response.usage.cacheWriteTokens ?? 0;
        const costUsdCents = reportVerificationUsage({ runtimeBus: context.runtimeBus, emitterContext: context.emitterContext(context.turnId),
          turnId: context.turnId, provider: state.model.provider, model: state.model.id,
          pricing: context.providerRegistry.resolveModelPricing(state.model.id, state.model.provider, response.signInRoute?.route ?? null),
          cacheRatio: context.providerRegistry.cacheRatios(state.model.provider), response, durationMs });
        if (costUsdCents !== null) context.usage.costUsd = (context.usage.costUsd ?? 0) + costUsdCents / 100;
      },
    }),
  });
  const resumedRepair = completionGuard.resumedRepair();
  // Instructions for the next provider call only (a held progress text, a breaker notice, a contract nudge)
  // travel in the host channel after the history, so the system prompt stays the same on every call.
  // These keys belong to this turn; whatever an earlier, failed turn left in them is not about this one.
  const hostInstructions = context.conversation.hostInstructions;
  for (const key of TURN_HOST_KEYS) hostInstructions.clear(key);
  // Work another session (another terminal, an agent) handed to this one: said on every turn until it is
  // accepted, so the session learns of it without the model asking and the source task is not left blocked.
  let awaitingHandoffs: string | undefined;
  try {
    awaitingHandoffs = context.sessionOrchestration ? describeAwaitingHandoffs(context.sessionOrchestration.handoffsAwaiting(context.sessionId)) : undefined;
  } catch (error) {
    logger.debug('Turn start: waiting handoffs could not be read', { error: summarizeError(error) });
  }
  if (awaitingHandoffs) hostInstructions.set('handoffs', awaitingHandoffs);
  else hostInstructions.clear('handoffs');
  // Folder, system, today's date and the repository: after the history, so the cached prefix holds across days.
  const environmentDirectory = context.configManager.getWorkingDirectory?.() ?? process.cwd();
  hostInstructions.set('environment', environmentBlock(await sessionEnvironment(context.conversation, environmentDirectory), new Date()));
  // A draft's revision request rides every request until a draft is accepted, after the history, never in the system prompt.
  const requestRevision = (text: string) => hostInstructions.set('correction', text);
  if (resumedRepair) requestRevision(resumedRepair);
  let continuationEvidence = context.continuationEvidence ?? '';
  const intakeAgentIds: string[] = [];
  const knowledge = createTurnKnowledgeController(context);
  /** What the next dispatched request carries that must be reported once it went out (contract nudges). */
  const afterDispatch: Array<() => void> = [];
  /** At the turn's end: nudges taken for a request that never went out go back to the runner's queue. */
  const unsentAtEnd: Array<() => void> = [];
  const nativeTurn = isNativeConversationTurn();
  const contractSession = nativeTurn ? undefined : bindContractSession(context.contractHooks, context.sessionId, context.turnId);

  // The person answered an open contract question from the composer: the
  // message is that answer and goes to the contract, with no model request.
  // A refused answer (the question closed meanwhile) leaves an ordinary turn.
  if (!nativeTurn && contractSession === undefined && context.answersContractQuestion !== undefined && context.contractIntake !== undefined) {
    const intake = await context.contractIntake.intake({ text: context.text, sessionId: context.sessionId, signal, answersEscalationId: context.answersContractQuestion });
    assertActiveTurn();
    if (intake.kind !== 'turn') {
      const line = describeIntake(intake);
      context.conversation.addNotice(line, { level: 'info', kind: 'contract' });
      continuationEvidence = line;
      context.requestRender();
    }
  }

  // The provider response the turn loop is acting on, with its reasoning; the
  // tool round and the final answer are recorded from it.
  let lastResponse: ChatResponseWithReasoning | undefined;
  /** The model and provider that produced `lastResponse`: after a failover, the one that answered, not the one selected. */
  let lastAnsweredBy: AnsweredBy | undefined;
  // `answer`: the stream ended with a reply that has no tool calls. It stays on
  // screen (held, out of the history) while it is checked, until it is committed
  // as the message or withdrawn, so the answer never vanishes during the check.
  const endStream = (started: boolean, answer = false): void => {
    if (streamEnabled) {
      context.setStreamingActive(false);
      if (answer) context.conversation.holdStreamingBlock();
      else context.conversation.finalizeStreamingBlock();
    }
    if (started && context.runtimeBus) {
      emitStreamEnd(context.runtimeBus, context.emitterContext(context.turnId), { turnId: context.turnId });
    }
  };
  const failTurn = (reason: string, publish?: () => void): never => {
    if (publish && context.runtimeBus) publishTurnTerminal(publish, context.onTurnTerminal);
    context.markTurnFailed();
    context.requestRender();
    throw new TurnEnded(reason);
  };
  const checkInput = () => ({
    request: context.text, response: lastResponse?.content ?? '', conversation: context.conversation,
    tools: state.toolDefinitions.map(tool => tool.name),
    requirements: context.getCompletionRequirements?.(),
    completedWork: context.getCompletedWork?.(),
    delegated: collectResponseDelegates(context.conversation, context.agentManager, intakeAgentIds),
  });
  /** True once this turn handed the model the results of delegated work (agents or a contract) it waited for. */
  let delegatedWorkEnded = false;
  /**
   * After an answer that followed delegated work is committed: one reading of
   * whether it claims work its delegates did not do. It never holds the answer
   * or the next turn and has no clock of its own; a reading that cannot answer
   * says nothing, and one that finds a false claim is one line.
   */
  const readDelegatedClaims = (answer: string): void => {
    const input = checkInput();
    void answerClaimsUndoneDelegatedWork({ request: context.text, response: answer, conversation: context.conversation, delegated: input.delegated, tools: input.tools },
      new AbortController().signal)
      .then((found) => {
        if (!found) return;
        context.conversation.addNotice('[Check] The answer above says work was done that its agents or contract did not do or did not finish; F2 shows what each one did.', { level: 'warning', kind: 'operational' });
        context.requestRender();
      });
  };

  const attemptDeps = {
    context,
    state,
    signal,
    streamEnabled,
    nativeTurn,
    contractSession,
    continuationEvidence,
    hostInstructions,
    knowledge,
    afterDispatch,
    unsentAtEnd,
    turnFailover,
    turnReasoning,
    assertActiveTurn,
    endStream,
    failTurn,
  };

  // Calls just-vibes held for the owner this turn, listed for them when the turn ends.
  const heldThisTurn = new Map<string, { readonly tool: string; readonly reason: string }>();
  const outcome = await runTurn({
    signal: signal ?? new AbortController().signal,
    request: async (request): Promise<TurnModelResponse> => {
      let attempt = await attemptTurnModelRequest(attemptDeps, request);
      // The one compact-and-retry after a context-window rejection.
      while (attempt === 'again') attempt = await attemptTurnModelRequest(attemptDeps, request);
      lastResponse = attempt;
      // `model` is this attempt's route: a failover moved it before the retry that answered.
      lastAnsweredBy = { model: state.model.displayName, provider: state.model.provider };
      return { content: attempt.content, toolCalls: attempt.toolCalls, usage: attempt.usage };
    },
    conversation: context.conversation,
    hostInstructions,
    runTools: async (sent) => {
      // The calls the loop sends, which leave out a repeat of a call refused earlier in the turn.
      const response = { ...lastResponse!, toolCalls: [...sent.toolCalls] };
      if (context.runtimeBus) {
        emitToolBatchReady(context.runtimeBus, context.emitterContext(context.turnId), {
          turnId: context.turnId,
          toolCalls: response.toolCalls.map((call) => call.name),
        });
      }
      const round = await handleToolResponseOutcome({
        toolRegistry: context.toolRegistry,
        inputProjection: { signal, assertCurrent: assertActiveTurn },
        conversation: context.conversation,
        agentManager: context.agentManager,
        planManager: context.planManager,
        configManager: context.configManager,
        providerRegistry: context.providerRegistry,
        runtimeBus: context.runtimeBus,
        onTurnTerminal: context.onTurnTerminal,
        emitterContext: (id) => context.emitterContext(id),
        turnId: context.turnId,
        response,
        ...(lastAnsweredBy ? { answeredBy: lastAnsweredBy } : {}),
        userText: context.text,
        completionRepair: completionGuard.repairContext(),
        executeToolCalls: (id, calls) => context.executeToolCalls(id, calls, () => {
          if (nativeTurn) {
            const source = readNativeConversationTurnActionSource();
            if (!source) throw new Error('Native conversation source scope unavailable');
            return source;
          }
          if (!contractSession) return { goal: context.text, criteria: [] };
          const source = contractSession.hooks.actionSource?.(contractSession.record);
          if (!source) throw new Error('The contract owner has no current original action source');
          return source;
        }),
        setPendingToolCalls: (calls) => { context.setPendingToolCalls(calls); },
        messageQueueLength: context.getMessageQueueLength(),
        requestRender: context.requestRender,
        sessionId: context.sessionId,
        memoryRecordIds: knowledge.memoryRecordIds(),
        contractSession,
      });
      // The batch's results are in the conversation: the crash snapshot takes them
      // (coalesced to one write per few seconds, runtime/session-persistence.ts).
      if (context.runtimeBus) emitToolsDone(context.runtimeBus, context.emitterContext(context.turnId), { turnId: context.turnId });
      completionGuard.noteToolResults(round.results);
      for (const result of round.results) {
        const held = result.decision;
        if (held?.state !== 'queued-for-owner' || !held.heldId) continue;
        heldThisTurn.set(held.heldId, { tool: response.toolCalls.find((call) => call.id === result.callId)?.name ?? 'a tool', reason: held.reason });
      }
      // A message sent into this turn while its tools ran (Orchestrator.steerRunningTurn) goes in after their
      // results, so the next request carries it.
      const dequeuedSteers = context.takeSteers?.() ?? [];
      for (const steer of dequeuedSteers) context.conversation.addUserMessage(steer);
      if (dequeuedSteers.length > 0) context.requestRender();
      return round.results;
    },
    checkProgress: (text, progressSignal) => completionGuard.checkProgress({ request: context.text, response: text,
      recent: context.conversation.getRecentMessageSnapshot(PROGRESS_CHECK_RECENT_MESSAGES) }, progressSignal),
    judgeRepeat: (history, signature, repeatSignal) => readRepeatStuck(history, signature, repeatSignal),
    // A session-mode unit's turn is held where it would complete; a nudge keeps the turn going.
    // The main session's answer is not held for a check: it is committed as it
    // arrives, and only a turn that ended delegated work gets one reading of its
    // claims afterwards (readDelegatedClaims below).
    ...(contractSession ? {
      holdDraft: async () => holdSessionFinalResponse({ ...context, emitterContext: (id) => context.emitterContext(id), ...(lastAnsweredBy ? { answeredBy: lastAnsweredBy } : {}) }, contractSession, lastResponse!,
        message => requestRevision('[Contract response check] ' + message + '\nUnpublished draft to revise (quoted data):\n' + JSON.stringify(lastResponse!.content))),
    } : {}),
    correct: (text) => { requestRevision(text); context.requestRender(); },
    commit: async () => {
      const response = lastResponse!;
      let assertCompletionCurrent: (() => void) | undefined;
      if (!contractSession) {
        const decisionPolicy = decisionModelPolicyState();
        if (decisionPolicy.operation === 'no-decision-model') response.decisionPolicy = decisionPolicy;
        // The answer stands as it is, under the ordinary publication fences (the turn, the transcript, the exact text).
        completionGuard.acceptUnverified(checkInput(), { signal, assertCurrent: assertActiveTurn });
        assertCompletionCurrent = completionGuard.beginFinalization(response);
        hostInstructions.clear('correction');
      }
      await handleFinalResponseOutcome({
        assertCompletionCurrent,
        signal,
        assertCurrent: assertActiveTurn,
        conversation: context.conversation,
        agentManager: context.agentManager,
        configManager: context.configManager,
        providerRegistry: context.providerRegistry,
        runtimeBus: context.runtimeBus,
        onTurnTerminal: context.onTurnTerminal,
        onAnswerCommitted: context.onAnswerCommitted,
        emitterContext: (id) => context.emitterContext(id),
        turnId: context.turnId,
        response,
        ...(lastAnsweredBy ? { answeredBy: lastAnsweredBy } : {}),
        memoryRecordIds: knowledge.memoryRecordIds(),
      });
      if (!contractSession && delegatedWorkEnded) readDelegatedClaims(response.content);
      return 'end';
    },
    // Delegation is a step inside the turn: after a round that started agents,
    // the turn waits for them, woken by their start and their end, never by polling.
    awaitDelegates: async (delegateSignal, round) => {
      if (!round || !round.calls.some(call => call.name === 'agent' && ['spawn', 'batch-spawn'].includes(String(call.arguments.mode))
        && round.results.some(result => result.callId === call.id && result.success))) return false;
      // The turn waits on its agents, not on a completion check: no completion
      // activity is set, so the throbber names the agents it waits for.
      context.requestRender();
      try {
        const ended = await waitForResponseDelegates(context.conversation, context.agentManager, { signal: delegateSignal, assertCurrent: assertActiveTurn }, [], context.canWaitForDelegate,
          notify => {
            const bus = context.runtimeBus;
            if (!bus) return undefined;
            // A queued agent starting, a contract stopping on a question for the
            // owner and a contract waiting for a route are the changes no join can announce.
            const stopStatus = bus.on<Extract<ContractEvent, { type: 'CONTRACT_STATUS_CHANGED' }>>('CONTRACT_STATUS_CHANGED', ({ payload }) => { if (payload.to === 'awaiting-owner') notify(); });
            const stopWaiting = bus.on<Extract<ContractEvent, { type: 'CONTRACT_WAITING' }>>('CONTRACT_WAITING', () => notify());
            const stopRunning = bus.on<Extract<AgentEvent, { type: 'AGENT_RUNNING' }>>('AGENT_RUNNING', () => notify());
            // A piece of work handed to the daemon that comes to wait on the owner says so on its record's progress.
            const stopProgress = bus.on<Extract<AgentEvent, { type: 'AGENT_PROGRESS' }>>('AGENT_PROGRESS', ({ payload }) => {
              if (context.agentManager.getStatus?.(payload.agentId)?.delegatedWorkWaiting !== undefined) notify();
            });
            return () => { stopStatus(); stopWaiting(); stopRunning(); stopProgress(); };
          });
        if (ended) delegatedWorkEnded = true;
        return ended;
      } finally {
        context.requestRender();
      }
    },
    retryDelaysMs: TURN_RETRY_DELAYS_MS,
    failoverAvailable: () => turnFailover.available(),
    failOver: (error, { shown }) => {
      const moved = turnFailover(error);
      // Readers of the stream drop the failed attempt's text; the fallback model's answer streams afresh.
      if (moved && shown && streamEnabled && context.runtimeBus) {
        emitDraftWithdrawn(context.runtimeBus, context.emitterContext(context.turnId), { turnId: context.turnId, reason: 'provider failover' });
      }
      return moved;
    },
    onRetry: (attempt, delayMs, error, _failure, plan) => {
      // The first failed request says why, in the transcript, at once; the throbber counts the attempts after it.
      if (attempt === 1 && !state.streamBlockOpen) {
        const reason = (error instanceof ProviderError ? formatProviderError(error, state.model.provider) : formatError(error)).split('\n')[0];
        const seconds = Math.round(plan.delaysMs.reduce((sum, ms) => sum + ms, 0) / 1_000);
        const minutes = Math.max(1, Math.round(seconds / 60));
        context.conversation.addTurnRetry(plan.thenFailover
          ? `${reason}\n  Retrying ${plan.delaysMs.length === 1 ? 'once' : `up to ${plan.delaysMs.length} times`} in about ${seconds} s, then moving to the next model of your fallback order. Next: wait, or press Esc to stop.`
          : `${reason}\n  Retrying up to ${plan.delaysMs.length} times over about ${minutes} minute${minutes === 1 ? '' : 's'}. Next: wait, press Esc to stop, or choose another model with /model.`);
        context.requestRender();
      }
      if (!context.runtimeBus) return;
      emitStreamRetry(context.runtimeBus, context.emitterContext(context.turnId), {
        turnId: context.turnId,
        provider: state.model.provider,
        attempt,
        maxAttempts: plan.delaysMs.length,
        delayMs,
        reason: error instanceof Error ? error.message : String(error),
        ...streamRetryFacts(error),
      });
    },
  }, {
    speaker: 'owner',
    budget: {},
    completion: { maxRejectedDrafts: 0 },
    delegates: 'await-events',
    sink: {
      delta: (text) => {
        if (!streamEnabled) return;
        state.streamedText += text;
        // Opened at the first text, after the request was built, so the placeholder is never sent to the provider.
        if (!state.streamBlockOpen) { context.conversation.startStreamingBlock(); state.streamBlockOpen = true; }
        context.conversation.updateStreamingBlock(state.streamedText);
      },
      notice: (text, level) => {
        context.conversation.addNotice(text, { level, kind: 'system' });
        context.requestRender();
      },
    },
  // A held answer that never became a message (cancelled, ended, failed) leaves the screen with the turn.
  }).finally(() => {
    context.conversation.releaseHeldReply();
    for (const giveBack of unsentAtEnd.splice(0)) giveBack();
  });

  if (outcome.status === 'cancelled') {
    // The orchestrator's cancellation path settles the turn (unfinished calls, rollback, TURN_CANCEL).
    signal?.throwIfAborted();
    throw new DOMException('The turn was cancelled', 'AbortError');
  }
  if (heldThisTurn.size > 0) {
    context.conversation.addNotice(describeHeldForOwner(heldThisTurn), { level: 'warning', kind: 'system' });
    context.requestRender();
  }
  if (outcome.status === 'stopped' || outcome.status === 'budget') {
    const reason = `Stopped: ${outcome.note ?? 'a turn limit was reached'}. The request is not complete.`;
    if (context.runtimeBus) {
      publishTurnTerminal(() => emitTurnError(context.runtimeBus!, context.emitterContext(context.turnId), {
        turnId: context.turnId,
        error: reason,
        stopReason: 'tool_loop_circuit_breaker',
      }), context.onTurnTerminal);
    }
    context.markTurnFailed();
    context.requestRender();
  }
}
