import { revalidateProviderAttempt } from './attempt-guard.js';
import type OpenAI from 'openai';
import { createOpenAIClient } from './optional-openai.js';
import { ProviderError } from '../types/errors.js';
import type { ToolCall, ToolDefinition } from '../types/tools.js';
import { resolveOpenAIClientApiKey } from './openai-compat.js';
export { normalizeProviderError } from './provider-error.js';
import type {
  ChatRequest,
  ChatResponse,
  ContentPart,
  ProviderMessage,
} from './interface.js';
import { openAIResponsesReasoningBlocks } from './reasoning-blocks.js';
import { cancelResponseBody, readBoundedResponseText } from '../utils/bounded-response.js';

export type ResponsesInputItem =
  | { role: 'user'; content: Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string; detail: 'auto' }> }
  | { type: 'reasoning'; id?: string | undefined; summary?: readonly Record<string, unknown>[] | undefined; encrypted_content?: string | undefined }
  | { type: 'message'; role: 'assistant'; content: Array<{ type: 'output_text'; text: string; annotations: [] }>; status: 'completed'; id: string }
  | { type: 'function_call'; id: string; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string };

export type NativeChatOutputItem =
  | { type: 'message'; content?: string }
  | { type: 'reasoning'; content?: string }
  | { type: 'tool_call'; tool?: string; arguments?: Record<string, unknown> }
  | { type: 'invalid_tool_call'; reason?: string };

export type NativeChatResult = {
  output?: NativeChatOutputItem[] | undefined;
  stats?: {
    input_tokens?: number | undefined;
    output_tokens?: number | undefined;
    total_output_tokens?: number | undefined;
  };
};

export type NativeChatContext = {
  input: string | Array<Record<string, unknown>>;
};

export type LMStudioResponsesStream = AsyncIterable<unknown> & {
  finalResponse?: (() => Promise<Record<string, unknown>>) | undefined;
};

export type LMStudioResponsesClient = {
  create(
    params: Record<string, unknown>,
    options?: { signal?: AbortSignal; maxRetries?: number; beforeAttempt?: () => void | Promise<void> },
  ): Promise<LMStudioResponsesStream>;
};

export type NativeFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Build the LM Studio responses client.
 *
 * `openai` is an optionalDependency, so the client is built on the first
 * `create()` call rather than here, a static import plus a construction at
 * call time put the specifier on the module graph of everything that reaches
 * the LM Studio provider, and an absent optional package then took the whole
 * process down at module init (see utils/optional-dependency.ts). This
 * function's signature is unchanged; `create()` was already async, so the one
 * memoised construction now happens inside it, and when the package is absent
 * the returned promise rejects with an error naming it.
 */
export function createResponsesClient(
  baseURL: string,
  apiKey: string,
  defaultHeaders: Record<string, string> | undefined,
): LMStudioResponsesClient {
  let client: Promise<OpenAI> | undefined;
  const resolveClient = () => {
    client ??= createOpenAIClient({
      apiKey: resolveOpenAIClientApiKey(apiKey),
      baseURL,
      ...(defaultHeaders ? { defaultHeaders } : {}),
    });
    return client;
  };
  return {
    create: async (params, options) => {
      const resolved = await resolveClient();
      if (options?.beforeAttempt) await revalidateProviderAttempt(options.beforeAttempt);
      const { beforeAttempt: _guard, ...requestOptions } = options ?? {};
      return resolved.responses.create(params as never, requestOptions) as unknown as Promise<LMStudioResponsesStream>;
    },
  };
}

export function deriveNativeChatUrl(baseURL: string): string {
  const trimmed = baseURL.replace(/(?<!\/)\/+$/, '');
  const origin = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
  return `${origin}/api/v1/chat`;
}

export function toNativeChatInput(content: string | ContentPart[]): string | Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return content;
  return content.map((part) => (
    part.type === 'text'
      ? { type: 'message', content: part.text }
      : { type: 'image', data_url: `data:${part.mediaType};base64,${part.data}` }
  ));
}

export function buildResponsesTools(tools?: ToolDefinition[]): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
}

export function buildResponsesInput(messages: ProviderMessage[]): ResponsesInputItem[] {
  const input: ResponsesInputItem[] = [];
  let assistantIndex = 0;

  for (const message of messages) {
    if (message.role === 'user') {
      if (Array.isArray(message.content)) {
        input.push({
          role: 'user',
          content: message.content.map((part) => (
            part.type === 'text'
              ? { type: 'input_text', text: part.text }
              : { type: 'input_image', image_url: `data:${part.mediaType};base64,${part.data}`, detail: 'auto' }
          )),
        });
      } else {
        input.push({
          role: 'user',
          content: [{ type: 'input_text', text: message.content }],
        });
      }
      continue;
    }

    if (message.role === 'assistant') {
      for (const block of openAIResponsesReasoningBlocks(message.reasoningBlocks)) {
        input.push({
          type: 'reasoning',
          ...(block.id !== undefined ? { id: block.id } : {}),
          summary: [...block.summary],
          ...(block.encryptedContent !== undefined ? { encrypted_content: block.encryptedContent } : {}),
        });
      }
      if (message.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: message.content, annotations: [] }],
          status: 'completed',
          id: `msg_${assistantIndex++}`,
        });
      }
      for (const toolCall of message.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          id: `fc_${toolCall.id}`,
          call_id: toolCall.id,
          name: toolCall.name,
          arguments: JSON.stringify(toolCall.arguments),
        });
      }
      continue;
    }

    input.push({
      type: 'function_call_output',
      call_id: message.callId,
      output: message.content,
    });
  }

  return input;
}

