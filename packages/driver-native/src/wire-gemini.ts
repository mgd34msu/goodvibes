import { randomUUID } from 'node:crypto';
import { stoppedByRules } from '@goodvibes/contracts';
import { parseJsonExactly, redactKnownValues } from '@goodvibes/redaction';
import { KeptInMemory } from '@goodvibes/sandbox';
import {
  getToolJsonSchema,
  jsonSchemaToGeminiSchema,
  type CoreToolDefinition,
} from '@goodvibes/tools-core';
import { encodeSafePathSegment } from './cloud-auth.ts';
import { budgetFor, isLevelRefused, nearestLevel, type AskedLevel, type ListedThinking, type ThinkingLevel } from './thinking-capabilities.ts';
import type { GeminiExplicitCacheManager } from './prompt-cache.ts';
import { endOfAnswer, reasonInWords, StoppedByRules } from './answer-end-reason.ts';
import { brokenOffAnswer, providerName, saidError, unreadableAnswer } from './provider-error.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import { isWishRefused, SentSampling, wishFor, type WishedFields } from './sampling-options.ts';
import {
  asRecord,
  classifyResponseStream,
  collectEndpointSecrets,
  countedWhenBrokenOff,
  errorInAnswer,
  fetchProviderOnce,
  nonNegativeFiniteNumber,
  isWholeWithoutEnd,
  nonEmptyString,
  noteCallBegun,
  readSseLines,
  readWireJsonResponse,
  setHeaderCaseInsensitive,
  stripProviderPrefix,
  WHOLE_REPLY,
  type FetchLike,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
  type WireMessage,
  type WirePart,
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

/** What a request says of thinking, by how the model thinks. One that is not in the list is asked for the chosen level. */
export function resolveGeminiThinkingConfig(
  thinking: ListedThinking | undefined,
  reasoningEffort: AskedLevel | undefined,
): { readonly thinkingBudget: number } | { readonly thinkingLevel: ThinkingLevel } | undefined {
  if (!reasoningEffort) return undefined;
  if (!thinking) return reasoningEffort === 'none' ? undefined : { thinkingLevel: reasoningEffort === 'max' || reasoningEffort === 'xhigh' ? 'high' : reasoningEffort };
  if (thinking.budget) {
    return { thinkingBudget: reasoningEffort === 'none' && thinking.canBeOff ? 0 : budgetFor(thinking.budget, reasoningEffort) };
  }
  const thinkingLevel = nearestLevel(thinking.levels, reasoningEffort);
  return thinkingLevel ? { thinkingLevel } : undefined;
}

/** The models that take no thinking level, by address and name, as they said in a refusal. */
const WITHOUT_LEVEL = new Set<string>();
/** Those that don't show what they think. */
const WITHOUT_THOUGHTS = new Set<string>();

const isAboutThoughts = (refusal: unknown, hasLevel: boolean): boolean =>
  refusal instanceof ProviderHttpError && refusal.statusCode === 400
  && (hasLevel ? /include_?thoughts/i : /include_?thoughts|thinking/i).test(`${refusal.message} ${refusal.body}`);

const IS_GEMINI_3_OR_LATER_RE = /^gemini-(?:[3-9]|\d\d|[a-z-]+-latest$)/i;
/**
 * From Gemini 3 on, the first call of an answer carries a signature, and without one Google refuses the calls of the reply
 * under way. This is what its documentation has for calls that another model made.
 */
const OF_ANOTHER_MODEL = 'skip_thought_signature_validator';

const geminiPart = (part: WirePart): Record<string, unknown> => (part.type === 'text'
  ? { text: part.text }
  : { inlineData: { mimeType: part.type === 'picture' ? part.mimeType : 'application/pdf', data: part.dataBase64 } });

export async function callGemini(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: AskedLevel,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  geminiCache?: GeminiExplicitCacheManager,
  secretValues?: readonly string[] | undefined,
  customProviderIds?: ReadonlySet<string> | undefined,
  /** How the model thinks, as the model list has it. */
  thinking?: ListedThinking | undefined,
  wished?: WishedFields | undefined,
): Promise<ParsedLlmResponse> {
  const modelId = stripProviderPrefix(model, customProviderIds).replace(/^models\//i, '').trim();
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}/models/${encodeSafePathSegment(modelId, 'Gemini model ID')}:streamGenerateContent?alt=sse`;
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const isGemini3OrLater = IS_GEMINI_3_OR_LATER_RE.test(modelId);

  // Proper Gemini multi-turn encoding: functionCall + thoughtSignature on model turns, functionResponse on tool turns, inlineData for images
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      const isOfAnotherModel = isGemini3OrLater && !m.toolCalls?.some((tc) => tc.thoughtSignature);
      for (const [i, tc] of (m.toolCalls ?? []).entries()) {
        let args: Record<string, unknown> = {};
        try { args = asRecord(parseJsonExactly(tc.arguments || '{}')) ?? {}; } catch { /* ignore */ }
        const thoughtSignature = tc.thoughtSignature || (isOfAnotherModel && i === 0 ? OF_ANOTHER_MODEL : undefined);
        parts.push({ functionCall: { name: tc.name, args }, ...(thoughtSignature ? { thoughtSignature } : {}) });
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
      }, ...(m.parts ?? []).map(geminiPart)];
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
      parts.push(...(m.parts ?? []).map(geminiPart));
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
  const levelKey = `${endpoint.baseUrl} ${modelId}`;
  let level = WITHOUT_LEVEL.has(levelKey) ? undefined : resolveGeminiThinkingConfig(thinking, reasoningEffort);
  const isOff = level !== undefined && 'thinkingBudget' in level && level.thinkingBudget === 0;
  // Google sends what the model thinks only to who asks for it.
  let showsThoughts = callbacks.onThinkingDelta !== undefined && !isOff && !WITHOUT_THOUGHTS.has(levelKey)
    && (thinking ? thinking.canThink : isGemini3OrLater);
  let maxOutputTokens = wishFor(levelKey, 'maxOutputTokens', wished?.longest);
  const sampling = new SentSampling(levelKey, wished, {
    temperature: 'temperature', topP: 'topP', seed: 'seed', presencePenalty: 'presencePenalty', frequencyPenalty: 'frequencyPenalty',
  });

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
    ? geminiCache.nameFor({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: modelId,
        systemPrompt: systemText || undefined,
        tools: geminiToolsPayload,
        fetchImpl,
        resolvedAddresses: endpoint.resolvedAddresses,
      })
    : undefined;

  const generationConfig = (): Record<string, unknown> | undefined => {
    const thinkingConfig = level || showsThoughts ? { ...level, ...(showsThoughts ? { includeThoughts: true } : {}) } : undefined;
    const config = { thinkingConfig, maxOutputTokens, ...sampling.fields() };
    return Object.values(config).some((value) => value !== undefined) ? config : undefined;
  };
  const buildGeminiBody = (cacheName: string | undefined): Record<string, unknown> => ({
    ...(cacheName ? { cachedContent: cacheName } : {}),
    ...(!cacheName && systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    generationConfig: generationConfig(),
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

  const who = providerName(endpoint);

  return withRetry(
    () => countedWhenBrokenOff(async (usesNow): Promise<ParsedLlmResponse> => {
      const send = (): Promise<Response> => fetchProviderOnce(
        fetchImpl,
        url,
        { method: 'POST', redirect: 'error', headers, signal, body: JSON.stringify(buildGeminiBody(activeCachedContentName)) },
        {
          label: who,
          secretValues: allSecrets,
          ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        },
      );
      let resp: Response | undefined;
      while (!resp) try {
        resp = await send();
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
        } else if (isWishRefused(err, levelKey, 'maxOutputTokens', maxOutputTokens)) {
          maxOutputTokens = undefined;
        } else if (sampling.isRefused(err)) {
          // The next one goes without.
        } else if (showsThoughts && isAboutThoughts(err, level !== undefined)) {
          WITHOUT_THOUGHTS.add(levelKey);
          showsThoughts = false;
        } else if (level && isLevelRefused(err)) {
          WITHOUT_LEVEL.add(levelKey);
          level = undefined;
        } else {
          throw err;
        }
      }

      wished?.onTaken?.(maxOutputTokens);

      let text = '';
      const kept = new KeptInMemory(WHOLE_REPLY);
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined; thoughtSignature?: string | undefined }> = [];
      let inputTokens = 0;
      let outputTokens = 0;
      let lastCandidatesTokens = 0;
      let lastThoughtsTokens = 0;
      let cacheReadTokens = 0;
      let finishReason: string | undefined;
      let whyStopped: string | undefined;
      let sawTerminalResponse = false;
      const usage = (): NonNullable<ParsedLlmResponse['usage']> => ({
        inputTokens,
        outputTokens,
        cacheReadTokens,
        ...(lastThoughtsTokens > 0 ? { thinkingTokens: lastThoughtsTokens } : {}),
      });
      // Every piece says what was used up to it.
      usesNow(() => ({ said: usage(), uncounted: inputTokens > 0 ? 0 : kept.length }));
      const consumeChunk = (chunk: Record<string, unknown>, strictNonSse: boolean): void => {
        const rawErr = chunk['error'];
        if (rawErr) {
          sawTerminalResponse = true;
          const errRec = asRecord(rawErr);
          throw saidError(endpoint, rawErr, {
            statusCode: classifyGeminiErrorStatus(errRec ?? undefined),
            errorCode: nonEmptyString(errRec?.['status']),
            secrets: allSecrets,
          });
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
        const rawCandidates = chunk['candidates'];
        if (rawCandidates !== undefined && rawCandidates !== null && !Array.isArray(rawCandidates)) {
          if (strictNonSse) throw unreadableAnswer(who, 'there is no reply in it');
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
          const why = nonEmptyString(promptFeedback?.['blockReasonMessage']) ?? reasonInWords(blockReason);
          throw new StoppedByRules(
            redactKnownValues(stoppedByRules(who, 'blocked the request', why), allSecrets),
            { isOfMessage: true, errorCode: blockReason, body: redactKnownValues(JSON.stringify(promptFeedback), allSecrets) },
          );
        }
        whyStopped = nonEmptyString(asRecord(Array.isArray(rawCandidates) ? rawCandidates[0] : undefined)?.['finishMessage']) ?? whyStopped;
        const firstCandidate = Array.isArray(rawCandidates) ? asRecord(rawCandidates[0]) : null;
        const chunkFinishReason = typeof firstCandidate?.['finishReason'] === 'string' ? firstCandidate['finishReason'] : undefined;
        if (chunkFinishReason && chunkFinishReason !== 'FINISH_REASON_UNSPECIFIED') {
          finishReason = chunkFinishReason;
          sawTerminalResponse = true;
        }
        const contentRec = asRecord(firstCandidate?.['content']);
        const rawParts = contentRec?.['parts'];
        if (rawParts !== undefined && rawParts !== null && !Array.isArray(rawParts)) {
          if (strictNonSse) throw unreadableAnswer(who, 'the text in it is not a list of parts');
        } else if (Array.isArray(rawParts)) {
          for (const rawPart of rawParts) {
            const partRec = asRecord(rawPart);
            if (!partRec) continue;
            if (typeof partRec['text'] === 'string' && partRec['text']) {
              kept.add(partRec['text'].length);
              if (partRec['thought'] === true) {
                emitThinkingDelta(partRec['text']);
              } else {
                text += partRec['text'];
                emitDelta(partRec['text']);
              }
            }
            const fcRec = asRecord(partRec['functionCall']);
            if (typeof fcRec?.['name'] === 'string' && fcRec['name']) {
              noteCallBegun();
              const rawFcArgs = fcRec['args'];
              const fcArgsRec = rawFcArgs === undefined || rawFcArgs === null ? {} : asRecord(rawFcArgs);
              const malformedArgs = rawFcArgs !== undefined && rawFcArgs !== null && !fcArgsRec;
              if (fcArgsRec) {
                kept.add(JSON.stringify(fcArgsRec).length);
              }
              const thoughtSig = typeof partRec['thoughtSignature'] === 'string' && partRec['thoughtSignature'].length > 0
                ? partRec['thoughtSignature']
                : undefined;
              if (thoughtSig) kept.add(thoughtSig.length);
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
      };
      const classified = await classifyResponseStream(resp);
      if (classified.kind === 'sse' && classified.stream) {
        await readSseLines(classified.stream, (data) => {
          let rawParsed: unknown;
          try {
            rawParsed = parseJsonExactly(data);
          } catch {
            return;
          }
          const parsedRec = asRecord(rawParsed);
          if (!parsedRec) return;
          consumeChunk(parsedRec, false);
        }, { isWhole: () => finishReason !== undefined && toolCalls.length === 0 });
        if (!sawTerminalResponse && !await isWholeWithoutEnd(endpoint, { text, hasCalls: toolCalls.length > 0 })) {
          throw brokenOffAnswer(endpoint);
        }
      } else {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, endpoint);
        // Without streaming it is one object, or a list of what would have come in the stream.
        const chunks = (Array.isArray(rawJson) ? rawJson : [rawJson]).map(asRecord);
        for (const chunk of chunks) {
          if (!chunk) throw unreadableAnswer(who, 'there is no reply in it');
          consumeChunk(chunk, true);
        }
        if (!chunks.some((chunk) => Array.isArray(chunk?.['candidates']) || asRecord(chunk?.['promptFeedback']) !== null)) {
          const said = errorInAnswer(chunks[0]);
          throw said ? saidError(endpoint, said, { statusCode: 502, secrets: allSecrets }) : unreadableAnswer(who, 'there is no reply in it');
        }
      }
      return endOfAnswer(endpoint, messages, {
        text,
        toolCalls,
        ...(finishReason ? { finishReason } : {}),
        usage: usage(),
      }, { said: whyStopped, secrets: allSecrets, canAskAgain: canRetryAttempt() });
    }),
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}
