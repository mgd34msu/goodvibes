import { OwnedJudgmentWork } from '../runtime/owned-judgment-work.js';
import type { ProviderMessage } from '../providers/interface.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { logger } from '../utils/logger.js';
import { compactMessages, recordCompactionEvent } from './context-compaction.js';
import type { CompactionContext } from './context-compaction.js';
import { recordCompactionSnapshot } from './compaction-snapshots.js';
import type { CompactionReceipt, CompactionResult, CompactionStrategyChoice } from './compaction-types.js';
import { ALREADY_AS_SHORT_AS_IT_GETS, CompactionQualityError, NOTHING_TO_COMPACT_YET, NothingToCompactError } from './compaction-types.js';
import { distillConversation, DistillerUnavailableError } from './distiller-compaction.js';
import { computeQualityScore, LOW_QUALITY_THRESHOLD } from '../runtime/compaction/quality-score.js';
import { isClassicOperation } from '../runtime/decision-policy.js';
import type { CompactionQualityScore } from '../runtime/compaction/quality-score.js';
import type { SessionMemoryStore } from './session-memory.js';
import type { SessionLineageTracker } from './session-lineage.js';
import { summarizeError } from '../utils/error-display.js';
import { captureRevisions, isCurrent, type RevisionSource } from '../utils/revision.js';

/**
 * Score a compaction result through the shared compaction quality scorer.
 * operation without a decision model takes no semantic score, so it resolves to null: the
 * no-reduction guard still protects the conversation, and nothing claims a grade.
 */
async function scoreResult(
  llmMessages: ProviderMessage[],
  result: CompactionResult,
  contextWindow: number,
  work: OwnedJudgmentWork,
): Promise<CompactionQualityScore | null> {
  if (isClassicOperation()) {
    work.assertCurrent();
    logger.warn('Compaction without a decision model: no independent semantic quality score was taken; the no-reduction guard still applies.');
    return null;
  }
  return computeQualityScore(
    {
      sessionId: '',
      messages: llmMessages,
      tokensBefore: result.tokensBeforeEstimate,
      contextWindow,
      strategy: 'autocompact',
    },
    {
      messages: result.messages,
      tokensAfter: result.tokensAfterEstimate,
      summary: result.summary,
      strategy: 'autocompact',
      durationMs: 0,
      warnings: result.validationWarnings,
    },
    work.options('runtime.compaction.quality-score'),
  );
}

/**
 * Run the requested compaction strategy, falling back from `distiller` to the
 * structured strategy when the distillation is unavailable or scores below the
 * quality floor. The SAME quality scorer gates both, a low-quality
 * distillation never replaces the conversation on its own; it defers to
 * structured, and the fallback is named on the returned info.
 */
async function produceCompaction(
  llmMessages: ProviderMessage[],
  compactionContext: CompactionContext,
  registry: ProviderRegistry,
  work: OwnedJudgmentWork,
): Promise<{
  result: CompactionResult;
  strategy: CompactionStrategyChoice;
  requestedStrategy: CompactionStrategyChoice;
  fallbackReason?: string;
  /** The score already taken of `result`, so the caller does not take it twice. */
  quality?: CompactionQualityScore | null;
}> {
  const requested: CompactionStrategyChoice = compactionContext.strategy ?? 'structured';

  if (requested === 'distiller') {
    try {
      const distilled = await distillConversation(compactionContext, registry);
      work.assertCurrent();
      const quality = await scoreResult(llmMessages, distilled, compactionContext.contextWindow, work);
      work.assertCurrent();
      const noReduction = distilled.tokensAfterEstimate >= distilled.tokensBeforeEstimate;
      if (!quality?.isLowQuality && !noReduction) {
        return { result: distilled, strategy: 'distiller', requestedStrategy: 'distiller', quality };
      }
      const reason = quality?.isLowQuality
        ? `distillation quality ${quality.score.toFixed(2)} (${quality.grade}) below floor ${LOW_QUALITY_THRESHOLD}; fell back to structured`
        : `distillation produced no token reduction; fell back to structured`;
      logger.warn('Distiller fell back to structured compaction', { reason });
      const structured = await compactMessages(compactionContext, registry);
      work.assertCurrent();
      return { result: structured, strategy: 'structured', requestedStrategy: 'distiller', fallbackReason: reason };
    } catch (err) {
      work.assertCurrent();
      if (!(err instanceof DistillerUnavailableError)) throw err;
      const reason = `distiller unavailable (${err.message}); fell back to structured`;
      logger.warn('Distiller unavailable; falling back to structured compaction', { reason });
      const structured = await compactMessages(compactionContext, registry);
      work.assertCurrent();
      return { result: structured, strategy: 'structured', requestedStrategy: 'distiller', fallbackReason: reason };
    }
  }

  const structured = await compactMessages(compactionContext, registry);
  work.assertCurrent();
  return { result: structured, strategy: 'structured', requestedStrategy: 'structured' };
}

