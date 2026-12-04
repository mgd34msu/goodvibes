import { readCompactionSections } from '../runtime/compaction/section-readings.js';
import { OwnedJudgmentWork } from '../runtime/owned-judgment-work.js';
/**
 * context-compaction.ts
 *
 * Context compaction engine for the GoodVibes platform runtime.
 *
 * Architecture:
 *   - Deterministic structure: fixed sections assembled in order
 *   - Canonical source-membership readings: conversation, tool results, resolved problems
 *   - Provider prose generation only for the already-structured older contract summary
 *   - Rule-based sections: handoff, memories, current task, running agents,
 *     agent activity table, plan progress, session lineage
 *   - Post-compaction validation: sanity-checks required sections
 *   - Context-window-aware thresholds
 *
 * Public API:
 *   estimateConversationTokens(messages)  , rough token count for a message array
 *   estimateTokens(text)                  , rough token count for a string
 *   shouldAutoCompact(opts)               , check if configured usage threshold or safety buffer is exceeded
 *   compactSmallWindow(messages, keepRecent), simplified compaction for small context windows
 *   compactMessages(ctx, registry)        , structured compaction entry point
 *   checkAndCompact(autoOpts, ctx)        , check and compact if threshold exceeded
 *   getCompactionEvents()                 , return compaction event log
 *   getLastCompactionEvent()              , return most recent compaction event
 */

import type { ProviderMessage, ContentPart } from '../providers/interface.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { callWithFailover, failoverTargetOf, type FailoverTarget } from '../providers/failover.js';
import { logger } from '../utils/logger.js';
import type { ConfigManager } from '../config/manager.js';
import type {
  CompactionSection,
  CompactionContext,
  CompactionResult,
  CompactionEvent,
  CompactionConfig,
} from './compaction-types.js';
import { compactionConfigForWindow, IMAGE_TOKEN_ESTIMATE, estimateTokens } from './compaction-types.js';
import {
  extractCumulativeTrackedFiles,
  formatTrackedFilesSection,
  hasOrphanToolResult,
  splitOversizedTurn,
  summarizeSplitTurnPrefix,
  trimKeptTailToBudget,
} from './compaction-split.js';
import {
  buildHandoffHeader,
  buildSessionMemories,
  buildCurrentTask,
  buildRunningAgents,
  buildCompletedAgentWork,
  gatherRecentConversation,
  buildAgentActivityTable,
  buildOlderAgentSummaryPrompt,
  buildPlanProgress,
  buildSessionLineage,
  buildReinjectedInstructions,
  stripReinjectedInstructions,
  extractText,
  isCompactionHandoff,
  handoffCurrentTask,
} from './compaction-sections.js';
import { isActiveAgent } from '../tools/agent/predicates.js';

export type { CompactionEvent, CompactionResult, CompactionContext } from './compaction-types.js';

export interface AutoCompactOptions {
  /** Current input token count from last LLM response. */
  currentTokens: number;
  /** Maximum context window for the current model. */
  contextWindow: number;
  /** Whether auto-compact is already in progress (prevent re-entry). */
  isCompacting: boolean;
  /**
   * Usage percentage that triggers compaction. Defaults to 80. Set to 0 to disable
   * the percentage trigger; the safety buffer still applies as an independent backstop.
   */
  thresholdPercent?: number | undefined;
  /** Remaining-token safety buffer that also triggers compaction. Defaults to 15000. */
  minRemainingTokens?: number | undefined;
}

export interface AutoCompactDecision {
  readonly shouldCompact: boolean;
  readonly reason: 'threshold' | 'safety-buffer' | null;
  readonly currentTokens: number;
  readonly contextWindow: number;
  readonly usagePct: number;
  readonly thresholdPercent: number;
  readonly thresholdTokens: number;
  readonly remainingTokens: number;
  readonly safetyBufferTokens: number;
}

// ---------------------------------------------------------------------------
// Compaction trigger constants
// ---------------------------------------------------------------------------

/**
 * Default remaining-token safety buffer for auto-compaction. Acts as a backstop:
 * compaction triggers when the remaining context drops below this buffer. 15k gives
 * room for the ~6.5k compaction output + LLM extraction calls on large windows.
 * The effective buffer is capped at SAFETY_BUFFER_MAX_WINDOW_FRACTION of the context
 * window (see getAutoCompactDecision) so it scales down on small/medium windows instead
 * of forcing near-constant compaction, while remaining an independent backstop on large windows.
 */
