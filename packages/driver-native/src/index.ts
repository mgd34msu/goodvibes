import { randomUUID } from 'node:crypto';
import type { DriverStatusRecord } from '@goodvibes/contracts';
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
import type { CoreToolDefinition, ToolRegistry } from '@goodvibes/tools-core';

export type NativeProviderKind = 'openai' | 'anthropic' | 'google' | 'openrouter' | 'ollama' | 'custom';

export interface NativeProviderEndpoint {
  readonly kind: NativeProviderKind;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NativeDriverOptions {
  readonly tools: ToolRegistry;
  readonly exposure?: ExposureTracker | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly maxToolRounds?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
}

interface ParsedLlmResponse {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown> }>;
  readonly usage?: DriverTurnUsage | undefined;
}

function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
): NativeProviderEndpoint | undefined {
  const lower = model.toLowerCase();
  if (lower.startsWith('openrouter/')) {
    return {
      kind: 'openrouter',
      baseUrl: env['OPENROUTER_BASE_URL'] ?? 'https://openrouter.ai/api/v1',
      apiKey: env['OPENROUTER_API_KEY'],
    };
  }
  if (lower.startsWith('ollama/')) {
    return {
      kind: 'ollama',
      baseUrl: env['OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434/v1',
      apiKey: env['OLLAMA_API_KEY'] ?? 'ollama',
    };
  }
  const family = inferProviderFamily(model);
  if (family === 'anthropic') {
    return {
      kind: 'anthropic',
      baseUrl: env['ANTHROPIC_BASE_URL'] ?? 'https://api.anthropic.com',
      apiKey: env['ANTHROPIC_API_KEY'],
    };
  }
  if (family === 'google') {
    return {
      kind: 'google',
      baseUrl: env['GEMINI_BASE_URL'] ?? 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: env['GEMINI_API_KEY'] ?? env['GOOGLE_API_KEY'],
    };
  }
  return {
    kind: 'openai',
    baseUrl: env['OPENAI_BASE_URL'] ?? 'https://api.openai.com/v1',
    apiKey: env['OPENAI_API_KEY'],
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
      parameters: { type: 'object', additionalProperties: true },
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

async function callOpenAiCompatible(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  onDelta: (delta: string) => void,
  signal: AbortSignal,
  fetchImpl: FetchLike,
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
    return { role: m.role, content: m.content };
  });

  const resp = await fetchImpl(`${endpoint.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: stripProviderPrefix(model),
      messages: wireMessages,
      stream: true,
      stream_options: { include_usage: true },
      ...(tools.length > 0 ? { tools: openAiToolSchemas(tools) } : {}),
    }),
  });
  if (!resp.ok) {
    const errBody = redactLocalText(await resp.text());
    throw new Error(`Provider ${endpoint.kind} HTTP ${resp.status}: ${errBody.slice(0, 400)}`);
  }

  const contentType = resp.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !resp.body) {
    const json = (await resp.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = json.choices?.[0]?.message;
    const text = msg?.content ?? '';
    if (text) onDelta(text);
    const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>;
      } catch { /* fallback empty */ }
      return { id: tc.id ?? randomUUID(), name: tc.function?.name ?? '', args };
    });
    return {
      text,
      toolCalls,
      usage: json.usage
        ? { inputTokens: json.usage.prompt_tokens ?? 0, outputTokens: json.usage.completion_tokens ?? 0 }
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
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (chunk.usage) {
        usage = {
          inputTokens: chunk.usage.prompt_tokens ?? 0,
          outputTokens: chunk.usage.completion_tokens ?? 0,
        };
      }
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) {
        text += delta.content;
        onDelta(delta.content);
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
    try {
      args = JSON.parse(tc.args || '{}') as Record<string, unknown>;
    } catch { /* fallback empty */ }
    return { id: tc.id, name: tc.name, args };
  });

  return { text, toolCalls, usage };
}

async function callAnthropic(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  onDelta: (delta: string) => void,
  signal: AbortSignal,
  fetchImpl: FetchLike,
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
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        let input: Record<string, unknown> = {};
        try { input = JSON.parse(tc.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      wireMessages.push({ role: 'assistant', content: blocks });
    } else if (m.role === 'user') {
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user') {
        const blocks = Array.isArray(prev.content)
          ? prev.content
          : [{ type: 'text', text: prev.content }];
        blocks.push({ type: 'text', text: m.content });
        prev.content = blocks;
      } else {
        wireMessages.push({ role: 'user', content: m.content });
      }
    } else {
      wireMessages.push({ role: m.role, content: m.content });
    }
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-api-key'] = endpoint.apiKey;
  const resp = await fetchImpl(`${endpoint.baseUrl.replace(/\/$/, '')}/v1/messages`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: stripProviderPrefix(model),
      max_tokens: 4096,
      stream: true,
      ...(systemText ? { system: systemText } : {}),
      messages: wireMessages,
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: { type: 'object', additionalProperties: true },
            })),
          }
        : {}),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Anthropic HTTP ${resp.status}: ${redactLocalText(await resp.text()).slice(0, 400)}`);
  }
  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  let activeTool: { id: string; name: string; json: string } | null = null;
  let inputTokens = 0;
  let outputTokens = 0;

  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          message?: { usage?: { input_tokens?: number } };
          usage?: { output_tokens?: number };
          content_block?: { type?: string; id?: string; name?: string };
          delta?: { type?: string; text?: string; partial_json?: string };
        };
        if (ev.type === 'message_start' && ev.message?.usage?.input_tokens) {
          inputTokens = ev.message.usage.input_tokens;
        } else if (ev.type === 'message_delta' && ev.usage?.output_tokens) {
          outputTokens = ev.usage.output_tokens;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          activeTool = {
            id: ev.content_block.id ?? randomUUID(),
            name: ev.content_block.name ?? '',
            json: '',
          };
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta' && ev.delta.text) {
            text += ev.delta.text;
            onDelta(ev.delta.text);
          } else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json && activeTool) {
            activeTool.json += ev.delta.partial_json;
          }
        } else if (ev.type === 'content_block_stop' && activeTool) {
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(activeTool.json || '{}') as Record<string, unknown>; } catch { /* ignore */ }
          toolCalls.push({ id: activeTool.id, name: activeTool.name, args });
          activeTool = null;
        }
      } catch {
        // ignore malformed chunk
      }
    });
  } else {
    const json = (await resp.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    for (const block of json.content ?? []) {
      if (block.type === 'text' && block.text) {
        text += block.text;
        onDelta(block.text);
      } else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({ id: block.id ?? randomUUID(), name: block.name, args: block.input ?? {} });
      }
    }
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
  }

  return { text, toolCalls, usage: { inputTokens, outputTokens } };
}

