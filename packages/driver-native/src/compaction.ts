import { randomUUID } from 'node:crypto';
import {
  defineBattery,
  defineFidelityChecker,
  rated,
  STAKES_BANDS,
  yesNo,
  type JudgmentPort,
} from '@goodvibes/judgment';
import { firstChars, lastChars, sentParts } from '@goodvibes/contracts';
import { registerDecisionBatteries } from '@goodvibes/policy';
import { PICTURE_TOKENS } from '@goodvibes/tools-core';
import { tokensOfReasoning } from './chat-reasoning-replay.ts';
import { tokensOfOutput } from './openai-reasoning-replay.ts';
import { teller, type Told } from './summary-source.ts';
import type { ThinkingBlockRecord } from './wire-shared.ts';
import {
  canBeFirst,
  COMPACTION_HANDOFF_HEADER,
  fillerBefore,
  isQuestion,
  isSummary,
  lengthForEach,
  messageCount,
  shortened,
  userMessagesLimit,
  userMessagesSection,
  withoutFillers,
  withoutUserMessages,
} from './user-messages.ts';

export { COMPACTION_HANDOFF_HEADER, fillerBefore, messageCount } from './user-messages.ts';

function isCompactionAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === 'AbortError';
}

function throwIfCompactionAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw (signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Compaction aborted'), { name: 'AbortError' }));
}

/**
 * Full multi-strategy CompactionManager state machine, boundary commits with lineage,
 * atomic pre-compaction snapshots, LLM distiller compaction, oversized turn splitting,
 * quality scoring, and what the decision model is asked about it.
 */

export interface CompactableMessage {
  id?: string | undefined;
  /** Shared turn-group message ID linking intermediate assistant tool-call messages and tool results to the turn's assistant message ID. */
  turnMessageId?: string | undefined;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** What the user wrote of a user message that holds more than that; empty when the agent wrote it. */
  written?: string | undefined;
  isError?: boolean | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
  images?: readonly unknown[] | undefined;
  attachments?: readonly unknown[] | undefined;
  /** It only keeps two messages of the user apart. */
  isFiller?: boolean | undefined;
  /** It holds the result of this call, which went on beside the conversation. */
  endsCall?: string | undefined;
  /** The place of the result of a call that goes on beside the conversation. */
  goesOn?: true | undefined;
  /** The user wrote it into a reply. */
  takenIn?: 'to-answer' | 'answered' | undefined;
}

// ---------------------------------------------------------------------------
// Non-Destructive Append-Only `context_edit` Entries & Usage Invalidation
// ---------------------------------------------------------------------------

export type ContextEditOperation = 'rewrite' | 'omit';

export interface ContextEditEntry {
  readonly type: 'context_edit';
  readonly editId: string;
  readonly targetMessageId?: string | undefined;
  readonly targetIndex?: number | undefined;
  readonly operation: ContextEditOperation;
  readonly replacementContent?: string | undefined;
  readonly reason?: string | undefined;
  readonly createdAt: number;
  readonly sequence?: number | undefined;
}

export interface ContextEditInput {
  readonly editId?: string | undefined;
  readonly targetMessageId?: string | undefined;
  readonly targetIndex?: number | undefined;
  readonly operation: ContextEditOperation;
  readonly replacementContent?: string | undefined;
  readonly reason?: string | undefined;
  readonly createdAt?: number | undefined;
  readonly sequence?: number | undefined;
}

export function createContextEdit(input: ContextEditInput): ContextEditEntry {
  const createdAt = input.createdAt ?? Date.now();
  return {
    type: 'context_edit',
    editId: input.editId ?? `ced_${createdAt.toString(36)}_${randomUUID().slice(0, 8)}`,
    ...(input.targetMessageId !== undefined ? { targetMessageId: input.targetMessageId } : {}),
    ...(input.targetIndex !== undefined ? { targetIndex: input.targetIndex } : {}),
    operation: input.operation,
    ...(input.replacementContent !== undefined ? { replacementContent: input.replacementContent } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    createdAt,
    ...(input.sequence !== undefined ? { sequence: input.sequence } : {}),
  };
}

interface ContextEditSlotState<T extends CompactableMessage> {
  omitted: boolean;
  contentOverride?: string | undefined;
  stripToolCalls?: boolean | undefined;
  filteredToolCalls?: T['toolCalls'] | undefined;
  /** What stands here instead of a message of the user that was left out. */
  note?: string | undefined;
}

/** What the model gets in the place of a message the user has left out, when the answer to it stays. */
const LEFT_OUT_NOTE = '[The user has left out this message.]';

function projectWithStructuralRepair<T extends CompactableMessage>(
  messages: readonly T[],
  slotState: ContextEditSlotState<T>[],
): T[] {
  // Build index-scoped structural pairing between each assistant message with toolCalls
  // and its immediately following contiguous `role: 'tool'` results so repeated tool call IDs
  // across distinct turns (e.g. local runtimes emitting `call_0` per turn) never cross-contaminate.
  const parentAssistantIdx = new Map<number, number>();
  const assistantToolResultIndices = new Map<number, number[]>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const childIndices: number[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === 'tool') {
        parentAssistantIdx.set(j, i);
        childIndices.push(j);
        j += 1;
      }
      assistantToolResultIndices.set(i, childIndices);
    }
  }

  // Run turn-scoped forward cascade, orphan tool cleanup, backward cascade, and leading non-user drop
  // to a fixed point so no orphaned `tool_use` or `tool_result` can survive in any turn.
  let changed = true;
  while (changed) {
    changed = false;

    // 1. Forward cascade: omit paired tool results ONLY for their own omitted/tool-stripped parent assistant
    for (const [asstIdx, childIndices] of assistantToolResultIndices.entries()) {
      const asstState = slotState[asstIdx]!;
      if (!asstState.omitted && !asstState.stripToolCalls) continue;
      for (const toolIdx of childIndices) {
        const toolState = slotState[toolIdx]!;
        if (!toolState.omitted) {
          toolState.omitted = true;
          changed = true;
        }
      }
    }

    // 2. Drop any surviving `tool` message whose parent assistant is missing, omitted, stripped, or lacks matching toolCallId
    for (let i = 0; i < messages.length; i += 1) {
      const state = slotState[i]!;
      if (state.omitted) continue;
      const msg = messages[i]!;
      if (msg.role !== 'tool') continue;
      const pIdx = parentAssistantIdx.get(i);
      if (pIdx === undefined) {
        state.omitted = true;
        changed = true;
        continue;
      }
      const pState = slotState[pIdx]!;
      const pMsg = messages[pIdx]!;
      const pToolCalls = pState.filteredToolCalls ?? pMsg.toolCalls ?? [];
      if (
        pState.omitted
        || pState.stripToolCalls
        || !msg.toolCallId
        || !pToolCalls.some((tc) => tc.id === msg.toolCallId)
      ) {
        state.omitted = true;
        changed = true;
      }
    }

    // 3. Backward cascade: strip any assistant tool_calls whose paired tool_result in THIS turn was omitted
    for (const [asstIdx, childIndices] of assistantToolResultIndices.entries()) {
      const state = slotState[asstIdx]!;
      if (state.omitted || state.stripToolCalls) continue;
      const msg = messages[asstIdx]!;
      const currentToolCalls = state.filteredToolCalls ?? msg.toolCalls;
      if (!currentToolCalls || currentToolCalls.length === 0) continue;
      const survivingIds = new Set<string>();
      for (const toolIdx of childIndices) {
        if (slotState[toolIdx]!.omitted) continue;
        const tId = messages[toolIdx]!.toolCallId;
        if (tId) survivingIds.add(tId);
      }
      const kept = currentToolCalls.filter((tc) => survivingIds.has(tc.id));
      if (kept.length === 0) {
        const effectiveContent = state.contentOverride ?? msg.content;
        if (state.contentOverride === undefined && !effectiveContent.trim()) {
          state.omitted = true;
        } else {
          state.stripToolCalls = true;
          state.filteredToolCalls = undefined;
        }
        changed = true;
      } else if (kept.length < currentToolCalls.length) {
        state.filteredToolCalls = kept;
        changed = true;
      }
    }

    if (changed) continue;

    // 4. A left out message of the user whose answer stays becomes a note: a conversation has to begin with a
    // message of the user, and some providers want one before every answer.
    let next: string | undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const state = slotState[i]!;
      const { role } = messages[i]!;
      if (role === 'system') continue;
      if (role === 'user' && state.omitted && next === 'assistant') {
        state.omitted = false;
        state.note = LEFT_OUT_NOTE;
      }
      if (!state.omitted) next = role;
    }

    // 5. Drop other leading non-system assistant/tool messages (such as the rest of a turn whose beginning was cut off)
    // so providers requiring a leading `user` message never reject with HTTP 400.
    for (let i = 0; i < messages.length; i += 1) {
      const state = slotState[i]!;
      if (state.omitted) continue;
      const msg = messages[i]!;
      if (msg.role === 'system') continue;
      if (msg.role === 'user') break;
      state.omitted = true;
      changed = true;
    }
  }

  const projected: T[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const state = slotState[i]!;
    if (state.omitted) continue;
    const msg = messages[i]!;
    if (state.note !== undefined) {
      projected.push({ ...msg, content: state.note, written: '', images: undefined, attachments: undefined });
    } else if (state.contentOverride !== undefined || state.stripToolCalls || state.filteredToolCalls !== undefined) {
      const next: T = {
        ...msg,
        ...(state.contentOverride !== undefined ? { content: state.contentOverride, written: undefined } : {}),
        ...(state.filteredToolCalls !== undefined ? { toolCalls: state.filteredToolCalls } : {}),
      };
      if (state.stripToolCalls && 'toolCalls' in next) {
        delete next.toolCalls;
      }
      projected.push(next);
    } else {
      projected.push(msg);
    }
  }
  return projected;
}

/**
 * Strip orphaned `tool_result` and `tool_use` blocks and leading non-user messages
 * to a fixed point while preserving all `role === 'system'` messages intact.
 */
export function repairTranscriptToolPairings<T extends CompactableMessage>(
  messages: readonly T[],
): T[] {
  const slotState: ContextEditSlotState<T>[] = messages.map(() => ({ omitted: false }));
  return projectWithStructuralRepair(messages, slotState);
}

/**
 * Project a transcript through append-only `context_edit` markers without mutating
 * the underlying stored `messages` array or any message object within it.
 *
 * Targeting by `targetMessageId` matches **non-system** messages with that `id` OR `turnMessageId`
 * (so multi-round tool turns are omitted/rewritten cleanly as a single turn group while `role === 'system'`
 * prompts such as `sys_0` can NEVER be omitted or rewritten); targeting by `targetIndex` addresses
 * the 0-based index among **non-system** conversation messages. Later edits override earlier edits on
 * the same target. Omitting an assistant message with `toolCalls` also omits its
 * paired `tool` result messages so the projected view never contains orphan tool results.
 */
