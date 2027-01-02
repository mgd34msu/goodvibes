import { randomUUID } from 'node:crypto';
import { parseJsonExactly } from '@goodvibes/redaction';
import { KeptInMemory } from '@goodvibes/sandbox';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { signAwsSigV4Request } from './cloud-auth.ts';
import { computeStablePromptCacheKey, type CacheStrategyConfig } from './prompt-cache.ts';
import { endOfAnswer } from './answer-end-reason.ts';
import { ChatCacheMarks } from './chat-cache-marks.ts';
import { answerIn, ReasoningReader, SentReasoning } from './chat-reasoning-replay.ts';
import { brokenOffAnswer, providerName, saidError, unreadableAnswer } from './provider-error.ts';
import { isContextSizeExceededError, ProviderHttpError, withRetry } from './retry.ts';
import type { AskedLevel } from './thinking-capabilities.ts';
import { LevelOfRequest } from './thinking-levels.ts';
import { isAboutField, isWishRefused, SentSampling, shorter, wishFor, type WishedFields } from './sampling-options.ts';
import { asOpenAiAnswer, ollamaBody, ollamaUrl } from './ollama-api.ts';
import { ThinkingInText, type SplitText } from './thinking-in-text.ts';
import { callIdFor, MISTRAL_IDS, OPENAI_CHAT_IDS } from './tool-call-ids.ts';
import {
  asRecord,
  classifyOpenAiErrorStatus,
  classifyResponseStream,
  collectEndpointSecrets,
  countedWhenBrokenOff,
  deduplicateToolCallIds,
  errorInAnswer,
  fetchProviderOnce,
  nonNegativeFiniteNumber,
  hasHeaderCaseInsensitive,
  isTruncatedStopReason,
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
  type ThinkingBlockRecord,
  type WireMessage,
  type WirePart,
} from './wire-shared.ts';

/** The models of a connection that refused `stream_options`, so that the next request leaves them out at once. */
const WITHOUT_STREAM_OPTIONS = new Set<string>();
/** The models that take the longest answer only under its newer name, `max_completion_tokens`. */
const WITH_NEWER_LIMIT = new Set<string>();

export function forgetStreamOptions(): void {
  WITHOUT_STREAM_OPTIONS.clear();
  WITH_NEWER_LIMIT.clear();
}

function joinedContent(one: unknown, other: unknown): unknown {
  if (typeof one === 'string' && typeof other === 'string') return `${one}\n\n${other}`;
  return [one, other].flatMap((content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content));
}

/** GitHub Copilot wants to know who asks, and of a request with files that it has some. */
export function setCopilotHeaders(headers: Record<string, string>, messages: readonly WireMessage[]): void {
  if (!hasHeaderCaseInsensitive(headers, 'editor-version')) return;
  const lastRole = messages[messages.length - 1]?.role;
  headers['X-Initiator'] = lastRole && lastRole !== 'user' ? 'agent' : 'user';
  if (messages.some((m) => m.parts?.some((part) => part.type !== 'text'))) headers['Copilot-Vision-Request'] = 'true';
}

/** A request with its key, or signed where the server wants it so. */
export function requestInit(
  endpoint: NativeProviderEndpoint,
  url: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  signal: AbortSignal,
): RequestInit {
  if (!endpoint.awsSigV4) return { method: 'POST', redirect: 'error', headers, signal, body };
  const lowerHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'authorization') continue;
    lowerHeaders[lk] = v;
  }
  const signed = signAwsSigV4Request({
    method: 'POST',
    url,
    service: endpoint.awsSigV4.service ?? 'bedrock',
    credentials: endpoint.awsSigV4,
    body,
    headers: lowerHeaders,
  });
  return { method: 'POST', redirect: 'error', headers: { ...lowerHeaders, ...signed }, signal, body };
}

