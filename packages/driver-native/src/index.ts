import { randomUUID } from 'node:crypto';
import type { AttachmentRecord, DriverStatusRecord, ReasoningEffort } from '@goodvibes/contracts';
import {
  inferProviderFamily,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  getToolJsonSchema,
  jsonSchemaToGeminiSchema,
  type CoreToolDefinition,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  estimateCostUsd,
  getModelPricing,
  REASONING_BUDGET_TOKENS,
  type BuiltinProviderSpec,
} from './provider-catalog.ts';

export {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  estimateCostUsd,
  getModelPricing,
  REASONING_BUDGET_TOKENS,
  type BuiltinProviderSpec,
  type ModelPricing,
  type ProviderProtocol,
} from './provider-catalog.ts';

export type NativeProviderKind = 'openai' | 'openai-responses' | 'anthropic' | 'google' | 'openrouter' | 'ollama' | 'custom';

export interface NativeProviderEndpoint {
  readonly kind: NativeProviderKind;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export interface ThinkingBlockRecord {
  readonly thinking: string;
  readonly signature?: string | undefined;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NativeDriverOptions {
  readonly tools: ToolRegistry;
  readonly exposure?: ExposureTracker | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly maxToolRounds?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
  attachments?: readonly AttachmentRecord[] | undefined;
}

interface ParsedLlmResponse {
  readonly text: string;
  readonly thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown> }>;
  readonly usage?: DriverTurnUsage | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 529]);

function lookupCredential(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): string | undefined {
  if (!key) return undefined;
  return secretResolver?.(key)?.trim() || env[key]?.trim() || undefined;
}

export function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): NativeProviderEndpoint | undefined {
  const slashIdx = model.indexOf('/');
  const prefix = slashIdx > 0 ? model.slice(0, slashIdx).toLowerCase() : undefined;

  if (prefix) {
    const spec = BUILTIN_PROVIDER_MAP.get(prefix);
    if (spec) {
      const baseUrl = (spec.baseUrlEnv ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
      const apiKey =
        lookupCredential(spec.apiKeyEnv, env, secretResolver)
        ?? lookupCredential(spec.altApiKeyEnv, env, secretResolver)
        ?? (spec.localOnly ? 'local' : undefined);
      const kind: NativeProviderKind =
        spec.id === 'openai-codex'
          ? 'openai-responses'
          : spec.protocol === 'anthropic'
            ? 'anthropic'
            : spec.protocol === 'gemini'
              ? 'google'
              : spec.id === 'openrouter'
                ? 'openrouter'
                : spec.id === 'ollama'
                  ? 'ollama'
                  : spec.id === 'openai'
                    ? 'openai'
                    : 'custom';
      return { kind, baseUrl, apiKey };
    }
  }

  const family = inferProviderFamily(model);
  if (family === 'anthropic') {
    return {
      kind: 'anthropic',
      baseUrl: env['ANTHROPIC_BASE_URL'] ?? 'https://api.anthropic.com',
      apiKey: lookupCredential('ANTHROPIC_API_KEY', env, secretResolver),
    };
  }
  if (family === 'google') {
    return {
      kind: 'google',
      baseUrl: env['GEMINI_BASE_URL'] ?? 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: lookupCredential('GEMINI_API_KEY', env, secretResolver) ?? lookupCredential('GOOGLE_API_KEY', env, secretResolver),
    };
  }
  return {
    kind: 'openai',
    baseUrl: env['OPENAI_BASE_URL'] ?? 'https://api.openai.com/v1',
    apiKey: lookupCredential('OPENAI_API_KEY', env, secretResolver) ?? lookupCredential('OPENAI_CODEX_ACCESS_TOKEN', env, secretResolver),
  };
}

function stripProviderPrefix(model: string): string {
  const idx = model.indexOf('/');
  return idx === -1 ? model : model.slice(idx + 1);
}

/** Compact older middle turns when conversation character budget is exceeded. */
export function compactConversationHistory(
  messages: ConversationMessage[],
  maxChars: number,
): ConversationMessage[] {
  const total = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (total <= maxChars || messages.length <= 6) return messages;
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  let splitIdx = Math.max(0, nonSystem.length - 4);
  // Walk back so the retained tail always starts on a 'user' turn (never orphaned 'tool' or 'assistant')
  while (splitIdx > 0 && nonSystem[splitIdx]?.role !== 'user') {
    splitIdx -= 1;
  }
  const keepTail = nonSystem.slice(splitIdx);
  const dropped = nonSystem.slice(0, splitIdx);
  if (dropped.length === 0) return messages;
  const summaryLines = dropped
    .slice(-12)
    .map((m) => `[${m.role}] ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`);
  return [
    ...system,
    {
      role: 'system',
      content: `Earlier conversation summary (${dropped.length} compacted messages):\n${summaryLines.join('\n')}`,
    },
    ...keepTail,
  ];
}

function openAiToolSchemas(tools: readonly CoreToolDefinition[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: getToolJsonSchema(t),
    },
  }));
}