async function callGemini(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  onDelta: (delta: string) => void,
  signal: AbortSignal,
  fetchImpl: FetchLike,
): Promise<ParsedLlmResponse> {
  const modelId = stripProviderPrefix(model);
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey;
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      ...(tools.length > 0
        ? {
            tools: [{
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: { type: 'OBJECT', properties: {} },
              })),
            }],
          }
        : {}),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Gemini HTTP ${resp.status}: ${redactLocalText(await resp.text()).slice(0, 400)}`);
  }
  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  const consumeChunk = (chunk: {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }> } }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  }): void => {
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) {
        text += part.text;
        onDelta(part.text);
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
      try {
        consumeChunk(JSON.parse(data) as Parameters<typeof consumeChunk>[0]);
      } catch { /* ignore */ }
    });
  } else {
    const json = (await resp.json()) as Parameters<typeof consumeChunk>[0] | Array<Parameters<typeof consumeChunk>[0]>;
    for (const item of Array.isArray(json) ? json : [json]) consumeChunk(item);
  }
  return { text, toolCalls, usage: { inputTokens, outputTokens } };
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

  async probeStatus(): Promise<DriverStatusRecord> {
    const env = this.options.env ?? process.env;
    const configured: string[] = [];
    if (env['OPENAI_API_KEY']) configured.push('openai/gpt-4.1');
    if (env['ANTHROPIC_API_KEY']) configured.push('anthropic/claude-sonnet-4');
    if (env['GEMINI_API_KEY'] || env['GOOGLE_API_KEY']) configured.push('google/gemini-2.5-pro');
    if (env['OPENROUTER_API_KEY']) configured.push('openrouter/auto');
    if (env['OLLAMA_BASE_URL']) configured.push('ollama/llama3.3');
    return {
      id: 'native',
      displayName: this.displayName,
      installed: true,
      authenticated: configured.length > 0 || Boolean(this.options.resolveEndpoint),
      models: configured.length > 0 ? configured : ['openai/gpt-4.1', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-pro'],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const maxRounds = this.options.maxToolRounds ?? 12;
    const maxChars = this.options.maxContextChars ?? 160_000;
    let activeModel = sessionOpts.model ?? 'openai/gpt-4.1';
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
        history.push({ role: 'user', content: prompt });

        const endpoint = this.options.resolveEndpoint?.(activeModel) ?? defaultResolveEndpoint(activeModel, env);
        if (!endpoint) {
          throw new Error(`No provider endpoint configured for model "${activeModel}"`);
        }

        let totalInput = 0;
        let totalOutput = 0;
        let fullText = '';

        const localAbort = new AbortController();
        currentAbort = localAbort;
        const onOuterAbort = (): void => localAbort.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });

        try {
          for (let round = 0; round < maxRounds; round += 1) {
            if (localAbort.signal.aborted) {
              return { content: fullText, cancelled: true, usage: { inputTokens: totalInput, outputTokens: totalOutput } };
            }
            if (steerQueue.length > 0) {
              const steerText = steerQueue.splice(0, steerQueue.length).join('\n');
              history.push({ role: 'user', content: `[Steer]: ${steerText}` });
            }

            const compacted = compactConversationHistory(history, maxChars);
            const tools = this.options.tools.list();
            const res =
              endpoint.kind === 'anthropic'
                ? await callAnthropic(endpoint, activeModel, compacted, tools, callbacks.onDelta, localAbort.signal, fetchImpl)
                : endpoint.kind === 'google'
                  ? await callGemini(endpoint, activeModel, compacted, tools, callbacks.onDelta, localAbort.signal, fetchImpl)
                  : await callOpenAiCompatible(endpoint, activeModel, compacted, tools, callbacks.onDelta, localAbort.signal, fetchImpl);

            if (res.text) fullText += res.text;
            if (res.usage) {
              totalInput += res.usage.inputTokens;
              totalOutput += res.usage.outputTokens;
              callbacks.onUsage?.({ inputTokens: totalInput, outputTokens: totalOutput });
            }

            if (res.toolCalls.length === 0) {
              history.push({ role: 'assistant', content: res.text });
              if (steerQueue.length > 0) continue;
              break;
            }

            history.push({
              role: 'assistant',
              content: res.text,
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
                history.push({ role: 'tool', toolCallId: call.id, content: errMsg });
                continue;
              }
              const parsed = tool.inputSchema.safeParse(call.args);
              if (!parsed.success) {
                const errMsg = `Invalid arguments for ${call.name}: ${parsed.error.message}`;
                callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
                history.push({ role: 'tool', toolCallId: call.id, content: errMsg });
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
                history.push({ role: 'tool', toolCallId: call.id, content: 'Tool execution denied by policy or operator.' });
                continue;
              }

              try {
                const toolOut = await tool.execute(parsed.data, {
                  sessionId: sessionOpts.sessionId,
                  workspaceRoot: sessionOpts.cwd,
                  signal: localAbort.signal,
                  exposure: this.options.exposure,
                });
                callbacks.onToolResult(
                  call.id,
                  toolOut.ok ? 'done' : 'error',
                  toolOut.summary ?? desc.detail,
                  toolOut.error,
                );
                history.push({
                  role: 'tool',
                  toolCallId: call.id,
                  content: toolOut.ok ? toolOut.output : `Error: ${toolOut.error ?? 'failed'}\n${toolOut.output}`,
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                callbacks.onToolResult(call.id, 'error', desc.detail, msg);
                history.push({ role: 'tool', toolCallId: call.id, content: `Error: ${msg}` });
              }
            }
          }
          return {
            content: fullText,
            cancelled: localAbort.signal.aborted,
            usage: { inputTokens: totalInput, outputTokens: totalOutput },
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