export function applyContextEdits<T extends CompactableMessage>(
  messages: readonly T[],
  edits: readonly ContextEditEntry[],
): T[] {
  if (edits.length === 0) return [...messages];

  const nonSystemIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role !== 'system') {
      nonSystemIndices.push(i);
    }
  }

  const slotState: ContextEditSlotState<T>[] = messages.map(() => ({
    omitted: false,
  }));

  for (const edit of edits) {
    const matchedIndices: number[] = [];
    if (edit.targetMessageId !== undefined) {
      for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i];
        if (!msg || msg.role === 'system') continue;
        if (msg.id === edit.targetMessageId || msg.turnMessageId === edit.targetMessageId) {
          matchedIndices.push(i);
        }
      }
    } else if (
      edit.targetIndex !== undefined
      && Number.isInteger(edit.targetIndex)
      && edit.targetIndex >= 0
      && edit.targetIndex < nonSystemIndices.length
    ) {
      const mapped = nonSystemIndices[edit.targetIndex];
      if (mapped !== undefined && messages[mapped]?.role !== 'system') {
        matchedIndices.push(mapped);
      }
    }

    if (edit.operation === 'omit') {
      for (const idx of matchedIndices) {
        if (messages[idx]?.role === 'system') continue;
        const state = slotState[idx]!;
        state.omitted = true;
        state.contentOverride = undefined;
        state.stripToolCalls = undefined;
      }
    } else if (matchedIndices.length > 1) {
      // Multi-message turn group rewrite: collapse the entire assistant turn group into one
      // clean assistant message (preferring exact `id === targetMessageId`, else the last assistant msg)
      // and omit intermediate tool-call assistant messages + paired tool results.
      let primaryIdx = matchedIndices.find((idx) => messages[idx]?.id === edit.targetMessageId);
      if (primaryIdx === undefined) {
        for (let k = matchedIndices.length - 1; k >= 0; k -= 1) {
          const idx = matchedIndices[k]!;
          if (messages[idx]?.role === 'assistant') {
            primaryIdx = idx;
            break;
          }
        }
      }
      primaryIdx ??= matchedIndices[matchedIndices.length - 1]!;
      for (const idx of matchedIndices) {
        if (messages[idx]?.role === 'system') continue;
        const state = slotState[idx]!;
        if (idx === primaryIdx) {
          state.omitted = false;
          state.contentOverride = edit.replacementContent ?? '';
          state.stripToolCalls = true;
        } else {
          state.omitted = true;
          state.contentOverride = undefined;
          state.stripToolCalls = undefined;
        }
      }
    } else {
      for (const idx of matchedIndices) {
        if (messages[idx]?.role === 'system') continue;
        const state = slotState[idx]!;
        state.omitted = false;
        state.contentOverride = edit.replacementContent ?? '';
        state.stripToolCalls = undefined;
      }
    }
  }

  return projectWithStructuralRepair(messages, slotState);
}

export type ContextTimelineEntry =
  | { readonly type: 'usage'; readonly inputTokens: number; readonly timestamp?: number | undefined }
  | ContextEditEntry
  | { readonly type: 'compaction'; readonly checkpointId?: string | undefined; readonly timestamp?: number | undefined };

export interface EffectiveTokenCountResult {
  readonly tokens: number;
  readonly source: 'reported' | 'estimated';
  readonly invalidatedBy?: 'context_edit' | 'compaction' | 'rollback' | undefined;
}

/**
 * Resolve effective context tokens from a transcript + append-only event timeline.
 * Automatically invalidates any prior reported usage count if a `context_edit` or
 * `compaction` entry occurred after the last usage report, falling back to a
 * recomputed token estimate over the projected transcript.
 */
export function resolveEffectiveContextTokens(
  messages: readonly CompactableMessage[],
  timeline: readonly ContextTimelineEntry[],
): EffectiveTokenCountResult {
  const edits: ContextEditEntry[] = [];
  let lastUsageIdx = -1;
  let lastUsageTokens: number | undefined;
  let lastMutationIdx = -1;
  let lastMutationKind: 'context_edit' | 'compaction' | undefined;

  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i]!;
    if (entry.type === 'context_edit') {
      edits.push(entry);
      lastMutationIdx = i;
      lastMutationKind = 'context_edit';
    } else if (entry.type === 'compaction') {
      lastMutationIdx = i;
      lastMutationKind = 'compaction';
    } else if (entry.type === 'usage' && Number.isFinite(entry.inputTokens) && entry.inputTokens > 0) {
      lastUsageIdx = i;
      lastUsageTokens = entry.inputTokens;
    }
  }

  const projected = edits.length > 0 ? applyContextEdits(messages, edits) : messages;
  if (lastUsageTokens !== undefined && lastUsageIdx > lastMutationIdx) {
    return { tokens: lastUsageTokens, source: 'reported' };
  }
  return {
    tokens: estimateConversationTokens(projected),
    source: 'estimated',
    ...(lastUsageIdx >= 0 && lastMutationKind ? { invalidatedBy: lastMutationKind } : {}),
  };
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

export const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 80;
export const COMPACTION_BUFFER_TOKENS = 15_000;
export const SAFETY_BUFFER_MAX_WINDOW_FRACTION = 0.125;
export const SMALL_WINDOW_THRESHOLD = 12_000;
export const SMALL_WINDOW_KEEP_RECENT = 10;
export const DISTILLER_RESERVED_TOKENS = 8_000;
export const LOW_QUALITY_THRESHOLD = 0.4;
export const MAX_COMPRESSION_RATIO = 0.8;

export const REINJECTED_START_MARKER = '<!-- goodvibes:reinjected-instructions:start -->';
export const REINJECTED_END_MARKER = '<!-- goodvibes:reinjected-instructions:end -->';

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** How much the files of messages take, where it is known: a PDF can be anything from one page to a book. */
const fileTokens = new WeakMap<object, number>();

export function setFileTokens(file: object, tokens: number): void {
  fileTokens.set(file, tokens);
}

const tokensOfFiles = (files: readonly unknown[] | undefined): number =>
  (files ?? []).reduce<number>((sum, file) => sum + ((typeof file === 'object' && file !== null ? fileTokens.get(file) : undefined) ?? PICTURE_TOKENS), 0);

export function estimateMessageTokens(msg: CompactableMessage): number {
  let total = estimateTextTokens(msg.content);
  const thinkingBlocks: unknown = Reflect.get(msg, 'thinkingBlocks');
  if (Array.isArray(thinkingBlocks)) {
    for (const tb of thinkingBlocks) {
      if (!tb || typeof tb !== 'object' || Array.isArray(tb)) continue;
      const tbRec = tb as Record<string, unknown>;
      if (typeof tbRec['thinking'] === 'string' && tbRec['thinking'].length > 0) {
        total += estimateTextTokens(tbRec['thinking']);
      } else if (typeof tbRec['data'] === 'string' && tbRec['data'].length > 0) {
        total += estimateTextTokens(tbRec['data']);
      }
      const { output, chat } = tb as ThinkingBlockRecord;
      if (output) total += tokensOfOutput(output);
      if (chat) total += tokensOfReasoning(chat);
    }
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    total += estimateTextTokens(JSON.stringify(msg.toolCalls));
  }
  return Math.max(1, total + tokensOfFiles(msg.images) + tokensOfFiles(msg.attachments));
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
  /** The conversation is longer than the model takes. */
  readonly isTooLong?: boolean | undefined;
}): { readonly strategy: CompactionStrategy; readonly trigger: CompactionTrigger } | null {
  if (input.forcedByModelWarning) {
    return { strategy: 'reactive', trigger: 'prompt_too_long' };
  }
  if (input.contextWindow > 0 && input.contextWindow < SMALL_WINDOW_THRESHOLD) {
    if (input.isTooLong) return { strategy: 'reactive', trigger: 'prompt_too_long' };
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
  let out = text;
  while (true) {
    const start = out.indexOf(REINJECTED_START_MARKER);
    if (start === -1) break;
    const end = out.indexOf(REINJECTED_END_MARKER, start + REINJECTED_START_MARKER.length);
    if (end === -1) {
      out = out.slice(0, start).trimEnd();
      break;
    }
    out = `${out.slice(0, start)}${out.slice(end + REINJECTED_END_MARKER.length)}`;
  }
  return out.trim();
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
    super(message ?? 'The chat was not shortened, as the summary left out too much of what counts. Nothing was changed.');
    this.name = 'CompactionQualityError';
  }
}

/** The message, or the files with it, is more than the model takes. Nothing was left out of it to make it fit. */
export class MessageTooLargeError extends Error {
  /** @param room how much a message to the model can have beside the instructions and the tools, where that is known */
  constructor(model: string, tokens: number, room: number | undefined) {
    const size = tokens.toLocaleString('en-US');
    super(room === undefined || room >= tokens
      ? `Your message is too large for ${model}: it is about ${size} tokens long. Send less at once, or use a model that takes more.`
      : `Your message is too large for ${model}: it is about ${size} tokens long, and there is room for about ${room.toLocaleString('en-US')}. Send less at once, or use a model that takes more.`);
    this.name = 'MessageTooLargeError';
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

type Units = readonly (readonly CompactableMessage[])[];

/** Where begins what the model has not read yet: the results of its last calls, and every message after its last answer. */
function firstUnread(units: Units): number {
  const answer = units.findLastIndex((unit) => unit[0]?.role === 'assistant');
  return answer >= 0 && units[answer]?.[0]?.toolCalls?.length ? answer : answer + 1;
}

/** Of what the model has not read, what it cannot do without: its newest message, or the results of its last calls. */
const firstNeeded = (units: Units): number =>
  Math.max(firstUnread(units), units.findLastIndex((unit) => unit[0]?.written !== ''));

/** The messages at the end of a conversation that the model cannot do without. */
export function neededMessages<T extends CompactableMessage>(messages: readonly T[]): T[] {
  const units = groupAtomicUnits(messages.filter((m) => m.role !== 'system'));
  return units.slice(firstNeeded(units)).flat() as T[];
}

/** Shortens the longest results among `needed` until all of it takes `maxTokens`. */
export function shortenResults<T extends CompactableMessage>(needed: readonly T[], maxTokens: number): T[] {
  const isResult = (m: T): boolean => m.role === 'tool' || m.endsCall !== undefined;
  const results = needed.filter(isResult);
  const others = estimateConversationTokens(needed) - results.reduce((sum, m) => sum + estimateTextTokens(m.content), 0);
  const each = lengthForEach(results.map((m) => m.content.length), Math.max(results.length * 200, (maxTokens - others) * 4));
  return needed.map((m) => (isResult(m) && m.content.length > each ? { ...m, content: shortened(m.content, each) } : m));
}

export function hasOrphanToolResult(messages: readonly CompactableMessage[]): boolean {
  let activeCallIds: Set<string> | null = null;
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      activeCallIds = new Set(m.toolCalls.map((tc) => tc.id));
    } else if (m.role === 'tool') {
      if (!m.toolCallId || !activeCallIds || !activeCallIds.has(m.toolCallId)) return true;
    } else {
      activeCallIds = null;
    }
  }
  return false;
}

