import { JudgmentError } from '@goodvibes/judgment';
import { classifyFailure, JudgmentPortMissingError, judgmentPort } from '@goodvibes/engine/errors';
import { decisionModelUse } from '../runtime/decision-policy.js';
import { JudgmentInputError } from '../gate/judgment-input.js';
import { ResponseCompletionError } from './response-completion.js';
import { phaseIsStreaming, phaseWithStreaming, type TurnPhase } from './turn-phase.js';
import type { TurnCancellationFence } from './turn-cancellation.js';
import type { ConversationManager } from './conversation.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolCall, ToolResult } from '../types/tools.js';
import { AppError, isContextRefusalCode, ProviderError } from '../types/errors.js';
import { formatError, readFormattedError, summarizeError } from '../utils/error-display.js';
import type { ModelDefinition, ProviderRegistry } from '../providers/registry.js';
import { logger } from '../utils/logger.js';
import type { PermissionManager } from '../permissions/manager.js';
import type { ReconciliationReason } from './tool-reconciliation.js';
import type { RuntimeEventBus, TurnEvent } from '../runtime/events/index.js';
import { readTurnFailure, turnFailureText, type TurnRefusalReason } from './turn-failure.js';
import { resolveDefaultModelReadiness } from '../providers/keyless-default.js';
import { readFallbackOrder } from '../providers/failover.js';
import { modelPriceTier } from '../providers/model-catalog-facts.js';
import type { Outcome } from '@goodvibes/judgment';
import { recordDecisionTruth } from '../runtime/judge.js';
import { keepPaidModel, priceChangeState } from '../providers/batteries/price-change.js';
import { TurnAttemptRecord, TurnChangeRecord } from './turn-changes.js';
import {
  emitProviderWarning,
  emitStreamEnd,
  emitTurnCancel,
  emitTurnError,
} from '../runtime/emitters/index.js';
import {
  createEmitterContext,
  requireConfigManager,
  type OrchestratorCoreServices,
} from './orchestrator-runtime.js';
import {
  DECISION_MODEL_FAILING_NOTICE,
  MAX_TURN_ERROR_TEXT,
  providerFailureFacts,
  TurnNotReadyError,
  type OrchestratorTurnState,
  type TurnFailureFacts,
} from './orchestrator-types.js';

export interface OrchestratorDecisionNoticeHost {
  readonly conversation: ConversationManager;
  readonly requestRender: () => void;
  readonly state: Pick<OrchestratorTurnState, 'decisionModelTold'>;
}

export interface OrchestratorTurnErrorHost {
  readonly conversation: ConversationManager;
  readonly permissionManager: PermissionManager;
  readonly toolRegistry: ToolRegistry;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly turnCancellation: TurnCancellationFence;
  readonly requestRender: () => void;
  readonly state: OrchestratorTurnState;
  readonly getSessionId: () => string;
  readonly getCoreServices: () => OrchestratorCoreServices;
  readonly getPhase: () => TurnPhase;
  readonly setPhase: (phase: TurnPhase) => void;
  readonly getAbortSignal: () => AbortSignal | undefined;
  readonly getAbortRequestedAt: () => number | undefined;
  readonly reconcileUnresolvedToolCalls: (resolvedResults: ToolResult[], reason: ReconciliationReason) => void;
}

/**
 * A set decision model that fails is said once per outage, in one sentence
 * naming it, what failed and the next step; the notice is withdrawn when the
 * model answers again. With none set, or the owner's choice of none, nothing
 * is said: every decision takes its fallback.
 */
export function tellOrchestratorDecisionModelUse(host: OrchestratorDecisionNoticeHost): void {
  const use = decisionModelUse();
  const told = host.state.decisionModelTold;
  if (use.failure !== undefined) {
    if (told.failingSince === use.failure.since) return;
    host.state.decisionModelTold = { failingSince: use.failure.since };
    // While it fails, the status bar's mode segment also says jev-decides asks the owner.
    host.conversation.addNotice(`[Decision model] ${use.line}`, {
      level: 'error',
      kind: 'operational',
      key: DECISION_MODEL_FAILING_NOTICE,
    });
  } else if (told.failingSince !== undefined) {
    host.state.decisionModelTold = {};
    // It answers again: the failure is over, so its notice is taken back.
    host.conversation.withdrawNotice(DECISION_MODEL_FAILING_NOTICE);
  } else {
    return;
  }
  host.requestRender();
}