/**
 * Resolve the effective compaction strategy from the `behavior.compactionStrategy`
 * config value and the `compaction-distiller-strategy` feature-flag state.
 *
 * The distiller only runs when BOTH the config selects it AND the flag is on,
 * the flag is the graduation gate, so a `distiller` config value with a dark
 * flag honestly resolves back to `structured` (the un-graduated default). Any
 * unrecognized config value also resolves to `structured`.
 */
export function resolveCompactionStrategy(
  configStrategy: string | undefined,
  distillerFlagEnabled: boolean,
): CompactionStrategyChoice {
  if (configStrategy === 'distiller' && distillerFlagEnabled) return 'distiller';
  return 'structured';
}

export interface ConversationCompactionHost {
  getMessageCount(): number;
  getMessagesForLLM(): ProviderMessage[];
  replaceMessagesForLLM(newMessages: ProviderMessage[]): void;
  getSessionMemoryStore(): Pick<SessionMemoryStore, 'list'> | null;
  getSessionLineageTracker(): Pick<SessionLineageTracker, 'addCompactionEntry'> & Partial<Pick<SessionLineageTracker, 'getOriginalTask' | 'getEntries'>>;
  /** Optional full conversation serializer used to persist pre-compaction rollback snapshots. */
  toJSON?(): object;
  /** The conversation's revision; with it, "did the conversation change" is an integer compare instead of a re-serialisation. */
  readonly revisionSource?: RevisionSource | undefined;
}

const activeCompactions = new WeakMap<ConversationCompactionHost, OwnedJudgmentWork>();

