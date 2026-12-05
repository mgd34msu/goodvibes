/**
 * Public types, configuration helpers, and pure utilities for the orchestrator turn loop.
 */
import type { ConfigManager } from '../config/manager.js';
import { captureAgentModelPoolSettings } from '../config/agent-model-pool-settings.js';
import type { HelperModel } from '../config/helper-model.js';
import type { ContractIntake } from '../contract/intake-route.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import type { AutonomousToolSource } from '../permissions/autonomous.js';
import type { CacheHitTracker } from '../providers/cache-strategy.js';
import type { FavoritesStore } from '../providers/favorites.js';
import type { ChatRequest, ContentPart } from '../providers/interface.js';
import { compositeScore, type ModelBenchmarks } from '../providers/model-benchmarks.js';
import { formatModelPoolPromptBlock, summarizeModelPool } from '../providers/model-pool.js';
import { resolveEffortForModel } from '../providers/reasoning-effort.js';
import { resolveReasoningEffortSpec } from '../providers/reasoning-effort-families.js';
import type { ModelDefinition, ProviderRegistry } from '../providers/registry.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { CrossSessionTaskRegistry } from '../sessions/orchestration/registry.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolCall, ToolResult } from '../types/tools.js';
import { logger } from '../utils/logger.js';
import { withOpenTierProfileBlock } from '../agents/orchestrator-prompts.js';
import type { TurnCodeIndexSource, TurnInjectionRecord, TurnKnowledgeRegistrySource } from '../agents/turn-knowledge-injection.js';
import { appendGoodVibesRuntimeAwarenessPrompt } from '../tools/goodvibes-runtime/index.js';
import type { ConversationManager } from './conversation.js';
import type { ExecutionPlanManager } from './execution-plan.js';
import { HOST_MESSAGE_HEADER, type HostKey } from './host-instructions.js';
import type { ContractSessionHooks } from './orchestrator-turn-helpers.js';
import type { OrchestratorUsageTotals } from './orchestrator-usage.js';
import { FINAL_RESPONSE_REVIEW_INSTRUCTIONS } from './verification/response-prompt.js';
import { VerificationStore } from './verification/store.js';

/** Host-channel keys only this loop writes, each about the turn that wrote it. */
export const TURN_HOST_KEYS: readonly HostKey[] = ['correction', 'breaker', 'evidence', 'knowledge'];

/** Messages before an interim text that the off-path progress reading sees. */
export const PROGRESS_CHECK_RECENT_MESSAGES = 6;

/**
 * Per-turn passive-injection headroom clamp for the MAIN interactive session.
 * Sourced from config `agents.contextCompactThreshold` (default 0.85), the same
 * key the agent-runner's CONTEXT_COMPACT_THRESHOLD is promoted to. Deliberately
 * SEPARATE from `behavior.autoCompactThreshold` (default 80), which governs
 * CONVERSATION compaction and can be user-tuned or disabled (0) independently of
 * this feature; the injection headroom margin has its own key.
 *
 * Final fallback when a config source's `.get()` returns `undefined` for this key
 *, a real ConfigManager always resolves the schema default (0.85, identical to
 * this constant) so behaviour is unchanged in production, but `context.configManager`
 * is typed `Pick<ConfigManager, 'get'>`, and a partial/stub implementation (as used
 * by some embedders/tests) can legitimately return `undefined`. Without this
 * fallback, `Math.floor(window * undefined)` is `NaN`, which silently zeroes the
 * injection budget every turn instead of falling back to a sane default. Mirrors
 * the agent-runner's identical CONTEXT_COMPACT_THRESHOLD fallback.
 */
export const DEFAULT_PASSIVE_KNOWLEDGE_INJECTION_CONTEXT_THRESHOLD = 0.85;

export interface HookDispatcherLike {
  fire(event: HookEvent): Promise<HookResult>;
}

export type EmitterContext = import('../runtime/emitters/index.js').EmitterContext;

/** One failover move inside a turn: from the model that failed to the one that answers next. */
export interface TurnFailoverMove {
  readonly fromRegistryKey: string;
  readonly fromProvider: string;
  readonly toRegistryKey: string;
  readonly toProvider: string;
  /** Why this model: its place in the fallback order. */
  readonly because: string;
}

