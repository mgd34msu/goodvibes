import type { ChatStopReason, StreamDelta } from './interface.js';
import type { AnthropicContentBlock } from './tool-formats.js';
import { mapAnthropicStopReason } from './stop-reason-maps.js';
import { fromAnthropicContent, toolCallArgumentFields } from './tool-formats.js';
import { logger } from '../utils/logger.js';
import { SseLineBuffer } from './sse-line-buffer.js';
import { ProviderError } from '../types/errors.js';

/** Anthropic SSE event shape (wire format from both direct API and compat endpoints). */
export interface AnthropicSSEEvent {
  type: string;
  error?: { type?: string; message?: string };
  index?: number | undefined;
  delta?: {
    type?: string | undefined;
    text?: string | undefined;
    thinking?: string | undefined;
    signature?: string | undefined;
    partial_json?: string | undefined;
    stop_reason?: string | null | undefined;
  };
  content_block?: {
    type: string;
    id?: string | undefined;
    name?: string | undefined;
    thinking?: string | undefined;
    signature?: string | undefined;
    data?: string | undefined;
  };
  message?: {
    usage?: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number | undefined;
      cache_creation_input_tokens?: number | undefined;
      cache_creation?: AnthropicCacheCreation | undefined;
    };
  };
  usage?: {
    input_tokens?: number | undefined;
    output_tokens?: number | undefined;
    cache_read_input_tokens?: number | undefined;
    cache_creation_input_tokens?: number | undefined;
    cache_creation?: AnthropicCacheCreation | undefined;
  };
}

/** Cache writes split by lifetime; a one-hour write is billed at a higher rate than a five-minute one. */
export interface AnthropicCacheCreation {
  ephemeral_5m_input_tokens?: number | undefined;
  ephemeral_1h_input_tokens?: number | undefined;
}

/** The one-hour share of a cache write, when the usage reports the split. */
export function oneHourCacheWriteTokens(usage: { readonly cache_creation?: unknown } | undefined): number | undefined {
  const split = usage?.cache_creation;
  if (!split || typeof split !== 'object') return undefined;
  const tokens = (split as AnthropicCacheCreation).ephemeral_1h_input_tokens;
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : undefined;
}

/** The usage field for a one-hour cache write count, absent when there was none. */
export function withOneHourCacheWrites(tokens: number | undefined): { cacheWriteLongTokens?: number } {
  return tokens !== undefined && tokens > 0 ? { cacheWriteLongTokens: tokens } : {};
}

/** Mutable accumulator for a single Anthropic streaming response. */
export interface AnthropicSSEState {
  responseText: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of cacheWriteTokens written with the one-hour lifetime. */
  cacheWriteLongTokens: number;
  rawStopReason: string | undefined;
  stopReason: ChatStopReason;
  messageStopped: boolean;
  toolBlocks: Map<number, { id: string; name: string; args: string }>;
  thinkingBlocks: Map<number, { type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }>;
}

/** Create a fresh zero-valued SSE accumulator. */
export function createAnthropicSSEState(): AnthropicSSEState {
  return {
    responseText: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWriteLongTokens: 0,
    rawStopReason: undefined,
    stopReason: 'unknown',
    messageStopped: false,
    toolBlocks: new Map(),
    thinkingBlocks: new Map(),
  };
}

/**
 * Dispatch one Anthropic SSE event into the accumulator.
 * Mutates state in place and calls onDelta for real-time delivery.
 */
