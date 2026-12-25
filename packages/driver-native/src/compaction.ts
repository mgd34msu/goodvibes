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
import { registerDecisionBatteries } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';

function isTextLikeMime(mime: unknown): boolean {
  if (typeof mime !== 'string') return false;
  const baseMime = (mime.split(';', 1)[0] ?? '').trim().toLowerCase();
  return (
    baseMime.startsWith('text/')
    || baseMime === 'application/json'
    || baseMime === 'application/xml'
    || baseMime === 'application/javascript'
    || baseMime === 'application/typescript'
    || baseMime === 'application/x-yaml'
    || baseMime === 'application/yaml'
    || baseMime === 'image/svg+xml'
    || baseMime.endsWith('+json')
    || baseMime.endsWith('+xml')
  );
}

function redactSnapshotMediaEntry(
  entry: unknown,
  extraSecrets: readonly string[] | undefined,
  redactInlineTextBase64: boolean,
): unknown {
  if (typeof entry === 'string') {
    return redactLocalText(entry, extraSecrets);
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return entry;
  }
  const rec = { ...(entry as Record<string, unknown>) };
  for (const field of ['path', 'name', 'filename', 'label', 'url', 'uri', 'text', 'summary', 'description'] as const) {
    if (typeof rec[field] === 'string') {
      rec[field] = redactLocalText(rec[field], extraSecrets);
    }
  }
  if (redactInlineTextBase64 && typeof rec['dataBase64'] === 'string' && rec['dataBase64'].length > 0) {
    const rawMediaType = typeof rec['mediaType'] === 'string' && rec['mediaType'].trim().length > 0 ? rec['mediaType'] : undefined;
    const rawMimeType = typeof rec['mimeType'] === 'string' && rec['mimeType'].trim().length > 0 ? rec['mimeType'] : undefined;
    const mime = rawMediaType ?? rawMimeType;
    if (isTextLikeMime(mime) || mime === undefined) {
      try {
        const decoded = Buffer.from(rec['dataBase64'], 'base64').toString('utf8');
        const redacted = redactLocalText(decoded, extraSecrets);
        rec['dataBase64'] = Buffer.from(redacted, 'utf8').toString('base64');
      } catch {
        delete rec['dataBase64'];
      }
    }
  }
  return rec;
}

function redactCompactableMessage<T extends CompactableMessage>(
  msg: T,
  extraSecrets?: readonly string[],
): T {
  const cloned = structuredClone(msg);
  cloned.content = redactLocalText(cloned.content, extraSecrets);
  if (cloned.toolCalls) {
    cloned.toolCalls = cloned.toolCalls.map((tc) => ({
      ...tc,
      arguments: redactLocalText(tc.arguments, extraSecrets),
    }));
  }
  const thinkingBlocks: unknown = Reflect.get(cloned, 'thinkingBlocks');
  if (Array.isArray(thinkingBlocks)) {
    Reflect.set(
      cloned,
      'thinkingBlocks',
      thinkingBlocks.map((tb: unknown) => {
        if (tb && typeof tb === 'object' && !Array.isArray(tb)) {
          const tbRec = { ...(tb as Record<string, unknown>) };
          if (typeof tbRec['thinking'] === 'string') {
            const originalThinking = tbRec['thinking'];
            const redactedThinking = redactLocalText(originalThinking, extraSecrets);
            tbRec['thinking'] = redactedThinking;
            if (redactedThinking !== originalThinking) {
              delete tbRec['signature'];
            }
          }
          return tbRec;
        }
        return tb;
      }),
    );
  }
  const images: unknown = Reflect.get(cloned, 'images');
  if (Array.isArray(images)) {
    Reflect.set(
      cloned,
      'images',
      images.map((img: unknown) =>
        redactSnapshotMediaEntry(img, extraSecrets, true),
      ),
    );
  }
  const attachments: unknown = Reflect.get(cloned, 'attachments');
  if (Array.isArray(attachments)) {
    Reflect.set(
      cloned,
      'attachments',
      attachments.map((att: unknown) =>
        redactSnapshotMediaEntry(att, extraSecrets, true),
      ),
    );
  }
  return cloned;
}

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
 * quality scoring, and System One compaction batteries lifted from `main`.
 */

