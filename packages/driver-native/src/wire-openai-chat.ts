import { randomUUID } from 'node:crypto';
import type { ReasoningEffort } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { signAwsSigV4Request } from './cloud-auth.ts';
import { computeStablePromptCacheKey } from './prompt-cache.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import {
  asRecord,
  classifyOpenAiErrorStatus,
  classifyResponseStream,
  collectEndpointSecrets,
  deduplicateToolCallIds,
  errorInAnswer,
  fetchProviderOnce,
  nonNegativeFiniteNumber,
  hasHeaderCaseInsensitive,
  MAX_ACCUMULATED_RESPONSE_CHARS,
  MAX_NON_SSE_RESPONSE_BYTES,
  MAX_STREAM_TOOL_CALLS,
  mayLackFinalEvent,
  nonEmptyString,
  readSseLines,
  readWireJsonResponse,
  setHeaderCaseInsensitive,
  stripProviderPrefix,
  type ConversationMessage,
  type FetchLike,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
} from './wire-shared.ts';

/** What a reply does without where a server doesn't know it. */
const OPTIONAL_FIELDS = ['reasoning_effort', 'stream_options'] as const;
/** The optional fields a model of a connection refused, with their value, so that the next request leaves them out at once. */
const REFUSED_FIELDS = new Set<string>();

/** The user saved or tested a connection: its server may have been changed too. */
export function forgetRefusedFields(): void {
  REFUSED_FIELDS.clear();
}

export function openAiToolSchemas(tools: readonly CoreToolDefinition[]): unknown[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: getToolJsonSchema(t),
    },
  }));
}

