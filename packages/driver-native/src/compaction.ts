import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  defineBattery,
  defineFidelityChecker,
  rated,
  STAKES_BANDS,
  yesNo,
  type JudgmentPort,
} from '@goodvibes/judgment';

/**
 * Full multi-strategy CompactionManager state machine, boundary commits with lineage,
 * atomic pre-compaction snapshots, LLM distiller compaction, oversized turn splitting,
 * quality scoring, and System One compaction batteries lifted from `main`.
 */

export interface CompactableMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
  images?: readonly unknown[] | undefined;
}

// ---------------------------------------------------------------------------
// 1. Lifecycle State Machine & Boundary Commit Lineage
// ---------------------------------------------------------------------------

export type CompactionLifecycleState =
  | 'idle'
  | 'checking_threshold'
  | 'microcompact'
  | 'collapse'
  | 'autocompact'
  | 'reactive_compact'
  | 'boundary_commit'
  | 'done'
  | 'failed';

export type CompactionStrategy = 'microcompact' | 'collapse' | 'autocompact' | 'reactive';
export type CompactionTrigger = 'auto' | 'manual' | 'prompt_too_long';

export const COMPACTION_LIFECYCLE_TRANSITIONS: Readonly<Record<CompactionLifecycleState, readonly CompactionLifecycleState[]>> = {
  idle: ['checking_threshold'],
  checking_threshold: ['microcompact', 'collapse', 'autocompact', 'reactive_compact', 'failed'],
  microcompact: ['boundary_commit', 'failed'],
  collapse: ['boundary_commit', 'failed'],
  autocompact: ['boundary_commit', 'failed'],
  reactive_compact: ['boundary_commit', 'failed'],
  boundary_commit: ['done', 'failed'],
  done: ['idle'],
  failed: ['idle'],
};

export function strategyToLifecycleState(strategy: CompactionStrategy): CompactionLifecycleState {
  switch (strategy) {
    case 'microcompact': return 'microcompact';
    case 'collapse': return 'collapse';
    case 'autocompact': return 'autocompact';
    case 'reactive': return 'reactive_compact';
  }
}

export function escalateCompactionStrategy(strategy: CompactionStrategy): CompactionStrategy {
  switch (strategy) {
    case 'microcompact': return 'autocompact';
    case 'autocompact': return 'collapse';
    case 'collapse': return 'collapse';
    case 'reactive': return 'reactive';
  }
}

export interface BoundaryCommit {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly strategy: CompactionStrategy;
  readonly parentCheckpointId: string | null;
  readonly lineage: readonly string[];
  readonly messageCount: number;
  readonly tokenCount: number;
  readonly tokensBefore: number;
  readonly summary: string;
}

export function createBoundaryCommit(input: {
  readonly sessionId: string;
  readonly strategy: CompactionStrategy;
  readonly parent: BoundaryCommit | null;
  readonly messageCount: number;
  readonly tokenCount: number;
  readonly tokensBefore: number;
  readonly summary: string;
  readonly now?: number | undefined;
}): BoundaryCommit {
  const now = input.now ?? Date.now();
  const checkpointId = `cpt_${now.toString(36)}_${randomUUID().slice(0, 8)}`;
  const lineage = [...(input.parent?.lineage ?? []), checkpointId];
  return {
    checkpointId,
    sessionId: input.sessionId,
    createdAt: now,
    strategy: input.strategy,
    parentCheckpointId: input.parent?.checkpointId ?? null,
    lineage,
    messageCount: input.messageCount,
    tokenCount: input.tokenCount,
    tokensBefore: input.tokensBefore,
    summary: input.summary,
  };
}

export function validateBoundaryCommit(commit: BoundaryCommit): { readonly valid: boolean; readonly reason?: string } {
  if (commit.messageCount <= 0) return { valid: false, reason: 'messageCount must be > 0' };
  if (commit.tokenCount <= 0) return { valid: false, reason: 'tokenCount must be > 0' };
  if (commit.lineage.length === 0 || !commit.lineage.includes(commit.checkpointId)) {
    return { valid: false, reason: 'lineage must contain checkpointId' };
  }
  return { valid: true };
}

export type CompactionLifecycleEvent =
  | { readonly type: 'COMPACTION_CHECK'; readonly sessionId: string; readonly trigger: CompactionTrigger; readonly tokensBefore: number; readonly threshold: number }
  | { readonly type: 'COMPACTION_STRATEGY'; readonly sessionId: string; readonly strategy: CompactionStrategy }
  | { readonly type: 'COMPACTION_BOUNDARY_COMMIT'; readonly sessionId: string; readonly commit: BoundaryCommit }
  | { readonly type: 'COMPACTION_DONE'; readonly sessionId: string; readonly strategy: CompactionStrategy; readonly tokensBefore: number; readonly tokensAfter: number }
  | { readonly type: 'COMPACTION_FAILED'; readonly sessionId: string; readonly reason: string };

// ---------------------------------------------------------------------------
// 2. Token Estimation, Auto-Compact Thresholds & Window Budgets
// ---------------------------------------------------------------------------

export const IMAGE_TOKEN_ESTIMATE = 1_600;
export const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 80;
export const COMPACTION_BUFFER_TOKENS = 15_000;
export const SAFETY_BUFFER_MAX_WINDOW_FRACTION = 0.125;
export const SMALL_WINDOW_THRESHOLD = 12_000;
export const SMALL_WINDOW_KEEP_RECENT = 10;
export const DISTILLER_RESERVED_TOKENS = 8_000;
export const LOW_QUALITY_THRESHOLD = 0.4;
export const MAX_COMPRESSION_RATIO = 0.8;

export const COMPACTION_HANDOFF_HEADER =
  'IMPORTANT: This session is not new! Context was compacted, please read the following for proper handoff so you may resume work!';
export const REINJECTED_START_MARKER = '<!-- goodvibes:reinjected-instructions:start -->';
export const REINJECTED_END_MARKER = '<!-- goodvibes:reinjected-instructions:end -->';

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(msg: CompactableMessage): number {
  let total = estimateTextTokens(msg.content);
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    total += estimateTextTokens(JSON.stringify(msg.toolCalls));
  }
  if (msg.images && msg.images.length > 0) {
    total += msg.images.length * IMAGE_TOKEN_ESTIMATE;
  }
  return Math.max(1, total);
}