export const COMPACTION_BUFFER_TOKENS = 15_000;
/**
 * The remaining-token safety buffer is capped at this fraction of the context
 * window. A fixed token buffer (COMPACTION_BUFFER_TOKENS) must not reserve an
 * outsized share of small/medium windows, so the effective buffer is the lesser
 * of the configured buffer and this fraction of the window. On a 128k window the
 * full buffer applies (128k * 0.125 = 16k >= 15k); on smaller windows it scales
 * down so the backstop fires near the window edge rather than on near-empty
 * conversations, while still firing independently of high percentage thresholds.
 */
export const SAFETY_BUFFER_MAX_WINDOW_FRACTION = 0.125;
export const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 80;

/**
 * Context windows smaller than this use simplified compaction (summarize last N messages)
 * instead of the full structured output, since there isn't enough room for extraction calls.
 */
export const SMALL_WINDOW_THRESHOLD = 12_000;
/** Messages small-window compaction keeps verbatim; a conversation this short has nothing it can remove. */
export const SMALL_WINDOW_KEEP_RECENT = 10;

// ---------------------------------------------------------------------------
// Compaction event log (in-memory, shared by the sessions of this process)
// ---------------------------------------------------------------------------

const compactionEvents: CompactionEvent[] = [];

/** Append a compaction event to the process-wide bounded compaction log. */
export function recordCompactionEvent(event: CompactionEvent): void {
  compactionEvents.push(event);
  if (compactionEvents.length > 50) compactionEvents.shift();
}

export function getCompactionEvents(): readonly CompactionEvent[] {
  return compactionEvents;
}

/**
 * The most recent compaction event. The log is shared by every session in the
 * process, so pass the session id to read that session's own latest event
 * instead of whichever session compacted last.
 */
export function getLastCompactionEvent(sessionId?: string): CompactionEvent | null {
  for (let index = compactionEvents.length - 1; index >= 0; index--) {
    const event = compactionEvents[index]!;
    if (sessionId === undefined || event.sessionId === sessionId) return event;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/** Rough token estimate: 4 chars ≈ 1 token. Used for threshold checks. */
export function estimateConversationTokens(messages: ProviderMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as ContentPart[]) {
        if (part.type === 'text') {
          total += estimateTokens(part.text);
        } else if (part.type === 'image') {
          total += IMAGE_TOKEN_ESTIMATE;
        }
      }
    }
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      total += estimateTokens(JSON.stringify(msg.toolCalls));
    }
  }
  return total;
}

export { estimateTokens } from './compaction-types.js';

// ---------------------------------------------------------------------------
// Should compact?
// ---------------------------------------------------------------------------

function normalizeThresholdPercent(value: number | undefined): number {
  if (value === undefined) return DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
  if (!Number.isFinite(value)) return DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
  return Math.max(0, Math.min(100, value));
}

/**
 * The configured auto-compact threshold percent, 0 when auto-compaction is
 * off: `behavior.compactionStrategy` 'off' turns session compaction off
 * entirely, so the trigger reports a disabled threshold.
 */
export function readAutoCompactThreshold(configManager: Pick<ConfigManager, 'get'>): number {
  if (configManager.get('behavior.compactionStrategy') === 'off') return 0;
  const raw = Number(configManager.get('behavior.autoCompactThreshold') ?? 0);
  return Number.isFinite(raw) ? raw : 0;
}

export function getAutoCompactDecision(opts: AutoCompactOptions): AutoCompactDecision {
  const currentTokens = Math.max(0, opts.currentTokens);
  const contextWindow = Math.max(0, opts.contextWindow);
  const thresholdPercent = normalizeThresholdPercent(opts.thresholdPercent);
  const safetyBufferTokens = Math.max(0, opts.minRemainingTokens ?? COMPACTION_BUFFER_TOKENS);
  const usagePct = contextWindow > 0 ? (currentTokens / contextWindow) * 100 : 0;
  const thresholdTokens = contextWindow > 0 ? Math.floor((contextWindow * thresholdPercent) / 100) : 0;
  const remainingTokens = Math.max(0, contextWindow - currentTokens);
  // Scale the flat safety buffer to the window so a fixed token buffer never
  // reserves an outsized share of small/medium windows. A flat 15k buffer would
  // trip a 20k window at ~25% usage, and would fire on every request, even an
  // empty conversation, for any window at or below the buffer size. Capping the
  // buffer at a fraction of the window keeps the full configured buffer on large
  // windows (e.g. 128k) while scaling it down on small ones, WITHOUT collapsing
  // the backstop for high (or disabled) percentage thresholds, where the buffer
  // is the only thing standing between usage and the window edge. (Clamping to
  // the threshold headroom instead would make the buffer fire no earlier than the
  // threshold itself, nullifying it as an independent backstop.)
  const effectiveBuffer = Math.min(
    safetyBufferTokens,
    Math.floor(contextWindow * SAFETY_BUFFER_MAX_WINDOW_FRACTION),
  );
  let reason: AutoCompactDecision['reason'] = null;

  if (!opts.isCompacting && contextWindow > 0) {
    if (thresholdPercent > 0 && currentTokens >= thresholdTokens) {
      reason = 'threshold';
    } else if (currentTokens > 0 && effectiveBuffer > 0 && remainingTokens <= effectiveBuffer) {
      reason = 'safety-buffer';
    }
  }

  return {
    shouldCompact: reason !== null,
    reason,
    currentTokens,
    contextWindow,
    usagePct,
    thresholdPercent,
    thresholdTokens,
    remainingTokens,
    safetyBufferTokens,
  };
}

