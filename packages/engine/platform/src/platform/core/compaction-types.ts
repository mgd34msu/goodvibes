/**
 * compaction-types.ts
 *
 * Shared types for the prompt compaction engine.
 */

import type { ProviderMessage } from '../providers/interface.js';
import type { SessionMemory } from './session-memory.js';
import type { AgentRecord } from '../tools/agent/index.js';
import type { ContractView } from '../contract/types.js';
import type { ExecutionPlan } from './execution-plan.js';
import type { CompactionQualityScore } from '../runtime/compaction/quality-score.js';
import { RefusalError, refusal } from '@goodvibes/engine/errors';
import type { HelperModel } from '../config/helper-model.js';

/**
 * Which conversation-compaction strategy produces the handoff.
 *
 * - `structured`, the default in-place strategy: assemble a handoff from many
 *   targeted extraction calls over the existing message history.
 * - `distiller` , the fresh-context strategy: one fresh model call distills the
 *   conversation into a structured continuation brief that seeds a new context.
 *   Selected via behavior.compactionStrategy (the `compaction-distiller-strategy` gate); when the
 *   flag is dark the requested `distiller` selection resolves back to
 *   `structured`.
 */
export type CompactionStrategyChoice = 'structured' | 'distiller';

// ---------------------------------------------------------------------------
// Section types
// ---------------------------------------------------------------------------

/** A single compacted output section. */
export interface CompactionSection {
  /** Unique identifier for this section (e.g. 'handoff-header', 'current-task'). */
  id: string;
  /** Section heading text (e.g. '## Current Task'). Empty string for the handoff header. */
  header: string;
  /** Body content for this section. */
  content: string;
  /** Estimated token count for this section. */
  tokens: number;
}

/** Per-section token budgets and threshold configuration. */
export interface CompactionConfig {
  /** Max tokens for recent conversation gather (default: 3000). */
  recentConversationBudget: number;
  /** Max tokens for tool results section (default: 1500). */
  toolResultsBudget: number;
  /** Max tokens for agent activity table (default: 1500). */
  agentActivityBudget: number;
  /** Max tokens for older agent summary (default: 500). */
  olderAgentSummaryBudget: number;
  /** Max tokens for resolved problems section (default: 300). */
  resolvedProblemsBudget: number;
  /** Overall ceiling for entire compacted output (default: 6500). */
  totalCeiling: number;
}

/** Default compaction configuration, the budgets for a model with a 128,000-token window. */
export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  recentConversationBudget: 3000,
  toolResultsBudget: 1500,
  agentActivityBudget: 1500,
  olderAgentSummaryBudget: 500,
  resolvedProblemsBudget: 300,
  totalCeiling: 6500,
};

/** The window the default budgets are sized for. */
const REFERENCE_CONTEXT_WINDOW = 128_000;

/**
 * The budgets for a model's context window: the defaults scaled in proportion
 * to the window (a 32,000-token window keeps a quarter as much, a 1,000,000-token
 * window about eight times), within a quarter and eight times the defaults. An
 * unknown window (0) keeps the defaults.
 */
export function compactionConfigForWindow(contextWindow: number): CompactionConfig {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_COMPACTION_CONFIG;
  const factor = Math.min(8, Math.max(0.25, contextWindow / REFERENCE_CONTEXT_WINDOW));
  const scaled = (budget: number) => Math.round(budget * factor);
  return {
    recentConversationBudget: scaled(DEFAULT_COMPACTION_CONFIG.recentConversationBudget),
    toolResultsBudget: scaled(DEFAULT_COMPACTION_CONFIG.toolResultsBudget),
    agentActivityBudget: scaled(DEFAULT_COMPACTION_CONFIG.agentActivityBudget),
    olderAgentSummaryBudget: scaled(DEFAULT_COMPACTION_CONFIG.olderAgentSummaryBudget),
    resolvedProblemsBudget: scaled(DEFAULT_COMPACTION_CONFIG.resolvedProblemsBudget),
    totalCeiling: scaled(DEFAULT_COMPACTION_CONFIG.totalCeiling),
  };
}

// ---------------------------------------------------------------------------
// Session memory (re-exported for consumers of this module)
// ---------------------------------------------------------------------------

export type { SessionMemory };

// ---------------------------------------------------------------------------
// Token estimation utility (here to avoid circular imports)
// ---------------------------------------------------------------------------

/** Rough token estimate for a string: 4 chars ≈ 1 token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Rough token cost for a single image content part. Image parts carry real provider
 * token cost (Anthropic bills up to ~1600 tokens per image) but contribute no text,
 * so threshold and overflow estimates must not treat them as free.
 */