async function readSseLines(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      if (buf.length > MAX_SSE_BUFFER_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Provider SSE stream exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload && payload !== '[DONE]') onData(payload);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchWithRetry(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  options: { readonly maxRetries: number; readonly baseDelayMs: number; readonly signal: AbortSignal },
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= options.maxRetries; attempt += 1) {
    if (options.signal.aborted) throw new Error('Request aborted');
    try {
      const resp = await fetchImpl(url, init);
      if (!RETRYABLE_HTTP_STATUSES.has(resp.status) || attempt === options.maxRetries) {
        return resp;
      }
      await resp.body?.cancel().catch(() => {});
    } catch (err) {
      lastErr = err;
      if (attempt === options.maxRetries || options.signal.aborted) throw err;
    }
    const delayMs = options.baseDelayMs * (2 ** attempt);
    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        const onAbort = (): void => { clearTimeout(timer); reject(new Error('Request aborted')); };
        options.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Provider request failed after retries');
}

async function callOpenAiCompatible(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
  const wireMessages = messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId ?? 'call', content: m.content };
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
    }
    if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }];
      for (const att of m.attachments) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ type: 'image_url', image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` } });
        }
      }
      return { role: 'user', content: parts };
    }
    return { role: m.role, content: m.content };
  });

  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model),
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0 ? { tools: openAiToolSchemas(tools) } : {}),
  };
  if (reasoningEffort && reasoningEffort !== 'none') {
    bodyObj['reasoning_effort'] = reasoningEffort === 'max' ? 'high' : reasoningEffort;
  }

  const resp = await fetchWithRetry(
    fetchImpl,
    `${endpoint.baseUrl.replace(/\/$/, '')}/chat/completions`,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal },
  );
  if (!resp.ok) {
    const errBody = redactLocalText(await resp.text(), endpoint.apiKey ? [endpoint.apiKey] : []);
    throw new Error(`Provider ${endpoint.kind} HTTP ${resp.status}: ${errBody.slice(0, 400)}`);
  }

  const contentType = resp.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !resp.body) {
    const json = (await resp.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const msg = json.choices?.[0]?.message;
    if (msg?.reasoning_content) callbacks.onThinkingDelta?.(msg.reasoning_content);
    const text = msg?.content ?? '';
    if (text) callbacks.onDelta(text);
    const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>; } catch { /* fallback */ }
      return { id: tc.id ?? randomUUID(), name: tc.function?.name ?? '', args };
    });
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const cacheReadTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      text,
      toolCalls,
      usage: json.usage
        ? { inputTokens, outputTokens, cacheReadTokens, costUsd: estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens) }
        : undefined,
    };
  }

  let text = '';
  const pendingTools = new Map<number, { id: string; name: string; args: string }>();
  let usage: DriverTurnUsage | undefined;

  await readSseLines(resp.body, (data) => {
    try {
      const chunk = JSON.parse(data) as {
        choices?: Array<{
          delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      if (chunk.usage) {
        const inputTokens = chunk.usage.prompt_tokens ?? 0;
        const outputTokens = chunk.usage.completion_tokens ?? 0;
        const cacheReadTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        usage = {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          costUsd: estimateCostUsd(model, inputTokens, outputTokens, cacheReadTokens),
        };
      }
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.reasoning_content) {
        callbacks.onThinkingDelta?.(delta.reasoning_content);
      }
      if (delta?.content) {
        text += delta.content;
        callbacks.onDelta(delta.content);
      }
      for (const tc of delta?.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const entry = pendingTools.get(idx) ?? { id: tc.id ?? randomUUID(), name: '', args: '' };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.name += tc.function.name;
        if (tc.function?.arguments) entry.args += tc.function.arguments;
        pendingTools.set(idx, entry);
      }
    } catch {
      // ignore malformed SSE chunk
    }
  });

  const toolCalls = [...pendingTools.values()].map((tc) => {
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(tc.args || '{}') as Record<string, unknown>; } catch { /* fallback */ }
    return { id: tc.id, name: tc.name, args };
  });

  return { text, toolCalls, usage };
}

async function callAnthropic(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
): Promise<ParsedLlmResponse> {
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const wireMessages: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.toolCallId ?? 'call', content: m.content };
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(block);
      } else {
        wireMessages.push({ role: 'user', content: [block] });
      }
    } else if (m.role === 'assistant') {
      const signedThinking = (m.thinkingBlocks ?? []).filter((tb) => Boolean(tb.signature));
      if ((m.toolCalls && m.toolCalls.length > 0) || signedThinking.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        // Preserve ONLY signed thinking blocks on assistant turns (Anthropic API rejects unsigned thinking blocks with HTTP 400)
        for (const tb of signedThinking) {
          blocks.push({
            type: 'thinking',
            thinking: tb.thinking,
            signature: tb.signature,
          });
        }
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          let input: Record<string, unknown> = {};
          try { input = JSON.parse(tc.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
        }
        if (blocks.length > 0) {
          wireMessages.push({ role: 'assistant', content: blocks });
        }
      } else if (m.content) {
        wireMessages.push({ role: 'assistant', content: m.content });
      }
    } else if (m.role === 'user') {
      const userBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }];
      for (const att of m.attachments ?? []) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          userBlocks.push({
            type: 'image',
            source: { type: 'base64', media_type: att.mimeType, data: att.dataBase64 },
          });
        }
      }
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user') {
        const blocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }];
        blocks.push(...userBlocks);
        prev.content = blocks;
      } else {
        wireMessages.push({ role: 'user', content: userBlocks.length === 1 ? m.content : userBlocks });
      }
    } else {
      wireMessages.push({ role: m.role, content: m.content });
    }
  }

  const pricing = getModelPricing(model);
  const thinkingBudget = reasoningEffort ? REASONING_BUDGET_TOKENS[reasoningEffort] : 0;
  const maxTokens = Math.max(pricing.maxOutputTokens, thinkingBudget > 0 ? thinkingBudget + 4096 : pricing.maxOutputTokens);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey;

  const toolPayload = tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: getToolJsonSchema(t),
    ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));

  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model),
    max_tokens: maxTokens,
    stream: true,
    ...(systemText ? { system: [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }] } : {}),
    messages: wireMessages,
    ...(toolPayload.length > 0 ? { tools: toolPayload } : {}),
    ...(thinkingBudget > 0 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
  };

  const base = endpoint.baseUrl.replace(/\/$/, '');
  let isVertexAnthropic = false;
  try {
    const h = new URL(base).hostname.toLowerCase();
    isVertexAnthropic = h === 'aiplatform.googleapis.com' || h.endsWith('.aiplatform.googleapis.com');
  } catch {
    isVertexAnthropic = false;
  }
  const modelName = stripProviderPrefix(model);
  const anthropicUrl = isVertexAnthropic
    ? `${base}/publishers/anthropic/models/${encodeURIComponent(modelName)}:streamRawPredict`
    : `${base}/v1/messages`;
  if (isVertexAnthropic) {
    if (endpoint.apiKey) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
    delete headers['x-api-key'];
    delete headers['anthropic-version'];
    bodyObj['anthropic_version'] = 'vertex-2023-10-16';
    delete bodyObj['model'];
  }

  const resp = await fetchWithRetry(
    fetchImpl,
    anthropicUrl,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal },
  );
  if (!resp.ok) {
    throw new Error(`Anthropic HTTP ${resp.status}: ${redactLocalText(await resp.text(), endpoint.apiKey ? [endpoint.apiKey] : []).slice(0, 400)}`);
  }

  let text = '';
  const thinkingBlocks: ThinkingBlockRecord[] = [];
  let activeThinking: { thinking: string; signature: string } | null = null;
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  let activeTool: { id: string; name: string; json: string } | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;

  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number } };
          usage?: { output_tokens?: number };
          content_block?: { type?: string; id?: string; name?: string; thinking?: string; signature?: string };
          delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string };
        };
        if (ev.type === 'message_start' && ev.message?.usage) {
          inputTokens = ev.message.usage.input_tokens ?? inputTokens;
          cacheReadTokens = ev.message.usage.cache_read_input_tokens ?? cacheReadTokens;
        } else if (ev.type === 'message_delta' && ev.usage?.output_tokens) {
          outputTokens = ev.usage.output_tokens;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
          activeThinking = {
            thinking: ev.content_block.thinking ?? '',
            signature: ev.content_block.signature ?? '',
          };
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          activeTool = {
            id: ev.content_block.id ?? randomUUID(),
            name: ev.content_block.name ?? '',
            json: '',
          };
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
            if (!activeThinking) activeThinking = { thinking: '', signature: '' };
            activeThinking.thinking += ev.delta.thinking;
            callbacks.onThinkingDelta?.(ev.delta.thinking);
          } else if (ev.delta?.type === 'signature_delta' && ev.delta.signature) {
            if (!activeThinking) activeThinking = { thinking: '', signature: '' };
            activeThinking.signature += ev.delta.signature;
          } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
            text += ev.delta.text;
            callbacks.onDelta(ev.delta.text);
          } else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json && activeTool) {
            activeTool.json += ev.delta.partial_json;
          }
        } else if (ev.type === 'content_block_stop') {
          if (activeThinking) {
            thinkingBlocks.push({
              thinking: activeThinking.thinking,
              ...(activeThinking.signature ? { signature: activeThinking.signature } : {}),
            });
            activeThinking = null;
          } else if (activeTool) {
            let args: Record<string, unknown> = {};
            try { args = JSON.parse(activeTool.json || '{}') as Record<string, unknown>; } catch { /* ignore */ }
            toolCalls.push({ id: activeTool.id, name: activeTool.name, args });
            activeTool = null;
          }
        }
      } catch {
        // ignore malformed chunk
      }
    });
  } else {
    const json = (await resp.json()) as {
      content?: Array<{ type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
    };
    for (const block of json.content ?? []) {
      if (block.type === 'thinking' && block.thinking) {
        thinkingBlocks.push({
          thinking: block.thinking,
          ...(block.signature ? { signature: block.signature } : {}),
        });
        callbacks.onThinkingDelta?.(block.thinking);
      } else if (block.type === 'text' && block.text) {
        text += block.text;
        callbacks.onDelta(block.text);
      } else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({ id: block.id ?? randomUUID(), name: block.name, args: block.input ?? {} });
      }
    }
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
    cacheReadTokens = json.usage?.cache_read_input_tokens ?? 0;
  }

  // Anthropic's `input_tokens` excludes `cache_read_input_tokens`; sum them to match inclusive `estimateCostUsd` convention
  const totalInputTokens = inputTokens + cacheReadTokens;
  return {
    text,
    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
    toolCalls,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens,
      cacheReadTokens,
      costUsd: estimateCostUsd(model, totalInputTokens, outputTokens, cacheReadTokens),
    },
  };
}

/** OpenAI Codex / Responses API (`/responses`) streaming adapter. */
async function callOpenAiResponses(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
  const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const inputItems: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      inputItems.push({ type: 'function_call_output', call_id: m.toolCallId ?? 'call', output: m.content });
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      if (m.content) inputItems.push({ role: 'assistant', content: m.content });
      for (const tc of m.toolCalls) {
        inputItems.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
      }
    } else if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [{ type: 'input_text', text: m.content }];
      for (const att of m.attachments) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ type: 'input_image', image_url: `data:${att.mimeType};base64,${att.dataBase64}` });
        }
      }
      inputItems.push({ role: 'user', content: parts });
    } else {
      inputItems.push({ role: m.role, content: m.content });
    }
  }
  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model),
    ...(instructions ? { instructions } : {}),
    input: inputItems,
    stream: true,
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: getToolJsonSchema(t),
          })),
        }
      : {}),
    ...(reasoningEffort && reasoningEffort !== 'none'
      ? { reasoning: { effort: reasoningEffort === 'max' ? 'high' : reasoningEffort } }
      : {}),
  };

  const resp = await fetchWithRetry(
    fetchImpl,
    `${endpoint.baseUrl.replace(/\/$/, '')}/responses`,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal },
  );
  if (!resp.ok) {
    throw new Error(`OpenAI Responses HTTP ${resp.status}: ${redactLocalText(await resp.text(), endpoint.apiKey ? [endpoint.apiKey] : []).slice(0, 400)}`);
  }

  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  const fnAccum = new Map<string, { id: string; name: string; args: string }>();
  let inputTokens = 0;
  let outputTokens = 0;

  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          delta?: string;
          item_id?: string;
          item?: { id?: string; call_id?: string; type?: string; name?: string; arguments?: string };
          response?: { usage?: { input_tokens?: number; output_tokens?: number } };
        };
        if (ev.type === 'response.output_text.delta' && ev.delta) {
          text += ev.delta;
          callbacks.onDelta(ev.delta);
        } else if (ev.type === 'response.reasoning_summary_text.delta' && ev.delta) {
          callbacks.onThinkingDelta?.(ev.delta);
        } else if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') {
          const key = ev.item.id ?? ev.item.call_id ?? randomUUID();
          fnAccum.set(key, { id: ev.item.call_id ?? key, name: ev.item.name ?? '', args: ev.item.arguments ?? '' });
        } else if (ev.type === 'response.function_call_arguments.delta' && ev.item_id && ev.delta) {
          const acc = fnAccum.get(ev.item_id);
          if (acc) acc.args += ev.delta;
        } else if (ev.type === 'response.completed' && ev.response?.usage) {
          inputTokens = ev.response.usage.input_tokens ?? inputTokens;
          outputTokens = ev.response.usage.output_tokens ?? outputTokens;
        }
      } catch { /* ignore */ }
    });
    for (const acc of fnAccum.values()) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(acc.args || '{}') as Record<string, unknown>; } catch { /* ignore */ }
      if (acc.name) toolCalls.push({ id: acc.id, name: acc.name, args });
    }
  } else {
    const json = (await resp.json()) as {
      output_text?: string;
      output?: Array<{ type?: string; call_id?: string; name?: string; arguments?: string; content?: Array<{ type?: string; text?: string }> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    if (json.output_text) {
      text = json.output_text;
      callbacks.onDelta(text);
    }
    for (const item of json.output ?? []) {
      if (item.type === 'function_call' && item.name) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(item.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
        toolCalls.push({ id: item.call_id ?? randomUUID(), name: item.name, args });
      } else if (!json.output_text && item.type === 'message') {
        for (const c of item.content ?? []) {
          if (c.text) { text += c.text; callbacks.onDelta(c.text); }
        }
      }
    }
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
  }

  return {
    text,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: estimateCostUsd(model, inputTokens, outputTokens),
    },
  };
}

/** Exchange a GitHub OAuth token for a short-lived GitHub Copilot API session token. */
export async function exchangeCopilotToken(
  githubToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly token: string; readonly expiresAt: number }> {
  const resp = await fetchImpl('https://api.github.com/copilot_internal/v2/token', {
    method: 'GET',
    redirect: 'error',
    headers: {
      authorization: `token ${githubToken.trim()}`,
      accept: 'application/json',
      'user-agent': 'GoodVibes/4.0',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`GitHub Copilot token exchange failed: HTTP ${resp.status}`);
  const data = (await resp.json()) as { token?: string; expires_at?: number };
  if (!data.token) throw new Error('GitHub Copilot token exchange returned empty token');
  return { token: data.token, expiresAt: (data.expires_at ?? Math.floor(Date.now() / 1000) + 1500) * 1000 };
}

/** Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub / OpenAI device auth). */
export async function startDeviceCodeOAuth(
  input: { readonly deviceAuthUrl: string; readonly clientId: string; readonly scope?: string | undefined },
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly deviceCode: string; readonly userCode: string; readonly verificationUri: string; readonly intervalSec: number; readonly expiresInSec: number }> {
  const parsedAuthUrl = fetchImpl === fetch
    ? await assertSafePublicHttpUrlResolved(input.deviceAuthUrl.trim())
    : assertSafePublicHttpUrl(input.deviceAuthUrl.trim());
  if (parsedAuthUrl.protocol !== 'https:') {
    throw new Error('OAuth deviceAuthUrl must use https://');
  }
  const resp = await fetchImpl(parsedAuthUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: input.clientId, ...(input.scope ? { scope: input.scope } : {}) }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`OAuth device code request failed: HTTP ${resp.status}`);
  const data = (await resp.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error('OAuth device code response missing required fields');
  }
  const parsedVerify = fetchImpl === fetch
    ? await assertSafePublicHttpUrlResolved(data.verification_uri)
    : assertSafePublicHttpUrl(data.verification_uri);
  if (parsedVerify.protocol !== 'https:') {
    throw new Error('OAuth verification_uri must use https://');
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: parsedVerify.toString(),
    intervalSec: data.interval ?? 5,
    expiresInSec: data.expires_in ?? 900,
  };
}

async function callGemini(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
): Promise<ParsedLlmResponse> {
  const modelId = stripProviderPrefix(model);
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');

  // Proper Gemini multi-turn encoding: functionCall on model turns, functionResponse on tool turns, inlineData for images
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
        parts.push({ functionCall: { name: tc.name, args } });
      }
      if (parts.length === 0) parts.push({ text: '' });
      contents.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      const part = {
        functionResponse: {
          name: m.toolName ?? 'tool',
          response: { content: m.content },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user' && prev.parts.some((p) => 'functionResponse' in p)) {
        prev.parts.push(part);
      } else {
        contents.push({ role: 'user', parts: [part] });
      }
    } else {
      const parts: Array<Record<string, unknown>> = [{ text: m.content }];
      for (const att of m.attachments ?? []) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ inlineData: { mimeType: att.mimeType, data: att.dataBase64 } });
        }
      }
      // Merge consecutive `user` turns to satisfy Gemini's alternating-role constraint
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user') {
        prev.parts.push(...parts);
      } else {
        contents.push({ role: 'user', parts });
      }
    }
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey;
  const thinkingBudget = reasoningEffort ? REASONING_BUDGET_TOKENS[reasoningEffort] : 0;

  const bodyObj: Record<string, unknown> = {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(thinkingBudget > 0 ? { generationConfig: { thinkingConfig: { thinkingBudget } } } : {}),
    ...(tools.length > 0
      ? {
          tools: [{
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: jsonSchemaToGeminiSchema(getToolJsonSchema(t)),
            })),
          }],
        }
      : {}),
  };

  const resp = await fetchWithRetry(
    fetchImpl,
    url,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal },
  );
  if (!resp.ok) {
    throw new Error(`Gemini HTTP ${resp.status}: ${redactLocalText(await resp.text(), endpoint.apiKey ? [endpoint.apiKey] : []).slice(0, 400)}`);
  }

  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const consumeChunk = (chunk: {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  }): void => {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) {
        if (part.thought) {
          callbacks.onThinkingDelta?.(part.text);
        } else {
          text += part.text;
          callbacks.onDelta(part.text);
        }
      }
      if (part.functionCall?.name) {
        toolCalls.push({
          id: randomUUID(),
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
        });
      }
    }
    if (chunk.usageMetadata) {
      inputTokens = chunk.usageMetadata.promptTokenCount ?? inputTokens;
      outputTokens = chunk.usageMetadata.candidatesTokenCount ?? outputTokens;
    }
  };
  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try { consumeChunk(JSON.parse(data) as Parameters<typeof consumeChunk>[0]); } catch { /* ignore */ }
    });
  } else {
    const json = (await resp.json()) as Parameters<typeof consumeChunk>[0] | Array<Parameters<typeof consumeChunk>[0]>;
    for (const item of Array.isArray(json) ? json : [json]) consumeChunk(item);
  }
  return {
    text,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: estimateCostUsd(model, inputTokens, outputTokens),
    },
  };
}

export class NativeAgentDriver implements AgentDriver {
  readonly id = 'native' as const;
  readonly displayName = 'GoodVibes Native';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: false,
  } as const;

  constructor(private readonly options: NativeDriverOptions) {}

  /** Return all 50 built-in providers with live configured status (secret store + env). */
  listProviders(): Array<BuiltinProviderSpec & { readonly configured: boolean }> {
    const env = this.options.env ?? process.env;
    return BUILTIN_PROVIDERS.map((p) => {
      const hasKey = Boolean(
        lookupCredential(p.apiKeyEnv, env, this.options.secretResolver)
        || lookupCredential(p.altApiKeyEnv, env, this.options.secretResolver)
        || (p.localOnly && p.baseUrlEnv && env[p.baseUrlEnv]),
      );
      return { ...p, configured: hasKey };
    });
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const providers = this.listProviders();
    const configuredModels: string[] = [];
    for (const p of providers) {
      if (p.configured) configuredModels.push(...p.defaultModels);
    }
    return {
      id: 'native',
      displayName: this.displayName,
      installed: true,
      authenticated: configuredModels.length > 0 || Boolean(this.options.resolveEndpoint),
      models: configuredModels.length > 0
        ? configuredModels
        : ['openai/gpt-5.4', 'openai/gpt-4.1', 'anthropic/claude-sonnet-4-6', 'google/gemini-2.5-pro'],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const maxRounds = this.options.maxToolRounds ?? 24;
    const maxChars = this.options.maxContextChars ?? 160_000;
    const retryOpts = {
      maxRetries: this.options.maxRetries ?? 2,
      baseDelayMs: this.options.retryBaseDelayMs ?? 250,
    };
    let activeModel = sessionOpts.model ?? 'openai/gpt-4.1';
    const reasoningEffort = sessionOpts.reasoningEffort;
    const history: ConversationMessage[] = [];
    if (sessionOpts.systemPrompt) {
      history.push({ role: 'system', content: sessionOpts.systemPrompt });
    }
    for (const msg of sessionOpts.history ?? []) {
      history.push({ role: msg.role, content: msg.content });
    }
    const turnBookmarks: number[] = [];
    const steerQueue: string[] = [];
    let currentAbort: AbortController | null = null;

    const session: DriverSession = {
      driverId: 'native',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        turnBookmarks.push(history.length);
        history.push({
          role: 'user',
          content: prompt,
          ...(callbacks.attachments && callbacks.attachments.length > 0 ? { attachments: callbacks.attachments } : {}),
        });

        const endpoint = this.options.resolveEndpoint?.(activeModel)
          ?? defaultResolveEndpoint(activeModel, env, this.options.secretResolver);
        if (!endpoint) {
          throw new Error(`No provider endpoint configured for model "${activeModel}"`);
        }

        let totalInput = 0;
        let totalOutput = 0;
        let totalCacheRead = 0;
        let fullText = '';

        const localAbort = new AbortController();
        currentAbort = localAbort;
        const onOuterAbort = (): void => localAbort.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });

        try {
          for (let round = 0; round < maxRounds; round += 1) {
            if (localAbort.signal.aborted) {
              return {
                content: fullText,
                cancelled: true,
                usage: {
                  inputTokens: totalInput,
                  outputTokens: totalOutput,
                  cacheReadTokens: totalCacheRead,
                  costUsd: estimateCostUsd(activeModel, totalInput, totalOutput, totalCacheRead),
                },
              };
            }
            if (steerQueue.length > 0) {
              const steerText = steerQueue.splice(0, steerQueue.length).join('\n');
              history.push({ role: 'user', content: `[Steer]: ${steerText}` });
            }

            const compacted = compactConversationHistory(history, maxChars);
            const tools = this.options.tools.list();
            const llmCallbacks = { onDelta: callbacks.onDelta, onThinkingDelta: callbacks.onThinkingDelta };
            const res =
              endpoint.kind === 'anthropic'
                ? await callAnthropic(endpoint, activeModel, compacted, tools, llmCallbacks, localAbort.signal, fetchImpl, reasoningEffort, retryOpts)
                : endpoint.kind === 'google'
                  ? await callGemini(endpoint, activeModel, compacted, tools, llmCallbacks, localAbort.signal, fetchImpl, reasoningEffort, retryOpts)
                  : endpoint.kind === 'openai-responses'
                    ? await callOpenAiResponses(endpoint, activeModel, compacted, tools, llmCallbacks, localAbort.signal, fetchImpl, reasoningEffort, retryOpts)
                    : await callOpenAiCompatible(endpoint, activeModel, compacted, tools, llmCallbacks, localAbort.signal, fetchImpl, reasoningEffort, retryOpts);

            if (res.text) fullText += res.text;
            if (res.usage) {
              totalInput += res.usage.inputTokens;
              totalOutput += res.usage.outputTokens;
              totalCacheRead += res.usage.cacheReadTokens ?? 0;
              callbacks.onUsage?.({
                inputTokens: totalInput,
                outputTokens: totalOutput,
                cacheReadTokens: totalCacheRead,
                costUsd: estimateCostUsd(activeModel, totalInput, totalOutput, totalCacheRead),
              });
            }

            if (res.toolCalls.length === 0) {
              history.push({
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              if (steerQueue.length > 0) continue;
              break;
            }

            history.push({
              role: 'assistant',
              content: res.text,
              ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              toolCalls: res.toolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: JSON.stringify(tc.args),
              })),
            });

            for (const call of res.toolCalls) {
              const tool = this.options.tools.get(call.name);
              if (!tool) {
                const errMsg = `Unknown tool: ${call.name}`;
                callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Unknown tool ${call.name}`, status: 'error', error: errMsg, startedAt: Date.now() });
                history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: errMsg });
                continue;
              }
              const parsed = tool.inputSchema.safeParse(call.args);
              if (!parsed.success) {
                const errMsg = `Invalid arguments for ${call.name}: ${parsed.error.message}`;
                callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
                history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: errMsg });
                continue;
              }
              const desc = tool.describeActivity(parsed.data);
              callbacks.onToolCall({
                callId: call.id,
                toolName: tool.name,
                label: desc.label,
                ...(desc.detail !== undefined ? { detail: desc.detail } : {}),
                status: 'running',
                startedAt: Date.now(),
              });

              const approved = await callbacks.onApproval({
                callId: call.id,
                toolName: tool.name,
                riskClass: tool.riskClass,
                summary: desc.label,
                command: desc.command,
                targetPaths: desc.targetPaths,
              });
              if (!approved) {
                callbacks.onToolResult(call.id, 'cancelled', undefined, 'Denied by policy or operator');
                history.push({ role: 'tool', toolCallId: call.id, toolName: tool.name, content: 'Tool execution denied by policy or operator.' });
                continue;
              }

              try {
                const toolOut = await tool.execute(parsed.data, {
                  sessionId: sessionOpts.sessionId,
                  workspaceRoot: sessionOpts.cwd,
                  signal: localAbort.signal,
                  exposure: this.options.exposure,
                  secretValuesProvider: this.options.secretValuesProvider,
                });
                const extraSecrets = this.options.secretValuesProvider?.();
                const safeDetail = (toolOut.summary ?? desc.detail) ? redactLocalText((toolOut.summary ?? desc.detail)!, extraSecrets) : undefined;
                const safeError = toolOut.error ? redactLocalText(toolOut.error, extraSecrets) : undefined;
                callbacks.onToolResult(
                  call.id,
                  toolOut.ok ? 'done' : 'error',
                  safeDetail,
                  safeError,
                );
                const rawToolContent = toolOut.ok ? toolOut.output : `Error: ${toolOut.error ?? 'failed'}\n${toolOut.output}`;
                history.push({
                  role: 'tool',
                  toolCallId: call.id,
                  toolName: tool.name,
                  content: redactLocalText(rawToolContent, extraSecrets),
                });
              } catch (err) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                const extraSecrets = this.options.secretValuesProvider?.();
                const safeMsg = redactLocalText(rawMsg, extraSecrets);
                const safeDetail = desc.detail ? redactLocalText(desc.detail, extraSecrets) : undefined;
                callbacks.onToolResult(call.id, 'error', safeDetail, safeMsg);
                history.push({ role: 'tool', toolCallId: call.id, toolName: tool.name, content: `Error: ${safeMsg}` });
              }
            }
          }
          return {
            content: fullText,
            cancelled: localAbort.signal.aborted,
            usage: {
              inputTokens: totalInput,
              outputTokens: totalOutput,
              cacheReadTokens: totalCacheRead,
              costUsd: estimateCostUsd(activeModel, totalInput, totalOutput, totalCacheRead),
            },
          };
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          currentAbort = null;
        }
      },
      steer: async (prompt: string) => {
        steerQueue.push(prompt);
      },
      interrupt: async () => {
        currentAbort?.abort();
      },
      setModel: async (model: string) => {
        activeModel = model;
      },
      rollback: async (turns: number) => {
        const count = Math.max(0, Math.min(turns, turnBookmarks.length));
        if (count === 0) return true;
        const cutIdx = turnBookmarks[turnBookmarks.length - count]!;
        history.splice(cutIdx);
        turnBookmarks.splice(turnBookmarks.length - count);
        return true;
      },
      stop: async () => {
        currentAbort?.abort();
      },
    };
    return session;
  }
}