export function hasOrphanToolUse(messages: readonly CompactableMessage[]): boolean {
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const resultIds = new Set<string>();
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === 'tool') {
        const tid = messages[j]!.toolCallId;
        if (tid) resultIds.add(tid);
        j += 1;
      }
      for (const tc of m.toolCalls) {
        if (!resultIds.has(tc.id)) return true;
      }
    }
  }
  return false;
}

/**
 * Split conversation into `(older, tail)`: the tail has everything the model has not read yet, and
 * recent messages before it while it stays within `min(window * 0.4, totalTokens * 0.35)`.
 */
export function splitOversizedTail(
  nonSystem: readonly CompactableMessage[],
  contextWindow: number,
): { readonly older: CompactableMessage[]; readonly tail: CompactableMessage[] } {
  const units = groupAtomicUnits(nonSystem);
  const totalTokens = estimateConversationTokens(nonSystem);
  const windowCap = Math.max(250, Math.floor(contextWindow * 0.4));
  const proportionalCap = Math.max(120, Math.floor(totalTokens * 0.35));
  const maxTailTokens = Math.min(windowCap, proportionalCap);

  if (units.length <= 1) {
    return { older: [], tail: [...nonSystem] };
  }

  // Track exact contiguous split index `splitUnitIdx` in `units` so `[...older, ...tail]` is ALWAYS an exact partition of `nonSystem`
  const unread = firstUnread(units);
  let splitUnitIdx = unread;
  let tailTokens = estimateConversationTokens(units.slice(unread).flat());

  for (let i = unread - 1; i >= 1; i -= 1) {
    const unit = units[i]!;
    // Never include a leading orphan `tool` unit in `tail`, and stop rather than skipping over it (which would break contiguity)
    if (unit[0]?.role === 'tool') break;
    const unitTokens = estimateConversationTokens(unit);
    if (tailTokens + unitTokens > maxTailTokens) break;
    splitUnitIdx = i;
    tailTokens += unitTokens;
    // Stop once we have at least one recent user turn and either reached target tail cap or 2 recent units
    if (canBeFirst(unit[0]) && (tailTokens >= maxTailTokens || (units.length - splitUnitIdx) >= 2)) {
      break;
    }
  }

  // Start on a user turn when there is one before the unread part or at its beginning
  const firstUser = units.findIndex((unit, i) => i >= splitUnitIdx && i <= unread && canBeFirst(unit[0]));
  if (firstUser >= 0) splitUnitIdx = firstUser;
  // Never leave an orphan tool message at the start of tail
  while (splitUnitIdx < units.length && units[splitUnitIdx]?.[0]?.role === 'tool') {
    splitUnitIdx += 1;
  }

  const older = units.slice(0, splitUnitIdx).flat();
  const tail = units.slice(splitUnitIdx).flat();
  return { older, tail };
}

/** Less than this is not worth a request to the model. */
const MIN_DISTILLED_TOKENS = 200;
/** A reply that takes more than this is worth shortening by itself. */
const LONG_REPLY_TOKENS = 12_000;

/** What a summary of these messages can leave out: what the user wrote stands in it word for word. */
function tokensToSpare(messages: readonly CompactableMessage[], modelWindow: number): number {
  const others = messages.filter((m) => !m.isFiller && !isSummary(m));
  const written = others.reduce((sum, m) => (m.role === 'user' ? sum + estimateTextTokens(m.written ?? m.content) : sum), 0);
  return estimateConversationTokens(others) - Math.min(written, userMessagesLimit(modelWindow));
}

/**
 * Where the last question begins that stays with its whole reply, however many messages the user wrote into that and however
 * many parts it has. `undefined` when there is too little room for that, or nothing else to shorten. When nobody asked for the
 * summary, it has to be worth it: then half of the conversation or more has to be before the question.
 */
function wholeLastReply(units: Units, options: Pick<StructuredCompactionOptions, 'contextWindow' | 'modelWindow' | 'isByHand'>, maxTokens: number): number | undefined {
  const start = units.findLastIndex((unit) => isQuestion(unit[0]));
  if (start < 0) return undefined;
  const older = units.slice(0, start).flat();
  const tokens = estimateConversationTokens(units.slice(start).flat());
  if (tokensToSpare(older, options.modelWindow ?? options.contextWindow) < MIN_DISTILLED_TOKENS) {
    if (options.isByHand && tokens <= Math.min(maxTokens, LONG_REPLY_TOKENS)) throw new NothingToCompactError('There is nothing to shorten before the last question');
    return undefined;
  }
  const most = options.isByHand ? maxTokens : Math.min(maxTokens, options.contextWindow * 0.4, estimateConversationTokens(older));
  return tokens <= most ? start : undefined;
}

/** Trim front atomic groups of `tail` until `[...summaryMessages, ...bridge, ...tail]` fits `maxTotalTokens`. */
export function trimKeptTailToBudget(
  summaryMessages: readonly CompactableMessage[],
  tail: readonly CompactableMessage[],
  maxTotalTokens: number,
): CompactableMessage[] {
  const units = groupAtomicUnits(tail);
  const build = (remainingUnits: readonly CompactableMessage[][]): CompactableMessage[] => assembleSummaryAndTail(summaryMessages, remainingUnits.flat());
  let kept = [...units];
  while (kept.length > 0 && estimateConversationTokens(build(kept)) > maxTotalTokens) {
    kept.shift();
    while (kept.length > 0 && kept[0]?.[0]?.role === 'tool') {
      kept.shift();
    }
  }
  return build(kept);
}

/**
 * Small-window microcompact: keeps the last `keepRecent` messages, and everything the model has not read yet,
 * without orphan tool results or emptying the conversation.
 */
