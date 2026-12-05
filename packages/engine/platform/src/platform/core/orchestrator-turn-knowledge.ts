/**
 * Per-turn passive knowledge and code injection controller for the main interactive session.
 */
import {
  buildPerTurnKnowledgeInjection,
  defaultTurnKnowledgeBudgetTokens,
  memoryRecordIdsOf,
  staleCodeInjection,
  withdrawCodeFromInjectionRecord,
  withdrawnCodeReason,
  DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR,
  type TurnInjectionRecord,
} from '../agents/turn-knowledge-injection.js';
import type { ChatRequest } from '../providers/interface.js';
import type { ModelDefinition } from '../providers/registry.js';
import { memoryProjectOf } from '../state/memory-project.js';
import { logger } from '../utils/logger.js';
import { estimateConversationTokens, estimateTokens } from './context-compaction.js';
import type { HostInstructions } from './host-instructions.js';
import {
  DEFAULT_PASSIVE_KNOWLEDGE_INJECTION_CONTEXT_THRESHOLD,
  type OrchestratorTurnLoopContext,
} from './orchestrator-turn-loop-types.js';

export interface TurnKnowledgeController {
  prepareForRequest(params: {
    readonly model: ModelDefinition;
    readonly composedBaseSystemPrompt: string;
    readonly signal: AbortSignal | undefined;
    readonly assertActiveTurn: () => void;
  }): Promise<{ readonly contextWindow: number; readonly contextCompactThreshold: number }>;
  placeForRequest(params: {
    readonly effectiveSystemPrompt: string;
    readonly effectiveBaseMessages: ChatRequest['messages'];
    readonly hostInstructions: HostInstructions;
    readonly contextWindow: number;
    readonly contextCompactThreshold: number;
  }): TurnInjectionRecord | undefined;
  createCodeAuthorityForAttempt(): {
    readonly codeAuthorityForAttempt: (() => Promise<void>) | undefined;
    readonly codeAttempt: { failure?: unknown };
  };
  commitDispatched(placedKnowledgeRecord: TurnInjectionRecord | undefined): void;
  withdrawCodeFromFailure(failure: unknown): void;
  memoryRecordIds(): string[];
}