export interface CompactableMessage {
  id?: string | undefined;
  /** Shared turn-group message ID linking intermediate assistant tool-call messages and tool results to the turn's assistant message ID. */
  turnMessageId?: string | undefined;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  isError?: boolean | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
  images?: readonly unknown[] | undefined;
  attachments?: readonly unknown[] | undefined;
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
}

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

    // 4. Drop leading non-system assistant/tool messages (e.g., when index 0 user message was omitted)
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
    if (state.contentOverride !== undefined || state.stripToolCalls || state.filteredToolCalls !== undefined) {
      const next: T = {
        ...msg,
        ...(state.contentOverride !== undefined ? { content: state.contentOverride } : {}),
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
    }
  }
  if (msg.toolCalls && msg.toolCalls.length > 0) {
    total += estimateTextTokens(JSON.stringify(msg.toolCalls));
  }
  if (msg.images && msg.images.length > 0) {
    total += msg.images.length * IMAGE_TOKEN_ESTIMATE;
  }
  if (msg.attachments && msg.attachments.length > 0) {
    total += msg.attachments.length * IMAGE_TOKEN_ESTIMATE;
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
    super(message ?? `Compaction quality score ${score.toFixed(2)} fell below floor ${LOW_QUALITY_THRESHOLD}; kept original conversation.`);
    this.name = 'CompactionQualityError';
  }
}

/** A message with attached files that the model cannot take in full. */
export class MessageTooLargeError extends Error {
  /** By its size alone, before the model was asked. */
  readonly isCertain: boolean;

