import type { ChatStopReason } from './interface.js';
import { readStopReason } from '../routing/provider-readings.js';

function createStopReasonTable(
  entries: Readonly<Record<string, ChatStopReason>>,
): Readonly<Record<string, ChatStopReason>> {
  return Object.freeze(Object.assign(Object.create(null) as Record<string, ChatStopReason>, entries));
}

/** Maps Anthropic raw stop_reason values to the canonical ChatStopReason vocab. */
export const ANTHROPIC_STOP_REASON_MAP: Readonly<Record<string, ChatStopReason>> = createStopReasonTable({
  end_turn: 'completed',
  max_tokens: 'max_tokens',
  tool_use: 'tool_call',
  stop_sequence: 'stop_sequence',
  model_context_window_exceeded: 'context_overflow',
});

export function mapAnthropicStopReason(raw: string | null | undefined): ChatStopReason {
  if (!raw || !Object.hasOwn(ANTHROPIC_STOP_REASON_MAP, raw)) return 'unknown';
  return ANTHROPIC_STOP_REASON_MAP[raw] ?? 'unknown';
}

/**
 * Raw provider stop-reason strings that mean "the model's context window filled
 * up while generating this response". Covers providers whose raw value passes
 * through unmapped (openai-compatible local servers vary in spelling).
 */
export const CONTEXT_OVERFLOW_RAW_STOP_REASONS: ReadonlySet<string> = new Set([
  'model_context_window_exceeded',
  'context_length_exceeded',
  'context_window_exceeded',
]);

/**
 * True when a chat response carries a context-window warning from the model or
 * provider, either the normalized 'context_overflow' stop reason or a raw
 * provider value naming context exhaustion. Consumers treat this as an
 * immediate compaction trigger: the provider's own report is authoritative and
 * overrides local token estimates.
 */
export function isContextOverflowSignal(
  stopReason: ChatStopReason,
  providerStopReason?: string | undefined,
): boolean {
  if (stopReason === 'context_overflow') return true;
  return providerStopReason !== undefined && CONTEXT_OVERFLOW_RAW_STOP_REASONS.has(providerStopReason);
}

/** Maps OpenAI finish_reason values to the canonical ChatStopReason vocab. */
export const OPENAI_STOP_REASON_MAP: Readonly<Record<string, ChatStopReason>> = createStopReasonTable({
  stop: 'completed',
  length: 'max_tokens',
  tool_calls: 'tool_call',
  content_filter: 'content_filter',
  function_call: 'tool_call',
});

export function mapOpenAIStopReason(raw: string | null | undefined): ChatStopReason {
  if (!raw || !Object.hasOwn(OPENAI_STOP_REASON_MAP, raw)) return 'unknown';
  return OPENAI_STOP_REASON_MAP[raw] ?? 'unknown';
}

/** Maps Gemini finishReason values to the canonical ChatStopReason vocab. */
export const GEMINI_STOP_REASON_MAP: Readonly<Record<string, ChatStopReason>> = createStopReasonTable({
  STOP: 'completed',
  MAX_TOKENS: 'max_tokens',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  OTHER: 'unknown',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
  MALFORMED_FUNCTION_CALL: 'unknown',
});

export function mapGeminiStopReason(raw: string | null | undefined): ChatStopReason {
  if (!raw || !Object.hasOwn(GEMINI_STOP_REASON_MAP, raw)) return 'unknown';
  return GEMINI_STOP_REASON_MAP[raw] ?? 'unknown';
}

/**
 * Maps llama.cpp finish_reason values to the canonical ChatStopReason vocab.
 * llama.cpp uses the OpenAI-compatible finish_reason field ('stop', 'length', 'tool_calls').
 */
export function mapLlamaCppStopReason(
  finishReason: string | null | undefined,
  hasToolCalls: boolean,
): ChatStopReason {
  if (hasToolCalls || finishReason === 'tool_calls') return 'tool_call';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'content_filter') return 'content_filter';
  // An absent reason, or the plain 'stop', is a natural end; a value this table
  // does not know is reported as unknown rather than as a clean completion.
  if (finishReason === undefined || finishReason === null || finishReason === '' || finishReason === 'stop') return 'completed';
  return 'unknown';
}

/**
 * Ollama's documented done_reason values, an exact wire table. Its spelling
 * of the tool-call value has varied across versions, so both spellings are
 * listed; a value outside the table is read by routing.stop-reason.
 */
export const OLLAMA_DONE_REASON_MAP: Readonly<Record<string, ChatStopReason>> = createStopReasonTable({
  stop: 'completed',
  load: 'completed',
  unload: 'completed',
  length: 'max_tokens',
  max_tokens: 'max_tokens',
  tool_calls: 'tool_call',
  'tool-calls': 'tool_call',
});

/**
 * Maps an Ollama done_reason to the canonical ChatStopReason vocab: a call to
 * a tool decides on its own, then the exact table, then a reading of the
 * unfamiliar value (once per value per process).
 */
export async function readOllamaStopReason(
  doneReason: string,
  hasToolCalls: boolean,
  site: string,
): Promise<ChatStopReason> {
  if (hasToolCalls) return 'tool_call';
  const known = Object.hasOwn(OLLAMA_DONE_REASON_MAP, doneReason) ? OLLAMA_DONE_REASON_MAP[doneReason] : undefined;
  if (known) return known;
  if (doneReason.trim().length === 0) return 'completed';
  return readStopReason(doneReason, site);
}

/**
 * Maps a Responses API status to the canonical ChatStopReason vocab. Codex and
 * LM Studio speak the same status values. `incompleteReason` is the response's
 * `incomplete_details.reason` when it carries one: `max_output_tokens` is a
 * truncation, `content_filter` a filtered answer; an incomplete response that
 * names no reason keeps the truncation reading.
 */
function mapResponsesStopReason(
  status: string | undefined,
  hasToolCalls: boolean,
  incompleteReason?: string | undefined,
): ChatStopReason {
  if (hasToolCalls && status === 'completed') return 'tool_call';
  if (status === 'incomplete') {
    if (incompleteReason === 'content_filter') return 'content_filter';
    if (incompleteReason === undefined || incompleteReason === 'max_output_tokens' || incompleteReason === 'max_tokens') return 'max_tokens';
    return 'unknown';
  }
  if (status === 'failed' || status === 'cancelled') return 'error';
  return 'completed';
}

/** Maps OpenAI Codex (responses API) status values to the canonical ChatStopReason vocab. */
export function mapCodexStopReason(
  status: string | undefined,
  hasToolCalls: boolean,
  incompleteReason?: string | undefined,
): ChatStopReason {
  return mapResponsesStopReason(status, hasToolCalls, incompleteReason);
}

/**
 * Maps LM Studio responses API status values to the canonical ChatStopReason vocab.
 * Used by both the native chat and responses paths in lm-studio.ts.
 */
export function mapLmStudioStopReason(
  status: string | undefined,
  hasToolCalls: boolean,
  incompleteReason?: string | undefined,
): ChatStopReason {
  return mapResponsesStopReason(status, hasToolCalls, incompleteReason);
}