/**
 * Returns true when context usage reaches the configured percentage threshold
 * or the remaining-token safety buffer is exhausted, unless compaction is
 * already active.
 */
export function shouldAutoCompact(opts: AutoCompactOptions): boolean {
  return getAutoCompactDecision(opts).shouldCompact;
}

// ---------------------------------------------------------------------------
// Small-window simplified compaction
// ---------------------------------------------------------------------------

export interface SmallWindowCompactionOptions {
  /** Complete summary supplied by a Pre:compact hook override. */
  readonly summaryOverride?: string | undefined;
  /** Optional budget overrides from a Pre:compact hook (caps kept recent messages). */
  readonly budgetOverrides?: Partial<CompactionConfig> | undefined;
  /** Optional custom instructions note from a Pre:compact hook or manual /compact. */
  readonly customInstructions?: string | undefined;
}

/**
 * Simplified compaction for context windows smaller than SMALL_WINDOW_THRESHOLD (12k).
 * There isn't enough room for LLM extraction calls, so we just keep the last
 * `keepRecent` messages and add a note that says the rest was dropped, not summarised.
 *
 * Honors `Pre:compact:*` `summaryOverride` and `budgetOverrides`, and never starts the
 * retained slice with an orphaned `role: 'tool'` result.
 *
 * @param messages - Full conversation message array
 * @param keepRecent - Number of recent messages to keep verbatim (default: 10)
 * @param options - Optional hook overrides (summaryOverride, budgetOverrides, customInstructions)
 * @returns Truncated message array with a notice pair prepended
 */
export function compactSmallWindow(
  messages: ProviderMessage[],
  keepRecent = SMALL_WINDOW_KEEP_RECENT,
  options?: SmallWindowCompactionOptions,
): ProviderMessage[] {
  if (options?.summaryOverride && options.summaryOverride.trim().length > 0) {
    const trackedText = formatTrackedFilesSection(extractCumulativeTrackedFiles(messages));
    const parts = [options.summaryOverride.trim()];
    if (trackedText) parts.push(`## Tracked Files\n${trackedText}`);
    return [{ role: 'user' as const, content: parts.join('\n\n') }];
  }

  const keepCount = Math.max(0, keepRecent);
  const maxTailTokens = options?.budgetOverrides
    ? Math.min(
        options.budgetOverrides.recentConversationBudget ?? Number.POSITIVE_INFINITY,
        options.budgetOverrides.totalCeiling ?? Number.POSITIVE_INFINITY,
      )
    : Number.POSITIVE_INFINITY;

  if (
    messages.length <= keepCount
    && (!Number.isFinite(maxTailTokens) || estimateConversationTokens(messages) <= maxTailTokens)
  ) {
    return messages;
  }

  let recentMessages = keepCount > 0 ? messages.slice(-keepCount) : [];
  // Drop any leading orphaned tool results whose matching assistant tool_call was omitted.
  while (recentMessages.length > 0 && (recentMessages[0]!.role === 'tool' || hasOrphanToolResult(recentMessages))) {
    const first = recentMessages[0]!;
    if (first.role === 'tool') {
      recentMessages.shift();
      continue;
    }
    let dropCount = 1;
    if (first.role === 'assistant' && first.toolCalls?.length) {
      const ids = new Set(first.toolCalls.map((tc) => tc.id));
      while (dropCount < recentMessages.length) {
        const next = recentMessages[dropCount]!;
        if (next.role === 'tool' && ids.has(next.callId)) dropCount++;
        else break;
      }
    }
    recentMessages.splice(0, dropCount);
  }

  const focusNote = options?.customInstructions?.trim()
    ? ` Focus note: ${options.customInstructions.trim()}`
    : '';
  const buildSummaryMsg = (omitted: number): ProviderMessage => ({
    role: 'user' as const,
    content: `[Context compacted, small window mode: ${omitted} earlier message${omitted === 1 ? ' was' : 's were'} dropped, not summarised, to fit the context window. Their tool results are gone: re-read any file you still need.${focusNote}]`,
  });
  const buildSummaryReply = (omitted: number): ProviderMessage => ({
    role: 'assistant' as const,
    content: `[${omitted} earlier messages omitted to fit context window. Continuing from recent conversation.]`,
  });

  if (Number.isFinite(maxTailTokens) && recentMessages.length > 0) {
    const budgetOmitted = Math.max(2, messages.length);
    const noticeMessages: ProviderMessage[] = [
      buildSummaryMsg(budgetOmitted),
      buildSummaryReply(budgetOmitted),
    ];
    recentMessages = trimKeptTailToBudget(
      noticeMessages,
      recentMessages,
      Math.max(0, maxTailTokens),
      estimateConversationTokens,
    );
  }

  const omittedCount = messages.length - recentMessages.length;
  if (omittedCount <= 0) return messages;

  const summaryMsg = buildSummaryMsg(omittedCount);
  if (recentMessages[0]?.role === 'assistant') {
    return [summaryMsg, ...recentMessages];
  }
  const summaryReply = buildSummaryReply(omittedCount);
  return [summaryMsg, summaryReply, ...recentMessages];
}