export function processAnthropicSSEEvent(
  event: AnthropicSSEEvent,
  state: AnthropicSSEState,
  onDelta: ((delta: StreamDelta) => void) | undefined,
  providerLabel = 'Anthropic',
): void {
  if (event.type === 'error') {
    const statuses: Readonly<Record<string, number>> = {
      overloaded_error: 529, rate_limit_error: 429, api_error: 500,
      authentication_error: 401, permission_error: 403, invalid_request_error: 400,
      not_found_error: 404, request_too_large: 413,
    };
    throw new ProviderError(event.error?.message ?? 'Anthropic stream failed', {
      statusCode: statuses[event.error?.type ?? ''] ?? 502,
      provider: providerLabel, operation: 'chat', phase: 'response',
    });
  } else if (event.type === 'message_stop') {
    state.messageStopped = true;
  } else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
    const idx = event.index ?? 0;
    state.toolBlocks.set(idx, {
      id: event.content_block.id ?? '',
      name: event.content_block.name ?? '',
      args: '',
    });
    if (onDelta) {
      onDelta({ toolCalls: [{ index: idx, id: event.content_block.id, name: event.content_block.name }] });
    }
  } else if (event.type === 'content_block_start' && event.content_block?.type === 'thinking') {
    const idx = event.index ?? 0;
    state.thinkingBlocks.set(idx, {
      type: 'thinking',
      thinking: event.content_block.thinking ?? '',
      signature: event.content_block.signature ?? '',
    });
  } else if (event.type === 'content_block_start' && event.content_block?.type === 'redacted_thinking') {
    const idx = event.index ?? 0;
    if (typeof event.content_block.data === 'string' && event.content_block.data.length > 0) {
      state.thinkingBlocks.set(idx, {
        type: 'redacted_thinking',
        data: event.content_block.data,
      });
    }
  } else if (event.type === 'content_block_delta') {
    const idx = event.index ?? 0;
    if (event.delta?.type === 'text_delta' && event.delta.text) {
      state.responseText += event.delta.text;
      if (onDelta) onDelta({ content: event.delta.text });
    } else if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
      const existing = state.thinkingBlocks.get(idx);
      if (existing && existing.type === 'thinking') {
        existing.thinking += event.delta.thinking;
      } else if (!existing) {
        state.thinkingBlocks.set(idx, { type: 'thinking', thinking: event.delta.thinking, signature: '' });
      }
      if (onDelta) onDelta({ reasoning: event.delta.thinking });
    } else if (event.delta?.type === 'signature_delta' && event.delta.signature) {
      const existing = state.thinkingBlocks.get(idx);
      if (existing && existing.type === 'thinking') {
        existing.signature += event.delta.signature;
      }
    } else if (event.delta?.type === 'input_json_delta' && event.delta.partial_json) {
      const block = state.toolBlocks.get(idx);
      if (block) block.args += event.delta.partial_json;
      if (onDelta) {
        onDelta({ toolCalls: [{ index: idx, arguments: event.delta.partial_json }] });
      }
    }
  } else if (event.type === 'message_delta') {
    if (event.delta?.stop_reason) {
      state.rawStopReason = event.delta.stop_reason;
      state.stopReason = mapAnthropicStopReason(state.rawStopReason);
    }
    if (event.usage?.output_tokens) state.outputTokens = event.usage.output_tokens;
    if (event.usage?.cache_read_input_tokens != null) state.cacheReadTokens = event.usage.cache_read_input_tokens;
    if (event.usage?.cache_creation_input_tokens != null) state.cacheWriteTokens = event.usage.cache_creation_input_tokens;
    const deltaLong = oneHourCacheWriteTokens(event.usage);
    if (deltaLong !== undefined) state.cacheWriteLongTokens = deltaLong;
  } else if (event.type === 'message_start') {
    if (event.message?.usage) {
      state.inputTokens = event.message.usage.input_tokens;
      state.outputTokens = event.message.usage.output_tokens;
      state.cacheReadTokens = event.message.usage.cache_read_input_tokens ?? 0;
      state.cacheWriteTokens = event.message.usage.cache_creation_input_tokens ?? 0;
      state.cacheWriteLongTokens = oneHourCacheWriteTokens(event.message.usage) ?? 0;
    }
  }
}

/**
 * Read an Anthropic SSE stream to completion, dispatching each event through
 * processAnthropicSSEEvent. Uses SseLineBuffer for correct CRLF handling.
 *
 * @param reader       ReadableStream reader from the fetch response body.
 * @param state        Accumulator to mutate (created with createAnthropicSSEState).
 * @param onDelta      Optional streaming delta callback.
 * @param providerLabel Used in warn logs, e.g. 'Anthropic' or 'AnthropicCompat(my-proxy)'.
 */