export const IMAGE_TOKEN_ESTIMATE = 1600;

// ---------------------------------------------------------------------------
// Context data sources (read-only, passed in as plain data, no singletons)
// ---------------------------------------------------------------------------

/** All data sources needed for compaction. Accept as plain data; do not import singletons. */
export interface CompactionContext {
  /** Lifetime of the session/turn that may apply this compaction. */
  signal?: AbortSignal | undefined;
  /** Rechecked at message, lineage, and diagnostic publication boundaries. */
  assertCurrent?: (() => void) | undefined;
  /** Current conversation messages (as sent to LLM, no system messages). */
  messages: ProviderMessage[];

  /** Pinned session memories (survive all compactions). */
  sessionMemories: readonly SessionMemory[];

  /** All agent records from AgentManager.list(). */
  agents: AgentRecord[];

  /** The session's contracts, terminal ones included, from ContractRunner.list(). */
  contracts: readonly ContractView[];

  /** Active execution plan, or null if none. */
  activePlan: ExecutionPlan | null;

  /** Append-only session lineage log entries (one per prior compaction). */
  lineageEntries: string[];

  /** Original task description for lineage. Set on first compaction. */
  originalTask?: string | undefined;

  /** Number of compactions already recorded before this one (excludes the in-flight compaction). */
  compactionCount: number;

  /** Context window size for the current model (used for threshold scaling). */
  contextWindow: number;

  /** Whether this compaction was triggered automatically or manually. */
  trigger: 'auto' | 'manual';

  /**
   * The session that owns this compaction. Recorded on the compaction event so
   * a process hosting several sessions can read back its own event.
   */
  sessionId?: string | undefined;

  /** Provider-qualified registryKey used for LLM extraction calls. */
  extractionModelId: string;

  /** Optional provider name for extraction model disambiguation. */
  extractionProvider?: string | undefined;

  /**
   * The session's helper route. When a dedicated helper model is configured,
   * the compaction summary is asked of it (its spend is recorded as helper
   * usage); otherwise the extraction model above answers.
   */
  helperModel?: Pick<HelperModel, 'chat'> | undefined;

  /**
   * The standing system instruction chain to re-include at the compaction
   * boundary so compaction never silently strips it. Optional: when absent,
   * no system-instruction block is re-injected.
   */
  instructionChain?: string | undefined;

  /**
   * Frontmatter of the active skill (if any) to re-include at the compaction
   * boundary alongside the instruction chain. Optional: when absent, no
   * active-skill block is re-injected.
   */
  activeSkillFrontmatter?: string | undefined;

  /** Optional custom instructions injected into compaction summary prompts (e.g. from Pre:compact hooks or /compact <note>). */
  customInstructions?: string | undefined;

  /** Optional per-call compaction budget overrides (e.g. from Pre:compact hooks). */
  budgetOverrides?: Partial<CompactionConfig> | undefined;

  /** Optional complete custom summary returned by a Pre:compact hook to replace built-in summarization. */
  summaryOverride?: string | undefined;

  /** Cumulative files read and modified across the session (merged with tool calls in messages). */
  trackedFiles?: { readonly readFiles: readonly string[]; readonly modifiedFiles: readonly string[] } | undefined;

  /**
   * Which compaction strategy to run. Absent → `structured` (the default). The
   * caller resolves this from the `behavior.compactionStrategy` config key
   * gated by the `compaction-distiller-strategy` capability gate, so a `distiller`
   * value here already means the flag is on.
   */
  strategy?: CompactionStrategyChoice | undefined;
}

// ---------------------------------------------------------------------------
// Compaction events and results
// ---------------------------------------------------------------------------

/** Record of a completed compaction event. */
export interface CompactionEvent {
  timestamp: number;
  messagesBeforeCompaction: number;
  messagesAfterCompaction: number;
  tokensBeforeEstimate: number;
  tokensAfterEstimate: number;
  modelId: string;
  trigger: 'auto' | 'manual';
  /** The session that ran this compaction, when its context named one. */
  sessionId?: string | undefined;
  /** Sections included in this compaction (IDs). */
  sectionsIncluded?: string[] | undefined;
  /** Whether post-compaction validation passed. */
  validationPassed?: boolean | undefined;
  /**
   * Whether the standing instruction chain and/or active skill frontmatter
   * were re-injected into the compacted context. Part of the compaction
   * receipt so a stripped-instructions regression is visible in the log.
   */
  instructionsReinjected?: boolean | undefined;
  /**
   * Identifier of the pre-compaction conversation snapshot captured immediately
   * before this compaction replaced the transcript, when available for rollback.
   */
  snapshotId?: string | undefined;
}