/** The section id a small-window compaction records: messages were dropped, not summarised. */
export const SMALL_WINDOW_DROP_SECTION = 'small-window-drop';

/**
 * Record a small-window compaction in the event log, so compaction history
 * shows that the oldest messages were dropped (not summarised) and how many.
 */
export function recordSmallWindowCompaction(
  before: ProviderMessage[],
  after: ProviderMessage[],
  meta: {
    readonly modelId: string;
    readonly trigger: 'auto' | 'manual';
    readonly sessionId?: string | undefined;
    readonly snapshotId?: string | undefined;
  },
): CompactionEvent {
  const event: CompactionEvent = {
    timestamp: Date.now(),
    messagesBeforeCompaction: before.length,
    messagesAfterCompaction: after.length,
    tokensBeforeEstimate: estimateConversationTokens(before),
    tokensAfterEstimate: estimateConversationTokens(after),
    modelId: meta.modelId,
    trigger: meta.trigger,
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.snapshotId !== undefined ? { snapshotId: meta.snapshotId } : {}),
    sectionsIncluded: [SMALL_WINDOW_DROP_SECTION],
    validationPassed: true,
    instructionsReinjected: false,
  };
  recordCompactionEvent(event);
  return event;
}

// ---------------------------------------------------------------------------
// LLM extraction helper
// ---------------------------------------------------------------------------

/**
 * Call the LLM with a prompt and return the trimmed response text.
 * Returns null on any failure (compaction should degrade gracefully).
 */