export function buildResponsesReasoning(
  reasoningEffort: ChatRequest['reasoningEffort'],
): Record<string, unknown> | undefined {
  if (!reasoningEffort || reasoningEffort === 'instant') return undefined;
  return { effort: reasoningEffort, summary: 'auto' };
}

export function mapNativeReasoningEffort(
  reasoningEffort: ChatRequest['reasoningEffort'],
): 'off' | 'low' | 'medium' | 'high' | undefined {
  switch (reasoningEffort) {
    case 'instant':
      return 'off';
    case 'low':
    case 'medium':
    case 'high':
      return reasoningEffort;
    default:
      return undefined;
  }
}

export function extractNativeMessageText(output: NativeChatOutputItem[] | undefined): string {
  if (!Array.isArray(output)) return '';
  return output
    .filter((item): item is Extract<NativeChatOutputItem, { type: 'message' }> => item.type === 'message')
    .map((item) => item.content ?? '')
    .join('');
}

export const DEFAULT_MAX_LM_STUDIO_SSE_CHARS = 16 * 1024 * 1024;

export async function consumeSSE(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventType: string, payload: Record<string, unknown>) => void,
  maxBufferChars: number = DEFAULT_MAX_LM_STUDIO_SSE_CHARS,
): Promise<void> {
  if (!Number.isSafeInteger(maxBufferChars) || maxBufferChars <= 0) {
    throw new RangeError('LM Studio SSE maxBufferChars must be a positive safe integer');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = '';
  let currentData: string[] = [];
  let currentDataChars = 0;

  const flush = (): void => {
    if (!currentEvent || currentData.length === 0) {
      currentEvent = '';
      currentData = [];
      currentDataChars = 0;
      return;
    }
    const rawPayload = currentData.join('\n').trim();
    currentEvent = currentEvent.trim();
    currentData = [];
    currentDataChars = 0;
    if (!rawPayload || rawPayload === '[DONE]') {
      currentEvent = '';
      return;
    }
    const payload = JSON.parse(rawPayload) as Record<string, unknown>;
    const eventType = currentEvent;
    currentEvent = '';
    onEvent(eventType, payload);
  };

  const processLine = (line: string): void => {
    if (line.length > maxBufferChars) {
      throw new Error(`LM Studio SSE line exceeded ${maxBufferChars} characters`);
    }
    if (!line) {
      flush();
      return;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice('event:'.length).trim();
      return;
    }
    if (line.startsWith('data:')) {
      const value = line.slice('data:'.length).trim();
      currentDataChars += value.length + (currentData.length > 0 ? 1 : 0);
      if (currentDataChars > maxBufferChars) {
        throw new Error(`LM Studio SSE event data exceeded ${maxBufferChars} characters`);
      }
      currentData.push(value);
    }
  };

  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      if (buffer.length > maxBufferChars) {
        throw new Error(`LM Studio SSE line buffer exceeded ${maxBufferChars} characters`);
      }
      for (const line of lines) {
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.length > maxBufferChars) {
      throw new Error(`LM Studio SSE line buffer exceeded ${maxBufferChars} characters`);
    }
    if (buffer) {
      const lines = buffer.split(/\r?\n/);
      for (const line of lines) {
        processLine(line);
      }
    }
    flush();
  } finally {
    // A throwing handler or a malformed event releases the connection before the error propagates.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function buildHttpError(
  prefix: string,
  response: Response,
  provider: string,
  operation: string,
  phase: string,
): Promise<ProviderError> {
  const text = await readBoundedResponseText(response, 64 * 1024, prefix).catch(async () => {
    await cancelResponseBody(response);
    return '';
  });
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const error = toRecord(parsed['error']);
    if (Object.keys(error).length > 0) {
      const code = typeof error['code'] === 'string' ? `${error['code']}: ` : '';
      const message = typeof error['message'] === 'string' ? error['message'] : text;
      return new ProviderError(`${prefix} error ${response.status}: ${code}${message}`, {
        statusCode: response.status,
        provider,
        operation,
        phase,
      });
    }
  } catch {
    // fall through to raw body
  }
  return new ProviderError(`${prefix} error ${response.status}: ${text || response.statusText}`, {
    statusCode: response.status,
    provider,
    operation,
    phase,
  });
}

export function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}