/**
 * Post-compaction receipt, the mandatory, visible record emitted after every
 * automatic compaction path (and the manual one). Surfaces render it so a
 * compaction is never silent: it names what happened, the token counts before
 * and after, the strategy, the quality score/grade the guard computed, whether
 * the standing instruction chain was re-injected, and the outcome, `applied`
 * when the compacted context replaced the conversation, or `kept-original`
 * when the quality guard rejected a bad compaction and the full conversation
 * was retained instead.
 */
export interface CompactionReceipt {
  /** Whether this compaction was automatic or manually requested. */
  trigger: 'auto' | 'manual';
  /** The compaction strategy that produced this result. */
  strategy: string;
  tokensBefore: number;
  tokensAfter: number;
  messagesBefore: number;
  messagesAfter: number;
  /** Composite quality score (0–1) from the compaction quality scorer; 0 when no score was taken. */
  qualityScore: number;
  /**
   * Letter grade (A–F) derived from the quality score. Empty when no semantic
   * score was taken (operation without a decision model does not claim a grade); `detail` then
   * says so.
   */
  qualityGrade: string;
  /** Whether the quality scorer flagged the compaction as low quality. */
  lowQuality: boolean;
  /**
   * The full score behind `qualityScore` and `qualityGrade` (compression,
   * retention, signals), present when a score was taken. A caller shows this
   * one instead of scoring the run again.
   */
  quality?: CompactionQualityScore | undefined;
  /** Whether the standing instruction chain / active skill was re-injected. */
  instructionsReinjected: boolean;
  /** Whether post-compaction structural validation passed (no warnings). */
  validationPassed: boolean;
  /** IDs of the sections included in the compacted output. */
  sectionsIncluded: string[];
  /**
   * The strategy the caller REQUESTED (from config), when it differs from the
   * strategy that actually produced the applied result. Present only on a
   * distiller→structured fallback; `strategy` names what actually ran.
   */
  requestedStrategy?: string | undefined;
  /**
   * Why the requested strategy fell back to `strategy` (e.g. the distillation
   * scored below the quality floor, or the fresh model call was unavailable).
   * Present only when `requestedStrategy` differs from `strategy`.
   */
  strategyFallbackReason?: string | undefined;
  /**
   * Outcome: `applied`, the compacted context replaced the conversation;
   * `kept-original`, the quality guard rejected the result and the full
   * conversation was retained (honest fallback); `failed`, compaction threw
   * before producing a usable result.
   */
  outcome: 'applied' | 'kept-original' | 'failed';
  /** Human-readable failure detail when outcome is `kept-original` / `failed`. */
  detail?: string | undefined;
  /** Pre-compaction snapshot id that can restore the conversation before this compaction. */
  snapshotId?: string | undefined;
}

/**
 * Thrown by the compactor when the quality scorer rejects a compaction. Carries
 * the `kept-original` receipt so the conversation is retained and the caller can
 * surface the failure honestly (never a silent bad compaction).
 */
export class CompactionQualityError extends Error {
  constructor(readonly receipt: CompactionReceipt) {
    super(receipt.detail ?? 'Compaction rejected by quality guard; conversation retained.');
    this.name = 'CompactionQualityError';
  }
}

/** What a person is told when compacting would gain nothing: one plain sentence. */
export const NOTHING_TO_COMPACT_YET = 'Nothing to compact yet.';
export const ALREADY_AS_SHORT_AS_IT_GETS = 'This conversation is already as short as compaction can make it.';

/**
 * Thrown when there is nothing to gain by compacting: the conversation is
 * empty, or a summary would not be shorter than what it replaces. Nothing was
 * changed. A person who asked is told so in one sentence; an automatic
 * compaction says nothing.
 */
export class NothingToCompactError extends RefusalError {
  constructor(reason: typeof NOTHING_TO_COMPACT_YET | typeof ALREADY_AS_SHORT_AS_IT_GETS) {
    super(refusal({ code: 'NOTHING_TO_COMPACT', state: 'nothing to compact', reason, next: [] }));
    this.name = 'NothingToCompactError';
  }
}

/** Result of a compaction operation. */
export interface CompactionResult {
  /** The new compacted message list (single user message containing the handoff). */
  messages: ProviderMessage[];
  /** The full compacted context text. */
  summary: string;
  /** Token estimates before and after compaction. */
  tokensBeforeEstimate: number;
  tokensAfterEstimate: number;
  /** The compaction event record for tracking. */
  event: CompactionEvent;
  /** Sections that were included (for debugging). */
  sections: CompactionSection[];
  /** Post-compaction validation warnings (empty = all checks passed). */
  validationWarnings: string[];
}