async function llmExtract(
  registry: ProviderRegistry,
  modelId: string,
  providerName: string | undefined,
  prompt: string,
  label: string,
  ctx: CompactionContext,
): Promise<string | null> {
  const work = new OwnedJudgmentWork(ctx);
  work.assertCurrent();
  if (!prompt.trim()) return null;

  // A dedicated helper route takes the summary; it answers null when none is
  // configured, and the extraction model below answers instead.
  const helper = ctx.helperModel;
  if (helper) {
    let answer: string | null;
    try {
      answer = await work.wait(() => helper.chat('compaction', prompt, { helperOnly: true, signal: ctx.signal, timeoutMs: 0 }));
    } catch {
      work.assertCurrent();
      logger.warn(`Compaction: helper model extraction failed for ${label}`);
      return null;
    }
    work.assertCurrent();
    if (answer !== null) {
      const text = answer.trim();
      if (!text) logger.warn(`Compaction: helper model returned empty response for ${label}`);
      return text || null;
    }
  }

  let first: FailoverTarget | undefined;
  try {
    first = failoverTargetOf(registry, modelId, providerName);
    if (!first) throw new Error(`Model '${modelId}' is not in registry.`);
  } catch {
    work.assertCurrent();
    logger.warn(`Compaction: failed to get provider for ${label}`, {
      modelId,
    });
    return null;
  }

  try {
    work.assertCurrent();
    // The extraction model fails over like a turn: its other sign-ins, then provider.fallbackModels.
    const response = await callWithFailover({ registry, first, purpose: `Compaction (${label})`, signal: ctx.signal },
      (target) => work.wait(() => target.provider.chat({
        messages: [{ role: 'user', content: ctx.customInstructions ? `${prompt}\n\nAdditional compaction instructions:\n${ctx.customInstructions}` : prompt }],
        model: target.modelId,
        noCacheWrite: true,
        signal: ctx.signal,
      })));
    work.assertCurrent();
    const text = response.content?.trim() ?? '';
    if (!text) {
      logger.warn(`Compaction: LLM returned empty response for ${label}`);
      return null;
    }
    return text;
  } catch {
    work.assertCurrent();
    logger.warn(`Compaction: LLM extraction failed for ${label}`, {
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Post-compaction validation
// ---------------------------------------------------------------------------

function validateCompaction(
  sections: CompactionSection[],
  ctx: CompactionContext,
  totalTokens: number,
  config: CompactionConfig,
): string[] {
  const warnings: string[] = [];
  const sectionIds = new Set(sections.map((s) => s.id));

  if (!sectionIds.has('handoff-header')) {
    warnings.push('CRITICAL: handoff-header section is missing');
  }
  if (!sectionIds.has('current-task')) {
    warnings.push('WARNING: current-task section is missing');
  }

  const hasRunningAgents = ctx.agents.some(isActiveAgent);
  if (hasRunningAgents && !sectionIds.has('running-agents')) {
    warnings.push('WARNING: running agents exist but running-agents section is missing');
  }

  if (ctx.sessionMemories.length > 0 && !sectionIds.has('session-memories')) {
    warnings.push('WARNING: session memories exist but session-memories section is missing');
  }

  if (ctx.compactionCount > 0 && !ctx.originalTask) {
    warnings.push(
      'WARNING: compactionCount > 0 but originalTask is missing, lineage may be broken upstream',
    );
  }

  if (totalTokens > config.totalCeiling) {
    warnings.push(
      `WARNING: total tokens (${totalTokens}) exceeds ceiling (${config.totalCeiling})`,
    );
  }

  return warnings;
}

/**
 * resolveLineageOriginalTask, decide what text (if any) to show as
 * "Original task" in the session-lineage section.
 *
 * The lastUserMsg fallback is only valid for the very first compaction of a
 * session (compactionCount === 0): a genuine edge case where originalTask was
 * never recorded upstream. Past that point, falling back to the current
 * last-user-message would silently mislabel the CURRENT task as "Original
 * task" once real lineage exists, so the fallback is gated to
 * compactionCount === 0 only. See the matching `validateCompaction` warning
 * for compactionCount > 0 with a missing originalTask.
 */
export function resolveLineageOriginalTask(
  originalTask: string | undefined,
  lastUserMsg: string | null,
  compactionCount: number,
): string | undefined {
  return originalTask ?? (compactionCount === 0 ? lastUserMsg ?? undefined : undefined);
}

// ---------------------------------------------------------------------------
// Assemble compacted output
// ---------------------------------------------------------------------------

function assembleSections(sections: CompactionSection[]): string {
  const parts: string[] = [];
  for (const section of sections) {
    if (section.header) {
      parts.push(section.header);
    }
    parts.push(section.content);
    parts.push(''); // blank line between sections
  }
  return parts.join('\n').trimEnd();
}

// ---------------------------------------------------------------------------
// Core compaction logic
// ---------------------------------------------------------------------------

/**
 * compactMessages, structured compaction entry point.
 */
export async function compactMessages(
  ctx: CompactionContext,
  registry: ProviderRegistry,
): Promise<CompactionResult> {
  // The caller's own check (the conversation revision) says whether the source moved; the context is not re-serialised.
  const work = new OwnedJudgmentWork({ signal: ctx.signal, assertCurrent: () => { ctx.assertCurrent?.(); } });
  try { return await runCompaction(ctx, registry, work); }
  finally { work.retire(); }
}

/**
 * runCompaction, structured compaction implementation.
 *
 * Accepts a CompactionContext containing all data sources. Makes targeted LLM
 * calls for substance filtering and extraction (parallelized), assembles a
 * structured handoff context, validates it, and returns a CompactionResult.
 */
async function runCompaction(
  ctx: CompactionContext,
  registry: ProviderRegistry,
  work: OwnedJudgmentWork,
): Promise<CompactionResult> {
  work.assertCurrent();
  const baseConfig = compactionConfigForWindow(ctx.contextWindow);
  const config = ctx.budgetOverrides ? { ...baseConfig, ...ctx.budgetOverrides } : baseConfig;
  const tokensBeforeEstimate = estimateConversationTokens(ctx.messages);

  if (ctx.summaryOverride && ctx.summaryOverride.trim().length > 0) {
    const header = buildHandoffHeader();
    const reinjected = buildReinjectedInstructions(ctx.instructionChain, ctx.activeSkillFrontmatter);
    const trackedText = formatTrackedFilesSection(extractCumulativeTrackedFiles(ctx.messages, ctx.trackedFiles));
    const overrideParts = [header.content];
    if (reinjected) overrideParts.push(reinjected.header, reinjected.content);
    overrideParts.push(ctx.summaryOverride.trim());
    if (trackedText) overrideParts.push('## Tracked Files', trackedText);
    const compactedText = overrideParts.join('\n\n');
    const newMessages: ProviderMessage[] = [{ role: 'user', content: compactedText }];
    const tokensAfterEstimate = estimateConversationTokens(newMessages);
    const overrideEvent: CompactionEvent = {
      timestamp: Date.now(),
      messagesBeforeCompaction: ctx.messages.length,
      messagesAfterCompaction: newMessages.length,
      tokensBeforeEstimate,
      tokensAfterEstimate,
      modelId: ctx.extractionModelId,
      trigger: ctx.trigger,
      ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      sectionsIncluded: ['handoff-header', ...(reinjected ? ['reinjected-instructions'] : []), 'hook-summary-override', ...(trackedText ? ['tracked-files'] : [])],
      validationPassed: true,
      instructionsReinjected: reinjected !== null,
    };
    compactionEvents.push(overrideEvent);
    if (compactionEvents.length > 50) compactionEvents.shift();
    return {
      messages: newMessages,
      summary: compactedText,
      tokensBeforeEstimate,
      tokensAfterEstimate,
      event: overrideEvent,
      sections: [header, ...(reinjected ? [reinjected] : [])],
      validationWarnings: [],
    };
  }

  logger.info('Context compaction: starting', {
    trigger: ctx.trigger,
    messageCount: ctx.messages.length,
    tokensBeforeEstimate,
    agentCount: ctx.agents.length,
    contractCount: ctx.contracts.length,
  });

  // ---------------------------------------------------------------------------
  // Build rule-based sections (no LLM needed)
  // ---------------------------------------------------------------------------
  const sections: CompactionSection[] = [];

  // Handoff header (always present)
  sections.push(buildHandoffHeader());

  // Re-inject the standing instruction chain + active skill frontmatter at the
  // compaction boundary so compaction never silently strips them. Placed right
  // after the handoff header, at the top of the compacted context.
  const reinjectedSection = buildReinjectedInstructions(
    ctx.instructionChain,
    ctx.activeSkillFrontmatter,
  );
  if (reinjectedSection) sections.push(reinjectedSection);
  const instructionsReinjected = reinjectedSection !== null;

  // Strip any instruction block a PRIOR compaction re-injected out of the
  // message history before deriving message-based sections, so the block is
  // not summarized back in on top of the fresh copy above (no duplication
  // across repeated compactions). String-content messages are the only ones
  // that can carry a re-injected block (compaction output is a string).
  const messages: ProviderMessage[] = ctx.messages.map((m) => {
    if (typeof m.content === 'string' && m.content.includes('goodvibes:reinjected-instructions')) {
      return { ...m, content: stripReinjectedInstructions(m.content) };
    }
    return m;
  });

  // Current task
  const planTitle = ctx.activePlan?.title ?? null;
  const lastUserMsg = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === 'user') {
        const text = extractText(msg.content);
        // A previous compaction's handoff stands for the request it carried forward, not for itself.
        if (isCompactionHandoff(text)) {
          const carried = handoffCurrentTask(text);
          if (carried) return carried;
          continue;
        }
        if (text.trim()) return text.trim();
      }
    }
    return null;
  })();
  const currentTaskSection = buildCurrentTask(planTitle, lastUserMsg);
  if (currentTaskSection) sections.push(currentTaskSection);

  // Session memories
  const memoriesSection = buildSessionMemories([...ctx.sessionMemories]);
  if (memoriesSection) sections.push(memoriesSection);

  // Running agents, grouped under their contracts
  const runningSection = buildRunningAgents(ctx.agents, ctx.contracts);
  if (runningSection) sections.push(runningSection);

  // Agent activity table (rule-based, needed before LLM calls to determine
  // remaining). Built before completed work, which leaves the contracts that
  // did not fit to the older-agent summary.
  const { section: activitySection, remainingContracts } = buildAgentActivityTable(
    ctx.contracts,
    config.agentActivityBudget,
  );

  // Completed agent work (rule-based): contract and unit answers, and
  // standalone agents that work for no contract
  const completedSection = buildCompletedAgentWork(
    ctx.agents,
    ctx.contracts,
    new Set(remainingContracts.map((c) => c.id)),
  );
  if (completedSection) sections.push(completedSection);
  if (activitySection) sections.push(activitySection);

  // ---------------------------------------------------------------------------
  // Partition oversized active turn BEFORE summarization so kept tail messages
  // are never duplicated inside the generated summary.
  // ---------------------------------------------------------------------------
  const maxTailForWindow = ctx.contextWindow > 0
    ? Math.max(500, Math.floor(ctx.contextWindow * 0.4))
    : config.totalCeiling;
  const requestedTailBudget = ctx.budgetOverrides?.recentConversationBudget !== undefined
    ? Math.max(0, config.recentConversationBudget)
    : Math.max(2_000, config.recentConversationBudget);
  const keepTailTokens = Math.min(requestedTailBudget, maxTailForWindow);
  const turnSplit = splitOversizedTurn(messages, keepTailTokens);
  const messagesToSummarize: ProviderMessage[] = turnSplit.wasSplit
    ? [...turnSplit.historyMessages, ...turnSplit.turnPrefixMessages]
    : messages;

  // ---------------------------------------------------------------------------
  // Prepare canonical source selection and the older-work prose prompt
  // ---------------------------------------------------------------------------
  const gatheredMessages = gatherRecentConversation(
    messagesToSummarize,
    config.recentConversationBudget,
  );
  const olderPrompt = remainingContracts.length > 0
    ? buildOlderAgentSummaryPrompt(remainingContracts)
    : '';
  const [selected, olderSummary] = await Promise.all([
    readCompactionSections({
      messages: messagesToSummarize,
      gathered: gatheredMessages,
      conversationBudget: config.recentConversationBudget,
      toolBudget: config.toolResultsBudget,
      problemsBudget: config.resolvedProblemsBudget,
    }, work),
    llmExtract(registry, ctx.extractionModelId, ctx.extractionProvider, olderPrompt, 'older-agent-summary', { ...ctx, signal: work.signal, assertCurrent: work.assertCurrent }),
  ]);
  const { conversation: filteredText, tools: toolSummary, problems: problemsText } = selected;
  work.assertCurrent();

  // ---------------------------------------------------------------------------
  // Assemble source-selected sections and the older-work prose summary
  // ---------------------------------------------------------------------------

  // Recent conversation: only qualified source membership, never prose fallback.
  if (filteredText) {
    sections.push({
      id: 'recent-conversation',
      header: '## Recent Conversation',
      content: filteredText,
      tokens: estimateTokens('## Recent Conversation\n' + filteredText),
    });
  }

  // Tool results
  if (toolSummary) {
    sections.push({
      id: 'tool-results',
      header: '## Tool Results & Files Modified',
      content: toolSummary,
      tokens: estimateTokens('## Tool Results & Files Modified\n' + toolSummary),
    });
  }

  // Older agent summary
  if (olderSummary) {
    sections.push({
      id: 'older-agent-summary',
      header: '## Older Work Summary',
      content: olderSummary,
      tokens: estimateTokens('## Older Work Summary\n' + olderSummary),
    });
  }

  // Resolved problems
  // EMPTY is the extraction protocol's exact sentinel. Preserve every other
  // response in full; wording inside a useful finding must never erase it.
  if (problemsText && problemsText.trim() !== 'EMPTY') {
    sections.push({
      id: 'resolved-problems',
      header: '## Resolved Problems',
      content: problemsText,
      tokens: estimateTokens('## Resolved Problems\n' + problemsText),
    });
  }

  // Plan progress (rule-based)
  const planSection = buildPlanProgress(ctx.activePlan);
  if (planSection) sections.push(planSection);

  // Split-turn awareness: when a single active turn dominates the context window,
  // record a concise summary of the turn's earlier prefix before the kept tail.
  if (turnSplit.wasSplit && turnSplit.turnPrefixMessages.length > 0) {
    const prefixSummary = summarizeSplitTurnPrefix(turnSplit.turnPrefixMessages);
    sections.push({
      id: 'split-turn-prefix',
      header: '## Active Turn Prefix',
      content: prefixSummary,
      tokens: estimateTokens(prefixSummary),
    });
  }

  // Cumulative file tracking across compactions (read vs modified)
  const trackedFiles = extractCumulativeTrackedFiles(ctx.messages, ctx.trackedFiles);
  const trackedText = formatTrackedFilesSection(trackedFiles);
  if (trackedText) {
    sections.push({
      id: 'tracked-files',
      header: '## Tracked Files',
      content: trackedText,
      tokens: estimateTokens(trackedText),
    });
  }

  // Session lineage (rule-based, append-only)
  const lineageSection = buildSessionLineage(
    resolveLineageOriginalTask(ctx.originalTask, lastUserMsg, ctx.compactionCount),
    ctx.lineageEntries,
    ctx.compactionCount,
  );
  if (lineageSection) sections.push(lineageSection);

  // ---------------------------------------------------------------------------
  // Assemble, append & budget-trim split-turn tail, then validate final size
  // ---------------------------------------------------------------------------
  const compactedText = assembleSections(sections);
  const reinjectedTokens = reinjectedSection?.tokens ?? 0;
  // Build the new message list: compacted summary followed by budget-validated split-turn tail
  const summaryMessages: ProviderMessage[] = [
    {
      role: 'user',
      content: compactedText,
    },
  ];
  const summaryTokens = estimateConversationTokens(summaryMessages);
  const ceilingCap = ctx.budgetOverrides?.totalCeiling !== undefined
    ? config.totalCeiling + reinjectedTokens
    : (ctx.contextWindow > 0
      ? Math.min(Math.floor(ctx.contextWindow * 0.8), config.totalCeiling + keepTailTokens + reinjectedTokens)
      : config.totalCeiling + keepTailTokens + reinjectedTokens);
  const maxTotalTokens = tokensBeforeEstimate > summaryTokens
    ? Math.min(ceilingCap, Math.max(summaryTokens, tokensBeforeEstimate - 1))
    : ceilingCap;

  const newMessages: ProviderMessage[] = [...summaryMessages];
  if (turnSplit.wasSplit && turnSplit.keptTailMessages.length > 0) {
    const trimmedTail = trimKeptTailToBudget(
      summaryMessages,
      turnSplit.keptTailMessages,
      maxTotalTokens,
      estimateConversationTokens,
    );
    if (trimmedTail.length > 0) {
      const firstTail = trimmedTail[0];
      if (firstTail && firstTail.role === 'user') {
        // Keep alternating role order valid when the retained tail starts with a user message.
        newMessages.push({ role: 'assistant', content: 'Understood. Continuing with the active turn context.' });
      }
      newMessages.push(...trimmedTail);
    }
  }

  const tokensAfterEstimate = estimateConversationTokens(newMessages);

  // The re-injected standing-instruction block is mandatory content, not
  // summarized history, so it is excluded from the summary token-ceiling check
  // (it must never be dropped to fit the budget).
  const ceilingTokens = sections
    .filter((s) => s.id !== 'reinjected-instructions')
    .reduce((sum, s) => sum + s.tokens, 0);
  const validationWarnings = validateCompaction(sections, ctx, ceilingTokens, config);
  if (ctx.contextWindow > 0 && tokensAfterEstimate > ctx.contextWindow) {
    validationWarnings.push(
      `WARNING: compacted conversation (${tokensAfterEstimate} tokens) exceeds context window (${ctx.contextWindow})`,
    );
  }
  if (ctx.budgetOverrides?.totalCeiling !== undefined && (tokensAfterEstimate - reinjectedTokens) > config.totalCeiling) {
    validationWarnings.push(
      `WARNING: compacted conversation (${tokensAfterEstimate - reinjectedTokens} tokens) exceeds overridden ceiling (${config.totalCeiling})`,
    );
  }

  if (validationWarnings.length > 0) {
    logger.warn('Context compaction: validation warnings', { warnings: validationWarnings });
  }

  const event: CompactionEvent = {
    timestamp: Date.now(),
    messagesBeforeCompaction: ctx.messages.length,
    messagesAfterCompaction: newMessages.length,
    tokensBeforeEstimate,
    tokensAfterEstimate,
    modelId: ctx.extractionModelId,
    trigger: ctx.trigger,
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    sectionsIncluded: sections.map((s) => s.id),
    validationPassed: validationWarnings.length === 0,
    instructionsReinjected,
  };

  work.assertCurrent();
  compactionEvents.push(event);
  if (compactionEvents.length > 50) compactionEvents.shift();

  work.assertCurrent();
  logger.info('Context compaction: complete', {
    trigger: ctx.trigger,
    modelId: ctx.extractionModelId,
    messagesBeforeCompaction: event.messagesBeforeCompaction,
    messagesAfterCompaction: event.messagesAfterCompaction,
    tokensBeforeEstimate: event.tokensBeforeEstimate,
    tokensAfterEstimate: event.tokensAfterEstimate,
    tokensSaved: event.tokensBeforeEstimate - event.tokensAfterEstimate,
    sectionsIncluded: event.sectionsIncluded,
    validationWarnings: validationWarnings.length,
    instructionsReinjected: event.instructionsReinjected,
  });

  return {
    messages: newMessages,
    summary: compactedText,
    tokensBeforeEstimate,
    tokensAfterEstimate,
    event,
    sections,
    validationWarnings,
  };
}

// ---------------------------------------------------------------------------
// checkAndCompact
// ---------------------------------------------------------------------------

/**
 * checkAndCompact, Check if context usage exceeds threshold and compact if so.
 * Returns the compaction result if compaction was performed, null otherwise.
 *
 */
export async function checkAndCompact(
  autoOpts: AutoCompactOptions,
  ctx: CompactionContext,
  registry: ProviderRegistry,
): Promise<CompactionResult | null> {
  if (!shouldAutoCompact(autoOpts)) return null;

  return compactMessages(
    { ...ctx, trigger: 'auto' } as CompactionContext,
    registry,
  );
}