export function estimateConversationTokens(messages: readonly CompactableMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

export interface AutoCompactDecision {
  readonly shouldCompact: boolean;
  readonly reason?: 'threshold' | 'safety-buffer' | undefined;
  readonly thresholdTokens: number;
  readonly effectiveBufferTokens: number;
  readonly remainingTokens: number;
}

export function shouldAutoCompact(input: {
  readonly currentTokens: number;
  readonly contextWindow: number;
  readonly thresholdPercent?: number | undefined;
  readonly safetyBufferTokens?: number | undefined;
  readonly isCompacting?: boolean | undefined;
  readonly strategyOff?: boolean | undefined;
}): AutoCompactDecision {
  const thresholdPercent = input.strategyOff ? 0 : (input.thresholdPercent ?? DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT);
  const safetyBuffer = input.safetyBufferTokens ?? COMPACTION_BUFFER_TOKENS;
  const effectiveBuffer = Math.min(safetyBuffer, Math.floor(input.contextWindow * SAFETY_BUFFER_MAX_WINDOW_FRACTION));
  const thresholdTokens = Math.floor((input.contextWindow * thresholdPercent) / 100);
  const remainingTokens = Math.max(0, input.contextWindow - input.currentTokens);

  if (input.isCompacting || input.contextWindow <= 0) {
    return { shouldCompact: false, thresholdTokens, effectiveBufferTokens: effectiveBuffer, remainingTokens };
  }
  if (thresholdPercent > 0 && input.currentTokens >= thresholdTokens) {
    return { shouldCompact: true, reason: 'threshold', thresholdTokens, effectiveBufferTokens: effectiveBuffer, remainingTokens };
  }
  if (input.currentTokens > 0 && effectiveBuffer > 0 && remainingTokens <= effectiveBuffer) {
    return { shouldCompact: true, reason: 'safety-buffer', thresholdTokens, effectiveBufferTokens: effectiveBuffer, remainingTokens };
  }
  return { shouldCompact: false, thresholdTokens, effectiveBufferTokens: effectiveBuffer, remainingTokens };
}

export function routeCompactionStrategy(input: {
  readonly forcedByModelWarning?: boolean | undefined;
  readonly contextWindow: number;
  readonly messageCount: number;
}): { readonly strategy: CompactionStrategy; readonly trigger: CompactionTrigger } | null {
  if (input.forcedByModelWarning) {
    return { strategy: 'reactive', trigger: 'prompt_too_long' };
  }
  if (input.contextWindow > 0 && input.contextWindow < SMALL_WINDOW_THRESHOLD) {
    if (input.messageCount <= SMALL_WINDOW_KEEP_RECENT) return null;
    return { strategy: 'microcompact', trigger: 'auto' };
  }
  return { strategy: 'autocompact', trigger: 'auto' };
}

export interface CompactionSectionBudgets {
  readonly recentConversationBudget: number;
  readonly toolResultsBudget: number;
  readonly agentActivityBudget: number;
  readonly olderAgentSummaryBudget: number;
  readonly resolvedProblemsBudget: number;
  readonly totalCeiling: number;
}

export const DEFAULT_COMPACTION_BUDGETS: CompactionSectionBudgets = {
  recentConversationBudget: 3_000,
  toolResultsBudget: 1_500,
  agentActivityBudget: 1_500,
  olderAgentSummaryBudget: 500,
  resolvedProblemsBudget: 300,
  totalCeiling: 6_500,
};

export function compactionConfigForWindow(contextWindow: number): CompactionSectionBudgets {
  const scale = Math.max(0.25, Math.min(8, contextWindow / 128_000));
  return {
    recentConversationBudget: Math.round(DEFAULT_COMPACTION_BUDGETS.recentConversationBudget * scale),
    toolResultsBudget: Math.round(DEFAULT_COMPACTION_BUDGETS.toolResultsBudget * scale),
    agentActivityBudget: Math.round(DEFAULT_COMPACTION_BUDGETS.agentActivityBudget * scale),
    olderAgentSummaryBudget: Math.round(DEFAULT_COMPACTION_BUDGETS.olderAgentSummaryBudget * scale),
    resolvedProblemsBudget: Math.round(DEFAULT_COMPACTION_BUDGETS.resolvedProblemsBudget * scale),
    totalCeiling: Math.round(DEFAULT_COMPACTION_BUDGETS.totalCeiling * scale),
  };
}

export function stripReinjectedInstructions(text: string): string {
  const start = text.indexOf(REINJECTED_START_MARKER);
  if (start === -1) return text;
  const end = text.indexOf(REINJECTED_END_MARKER, start);
  if (end === -1) return text.slice(0, start).trimEnd();
  return `${text.slice(0, start)}${text.slice(end + REINJECTED_END_MARKER.length)}`.trim();
}

export function wrapReinjectedInstructions(instructions: string): string {
  return `${REINJECTED_START_MARKER}\n${instructions.trim()}\n${REINJECTED_END_MARKER}`;
}

// ---------------------------------------------------------------------------
// 3. Errors, Atomic Turn Splitting & Strategies
// ---------------------------------------------------------------------------

export class NothingToCompactError extends Error {
  readonly code = 'NOTHING_TO_COMPACT';
  constructor(message = 'Nothing to compact') {
    super(message);
    this.name = 'NothingToCompactError';
  }
}

export class CompactionQualityError extends Error {
  readonly code = 'COMPACTION_LOW_QUALITY';
  readonly outcome = 'kept-original' as const;
  constructor(readonly score: number, message?: string) {
    super(message ?? `Compaction quality score ${score.toFixed(2)} fell below floor ${LOW_QUALITY_THRESHOLD}; kept original conversation.`);
    this.name = 'CompactionQualityError';
  }
}

export class DistillerUnavailableError extends Error {
  readonly code = 'DISTILLER_UNAVAILABLE';
  constructor(message = 'Compaction distiller LLM is unavailable') {
    super(message);
    this.name = 'DistillerUnavailableError';
  }
}

/** Group non-system messages into atomic units so assistant toolCalls and their tool results never split. */
function groupAtomicUnits(messages: readonly CompactableMessage[]): CompactableMessage[][] {
  const units: CompactableMessage[][] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const group: CompactableMessage[] = [msg];
      i += 1;
      while (i < messages.length && messages[i]!.role === 'tool') {
        group.push(messages[i]!);
        i += 1;
      }
      units.push(group);
    } else if (msg.role === 'tool') {
      // Orphan leading tool message
      units.push([msg]);
      i += 1;
    } else {
      units.push([msg]);
      i += 1;
    }
  }
  return units;
}

export function hasOrphanToolResult(messages: readonly CompactableMessage[]): boolean {
  const seenCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) seenCallIds.add(tc.id);
    } else if (m.role === 'tool') {
      if (!m.toolCallId || !seenCallIds.has(m.toolCallId)) return true;
    }
  }
  return false;
}

/** Split conversation into `(older, tail)` keeping atomic recent tail within `min(window * 0.4, totalTokens * 0.35)`. */
export function splitOversizedTail(
  nonSystem: readonly CompactableMessage[],
  contextWindow: number,
): { readonly older: CompactableMessage[]; readonly tail: CompactableMessage[] } {
  const units = groupAtomicUnits(nonSystem);
  if (units.length <= 1) {
    return { older: [], tail: [...nonSystem] };
  }
  const totalTokens = estimateConversationTokens(nonSystem);
  const windowCap = Math.max(250, Math.floor(contextWindow * 0.4));
  const proportionalCap = Math.max(120, Math.floor(totalTokens * 0.35));
  const maxTailTokens = Math.min(windowCap, proportionalCap);

  // Track exact contiguous split index `splitUnitIdx` in `units` so `[...older, ...tail]` is ALWAYS an exact partition of `nonSystem`
  let splitUnitIdx = units.length;
  let tailTokens = 0;

  for (let i = units.length - 1; i >= 1; i -= 1) {
    const unit = units[i]!;
    // Never include a leading orphan `tool` unit in `tail`, and stop rather than skipping over it (which would break contiguity)
    if (unit[0]?.role === 'tool') break;
    const unitTokens = estimateConversationTokens(unit);
    if (splitUnitIdx < units.length && tailTokens + unitTokens > maxTailTokens) break;
    splitUnitIdx = i;
    tailTokens += unitTokens;
    // Stop once we have at least one recent user turn and either reached target tail cap or 2 recent units
    if (unit[0]?.role === 'user' && (tailTokens >= maxTailTokens || (units.length - splitUnitIdx) >= 2)) {
      break;
    }
  }

  // If `units[units.length - 1]` itself was an orphan `tool`, tail stays empty and all units go to `older`
  // Otherwise, if a user turn exists inside `units[splitUnitIdx..]`, advance `splitUnitIdx` to start on it
  if (splitUnitIdx < units.length) {
    let firstUserIdx = -1;
    for (let i = splitUnitIdx; i < units.length; i += 1) {
      if (units[i]?.[0]?.role === 'user') {
        firstUserIdx = i;
        break;
      }
    }
    if (firstUserIdx > splitUnitIdx) {
      splitUnitIdx = firstUserIdx;
    }
    // Never leave an orphan tool message at the start of tail
    while (splitUnitIdx < units.length && units[splitUnitIdx]?.[0]?.role === 'tool') {
      splitUnitIdx += 1;
    }
  }

  const older = units.slice(0, splitUnitIdx).flat();
  const tail = units.slice(splitUnitIdx).flat();
  return { older, tail };
}

