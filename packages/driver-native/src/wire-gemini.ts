import { randomUUID } from 'node:crypto';
import type { ReasoningEffort } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  getToolJsonSchema,
  jsonSchemaToGeminiSchema,
  type CoreToolDefinition,
} from '@goodvibes/tools-core';
import { REASONING_BUDGET_TOKENS } from './provider-catalog.ts';
import { encodeSafePathSegment } from './cloud-auth.ts';
import type { GeminiExplicitCacheManager } from './prompt-cache.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import {
  asRecord,
  classifyResponseStream,
  collectEndpointSecrets,
  fetchProviderOnce,
  nonNegativeFiniteNumber,
  MAX_ACCUMULATED_RESPONSE_CHARS,
  MAX_NON_SSE_RESPONSE_BYTES,
  MAX_STREAM_TOOL_CALLS,
  nonEmptyString,
  providerCostOrFallback,
  readSseLines,
  readWireJsonResponse,
  setHeaderCaseInsensitive,
  stripProviderPrefix,
  type ConversationMessage,
  type FetchLike,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
} from './wire-shared.ts';

export function classifyGeminiErrorStatus(err?: { readonly code?: unknown; readonly status?: unknown }): number {
  if (typeof err?.code === 'number' && err.code >= 400 && err.code < 600) {
    return err.code;
  }
  switch (err?.status) {
    case 'UNAUTHENTICATED':
      return 401;
    case 'PERMISSION_DENIED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'RESOURCE_EXHAUSTED':
      return 429;
    case 'INVALID_ARGUMENT':
    case 'FAILED_PRECONDITION':
      return 400;
    case 'UNAVAILABLE':
      return 503;
    default:
      return 500;
  }
}