export interface OrchestratorTurnLoopContext {
  /** Close the cancellation boundary before publishing a terminal outcome. */
  readonly onTurnTerminal?: ((publish: () => void) => void) | undefined;
  /** The final answer is appended and its completion registered. */
  readonly onAnswerCommitted?: (() => void) | undefined;
  readonly conversation: ConversationManager;
  readonly toolRegistry: ToolRegistry;
  readonly getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>;
  readonly getDynamicSystemPrompt?: ((signal?: AbortSignal) => string | undefined | Promise<string | undefined>) | undefined;
  readonly getAbortSignal: () => AbortSignal | undefined;
  readonly hookDispatcher: HookDispatcherLike | null;
  readonly requestRender: () => void;
  readonly setCompletionActivity?: ((phase: 'checking' | 'waiting' | null) => void) | undefined;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly agentManager: Pick<AgentManager, 'list' | 'spawn'> & Partial<Pick<AgentManager, 'getConversationSnapshot' | 'join' | 'getStatus'>>;
  readonly configManager: Pick<ConfigManager, 'get'> & Partial<Pick<ConfigManager, 'getWorkingDirectory'>>;
  readonly providerRegistry: Pick<ProviderRegistry, 'require' | 'getCurrentModel' | 'getForModel' | 'listModels' | 'tryGet' | 'resolveProviderReference' | 'getTokenLimitsForModel' | 'getContextWindowForModel' | 'recordContextWindowRejection' | 'reconcileObservedContextWindow' | 'resolveModelPricing' | 'cacheRatios'> & Partial<Pick<ProviderRegistry, 'benchmarks' | 'getConfiguredProviderIds'>>;
  readonly favoritesStore?: Pick<FavoritesStore, 'recordUsage'> | undefined;
  readonly cacheHitTracker: Pick<CacheHitTracker, 'getMetrics'>;
  readonly helperModel: HelperModel;
  readonly sessionId: string;
  /** The task graph; tasks handed to this session and not yet accepted are said at the start of the turn. */
  readonly sessionOrchestration?: Pick<CrossSessionTaskRegistry, 'handoffsAwaiting'> | undefined;
  readonly planManager: Pick<ExecutionPlanManager, 'getActive'> | null;
  readonly text: string;
  readonly content?: ContentPart[] | undefined;
  readonly turnId: string;
  readonly emitterContext: (turnId: string) => EmitterContext;
  readonly executeToolCalls: (turnId: string, calls: ToolCall[], sourceOf?: () => AutonomousToolSource) => Promise<ToolResult[]>;
  readonly checkContextWindowPreflight: (turnId: string, model: ModelDefinition) => Promise<'ok' | 'compacted' | 'error'>;
  readonly estimateFreshTurnInputTokens: (
    currentEstimatedTokens: number,
    text: string,
    content?: ContentPart[],
  ) => number;
  readonly getMessageQueueLength: () => number;
  /** Messages sent into this turn while it ran (Orchestrator.steerRunningTurn), taken once each; added before the next request. */
  readonly takeSteers?: (() => readonly string[]) | undefined;
  readonly isReconciliationEnabled: () => boolean;
  readonly setPendingToolCalls: (calls: ToolCall[]) => void;
  readonly setStreamingActive: (value: boolean) => void;
  readonly setStreamingInputTokens: (value: number) => void;
  readonly addStreamingOutputTokens: (value: number) => void;
  readonly setLastRequestInputTokens: (value: number) => void;
  readonly setLastInputTokens: (value: number) => void;
  readonly setLastEffectiveSystemPrompt?: ((value: string) => void) | undefined;
  readonly markTurnFailed: () => void;
  /** A provider failure moved the rest of this turn to the next model of the fallback order. */
  readonly onFailover?: ((move: TurnFailoverMove) => void) | undefined;
  /**
   * The fallback order could not move the turn (none set, or every entry
   * tried): why, for the failure row's details. The row itself says the turn
   * stopped, so this is not a notice of its own.
   */
  readonly onFailoverStop?: ((line: string) => void) | undefined;
  /**
   * The model/provider reported its context window filled (see
   * isContextOverflowSignal). The orchestrator must compact at the next
   * opportunity regardless of locally estimated usage, the provider's own
   * report is authoritative over the estimate.
   */
  readonly noteModelContextWindowWarning: (details: {
    provider: string;
    model: string;
    providerStopReason?: string | undefined;
  }) => void;
  readonly usage: OrchestratorUsageTotals;
  /**
   * Per-turn passive-injection wiring for the MAIN interactive session,
   * the sibling of the agent-runner's runAgentTask wiring in agents/orchestrator-runner.ts,
   * gated on the SAME `agent-passive-knowledge-injection` capability gate (its description
   * already promised "the EVOLVING main-session conversation" coverage; see
   * runtime/feature-flags/flags.ts). `memoryRegistry` undefined is a hard no-op, matching
   * the agent path. Budget/floor default to the same derived defaults
   * (defaultTurnKnowledgeBudgetTokens / DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR) when
   * omitted.
   */
  readonly memoryRegistry?: TurnKnowledgeRegistrySource | undefined;
  readonly isPassiveKnowledgeInjectionEnabled: () => boolean;
  readonly passiveKnowledgeInjectionBudgetTokens?: number | undefined;
  readonly passiveKnowledgeInjectionRelevanceFloor?: number | undefined;
  /**
   * Stage B, repo code index for the main session's per-turn injection. Undefined is a
   * hard no-op. `isPassiveCodeInjectionEnabled` resolves the combined gate (flag AND setting);
   * both it and the source must be present for code hits to be considered this turn.
   */
  readonly codeIndex?: TurnCodeIndexSource | undefined;
  readonly codeReadAccessFilter?: import('../tools/shared/read-access.js').ReadAccessFilter | undefined;
  readonly isPassiveCodeInjectionEnabled: () => boolean;
  /**
   * The session's verification store, held across its turns (the journal is
   * read once per session, not once per turn). Absent: each turn opens it.
   */
  readonly verificationStoreFor?: ((workingDirectory: string | undefined, sessionId: string, onNotice: (notice: string) => void) => VerificationStore) | undefined;
  /** Reindexes the files of code hits this turn left out because they changed or are gone since indexing. */
  readonly onCodeSourcesChanged?: ((absolutePaths: readonly string[]) => void) | undefined;
  /**
   * The main session has no spawn-time `AgentRecord.knowledgeInjections` baseline, so this
   * starts empty and grows monotonically for the life of the Orchestrator, no record is
   * ever surfaced twice across the whole interactive session (mirrors the agent-runner's
   * knowledgeIdsAlreadySurfaced, but session-lifetime instead of one-agent-run-lifetime).
   */
  readonly getAlreadyInjectedKnowledgeIds: () => readonly string[];
  readonly addInjectedKnowledgeIds: (ids: readonly string[]) => void;
  /** Bounded ring (see recordTurnInjection) backing Orchestrator.getTurnInjections(). */
  readonly recordTurnKnowledgeInjection: (record: TurnInjectionRecord) => void;
  /** Monotonic per-Orchestrator-lifetime sequence number for TurnInjectionRecord.turn. */
  readonly nextTurnKnowledgeSequence: () => number;
  /** The contract runner's hooks: a session-mode contract's unit is worked, held and nudged in this session's turns. */
  readonly contractHooks?: ContractSessionHooks | undefined;
  /** Answers an open contract question with the person's message; code decides, no model is asked. */
  /** Absent where no contracts run (a terminal program): there is then no contract question to answer. */
  readonly contractIntake?: ContractIntake | undefined;
  /** The open contract question (escalation id) this message answers, when the person chose to answer it from the composer. */
  readonly answersContractQuestion?: string | undefined;
  readonly continuationEvidence?: string | undefined;
  readonly canWaitForDelegate?: ((agentId: string) => boolean) | undefined;
  readonly getCompletionRequirements?: (() => unknown) | undefined;
  readonly getCompletedWork?: (() => readonly Record<string, unknown>[]) | undefined;
}