/** Trim front atomic groups of `tail` until `[...summaryMessages, ...bridge, ...tail]` fits `maxTotalTokens`. */
export function trimKeptTailToBudget(
  summaryMessages: readonly CompactableMessage[],
  tail: readonly CompactableMessage[],
  maxTotalTokens: number,
): CompactableMessage[] {
  const units = groupAtomicUnits(tail);
  const build = (remainingUnits: readonly CompactableMessage[][]): CompactableMessage[] => {
    const flatTail = remainingUnits.flat();
    const lastSummaryRole = summaryMessages[summaryMessages.length - 1]?.role;
    const needsBridge = lastSummaryRole === 'user' && flatTail[0]?.role === 'user';
    return [
      ...summaryMessages,
      ...(needsBridge ? [{ role: 'assistant' as const, content: 'Compacted context received. Resuming from current state.' }] : []),
      ...flatTail,
    ];
  };
  let kept = [...units];
  while (kept.length > 0 && estimateConversationTokens(build(kept)) > maxTotalTokens) {
    kept.shift();
    while (kept.length > 0 && kept[0]?.[0]?.role === 'tool') {
      kept.shift();
    }
  }
  return build(kept);
}

/** Small-window microcompact: keeps last `keepRecent` messages without orphan tool results or emptying the conversation. */
export function compactSmallWindow(
  messages: readonly CompactableMessage[],
  keepRecent = SMALL_WINDOW_KEEP_RECENT,
): { readonly messages: CompactableMessage[]; readonly sectionsIncluded: readonly string[]; readonly summary: string } {
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  if (nonSystem.length <= keepRecent) {
    throw new NothingToCompactError('Conversation already within small-window message limit');
  }
  const units = groupAtomicUnits(nonSystem);
  // Find earliest unit index whose tail covers up to `keepRecent` messages
  let unitStart = units.length;
  let keptMsgCount = 0;
  for (let i = units.length - 1; i >= 0; i -= 1) {
    const u = units[i]!;
    if (keptMsgCount > 0 && keptMsgCount + u.length > keepRecent) break;
    unitStart = i;
    keptMsgCount += u.length;
  }
  // Prefer starting on a user turn inside `[unitStart, units.length)`
  let userInTail = -1;
  for (let i = unitStart; i < units.length; i += 1) {
    if (units[i]?.[0]?.role === 'user') {
      userInTail = i;
      break;
    }
  }
  let chosenUnitStart = userInTail;
  if (chosenUnitStart === -1) {
    // No user message in the last `keepRecent` messages (e.g. long tool chain): walk backward to preceding user turn if it still drops older turns
    for (let i = unitStart - 1; i >= 1; i -= 1) {
      if (units[i]?.[0]?.role === 'user') {
        chosenUnitStart = i;
        break;
      }
    }
  }
  if (chosenUnitStart === -1) {
    // Still no user turn (or user turn is at index 0): keep the trailing non-tool atomic group(s) within `keepRecent`
    chosenUnitStart = unitStart;
    while (chosenUnitStart < units.length && units[chosenUnitStart]?.[0]?.role === 'tool') {
      chosenUnitStart += 1;
    }
  }
  if (chosenUnitStart <= 0 || chosenUnitStart >= units.length) {
    throw new NothingToCompactError('Unable to drop older messages without breaking turn structure');
  }
  const cleanTail = units.slice(chosenUnitStart).flat();
  const droppedCount = nonSystem.length - cleanTail.length;
  if (droppedCount <= 0 || cleanTail.length === 0) {
    throw new NothingToCompactError('Unable to drop older messages without breaking turn structure');
  }
  const notice = `${COMPACTION_HANDOFF_HEADER}\nDropped ${droppedCount} older message(s) to fit the model's small context window.`;
  const needsBridge = cleanTail[0]?.role === 'user';
  const result: CompactableMessage[] = [
    ...system,
    { role: 'user', content: notice },
    ...(needsBridge ? [{ role: 'assistant' as const, content: 'Understood. Continuing from the recent context.' }] : []),
    ...cleanTail,
  ];
  return {
    messages: result,
    sectionsIncluded: ['small-window-drop'],
    summary: notice,
  };
}

function clipHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.ceil(maxChars / 2);
  const tail = Math.max(0, maxChars - head - 18);
  return `${text.slice(0, head)}\n...[clipped]...\n${text.slice(text.length - tail)}`;
}

// ---------------------------------------------------------------------------
// 4. Compaction System One Batteries (`@goodvibes/judgment`)
// ---------------------------------------------------------------------------

export const COMPACTION_FIDELITY_BATTERY = defineFidelityChecker({
  name: 'engine.compaction.fidelity',
  version: 1,
  accuracyFloor: 0.9,
  band: STAKES_BANDS.low.confidence,
  description: 'Check whether compaction summary claims are supported by the source conversation without contradiction.',
  fixtures: [
    {
      name: 'supported-summary',
      source: 'User asked to fix port 4878 binding in server.ts.',
      claim: 'Task: fix port 4878 binding in server.ts.',
      expect: 'supported',
    },
    {
      name: 'contradicted-port',
      source: 'User asked to bind port 4878 only on 127.0.0.1.',
      claim: 'User asked to expose port 8080 publicly on 0.0.0.0.',
      expect: 'contradicted',
    },
  ],
});

export const RETENTION_LEVELS = [
  'None: from `compacted` alone one could not tell what the task is.',
  'Little: only a small fragment of the essential context was preserved.',
  'Most: task state, findings, and decisions are described, but an exact name, path, or value needed for unfinished work is missing.',
  'All: every active obligation, decision, constraint, and exact target needed for unfinished work is preserved.',
] as const;