export function resolveGeminiThinkingConfig(
  modelId: string,
  reasoningEffort: ReasoningEffort | undefined,
): { readonly thinkingBudget: number } | { readonly thinkingLevel: Exclude<ReasoningEffort, 'none' | 'max'> } | undefined {
  if (!reasoningEffort || reasoningEffort === 'none') return undefined;
  const bare = stripProviderPrefix(modelId).replace(/^models\//i, '').trim();
  if (/^gemini-(?:1\.|2\.0)/i.test(bare)) return undefined;
  if (/^gemini-3(?:$|[.-])/i.test(bare)) {
    return { thinkingLevel: reasoningEffort === 'max' ? 'high' : reasoningEffort };
  }
  if (/^gemini-2\.5/i.test(bare)) {
    const budget = Object.hasOwn(REASONING_BUDGET_TOKENS, reasoningEffort)
      ? REASONING_BUDGET_TOKENS[reasoningEffort]
      : 0;
    if (budget <= 0) return undefined;
    return { thinkingBudget: Math.min(budget, /flash/i.test(bare) ? 24_576 : 32_768) };
  }
  return undefined;
}

export async function callGemini(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  geminiCache?: GeminiExplicitCacheManager,
  secretValues?: readonly string[] | undefined,
  customProviderIds?: ReadonlySet<string> | undefined,
): Promise<ParsedLlmResponse> {
  const modelId = stripProviderPrefix(model, customProviderIds).replace(/^models\//i, '').trim();
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}/models/${encodeSafePathSegment(modelId, 'Gemini model ID')}:streamGenerateContent?alt=sse`;
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');

  // Proper Gemini multi-turn encoding: functionCall + thoughtSignature on model turns, functionResponse on tool turns, inlineData for images
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = asRecord(JSON.parse(tc.arguments || '{}')) ?? {}; } catch { /* ignore */ }
        parts.push({
          functionCall: { name: tc.name, args },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'model') {
        if (parts.length > 0) prev.parts.push(...parts);
      } else {
        if (parts.length === 0) parts.push({ text: '' });
        contents.push({ role: 'model', parts });
      }
    } else if (m.role === 'tool') {
      const toolParts: Array<Record<string, unknown>> = [{
        functionResponse: {
          name: m.toolName ?? 'tool',
          response: {
            content: m.content,
            ...(m.isError ? { isError: true } : {}),
          },
        },
      }];
      for (const img of m.images ?? []) {
        if (img.mimeType.startsWith('image/') || img.mimeType === 'application/pdf') {
          toolParts.push({ inlineData: { mimeType: img.mimeType, data: img.dataBase64 } });
        }
      }
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user') {
        prev.parts.push(...toolParts);
      } else {
        contents.push({ role: 'user', parts: toolParts });
      }
    } else {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content.length > 0) {
        parts.push({ text: m.content });
      }
      for (const att of m.attachments ?? []) {
        if ((att.mimeType.startsWith('image/') || att.mimeType === 'application/pdf') && att.dataBase64) {
          parts.push({ inlineData: { mimeType: att.mimeType, data: att.dataBase64 } });
        } else if (att.path) {
          parts.push({ text: `[Attached file: ${att.name} (${att.mimeType}) at ${att.path}]` });
        }
      }
      if (parts.length === 0) {
        parts.push({ text: m.content });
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
    accept: 'text/event-stream',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) setHeaderCaseInsensitive(headers, 'x-goog-api-key', endpoint.apiKey);
  const thinkingConfig = resolveGeminiThinkingConfig(modelId, reasoningEffort);

  const geminiToolsPayload = tools.length > 0
    ? [{
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: jsonSchemaToGeminiSchema(getToolJsonSchema(t)),
        })),
      }]
    : undefined;

  const cachedContentName = (geminiCache && endpoint.apiKey)
    ? await geminiCache.resolveOrCreate({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: modelId,
        systemPrompt: systemText || undefined,
        tools: geminiToolsPayload,
        fetchImpl,
        ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        signal,
      })
    : undefined;

  const buildGeminiBody = (cacheName: string | undefined): Record<string, unknown> => ({
    ...(cacheName ? { cachedContent: cacheName } : {}),
    ...(!cacheName && systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(thinkingConfig ? { generationConfig: { thinkingConfig } } : {}),
    ...(!cacheName && geminiToolsPayload ? { tools: geminiToolsPayload } : {}),
  });

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  let activeCachedContentName = cachedContentName;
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
      let resp: Response;
      try {
        resp = await fetchProviderOnce(
          fetchImpl,
          url,
          { method: 'POST', redirect: 'error', headers, signal, body: JSON.stringify(buildGeminiBody(activeCachedContentName)) },
          {
            label: 'Gemini',
            secretValues: allSecrets,
            ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
          },
        );
      } catch (err) {
        if (
          activeCachedContentName
          && err instanceof ProviderHttpError
          && (
            err.statusCode === 404
            || (err.statusCode === 400 && /cachedContent|cached_content/i.test(err.body))
            || (err.statusCode === 403 && /cachedContent|cached_content|permission/i.test(err.body))
          )
        ) {
          geminiCache?.invalidateByResource(
            activeCachedContentName,
            endpoint.apiKey ? { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey } : undefined,
          );
          activeCachedContentName = undefined;
          resp = await fetchProviderOnce(
            fetchImpl,
            url,
            { method: 'POST', redirect: 'error', headers, signal, body: JSON.stringify(buildGeminiBody(undefined)) },
            {
              label: 'Gemini',
              secretValues: allSecrets,
              ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
            },
          );
        } else {
          throw err;
        }
      }

      let text = '';
      let accumulatedChars = 0;
      const chargeAccumulatedChars = (n: number): void => {
        accumulatedChars += n;
        if (accumulatedChars > MAX_ACCUMULATED_RESPONSE_CHARS) {
          throw new Error(`Gemini stream exceeded ${MAX_ACCUMULATED_RESPONSE_CHARS} accumulated character cap`);
        }
      };
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined; thoughtSignature?: string | undefined }> = [];
      let inputTokens = 0;
      let outputTokens = 0;
      let lastCandidatesTokens = 0;
      let lastThoughtsTokens = 0;
      let cacheReadTokens = 0;
      let finishReason: string | undefined;
      let sawTerminalResponse = false;
      const consumeChunk = (chunk: Record<string, unknown>, strictNonSse: boolean): void => {
        const rawErr = chunk['error'];
        if (rawErr) {
          sawTerminalResponse = true;
          const errRec = asRecord(rawErr);
          const status = classifyGeminiErrorStatus(errRec ?? undefined);
          const errStatus = nonEmptyString(errRec?.['status']);
          const safeBody = redactKnownValues(JSON.stringify(rawErr) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(rawErr) ?? errStatus;
          const safeMsg = rawMsg !== undefined
            ? redactKnownValues(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'unknown error');
          throw new ProviderHttpError(`Gemini stream error: ${safeMsg}`, {
            statusCode: status,
            errorCode: errStatus,
            body: safeBody,
          });
        }
        const rawCandidates = chunk['candidates'];
        if (rawCandidates !== undefined && rawCandidates !== null && !Array.isArray(rawCandidates)) {
          if (strictNonSse) {
            throw new ProviderHttpError('Gemini returned malformed candidates array', { statusCode: 502 });
          }
          return;
        }
        const promptFeedback = asRecord(chunk['promptFeedback']);
        const blockReason = typeof promptFeedback?.['blockReason'] === 'string' ? promptFeedback['blockReason'] : undefined;
        if (
          blockReason
          && blockReason !== 'BLOCK_REASON_UNSPECIFIED'
          && (!Array.isArray(rawCandidates) || rawCandidates.length === 0)
        ) {
          sawTerminalResponse = true;
          const safeBody = redactKnownValues(JSON.stringify(promptFeedback), allSecrets);
          const safeMsg = redactKnownValues(
            typeof promptFeedback?.['blockReasonMessage'] === 'string' ? promptFeedback['blockReasonMessage'] : 'blocked by safety filter',
            allSecrets,
          );
          throw new ProviderHttpError(
            `Gemini prompt blocked (${blockReason}): ${safeMsg}`,
            { statusCode: 400, errorCode: blockReason, body: safeBody },
          );
        }
        const firstCandidate = Array.isArray(rawCandidates) ? asRecord(rawCandidates[0]) : null;
        const chunkFinishReason = typeof firstCandidate?.['finishReason'] === 'string' ? firstCandidate['finishReason'] : undefined;
        if (chunkFinishReason && chunkFinishReason !== 'FINISH_REASON_UNSPECIFIED') {
          finishReason = chunkFinishReason;
          sawTerminalResponse = true;
        }
        const contentRec = asRecord(firstCandidate?.['content']);
        const rawParts = contentRec?.['parts'];
        if (rawParts !== undefined && rawParts !== null && !Array.isArray(rawParts)) {
          if (strictNonSse) {
            throw new ProviderHttpError('Gemini returned malformed content parts array', { statusCode: 502 });
          }
        } else if (Array.isArray(rawParts)) {
          for (const rawPart of rawParts) {
            const partRec = asRecord(rawPart);
            if (!partRec) continue;
            if (typeof partRec['text'] === 'string' && partRec['text']) {
              chargeAccumulatedChars(partRec['text'].length);
              if (partRec['thought'] === true) {
                emitThinkingDelta(partRec['text']);
              } else {
                text += partRec['text'];
                emitDelta(partRec['text']);
              }
            }
            const fcRec = asRecord(partRec['functionCall']);
            if (typeof fcRec?.['name'] === 'string' && fcRec['name']) {
              if (toolCalls.length >= MAX_STREAM_TOOL_CALLS) {
                throw new Error(`Gemini stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
              }
              const rawFcArgs = fcRec['args'];
              const fcArgsRec = rawFcArgs === undefined || rawFcArgs === null ? {} : asRecord(rawFcArgs);
              const malformedArgs = rawFcArgs !== undefined && rawFcArgs !== null && !fcArgsRec;
              if (fcArgsRec) {
                chargeAccumulatedChars(JSON.stringify(fcArgsRec).length);
              }
              const thoughtSig = typeof partRec['thoughtSignature'] === 'string' && partRec['thoughtSignature'].length > 0
                ? partRec['thoughtSignature']
                : undefined;
              if (thoughtSig) chargeAccumulatedChars(thoughtSig.length);
              toolCalls.push({
                id: randomUUID(),
                name: fcRec['name'],
                args: fcArgsRec ?? {},
                ...(malformedArgs ? { malformedArgs: true } : {}),
                ...(thoughtSig ? { thoughtSignature: thoughtSig } : {}),
              });
            }
          }
        }
        const usageMetadata = asRecord(chunk['usageMetadata']);
        if (usageMetadata) {
          const promptTokens = nonNegativeFiniteNumber(usageMetadata['promptTokenCount']);
          if (promptTokens !== undefined) {
            inputTokens = promptTokens;
          }
          const candTokens = nonNegativeFiniteNumber(usageMetadata['candidatesTokenCount']);
          const thoughtTokens = nonNegativeFiniteNumber(usageMetadata['thoughtsTokenCount']);
          if (candTokens !== undefined) lastCandidatesTokens = candTokens;
          if (thoughtTokens !== undefined) lastThoughtsTokens = thoughtTokens;
          if (candTokens !== undefined || thoughtTokens !== undefined) {
            outputTokens = lastCandidatesTokens + lastThoughtsTokens;
          }
          const cachedTokens = nonNegativeFiniteNumber(usageMetadata['cachedContentTokenCount']);
          if (cachedTokens !== undefined) {
            cacheReadTokens = cachedTokens;
          }
        }
      };
      const classified = await classifyResponseStream(resp);
      if (classified.kind === 'sse' && classified.stream) {
        await readSseLines(classified.stream, (data) => {
          let rawParsed: unknown;
          try {
            rawParsed = JSON.parse(data);
          } catch {
            return;
          }
          const parsedRec = asRecord(rawParsed);
          if (!parsedRec) return;
          consumeChunk(parsedRec, false);
        });
        if (!sawTerminalResponse) {
          throw new ProviderHttpError('Gemini stream ended without a finish reason; the answer may be truncated', { statusCode: 502 });
        }
      } else {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'Gemini response');
        if (Array.isArray(rawJson)) {
          if (rawJson.length === 0) {
            throw new ProviderHttpError('Gemini returned an empty JSON array response', { statusCode: 502 });
          }
          let sawPayloadChunk = false;
          for (const item of rawJson) {
            const itemRec = asRecord(item);
            if (!itemRec) {
              throw new ProviderHttpError('Gemini returned a non-object JSON chunk', { statusCode: 502 });
            }
            consumeChunk(itemRec, true);
            if (Array.isArray(itemRec['candidates']) || asRecord(itemRec['promptFeedback']) !== null) {
              sawPayloadChunk = true;
            }
          }
          if (!sawPayloadChunk) {
            throw new ProviderHttpError('Gemini returned a JSON response missing candidates and promptFeedback', { statusCode: 502 });
          }
        } else {
          const jsonRec = asRecord(rawJson);
          if (!jsonRec) {
            throw new ProviderHttpError('Gemini returned a non-object JSON response', { statusCode: 502 });
          }
          consumeChunk(jsonRec, true);
          if (!Array.isArray(jsonRec['candidates']) && asRecord(jsonRec['promptFeedback']) === null) {
            throw new ProviderHttpError('Gemini returned a JSON response missing candidates and promptFeedback', { statusCode: 502 });
          }
        }
      }
      const freshInput = Math.max(0, inputTokens - cacheReadTokens);
      const costUsd = endpoint.localOnly
        ? undefined
        : providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens });
      return {
        text,
        toolCalls,
        ...(finishReason ? { finishReason } : {}),
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          ...(costUsd !== undefined ? { costUsd } : {}),
        },
      };
    },
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}