export function safeCurrentModel(providerRegistry: ProviderRegistry): ModelDefinition | undefined {
  try {
    return providerRegistry.getCurrentModel();
  } catch {
    return undefined;
  }
}

/**
 * Why the selected model cannot be asked, from what the registry holds
 * (memory reads, no request): it names no provider that is registered, or
 * its provider needs a key or sign-in it does not have. Undefined when it
 * can be asked.
 */
export function readinessRefusal(providerRegistry: ProviderRegistry): TurnRefusalReason | undefined {
  const model = safeCurrentModel(providerRegistry);
  if (!model || providerRegistry.isUnregisteredModel(model)) return 'no-model';
  const readiness = resolveDefaultModelReadiness(providerRegistry, model.registryKey);
  if (readiness.kind === 'unresolvable') return 'no-model';
  if (readiness.kind === 'needs-key') return 'no-provider';
  return undefined;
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
export async function decideModelPriceChange(
  permissionManager: PermissionManager,
  question: {
    readonly registryKey: string;
    readonly name: string;
    readonly provider: string;
    readonly tier: string;
    readonly price?: string;
  },
  providerRegistry: ProviderRegistry,
  signal: AbortSignal | undefined,
): Promise<{ readonly kept: boolean; readonly by: string }> {
  const mode = permissionManager.getMode?.() ?? 'ask-me';
  const ask = async (): Promise<{ kept: boolean; by: string }> => ({
    kept: await permissionManager.askModelPriceChange(question, signal ? { signal } : undefined) === 'keep',
    by: 'you',
  });
  if (mode === 'yolo') return { kept: true, by: 'YOLO' };
  if (mode !== 'jev-decides' && mode !== 'just-vibes') return ask();
  const freeAlternatives = providerRegistry
    .listModels()
    .filter((entry) => entry.registryKey !== question.registryKey && modelPriceTier(entry) === 'free')
    .slice(0, 5)
    .map((entry) => entry.displayName ?? entry.id);
  let deferredReading: { readonly decisionId: string; readonly got: 'yes' | 'no'; readonly signal: number; readonly outcome: Outcome } | undefined;
  try {
    const site = 'core.orchestrator.price-change';
    const run = await keepPaidModel.run(
      judgmentPort(site),
      priceChangeState({
        model: question.name,
        provider: question.provider,
        nowTier: question.tier,
        price: question.price ?? 'not listed',
        freeAlternatives,
      }),
      { site, ...(signal ? { signal } : {}) },
    );
    const reading = run.readings.keep;
    if (reading.outcome === 'act' && (reading.verdict === 'yes' || reading.verdict === 'no')) {
      run.recordAction(reading.verdict === 'yes' ? 'keep' : 'stop');
      return { kept: reading.verdict === 'yes', by: 'Jev, the decision model,' };
    }
    if (run.result.decisionId) {
      const p = reading.probability;
      const got: 'yes' | 'no' = p >= 0.5 ? 'yes' : 'no';
      deferredReading = {
        decisionId: run.result.decisionId,
        got,
        signal: Number.isFinite(p) ? Math.max(0, Math.min(1, got === 'yes' ? p : 1 - p)) : 0.5,
        outcome: reading.outcome,
      };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    logger.warn('Orchestrator: the decision model could not decide a price change; the mode\'s fallback decides it', {
      error: summarizeError(error),
    });
  }
  // The fallback: Jev decides asks the person, as without a decision model; Just vibes holds it (sends nothing, waits for no one).
  if (mode === 'jev-decides') {
    const ownerAnswer = await ask();
    if (deferredReading) {
      const expected = ownerAnswer.kept ? 'yes' : 'no';
      recordDecisionTruth(deferredReading.decisionId, {
        source: 'owner',
        checks: [{
          fixture: 'live:price-change',
          aspect: 'keep',
          expected,
          got: deferredReading.got,
          correct: deferredReading.got === expected,
          signal: deferredReading.signal,
          outcome: deferredReading.outcome,
          answers: ['yes', 'no'],
        }],
      }, { site: 'core.orchestrator.price-change' });
    }
    return ownerAnswer;
  }
  return { kept: false, by: 'Just vibes (it holds what it cannot decide)' };
}

/**
 * The ask before the first send to a model that is no longer free
 * (providers/model-price-changes.ts): a memory read when nothing changed; a
 * yes is remembered for this change; a no, or "Choose another model",
 * refuses the turn before any request with nothing sent.
 */
export async function confirmModelPriceChange(
  host: Pick<OrchestratorTurnErrorHost, 'permissionManager' | 'runtimeBus' | 'getSessionId'>,
  providerRegistry: ProviderRegistry,
  signal: AbortSignal | undefined,
): Promise<void> {
  const model = safeCurrentModel(providerRegistry);
  const changes = providerRegistry.priceChanges;
  const change = model ? changes.pending(model.registryKey) : undefined;
  if (!model || !change) return;
  const price = change.tier === 'subscription'
    ? 'a subscription'
    : change.pricing
      ? `$${change.pricing.input} in and $${change.pricing.output} out per 1M tokens`
      : undefined;
  const name = model.displayName ?? change.name;
  const answer = await decideModelPriceChange(
    host.permissionManager,
    { registryKey: model.registryKey, name, provider: model.provider, tier: change.tier, ...(price ? { price } : {}) },
    providerRegistry,
    signal,
  );
  // The change and what decided it are said in every program (the providers' PROVIDER_WARNING), whoever decided.
  if (host.runtimeBus) {
    emitProviderWarning(host.runtimeBus, createEmitterContext(host.getSessionId(), 'price-change'), {
      message: answer.kept
        ? `${name} is no longer free${price ? ` (about ${price})` : ''}; ${answer.by} kept using it, so this and the next messages are charged.`
        : `${name} is no longer free${price ? ` (about ${price})` : ''}; ${answer.by} did not keep using it, so nothing was sent. Choose another model with /model.`,
    });
  }
  if (answer.kept) {
    changes.accept(model.registryKey);
    return;
  }
  throw new TurnNotReadyError('model-no-longer-free');
}

/**
 * Start holding the turn's facts for a failure row: each request to a
 * provider (LLM_REQUEST_STARTED of this turn) counts toward the attempts of
 * the request that fails; an answer (LLM_RESPONSE_RECEIVED), or a request to
 * another model, starts the count again. Two in-memory listeners per turn.
 */
export function watchOrchestratorTurnFailureFacts(
  host: Pick<OrchestratorTurnErrorHost, 'runtimeBus' | 'state'>,
  turnId: string,
): void {
  host.state.turnFailureFacts?.stop();
  const bus = host.runtimeBus;
  const stops: (() => void)[] = [];
  const record: TurnFailureFacts = {
    turnId,
    attempts: new TurnAttemptRecord(),
    changes: new TurnChangeRecord(),
    stop: () => {
      for (const stop of stops.splice(0)) stop();
    },
  };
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
  host.state.turnFailureFacts = record;
}

/** Record what a batch of the running turn's tool calls changed (core/turn-changes.ts). */
export function recordOrchestratorTurnChanges(
  host: Pick<OrchestratorTurnErrorHost, 'state' | 'toolRegistry'>,
  calls: readonly ToolCall[],
  results: readonly ToolResult[],
): void {
  host.state.turnFailureFacts?.changes.note(calls, results, (name) => host.toolRegistry.definitionOf(name));
}

/** The running turn's facts for its failure reading: the provider that failed last, its attempts, what changed, the fallback order. */
export function buildTurnFailureFacts(
  host: Pick<OrchestratorTurnErrorHost, 'state' | 'getCoreServices'>,
  providerRegistry: ProviderRegistry,
  providerFailed: boolean,
) {
  const record = host.state.turnFailureFacts;
  const current = safeCurrentModel(providerRegistry);
  const provider = record?.provider ?? current?.provider;
  const model = record?.model ?? current?.id;
  const fallbackOrderSet = readFallbackOrder(requireConfigManager(host.getCoreServices()).get('provider.fallbackModels'))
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

/** A turn refused before any request: the row says why and how to set a model up; TURN_ERROR ends it everywhere. */
export function refuseOrchestratorTurn(
  host: Pick<
    OrchestratorTurnErrorHost,
    'conversation' | 'requestRender' | 'state' | 'turnCancellation' | 'runtimeBus' | 'getSessionId'
  >,
  refusal: TurnRefusalReason,
  turnId: string,
  providerRegistry: ProviderRegistry,
): void {
  const model = safeCurrentModel(providerRegistry);
  const facts = {
    turnId,
    refusal,
    stopReason: 'preflight_failed' as const,
    ...(model ? { provider: model.provider, model: model.id, providerName: providerRegistry.providerDisplayName(model.provider) } : {}),
  };
  const reading = readTurnFailure(facts);
  host.conversation.addTurnFailure(reading);
  host.requestRender();
  host.state.turnFailed = true;
  host.turnCancellation.end(turnId);
  if (host.runtimeBus) {
    emitTurnError(host.runtimeBus, createEmitterContext(host.getSessionId(), turnId), {
      ...facts,
      error: turnFailureText(reading),
    });
  }
}

/** Catch handler: route to abort path, refusal path, or error path. */
export async function handleOrchestratorTurnError(
  host: OrchestratorTurnErrorHost,
  err: unknown,
  turnId: string,
  providerRegistry: ProviderRegistry,
): Promise<void> {
  // What had streamed when the person interrupted stays on screen (never in the history).
  const isStreaming = phaseIsStreaming(host.getPhase());
  const interrupted = isStreaming ? host.conversation.streamingReplyText() : '';
  // Close a stream left open by the throw, aborted or not, so this turn does
  // not end with STREAM_START unmatched and the next turn starts clean.
  if (isStreaming) {
    host.setPhase(phaseWithStreaming(host.getPhase(), false));
    host.conversation.finalizeStreamingBlock();
    if (host.runtimeBus) {
      emitStreamEnd(host.runtimeBus, createEmitterContext(host.getSessionId(), turnId), { turnId });
    }
  }
  if (host.getAbortSignal()?.aborted) {
    // Cancel the unpublished answer, retaining completed tool observations
    // so resuming the session cannot mistake executed work for missing work.
    // Settle admitted calls before rollback removes an unfinished call block.
    host.reconcileUnresolvedToolCalls([], 'exception-before-results');
    const turnStartMessageCount = host.state.turnStartMessageCount;
    host.conversation.removeMessagesAfter(turnStartMessageCount, { preserveCompletedTools: true });
    host.conversation.markLastUserMessageCancelled(turnStartMessageCount);
    if (interrupted.trim().length > 0) host.conversation.keepInterruptedReply(interrupted);
    host.conversation.addEventNotice('[Response cancelled]', { type: 'TURN_CANCEL' });
    host.turnCancellation.end(turnId);
    if (host.runtimeBus) {
      emitTurnCancel(host.runtimeBus, createEmitterContext(host.getSessionId(), turnId), {
        turnId,
        reason: 'cancelled',
        stopReason: 'cancelled',
        requestedAt: host.getAbortRequestedAt(),
      });
    }
    return;
  }

  if (err instanceof TurnNotReadyError) {
    refuseOrchestratorTurn(host, err.refusal, turnId, providerRegistry);
    return;
  }
  const error = err instanceof Error ? err : new Error(summarizeError(err));
  const judgmentFailed = error instanceof JudgmentError
    || error instanceof JudgmentPortMissingError
    || error instanceof JudgmentInputError
    || error instanceof ResponseCompletionError;
  const display = error instanceof ProviderError
    ? { provider: providerRegistry.getCurrentModel().provider, source: 'provider' as const }
    : {};
  // A failure with a status, errno or code is worded from it; only one with none is read, and a failed reading never replaces it.
  const structured = (error instanceof AppError && (error.statusCode !== undefined || error.category !== 'unknown'))
    || classifyFailure(error) !== undefined;
  const msg = judgmentFailed
    ? `[Decision model] ${error.message}`
    : structured
      ? formatError(error, display)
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
    ...buildTurnFailureFacts(host, providerRegistry, err instanceof ProviderError),
  };
  // A refusal whose code says the conversation is too long for the model is worded as that, with shortening it next.
  const contextTooLong = err instanceof ProviderError && isContextRefusalCode(err.providerCode);
  host.conversation.addTurnFailure(readTurnFailure(contextTooLong ? { ...facts, contextTooLong } : facts));
  host.requestRender();
  host.state.turnFailed = true;
  host.turnCancellation.end(turnId);
  if (host.runtimeBus) emitTurnError(host.runtimeBus, createEmitterContext(host.getSessionId(), turnId), facts);
}