/** How OpenAI's format is asked, at either of its two addresses. */
export interface OpenAiOptions {
  readonly noCacheWrite?: boolean | undefined;
  readonly cacheConfig?: CacheStrategyConfig | undefined;
  readonly sessionId?: string | undefined;
  readonly providerId?: string | undefined;
  readonly customProviderIds?: ReadonlySet<string> | undefined;
  /** How long the answer can be. Without it the provider decides. */
  readonly longestAnswer?: number | undefined;
  /** What a program asks for with the request. */
  readonly wished?: WishedFields | undefined;
  /** No list knows whether the model takes the thinking level. */
  readonly isLevelUnsure?: boolean | undefined;
  /** The provider takes the request, with this thinking level. */
  readonly onTaken?: ((level: AskedLevel | undefined) => void) | undefined;
  /** Whether a refusal sends the request to the other address: then nothing is left out of it here. */
  readonly isAskedElsewhere?: ((refusal: unknown) => boolean) | undefined;
  /** Leaves out what was kept of the thinking in all the messages. */
  readonly isWithoutThinking?: boolean | undefined;
  /** The provider refused it. Without it the same request is taken. */
  readonly onThinkingRefused?: (() => void) | undefined;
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

function chatPart(part: WirePart, providerId: string | undefined): Record<string, unknown> {
  if (part.type === 'text') return { ...part };
  if (part.type === 'picture') return { type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.dataBase64}` } };
  const data = `data:application/pdf;base64,${part.dataBase64}`;
  return providerId === 'mistral'
    ? { type: 'document_url', document_url: data, document_name: part.name }
    : { type: 'file', file: { filename: part.name, file_data: data } };
}

/** The conversation as `/chat/completions` takes it. */
function chatMessages(messages: readonly WireMessage[], providerId: string | undefined, reasoning: SentReasoning): Array<Record<string, unknown>> {
  const partsOf = (m: WireMessage): Array<Record<string, unknown>> => (m.parts ?? []).map((part) => chatPart(part, providerId));
  // The others take any id, and some find what belongs to a call by it.
  const taken = providerId === 'mistral' ? MISTRAL_IDS : providerId === 'openai' ? OPENAI_CHAT_IDS : undefined;
  const idOf = (id: string): string => (taken ? callIdFor(taken, id) : id);
  const wireMessages: Array<Record<string, unknown>> = [];
  let pendingToolVisionParts: Array<Record<string, unknown>> = [];
  const flushToolVision = (): void => {
    if (pendingToolVisionParts.length > 0) {
      wireMessages.push({ role: 'user', content: pendingToolVisionParts });
      pendingToolVisionParts = [];
    }
  };
  for (const [at, m] of messages.entries()) {
    if (m.role === 'tool') {
      wireMessages.push({ role: 'tool', tool_call_id: idOf(m.toolCallId ?? 'call'), content: m.content });
      if (m.parts?.length) {
        pendingToolVisionParts.push({ type: 'text', text: `[Visual content from ${m.toolName ?? 'tool'}]` }, ...partsOf(m));
      }
      continue;
    }
    flushToolVision();
    if (m.role === 'assistant') {
      const { fields, inText, part, calls } = reasoning.with(m, at);
      const text = `${inText}${m.content}`;
      const inParts = part ? [{ type: 'thinking', thinking: [{ type: 'text', text: part }] }, ...(text ? [{ type: 'text', text }] : [])] : undefined;
      const made = m.toolCalls?.map((tc, i) => ({
        id: idOf(tc.id),
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
        ...calls[i],
      })) ?? [];
      wireMessages.push({
        role: 'assistant',
        ...fields,
        content: inParts ?? (made.length > 0 ? text || null : text),
        ...(made.length > 0 ? { tool_calls: made } : {}),
      });
      continue;
    }
    const content = m.role === 'user' && m.parts?.length ? [...(m.content ? [{ type: 'text', text: m.content }] : []), ...partsOf(m)] : m.content;
    const before = wireMessages.at(-1);
    // Some models take no two messages of the user in a row, as there are when something was written into a reply.
    if (m.role === 'user' && before?.['role'] === 'user') before['content'] = joinedContent(before['content'], content);
    else wireMessages.push({ role: m.role, content });
  }
  flushToolVision();
  return wireMessages;
}

/** How much of a request was kept anew. OpenRouter, LiteLLM and Vercel each have a name of their own for it. */
const cacheWritesIn = (usage: Record<string, unknown> | null): number | undefined => {
  const details = asRecord(usage?.['prompt_tokens_details']);
  return [details?.['cache_write_tokens'], details?.['cache_creation_tokens'], usage?.['cache_creation_input_tokens']]
    .map(nonNegativeFiniteNumber).find((tokens) => tokens !== undefined);
};

/** What a service gives with a call beside its name and what it takes, such as the signature of Google's models. */
const besideCall = (call: Record<string, unknown>): Record<string, unknown> | undefined => {
  const extra = asRecord(call['extra_content']);
  return extra ? { extra_content: extra } : undefined;
};

export async function callOpenAiCompatible(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  firstLevel?: AskedLevel,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: OpenAiOptions,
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
  const strippedModel = stripProviderPrefix(model, cacheOpts?.customProviderIds);
  const targetUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const asked = `${targetUrl} ${strippedModel}`;
  const reasoning = new SentReasoning(asked, strippedModel, messages, {
    baseUrl: endpoint.baseUrl, isWithoutThinking: cacheOpts?.isWithoutThinking, onThinkingRefused: cacheOpts?.onThinkingRefused,
  });
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const bodyObj: Record<string, unknown> = {
    model: strippedModel,
    messages: [],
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

  if (endpoint.kind === 'openrouter' && messages.some((m) => m.parts?.some((part) => part.type === 'pdf'))) {
    // The model reads the file itself. Otherwise it goes through a reader that costs money for each page.
    bodyObj['plugins'] = [{ id: 'file-parser', pdf: { engine: 'native' } }];
  }

  setCopilotHeaders(headers, messages);

  if (WITHOUT_STREAM_OPTIONS.has(asked)) delete bodyObj['stream_options'];
  const { wished } = cacheOpts ?? {};
  const limitField = (): string => (WITH_NEWER_LIMIT.has(asked) ? 'max_completion_tokens' : 'max_tokens');
  let wishedLongest = wishFor(asked, limitField(), wished?.longest);
  const sampling = new SentSampling(asked, wished, {
    temperature: 'temperature', topP: 'top_p', seed: 'seed', presencePenalty: 'presence_penalty', frequencyPenalty: 'frequency_penalty',
  });
  Object.assign(bodyObj, sampling.fields());
  const putLongest = (): void => {
    delete bodyObj['max_tokens'];
    bodyObj[limitField()] = shorter(cacheOpts?.longestAnswer, wishedLongest);
  };
  putLongest();
  /** Whether a refused request can go out once more without a wish, or with its limit under the other name. */
  const isWithoutWish = (refusal: unknown): boolean => {
    if (bodyObj['max_tokens'] !== undefined && isAboutField(refusal, 'max_completion_tokens')) {
      WITH_NEWER_LIMIT.add(asked);
    } else if (isWishRefused(refusal, asked, limitField(), wishedLongest)) {
      wishedLongest = undefined;
    } else if (sampling.isRefused(refusal)) {
      Object.assign(bodyObj, sampling.fields());
      return true;
    } else {
      return false;
    }
    putLongest();
    return true;
  };
  const level = new LevelOfRequest(`${asked}${tools.length > 0 ? ' with tools' : ''}`, firstLevel, cacheOpts?.isLevelUnsure === true);
  const putLevel = (): void => {
    if (endpoint.kind === 'openrouter') bodyObj['reasoning'] = level.current && { effort: level.current };
    else bodyObj['reasoning_effort'] = level.current;
  };
  putLevel();
  const marks = new ChatCacheMarks(asked, strippedModel, bodyObj['tools'], { noCacheWrite: cacheOpts?.noCacheWrite, config: cacheOpts?.cacheConfig });
  const putMessages = (): void => { bodyObj['messages'] = marks.on(chatMessages(messages, cacheOpts?.providerId, reasoning)); };
  putMessages();
  /** Whether a request that was refused without a reason can go out without one of the things that not every service takes. */
  const isWithoutAddition = (): boolean => {
    if (marks.leaveOut()) return true;
    if (!reasoning.leaveOut()) return false;
    marks.putBack();
    return true;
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
  const keptThought = (
    thought: ReasoningReader, { block }: ThinkingInText, calls: ReadonlyArray<Record<string, unknown> | undefined>, finishReason: string | undefined,
  ): readonly ThinkingBlockRecord[] =>
    thought.kept({ baseUrl: endpoint.baseUrl, model: strippedModel, inText: block, calls, isCutOff: isTruncatedStopReason(finishReason) });

  return withRetry(
    () => countedWhenBrokenOff(async (usesNow): Promise<ParsedLlmResponse> => {
      const request = async (): Promise<Response> => {
        try {
          const { contextTokens } = endpoint;
          const url = contextTokens === undefined ? targetUrl : ollamaUrl(endpoint.baseUrl, 'chat');
          const body = contextTokens === undefined ? bodyObj : ollamaBody(bodyObj, contextTokens);
          const response = await fetchProviderOnce(fetchImpl, url, requestInit(endpoint, url, headers, JSON.stringify(body), signal), {
            label: providerName(endpoint),
            secretValues: allSecrets,
            ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
          });
          return contextTokens === undefined ? response : asOpenAiAnswer(response);
        } catch (err) {
          const { statusCode, body } = err instanceof ProviderHttpError ? err : { statusCode: 0, body: '' };
          if (!(err instanceof ProviderHttpError) || (statusCode !== 400 && statusCode !== 422) || cacheOpts?.isAskedElsewhere?.(err)) throw err;
          if (bodyObj['stream_options'] !== undefined && body.toLowerCase().includes('stream_options')) {
            if (endpoint.isConnection) WITHOUT_STREAM_OPTIONS.add(asked);
            delete bodyObj['stream_options'];
          } else if (marks.isRefused(err) || reasoning.changeAfter(err)) {
            putMessages();
          } else if (!isWithoutWish(err)) {
            const isReasonSaid = err.errorCode === 'content_filter' || isContextSizeExceededError(err);
            if (level.isRefused(body)) {
              putLevel();
            } else if (!isReasonSaid && isWithoutAddition()) {
              putMessages();
              return request().catch((second: unknown) => { throw second instanceof ProviderHttpError && second.statusCode < 500 ? err : second; });
            } else {
              throw err;
            }
          }
          return request();
        }
      };
      const resp = await request();
      marks.taken();
      reasoning.taken();
      cacheOpts?.onTaken?.(level.taken());
      wished?.onTaken?.(wishedLongest && shorter(cacheOpts?.longestAnswer, wishedLongest));

      const classified = await classifyResponseStream(resp);
      if (classified.kind !== 'sse' || !classified.stream) {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, endpoint);
        if (!asRecord(rawJson)) throw unreadableAnswer(providerName(endpoint), 'there is no reply in it');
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
          throw saidError(endpoint, json.error, { statusCode: classifyOpenAiErrorStatus(errRec ?? undefined), errorCode: code, secrets: allSecrets });
        }
        if (!Array.isArray(json.choices)) {
          const said = errorInAnswer(rawJson);
          throw said ? saidError(endpoint, said, { statusCode: 502, secrets: allSecrets }) : unreadableAnswer(providerName(endpoint), 'there is no reply in it');
        }
        const firstChoice = Array.isArray(json.choices) ? asRecord(json.choices[0]) : null;
        const msgRec = asRecord(firstChoice?.['message']);
        const finishReason = typeof firstChoice?.['finish_reason'] === 'string' ? firstChoice['finish_reason'] : undefined;
        const thought = new ReasoningReader();
        emitThinkingDelta(thought.take(msgRec));
        // A model can also say no in words of its own, which come in another place.
        const content = answerIn(msgRec?.['content']).text || (nonEmptyString(msgRec?.['refusal']) ?? '');
        const inText = new ThinkingInText();
        const first = inText.take(content);
        const rawToolCalls = msgRec?.['tool_calls'];
        const hasCalls = Array.isArray(rawToolCalls) && rawToolCalls.length > 0;
        const rest = inText.rest({ isAll: !hasCalls && !isTruncatedStopReason(finishReason) });
        emitThinkingDelta(first.thinking + rest.thinking);
        const text = first.text + rest.text;
        if (text) emitDelta(text);
        if (rawToolCalls !== undefined && rawToolCalls !== null && !Array.isArray(rawToolCalls)) {
          throw unreadableAnswer(providerName(endpoint), 'its tool calls are not a list');
        }
        const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
        const besideCalls: Array<Record<string, unknown> | undefined> = [];
        for (const rawTc of Array.isArray(rawToolCalls) ? rawToolCalls : []) {
          const tcRec = asRecord(rawTc);
          if (!tcRec) continue;
          const fnRec = asRecord(tcRec['function']);
          const name = nonEmptyString(fnRec?.['name']);
          if (!name) continue;
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          const rawArgs = fnRec?.['arguments'];
          if (rawArgs !== undefined && rawArgs !== null) {
            if (typeof rawArgs === 'string') {
              try {
                const parsed = parseJsonExactly(rawArgs || '{}');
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
          besideCalls.push(besideCall(tcRec));
        }
        const usageRec = asRecord(json.usage);
        const promptTokens = nonNegativeFiniteNumber(usageRec?.['prompt_tokens']) ?? 0;
        const outputTokens = nonNegativeFiniteNumber(usageRec?.['completion_tokens']) ?? 0;
        const promptDetailsRec = asRecord(usageRec?.['prompt_tokens_details']);
        const cacheReadTokens = nonNegativeFiniteNumber(promptDetailsRec?.['cached_tokens']) ?? 0;
        const cacheWriteTokens = cacheWritesIn(usageRec);
        const thinkingTokens = nonNegativeFiniteNumber(asRecord(usageRec?.['completion_tokens_details'])?.['reasoning_tokens']);
        const usage = usageRec
          ? {
              inputTokens: promptTokens,
              outputTokens,
              cacheReadTokens,
              ...(cacheWriteTokens ? { cacheWriteTokens, cacheWriteLongTokens: marks.writtenForAnHour(cacheReadTokens, cacheWriteTokens) } : {}),
              ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
            }
          : undefined;
        usesNow(() => ({ said: usage, uncounted: content.length }));
        return endOfAnswer(endpoint, messages, {
          text,
          thinkingBlocks: keptThought(thought, inText, besideCalls, finishReason),
          toolCalls: deduplicateToolCallIds(toolCalls),
          ...(finishReason ? { finishReason } : {}),
          usage,
        }, { secrets: allSecrets, canAskAgain: canRetryAttempt() });
      }

      let text = '';
      const kept = new KeptInMemory(WHOLE_REPLY);
      const thought = new ReasoningReader();
      const inText = new ThinkingInText();
      const give = (said: SplitText): void => {
        emitThinkingDelta(said.thinking);
        if (!said.text) return;
        text += said.text;
        emitDelta(said.text);
      };
      const pendingTools = new Map<number, { id: string; name: string; args: string; malformedArgs?: boolean | undefined; beside?: Record<string, unknown> | undefined }>();
      const indexSlotMap = new Map<number, number>();
      let usage: ParsedLlmResponse['usage'];
      let lastPromptTokens = 0;
      let lastOutputTokens = 0;
      let lastCacheReadTokens = 0;
      let lastCacheWriteTokens = 0;
      let lastThinkingTokens: number | undefined;
      let finishReason: string | undefined;
      // Most say it only after the end.
      usesNow(() => ({ said: usage, uncounted: usage ? 0 : kept.length }));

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
          throw saidError(endpoint, chunk.error, { statusCode: classifyOpenAiErrorStatus(errRec ?? undefined), errorCode: errCode, secrets: allSecrets });
        }
        const said = chunk.choices === undefined && chunk.usage === undefined ? errorInAnswer(rawChunk) : undefined;
        if (said) throw saidError(endpoint, said, { statusCode: 502, secrets: allSecrets });
        const chunkUsageRec = asRecord(chunk.usage);
        if (chunkUsageRec) {
          const promptTokens = nonNegativeFiniteNumber(chunkUsageRec['prompt_tokens']);
          const outputTokens = nonNegativeFiniteNumber(chunkUsageRec['completion_tokens']);
          const promptDetailsRec = asRecord(chunkUsageRec['prompt_tokens_details']);
          const cacheReadTokens = nonNegativeFiniteNumber(promptDetailsRec?.['cached_tokens']);
          if (promptTokens !== undefined) lastPromptTokens = promptTokens;
          if (outputTokens !== undefined) lastOutputTokens = outputTokens;
          if (cacheReadTokens !== undefined) lastCacheReadTokens = cacheReadTokens;
          lastCacheWriteTokens = cacheWritesIn(chunkUsageRec) ?? lastCacheWriteTokens;
          lastThinkingTokens = nonNegativeFiniteNumber(asRecord(chunkUsageRec['completion_tokens_details'])?.['reasoning_tokens']) ?? lastThinkingTokens;
          usage = {
            inputTokens: lastPromptTokens,
            outputTokens: lastOutputTokens,
            cacheReadTokens: lastCacheReadTokens,
            ...(lastCacheWriteTokens
              ? { cacheWriteTokens: lastCacheWriteTokens, cacheWriteLongTokens: marks.writtenForAnHour(lastCacheReadTokens, lastCacheWriteTokens) }
              : {}),
            ...(lastThinkingTokens !== undefined ? { thinkingTokens: lastThinkingTokens } : {}),
          };
        }
        const firstChoice = Array.isArray(chunk.choices) ? asRecord(chunk.choices[0]) : null;
        if (typeof firstChoice?.['finish_reason'] === 'string' && firstChoice['finish_reason']) {
          finishReason = firstChoice['finish_reason'];
        }
        const deltaRec = asRecord(firstChoice?.['delta']);
        const deltaReasoning = thought.take(deltaRec);
        if (deltaReasoning) {
          kept.add(deltaReasoning.length);
          emitThinkingDelta(deltaReasoning);
        }
        const deltaText = answerIn(deltaRec?.['content']).text || nonEmptyString(deltaRec?.['refusal']);
        if (deltaText) {
          kept.add(deltaText.length);
          give(inText.take(deltaText));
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
            const entry = pendingTools.get(idx) ?? { id: tcId ?? '', name: '', args: '' };
            if (tcId && !entry.id) entry.id = tcId;
            entry.beside = besideCall(tcRec) ?? entry.beside;
            if (tcName) {
              kept.add(tcName.length);
              if (!entry.name) {
                entry.name = tcName;
                noteCallBegun();
              } else if (tcName !== entry.name) entry.name += tcName;
            }
            if (tcMalformedArgs) {
              entry.malformedArgs = true;
            } else if (tcArgs) {
              kept.add(tcArgs.length);
              entry.args += tcArgs;
            }
            pendingTools.set(idx, entry);
          }
        }
      }, { isWhole: () => finishReason !== undefined && pendingTools.size === 0 });
      if (!sawDone && finishReason === undefined && !await isWholeWithoutEnd(endpoint, { text, hasCalls: pendingTools.size > 0 })) {
        throw brokenOffAnswer(endpoint);
      }
      give(inText.rest({ isAll: pendingTools.size === 0 && !isTruncatedStopReason(finishReason) }));

      const made = [...pendingTools.entries()].sort(([a], [b]) => a - b).filter(([, tc]) => tc.name.length > 0).map(([, tc]) => tc);
      const toolCalls = made.map((tc) => {
        let args: Record<string, unknown> = {};
        let malformedArgs = Boolean(tc.malformedArgs);
        if (!malformedArgs) {
          try {
            const parsed = parseJsonExactly(tc.args || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
            else malformedArgs = true;
          } catch {
            malformedArgs = true;
          }
        }
        return { id: tc.id || randomUUID(), name: tc.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) };
      });

      return endOfAnswer(
        endpoint,
        messages,
        {
          text,
          thinkingBlocks: keptThought(thought, inText, made.map(({ beside }) => beside), finishReason),
          toolCalls: deduplicateToolCallIds(toolCalls),
          usage,
          ...(finishReason ? { finishReason } : {}),
        },
        { secrets: allSecrets, canAskAgain: canRetryAttempt() },
      );
    }),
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