export function compactSmallWindow(
  messages: readonly CompactableMessage[],
  keepRecent = SMALL_WINDOW_KEEP_RECENT,
  contextWindow = SMALL_WINDOW_THRESHOLD,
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
  const unread = firstUnread(units);
  unitStart = Math.min(unitStart, unread);
  // Prefer starting on a user turn before the unread part or at its beginning
  let chosenUnitStart = units.findIndex((unit, i) => i >= unitStart && i <= unread && canBeFirst(unit[0]));
  const whole = wholeLastReply(units, { contextWindow }, Infinity);
  if (whole !== undefined && whole < (chosenUnitStart === -1 ? unitStart : chosenUnitStart)) chosenUnitStart = whole;
  if (chosenUnitStart === -1) {
    // No user message in the last `keepRecent` messages (e.g. long tool chain): walk backward to preceding user turn if it still drops older turns
    for (let i = unitStart - 1; i >= 1; i -= 1) {
      if (canBeFirst(units[i]?.[0])) {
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
  const dropped = withoutFillers(units.slice(0, chosenUnitStart).flat());
  if (dropped.length === 0 || cleanTail.length === 0) {
    throw new NothingToCompactError('Unable to drop older messages without breaking turn structure');
  }
  const limit = userMessagesLimit(contextWindow);
  const written = userMessagesSection(dropped, limit);
  const earlier = earlierSection(dropped, limit);
  const notice = [
    `${COMPACTION_HANDOFF_HEADER}\nDropped ${dropped.length} older message(s) to fit the model's small context window.`,
    ...(written ? [written] : []),
    ...earlier,
  ].join('\n\n');
  return {
    messages: [...system, ...assembleSummaryAndTail([{ role: 'user', content: notice }], cleanTail)],
    sectionsIncluded: ['small-window-drop', ...(earlier.length > 0 ? ['earlier-summary'] : [])],
    summary: notice,
  };
}

function clipHeadTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = '\n...[clipped]...\n';
  if (maxChars <= marker.length + 2) {
    return firstChars(text, maxChars);
  }
  const avail = maxChars - marker.length;
  const head = Math.ceil(avail / 2);
  const tail = avail - head;
  return `${firstChars(text, head)}${marker}${lastChars(text, tail)}`;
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
    { name: 'substantive', state: { candidate: 'Keep ~/.goodvibes/v4 isolated from v3 ~/.goodvibes/v3.' }, expect: { selected: 'yes' } },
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

export const ALL_COMPACTION_BATTERIES = [
  COMPACTION_FIDELITY_BATTERY,
  COMPACTION_RETENTION_BATTERY,
  COMPACTION_CONVERSATION_SUBSTANCE_BATTERY,
  COMPACTION_TOOL_RELEVANCE_BATTERY,
  COMPACTION_RESOLVED_PROBLEM_BATTERY,
  COMPACTION_EVIDENCE_DEPENDENCY_BATTERY,
] as const;

registerDecisionBatteries(ALL_COMPACTION_BATTERIES);

// ---------------------------------------------------------------------------
// 5. Bounded Judged Views & Quality Scoring
// ---------------------------------------------------------------------------

export const VIEW_BUDGET_CHARS = 80_000;
const MIN_ENTRY_CHARS = 160;

/** Who said it, what, and the calls that were made, each with so many characters of its arguments. */
function toldLine({ role, toolName, content, toolCalls = [] }: Told, maxArguments: number, clip = (text: string): string => text): string {
  const calls = toolCalls.map((t) => `${t.name}(${firstChars(t.arguments, maxArguments)})`).join(', ');
  return `[${role}${toolName ? `:${toolName}` : ''}] ${clip(`${content}${calls ? ` [toolCalls: ${calls}]` : ''}`)}`;
}

export function buildJudgedViews(
  sourceMessages: readonly CompactableMessage[],
  compactedMessages: readonly CompactableMessage[],
): { readonly source: string; readonly written: string; readonly compacted: string } {
  // Track all source indices for each serialized message so repeated tail messages keep their real index
  const sourceJsonToIndices = new Map<string, number[]>();
  for (let i = 0; i < sourceMessages.length; i += 1) {
    const raw = JSON.stringify(sourceMessages[i]!);
    const list = sourceJsonToIndices.get(raw);
    if (list) list.push(i);
    else sourceJsonToIndices.set(raw, [i]);
  }
  const writtenParts: string[] = [];
  const compactedParts: string[] = [];
  let minSourceIdx = 0;

  for (let i = 0; i < compactedMessages.length; i += 1) {
    const m = compactedMessages[i]!;
    const raw = JSON.stringify(m);
    const candidates = sourceJsonToIndices.get(raw);
    let sourceIdx: number | undefined;
    if (candidates) {
      sourceIdx = candidates.find((idx) => idx >= minSourceIdx) ?? candidates[candidates.length - 1];
    }
    if (sourceIdx !== undefined) {
      minSourceIdx = sourceIdx + 1;
      compactedParts.push(`[message #${sourceIdx + 1} carried unchanged]`);
    } else {
      const line = `[${m.role}] ${m.content}`;
      writtenParts.push(line);
      compactedParts.push(line);
    }
  }

  const totalEntries = Math.max(1, sourceMessages.length + compactedParts.length);
  const perEntryCap = Math.max(MIN_ENTRY_CHARS, Math.floor(VIEW_BUDGET_CHARS / totalEntries));

  const told = teller(sourceMessages, []);
  const sourceLines = sourceMessages.map((m, idx) => {
    const lines = m.role === 'system' ? [`[system] ${clipHeadTail(m.content, perEntryCap)}`]
      : told(m).map((one) => toldLine(one, 120, (text) => clipHeadTail(text, perEntryCap)));
    return `#${idx + 1} ${lines.join('\n')}`;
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
  // What the model has yet to read stays as it is, and so does the last question when there is room: they say nothing about the summary.
  const units = groupAtomicUnits(input.sourceMessages.filter((m) => m.role !== 'system'));
  const question = units.findLastIndex((unit) => isQuestion(unit[0]));
  const lastReply = question < 0 ? [] : units.slice(question).flat();
  const kept = new Set(input.compactedMessages);
  const staying = lastReply.length > 0 && lastReply.every((m) => kept.has(m)) ? lastReply : neededMessages(input.sourceMessages);
  const summarizable = input.tokensBefore - estimateConversationTokens(staying);
  const compressionRatio = summarizable > 0
    ? Math.max(0, Math.min(1, (input.tokensBefore - input.tokensAfter) / summarizable))
    : 0;
  const compressionScore = Math.max(0, Math.min(1, compressionRatio / MAX_COMPRESSION_RATIO));
  const maxAllowedMessages = input.tokensAfter < input.tokensBefore
    ? input.sourceMessages.length + 1
    : input.sourceMessages.length;
  const hasSourceNonSystem = input.sourceMessages.some((m) => m.role !== 'system');
  const hasCompactedNonSystem = input.compactedMessages.some((m) => m.role !== 'system');
  const structuralOk =
    input.compactedMessages.length >= 1
    && (!hasSourceNonSystem || hasCompactedNonSystem)
    && input.compactedMessages.length <= maxAllowedMessages
    && input.tokensAfter > 0
    && !hasOrphanToolResult(input.compactedMessages)
    && !hasOrphanToolUse(input.compactedMessages);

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
    // Without a semantic decision model, retention is unassessed (`0`, never fabricated `1`)
    // and the semantic quality floor throw is bypassed (only structural + token-reduction guards apply).
    const score = compressionScore;
    return {
      score,
      grade: gradeForScore(score),
      isLowQuality: false,
      compressionRatio,
      retentionScore: 0,
      retentionAssessed: false,
    };
  }

  try {
    throwIfCompactionAborted(input.signal);
    const views = buildJudgedViews(withoutFillers(input.sourceMessages), withoutFillers(input.compactedMessages));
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
  } catch (err) {
    if (isCompactionAbortError(err, input.signal)) {
      throw err;
    }
    // Graceful fallback when decision model is temporarily unavailable: retention unassessed (`0`)
    const score = compressionScore;
    return {
      score,
      grade: gradeForScore(score),
      isLowQuality: false,
      compressionRatio,
      retentionScore: 0,
      retentionAssessed: false,
    };
  }
}

// ---------------------------------------------------------------------------
// 6. Structured & LLM Distiller Compaction
// ---------------------------------------------------------------------------

export interface StructuredCompactionOptions {
  readonly contextWindow: number;
  /** The whole window of the model, when `contextWindow` is only the part of it to be used. */
  readonly modelWindow?: number | undefined;
  /** The same for a user who said how much may stay: the model reads what it has room for, and is told how long its summary may be. */
  readonly readWindow?: number | undefined;
  readonly reinjectedInstructions?: string | undefined;
  readonly trackedModifiedFiles?: readonly string[] | undefined;
  readonly trackedReadFiles?: readonly string[] | undefined;
  readonly lineageEntries?: readonly string[] | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
  /** The user asked for the summary: the last question then stays with its whole reply wherever the model has room for that. */
  readonly isByHand?: boolean | undefined;
}

const FAILED_TOOL_RESULT_RE =
  /^(?:Error:|Tool execution denied\b|Tool execution cancelled\b|Tool approval error:|Invalid (?:JSON )?arguments\b|Unknown tool:)/;

/** The files a conversation was about, and how many more a summary had no room for that nothing else names. */
interface TrackedFiles {
  readonly modified: readonly string[];
  readonly read: readonly string[];
  readonly moreModified: number;
  readonly moreRead: number;
}

export function extractCumulativeTrackedFiles(
  messages: readonly CompactableMessage[],
  seedModified: readonly string[] = [],
  seedRead: readonly string[] = [],
): TrackedFiles {
  const modified = new Set<string>();
  const read = new Set<string>();
  let moreModified = 0;
  let moreRead = 0;
  const failedCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId && (m.isError === true || FAILED_TOOL_RESULT_RE.test(m.content))) {
      failedCallIds.add(m.toolCallId);
    }
  }
  for (const m of messages) {
    // Recover tracked files strictly from the `## Tracked Files` section of prior compaction handoffs (user role)
    if (m.role === 'user') {
      const summary = withoutUserMessages(m);
      // The last one: what a model wrote or an earlier summary said stands before it.
      const trackedHeaderIdx = summary.lastIndexOf('## Tracked Files');
      if (trackedHeaderIdx !== -1) {
        const afterHeader = summary.slice(trackedHeaderIdx + '## Tracked Files'.length);
        const nextHeadingIdx = afterHeader.indexOf('\n## ');
        const sectionBody = nextHeadingIdx === -1 ? afterHeader : afterHeader.slice(0, nextHeadingIdx);
        moreModified = addListedFiles(modified, /^Modified:\s*(.+)$/m.exec(sectionBody)?.[1]);
        moreRead = addListedFiles(read, /^Read:\s*(.+)$/m.exec(sectionBody)?.[1]);
      }
    }
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) {
        if (failedCallIds.has(tc.id)) continue;
        const name = tc.name.toLowerCase();
        try {
          const parsed = JSON.parse(tc.arguments) as Record<string, unknown>;
          const pathVal = typeof parsed['path'] === 'string'
            ? parsed['path'].trim()
            : typeof parsed['file_path'] === 'string'
              ? parsed['file_path'].trim()
              : typeof parsed['filePath'] === 'string'
                ? parsed['filePath'].trim()
                : '';
          if (!pathVal) continue;
          if (name === 'write' || name === 'edit' || name === 'multi_edit' || name === 'write_file' || name === 'edit_file' || name === 'apply_patch') {
            modified.add(pathVal);
          } else if (name === 'read' || name === 'read_file' || name === 'view_file') {
            read.add(pathVal);
          }
        } catch {
          // Ignore unparseable args
        }
      }
    }
  }
  const allModified = new Set([...seedModified, ...modified]);
  return {
    modified: [...allModified],
    read: [...new Set([...seedRead, ...read])].filter((path) => !allModified.has(path)),
    // Since the last start all of them are known, also those the summary left out.
    moreModified: Math.max(0, moreModified - seedModified.filter((path) => !modified.has(path)).length),
    moreRead: Math.max(0, moreRead - seedRead.filter((path) => !read.has(path)).length),
  };
}

const MORE_FILES_RE = /(?:^| and )(\d+) more$/;
/** A name in quotes, or one that ends at the next comma. */
const LISTED_FILE_RE = /\s*"(?:[^"\\]|\\.)*"(?=,|$)|[^,]+/g;

/** Reads a line of the `## Tracked Files` section; answers how many more files it says there are. */
function addListedFiles(files: Set<string>, line: string | undefined): number {
  const listed = line?.trim() ?? '';
  for (const part of listed.replace(MORE_FILES_RE, '').match(LISTED_FILE_RE) ?? []) {
    const path = unquotedFile(part.trim());
    if (path) files.add(path);
  }
  return Number(MORE_FILES_RE.exec(listed)?.[1] ?? 0);
}