export async function readAnthropicSSEStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: AnthropicSSEState,
  onDelta: ((delta: StreamDelta) => void) | undefined,
  providerLabel: string,
): Promise<void> {
  const sseBuffer = new SseLineBuffer();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const line of sseBuffer.feed(value)) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (!data || data === '[DONE]') continue;
        let event: AnthropicSSEEvent;
        try {
          event = JSON.parse(data) as AnthropicSSEEvent;
        } catch {
          logger.warn(`${providerLabel} SSE: failed to parse JSON chunk`, {
            chunkPreview: data.slice(0, 200),
            chunkLength: data.length,
          });
          continue;
        }
        processAnthropicSSEEvent(event, state, onDelta, providerLabel);
      }
    }
    // Drain any bytes left after the last newline: servers (notably home-grown
    // anthropic-compat proxies) may close the connection right after a final
    // `data: {...}` line with no trailing newline, which would otherwise drop the
    // closing message_delta (stop_reason + usage). flush() returns [] for
    // newline-terminated streams, so this is a no-op for compliant servers.
    for (const line of sseBuffer.flush()) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (!data || data === '[DONE]') continue;
      let event: AnthropicSSEEvent;
      try {
        event = JSON.parse(data) as AnthropicSSEEvent;
      } catch {
        logger.warn(`${providerLabel} SSE: failed to parse JSON chunk`, {
          chunkPreview: data.slice(0, 200),
          chunkLength: data.length,
        });
        continue;
      }
      processAnthropicSSEEvent(event, state, onDelta, providerLabel);
    }
    if (!state.messageStopped) throw new ProviderError(`${providerLabel} stream ended before message_stop`, {
      statusCode: 502, provider: providerLabel, operation: 'chat', phase: 'response',
    });
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Assemble the final content + toolCalls from accumulated streaming state.
 * Sorts tool blocks by stream index, parses JSON arguments, and calls
 * fromAnthropicContent to produce the canonical response shape.
 *
 * @param fallbackBlocks Used by the SDK provider: if no streaming content was
 *   accumulated, fall back to finalMessage.content instead of returning empty.
 */
export function assembleAnthropicContentBlocks(
  toolBlocks: Map<number, { id: string; name: string; args: string }>,
  responseText: string,
  providerName: string,
  fallbackBlocks?: AnthropicContentBlock[],
  thinkingBlocks?: Map<number, { type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }>,
): ReturnType<typeof fromAnthropicContent> {
  const contentBlocks: AnthropicContentBlock[] = [];
  const argumentErrors = new Map<string, string>();
  if (thinkingBlocks && thinkingBlocks.size > 0) {
    for (const [, block] of [...thinkingBlocks.entries()].sort(([a], [b]) => a - b)) {
      if (block.type === 'thinking') {
        if (block.signature) {
          contentBlocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature });
        }
      } else if (block.data) {
        contentBlocks.push({ type: 'redacted_thinking', data: block.data });
      }
    }
  }
  if (responseText) {
    contentBlocks.push({ type: 'text', text: responseText } as AnthropicContentBlock);
  }
  for (const [, block] of [...toolBlocks.entries()].sort(([a], [b]) => a - b)) {
    const fields = toolCallArgumentFields(block.args, {
      provider: providerName,
      toolName: block.name,
      callId: block.id,
    });
    if (fields.argumentError !== undefined) argumentErrors.set(block.id, fields.argumentError);
    contentBlocks.push({
      type: 'tool_use',
      id: block.id,
      name: block.name,
      input: fields.arguments,
    } as AnthropicContentBlock);
  }
  const target = contentBlocks.length > 0 ? contentBlocks : (fallbackBlocks ?? []);
  const assembled = fromAnthropicContent(target);
  if (argumentErrors.size === 0) return assembled;
  return {
    ...assembled,
    toolCalls: assembled.toolCalls.map((call) => {
      const argumentError = argumentErrors.get(call.id);
      return argumentError === undefined ? call : { ...call, argumentError };
    }),
  };
}