/**
 * Decide what reasoning depth this turn asks for, and hand the model's own
 * resolved options down to the adapter so it can pick the right request field.
 *
 * A model that does not reason is sent nothing at all, the configured level
 * has a default, so an unconditional pass-through used to hand a reasoning
 * parameter to models that reject one. The configured level is snapped down
 * to what this model accepts.
 */
export function resolveTurnReasoning(
  model: ModelDefinition,
  configured: string | undefined,
): Pick<ChatRequest, 'reasoningEffort' | 'reasoningEffortSpec'> {
  if (!model.capabilities.reasoning) return {};
  const spec = resolveReasoningEffortSpec({
    provider: model.provider, modelId: model.id,
    ...(model.reasoningEffort ? { spec: model.reasoningEffort } : {}),
  });
  const { value } = resolveEffortForModel(configured || 'medium', {
    id: model.id,
    displayName: model.displayName,
    reasoningEffort: spec,
  });
  return {
    reasoningEffortSpec: spec,
    ...(value === undefined ? {} : { reasoningEffort: value }),
  };
}

export function cloneProviderMessages(messages: ChatRequest['messages']): ChatRequest['messages'] {
  return messages.map((msg) => structuredClone(msg));
}

/**
 * Attach a per-attempt `Pre:llm:chat` hook note to the outbound host message without
 * writing it into `hostInstructions` (preventing duplication across in-turn retries),
 * while keeping trailing quoted evidence strictly last.
 */