export function createTurnKnowledgeController(context: OrchestratorTurnLoopContext): TurnKnowledgeController {
  // Track injected MEMORY record ids across all calls for TURN_COMPLETED provenance.
  const turnMemoryRecordIds = new Set<string>();
  // True until the turn's first request reaches the knowledge step; retries and later rounds reuse its block.
  let firstRequestPending = true;
  // The last successfully-built per-turn knowledge block, built on the turn's
  // first request (the human message that started it) and reused verbatim on
  // its tool-continuation requests.
  let turnKnowledgeBlock: string | null = null;
  /** The injection record of the turn's knowledge block, until a request carrying the block was dispatched. */
  let pendingKnowledgeRecord: TurnInjectionRecord | undefined;
  let assertCodeInjectionCurrent: (() => Promise<void>) | undefined;
  // While the block carries code hits: its memory part and record, so the code can be withdrawn on its own.
  let turnCodeInjection: { readonly memoryBlock: string | null; readonly record: TurnInjectionRecord } | undefined;

  /** The injected code no longer matches its files: later requests carry the memory part alone, and the record says so. */
  const withdrawTurnCodeInjection = (why: string): void => {
    const injected = turnCodeInjection;
    turnKnowledgeBlock = injected?.memoryBlock ?? null;
    assertCodeInjectionCurrent = undefined;
    turnCodeInjection = undefined;
    if (injected) {
      const withdrawnRecord = withdrawCodeFromInjectionRecord(injected.record, injected.memoryBlock, why);
      // Not yet sent: the record that goes on file once a request carries the block is the one without the code.
      if (pendingKnowledgeRecord === injected.record) pendingKnowledgeRecord = withdrawnRecord;
      else context.recordTurnKnowledgeInjection(withdrawnRecord);
    }
    logger.info('Injected code context withdrawn for the rest of the turn', { reason: why });
  };

  return {
    async prepareForRequest({ model, composedBaseSystemPrompt, signal, assertActiveTurn }) {
      const isFirstRequest = firstRequestPending;
      firstRequestPending = false;
      const passiveKnowledgeInjectionEnabled = context.isPassiveKnowledgeInjectionEnabled();
      let knowledgeContextWindow = 0;
      if (passiveKnowledgeInjectionEnabled && context.memoryRegistry) {
        knowledgeContextWindow = context.providerRegistry.getContextWindowForModel(model);
      }
      const contextCompactThreshold = context.configManager.get('agents.contextCompactThreshold')
        ?? DEFAULT_PASSIVE_KNOWLEDGE_INJECTION_CONTEXT_THRESHOLD;
      if (passiveKnowledgeInjectionEnabled && isFirstRequest && context.memoryRegistry) {
        const configuredBudget = context.passiveKnowledgeInjectionBudgetTokens
          ?? defaultTurnKnowledgeBudgetTokens(
            knowledgeContextWindow,
            context.configManager.get('agents.passiveInjection.budgetTokens'),
          );
        let turnBudgetTokens = configuredBudget;
        if (knowledgeContextWindow > 0) {
          // Clamp to whatever headroom remains under the same safety threshold this
          // block always uses (agents.contextCompactThreshold) so base+block
          // can never silently exceed it, using LIVE token counts from the
          // post-preflight-compaction conversation state (checkContextWindowPreflight above
          // already ran for this request) rather than turn-start estimates.
          const msgTokensForBudget = estimateConversationTokens(context.conversation.getMessagesForLLM());
          const sysTokensForBudget = estimateTokens(composedBaseSystemPrompt);
          const threshold = Math.floor(knowledgeContextWindow * contextCompactThreshold);
          const headroomTokens = threshold - msgTokensForBudget - sysTokensForBudget;
          turnBudgetTokens = Math.max(0, Math.min(configuredBudget, headroomTokens));
        }
        if (turnBudgetTokens > 0) {
          const relevanceFloor = context.passiveKnowledgeInjectionRelevanceFloor
            ?? context.configManager.get('agents.passiveInjection.relevanceFloor')
            ?? DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR;
          // Stage B: code hits share this turn's SAME budget/floor. Gated on the separate
          // (default-off) code-injection flag AND the embedder's storage.codeIndexEnabled
          // setting, both folded into isPassiveCodeInjectionEnabled by the orchestrator.
          const codeInjectionEnabled = !!context.codeIndex && context.isPassiveCodeInjectionEnabled();
          const injection = await buildPerTurnKnowledgeInjection({
            memoryRegistry: context.memoryRegistry,
            // The folder the session works in (the one its environment block names): its "this project" records and
            // the person's own, never another project's.
            project: memoryProjectOf(context.configManager.getWorkingDirectory?.() ?? process.cwd()),
            // The main session has no frozen "task" distinct from the live conversation:
            // context.text (this turn's originating human message) is this turn's task, and
            // is also the latest user-role message already appended to the conversation
            // before the turn started (see prepareConversationForTurn).
            task: context.text,
            conversationTail: context.conversation.getMessagesForLLM(),
            budgetTokens: turnBudgetTokens,
            relevanceFloor,
            alreadyInjectedIds: context.getAlreadyInjectedKnowledgeIds(),
            turn: context.nextTurnKnowledgeSequence(),
            codeIndex: context.codeIndex,
            codeAuthority: { readAccessFilter: context.codeReadAccessFilter, signal },
            codeInjectionEnabled,
            codeLimit: context.configManager.get('agents.passiveInjection.codeLimit'),
            onCodeSourcesChanged: context.onCodeSourcesChanged,
          }).catch((error: unknown) => {
            signal?.throwIfAborted();
            // Optional context may be omitted; its readings never veto the user's message.
            logger.warn('Optional knowledge retrieval unavailable; continuing conversation', {
              error: error instanceof Error ? error.message : String(error),
            });
            return null;
          });
          assertActiveTurn();
          turnKnowledgeBlock = injection?.block ?? null;
          assertCodeInjectionCurrent = injection?.assertCodeCurrent;
          turnCodeInjection = injection?.assertCodeCurrent ? { memoryBlock: injection.memoryBlock ?? null, record: injection.record } : undefined;
          // Recorded as injected (excluded from later turns, shown on the wire chip) only once the block
          // survived the fit check and the request carrying it was dispatched, see below.
          pendingKnowledgeRecord = injection?.record;
        } else {
          // Hard no-op: no budget headroom for this request. Never call into retrieval for a
          // budget already known to be zero, and never keep claiming a stale block from an
          // earlier request that no longer fits: clear it so the request
          // carries no knowledge block (mirrors the agent-runner's identical branch).
          turnKnowledgeBlock = null;
          assertCodeInjectionCurrent = undefined;
          turnCodeInjection = undefined;
        }
      }
      // The consumption check, once per request before the block is placed: code that changed since it was
      // read (the model's own edit on an earlier request, a formatter) is withdrawn and reindexed, and the
      // request goes with the memory part, rather than the turn failing.
      if (assertCodeInjectionCurrent) {
        const withdrawn = await staleCodeInjection(assertCodeInjectionCurrent, { signal, onCodeSourcesChanged: context.onCodeSourcesChanged });
        assertActiveTurn();
        if (withdrawn !== undefined) withdrawTurnCodeInjection(withdrawn);
      }
      return { contextWindow: knowledgeContextWindow, contextCompactThreshold };
    },

    placeForRequest({ effectiveSystemPrompt, effectiveBaseMessages, hostInstructions, contextWindow, contextCompactThreshold }) {
      const knowledgeFits = (block: string): boolean => {
        if (contextWindow <= 0) return true;
        const liveTokens = estimateConversationTokens(effectiveBaseMessages) + estimateTokens(effectiveSystemPrompt) + estimateTokens(block);
        return liveTokens <= Math.floor(contextWindow * contextCompactThreshold);
      };
      const knowledgePlaced = turnKnowledgeBlock !== null && knowledgeFits(turnKnowledgeBlock);
      if (knowledgePlaced) hostInstructions.set('knowledge', turnKnowledgeBlock!);
      else hostInstructions.clear('knowledge');
      return knowledgePlaced ? pendingKnowledgeRecord : undefined;
    },

    createCodeAuthorityForAttempt() {
      // Checked again on each provider attempt; a file that changes between attempts is told apart from
      // the other attempt checks, so the request is composed again without the code instead of failing.
      const injectedCodeCheck = assertCodeInjectionCurrent;
      const codeAttempt: { failure?: unknown } = {};
      const codeAuthorityForAttempt = injectedCodeCheck ? async () => {
        try { await injectedCodeCheck(); } catch (error) { codeAttempt.failure = error; throw error; }
      } : undefined;
      return { codeAuthorityForAttempt, codeAttempt };
    },

    commitDispatched(placedKnowledgeRecord) {
      if (placedKnowledgeRecord !== undefined && pendingKnowledgeRecord === placedKnowledgeRecord) {
        pendingKnowledgeRecord = undefined;
        if (placedKnowledgeRecord.injectedIds.length > 0) {
          context.addInjectedKnowledgeIds(placedKnowledgeRecord.injectedIds);
          // Memory provenance: only 'memory'-sourced ids reach the wire chip.
          for (const id of memoryRecordIdsOf(placedKnowledgeRecord)) turnMemoryRecordIds.add(id);
        }
        context.recordTurnKnowledgeInjection(placedKnowledgeRecord);
      }
    },

    withdrawCodeFromFailure(failure) {
      withdrawTurnCodeInjection(withdrawnCodeReason(failure, context.onCodeSourcesChanged));
    },

    memoryRecordIds() {
      return [...turnMemoryRecordIds];
    },
  };
}