  /** @param limit how much the model takes, where that is known */
  constructor(model: string, tokens: number, limit: number | undefined) {
    const isCertain = limit !== undefined && tokens > limit;
    const sizes = isCertain
      ? `: it is about ${tokens.toLocaleString('en-US')} tokens long, and the model takes ${limit.toLocaleString('en-US')}`
      : '';
    super(`Your message with the attached files is too large for ${model}${sizes}. Attach less, or use a model that takes more.`);
    this.name = 'MessageTooLargeError';
    this.isCertain = isCertain;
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

/** Split conversation into `(older, tail)` keeping atomic recent tail within `min(window * 0.4, totalTokens * 0.35)`. */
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
  let splitUnitIdx = units.length;
  let tailTokens = 0;

  for (let i = units.length - 1; i >= 1; i -= 1) {
    const unit = units[i]!;
    // Never include a leading orphan `tool` unit in `tail`, and stop rather than skipping over it (which would break contiguity)
    if (unit[0]?.role === 'tool') break;
    const unitTokens = estimateConversationTokens(unit);
    // If even the final unit alone exceeds maxTailTokens, leave tail empty and fold it into older so it is summarized instead of dropped
    if (tailTokens + unitTokens > maxTailTokens) break;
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
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = '\n...[clipped]...\n';
  if (maxChars <= marker.length + 2) {
    return text.slice(0, maxChars);
  }
  const avail = maxChars - marker.length;
  const head = Math.ceil(avail / 2);
  const tail = avail - head;
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(text.length - tail) : ''}`;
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

export function buildJudgedViews(
  sourceMessages: readonly CompactableMessage[],
  compactedMessages: readonly CompactableMessage[],
  extraSecrets?: readonly string[],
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
      const line = `[${m.role}] ${redactLocalText(m.content, extraSecrets)}`;
      writtenParts.push(line);
      compactedParts.push(line);
    }
  }

  const totalEntries = Math.max(1, sourceMessages.length + compactedParts.length);
  const perEntryCap = Math.max(MIN_ENTRY_CHARS, Math.floor(VIEW_BUDGET_CHARS / totalEntries));

  const sourceLines = sourceMessages.map((m, idx) => {
    const redactedContent = redactLocalText(m.content, extraSecrets);
    const toolsSummary = m.toolCalls && m.toolCalls.length > 0
      ? ` [toolCalls: ${m.toolCalls.map((t) => `${t.name}(${redactLocalText(t.arguments, extraSecrets).slice(0, 120)})`).join(', ')}]`
      : '';
    return `#${idx + 1} [${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${clipHeadTail(`${redactedContent}${toolsSummary}`, perEntryCap)}`;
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
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}): Promise<CompactionQualityScore> {
  const compressionRatio = input.tokensBefore > 0
    ? Math.max(0, (input.tokensBefore - input.tokensAfter) / input.tokensBefore)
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
    const extraSecrets = input.extraSecrets ?? input.secretValuesProvider?.();
    const views = buildJudgedViews(input.sourceMessages, input.compactedMessages, extraSecrets);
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
  readonly reinjectedInstructions?: string | undefined;
  readonly trackedModifiedFiles?: readonly string[] | undefined;
  readonly trackedReadFiles?: readonly string[] | undefined;
  readonly lineageEntries?: readonly string[] | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

const FAILED_TOOL_RESULT_RE =
  /^(?:Error:|Tool execution denied\b|Tool execution cancelled\b|Tool approval error:|Invalid (?:JSON )?arguments\b|Unknown tool:)/;

export function extractCumulativeTrackedFiles(
  messages: readonly CompactableMessage[],
  seedModified: readonly string[] = [],
  seedRead: readonly string[] = [],
): { readonly modified: readonly string[]; readonly read: readonly string[] } {
  const modified = new Set<string>(seedModified);
  const read = new Set<string>(seedRead);
  const failedCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId && (m.isError === true || FAILED_TOOL_RESULT_RE.test(m.content))) {
      failedCallIds.add(m.toolCallId);
    }
  }
  for (const m of messages) {
    // Recover tracked files strictly from the `## Tracked Files` section of prior compaction handoffs (user role)
    if (m.role === 'user') {
      const trackedHeaderIdx = m.content.indexOf('## Tracked Files');
      if (trackedHeaderIdx !== -1) {
        const afterHeader = m.content.slice(trackedHeaderIdx + '## Tracked Files'.length);
        const nextHeadingIdx = afterHeader.indexOf('\n## ');
        const sectionBody = nextHeadingIdx === -1 ? afterHeader : afterHeader.slice(0, nextHeadingIdx);
        const modMatch = /^Modified:\s*(.+)$/m.exec(sectionBody);
        if (modMatch?.[1]) {
          for (const p of modMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) modified.add(p);
        }
        const readMatch = /^Read:\s*(.+)$/m.exec(sectionBody);
        if (readMatch?.[1]) {
          for (const p of readMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) read.add(p);
        }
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
          if (name === 'write' || name === 'edit' || name === 'write_file' || name === 'edit_file' || name === 'apply_patch') {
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
  for (const p of modified) read.delete(p);
  return { modified: [...modified], read: [...read] };
}

const COMPACTION_BRIDGE_RESERVE_TOKENS = 24;

function assembleSummaryAndTail(
  summaryMsgs: readonly CompactableMessage[],
  tail: readonly CompactableMessage[],
): CompactableMessage[] {
  const lastSummaryRole = summaryMsgs[summaryMsgs.length - 1]?.role;
  const needsBridge = lastSummaryRole === 'user' && tail[0]?.role === 'user';
  return [
    ...summaryMsgs,
    ...(needsBridge ? [{ role: 'assistant' as const, content: 'Compacted context received. Resuming from current state.' }] : []),
    ...tail,
  ];
}

/**
 * Fit `summaryText` into `bodyBudget` WITHOUT dropping any unsummarized `tail` messages,
 * preserving `COMPACTION_HANDOFF_HEADER` and both head & tail sections of the summary.
 */
function fitSummaryTextToTokenBudget(
  summaryText: string,
  tail: readonly CompactableMessage[],
  bodyBudget: number,
): string {
  const fits = (candidate: string): boolean =>
    estimateConversationTokens(assembleSummaryAndTail([{ role: 'user', content: candidate }], tail)) <= bodyBudget;
  if (fits(summaryText)) return summaryText;
  const header = COMPACTION_HANDOFF_HEADER;
  const hasHeader = summaryText.startsWith(header);
  const body = hasHeader ? summaryText.slice(header.length).trimStart() : summaryText;
  if (!body) return summaryText;
  const makeCandidate = (maxBodyChars: number): string => {
    if (maxBodyChars <= 0) return hasHeader ? header : clipHeadTail(summaryText, 64);
    const clipped = clipHeadTail(body, maxBodyChars);
    return hasHeader ? `${header}\n\n${clipped}` : clipped;
  };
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

function partitionForCompaction(
  nonSystem: readonly CompactableMessage[],
  contextWindow: number,
  bodyBudget: number,
): { readonly older: CompactableMessage[]; readonly tail: CompactableMessage[] } {
  let { older, tail } = splitOversizedTail(nonSystem, contextWindow);
  if (older.length === 0) {
    return { older, tail };
  }
  const minSummaryReserve = Math.min(1_024, Math.max(256, Math.floor(bodyBudget * 0.25)));
  // Reserve both the minimum summary budget AND any assistant bridge turn so `tail` never
  // has to be silently dropped after summarization.
  const maxTailBudget = Math.max(0, bodyBudget - minSummaryReserve - COMPACTION_BRIDGE_RESERVE_TOKENS);
  if (tail.length > 0 && estimateConversationTokens(tail) > maxTailBudget) {
    const tailUnits = groupAtomicUnits(tail);
    const lastUnit = tailUnits[tailUnits.length - 1];
    if (!lastUnit || estimateConversationTokens(lastUnit) > maxTailBudget) {
      // Final unit alone cannot fit alongside the handoff summary: fold all of tail into older before summarizing
      older = [...nonSystem];
      tail = [];
    } else {
      const movedToOlder: CompactableMessage[] = [];
      while (tailUnits.length > 0 && estimateConversationTokens(tailUnits.flat()) > maxTailBudget) {
        movedToOlder.push(...tailUnits.shift()!);
        while (tailUnits.length > 0 && tailUnits[0]?.[0]?.role === 'tool') {
          movedToOlder.push(...tailUnits.shift()!);
        }
      }
      // Keep the retained tail starting on a user turn when one exists so assistant replies are never stranded.
      while (tailUnits.length > 1 && tailUnits[0]?.[0]?.role !== 'user' && tailUnits.some((u) => u[0]?.role === 'user')) {
        movedToOlder.push(...tailUnits.shift()!);
        while (tailUnits.length > 0 && tailUnits[0]?.[0]?.role === 'tool') {
          movedToOlder.push(...tailUnits.shift()!);
        }
      }
      older = [...older, ...movedToOlder];
      tail = tailUnits.flat();
    }
  }
  return { older, tail };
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
  const fitPaths = (paths: readonly string[], budget: number): string[] => {
    const out: string[] = [];
    let used = 0;
    for (const p of paths.slice(0, 60)) {
      const addLen = out.length === 0 ? p.length : p.length + 2;
      if (out.length > 0 && used + addLen > budget) break;
      out.push(out.length === 0 && p.length > budget ? clipHeadTail(p, budget) : p);
      used += addLen;
    }
    return out;
  };
  const modBudget = cumulative.read.length > 0 ? Math.max(100, Math.floor(maxTrackedFilesChars / 2)) : maxTrackedFilesChars;
  const modFiles = fitPaths(cumulative.modified, modBudget);
  const readBudget = Math.max(100, maxTrackedFilesChars - modFiles.join(', ').length);
  const readFiles = fitPaths(cumulative.read, readBudget);
  if (modFiles.length === 0 && readFiles.length === 0) return undefined;
  const fileLines: string[] = [];
  if (modFiles.length > 0) fileLines.push(`Modified: ${modFiles.join(', ')}`);
  if (readFiles.length > 0) fileLines.push(`Read: ${readFiles.join(', ')}`);
  return `## Tracked Files\n${fileLines.join('\n')}`;
}

export async function compactStructured(
  messages: readonly CompactableMessage[],
  options: StructuredCompactionOptions,
): Promise<{ readonly messages: CompactableMessage[]; readonly sectionsIncluded: readonly string[]; readonly summary: string }> {
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const systemTokens = estimateConversationTokens(system);
  const bodyBudget = Math.max(256, options.contextWindow - systemTokens);
  const { older, tail } = partitionForCompaction(nonSystem, options.contextWindow, bodyBudget);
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
          const att = rawAtt as { dataBase64?: unknown; name?: unknown; path?: unknown };
          if (typeof att.dataBase64 === 'string' && att.dataBase64.length > 0) {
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
  const sections: string[] = [COMPACTION_HANDOFF_HEADER];
  const included: string[] = ['handoff-header'];

  const extraSecrets = options.extraSecrets ?? options.secretValuesProvider?.();
  const safeReinjected = options.reinjectedInstructions !== undefined
    ? redactLocalText(options.reinjectedInstructions, extraSecrets)
    : undefined;
  const reinjectedSection = formatBoundedReinjectedSection(safeReinjected, bodyBudgetCharsCap);
  if (reinjectedSection) {
    sections.push(reinjectedSection);
    included.push('reinjected-instructions');
  }

  const firstUser = older.find((m) => m.role === 'user');
  if (firstUser) {
    const safeFirstTask = redactLocalText(stripReinjectedInstructions(firstUser.content), extraSecrets);
    sections.push(`## Current Task\n${clipHeadTail(safeFirstTask, Math.min(400, Math.floor(summaryBudgetCapChars * 0.25)))}`);
    included.push('current-task');
  }

  // Select substantive conversation turns (optionally via System One battery within 24-call cap)
  const convCandidates = older.filter((m) => m.role === 'user' || m.role === 'assistant');
  const convLines: string[] = [];
  let convChars = 0;
  const maxConvChars = Math.min(budgets.recentConversationBudget * 4, Math.floor(summaryBudgetCapChars * 0.5));
  let callsUsed = 0;

  const recentConvCandidates = convCandidates.slice(-24);
  for (let i = recentConvCandidates.length - 1; i >= 0; i -= 1) {
    const m = recentConvCandidates[i]!;
    const clean = redactLocalText(stripReinjectedInstructions(m.content), extraSecrets).trim();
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
  const toolCandidates = older.filter((m) => m.role === 'tool');
  const toolLines: string[] = [];
  let toolChars = 0;
  const maxToolChars = Math.min(budgets.toolResultsBudget * 4, Math.floor(summaryBudgetCapChars * 0.25));
  for (const m of toolCandidates.slice(-16)) {
    const clean = redactLocalText(m.content, extraSecrets).trim();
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
      const clean = redactLocalText(stripReinjectedInstructions(m.content), extraSecrets).trim();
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
      const clean = redactLocalText(stripReinjectedInstructions(m.content), extraSecrets).trim();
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
    if (depLines.length > 0) {
      sections.push(`## Evidence Dependencies\n${depLines.join('\n')}`);
      included.push('evidence-dependencies');
    }
  }

  const trackedSection = formatBoundedTrackedFilesSection(messages, options, bodyBudgetCharsCap);
  if (trackedSection) {
    sections.push(redactLocalText(trackedSection, extraSecrets));
    included.push('tracked-files');
  }

  if (options.lineageEntries && options.lineageEntries.length > 0) {
    sections.push(`## Session Lineage\n${redactLocalText(options.lineageEntries.slice(-8).join(' -> '), extraSecrets)}`);
    included.push('session-lineage');
  }

  const rawSummary = redactLocalText(sections.join('\n\n'), extraSecrets);
  // Fit the structured summary into the budget remaining after `tail` so unsummarized recent
  // `tail` messages are NEVER silently dropped.
  const summary = fitSummaryTextToTokenBudget(rawSummary, tail, bodyBudget);
  const summaryMsgs: CompactableMessage[] = [{ role: 'user', content: summary }];
  const combinedNonSystem = assembleSummaryAndTail(summaryMsgs, tail);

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
  const systemTokens = estimateConversationTokens(system);
  const bodyBudget = Math.max(256, options.contextWindow - systemTokens);
  const { older, tail } = partitionForCompaction(nonSystem, options.contextWindow, bodyBudget);
  if (older.length === 0) {
    throw new NothingToCompactError('No older turns available to distill');
  }

  const extraSecrets = options.extraSecrets ?? options.secretValuesProvider?.();
  const reserved = Math.min(DISTILLER_RESERVED_TOKENS, Math.floor(options.contextWindow / 2));
  const maxTranscriptChars = Math.max(4_000, (options.contextWindow - reserved) * 4);
  const formattedLines = older.map((m) => {
    const body = redactLocalText(stripReinjectedInstructions(m.content), extraSecrets);
    const toolsSuffix = m.toolCalls && m.toolCalls.length > 0
      ? ` [toolCalls: ${m.toolCalls.map((t) => `${t.name}(${redactLocalText(t.arguments, extraSecrets).slice(0, 300)})`).join(', ')}]`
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
    const distilledRaw = redactLocalText(
      (await options.callDistiller({
        systemPrompt: DISTILLER_SYSTEM_PROMPT,
        transcript,
        noCacheWrite: true,
        signal: options.signal,
      })).trim(),
      extraSecrets,
    );

    const hasAllHeadings = MANDATORY_DISTILLER_HEADINGS.every((h) => distilledRaw.includes(h));
    if (!distilledRaw || !hasAllHeadings) {
      throw new DistillerUnavailableError('Distiller output missed mandatory sections');
    }

    const tailTokens = estimateConversationTokens(tail);
    const bridgeReserve = tail[0]?.role === 'user' ? COMPACTION_BRIDGE_RESERVE_TOKENS : 0;
    const availableSummaryTokens = Math.max(128, bodyBudget - tailTokens - bridgeReserve);
    const bodyBudgetCharsCap = Math.max(400, Math.min(bodyBudget * 3, availableSummaryTokens * 3));
    const parts = [COMPACTION_HANDOFF_HEADER];
    const sectionsIncluded = ['handoff-header', 'distiller'];
    const safeReinjected = options.reinjectedInstructions !== undefined
      ? redactLocalText(options.reinjectedInstructions, extraSecrets)
      : undefined;
    const reinjectedSection = formatBoundedReinjectedSection(safeReinjected, bodyBudgetCharsCap);
    if (reinjectedSection) {
      parts.push(reinjectedSection);
      sectionsIncluded.push('reinjected-instructions');
    }
    parts.push(distilledRaw);
    const trackedSection = formatBoundedTrackedFilesSection(messages, options, bodyBudgetCharsCap);
    if (trackedSection) {
      parts.push(redactLocalText(trackedSection, extraSecrets));
      sectionsIncluded.push('tracked-files');
    }
    if (options.lineageEntries && options.lineageEntries.length > 0) {
      parts.push(`## Session Lineage\n${redactLocalText(options.lineageEntries.slice(-8).join(' -> '), extraSecrets)}`);
      sectionsIncluded.push('session-lineage');
    }
    const summary = redactLocalText(parts.join('\n\n'), extraSecrets);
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
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;

  constructor(options?: {
    readonly snapshotDir?: string | undefined;
    readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  }) {
    this.snapshotDir = options?.snapshotDir;
    this.secretValuesProvider = options?.secretValuesProvider;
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
    this.pruneOverflow();
  }

  save(input: Omit<CompactionSnapshot, 'snapshotId'>): CompactionSnapshot {
    const extraSecrets = this.secretValuesProvider?.();
    const redactedBefore = input.before.map((m) => redactCompactableMessage(m, extraSecrets));
    const redactedLineage = input.lineage
      ? {
          originalTask: input.lineage.originalTask !== null
            ? redactLocalText(input.lineage.originalTask, extraSecrets)
            : null,
          entries: input.lineage.entries.map((entry) => redactLocalText(entry, extraSecrets)),
        }
      : undefined;
    const snapshot: CompactionSnapshot = {
      ...input,
      snapshotId: generateCompactionSnapshotId(input.timestamp),
      before: redactedBefore,
      ...(redactedLineage !== undefined ? { lineage: redactedLineage } : {}),
    };
    this.memory.set(snapshot.snapshotId, snapshot);

    if (this.snapshotDir) {
      const targetPath = join(this.snapshotDir, `${snapshot.snapshotId}.json`);
      const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
      try {
        mkdirSync(this.snapshotDir, { recursive: true, mode: 0o700 });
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
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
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

        if (input.strategy === 'microcompact') {
          const res = compactSmallWindow(workingMessages);
          compactedMsgs = res.messages;
          summary = res.summary;
        } else if (input.strategy === 'collapse') {
          const res = await compactStructured(workingMessages, {
            contextWindow: Math.max(4_096, Math.floor(contextWindow * 0.6)),
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
            secretValuesProvider: this.options.secretValuesProvider,
          });
          compactedMsgs = res.messages;
          summary = res.summary;
        } else if (input.strategy === 'reactive') {
          const workingSys = workingMessages.filter((m) => m.role === 'system');
          const workingSysTokens = estimateConversationTokens(workingSys);
          const halfWindow = Math.floor(contextWindow * 0.5);
          // Target 50% of contextWindow when immutable system prompts fit below 50%.
          // When systemTokens >= 50% of contextWindow, target an achievable budget above
          // workingSysTokens (half of remaining non-system headroom, bounded to at least 1,024
          // when room permits and 512 otherwise) so valid structured summaries are NOT
          // unconditionally discarded and retained messages are NOT crushed to 64 chars.
          let reactiveTargetWindow: number;
          if (workingSysTokens < halfWindow) {
            reactiveTargetWindow = Math.max(2_048, halfWindow);
          } else {
            const remainingNonSys = Math.max(0, contextWindow - workingSysTokens);
            const bodyTarget = remainingNonSys >= 1_024
              ? Math.min(remainingNonSys, Math.max(1_024, Math.floor(remainingNonSys * 0.5)))
              : Math.max(512, remainingNonSys);
            reactiveTargetWindow = workingSysTokens + bodyTarget;
          }
          let structuredMsgs: CompactableMessage[] | null = null;
          let structuredSummary: string | null = null;
          try {
            const res = await compactStructured(workingMessages, {
              contextWindow: reactiveTargetWindow,
              reinjectedInstructions: input.reinjectedInstructions,
              trackedModifiedFiles: input.trackedModifiedFiles,
              trackedReadFiles: input.trackedReadFiles,
              lineageEntries: this._lastCommit?.lineage,
              judgmentPort: input.judgmentPort,
              signal: effectiveSignal,
              secretValuesProvider: this.options.secretValuesProvider,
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
            && structuredTokens <= reactiveTargetWindow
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
            // Emergency recovery when structured compaction has no older turns to fold (e.g. 1 oversized turn)
            // or failed to shrink tokens. Preserve atomic assistant+tool units so orphan tool results are never emitted.
            const sys = workingSys;
            const nonSys = workingMessages.filter((m) => m.role !== 'system');
            const units = groupAtomicUnits(nonSys).filter((u) => u[0]?.role !== 'tool');
            const extraSecrets = this.options.secretValuesProvider?.();
            let tailUnits = units.slice(-2);
            if (tailUnits.length === 0) {
              const lastNonSys = nonSys[nonSys.length - 1];
              const rawLast = lastNonSys?.content?.trim();
              const safeLast = rawLast ? redactLocalText(rawLast, extraSecrets) : '';
              const anchorContent = safeLast
                ? `${COMPACTION_HANDOFF_HEADER}\n\n${clipHeadTail(safeLast, 512)}`
                : `${COMPACTION_HANDOFF_HEADER}\n\n[Recovered after emergency context truncation]`;
              tailUnits = [[{ role: 'user', content: anchorContent }]];
            } else if (tailUnits[0]?.[0]?.role !== 'user') {
              if (units.length >= 3 && units[units.length - 3]?.[0]?.role === 'user') {
                tailUnits = units.slice(-3);
              } else {
                const firstUser = nonSys.find((m) => m.role === 'user');
                const safeFirstUser = firstUser ? redactLocalText(firstUser.content, extraSecrets) : '';
                const anchorContent = firstUser
                  ? clipHeadTail(safeFirstUser, 512)
                  : '[Continued after emergency context truncation]';
                tailUnits = [[{ role: 'user', content: anchorContent }], ...tailUnits];
              }
            }
            const retainedNonSys = tailUnits.flat();
            const reactiveBodyTarget = Math.max(512, reactiveTargetWindow - workingSysTokens);
            const targetChars = Math.max(1_024, Math.floor(reactiveBodyTarget * 2));
            let perMsgBudget = Math.max(256, Math.floor(targetChars / Math.max(1, retainedNonSys.length)));
            const clipRetained = (budget: number): CompactableMessage[] =>
              retainedNonSys.map((m) => ({
                ...m,
                content: clipHeadTail(m.content, budget),
              }));
            const needsMoreReduction = (msgs: readonly CompactableMessage[]): boolean => {
              const est = estimateConversationTokens(msgs);
              return est >= tokensBefore || est > reactiveTargetWindow;
            };
            let trimmedNonSys = clipRetained(perMsgBudget);
            while (
              needsMoreReduction([...sys, ...trimmedNonSys])
              && perMsgBudget > 64
            ) {
              perMsgBudget = Math.max(64, Math.floor(perMsgBudget / 2));
              trimmedNonSys = clipRetained(perMsgBudget);
            }
            if (needsMoreReduction([...sys, ...trimmedNonSys])) {
              // Strip media attachments/images if clipping text alone could not reduce tokens (e.g. media-only oversized turn)
              trimmedNonSys = trimmedNonSys.map((m) => {
                const hadImages = Boolean(m.images && m.images.length > 0);
                const hadAttachments = Boolean(m.attachments && m.attachments.length > 0);
                if (!hadImages && !hadAttachments) return m;
                const { images: _imgs, attachments: _atts, ...rest } = m;
                const note = rest.content ? `${rest.content}\n[media omitted]` : '[media omitted]';
                return { ...rest, content: note };
              });
            }
            if (needsMoreReduction([...sys, ...trimmedNonSys])) {
              // Strip thinkingBlocks (extended thinking / redacted thinking) if clipping text/media alone
              // could not reduce tokens (e.g. extended-thinking turns hitting Anthropic context limits).
              trimmedNonSys = trimmedNonSys.map((m) => {
                const tbs: unknown = Reflect.get(m, 'thinkingBlocks');
                if (!Array.isArray(tbs) || tbs.length === 0) return m;
                const clone: CompactableMessage = { ...m };
                Reflect.deleteProperty(clone, 'thinkingBlocks');
                return clone;
              });
            }
            if (needsMoreReduction([...sys, ...trimmedNonSys])) {
              // Truncate oversized toolCalls arguments as a final emergency fallback while keeping valid JSON objects
              trimmedNonSys = trimmedNonSys.map((m) => {
                if (!m.toolCalls || m.toolCalls.length === 0) return m;
                return {
                  ...m,
                  toolCalls: m.toolCalls.map((tc) =>
                    tc.arguments.length > 64 ? { ...tc, arguments: '{}' } : tc,
                  ),
                };
              });
            }
            compactedMsgs = [...sys, ...trimmedNonSys];
            if (hasOrphanToolResult(compactedMsgs) || hasOrphanToolUse(compactedMsgs)) {
              // Strip any broken tool pairings in emergency recovery while keeping surviving text
              compactedMsgs = repairTranscriptToolPairings(compactedMsgs);
              if (compactedMsgs.filter((m) => m.role !== 'system').length === 0) {
                compactedMsgs = [
                  ...sys,
                  { role: 'user', content: `${COMPACTION_HANDOFF_HEADER}\n\n[Recovered after emergency context truncation]` },
                ];
              }
            }
            summary = `${COMPACTION_HANDOFF_HEADER}\n\n[Reactive emergency truncation applied due to context window limit]`;
          }
        } else if (input.preferDistiller && input.callDistiller) {
          const res = await distillConversation(workingMessages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            callDistiller: input.callDistiller,
            signal: effectiveSignal,
            secretValuesProvider: this.options.secretValuesProvider,
          });
          compactedMsgs = res.messages;
          summary = res.summary;
          usedDistiller = res.usedDistiller;
        } else {
          const res = await compactStructured(workingMessages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
            secretValuesProvider: this.options.secretValuesProvider,
          });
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
          secretValuesProvider: this.options.secretValuesProvider,
        });
        assertStillActive();

        // If distilled summary failed quality floor (non-reactive), fall back to structured compaction and re-score
        if (quality.isLowQuality && input.strategy !== 'reactive' && usedDistiller) {
          const fallback = await compactStructured(workingMessages, {
            contextWindow,
            reinjectedInstructions: input.reinjectedInstructions,
            trackedModifiedFiles: input.trackedModifiedFiles,
            trackedReadFiles: input.trackedReadFiles,
            lineageEntries: this._lastCommit?.lineage,
            judgmentPort: input.judgmentPort,
            signal: effectiveSignal,
            secretValuesProvider: this.options.secretValuesProvider,
          });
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
              secretValuesProvider: this.options.secretValuesProvider,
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
        const extraSecrets = this.options.secretValuesProvider?.();
        let snapshot: CompactionSnapshot | undefined;
        try {
          const rawOriginalTask = input.messages.find((m) => m.role === 'user')?.content;
          snapshot = this.options.snapshotStore?.save({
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
              originalTask: rawOriginalTask !== undefined
                ? redactLocalText(rawOriginalTask, extraSecrets).slice(0, 200)
                : null,
              entries: this._lastCommit?.lineage ?? [],
            },
          });
        } catch {
          // Snapshot persistence is best-effort; never abort commit after beforeCommit has already streamed output
          snapshot = undefined;
        }

        assertStillActive();
        this.transition('boundary_commit');
        const safeSummary = redactLocalText(summary, extraSecrets);
        const candidateCommit = createBoundaryCommit({
          sessionId: this.options.sessionId,
          strategy: input.strategy,
          parent: this._lastCommit,
          messageCount: compactedMsgs.length,
          tokenCount: tokensAfter,
          tokensBefore,
          summary: safeSummary,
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