export async function callOpenAiCompatible(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: { readonly noCacheWrite?: boolean | undefined; readonly sessionId?: string | undefined; readonly providerId?: string | undefined; readonly customProviderIds?: ReadonlySet<string> | undefined },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey && !endpoint.awsSigV4) {
    setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${endpoint.apiKey}`);
  }
  if (cacheOpts?.providerId === 'fireworks' && cacheOpts.sessionId) {
    headers['x-session-affinity'] = cacheOpts.sessionId;
  }
  const wireMessages: Array<Record<string, unknown>> = [];
  let pendingToolVisionParts: Array<Record<string, unknown>> = [];
  const flushToolVision = (): void => {
    if (pendingToolVisionParts.length > 0) {
      wireMessages.push({ role: 'user', content: pendingToolVisionParts });
      pendingToolVisionParts = [];
    }
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      wireMessages.push({ role: 'tool', tool_call_id: m.toolCallId ?? 'call', content: m.content });
      if (m.images && m.images.length > 0) {
        const imgs = m.images.filter((img) => img.mimeType.startsWith('image/'));
        const pdfs = m.images.filter((img) => img.mimeType === 'application/pdf');
        if (imgs.length > 0) {
          pendingToolVisionParts.push({ type: 'text', text: `[Visual content from ${m.toolName ?? 'tool'}]` });
          for (const img of imgs) {
            pendingToolVisionParts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` } });
          }
        }
        for (const pdf of pdfs) {
          pendingToolVisionParts.push({
            type: 'text',
            text: `[PDF document "${pdf.path ?? 'attachment'}" omitted by OpenAI chat/completions — switch to an Anthropic or Gemini model for native PDF reading]`,
          });
        }
      }
      continue;
    }
    flushToolVision();
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      wireMessages.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
      continue;
    }
    if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content.length > 0) {
        parts.push({ type: 'text', text: m.content });
      }
      for (const att of m.attachments) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ type: 'image_url', image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` } });
        } else if (att.mimeType === 'application/pdf') {
          parts.push({
            type: 'text',
            text: `[Attached PDF: ${att.name} (${att.sizeBytes ?? 0} bytes) — native PDF reading requires an Anthropic or Gemini model]`,
          });
        } else if (att.path) {
          parts.push({ type: 'text', text: `[Attached file: ${att.name} (${att.mimeType}) at ${att.path}]` });
        }
      }
      wireMessages.push({ role: 'user', content: parts.length > 0 ? parts : m.content });
      continue;
    }
    wireMessages.push({ role: m.role, content: m.content });
  }
  flushToolVision();

  const strippedModel = stripProviderPrefix(model, cacheOpts?.customProviderIds);
  const supportsReasoningEffort = /^(?:o[134](?:-|$)|gpt-5|deepseek-reasoner|qwq|.*-r1\b|.*sol\b)/i.test(strippedModel);
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const bodyObj: Record<string, unknown> = {
    model: strippedModel,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0 ? { tools: openAiToolSchemas(tools) } : {}),
  };
  if (
    !cacheOpts?.noCacheWrite
    && systemText
    && (endpoint.kind === 'openai' || endpoint.kind === 'openrouter' || cacheOpts?.providerId === 'github-copilot')
  ) {
    bodyObj['prompt_cache_key'] = computeStablePromptCacheKey(cacheOpts?.providerId ?? endpoint.kind, strippedModel, systemText);
  }
  if (endpoint.kind === 'ollama') {
    bodyObj['keep_alive'] = -1;
  }
  if (reasoningEffort && reasoningEffort !== 'none' && supportsReasoningEffort) {
    bodyObj['reasoning_effort'] = reasoningEffort === 'max' ? 'high' : reasoningEffort;
  }

  // Copilot vision header & dynamic X-Initiator when images/agent turns are present
  const hasVision = messages.some((m) =>
    Boolean(m.attachments?.some((a) => a.mimeType.startsWith('image/')))
    || Boolean(m.images?.some((i) => i.mimeType.startsWith('image/'))),
  );
  if (hasHeaderCaseInsensitive(headers, 'editor-version')) {
    const lastRole = messages[messages.length - 1]?.role;
    headers['X-Initiator'] = lastRole && lastRole !== 'user' ? 'agent' : 'user';
    if (hasVision) headers['Copilot-Vision-Request'] = 'true';
  }

  const targetUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const asRefused = (field: typeof OPTIONAL_FIELDS[number]): string => `${targetUrl} ${strippedModel} ${field} ${JSON.stringify(bodyObj[field])}`;
  for (const field of OPTIONAL_FIELDS) {
    if (REFUSED_FIELDS.has(asRefused(field))) delete bodyObj[field];
  }
  const buildSignedInit = (payloadStr: string): (() => RequestInit) => () => {
    if (!endpoint.awsSigV4) {
      return { method: 'POST', redirect: 'error', headers, signal, body: payloadStr };
    }
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'authorization') continue;
      lowerHeaders[lk] = v;
    }
    const signed = signAwsSigV4Request({
      method: 'POST',
      url: targetUrl,
      service: endpoint.awsSigV4.service ?? 'bedrock',
      credentials: endpoint.awsSigV4,
      body: payloadStr,
      headers: lowerHeaders,
    });
    return { method: 'POST', redirect: 'error', headers: { ...lowerHeaders, ...signed }, signal, body: payloadStr };
  };
  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  let deliveredAnyDelta = false;
  const emitDelta = (delta: string): void => {
    if (delta) deliveredAnyDelta = true;
    callbacks.onDelta(delta);
  };
  const emitThinkingDelta = (delta: string): void => {
    if (delta && callbacks.onThinkingDelta) {
      deliveredAnyDelta = true;
      callbacks.onThinkingDelta(delta);
    }
  };
  const canRetryAttempt = (): boolean => !deliveredAnyDelta && (retryOpts.canRetry ? retryOpts.canRetry() : true);

  return withRetry(
    async (): Promise<ParsedLlmResponse> => {
      const request = async (): Promise<Response> => {
        try {
          return await fetchProviderOnce(
            fetchImpl,
            targetUrl,
            buildSignedInit(JSON.stringify(bodyObj)),
            {
              label: `Provider ${endpoint.kind}`,
              secretValues: allSecrets,
              ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
            },
          );
        } catch (err) {
          const { statusCode, body } = err instanceof ProviderHttpError ? err : { statusCode: 0, body: '' };
          const refused = statusCode === 400 || statusCode === 422
            ? OPTIONAL_FIELDS.find((field) => bodyObj[field] !== undefined && body.toLowerCase().includes(field))
            : undefined;
          if (refused === undefined) throw err;
          if (endpoint.isConnection) REFUSED_FIELDS.add(asRefused(refused));
          delete bodyObj[refused];
          return request();
        }
      };
      const resp = await request();

      const classified = await classifyResponseStream(resp);
      if (classified.kind !== 'sse' || !classified.stream) {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, `Provider ${endpoint.kind}`);
        if (!asRecord(rawJson)) {
          throw new ProviderHttpError(`Provider ${endpoint.kind} returned a non-object JSON response`, { statusCode: 502 });
        }
        const json = rawJson as {
          error?: { message?: string; code?: string | number; status?: number };
          choices?: Array<{
            finish_reason?: string | null;
            message?: {
              content?: string | null;
              reasoning_content?: string | null;
              reasoning?: string | null;
              tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        };
        if (json.error) {
          const errRec = asRecord(json.error);
          const code = nonEmptyString(errRec?.['code']) ?? nonEmptyString(errRec?.['type']);
          const status = classifyOpenAiErrorStatus(errRec ?? undefined);
          const safeBody = redactKnownValues(JSON.stringify(json.error) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined ? redactKnownValues(rawMsg, allSecrets) : safeBody;
          throw new ProviderHttpError(`Provider ${endpoint.kind} error: ${safeMsg}`, {
            statusCode: status,
            errorCode: code,
            body: safeBody,
          });
        }
        if (!Array.isArray(json.choices)) {
          const said = errorInAnswer(asRecord(rawJson) ?? {}, allSecrets);
          throw new ProviderHttpError(said ? `Provider ${endpoint.kind} error: ${said}` : `Provider ${endpoint.kind} returned missing or malformed choices`, { statusCode: 502 });
        }
        const firstChoice = Array.isArray(json.choices) ? asRecord(json.choices[0]) : null;
        const msgRec = asRecord(firstChoice?.['message']);
        const finishReason = typeof firstChoice?.['finish_reason'] === 'string' ? firstChoice['finish_reason'] : undefined;
        const reasoningText = (typeof msgRec?.['reasoning_content'] === 'string' && msgRec['reasoning_content'])
          || (typeof msgRec?.['reasoning'] === 'string' && msgRec['reasoning'])
          || undefined;
        if (reasoningText) emitThinkingDelta(reasoningText);
        const text = typeof msgRec?.['content'] === 'string' ? msgRec['content'] : '';
        if (text) emitDelta(text);
        const rawToolCalls = msgRec?.['tool_calls'];
        if (rawToolCalls !== undefined && rawToolCalls !== null && !Array.isArray(rawToolCalls)) {
          throw new ProviderHttpError(`Provider ${endpoint.kind} returned malformed tool_calls`, { statusCode: 502 });
        }
        const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
        for (const rawTc of Array.isArray(rawToolCalls) ? rawToolCalls : []) {
          const tcRec = asRecord(rawTc);
          if (!tcRec) continue;
          const fnRec = asRecord(tcRec['function']);
          const name = nonEmptyString(fnRec?.['name']);
          if (!name) continue;
          if (toolCalls.length >= MAX_STREAM_TOOL_CALLS) {
            throw new Error(`Provider ${endpoint.kind} response exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
          }
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          const rawArgs = fnRec?.['arguments'];
          if (rawArgs !== undefined && rawArgs !== null) {
            if (typeof rawArgs === 'string') {
              try {
                const parsed = JSON.parse(rawArgs || '{}') as unknown;
                const parsedRec = asRecord(parsed);
                if (parsedRec) args = parsedRec;
                else malformedArgs = true;
              } catch {
                malformedArgs = true;
              }
            } else {
              malformedArgs = true;
            }
          }
          toolCalls.push({
            id: typeof tcRec['id'] === 'string' && tcRec['id'] ? tcRec['id'] : randomUUID(),
            name,
            args,
            ...(malformedArgs ? { malformedArgs: true } : {}),
          });
        }
        const usageRec = asRecord(json.usage);
        const promptTokens = nonNegativeFiniteNumber(usageRec?.['prompt_tokens']) ?? 0;
        const outputTokens = nonNegativeFiniteNumber(usageRec?.['completion_tokens']) ?? 0;
        const promptDetailsRec = asRecord(usageRec?.['prompt_tokens_details']);
        const cacheReadTokens = nonNegativeFiniteNumber(promptDetailsRec?.['cached_tokens']) ?? 0;
        const thinkingTokens = nonNegativeFiniteNumber(asRecord(usageRec?.['completion_tokens_details'])?.['reasoning_tokens']);
        return {
          text,
          toolCalls: deduplicateToolCallIds(toolCalls),
          ...(finishReason ? { finishReason } : {}),
          usage: usageRec
            ? {
                inputTokens: promptTokens,
                outputTokens,
                cacheReadTokens,
                ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
              }
            : undefined,
        };
      }

      let text = '';
      let accumulatedChars = 0;
      const chargeAccumulatedChars = (n: number): void => {
        accumulatedChars += n;
        if (accumulatedChars > MAX_ACCUMULATED_RESPONSE_CHARS) {
          throw new Error(`Provider ${endpoint.kind} stream exceeded ${MAX_ACCUMULATED_RESPONSE_CHARS} accumulated character cap`);
        }
      };
      const pendingTools = new Map<number, { id: string; name: string; args: string; malformedArgs?: boolean | undefined }>();
      const indexSlotMap = new Map<number, number>();
      let usage: ParsedLlmResponse['usage'];
      let lastPromptTokens = 0;
      let lastOutputTokens = 0;
      let lastCacheReadTokens = 0;
      let lastThinkingTokens: number | undefined;
      let finishReason: string | undefined;

      const { sawDone } = await readSseLines(classified.stream, (data) => {
        let rawChunk: unknown;
        try {
          rawChunk = JSON.parse(data);
        } catch {
          return;
        }
        if (!asRecord(rawChunk)) return;
        const chunk = rawChunk as {
          error?: { message?: string; code?: string | number; type?: string; status?: number };
          choices?: Array<{
            finish_reason?: string | null;
            delta?: {
              content?: string;
              reasoning_content?: string;
              reasoning?: string;
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: unknown } }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        };
        if (chunk.error) {
          const errRec = asRecord(chunk.error);
          const errType = nonEmptyString(errRec?.['type']);
          const errCode = nonEmptyString(errRec?.['code']) ?? errType;
          const status = classifyOpenAiErrorStatus(errRec ?? undefined);
          const safeBody = redactKnownValues(JSON.stringify(chunk.error) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(chunk.error);
          const safeMsg = rawMsg !== undefined ? redactKnownValues(rawMsg, allSecrets) : safeBody;
          throw new ProviderHttpError(`Provider ${endpoint.kind} stream error: ${safeMsg}`, {
            statusCode: status,
            errorCode: errCode,
            body: safeBody,
          });
        }
        const said = chunk.choices === undefined && chunk.usage === undefined ? errorInAnswer(asRecord(rawChunk) ?? {}, allSecrets) : undefined;
        if (said) throw new ProviderHttpError(`Provider ${endpoint.kind} stream error: ${said}`, { statusCode: 502 });
        const chunkUsageRec = asRecord(chunk.usage);
        if (chunkUsageRec) {
          const promptTokens = nonNegativeFiniteNumber(chunkUsageRec['prompt_tokens']);
          const outputTokens = nonNegativeFiniteNumber(chunkUsageRec['completion_tokens']);
          const promptDetailsRec = asRecord(chunkUsageRec['prompt_tokens_details']);
          const cacheReadTokens = nonNegativeFiniteNumber(promptDetailsRec?.['cached_tokens']);
          if (promptTokens !== undefined) lastPromptTokens = promptTokens;
          if (outputTokens !== undefined) lastOutputTokens = outputTokens;
          if (cacheReadTokens !== undefined) lastCacheReadTokens = cacheReadTokens;
          lastThinkingTokens = nonNegativeFiniteNumber(asRecord(chunkUsageRec['completion_tokens_details'])?.['reasoning_tokens']) ?? lastThinkingTokens;
          usage = {
            inputTokens: lastPromptTokens,
            outputTokens: lastOutputTokens,
            cacheReadTokens: lastCacheReadTokens,
            ...(lastThinkingTokens !== undefined ? { thinkingTokens: lastThinkingTokens } : {}),
          };
        }
        const firstChoice = Array.isArray(chunk.choices) ? asRecord(chunk.choices[0]) : null;
        if (typeof firstChoice?.['finish_reason'] === 'string' && firstChoice['finish_reason']) {
          finishReason = firstChoice['finish_reason'];
        }
        const deltaRec = asRecord(firstChoice?.['delta']);
        const deltaReasoning = (typeof deltaRec?.['reasoning_content'] === 'string' && deltaRec['reasoning_content'])
          || (typeof deltaRec?.['reasoning'] === 'string' && deltaRec['reasoning'])
          || undefined;
        if (deltaReasoning) {
          chargeAccumulatedChars(deltaReasoning.length);
          emitThinkingDelta(deltaReasoning);
        }
        if (typeof deltaRec?.['content'] === 'string' && deltaRec['content']) {
          chargeAccumulatedChars(deltaRec['content'].length);
          text += deltaRec['content'];
          emitDelta(deltaRec['content']);
        }
        const rawDeltaToolCalls = deltaRec?.['tool_calls'];
        if (Array.isArray(rawDeltaToolCalls)) {
          for (const rawTc of rawDeltaToolCalls) {
            const tcRec = asRecord(rawTc);
            if (!tcRec) continue;
            const fnRec = asRecord(tcRec['function']);
            const tcIndex = typeof tcRec['index'] === 'number' && Number.isFinite(tcRec['index']) ? tcRec['index'] : undefined;
            const tcId = typeof tcRec['id'] === 'string' && tcRec['id'] ? tcRec['id'] : undefined;
            const tcName = typeof fnRec?.['name'] === 'string' ? fnRec['name'] : undefined;
            const rawTcArgs = fnRec?.['arguments'];
            const tcArgs = typeof rawTcArgs === 'string' ? rawTcArgs : undefined;
            const tcMalformedArgs = rawTcArgs !== undefined && rawTcArgs !== null && typeof rawTcArgs !== 'string';
            const idx = resolveOpenAiToolCallSlot(
              pendingTools,
              {
                ...(tcIndex !== undefined ? { index: tcIndex } : {}),
                ...(tcId !== undefined ? { id: tcId } : {}),
                ...(fnRec
                  ? {
                      function: {
                        ...(tcName !== undefined ? { name: tcName } : {}),
                        ...(tcArgs !== undefined ? { arguments: tcArgs } : tcMalformedArgs ? { arguments: '[non-string]' } : {}),
                      },
                    }
                  : {}),
              },
              indexSlotMap,
            );
            const existing = pendingTools.get(idx);
            if (!existing && pendingTools.size >= MAX_STREAM_TOOL_CALLS) {
              throw new Error(`Provider ${endpoint.kind} stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
            }
            const entry = existing ?? { id: tcId ?? '', name: '', args: '' };
            if (tcId && !entry.id) entry.id = tcId;
            if (tcName) {
              chargeAccumulatedChars(tcName.length);
              if (!entry.name) entry.name = tcName;
              else if (tcName !== entry.name) entry.name += tcName;
            }
            if (tcMalformedArgs) {
              entry.malformedArgs = true;
            } else if (tcArgs) {
              chargeAccumulatedChars(tcArgs.length);
              entry.args += tcArgs;
            }
            pendingTools.set(idx, entry);
          }
        }
      });
      const hasAnswer = text !== '' || pendingTools.size > 0;
      if (!sawDone && finishReason === undefined && !(hasAnswer && mayLackFinalEvent(endpoint))) {
        throw new ProviderHttpError(`Provider ${endpoint.kind} stream ended prematurely before completion`, { statusCode: 502 });
      }

      const toolCalls = [...pendingTools.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([, tc]) => tc.name.length > 0)
        .map(([, tc]) => {
        let args: Record<string, unknown> = {};
        let malformedArgs = Boolean(tc.malformedArgs);
        if (!malformedArgs) {
          try {
            const parsed = JSON.parse(tc.args || '{}') as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
            else malformedArgs = true;
          } catch {
            malformedArgs = true;
          }
        }
        return { id: tc.id || randomUUID(), name: tc.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) };
      });

      return { text, toolCalls: deduplicateToolCallIds(toolCalls), usage, ...(finishReason ? { finishReason } : {}) };
    },
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}

function isCompleteJsonObject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

function isDistinctNewToolCallOnEntry(
  entry: { readonly id: string; readonly name: string; readonly args: string; readonly malformedArgs?: boolean | undefined },
  tc: {
    readonly id?: string | undefined;
    readonly function?: { readonly name?: string | undefined; readonly arguments?: string | undefined } | undefined;
  },
): boolean {
  if (tc.id && entry.id && tc.id !== entry.id) return true;
  if (!tc.function?.name || !entry.name) return false;
  if (entry.malformedArgs) return true;
  // Trailing metadata-only repeat of the same name (with matching or omitted id) and empty arguments
  // is NOT a new tool call.
  if (
    (!tc.id || !entry.id || tc.id === entry.id)
    && tc.function.name === entry.name
    && !tc.function.arguments
  ) {
    return false;
  }
  // A different `function.name` carrying a complete JSON arguments payload (e.g. parallel zero-arg
  // tool calls sharing `index` and `id` on local runtimes) starts a distinct slot rather than concatenating names.
  if (
    tc.function.name !== entry.name
    && typeof tc.function.arguments === 'string'
    && isCompleteJsonObject(tc.function.arguments)
  ) {
    return true;
  }
  // Only split on a repeated/new `function.name` when the existing slot already holds a complete
  // JSON arguments object. When `entry.args` is empty or an incomplete JSON prefix, gateways that
  // repeat or chunk `function.name` across argument deltas MUST continue accumulating into the same slot.
  return isCompleteJsonObject(entry.args);
}

export function resolveOpenAiToolCallSlot(
  pendingTools: Map<number, { id: string; name: string; args: string; malformedArgs?: boolean | undefined }>,
  tc: {
    readonly index?: number | undefined;
    readonly id?: string | undefined;
    readonly function?: { readonly name?: string | undefined; readonly arguments?: string | undefined } | undefined;
  },
  indexSlotMap?: Map<number, number>,
): number {
  const last = pendingTools.size > 0 ? Math.max(...pendingTools.keys()) : -1;
  if (typeof tc.index === 'number' && Number.isFinite(tc.index)) {
    const hasMapping = indexSlotMap?.has(tc.index) ?? false;
    if (!hasMapping && indexSlotMap && pendingTools.has(tc.index)) {
      if (tc.id) {
        const entries = [...pendingTools.entries()].reverse();
        for (const [slot, entry] of entries) {
          if (entry.id === tc.id && !isDistinctNewToolCallOnEntry(entry, tc)) {
            indexSlotMap.set(tc.index, slot);
            return slot;
          }
        }
      }
      const nextSlot = last + 1;
      indexSlotMap.set(tc.index, nextSlot);
      return nextSlot;
    }
    const mappedSlot = indexSlotMap?.get(tc.index) ?? tc.index;
    const existing = pendingTools.get(mappedSlot);
    if (!existing) {
      indexSlotMap?.set(tc.index, mappedSlot);
      return mappedSlot;
    }
    if (!isDistinctNewToolCallOnEntry(existing, tc)) {
      indexSlotMap?.set(tc.index, mappedSlot);
      return mappedSlot;
    }
    // Check if an existing slot matches tc.id and is still accepting deltas
    if (tc.id) {
      const entries = [...pendingTools.entries()].reverse();
      for (const [slot, entry] of entries) {
        if (entry.id === tc.id && !isDistinctNewToolCallOnEntry(entry, tc)) {
          indexSlotMap?.set(tc.index, slot);
          return slot;
        }
      }
    }
    const nextSlot = last + 1;
    indexSlotMap?.set(tc.index, nextSlot);
    return nextSlot;
  }
  if (!tc.id) {
    const lastEntry = last >= 0 ? pendingTools.get(last) : undefined;
    if (lastEntry && isDistinctNewToolCallOnEntry(lastEntry, tc)) {
      return last + 1;
    }
    return Math.max(last, 0);
  }
  const entries = [...pendingTools.entries()].reverse();
  for (const [slot, entry] of entries) {
    if (entry.id === tc.id && !isDistinctNewToolCallOnEntry(entry, tc)) {
      return slot;
    }
  }
  return last + 1;
}