export async function compactConversation(
  host: ConversationCompactionHost,
  registry: ProviderRegistry,
  modelId: string,
  trigger: 'auto' | 'manual' = 'manual',
  provider?: string,
  context?: CompactionContext,
): Promise<CompactionReceipt | undefined> {
  context?.signal?.throwIfAborted();
  context?.assertCurrent?.();
  if (host.getMessageCount() === 0) return undefined;
  activeCompactions.get(host)?.retire();
  let applied = false;
  let started = false;
  // One owner answers "did the conversation change": its revision, captured once and compared as an integer.
  // A host without one (a test double) is compared by content once per check.
  const conversationRevision = host.revisionSource ? captureRevisions([host.revisionSource]) : undefined;
  let originalMessages: string | undefined;
  const work = new OwnedJudgmentWork({ signal: context?.signal, assertCurrent: () => {
    context?.assertCurrent?.();
    if (activeCompactions.get(host) !== work) throw new Error('Conversation compaction was superseded');
    if (applied || !started) return;
    const changed = conversationRevision
      ? !isCurrent(conversationRevision)
      : JSON.stringify(host.getMessagesForLLM()) !== originalMessages;
    if (changed) throw new Error('Conversation changed during compaction');
  } });
  activeCompactions.set(host, work);

  try {
    work.assertCurrent();
    const llmMessages = host.getMessagesForLLM();
    // Nothing the model reads yet: no summary to make, no model to ask.
    if (llmMessages.length === 0) throw new NothingToCompactError(NOTHING_TO_COMPACT_YET);
    if (!conversationRevision) originalMessages = JSON.stringify(llmMessages);
    // The caller's context was read from this conversation; the same array means the same revision.
    if (context && context.messages !== llmMessages && JSON.stringify(context.messages) !== JSON.stringify(llmMessages)) {
      throw new Error('Conversation changed before compaction');
    }
    started = true;
    // The work reads this copy only; nothing re-serialises it to prove it did not change.
    const compactionContext: CompactionContext = Object.freeze({ ...(context ?? {
      messages: llmMessages,
      trigger,
      extractionModelId: modelId,
      extractionProvider: provider,
      sessionMemories: [],
      agents: [],
      contracts: [],
      activePlan: null,
      lineageEntries: [],
      compactionCount: 0,
      contextWindow: 0,
    }), signal: work.signal, assertCurrent: work.assertCurrent });
    // Select and run the compaction strategy. The distiller (fresh-context)
    // strategy falls back to structured, through the SAME quality scorer,
    // when its distillation is unavailable or scores below the floor; the
    // fallback is named on the receipt.
    const produced = await work.wait(() => produceCompaction(llmMessages, compactionContext, registry, work));
    work.assertCurrent();
    const { result } = produced;

    // A summary no shorter than the conversation gains nothing: said plainly, the
    // conversation kept, and no quality score is spent on it.
    if (result.tokensAfterEstimate >= result.tokensBeforeEstimate) {
      logger.info('Compaction would not shorten the conversation; kept as it is', { trigger, tokensBefore: result.tokensBeforeEstimate, tokensAfter: result.tokensAfterEstimate });
      throw new NothingToCompactError(ALREADY_AS_SHORT_AS_IT_GETS);
    }

    // Quality guard: score the compaction before committing it, once. A
    // low-quality result (e.g. no compression, or a destroyed handoff) is
    // rejected, the full conversation is kept and the failure is surfaced
    // honestly rather than silently swapping in a bad summary. A distillation
    // the strategy step already scored is not scored again.
    const quality = produced.quality !== undefined
      ? produced.quality
      : await work.wait(() => scoreResult(llmMessages, result, compactionContext.contextWindow, work));
    work.assertCurrent();

    const strategyFellBack = produced.strategy !== produced.requestedStrategy;
    // operation without a decision model takes no semantic score: the receipt carries no grade
    // and says why, instead of a fabricated one.
    const receiptBase = {
      trigger,
      strategy: produced.strategy,
      tokensBefore: result.tokensBeforeEstimate,
      tokensAfter: result.tokensAfterEstimate,
      messagesBefore: result.event.messagesBeforeCompaction,
      messagesAfter: result.event.messagesAfterCompaction,
      qualityScore: quality?.score ?? 0,
      qualityGrade: quality?.grade ?? '',
      lowQuality: quality?.isLowQuality ?? false,
      instructionsReinjected: result.event.instructionsReinjected ?? false,
      validationPassed: result.validationWarnings.length === 0,
      sectionsIncluded: result.sections.map((s) => s.id),
      ...(strategyFellBack ? { requestedStrategy: produced.requestedStrategy } : {}),
      ...(produced.fallbackReason ? { strategyFallbackReason: produced.fallbackReason } : {}),
    };

    // Fail honestly when the scorer flags low quality: the conversation is kept
    // rather than swapping in a summary that would lose what it needs.
    if (quality?.isLowQuality) {
      const detail = `Compaction quality ${quality.score.toFixed(2)} (${quality.grade}) below threshold ${LOW_QUALITY_THRESHOLD}; conversation retained. ${quality.description}`;
      logger.warn('Compaction rejected by quality guard, conversation kept', { detail, trigger });
      throw new CompactionQualityError({ ...receiptBase, lowQuality: true, outcome: 'kept-original', detail });
    }

    work.assertCurrent();
    // Capture a full pre-compaction snapshot immediately before replacing messages
    // so the user can inspect and roll back compaction if needed.
    const beforeSnapshotJson = typeof host.toJSON === 'function'
      ? (host.toJSON() as Record<string, unknown>)
      : undefined;
    const preLineageTracker = beforeSnapshotJson ? host.getSessionLineageTracker() : undefined;
    const preLineage = preLineageTracker && typeof preLineageTracker.getOriginalTask === 'function' && typeof preLineageTracker.getEntries === 'function'
      ? { originalTask: preLineageTracker.getOriginalTask(), entries: preLineageTracker.getEntries() }
      : undefined;

    host.replaceMessagesForLLM(result.messages);
    applied = true;

    let snapshotId: string | undefined;
    if (beforeSnapshotJson) {
      const snap = recordCompactionSnapshot({
        sessionId: compactionContext.sessionId ?? '',
        timestamp: result.event.timestamp,
        trigger,
        strategy: produced.strategy,
        messagesBefore: result.event.messagesBeforeCompaction,
        messagesAfter: result.event.messagesAfterCompaction,
        tokensBeforeEstimate: result.tokensBeforeEstimate,
        tokensAfterEstimate: result.tokensAfterEstimate,
        before: beforeSnapshotJson,
        ...(preLineage ? { lineage: preLineage } : {}),
      });
      snapshotId = snap.snapshotId;
      result.event.snapshotId = snapshotId;
    }
    if (produced.strategy === 'distiller') {
      recordCompactionEvent(result.event);
    }

    const receipt: CompactionReceipt = {
      ...receiptBase,
      outcome: 'applied',
      ...(snapshotId ? { snapshotId } : {}),
      ...(quality === null ? { detail: 'Compaction without a decision model: no independent semantic quality score was taken.' } : { quality }),
    };
    // The conversation is already replaced. A failure in the bookkeeping below
    // (memory read, lineage entry, log) must not turn an applied compaction
    // into a "failed" one, so it is logged and the receipt still returns.
    try {
      // Disposal during a host callback cannot undo already-applied messages.
      if (!work.current) return receipt;
      const memoryStore = host.getSessionMemoryStore();
      if (!work.current) return receipt;
      const memoriesCount = memoryStore?.list().length ?? 0;
      if (!work.current) return receipt;
      const memoriesPart = memoriesCount > 0 ? `, ${memoriesCount} pinned memories` : '';
      const saved = result.tokensBeforeEstimate - result.tokensAfterEstimate;
      const savedKTokens = Math.round(saved / 1000);
      const lineage = host.getSessionLineageTracker();
      if (!work.current) return receipt;
      lineage.addCompactionEntry(
        `${trigger} compact, saved ~${savedKTokens}K tokens${memoriesPart}.`,
      );

      if (!work.current) return receipt;
      logger.info('Conversation compacted', {
        trigger,
        messagesBeforeCompaction: result.event.messagesBeforeCompaction,
        messagesAfterCompaction: result.event.messagesAfterCompaction,
        tokensBeforeEstimate: result.tokensBeforeEstimate,
        tokensAfterEstimate: result.tokensAfterEstimate,
        tokensSaved: saved,
        ...(quality ? { qualityScore: quality.score, qualityGrade: quality.grade } : {}),
      });
    } catch (bookkeepingError: unknown) {
      logger.warn('Compaction applied, but recording it failed', { error: summarizeError(bookkeepingError), trigger });
    }

    return receipt;
  } catch (err: unknown) {
    if (!work.current || err instanceof CompactionQualityError || err instanceof NothingToCompactError) throw err;
    const msg = summarizeError(err);
    logger.error('Compact failed', { error: msg });
    throw err;
  } finally {
    if (activeCompactions.get(host) === work) activeCompactions.delete(host);
    work.retire();
  }
}