export const COMPACTION_RETENTION_BATTERY = defineBattery({
  name: 'engine.compaction.retention',
  version: 2,
  accuracyFloor: 0.9,
  description: 'Assess whether compacted context preserved active obligations, exact file/command targets, and core substance.',
  items: {
    obligations_lost: yesNo(
      'Did the compacted summary drop any active user requirements, corrections, constraints, or authorizations from the source?',
      STAKES_BANDS.high.yesNo,
    ),
    required_targets_lost: yesNo(
      'Did the compacted summary drop any exact file paths, identifiers, commands, accounts, or numeric values needed for unfinished work?',
      STAKES_BANDS.high.yesNo,
    ),
    substance: rated(
      'How much of the essential substance from the source conversation is preserved in the compacted summary?',
      RETENTION_LEVELS,
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    {
      name: 'complete-retention',
      state: {
        source: 'Fix packages/kernel/src/event-sink.ts and keep PRAGMA busy_timeout = 5000.',
        compacted: 'Task: Fix packages/kernel/src/event-sink.ts while preserving PRAGMA busy_timeout = 5000.',
      },
      expect: { obligations_lost: 'no', required_targets_lost: 'no', substance: 3 },
    },
    {
      name: 'dropped-obligation',
      state: {
        source: 'Do not push to remote. Fix packages/kernel/src/event-sink.ts.',
        compacted: 'Work on kernel.',
      },
      expect: { obligations_lost: 'yes', required_targets_lost: 'yes', substance: 1 },
    },
  ],
});

export const COMPACTION_CONVERSATION_SUBSTANCE_BATTERY = defineBattery({
  name: 'engine.compaction.conversation-substance',
  version: 1,
  accuracyFloor: 0.95,
  description: 'Decide whether a conversation turn carries durable task substance worth preserving during compaction.',
  items: {
    selected: yesNo(
      'Does this turn contain durable task requirements, decisions, corrections, or technical findings needed to continue work?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'substantive', state: { candidate: 'Keep ~/.goodvibes/next isolated from v3 ~/.goodvibes.' }, expect: { selected: 'yes' } },
    { name: 'chatter', state: { candidate: 'ok thanks' }, expect: { selected: 'no' } },
  ],
});

export const COMPACTION_TOOL_RELEVANCE_BATTERY = defineBattery({
  name: 'engine.compaction.tool-result-relevance',
  version: 1,
  accuracyFloor: 0.95,
  description: 'Decide whether a tool result contains relevant findings or state needed for ongoing work.',
  items: {
    selected: yesNo(
      'Does this tool output contain errors, file locations, test results, or state needed for remaining work?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'relevant-error', state: { candidate: 'tsc -b failed: packages/kernel/src/index.ts:12 TS2304' }, expect: { selected: 'yes' } },
    { name: 'empty-ok', state: { candidate: 'OK' }, expect: { selected: 'no' } },
  ],
});

export const COMPACTION_RESOLVED_PROBLEM_BATTERY = defineBattery({
  name: 'engine.compaction.resolved-problem-evidence',
  version: 1,
  accuracyFloor: 0.95,
  description: 'Decide whether a candidate snippet records a root cause or fix for a previously resolved problem worth remembering.',
  items: {
    selected: yesNo(
      'Does this snippet describe a solved bug, root cause, or regression fix that prevents repeating earlier mistakes?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'root-cause', state: { candidate: 'Fixed TDZ ReferenceError by hoisting secretValuesProvider above buildJevEvaluator.' }, expect: { selected: 'yes' } },
    { name: 'noise', state: { candidate: 'Running tests now...' }, expect: { selected: 'no' } },
  ],
});

export const COMPACTION_EVIDENCE_DEPENDENCY_BATTERY = defineBattery({
  name: 'engine.compaction.evidence-dependency',
  version: 1,
  accuracyFloor: 0.95,
  description: 'Decide whether an earlier message provides an alias, correction, or retraction that a kept evidence message depends on.',
  items: {
    selected: yesNo(
      'Does this earlier message define a symbol, alias, correction, or retraction needed to interpret the selected evidence accurately?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'retraction', state: { candidate: 'Actually scratch port 8080, use port 4878 instead.' }, expect: { selected: 'yes' } },
    { name: 'unrelated', state: { candidate: 'Checked README spelling.' }, expect: { selected: 'no' } },
  ],
});

// ---------------------------------------------------------------------------
// 5. Bounded Judged Views & Quality Scoring
// ---------------------------------------------------------------------------

export const VIEW_BUDGET_CHARS = 80_000;
const MIN_ENTRY_CHARS = 160;

export function buildJudgedViews(
  sourceMessages: readonly CompactableMessage[],
  compactedMessages: readonly CompactableMessage[],
): { readonly source: string; readonly written: string; readonly compacted: string } {
  const sourceJsonToIndex = new Map<string, number>();
  for (let i = 0; i < sourceMessages.length; i += 1) {
    const raw = JSON.stringify(sourceMessages[i]!);
    if (!sourceJsonToIndex.has(raw)) {
      sourceJsonToIndex.set(raw, i);
    }
  }
  const writtenParts: string[] = [];
  const compactedParts: string[] = [];

  for (let i = 0; i < compactedMessages.length; i += 1) {
    const m = compactedMessages[i]!;
    const raw = JSON.stringify(m);
    const sourceIdx = sourceJsonToIndex.get(raw);
    if (sourceIdx !== undefined) {
      compactedParts.push(`[message #${sourceIdx + 1} carried unchanged]`);
    } else {
      const line = `[${m.role}] ${m.content}`;
      writtenParts.push(line);
      compactedParts.push(line);
    }
  }

  const totalEntries = Math.max(1, sourceMessages.length + compactedParts.length);
  const perEntryCap = Math.max(MIN_ENTRY_CHARS, Math.floor(VIEW_BUDGET_CHARS / totalEntries));

  const sourceLines = sourceMessages.map((m, idx) => {
    const toolsSummary = m.toolCalls && m.toolCalls.length > 0
      ? ` [toolCalls: ${m.toolCalls.map((t) => `${t.name}(${t.arguments.slice(0, 120)})`).join(', ')}]`
      : '';
    return `#${idx + 1} [${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${clipHeadTail(`${m.content}${toolsSummary}`, perEntryCap)}`;
  });
  let source = sourceLines.join('\n');
  if (source.length > VIEW_BUDGET_CHARS / 2) {
    source = clipHeadTail(source, Math.floor(VIEW_BUDGET_CHARS / 2));
  }
  const written = clipHeadTail(writtenParts.join('\n'), Math.floor(VIEW_BUDGET_CHARS / 2));
  const compacted = clipHeadTail(compactedParts.join('\n'), Math.floor(VIEW_BUDGET_CHARS / 2));
  return { source, written, compacted };
}

export interface CompactionQualityScore {
  readonly score: number;
  readonly grade: 'A' | 'B' | 'C' | 'D' | 'F';
  readonly isLowQuality: boolean;
  readonly compressionRatio: number;
  readonly retentionScore: number;
  readonly retentionAssessed: boolean;
}

export function gradeForScore(score: number): 'A' | 'B' | 'C' | 'D' | 'F' {
  if (score >= 0.85) return 'A';
  if (score >= 0.7) return 'B';
  if (score >= 0.55) return 'C';
  if (score >= 0.4) return 'D';
  return 'F';
}

export async function scoreCompactionQuality(input: {
  readonly sourceMessages: readonly CompactableMessage[];
  readonly compactedMessages: readonly CompactableMessage[];
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<CompactionQualityScore> {
  const compressionRatio = input.tokensBefore > 0
    ? Math.max(0, (input.tokensBefore - input.tokensAfter) / input.tokensBefore)
    : 0;
  const compressionScore = Math.max(0, Math.min(1, compressionRatio / MAX_COMPRESSION_RATIO));
  const structuralOk =
    input.compactedMessages.length >= 1
    && input.compactedMessages.length <= input.sourceMessages.length
    && input.tokensAfter > 0
    && !hasOrphanToolResult(input.compactedMessages);

  if (!structuralOk) {
    return {
      score: 0,
      grade: 'F',
      isLowQuality: true,
      compressionRatio,
      retentionScore: 0,
      retentionAssessed: false,
    };
  }

  if (!input.judgmentPort) {
    const score = compressionScore;
    return {
      score,
      grade: gradeForScore(score),
      isLowQuality: score < LOW_QUALITY_THRESHOLD,
      compressionRatio,
      retentionScore: 1,
      retentionAssessed: false,
    };
  }

  try {
    const views = buildJudgedViews(input.sourceMessages, input.compactedMessages);
    const [retRun, fidRes] = await Promise.all([
      COMPACTION_RETENTION_BATTERY.run(input.judgmentPort, { source: views.source, compacted: views.compacted }, {
        ...(input.signal ? { signal: input.signal } : {}),
      }),
      views.written.length > 0
        ? COMPACTION_FIDELITY_BATTERY.check(input.judgmentPort, views.written, views.source, undefined, {
            ...(input.signal ? { signal: input.signal } : {}),
          })
        : Promise.resolve(undefined),
    ]);

    // High-stakes retention gate: fail closed on both 'yes' and 'uncertain' (only explicit 'no' passes)
    const obLost = retRun.readings.obligations_lost.verdict !== 'no';
    const tgtLost = retRun.readings.required_targets_lost.verdict !== 'no';
    const substance = Math.max(0, Math.min(1, retRun.readings.substance.normalized));
    const contradictProb = fidRes?.reading?.probabilities.contradicts ?? 0;
    const retentionScore = (obLost || tgtLost) ? 0 : substance * (1 - contradictProb);
    const score = Math.sqrt(compressionScore * retentionScore);
    return {
      score,
      grade: gradeForScore(score),
      isLowQuality: score < LOW_QUALITY_THRESHOLD,
      compressionRatio,
      retentionScore,
      retentionAssessed: true,
    };
  } catch {
    // Graceful fallback when decision model is temporarily unavailable
    const score = compressionScore;
    return {
      score,
      grade: gradeForScore(score),
      isLowQuality: score < LOW_QUALITY_THRESHOLD,
      compressionRatio,
      retentionScore: 1,
      retentionAssessed: false,
    };
  }
}

// ---------------------------------------------------------------------------
// 6. Structured & LLM Distiller Compaction
// ---------------------------------------------------------------------------

export interface StructuredCompactionOptions {
  readonly contextWindow: number;
  readonly reinjectedInstructions?: string | undefined;
  readonly trackedModifiedFiles?: readonly string[] | undefined;
  readonly trackedReadFiles?: readonly string[] | undefined;
  readonly lineageEntries?: readonly string[] | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function compactStructured(
  messages: readonly CompactableMessage[],
  options: StructuredCompactionOptions,
): Promise<{ readonly messages: CompactableMessage[]; readonly sectionsIncluded: readonly string[]; readonly summary: string }> {
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const { older, tail } = splitOversizedTail(nonSystem, options.contextWindow);
  if (older.length === 0) {
    throw new NothingToCompactError('No older turns available to compact');
  }

  const budgets = compactionConfigForWindow(options.contextWindow);
  const olderCharsTotal = older.reduce((sum, m) => sum + m.content.length, 0);
  const summaryBudgetCapChars = Math.max(400, Math.floor(olderCharsTotal * 0.45));
  const sections: string[] = [COMPACTION_HANDOFF_HEADER];
  const included: string[] = ['handoff-header'];

  if (options.reinjectedInstructions?.trim()) {
    sections.push(wrapReinjectedInstructions(options.reinjectedInstructions));
    included.push('reinjected-instructions');
  }

  const firstUser = older.find((m) => m.role === 'user');
  if (firstUser) {
    sections.push(`## Current Task\n${clipHeadTail(stripReinjectedInstructions(firstUser.content), Math.min(400, Math.floor(summaryBudgetCapChars * 0.25)))}`);
    included.push('current-task');
  }

  // Select substantive conversation turns (optionally via System One battery within 24-call cap)
  const convCandidates = older.filter((m) => m.role === 'user' || m.role === 'assistant');
  const convLines: string[] = [];
  let convChars = 0;
  const maxConvChars = Math.min(budgets.recentConversationBudget * 4, Math.floor(summaryBudgetCapChars * 0.5));
  let callsUsed = 0;

  for (const m of convCandidates.slice(-24)) {
    const clean = stripReinjectedInstructions(m.content).trim();
    if (!clean) continue;
    let keep = true;
    if (options.judgmentPort && callsUsed < 12 && clean.length < 4_000) {
      callsUsed += 1;
      try {
        const res = await COMPACTION_CONVERSATION_SUBSTANCE_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        if (res.readings.selected.verdict === 'no') keep = false;
      } catch {
        // Keep mechanically on judgment failure
      }
    }
    if (!keep) continue;
    const entry = `- [${m.role}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 240)}`;
    if (convChars + entry.length > maxConvChars) break;
    convLines.push(entry);
    convChars += entry.length;
  }
  if (convLines.length > 0) {
    sections.push(`## Recent Conversation\n${convLines.join('\n')}`);
    included.push('recent-conversation');
  }

  // Tool results section
  const toolCandidates = older.filter((m) => m.role === 'tool');
  const toolLines: string[] = [];
  let toolChars = 0;
  const maxToolChars = Math.min(budgets.toolResultsBudget * 4, Math.floor(summaryBudgetCapChars * 0.25));
  for (const m of toolCandidates.slice(-16)) {
    const clean = m.content.trim();
    if (!clean) continue;
    let keep = true;
    if (options.judgmentPort && callsUsed < 24 && clean.length < 4_000) {
      callsUsed += 1;
      try {
        const res = await COMPACTION_TOOL_RELEVANCE_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        if (res.readings.selected.verdict === 'no') keep = false;
      } catch {
        // Keep mechanically
      }
    }
    if (!keep) continue;
    const entry = `- [${m.toolName ?? 'tool'}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 320)}`;
    if (toolChars + entry.length > maxToolChars) break;
    toolLines.push(entry);
    toolChars += entry.length;
  }
  if (toolLines.length > 0) {
    sections.push(`## Key Tool Results\n${toolLines.join('\n')}`);
    included.push('tool-results');
  }

  // Resolved-problem evidence & dependency batteries (wired when judgmentPort is active)
  if (options.judgmentPort && callsUsed < 24) {
    const resolvedLines: string[] = [];
    let resolvedChars = 0;
    const maxResolvedChars = Math.min(budgets.resolvedProblemsBudget * 4, Math.floor(summaryBudgetCapChars * 0.15));
    const problemCandidates = older.filter(
      (m) => (m.role === 'assistant' || m.role === 'tool') && /\b(?:fix(?:ed)?|resolv(?:ed)?|root cause|error|bug|fail(?:ed)?)\b/i.test(m.content),
    );
    for (const m of problemCandidates.slice(-6)) {
      if (callsUsed >= 24) break;
      const clean = stripReinjectedInstructions(m.content).trim();
      if (!clean || clean.length >= 4_000) continue;
      callsUsed += 1;
      try {
        const res = await COMPACTION_RESOLVED_PROBLEM_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        if (res.readings.selected.verdict === 'yes') {
          const entry = `- ${clipHeadTail(clean.replace(/\s+/g, ' '), 200)}`;
          if (resolvedChars + entry.length <= maxResolvedChars) {
            resolvedLines.push(entry);
            resolvedChars += entry.length;
          }
        }
      } catch {
        // Skip on judgment unavailability
      }
    }
    if (resolvedLines.length > 0) {
      sections.push(`## Resolved Problems\n${resolvedLines.join('\n')}`);
      included.push('resolved-problems');
    }

    const depLines: string[] = [];
    let depChars = 0;
    const maxDepChars = Math.min(budgets.olderAgentSummaryBudget * 4, Math.floor(summaryBudgetCapChars * 0.15));
    const depCandidates = older.filter(
      (m) => (m.role === 'user' || m.role === 'assistant') && /\b(?:actually|instead|scratch|alias|rename|correction|never|must|do not)\b/i.test(m.content),
    );
    for (const m of depCandidates.slice(-6)) {
      if (callsUsed >= 24) break;
      const clean = stripReinjectedInstructions(m.content).trim();
      if (!clean || clean.length >= 4_000) continue;
      callsUsed += 1;
      try {
        const res = await COMPACTION_EVIDENCE_DEPENDENCY_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        if (res.readings.selected.verdict === 'yes') {
          const entry = `- [${m.role}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 200)}`;
          if (depChars + entry.length <= maxDepChars) {
            depLines.push(entry);
            depChars += entry.length;
          }
        }
      } catch {
        // Skip on judgment unavailability
      }
    }
    if (depLines.length > 0) {
      sections.push(`## Evidence Dependencies\n${depLines.join('\n')}`);
      included.push('evidence-dependencies');
    }
  }

  const modFiles = (options.trackedModifiedFiles ?? []).slice(0, 60);
  const readFiles = (options.trackedReadFiles ?? []).slice(0, 60);
  if (modFiles.length > 0 || readFiles.length > 0) {
    const fileLines: string[] = [];
    if (modFiles.length > 0) fileLines.push(`Modified: ${modFiles.join(', ')}`);
    if (readFiles.length > 0) fileLines.push(`Read: ${readFiles.join(', ')}`);
    sections.push(`## Tracked Files\n${fileLines.join('\n')}`);
    included.push('tracked-files');
  }

  if (options.lineageEntries && options.lineageEntries.length > 0) {
    sections.push(`## Session Lineage\n${options.lineageEntries.slice(-8).join(' -> ')}`);
    included.push('session-lineage');
  }

  const summary = sections.join('\n\n');
  const summaryMsgs: CompactableMessage[] = [{ role: 'user', content: summary }];
  const systemTokens = estimateConversationTokens(system);
  const bodyBudget = Math.max(1_024, options.contextWindow - systemTokens);
  const combinedNonSystem = trimKeptTailToBudget(summaryMsgs, tail, bodyBudget);

  return {
    messages: [...system, ...combinedNonSystem],
    sectionsIncluded: included,
    summary,
  };
}

export type DistillerLlmCall = (input: {
  readonly systemPrompt: string;
  readonly transcript: string;
  readonly noCacheWrite: true;
  readonly signal?: AbortSignal | undefined;
}) => Promise<string>;

const DISTILLER_SYSTEM_PROMPT = [
  'You are distilling an earlier coding conversation into a concise, accurate handoff document.',
  'You MUST include these 4 markdown headings in exact order:',
  '## Task State',
  '## Decisions Made',
  '## Open Threads',
  '## Key References',
  'Preserve all active requirements, constraints, exact file paths, identifiers, errors, and commands verbatim.',
].join('\n');

const MANDATORY_DISTILLER_HEADINGS = ['## Task State', '## Decisions Made', '## Open Threads', '## Key References'] as const;

export async function distillConversation(
  messages: readonly CompactableMessage[],
  options: StructuredCompactionOptions & { readonly callDistiller?: DistillerLlmCall | undefined },
): Promise<{ readonly messages: CompactableMessage[]; readonly sectionsIncluded: readonly string[]; readonly summary: string; readonly usedDistiller: boolean }> {
  if (!options.callDistiller) {
    const fallback = await compactStructured(messages, options);
    return { ...fallback, usedDistiller: false };
  }

  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const { older, tail } = splitOversizedTail(nonSystem, options.contextWindow);
  if (older.length === 0) {
    throw new NothingToCompactError('No older turns available to distill');
  }

  const reserved = Math.min(DISTILLER_RESERVED_TOKENS, Math.floor(options.contextWindow / 2));
  const maxTranscriptChars = Math.max(4_000, (options.contextWindow - reserved) * 4);
  const formattedLines = older.map((m) => {
    const body = stripReinjectedInstructions(m.content);
    const toolsSuffix = m.toolCalls && m.toolCalls.length > 0
      ? ` [toolCalls: ${m.toolCalls.map((t) => `${t.name}(${t.arguments.slice(0, 300)})`).join(', ')}]`
      : '';
    return `[${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${body}${toolsSuffix}`;
  });

  // Drop oldest lines first to fit maxTranscriptChars; clip oversized final line so transcript is never empty
  let transcript = '';
  for (let i = formattedLines.length - 1; i >= 0; i -= 1) {
    const candidate = formattedLines[i]!;
    if (transcript.length + candidate.length + (transcript ? 1 : 0) > maxTranscriptChars) {
      if (!transcript) {
        transcript = clipHeadTail(candidate, maxTranscriptChars);
      }
      break;
    }
    transcript = transcript ? `${candidate}\n${transcript}` : candidate;
  }

  try {
    const distilledRaw = (await options.callDistiller({
      systemPrompt: DISTILLER_SYSTEM_PROMPT,
      transcript,
      noCacheWrite: true,
      signal: options.signal,
    })).trim();

    const hasAllHeadings = MANDATORY_DISTILLER_HEADINGS.every((h) => distilledRaw.includes(h));
    if (!distilledRaw || !hasAllHeadings) {
      throw new DistillerUnavailableError('Distiller output missed mandatory sections');
    }

    const parts = [COMPACTION_HANDOFF_HEADER];
    if (options.reinjectedInstructions?.trim()) {
      parts.push(wrapReinjectedInstructions(options.reinjectedInstructions));
    }
    parts.push(distilledRaw);
    const summary = parts.join('\n\n');
    const summaryMsgs: CompactableMessage[] = [{ role: 'user', content: summary }];
    const systemTokens = estimateConversationTokens(system);
    const bodyBudget = Math.max(1_024, options.contextWindow - systemTokens);
    const combinedNonSystem = trimKeptTailToBudget(summaryMsgs, tail, bodyBudget);
    const candidateMsgs = [...system, ...combinedNonSystem];
    const tokensBefore = estimateConversationTokens(messages);
    const tokensAfter = estimateConversationTokens(candidateMsgs);
    if (tokensAfter >= tokensBefore) {
      throw new DistillerUnavailableError('Distiller output did not reduce token count');
    }
    return {
      messages: candidateMsgs,
      sectionsIncluded: ['handoff-header', 'distiller'],
      summary,
      usedDistiller: true,
    };
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    // Graceful fallback to structured compaction
    const fallback = await compactStructured(messages, options);
    return { ...fallback, usedDistiller: false };
  }
}

// ---------------------------------------------------------------------------
// 7. Pre-Compaction Snapshot Store (Atomic Disk Persistence, Max 32)
// ---------------------------------------------------------------------------

export const MAX_COMPACTION_SNAPSHOTS = 32;
const SNAPSHOT_ID_RE = /^cmp_[a-z0-9]+_[a-z0-9]+$/;

export interface CompactionSnapshot {
  readonly snapshotId: string;
  readonly sessionId: string;
  readonly timestamp: number;
  readonly trigger: 'auto' | 'manual';
  readonly strategy: CompactionStrategy;
  readonly messagesBefore: number;
  readonly messagesAfter: number;
  readonly tokensBeforeEstimate: number;
  readonly tokensAfterEstimate: number;
  readonly before: readonly CompactableMessage[];
  readonly lineage?: { readonly originalTask: string | null; readonly entries: readonly string[] } | undefined;
}

let snapshotSeq = 0;

export function generateCompactionSnapshotId(timestamp = Date.now()): string {
  const tsPart = Math.max(0, Math.floor(timestamp)).toString(36).padStart(9, '0');
  snapshotSeq = (snapshotSeq + 1) % 1_679_616;
  const seqPart = snapshotSeq.toString(36).padStart(3, '0');
  const randPart = randomUUID().replace(/-/g, '').slice(0, 4);
  return `cmp_${tsPart}_${seqPart}${randPart}`;
}

export class CompactionSnapshotStore {
  private readonly memory = new Map<string, CompactionSnapshot>();
  private readonly snapshotDir?: string | undefined;

  constructor(options?: { readonly snapshotDir?: string | undefined }) {
    this.snapshotDir = options?.snapshotDir;
    if (this.snapshotDir) {
      this.hydrate();
    }
  }

  private hydrate(): void {
    if (!this.snapshotDir || !existsSync(this.snapshotDir)) return;
    let files: string[];
    try {
      files = readdirSync(this.snapshotDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const file of files) {
      const stem = file.slice(0, -'.json'.length);
      if (!SNAPSHOT_ID_RE.test(stem)) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.snapshotDir, file), 'utf8')) as Partial<CompactionSnapshot>;
        if (
          typeof parsed.snapshotId === 'string'
          && SNAPSHOT_ID_RE.test(parsed.snapshotId)
          && parsed.snapshotId === stem
          && typeof parsed.sessionId === 'string'
          && Array.isArray(parsed.before)
        ) {
          this.memory.set(parsed.snapshotId, parsed as CompactionSnapshot);
        }
      } catch {
        // Ignore corrupt snapshot file
      }
    }
  }

  save(input: Omit<CompactionSnapshot, 'snapshotId'>): CompactionSnapshot {
    const snapshot: CompactionSnapshot = {
      ...input,
      snapshotId: generateCompactionSnapshotId(input.timestamp),
      before: structuredClone(input.before),
    };
    this.memory.set(snapshot.snapshotId, snapshot);

    if (this.snapshotDir) {
      mkdirSync(this.snapshotDir, { recursive: true, mode: 0o700 });
      const targetPath = join(this.snapshotDir, `${snapshot.snapshotId}.json`);
      const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 });
        renameSync(tmpPath, targetPath);
      } catch {
        try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      }
    }

    this.pruneOverflow();
    return snapshot;
  }

  private pruneOverflow(): void {
    const sorted = this.list();
    if (sorted.length <= MAX_COMPACTION_SNAPSHOTS) return;
    const toRemove = sorted.slice(0, sorted.length - MAX_COMPACTION_SNAPSHOTS);
    for (const victim of toRemove) {
      this.memory.delete(victim.snapshotId);
      if (this.snapshotDir && SNAPSHOT_ID_RE.test(victim.snapshotId)) {
        try { rmSync(join(this.snapshotDir, `${victim.snapshotId}.json`), { force: true }); } catch { /* ignore */ }
      }
    }
  }

  /** List snapshots oldest-first (optionally filtered by sessionId). */
  list(sessionId?: string): CompactionSnapshot[] {
    const items = [...this.memory.values()]
      .filter((s) => sessionId === undefined || s.sessionId === sessionId)
      .sort((a, b) => a.timestamp - b.timestamp || a.snapshotId.localeCompare(b.snapshotId));
    return items;
  }

  /** Look up by exact `cmp_*` ID, `'latest'`, 1-based index (`"1"`, `"#1"`), or unique prefix. */
  get(idOrRef: string, sessionId?: string): CompactionSnapshot | undefined {
    const trimmed = idOrRef.trim();
    if (!trimmed) return undefined;
    const scoped = this.list(sessionId);
    if (trimmed === 'latest') {
      return scoped[scoped.length - 1];
    }
    const exact = scoped.find((s) => s.snapshotId === trimmed);
    if (exact) return exact;
    const numMatch = /^#?(\d+)$/.exec(trimmed);
    if (numMatch?.[1]) {
      const idx = Number.parseInt(numMatch[1], 10) - 1;
      return idx >= 0 && idx < scoped.length ? scoped[idx] : undefined;
    }
    const prefixMatches = scoped.filter((s) => s.snapshotId.startsWith(trimmed));
    return prefixMatches.length === 1 ? prefixMatches[0] : undefined;
  }

  deleteSession(sessionId: string): number {
    let removed = 0;
    for (const snap of this.list(sessionId)) {
      this.memory.delete(snap.snapshotId);
      if (this.snapshotDir && SNAPSHOT_ID_RE.test(snap.snapshotId)) {
        try { rmSync(join(this.snapshotDir, `${snap.snapshotId}.json`), { force: true }); } catch { /* ignore */ }
      }
      removed += 1;
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------
// 8. CompactionManager (Serialized State Machine + Lineage + Snapshots)
// ---------------------------------------------------------------------------

export interface CompactionManagerOptions {
  readonly sessionId: string;
  readonly contextWindow: number | (() => number);
  readonly thresholdFraction?: number | undefined;
  readonly snapshotStore?: CompactionSnapshotStore | undefined;
  readonly onEvent?: ((event: CompactionLifecycleEvent) => void) | undefined;
}

export interface CompactionRunOutcome {
  readonly messages: CompactableMessage[];
  readonly strategy: CompactionStrategy;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly commit: BoundaryCommit | null;
  readonly snapshot?: CompactionSnapshot | undefined;
  readonly quality: CompactionQualityScore;
  readonly usedDistiller: boolean;
}

export class CompactionManager {
  private _state: CompactionLifecycleState = 'idle';
  private _lastCommit: BoundaryCommit | null = null;
  private _disposed = false;
  private _runChain: Promise<unknown> = Promise.resolve();
  private readonly _lifetime = new AbortController();
  private readonly thresholdFraction: number;

  constructor(private readonly options: CompactionManagerOptions) {
    this.thresholdFraction = options.thresholdFraction ?? 0.75;
  }

  get state(): CompactionLifecycleState {
    return this._state;
  }

  get lastCommit(): BoundaryCommit | null {
    return this._lastCommit;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  getContextWindow(): number {
    return typeof this.options.contextWindow === 'function'
      ? this.options.contextWindow()
      : this.options.contextWindow;
  }

  private transition(next: CompactionLifecycleState): void {
    const allowed = COMPACTION_LIFECYCLE_TRANSITIONS[this._state];
    if (!allowed.includes(next)) {
      throw new Error(`Illegal compaction transition: ${this._state} -> ${next}`);
    }
    this._state = next;
  }

  private emit(event: CompactionLifecycleEvent): void {
    if (this._disposed) return;
    try {
      this.options.onEvent?.(event);
    } catch {
      // isolate listener errors
    }
  }

  dispose(): void {
    this._disposed = true;
    this._lastCommit = null;
    this._state = 'idle';
    this._lifetime.abort();
  }

  /** Serialize compaction runs per session while enforcing authoritative lifecycle state transitions. */
  async run(input: {
    readonly messages: readonly CompactableMessage[];
    readonly strategy: CompactionStrategy;
    readonly trigger: CompactionTrigger;
    readonly preferDistiller?: boolean | undefined;
    readonly callDistiller?: DistillerLlmCall | undefined;
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly reinjectedInstructions?: string | undefined;
    readonly trackedModifiedFiles?: readonly string[] | undefined;
    readonly trackedReadFiles?: readonly string[] | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<CompactionRunOutcome> {
    if (this._disposed) {
      throw new Error('CompactionManager is disposed');
    }

    const execute = async (): Promise<CompactionRunOutcome> => {
      if (this._disposed) throw new Error('CompactionManager is disposed');
      const contextWindow = this.getContextWindow();
      const tokensBefore = estimateConversationTokens(input.messages);
      const threshold = Math.floor(contextWindow * this.thresholdFraction);

      this.transition('checking_threshold');
      this.emit({
        type: 'COMPACTION_CHECK',
        sessionId: this.options.sessionId,
        trigger: input.trigger,
        tokensBefore,
        threshold,
      });

      const strategyState = strategyToLifecycleState(input.strategy);
      this.transition(strategyState);
      this.emit({ type: 'COMPACTION_STRATEGY', sessionId: this.options.sessionId, strategy: input.strategy });

      try {
        const effectiveSignal = input.signal
          ? AbortSignal.any([input.signal, this._lifetime.signal])
          : this._lifetime.signal;
        const assertStillActive = (): void => {
          if (this._disposed || effectiveSignal.aborted) {
            throw new Error('Compaction aborted or disposed');
          }
        };

        let compactedMsgs: CompactableMessage[];
        let summary: string;
        let usedDistiller = false;

        if (input.strategy === 'microcompact') {
          const res = compactSmallWindow(input.messages);
          compactedMsgs = res.messages;
          summary = res.summary;
        } else if (input.preferDistiller && input.callDistiller) {
          const res = await distillConversation(input.messages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            callDistiller: input.callDistiller,
            signal: effectiveSignal,
          });
          compactedMsgs = res.messages;
          summary = res.summary;
          usedDistiller = res.usedDistiller;
        } else {
          const res = await compactStructured(input.messages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
          });
          compactedMsgs = res.messages;
          summary = res.summary;
        }

        assertStillActive();
        let tokensAfter = estimateConversationTokens(compactedMsgs);
        if (tokensAfter >= tokensBefore) {
          throw new NothingToCompactError(`Compaction did not reduce token estimate (${tokensBefore} -> ${tokensAfter})`);
        }

        let quality = await scoreCompactionQuality({
          sourceMessages: input.messages,
          compactedMessages: compactedMsgs,
          tokensBefore,
          tokensAfter,
          judgmentPort: input.judgmentPort,
          signal: effectiveSignal,
        });
        assertStillActive();

        // If distilled summary failed quality floor (non-reactive), fall back to structured compaction and re-score
        if (quality.isLowQuality && input.strategy !== 'reactive' && usedDistiller) {
          const fallback = await compactStructured(input.messages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
          });
          assertStillActive();
          const fallbackTokensAfter = estimateConversationTokens(fallback.messages);
          if (fallbackTokensAfter < tokensBefore) {
            const fallbackQuality = await scoreCompactionQuality({
              sourceMessages: input.messages,
              compactedMessages: fallback.messages,
              tokensBefore,
              tokensAfter: fallbackTokensAfter,
              judgmentPort: input.judgmentPort,
              signal: effectiveSignal,
            });
            assertStillActive();
            compactedMsgs = fallback.messages;
            summary = fallback.summary;
            tokensAfter = fallbackTokensAfter;
            quality = fallbackQuality;
            usedDistiller = false;
          }
        }

        // Reactive recovery must proceed even under heavy compression pressure; non-reactive guards quality floor
        if (quality.isLowQuality && input.strategy !== 'reactive') {
          throw new CompactionQualityError(quality.score);
        }

        assertStillActive();
        const snapshot = this.options.snapshotStore?.save({
          sessionId: this.options.sessionId,
          timestamp: Date.now(),
          trigger: input.trigger === 'manual' ? 'manual' : 'auto',
          strategy: input.strategy,
          messagesBefore: input.messages.length,
          messagesAfter: compactedMsgs.length,
          tokensBeforeEstimate: tokensBefore,
          tokensAfterEstimate: tokensAfter,
          before: input.messages,
          lineage: {
            originalTask: input.messages.find((m) => m.role === 'user')?.content.slice(0, 200) ?? null,
            entries: this._lastCommit?.lineage ?? [],
          },
        });

        assertStillActive();
        this.transition('boundary_commit');
        const candidateCommit = createBoundaryCommit({
          sessionId: this.options.sessionId,
          strategy: input.strategy,
          parent: this._lastCommit,
          messageCount: compactedMsgs.length,
          tokenCount: tokensAfter,
          tokensBefore,
          summary,
        });
        const valid = validateBoundaryCommit(candidateCommit);
        let commit: BoundaryCommit | null = null;
        if (valid.valid) {
          this._lastCommit = candidateCommit;
          commit = candidateCommit;
          this.emit({ type: 'COMPACTION_BOUNDARY_COMMIT', sessionId: this.options.sessionId, commit });
        }

        this.transition('done');
        this.emit({
          type: 'COMPACTION_DONE',
          sessionId: this.options.sessionId,
          strategy: input.strategy,
          tokensBefore,
          tokensAfter,
        });
        this.transition('idle');

        return {
          messages: compactedMsgs,
          strategy: input.strategy,
          tokensBefore,
          tokensAfter,
          commit,
          ...(snapshot ? { snapshot } : {}),
          quality,
          usedDistiller,
        };
      } catch (err) {
        if (!this._disposed) {
          if (this._state !== 'idle' && this._state !== 'failed') {
            this.transition('failed');
          }
          this.emit({
            type: 'COMPACTION_FAILED',
            sessionId: this.options.sessionId,
            reason: err instanceof Error ? err.message : String(err),
          });
          if (this._state === 'failed') {
            this.transition('idle');
          }
        }
        throw err;
      }
    };

    const chained = this._runChain.then(execute, execute);
    this._runChain = chained.catch(() => undefined);
    return chained;
  }
}