/** In quotes when it could not be told from the rest of the line otherwise. */
const listedFile = (path: string): string => (/[,"\r\n]/.test(path) || MORE_FILES_RE.test(path) ? JSON.stringify(path) : path);

function unquotedFile(listed: string): string {
  if (!listed.startsWith('"')) return listed;
  try {
    return String(JSON.parse(listed));
  } catch {
    return listed;
  }
}

/** The last of these files, as many as fit, and how many more there are. */
function listFiles(paths: readonly string[], moreThanThese: number, maxChars: number): string {
  const shown: string[] = [];
  let room = maxChars;
  for (const path of paths.map(listedFile).reverse()) {
    const chars = path.length + 2;
    // One that never has room doesn't keep the others out
    if (chars > maxChars) continue;
    room -= chars;
    if (room < 0) break;
    shown.unshift(path);
  }
  const more = paths.length - shown.length + moreThanThese;
  return [shown.join(', '), more > 0 ? `${more} more` : ''].filter(Boolean).join(' and ');
}

const COMPACTION_BRIDGE_RESERVE_TOKENS = 24;

function assembleSummaryAndTail(
  summaryMsgs: readonly CompactableMessage[],
  tail: readonly CompactableMessage[],
): CompactableMessage[] {
  return [...summaryMsgs, ...(summaryMsgs.at(-1)?.role === 'user' ? fillerBefore(tail[0]) : []), ...tail];
}

/**
 * Fit `head` and `body` into `bodyBudget` WITHOUT dropping any unsummarized `tail` messages:
 * `head` (the handoff header and what the user wrote) stays whole, `body` keeps its beginning and end.
 */
function fitSummaryTextToTokenBudget(
  head: string,
  body: string,
  tail: readonly CompactableMessage[],
  bodyBudget: number,
): string {
  const fits = (candidate: string): boolean =>
    estimateConversationTokens(assembleSummaryAndTail([{ role: 'user', content: candidate }], tail)) <= bodyBudget;
  const makeCandidate = (maxBodyChars: number): string =>
    (maxBodyChars > 0 && body ? `${head}\n\n${clipHeadTail(body, maxBodyChars)}` : head);
  const whole = makeCandidate(body.length);
  if (fits(whole)) return whole;
  let lo = 0;
  let hi = body.length;
  let best = makeCandidate(0);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = makeCandidate(mid);
    if (fits(candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** `older` is what a summary is made of, `tail` stays as it is. */
function partitionForCompaction(
  nonSystem: readonly CompactableMessage[],
  options: StructuredCompactionOptions,
  bodyBudget: number,
): { readonly older: CompactableMessage[]; readonly tail: CompactableMessage[] } {
  const { older, tail } = splitOversizedTail(nonSystem, options.contextWindow);
  const minSummaryReserve = Math.min(1_024, Math.max(256, Math.floor(bodyBudget * 0.25)));
  // Reserve both the minimum summary budget AND any assistant bridge turn so `tail` never
  // has to be silently dropped after summarization.
  const maxTailBudget = Math.max(0, bodyBudget - minSummaryReserve - COMPACTION_BRIDGE_RESERVE_TOKENS);
  if (!tail.some(isQuestion)) {
    const all = groupAtomicUnits(nonSystem);
    const question = wholeLastReply(all, options, maxTailBudget);
    if (question !== undefined) return { older: withoutFillers(all.slice(0, question).flat()), tail: all.slice(question).flat() };
  }
  if (estimateConversationTokens(tail) <= maxTailBudget) return { older: withoutFillers(older), tail };

  const units = groupAtomicUnits(tail);
  // What the model cannot do without stays, however long it is.
  const needed = firstNeeded(units);
  let start = 0;
  const skipOrphans = (): void => {
    while (start < needed && units[start]?.[0]?.role === 'tool') start += 1;
  };
  while (start < needed && estimateConversationTokens(units.slice(start).flat()) > maxTailBudget) {
    start += 1;
    skipOrphans();
  }
  // Keep the retained tail starting on a user turn when one exists so assistant replies are never stranded.
  while (start < needed && !canBeFirst(units[start]?.[0]) && units.slice(start, needed + 1).some((u) => canBeFirst(u[0]))) {
    start += 1;
    skipOrphans();
  }
  return { older: withoutFillers([...older, ...units.slice(0, start).flat()]), tail: units.slice(start).flat() };
}

/** The beginning of a summary: that it is one, and what the user wrote in the messages it stands for. */
function summaryHead(older: readonly CompactableMessage[], modelWindow: number, availableTokens: number): string[] {
  const written = userMessagesSection(older, Math.min(userMessagesLimit(modelWindow), Math.floor(availableTokens / 2)));
  return [COMPACTION_HANDOFF_HEADER, ...(written ? [written] : [])];
}

/** The part of a summary with what the ones before it said. */
const EARLIER_SUMMARY = '## Earlier Summary';
const TOO_LONG_NOTE = '[The messages before this one are left out: they were too long for the model.]';
/** The parts that the next summary writes anew with what is in them, and those that only say that something is missing. */
const WRITTEN_ANEW = /^(?:## (?:Tracked Files|Session Lineage)\n|Dropped \d+ older message\(s\) to fit [^\n]*\s*$|\[The messages before this one are left out: [^\n]*\s*$)/;

/** What the summaries among these messages say, the oldest first: what was said before them stands only there. */
function earlierSummaries(older: readonly CompactableMessage[]): string {
  return older
    .filter(isSummary)
    .flatMap((m) => stripReinjectedInstructions(withoutUserMessages(m)).split(/\n(?=## )/))
    .filter((part) => !WRITTEN_ANEW.test(part))
    .map((part) => part.replace(`${EARLIER_SUMMARY}\n`, '').replace(/^## /, '### ').trim())
    .join('\n\n');
}

/** The same as a part of its own, for the ways that write no other summary. */
function earlierSection(older: readonly CompactableMessage[], maxTokens: number): string[] {
  const earlier = clipHeadTail(earlierSummaries(older), maxTokens * 4);
  return earlier ? [`${EARLIER_SUMMARY}\n${earlier}`] : [];
}

function formatBoundedReinjectedSection(
  reinjectedInstructions: string | undefined,
  bodyBudgetCharsCap: number,
): string | undefined {
  const trimmed = reinjectedInstructions?.trim();
  if (!trimmed) return undefined;
  const maxReinjectedChars = Math.max(200, Math.min(4_000, Math.floor(bodyBudgetCharsCap * 0.25)));
  return wrapReinjectedInstructions(clipHeadTail(trimmed, maxReinjectedChars));
}

function formatBoundedTrackedFilesSection(
  messages: readonly CompactableMessage[],
  options: Pick<StructuredCompactionOptions, 'trackedModifiedFiles' | 'trackedReadFiles'>,
  bodyBudgetCharsCap: number,
): string | undefined {
  const cumulative = extractCumulativeTrackedFiles(
    messages,
    options.trackedModifiedFiles,
    options.trackedReadFiles,
  );
  const maxTrackedFilesChars = Math.max(200, Math.min(2_400, Math.floor(bodyBudgetCharsCap * 0.25)));
  const { modified, read, moreModified, moreRead } = cumulative;
  const fileLines: string[] = [];
  // What was changed counts more than what was only read, which gets the room that is left.
  const modifiedLine = modified.length + moreModified > 0 ? `Modified: ${listFiles(modified, moreModified, maxTrackedFilesChars)}` : '';
  if (modifiedLine) fileLines.push(modifiedLine);
  if (read.length + moreRead > 0) fileLines.push(`Read: ${listFiles(read, moreRead, Math.max(100, maxTrackedFilesChars - modifiedLine.length))}`);
  return fileLines.length === 0 ? undefined : `## Tracked Files\n${fileLines.join('\n')}`;
}

export async function compactStructured(
  messages: readonly CompactableMessage[],
  options: StructuredCompactionOptions,
): Promise<{ readonly messages: CompactableMessage[]; readonly sectionsIncluded: readonly string[]; readonly summary: string }> {
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const systemTokens = estimateConversationTokens(system);
  const bodyBudget = Math.max(256, options.contextWindow - systemTokens);
  const { older, tail } = partitionForCompaction(nonSystem, options, bodyBudget);
  if (older.length === 0) {
    throw new NothingToCompactError('No older turns available to compact');
  }

  const budgets = compactionConfigForWindow(options.contextWindow);
  const olderStructuredChars = older.reduce((sum, m) => {
    let c = m.content.length;
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        c += tc.name.length + tc.arguments.length + 16;
      }
    }
    if (m.images) {
      c += m.images.length * 4_000;
    }
    if (m.attachments) {
      for (const rawAtt of m.attachments) {
        if (typeof rawAtt === 'object' && rawAtt !== null) {
          const att = rawAtt as { dataBase64?: unknown; storedAs?: unknown; name?: unknown; path?: unknown };
          if (typeof att.storedAs === 'string') {
            c += 8_000;
          } else if (typeof att.dataBase64 === 'string' && att.dataBase64.length > 0) {
            c += Math.min(8_000, Math.max(1_600, Math.ceil(att.dataBase64.length / 4)));
          } else {
            const nameLen = typeof att.name === 'string' ? att.name.length : 0;
            const pathLen = typeof att.path === 'string' ? att.path.length : 0;
            c += nameLen + pathLen + 32;
          }
        } else {
          c += 64;
        }
      }
    }
    return sum + c;
  }, 0);
  const tailTokens = estimateConversationTokens(tail);
  const bridgeReserve = tail[0]?.role === 'user' ? COMPACTION_BRIDGE_RESERVE_TOKENS : 0;
  const availableSummaryTokens = Math.max(128, bodyBudget - tailTokens - bridgeReserve);
  const bodyBudgetCharsCap = Math.max(400, Math.min(bodyBudget * 3, availableSummaryTokens * 3));
  const summaryBudgetCapChars = Math.min(Math.floor(olderStructuredChars * 0.45), bodyBudgetCharsCap);
  const head = summaryHead(older, options.modelWindow ?? options.contextWindow, availableSummaryTokens);
  const sections: string[] = [];
  const included: string[] = ['handoff-header', ...(head.length > 1 ? ['user-messages'] : [])];

  const reinjectedSection = formatBoundedReinjectedSection(options.reinjectedInstructions, bodyBudgetCharsCap);
  if (reinjectedSection) {
    sections.push(reinjectedSection);
    included.push('reinjected-instructions');
  }

  const firstUser = older.find((m) => m.role === 'user' && !isSummary(m) && m.written !== '');
  if (firstUser) {
    sections.push(`## Current Task\n${clipHeadTail(stripReinjectedInstructions(firstUser.written ?? firstUser.content), Math.min(400, Math.floor(summaryBudgetCapChars * 0.25)))}`);
    included.push('current-task');
  }

  // Select substantive conversation turns (optionally via System One battery within 24-call cap)
  const said = older.flatMap(teller(nonSystem, older));
  const convCandidates = said.filter((m) => m.role !== 'tool' && m.role !== 'earlier summary');
  const convLines: string[] = [];
  let convChars = 0;
  const maxConvChars = Math.min(budgets.recentConversationBudget * 4, Math.floor(summaryBudgetCapChars * 0.5));
  let callsUsed = 0;

  const recentConvCandidates = convCandidates.slice(-24);
  for (let i = recentConvCandidates.length - 1; i >= 0; i -= 1) {
    const m = recentConvCandidates[i]!;
    const clean = stripReinjectedInstructions(m.content).trim();
    if (!clean) continue;
    let keep = true;
    if (options.judgmentPort && callsUsed < 12 && clean.length < 4_000) {
      throwIfCompactionAborted(options.signal);
      callsUsed += 1;
      try {
        const res = await COMPACTION_CONVERSATION_SUBSTANCE_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        throwIfCompactionAborted(options.signal);
        if (res.readings.selected.verdict === 'no') keep = false;
      } catch (err) {
        if (isCompactionAbortError(err, options.signal)) throw err;
        // Keep mechanically on judgment failure
      }
    }
    if (!keep) continue;
    const entry = `- [${m.role}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 240)}`;
    if (convChars + entry.length > maxConvChars) {
      if (convLines.length === 0) {
        convLines.push(clipHeadTail(entry, Math.max(80, maxConvChars)));
        convChars += convLines[0]!.length;
      }
      break;
    }
    convLines.push(entry);
    convChars += entry.length;
  }
  convLines.reverse();
  if (convLines.length > 0) {
    sections.push(`## Recent Conversation\n${convLines.join('\n')}`);
    included.push('recent-conversation');
  }

  // Tool results section
  const toolCandidates = said.filter((m) => m.role === 'tool');
  const toolLines: string[] = [];
  let toolChars = 0;
  const maxToolChars = Math.min(budgets.toolResultsBudget * 4, Math.floor(summaryBudgetCapChars * 0.25));
  for (const m of toolCandidates.slice(-16).reverse()) {
    const clean = m.content.trim();
    if (!clean) continue;
    let keep = true;
    if (options.judgmentPort && callsUsed < 24 && clean.length < 4_000) {
      throwIfCompactionAborted(options.signal);
      callsUsed += 1;
      try {
        const res = await COMPACTION_TOOL_RELEVANCE_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        throwIfCompactionAborted(options.signal);
        if (res.readings.selected.verdict === 'no') keep = false;
      } catch (err) {
        if (isCompactionAbortError(err, options.signal)) throw err;
        // Keep mechanically
      }
    }
    if (!keep) continue;
    const entry = `- [${m.toolName ?? 'tool'}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 320)}`;
    if (toolChars + entry.length > maxToolChars) break;
    toolLines.push(entry);
    toolChars += entry.length;
  }
  toolLines.reverse();
  if (toolLines.length > 0) {
    sections.push(`## Key Tool Results\n${toolLines.join('\n')}`);
    included.push('tool-results');
  }

  // Resolved-problem evidence & dependency batteries (wired when judgmentPort is active)
  if (options.judgmentPort && callsUsed < 24) {
    const resolvedLines: string[] = [];
    let resolvedChars = 0;
    const maxResolvedChars = Math.min(budgets.resolvedProblemsBudget * 4, Math.floor(summaryBudgetCapChars * 0.15));
    const problemCandidates = said.filter(
      (m) => (m.role === 'assistant' || m.role === 'tool') && /\b(?:fix(?:ed)?|resolv(?:ed)?|root cause|error|bug|fail(?:ed)?)\b/i.test(m.content),
    );
    for (const m of problemCandidates.slice(-6).reverse()) {
      if (callsUsed >= 24) break;
      const clean = stripReinjectedInstructions(m.content).trim();
      if (!clean || clean.length >= 4_000) continue;
      throwIfCompactionAborted(options.signal);
      callsUsed += 1;
      try {
        const res = await COMPACTION_RESOLVED_PROBLEM_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        throwIfCompactionAborted(options.signal);
        if (res.readings.selected.verdict === 'yes') {
          const entry = `- ${clipHeadTail(clean.replace(/\s+/g, ' '), 200)}`;
          if (resolvedChars + entry.length <= maxResolvedChars) {
            resolvedLines.push(entry);
            resolvedChars += entry.length;
          }
        }
      } catch (err) {
        if (isCompactionAbortError(err, options.signal)) throw err;
        // Skip on judgment unavailability
      }
    }
    resolvedLines.reverse();
    if (resolvedLines.length > 0) {
      sections.push(`## Resolved Problems\n${resolvedLines.join('\n')}`);
      included.push('resolved-problems');
    }

    const depLines: string[] = [];
    let depChars = 0;
    const maxDepChars = Math.min(budgets.olderAgentSummaryBudget * 4, Math.floor(summaryBudgetCapChars * 0.15));
    const depCandidates = convCandidates.filter(
      (m) => /\b(?:actually|instead|scratch|alias|rename|correction|never|must|do not)\b/i.test(m.content),
    );
    for (const m of depCandidates.slice(-6).reverse()) {
      if (callsUsed >= 24) break;
      const clean = stripReinjectedInstructions(m.content).trim();
      if (!clean || clean.length >= 4_000) continue;
      throwIfCompactionAborted(options.signal);
      callsUsed += 1;
      try {
        const res = await COMPACTION_EVIDENCE_DEPENDENCY_BATTERY.run(
          options.judgmentPort,
          { candidate: clean },
          { ...(options.signal ? { signal: options.signal } : {}) },
        );
        throwIfCompactionAborted(options.signal);
        if (res.readings.selected.verdict === 'yes') {
          const entry = `- [${m.role}] ${clipHeadTail(clean.replace(/\s+/g, ' '), 200)}`;
          if (depChars + entry.length <= maxDepChars) {
            depLines.push(entry);
            depChars += entry.length;
          }
        }
      } catch (err) {
        if (isCompactionAbortError(err, options.signal)) throw err;
        // Skip on judgment unavailability
      }
    }
    depLines.reverse();
    if (depLines.length > 0) {
      sections.push(`## Evidence Dependencies\n${depLines.join('\n')}`);
      included.push('evidence-dependencies');
    }
  }

  const trackedSection = formatBoundedTrackedFilesSection(messages, options, bodyBudgetCharsCap);
  if (trackedSection) {
    sections.push(trackedSection);
    included.push('tracked-files');
  }

  if (options.lineageEntries && options.lineageEntries.length > 0) {
    sections.push(`## Session Lineage\n${options.lineageEntries.slice(-8).join(' -> ')}`);
    included.push('session-lineage');
  }

  // An earlier summary gets the room the other parts leave, so that the conversation gets shorter each time.
  const earlierChars = Math.max(summaryBudgetCapChars * 0.5, olderStructuredChars * 0.6 - sections.join('\n\n').length);
  const earlier = clipHeadTail(earlierSummaries(older), Math.floor(Math.min(budgets.recentConversationBudget * 4, earlierChars)));
  if (earlier) {
    sections.splice(reinjectedSection ? 1 : 0, 0, `${EARLIER_SUMMARY}\n${earlier}`);
    included.push('earlier-summary');
  }

  // Fit the structured summary into the budget remaining after `tail` so unsummarized recent
  // `tail` messages are NEVER silently dropped.
  const summary = fitSummaryTextToTokenBudget(head.join('\n\n'), sections.join('\n\n'), tail, bodyBudget);
  const summaryMsgs: CompactableMessage[] = [{ role: 'user', content: summary }];
  const combinedNonSystem = assembleSummaryAndTail(summaryMsgs, tail);

  return {
    messages: [...system, ...combinedNonSystem],
    sectionsIncluded: included,
    summary,
  };
}

/**
 * Without a summary, when there is nothing to summarise or a summary is not enough: only what the model cannot do
 * without stays, and what the user wrote before. The newest message stays whole, the rest is shortened to `target`.
 */
function cutToFit(
  messages: readonly CompactableMessage[],
  target: number,
  takes: number,
  modelWindow: number,
): { readonly messages: CompactableMessage[]; readonly summary: string } {
  const sys = messages.filter((m) => m.role === 'system');
  const nonSys = messages.filter((m) => m.role !== 'system');
  const sysTokens = estimateConversationTokens(sys);
  const tokensBefore = estimateConversationTokens(messages);
  const units = groupAtomicUnits(nonSys).filter((u) => u[0]?.role !== 'tool');
  const needed = firstNeeded(units);
  const from = needed < units.length ? needed : Math.max(0, units.length - 2);
  const older = units.slice(0, from).flat();
  const whole = new Set(units.slice(needed).flat().filter((m) => m.role === 'user' && m.written !== ''));
  const wholeTokens = estimateConversationTokens([...whole]);
  if (whole.size > 0 && sysTokens + wholeTokens > takes) {
    throw new NothingToCompactError('The newest message alone is more than the model takes');
  }
  const goal = whole.size > 0 ? Math.min(takes, target + wholeTokens) : target;
  const body = Math.max(512, goal - sysTokens);

  let kept = units.slice(from).flat();
  const anchor: string[] = [];
  if (older.length > 0) {
    anchor.push(
      ...summaryHead(older, modelWindow, Math.floor(body / 2)),
      TOO_LONG_NOTE,
      ...earlierSection(older, Math.min(userMessagesLimit(modelWindow), Math.floor(body / 4))),
    );
  } else if (kept.length === 0) {
    anchor.push(COMPACTION_HANDOFF_HEADER, clipHeadTail(nonSys.at(-1)?.content.trim() ?? '', 512) || '[Recovered after emergency context truncation]');
  } else if (kept[0]?.role !== 'user') {
    anchor.push('[Continued after emergency context truncation]');
  }
  const start: CompactableMessage[] = anchor.length > 0 ? [{ role: 'user', content: anchor.join('\n\n') }] : [];
  const build = (tail: readonly CompactableMessage[]): CompactableMessage[] => [...sys, ...assembleSummaryAndTail(start, tail)];
  const isTooMuch = (): boolean => {
    const tokens = estimateConversationTokens(build(kept));
    return tokens >= tokensBefore || tokens > goal;
  };
  const change = (how: (m: CompactableMessage) => CompactableMessage): void => {
    kept = kept.map((m) => (whole.has(m) ? m : how(m)));
  };

  kept = shortenResults(kept, body - estimateConversationTokens(start) - COMPACTION_BRIDGE_RESERVE_TOKENS);
  const uncut = kept;
  let longest = Math.max(0, ...kept.map((m) => m.content.length));
  while (isTooMuch() && longest > 64) {
    longest = Math.max(64, Math.floor(longest / 2));
    kept = uncut;
    change((m) => ({ ...m, content: clipHeadTail(m.content, longest) }));
  }
  if (isTooMuch()) {
    change((m) => {
      if (!m.images?.length && !m.attachments?.length) return m;
      const { images: _images, attachments: _attachments, ...rest } = m;
      return { ...rest, content: rest.content ? `${rest.content}\n[media omitted]` : '[media omitted]' };
    });
  }
  if (isTooMuch()) {
    change((m) => {
      const thinking: unknown = Reflect.get(m, 'thinkingBlocks');
      if (!Array.isArray(thinking) || thinking.length === 0) return m;
      const clone: CompactableMessage = { ...m };
      Reflect.deleteProperty(clone, 'thinkingBlocks');
      return clone;
    });
  }
  if (isTooMuch()) {
    // Keep valid JSON objects
    change((m) => (m.toolCalls?.length
      ? { ...m, toolCalls: m.toolCalls.map((tc) => (tc.arguments.length > 64 ? { ...tc, arguments: '{}' } : tc)) }
      : m));
  }
  let result = build(kept);
  if (hasOrphanToolResult(result) || hasOrphanToolUse(result)) {
    // Strip any broken tool pairings while keeping surviving text
    result = repairTranscriptToolPairings(result);
    if (!result.some((m) => m.role !== 'system')) {
      result = [...sys, { role: 'user', content: `${COMPACTION_HANDOFF_HEADER}\n\n[Recovered after emergency context truncation]` }];
    }
  }
  return {
    messages: result,
    summary: older.length > 0 ? anchor.join('\n\n') : `${COMPACTION_HANDOFF_HEADER}\n\n[Reactive emergency truncation applied due to context window limit]`,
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
  'What the user wrote is kept word for word beside your document, only long texts are shortened there: do not repeat it, except for what matters in long texts.',
].join('\n');

/** How much of a message the model never read goes into the request for a summary. */
const MAX_UNREAD_CHARS = 4_000;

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
  const systemTokens = estimateConversationTokens(system);
  const bodyBudget = Math.max(256, options.contextWindow - systemTokens);
  const { older, tail } = partitionForCompaction(nonSystem, options, bodyBudget);
  if (older.length === 0) {
    throw new NothingToCompactError('No older turns available to distill');
  }
  if (tail.length > 0 && estimateConversationTokens(older) < MIN_DISTILLED_TOKENS) {
    throw new NothingToCompactError('The older messages are as short as a summary of them');
  }

  const { readWindow } = options;
  const canRead = readWindow ?? options.contextWindow;
  const reserved = Math.min(DISTILLER_RESERVED_TOKENS, Math.floor(canRead / 2));
  const maxTranscriptChars = Math.max(4_000, (canRead - reserved) * 4);
  const units = groupAtomicUnits(nonSystem);
  const unread = new Set(units.slice(firstUnread(units)).flat());
  const told = teller(nonSystem, older);
  const earlierSummaries: string[] = [];
  const formattedLines: string[] = [];
  for (const m of older) {
    for (const one of told(m)) {
      const isEarlierSummary = one.role === 'earlier summary';
      const text = stripReinjectedInstructions(isEarlierSummary ? withoutUserMessages(m) : one.content);
      // One that was too long to be read is not read by the way of its summary either.
      const line = toldLine({ ...one, content: unread.has(m) ? clipHeadTail(text, MAX_UNREAD_CHARS) : text }, 300);
      (isEarlierSummary ? earlierSummaries : formattedLines).push(line);
    }
  }
  // All that is left of what came before it is in there, so it stays when lines have to go.
  const earlier = clipHeadTail(earlierSummaries.join('\n'), Math.floor(maxTranscriptChars / 2));
  const roomForLines = maxTranscriptChars - earlier.length - 1;

  // Drop oldest lines first to fit the room; clip oversized final line so transcript is never empty
  let lines = '';
  for (let i = formattedLines.length - 1; i >= 0; i -= 1) {
    const candidate = formattedLines[i]!;
    if (lines.length + candidate.length + (lines ? 1 : 0) > roomForLines) {
      if (!lines) {
        lines = clipHeadTail(candidate, roomForLines);
      }
      break;
    }
    lines = lines ? `${candidate}\n${lines}` : candidate;
  }
  const transcript = [earlier, lines].filter(Boolean).join('\n');
  const tailTokens = estimateConversationTokens(tail);
  const bridgeReserve = tail[0]?.role === 'user' ? COMPACTION_BRIDGE_RESERVE_TOKENS : 0;
  const availableSummaryTokens = Math.max(128, bodyBudget - tailTokens - bridgeReserve);
  const parts = summaryHead(older, options.modelWindow ?? options.contextWindow, availableSummaryTokens);
  const longest = Math.max(0, availableSummaryTokens - estimateTextTokens(parts.join('\n\n'))) * 4;

  try {
    const distilledRaw = (await options.callDistiller({
      systemPrompt: readWindow === undefined ? DISTILLER_SYSTEM_PROMPT : `${DISTILLER_SYSTEM_PROMPT}\nThe whole document may have at most ${longest} characters.`,
      transcript,
      noCacheWrite: true,
      signal: options.signal,
    })).trim();

    const hasAllHeadings = MANDATORY_DISTILLER_HEADINGS.every((h) => distilledRaw.includes(h));
    if (!distilledRaw || !hasAllHeadings) {
      throw new DistillerUnavailableError('Distiller output missed mandatory sections');
    }

    const bodyBudgetCharsCap = Math.max(400, Math.min(bodyBudget * 3, availableSummaryTokens * 3));
    const sectionsIncluded = ['handoff-header', ...(parts.length > 1 ? ['user-messages'] : []), 'distiller'];
    const reinjectedSection = formatBoundedReinjectedSection(options.reinjectedInstructions, bodyBudgetCharsCap);
    if (reinjectedSection) {
      parts.push(reinjectedSection);
      sectionsIncluded.push('reinjected-instructions');
    }
    parts.push(distilledRaw);
    const trackedSection = formatBoundedTrackedFilesSection(messages, options, bodyBudgetCharsCap);
    if (trackedSection) {
      parts.push(trackedSection);
      sectionsIncluded.push('tracked-files');
    }
    if (options.lineageEntries && options.lineageEntries.length > 0) {
      parts.push(`## Session Lineage\n${options.lineageEntries.slice(-8).join(' -> ')}`);
      sectionsIncluded.push('session-lineage');
    }
    const summary = parts.join('\n\n');
    const summaryMsgs: CompactableMessage[] = [{ role: 'user', content: summary }];
    // Never silently delete unsummarized `tail` messages to make an oversized distiller output fit:
    // if `summary + tail` exceeds `bodyBudget`, reject this distiller output and fall back to
    // `compactStructured`, which bounds its summary against `bodyBudget - tailTokens`.
    const combinedNonSystem = assembleSummaryAndTail(summaryMsgs, tail);
    const candidateMsgs = [...system, ...combinedNonSystem];
    const tokensBefore = estimateConversationTokens(messages);
    const tokensAfter = estimateConversationTokens(candidateMsgs);
    if (tokensAfter >= tokensBefore || estimateConversationTokens(combinedNonSystem) > bodyBudget) {
      throw new DistillerUnavailableError('Distiller output exceeded target context budget');
    }
    return {
      messages: candidateMsgs,
      sectionsIncluded,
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
// 7. What Is Said About a Summary
// ---------------------------------------------------------------------------

/** A summary the conversation was made shorter with. Whoever stores the conversation keeps what it takes to undo it. */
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

/** What the apps say about the summary of these messages. */
export function describeSummary(
  about: Omit<CompactionSnapshot, 'snapshotId' | 'messagesBefore' | 'lineage'>,
  before: readonly CompactableMessage[],
  entries: readonly string[] = [],
): CompactionSnapshot {
  const first = before.find((m) => m.role === 'user');
  return {
    ...about,
    snapshotId: generateCompactionSnapshotId(about.timestamp),
    messagesBefore: messageCount(before),
    lineage: { originalTask: first ? firstChars(sentParts(first.content).text, 200) : null, entries },
  };
}

// ---------------------------------------------------------------------------
// 8. CompactionManager (Serialized State Machine + Lineage)
// ---------------------------------------------------------------------------

export interface CompactionManagerOptions {
  readonly sessionId: string;
  readonly contextWindow: number | (() => number);
  /** How much the model can read, when the user said how much may stay and `contextWindow` is that. */
  readonly readWindow?: number | undefined;
  readonly thresholdFraction?: number | undefined;
  readonly onEvent?: ((event: CompactionLifecycleEvent) => void) | undefined;
}

export interface CompactionRunOutcome {
  readonly messages: CompactableMessage[];
  readonly strategy: CompactionStrategy;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly commit: BoundaryCommit | null;
  readonly snapshot: CompactionSnapshot;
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
  private readonly _contextEdits: ContextEditEntry[] = [];
  private _eventSeq = 0;
  private _cachedUsage: { readonly inputTokens: number; readonly seq: number; readonly messageCount?: number | undefined } | null = null;
  private _lastMutationSeq = 0;
  private _lastInvalidationReason: 'context_edit' | 'compaction' | 'rollback' | undefined;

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

  /** Monotonic sequence counter of the last context mutation (`context_edit`, `compaction`, `rollback`). */
  getMutationSeq(): number {
    return this._lastMutationSeq;
  }

  /** Record a provider-reported input token count for the current transcript view. */
  recordReportedUsage(inputTokens: number, messageCount?: number, expectedMutationSeq?: number): void {
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) return;
    if (expectedMutationSeq !== undefined && this._lastMutationSeq !== expectedMutationSeq) {
      // Context was mutated (edit/compaction/rollback) while this provider request was in flight;
      // do not reinstate stale pre-mutation token counts as authoritative.
      return;
    }
    this._eventSeq += 1;
    this._cachedUsage = {
      inputTokens,
      seq: this._eventSeq,
      ...(messageCount !== undefined ? { messageCount } : {}),
    };
    this._lastInvalidationReason = undefined;
  }

  /**
   * Append a non-destructive `context_edit` marker and invalidate any prior cached
   * provider token usage so subsequent token checks fall back to recomputed estimates.
   */
  recordContextEdit(input: ContextEditInput): ContextEditEntry {
    this._eventSeq += 1;
    const entry = createContextEdit({ ...input, sequence: this._eventSeq });
    this._contextEdits.push(entry);
    this._lastMutationSeq = this._eventSeq;
    this._lastInvalidationReason = 'context_edit';
    return entry;
  }

  removeContextEdit(editId: string): void {
    const at = this._contextEdits.findIndex((edit) => edit.editId === editId);
    if (at < 0) return;
    this._contextEdits.splice(at, 1);
    this.invalidateCachedUsage('context_edit');
  }

  getContextEdits(): readonly ContextEditEntry[] {
    return [...this._contextEdits];
  }

  clearContextEdits(): void {
    if (this._contextEdits.length === 0) return;
    this._contextEdits.length = 0;
    this.invalidateCachedUsage('context_edit');
  }

  /**
   * Restore a previously captured set of `context_edit` markers (e.g. on folded-compaction turn rollback),
   * preserving any concurrently added edits that were not part of the snapshot.
   */
  restoreContextEdits(edits: readonly ContextEditEntry[]): void {
    if (edits.length === 0) return;
    const existing = [...this._contextEdits];
    const restoredIds = new Set(edits.map((e) => e.editId));
    const merged: ContextEditEntry[] = [...edits];
    for (const entry of existing) {
      if (!restoredIds.has(entry.editId)) {
        merged.push(entry);
      }
    }
    this._contextEdits.length = 0;
    this._contextEdits.push(...merged);
    this.invalidateCachedUsage('context_edit');
  }

  /** Project stored messages through active append-only `context_edit` markers without mutating `messages`. */
  projectMessages<T extends CompactableMessage>(messages: readonly T[]): T[] {
    return applyContextEdits(messages, this._contextEdits);
  }

  /** Explicitly invalidate any cached provider token usage after a context mutation. */
  invalidateCachedUsage(reason: 'context_edit' | 'compaction' | 'rollback'): void {
    this._eventSeq += 1;
    this._lastMutationSeq = this._eventSeq;
    this._lastInvalidationReason = reason;
  }

  /** True iff a reported usage count is cached and no context_edit/compaction/rollback occurred after it. */
  hasValidCachedUsage(): boolean {
    return this._cachedUsage !== null && this._cachedUsage.seq > this._lastMutationSeq;
  }

  /**
   * Return the authoritative effective token count for `messages`: uses cached provider-reported
   * usage only if no `context_edit`, `compaction`, or `rollback` occurred after the usage report,
   * otherwise cleanly falls back to recomputed token estimates over the projected view.
   */
  getEffectiveTokens(
    messages: readonly CompactableMessage[],
    options?: { readonly applyEdits?: boolean | undefined },
  ): EffectiveTokenCountResult {
    const projected = options?.applyEdits === false || this._contextEdits.length === 0
      ? messages
      : applyContextEdits(messages, this._contextEdits);

    if (this._cachedUsage !== null && this._cachedUsage.seq > this._lastMutationSeq) {
      const recordedCount = this._cachedUsage.messageCount;
      if (recordedCount === undefined || projected.length === recordedCount) {
        return { tokens: this._cachedUsage.inputTokens, source: 'reported' };
      }
      if (projected.length > recordedCount) {
        const deltaTokens = estimateConversationTokens(projected.slice(recordedCount));
        return { tokens: this._cachedUsage.inputTokens + deltaTokens, source: 'reported' };
      }
      // Transcript shrank relative to the usage report -> invalidate and recompute
      this.invalidateCachedUsage('rollback');
    }

    return {
      tokens: estimateConversationTokens(projected),
      source: 'estimated',
      ...(this._cachedUsage !== null && this._lastInvalidationReason
        ? { invalidatedBy: this._lastInvalidationReason }
        : {}),
    };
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
    this._contextEdits.length = 0;
    this._cachedUsage = null;
    this._lastInvalidationReason = undefined;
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
    /** The most the conversation may take after a refusal, where that is less than the model's window. */
    readonly maxTokens?: number | undefined;
    readonly beforeCommit?: ((compacted: CompactableMessage[]) => Promise<void>) | undefined;
  }): Promise<CompactionRunOutcome> {
    if (this._disposed) {
      throw new Error('CompactionManager is disposed');
    }

    const execute = async (): Promise<CompactionRunOutcome> => {
      if (this._disposed) throw new Error('CompactionManager is disposed');
      const contextWindow = this.getContextWindow();
      const snapshotEdits = [...this._contextEdits];
      const appliedEdits = new Set(snapshotEdits);
      const workingMessages = snapshotEdits.length > 0
        ? applyContextEdits(input.messages, snapshotEdits)
        : input.messages;
      const tokensBefore = estimateConversationTokens(workingMessages);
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
            throw (effectiveSignal.reason instanceof Error && effectiveSignal.reason.name === 'AbortError'
              ? effectiveSignal.reason
              : Object.assign(new Error('Compaction aborted or disposed'), { name: 'AbortError' }));
          }
        };
        assertStillActive();

        let compactedMsgs: CompactableMessage[];
        let summary: string;
        let usedDistiller = false;
        /** With all that the model has room for. */
        const whole: StructuredCompactionOptions = {
          contextWindow,
          readWindow: this.options.readWindow,
          reinjectedInstructions: input.reinjectedInstructions,
          trackedModifiedFiles: input.trackedModifiedFiles,
          trackedReadFiles: input.trackedReadFiles,
          lineageEntries: this._lastCommit?.lineage,
          judgmentPort: input.judgmentPort,
          signal: effectiveSignal,
          isByHand: input.trigger === 'manual',
        };

        if (input.strategy === 'microcompact') {
          const res = compactSmallWindow(workingMessages, SMALL_WINDOW_KEEP_RECENT, contextWindow);
          compactedMsgs = res.messages;
          summary = res.summary;
        } else if (input.strategy === 'collapse') {
          const res = await compactStructured(workingMessages, {
            contextWindow: Math.max(4_096, Math.floor(contextWindow * 0.6)),
            modelWindow: contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
          });
          compactedMsgs = res.messages;
          summary = res.summary;
        } else if (input.strategy === 'reactive') {
          const workingSys = workingMessages.filter((m) => m.role === 'system');
          const workingSysTokens = estimateConversationTokens(workingSys);
          const takes = Math.min(contextWindow, input.maxTokens ?? contextWindow);
          const halfWindow = Math.floor(takes * 0.5);
          // Target 50% of the window when immutable system prompts fit below 50%.
          // When systemTokens >= 50% of contextWindow, target an achievable budget above
          // workingSysTokens (half of remaining non-system headroom, bounded to at least 1,024
          // when room permits and 512 otherwise) so valid structured summaries are NOT
          // unconditionally discarded and retained messages are NOT crushed to 64 chars.
          let reactiveTargetWindow: number;
          if (workingSysTokens < halfWindow) {
            reactiveTargetWindow = Math.max(2_048, halfWindow);
          } else {
            const remainingNonSys = Math.max(0, takes - workingSysTokens);
            const bodyTarget = remainingNonSys >= 1_024
              ? Math.min(remainingNonSys, Math.max(1_024, Math.floor(remainingNonSys * 0.5)))
              : Math.max(512, remainingNonSys);
            reactiveTargetWindow = workingSysTokens + bodyTarget;
          }
          // More than that where the model has more than that to read.
          const toRead = estimateConversationTokens(neededMessages(workingMessages));
          const structuredWindow = toRead * 2 > reactiveTargetWindow - workingSysTokens
            ? Math.max(reactiveTargetWindow, Math.min(takes, workingSysTokens + toRead + Math.max(1_536, Math.floor(takes * 0.1))))
            : reactiveTargetWindow;
          let structuredMsgs: CompactableMessage[] | null = null;
          let structuredSummary: string | null = null;
          try {
            const res = await compactStructured(workingMessages, {
              contextWindow: structuredWindow,
              modelWindow: contextWindow,
              reinjectedInstructions: input.reinjectedInstructions,
              trackedModifiedFiles: input.trackedModifiedFiles,
              trackedReadFiles: input.trackedReadFiles,
              lineageEntries: this._lastCommit?.lineage,
              judgmentPort: input.judgmentPort,
              signal: effectiveSignal,
            });
            structuredMsgs = res.messages;
            structuredSummary = res.summary;
          } catch (err) {
            if (!(err instanceof NothingToCompactError)) throw err;
          }
          const structuredTokens = structuredMsgs ? estimateConversationTokens(structuredMsgs) : Infinity;
          const hasWorkingNonSystem = workingMessages.some((m) => m.role !== 'system');
          const structuredValid = Boolean(
            structuredMsgs
            && structuredSummary !== null
            && structuredTokens < tokensBefore
            && structuredTokens <= structuredWindow
            && structuredMsgs.length >= 1
            && structuredTokens > 0
            && (!hasWorkingNonSystem || structuredMsgs.some((m) => m.role !== 'system'))
            && !hasOrphanToolResult(structuredMsgs)
            && !hasOrphanToolUse(structuredMsgs),
          );
          if (structuredValid && structuredMsgs && structuredSummary !== null) {
            compactedMsgs = structuredMsgs;
            summary = structuredSummary;
          } else {
            const cut = cutToFit(workingMessages, reactiveTargetWindow, takes, contextWindow);
            compactedMsgs = cut.messages;
            summary = cut.summary;
          }
        } else if (input.preferDistiller && input.callDistiller) {
          const res = await distillConversation(workingMessages, { ...whole, callDistiller: input.callDistiller });
          compactedMsgs = res.messages;
          summary = res.summary;
          usedDistiller = res.usedDistiller;
        } else {
          const res = await compactStructured(workingMessages, whole);
          compactedMsgs = res.messages;
          summary = res.summary;
        }

        assertStillActive();
        let tokensAfter = estimateConversationTokens(compactedMsgs);
        if (tokensAfter >= tokensBefore) {
          throw new NothingToCompactError(`Compaction did not reduce token estimate (${tokensBefore} -> ${tokensAfter})`);
        }

        const hasSourceNonSystem = workingMessages.some((m) => m.role !== 'system');
        const isStructurallyValid = (msgs: readonly CompactableMessage[], toksAfter: number): boolean => {
          if (msgs.length < 1 || toksAfter <= 0) return false;
          if (hasSourceNonSystem && !msgs.some((m) => m.role !== 'system')) return false;
          if (hasOrphanToolResult(msgs) || hasOrphanToolUse(msgs)) return false;
          return true;
        };

        // Hard structural validity applies unconditionally to ALL strategies (including reactive).
        if (!isStructurallyValid(compactedMsgs, tokensAfter)) {
          throw new NothingToCompactError('Compaction produced a structurally invalid transcript');
        }

        let quality = await scoreCompactionQuality({
          sourceMessages: workingMessages,
          compactedMessages: compactedMsgs,
          tokensBefore,
          tokensAfter,
          judgmentPort: input.judgmentPort,
          signal: effectiveSignal,
        });
        assertStillActive();

        // If distilled summary failed quality floor (non-reactive), fall back to structured compaction and re-score
        if (quality.isLowQuality && input.strategy !== 'reactive' && usedDistiller) {
          const fallback = await compactStructured(workingMessages, whole);
          assertStillActive();
          const fallbackTokensAfter = estimateConversationTokens(fallback.messages);
          if (fallbackTokensAfter < tokensBefore && isStructurallyValid(fallback.messages, fallbackTokensAfter)) {
            const fallbackQuality = await scoreCompactionQuality({
              sourceMessages: workingMessages,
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

        // Re-verify hard structural validity unconditionally before beforeCommit
        if (!isStructurallyValid(compactedMsgs, tokensAfter)) {
          throw new NothingToCompactError('Compaction produced a structurally invalid transcript');
        }

        // Reactive recovery must proceed even under heavy compression pressure; non-reactive guards semantic quality floor
        if (quality.isLowQuality && input.strategy !== 'reactive') {
          throw new CompactionQualityError(quality.score);
        }

        assertStillActive();
        if (input.beforeCommit) {
          await input.beforeCommit(compactedMsgs);
          assertStillActive();
        }
        const snapshot = describeSummary({
          sessionId: this.options.sessionId,
          timestamp: Date.now(),
          trigger: input.trigger === 'manual' ? 'manual' : 'auto',
          strategy: input.strategy,
          messagesAfter: messageCount(compactedMsgs),
          tokensBeforeEstimate: tokensBefore,
          tokensAfterEstimate: tokensAfter,
        }, input.messages, this._lastCommit?.lineage);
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
          // Remove every edit folded into this compaction run AND any concurrently added
          // positional (`targetIndex`) edit whose indices were invalidated by transcript
          // replacement. Only preserve concurrently added message-ID-targeted edits whose
          // target message ID still exists in `compactedMsgs`.
          if (this._contextEdits.length > 0) {
            const survivingIds = new Set<string>();
            for (const m of compactedMsgs) {
              if (m.role === 'system') continue;
              if (m.id) survivingIds.add(m.id);
              if (m.turnMessageId) survivingIds.add(m.turnMessageId);
            }
            let writeIdx = 0;
            for (let i = 0; i < this._contextEdits.length; i += 1) {
              const entry = this._contextEdits[i]!;
              if (
                !appliedEdits.has(entry)
                && entry.targetMessageId !== undefined
                && survivingIds.has(entry.targetMessageId)
              ) {
                this._contextEdits[writeIdx] = entry;
                writeIdx += 1;
              }
            }
            this._contextEdits.length = writeIdx;
          }
          this.invalidateCachedUsage('compaction');
          this.emit({ type: 'COMPACTION_BOUNDARY_COMMIT', sessionId: this.options.sessionId, commit });
        } else {
          this.invalidateCachedUsage('compaction');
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
          snapshot,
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