export function appendPreLlmHookContext(
  messages: ChatRequest['messages'],
  hookNote: string | undefined,
  quotedEvidence: string,
): ChatRequest['messages'] {
  if (!hookNote) return messages;
  const last = messages[messages.length - 1];
  if (last && last.role === 'user' && typeof last.content === 'string' && last.content.startsWith(HOST_MESSAGE_HEADER)) {
    const trimmedEvidence = quotedEvidence.trim();
    if (trimmedEvidence.length > 0) {
      const suffix = `\n\n${trimmedEvidence}`;
      if (last.content.endsWith(suffix)) {
        const prefix = last.content.slice(0, -suffix.length);
        return [...messages.slice(0, -1), { ...last, content: `${prefix}\n\n${hookNote}${suffix}` }];
      }
    }
    return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${hookNote}` }];
  }
  return [...messages, { role: 'user' as const, content: `${HOST_MESSAGE_HEADER}\n\n${hookNote}` }];
}

interface CachedModelPoolBlock {
  readonly sessionId: string;
  readonly treeIdentity: object | null;
  readonly configKey: string;
  readonly block: string;
}

const modelPoolPromptCache = new WeakMap<ConversationManager, CachedModelPoolBlock>();

export function composeBaseTurnSystemPrompt(resolvedSystemPrompt: string): string {
  return `${appendGoodVibesRuntimeAwarenessPrompt(resolvedSystemPrompt)}\n\n${FINAL_RESPONSE_REVIEW_INSTRUCTIONS}`;
}

export function composeStaticTurnSystemPrompt(
  resolvedSystemPrompt: string,
  modelPoolBlock?: string | undefined,
): string {
  const composedBaseSystemPrompt = composeBaseTurnSystemPrompt(resolvedSystemPrompt);
  const promptWithModelPool = modelPoolBlock
    ? `${composedBaseSystemPrompt}\n\n${modelPoolBlock}`
    : composedBaseSystemPrompt;
  return withOpenTierProfileBlock(promptWithModelPool);
}

export function resolveModelPoolPromptBlock(
  context: Pick<OrchestratorTurnLoopContext, 'conversation' | 'sessionId' | 'configManager' | 'providerRegistry'>,
): string {
  const modelPoolSettings = captureAgentModelPoolSettings(context.configManager.get('agents.modelPool'));
  if (!modelPoolSettings.enabled || modelPoolSettings.entries.length === 0) {
    modelPoolPromptCache.delete(context.conversation);
    return '';
  }
  const configKey = JSON.stringify(modelPoolSettings);
  const treeIdentity = typeof context.conversation.getSessionTree === 'function'
    ? context.conversation.getSessionTree()
    : null;
  const cached = modelPoolPromptCache.get(context.conversation);
  if (
    cached
    && cached.sessionId === context.sessionId
    && cached.treeIdentity === treeIdentity
    && cached.configKey === configKey
  ) {
    return cached.block;
  }
  const configuredIds = context.providerRegistry.getConfiguredProviderIds
    ? new Set(context.providerRegistry.getConfiguredProviderIds())
    : null;
  const models = context.providerRegistry.listModels();
  const lookupBenchmarks = (modelId: string): ModelBenchmarks | undefined =>
    context.providerRegistry.benchmarks?.getKnownBenchmarks(modelId)?.benchmarks;
  const block = formatModelPoolPromptBlock(
    summarizeModelPool(modelPoolSettings, {
      models,
      getBenchmarks: lookupBenchmarks,
      getCompositeScore: (modelId) => {
        const entry = lookupBenchmarks(modelId);
        if (!entry) return undefined;
        const score = compositeScore(entry);
        return score ?? undefined;
      },
      resolveModelPricing: (modelRef, providerId) =>
        context.providerRegistry.resolveModelPricing(modelRef, providerId),
      getContextWindow: (providerId, modelId) => {
        const found = models.find(
          (m) => m.provider === providerId && (m.id === modelId || m.registryKey === modelId),
        );
        return found ? context.providerRegistry.getContextWindowForModel(found) : undefined;
      },
      isProviderConfigured: (providerId) => {
        const prov = context.providerRegistry.tryGet(providerId);
        if (!prov) return false;
        if (typeof prov.isConfigured === 'function') return prov.isConfigured() === true;
        if (configuredIds !== null) return configuredIds.has(providerId);
        return false;
      },
    }),
  );
  modelPoolPromptCache.set(context.conversation, {
    sessionId: context.sessionId,
    treeIdentity,
    configKey,
    block,
  });
  return block;
}

interface CachedBaselineEffort {
  readonly sessionId: string;
  readonly treeIdentity: object | null;
  readonly modelKey: string;
  readonly effort: string;
}

const baselineReasoningEffortCache = new WeakMap<ConversationManager, CachedBaselineEffort>();

/**
 * Track the baseline reasoning effort established on the first turn of a
 * conversation for a given model so mid-conversation effort changes can pass
 * `previousReasoningEffort` and preserve top-level prompt cache stability.
 */
export function resolvePreviousReasoningEffort(
  conversation: ConversationManager,
  sessionId: string,
  modelKey: string,
  currentEffort: string | undefined,
): string | undefined {
  const normalized = currentEffort?.trim().toLowerCase();
  if (!normalized) return undefined;
  const treeIdentity = typeof conversation.getSessionTree === 'function'
    ? conversation.getSessionTree()
    : null;
  const cached = baselineReasoningEffortCache.get(conversation);
  if (
    cached
    && cached.sessionId === sessionId
    && cached.treeIdentity === treeIdentity
    && cached.modelKey === modelKey
  ) {
    return cached.effort !== normalized ? cached.effort : undefined;
  }
  baselineReasoningEffortCache.set(conversation, {
    sessionId,
    treeIdentity,
    modelKey,
    effort: normalized,
  });
  return undefined;
}

export function resolveEffectiveToolProfile(configManager: Pick<ConfigManager, 'get'>): 'full' | 'codemode-first' {
  const codemodeEnabled = configManager.get('tools.codemode.enabled') !== false;
  return configManager.get('tools.profile') === 'codemode-first' && codemodeEnabled
    ? 'codemode-first'
    : 'full';
}

/** The end-of-turn list of calls just-vibes held for the owner, with how to approve them. */
export function describeHeldForOwner(held: ReadonlyMap<string, { readonly tool: string; readonly reason: string }>): string {
  const lines = [...held].map(([id, call]) => `  ${id}  ${call.tool}: ${call.reason}`);
  return [`Held for you: ${held.size === 1 ? 'this call was' : `these ${String(held.size)} calls were`} not run, and the rest of the work went on without ${held.size === 1 ? 'it' : 'them'}.`,
    ...lines,
    'Each waits in Waiting for you, under Held calls: approve one there and ask me to carry on, and the approved call then runs; set aside one you do not want.'].join('\n');
}

/**
 * Opens this session's verification journal. A damaged journal is set aside
 * by the store itself. A journal location that cannot be used (not an ordinary
 * directory, not writable) is never written through: the turn runs with its
 * completion evidence held in memory for this turn only, and the person is
 * told what is wrong and how to fix it.
 */
export function openVerificationStore(workingDirectory: string | undefined, sessionId: string, onNotice: (notice: string) => void): VerificationStore {
  try {
    const store = new VerificationStore(workingDirectory, sessionId);
    if (store.setAsideNotice) { logger.warn(store.setAsideNotice); onNotice(store.setAsideNotice); }
    return store;
  }
  catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    logger.warn('Verification journal unavailable; completion evidence for this turn is kept in memory', { cause });
    onNotice(`The verification journal for this workspace could not be opened (${cause}), so this turn's completion evidence is kept in memory and not saved. Check that .goodvibes/verification in the working directory is an ordinary directory this user can read and write.`);
    return new VerificationStore();
  }
}
