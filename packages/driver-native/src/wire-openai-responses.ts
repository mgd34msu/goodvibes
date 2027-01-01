import { randomUUID } from 'node:crypto';
import { parseJsonExactly } from '@goodvibes/redaction';
import { KeptInMemory } from '@goodvibes/sandbox';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { endOfAnswer } from './answer-end-reason.ts';
import { answerAsGiven, isKeptRefused, keptOutput, serviceMark } from './openai-reasoning-replay.ts';
import { computeStablePromptCacheKey } from './prompt-cache.ts';
import { brokenOffAnswer, providerName, saidError, unreadableAnswer } from './provider-error.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import type { AskedLevel } from './thinking-capabilities.ts';
import { LevelOfRequest } from './thinking-levels.ts';
import { loadedIn, noteRefusalOfTools, splitTools, withoutFinder } from './tools-on-demand.ts';
import { isWishRefused, SentSampling, shorter, wishFor } from './sampling-options.ts';
import { requestInit, setCopilotHeaders, type OpenAiOptions } from './wire-openai-chat.ts';
import {
  asRecord,
  classifyOpenAiErrorStatus,
  classifyResponseStream,
  collectEndpointSecrets,
  countedWhenBrokenOff,
  deduplicateToolCallIds,
  fetchProviderOnce,
  finiteNumber,
  hasHeaderCaseInsensitive,
  nonNegativeFiniteNumber,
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

function responsesPart(part: WirePart): Record<string, unknown> {
  if (part.type === 'text') return { type: 'input_text', text: part.text };
  return part.type === 'picture'
    ? { type: 'input_image', image_url: `data:${part.mimeType};base64,${part.dataBase64}` }
    : { type: 'input_file', filename: part.name, file_data: `data:application/pdf;base64,${part.dataBase64}` };
}

export interface ResponsesOptions extends OpenAiOptions {
  /** Leaves out what was kept of the thinking in all the messages. */
  readonly isWithoutThinking?: boolean | undefined;
  /** The provider refused it. Without it the same request is taken. */
  readonly onThinkingRefused?: (() => void) | undefined;
  /** The model is only to read the request, so that its provider goes on keeping it, and writes no answer. */
  readonly isOnlyRead?: boolean | undefined;
}

const responsesTool = (tool: CoreToolDefinition): Record<string, unknown> => ({
  type: 'function',
  name: tool.name,
  description: tool.description,
  parameters: getToolJsonSchema(tool),
  // Left out, this API makes every optional field required and the model invents values for them.
  strict: false,
});

/** The conversation as `/responses` takes it, without the instructions. The tools of `onDemand` stand where they were loaded. */
function inputOf(messages: readonly WireMessage[], from: string, isWithoutThinking: boolean, onDemand: readonly CoreToolDefinition[]): Array<Record<string, unknown>> {
  const loaded = loadedIn(messages, onDemand);
  const refusedUpTo = isWithoutThinking ? messages.length : messages.findLastIndex((m) => m.isEarlierThinkingRefused);
  const inputItems: Array<Record<string, unknown>> = [];
  let pendingRespVision: Array<Record<string, unknown>> = [];
  let pendingTools: CoreToolDefinition[] = [];
  const flushRespVision = (): void => {
    if (pendingTools.length > 0) {
      inputItems.push({ type: 'additional_tools', role: 'developer', tools: pendingTools.map(responsesTool) });
      pendingTools = [];
    }
    if (pendingRespVision.length > 0) {
      inputItems.push({ role: 'user', content: pendingRespVision });
      pendingRespVision = [];
    }
  };
  for (const [at, m] of messages.entries()) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      inputItems.push({ type: 'function_call_output', call_id: m.toolCallId ?? 'call', output: m.content });
      pendingTools.push(...loaded.get(m) ?? []);
      if (m.parts?.length) {
        pendingRespVision.push({ type: 'input_text', text: `[Visual content from ${m.toolName ?? 'tool'}]` }, ...m.parts.map(responsesPart));
      }
      continue;
    }
    flushRespVision();
    const given = m.role === 'assistant' && at >= refusedUpTo ? answerAsGiven(m, from) : undefined;
    if (given) {
      inputItems.push(...given);
    } else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      if (m.content) inputItems.push({ role: 'assistant', content: m.content });
      for (const tc of m.toolCalls) {
        inputItems.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
      }
    } else if (m.role === 'user' && m.parts?.length) {
      inputItems.push({ role: 'user', content: [...(m.content ? [{ type: 'input_text', text: m.content }] : []), ...m.parts.map(responsesPart)] });
    } else {
      inputItems.push({ role: m.role, content: m.content });
    }
  }
  flushRespVision();
  return inputItems;
}

/** What a request does without where a server doesn't know it. */
const OPTIONAL_FIELDS = ['include', 'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_options'] as const;
/** What a model of an address didn't take, so that the next request leaves it out at once. */
const REFUSED = new Set<string>();

export function forgetRefusedParts(): void {
  REFUSED.clear();
}

/** OpenAI's newer format, at `/responses`. Nothing of a request or an answer is stored there. */
export async function callOpenAiResponses(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  firstLevel?: AskedLevel,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  options: ResponsesOptions = {},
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
  setCopilotHeaders(headers, messages);
  const isSubscription = options.providerId === 'openai-codex';
  if (isSubscription && options.sessionId) headers['session_id'] = options.sessionId;
  const bareModel = stripProviderPrefix(model, options.customProviderIds);
  const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n').trim();
  const cacheKey = isSubscription ? options.sessionId : instructions && computeStablePromptCacheKey(options.providerId ?? endpoint.kind, bareModel, instructions);
  const from = serviceMark(endpoint.baseUrl);
  let offered = splitTools(tools);
  const toolsField = (): { readonly tools?: unknown[] } => (offered.atOnce.length > 0 ? { tools: offered.atOnce.map(responsesTool) } : {});
  /**
   * The instructions go in front of the conversation. In the field of their own OpenAI's newer models read them after it,
   * and they cost their full price with each request.
   */
  const inputWith = (isWithoutThinking: boolean): unknown[] => [
    ...(instructions ? [{ role: hasHeaderCaseInsensitive(headers, 'editor-version') ? 'system' : 'developer', content: instructions }] : []),
    ...inputOf(messages, from, isWithoutThinking, offered.onDemand),
  ];
  let isWithoutThinking = options.isWithoutThinking === true;
  const bodyObj: Record<string, unknown> = {
    model: bareModel,
    store: false,
    input: inputWith(isWithoutThinking),
    stream: true,
    include: ['reasoning.encrypted_content'],
    parallel_tool_calls: true,
    ...(!options.noCacheWrite && cacheKey ? { prompt_cache_key: cacheKey } : {}),
    ...(options.isOnlyRead ? { prompt_cache_options: { prewarm: true } } : {}),
    ...toolsField(),
  };

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  const responsesUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/responses`;
  const asked = `${responsesUrl} ${bareModel}`;
  const level = new LevelOfRequest(asked, firstLevel, options.isLevelUnsure === true);
  const isRefused = (part: string): boolean => REFUSED.has(`${asked} ${part}`);
  const { wished } = options;
  let wishedLongest = wishFor(asked, 'max_output_tokens', wished?.longest);
  bodyObj['max_output_tokens'] = shorter(options.longestAnswer, wishedLongest);
  // This API has nothing else of that kind.
  const sampling = new SentSampling(asked, wished, { temperature: 'temperature', topP: 'top_p' });
  Object.assign(bodyObj, sampling.fields());
  const putLevel = (): void => {
    const effort = level.current;
    bodyObj['reasoning'] = effort && { effort, ...(effort === 'none' || isRefused('summary') ? {} : { summary: 'auto' }) };
  };
  const putInstructions = (): void => {
    bodyObj['instructions'] = instructions || 'You are a helpful assistant.';
    bodyObj['input'] = inputOf(messages, from, isWithoutThinking, offered.onDemand);
  };
  putLevel();
  if (isRefused('without instructions')) putInstructions();
  for (const field of OPTIONAL_FIELDS) if (isRefused(field)) delete bodyObj[field];
  /** Whether a refused request can go out once more with something in it changed. */
  const changeAfter = (refusal: unknown): boolean => {
    if (!(refusal instanceof ProviderHttpError) || ![400, 403, 404, 422].includes(refusal.statusCode) || options.isAskedElsewhere?.(refusal)) return false;
    const said = refusal.body;
    const refuse = (part: string): boolean => {
      if (isRefused(part)) return false;
      REFUSED.add(`${asked} ${part}`);
      return true;
    };
    const putInput = (): true => {
      if (bodyObj['instructions'] === undefined) bodyObj['input'] = inputWith(isWithoutThinking);
      else putInstructions();
      return true;
    };
    if (offered.onDemand.length > 0 && noteRefusalOfTools(refusal, endpoint.baseUrl, model)) {
      offered = splitTools(withoutFinder(tools));
      Object.assign(bodyObj, toolsField());
      return putInput();
    }
    if (!isWithoutThinking && isKeptRefused(refusal, messages)) {
      options.onThinkingRefused?.();
      isWithoutThinking = true;
      return putInput();
    }
    if (isWishRefused(refusal, asked, 'max_output_tokens', wishedLongest)) {
      wishedLongest = undefined;
      bodyObj['max_output_tokens'] = options.longestAnswer;
      return true;
    }
    if (sampling.isRefused(refusal)) {
      Object.assign(bodyObj, sampling.fields());
      return true;
    }
    // An account has to be verified before it gets to read what the model thinks.
    if (/reasoning[._ ]summar/i.test(said) && level.current !== undefined && refuse('summary')) {
      putLevel();
      return true;
    }
    const field = OPTIONAL_FIELDS.find((name) => bodyObj[name] !== undefined && new RegExp(`\\b${name}\\b`).test(said));
    if (field) {
      delete bodyObj[field];
      return refuse(field);
    }
    if (bodyObj['instructions'] === undefined && /\binstructions\b/i.test(said) && refuse('without instructions')) {
      putInstructions();
      return true;
    }
    if (!level.isRefused(said)) return false;
    putLevel();
    return true;
  };
  const request = async (): Promise<Response> => {
    try {
      return await fetchProviderOnce(
        fetchImpl,
        responsesUrl,
        requestInit(endpoint, responsesUrl, headers, JSON.stringify(bodyObj), signal),
        {
          label: providerName(endpoint),
          secretValues: allSecrets,
          ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        },
      );
    } catch (refusal) {
      if (!changeAfter(refusal)) throw refusal;
      return request();
    }
  };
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
    () => countedWhenBrokenOff(async (usesNow): Promise<ParsedLlmResponse> => {
      const resp = await request();
      options.onTaken?.(level.taken());
      wished?.onTaken?.(wishedLongest && shorter(options.longestAnswer, wishedLongest));

      let text = '';
      /** All of the answer as it came, each at its place. */
      const output = new Map<number, Record<string, unknown>>();
      const kept = new KeptInMemory(WHOLE_REPLY);
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
      const fnAccum = new Map<
        string,
        { id: string; name: string; args: string; hasExplicitItemId: boolean; malformedArgs?: boolean | undefined }
      >();
      const upsertFnCall = (
        itemId: string | undefined,
        callId: string | undefined,
        patch: {
          readonly name?: string | undefined;
          readonly args?: string | undefined;
          readonly overwriteArgs?: boolean | undefined;
          readonly malformedArgs?: boolean | undefined;
        },
        excludeKeys?: ReadonlySet<string>,
      ): string => {
        const matchedKeys: string[] = [];
        const addMatch = (k: string | undefined): void => {
          if (k && fnAccum.has(k) && !excludeKeys?.has(k) && !matchedKeys.includes(k)) matchedKeys.push(k);
        };
        if (itemId) {
          addMatch(itemId);
          // Always adopt an earlier id-less entry sharing `callId` even if `itemId` already exists
          // (e.g. `function_call_arguments.delta` arrived with `item_id` after id-less `output_item.added`),
          // while NEVER collapsing a distinct explicit `itemId` (`!v.hasExplicitItemId`).
          if (callId) {
            const directByCall = fnAccum.get(callId);
            if (directByCall && !directByCall.hasExplicitItemId && !excludeKeys?.has(callId)) {
              addMatch(callId);
            }
            for (const [k, v] of fnAccum.entries()) {
              if (!v.hasExplicitItemId && v.id === callId && !excludeKeys?.has(k)) {
                addMatch(k);
                break;
              }
            }
          }
        } else if (callId) {
          if (fnAccum.has(callId) && !excludeKeys?.has(callId)) {
            addMatch(callId);
          } else {
            for (const [k, v] of fnAccum.entries()) {
              if (v.id === callId && !excludeKeys?.has(k)) {
                addMatch(k);
                break;
              }
            }
          }
        }
        let canonicalKey: string;
        let nextHasExplicitItemId: boolean;
        if (itemId) {
          canonicalKey = itemId;
          nextHasExplicitItemId = true;
        } else if (matchedKeys.length > 0) {
          canonicalKey = matchedKeys[0]!;
          nextHasExplicitItemId = fnAccum.get(canonicalKey)!.hasExplicitItemId;
        } else if (callId) {
          canonicalKey = fnAccum.has(callId) ? `${callId}#${randomUUID()}` : callId;
          nextHasExplicitItemId = false;
        } else {
          canonicalKey = randomUUID();
          nextHasExplicitItemId = false;
        }
        let mergedId = callId;
        let mergedName = '';
        let mergedArgs = '';
        let mergedMalformed = false;
        for (const k of matchedKeys) {
          const prev = fnAccum.get(k)!;
          if (!mergedId && prev.id) mergedId = prev.id;
          if (!mergedName && prev.name) mergedName = prev.name;
          if (prev.args.length > mergedArgs.length) mergedArgs = prev.args;
          if (prev.malformedArgs) mergedMalformed = true;
          if (k !== canonicalKey) fnAccum.delete(k);
        }
        const nextName = patch.name || mergedName;
        const nextArgs = patch.args !== undefined && (patch.overwriteArgs || (patch.args.length > 0 && mergedArgs.length === 0))
          ? patch.args
          : (patch.args !== undefined && patch.args.length > 0 && !mergedArgs ? patch.args : mergedArgs);
        const nextMalformed = patch.overwriteArgs
          ? Boolean(patch.malformedArgs)
          : (mergedMalformed || Boolean(patch.malformedArgs));
        if (patch.name && patch.name !== mergedName) kept.add(patch.name.length);
        if (nextArgs.length > mergedArgs.length) kept.add(nextArgs.length - mergedArgs.length);
        fnAccum.set(canonicalKey, {
          id: mergedId ?? canonicalKey,
          name: nextName,
          args: nextArgs,
          hasExplicitItemId: nextHasExplicitItemId,
          ...(nextMalformed ? { malformedArgs: true } : {}),
        });
        return canonicalKey;
      };
      /** Where the calls stand. Some servers give a call another id in each event, but its place stays. */
      const idAtPlace = new Map<number, string>();
      const firstIdOf = (id: string | undefined, place: number | undefined, callId?: string): string | undefined => {
        const there = place === undefined ? undefined : idAtPlace.get(place);
        const isKnown = id !== undefined && fnAccum.has(id);
        if (there !== undefined && !isKnown && (callId === undefined || fnAccum.get(there)?.id === callId)) return there;
        if (place !== undefined && id !== undefined && callId !== undefined) idAtPlace.set(place, id);
        return id;
      };
      /** The part of the thinking that came last. */
      let thinkingPart: string | undefined;
      const deltaSeenTextParts = new Set<string>();
      const doneSeenTextParts = new Set<string>();
      let sawUnkeyedTextDelta = false;
      let sawUnkeyedTextDone = false;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let thinkingTokens: number | undefined;
      let finishReason: string | undefined;
      let sawTerminalResponse = false;
      /** A server that doesn't know how to only read a request begins to answer it. */
      let hasBegun = false;
      const usage = (): NonNullable<ParsedLlmResponse['usage']> => ({
        inputTokens,
        outputTokens,
        cacheReadTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      });
      /** Said once, together with the end, also when the answer failed. */
      const readUsage = (response: Record<string, unknown> | null): void => {
        const usageRec = asRecord(response?.['usage']);
        inputTokens = nonNegativeFiniteNumber(usageRec?.['input_tokens']) ?? inputTokens;
        outputTokens = nonNegativeFiniteNumber(usageRec?.['output_tokens']) ?? outputTokens;
        const inputDetails = asRecord(usageRec?.['input_tokens_details']);
        cacheReadTokens = nonNegativeFiniteNumber(inputDetails?.['cached_tokens']) ?? cacheReadTokens;
        cacheWriteTokens = nonNegativeFiniteNumber(inputDetails?.['cache_write_tokens']) ?? cacheWriteTokens;
        thinkingTokens = nonNegativeFiniteNumber(asRecord(usageRec?.['output_tokens_details'])?.['reasoning_tokens']) ?? thinkingTokens;
      };
      usesNow(() => ({ said: usage(), uncounted: inputTokens > 0 ? 0 : kept.length }));

      const classified = await classifyResponseStream(resp);
      if (classified.kind === 'sse' && classified.stream) {
        await readSseLines(classified.stream, (data) => {
          let rawEv: unknown;
          try {
            rawEv = JSON.parse(data);
          } catch {
            return;
          }
          if (!asRecord(rawEv)) return;
          const ev = rawEv as {
            type?: string;
            delta?: string;
            text?: string;
            refusal?: string;
            arguments?: string;
            item_id?: string;
            code?: string;
            message?: string;
            error?: { code?: string; type?: string; message?: string };
            item?: { id?: string; call_id?: string; type?: string; name?: string; arguments?: string };
            response?: {
              status?: string;
              error?: { code?: string; type?: string; message?: string };
              incomplete_details?: { reason?: string };
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                input_tokens_details?: { cached_tokens?: number };
              };
            };
          };
          if (ev.type === 'response.failed' || ev.type === 'error') {
            const respRec = asRecord(ev.response);
            readUsage(respRec);
            const rawErr = respRec?.['error'] ?? ev.error;
            const errRec = asRecord(rawErr);
            const errType = nonEmptyString(errRec?.['type']);
            const code = nonEmptyString(errRec?.['code']) ?? nonEmptyString(ev.code) ?? errType;
            const status = classifyOpenAiErrorStatus({
              status: errRec?.['status'],
              code: errRec?.['code'] ?? code,
              type: errType,
            });
            throw saidError(endpoint, rawErr ?? { code: ev.code, message: ev.message }, { statusCode: status, errorCode: code, secrets: allSecrets });
          }
          hasBegun ||= ev.type === 'response.output_item.added';
          const deltaStr = nonEmptyString(ev.delta);
          const itemIdStr = nonEmptyString(ev.item_id);
          const itemRec = asRecord(ev.item);
          const rawEvRec = rawEv as Record<string, unknown>;
          const rawContentIdx = finiteNumber(rawEvRec['content_index']);
          const rawOutputIdx = finiteNumber(rawEvRec['output_index']);
          // Why it won't answer comes in events of its own.
          const doneText = ev.type === 'response.refusal.done' ? ev.refusal : ev.text;
          const callItemId = firstIdOf(itemIdStr, rawOutputIdx);
          const textPartKeys: string[] = [];
          if (itemIdStr) textPartKeys.push(`item:${itemIdStr}:${rawContentIdx ?? 0}`);
          if (rawOutputIdx !== undefined) textPartKeys.push(`out:${rawOutputIdx}:${rawContentIdx ?? 0}`);
          if (ev.type === 'response.output_item.done' && itemRec) {
            kept.add(nonEmptyString(itemRec['encrypted_content'])?.length ?? 0);
            output.set(rawOutputIdx ?? output.size, itemRec);
          }
          if ((ev.type === 'response.output_text.delta' || ev.type === 'response.refusal.delta') && deltaStr) {
            if (textPartKeys.length > 0) {
              for (const k of textPartKeys) deltaSeenTextParts.add(k);
            } else {
              sawUnkeyedTextDelta = true;
            }
            kept.add(deltaStr.length);
            text += deltaStr;
            emitDelta(deltaStr);
          } else if ((ev.type === 'response.output_text.done' || ev.type === 'response.refusal.done') && typeof doneText === 'string' && doneText) {
            const alreadyStreamed = textPartKeys.length > 0
              ? sawUnkeyedTextDelta || textPartKeys.some((k) => deltaSeenTextParts.has(k) || doneSeenTextParts.has(k))
              : sawUnkeyedTextDelta || sawUnkeyedTextDone || deltaSeenTextParts.size > 0 || doneSeenTextParts.size > 0;
            if (!alreadyStreamed) {
              if (textPartKeys.length > 0) {
                for (const k of textPartKeys) doneSeenTextParts.add(k);
              } else {
                sawUnkeyedTextDone = true;
              }
              kept.add(doneText.length);
              text += doneText;
              emitDelta(doneText);
            }
          } else if ((ev.type === 'response.reasoning_summary_text.delta' || ev.type === 'response.reasoning_text.delta') && deltaStr) {
            kept.add(deltaStr.length);
            const part = [rawOutputIdx ?? itemIdStr, rawEvRec['summary_index'] ?? rawContentIdx].join(':');
            emitThinkingDelta(thinkingPart === undefined || thinkingPart === part ? deltaStr : `\n\n${deltaStr}`);
            thinkingPart = part;
          } else if (ev.type === 'response.output_item.added' && itemRec?.['type'] === 'function_call') {
            noteCallBegun();
            const callId = nonEmptyString(itemRec['call_id']);
            const itemId = firstIdOf(nonEmptyString(itemRec['id']), rawOutputIdx, callId);
            const rawItemArgs = itemRec['arguments'];
            const addedArgs = typeof rawItemArgs === 'string' && rawItemArgs.length > 0 ? rawItemArgs : undefined;
            const malformedArgs = rawItemArgs !== undefined && rawItemArgs !== null && typeof rawItemArgs !== 'string';
            upsertFnCall(itemId, callId, {
              name: nonEmptyString(itemRec['name']),
              args: addedArgs,
              malformedArgs,
            });
          } else if (ev.type === 'response.function_call_arguments.delta' && callItemId && deltaStr) {
            kept.add(deltaStr.length);
            const acc = fnAccum.get(callItemId);
            if (acc) {
              acc.args += deltaStr;
            } else {
              fnAccum.set(callItemId, { id: callItemId, name: '', args: deltaStr, hasExplicitItemId: true });
            }
          } else if (ev.type === 'response.function_call_arguments.done' && callItemId && typeof ev.arguments === 'string') {
            const acc = fnAccum.get(callItemId);
            if (acc) {
              if (ev.arguments.length > 0) {
                if (ev.arguments.length > acc.args.length) {
                  kept.add(ev.arguments.length - acc.args.length);
                }
                acc.args = ev.arguments;
                acc.malformedArgs = undefined;
              }
            } else {
              kept.add(ev.arguments.length);
              fnAccum.set(callItemId, { id: callItemId, name: '', args: ev.arguments, hasExplicitItemId: true });
            }
          } else if (ev.type === 'response.output_item.done' && itemRec?.['type'] === 'function_call') {
            const callId = nonEmptyString(itemRec['call_id']);
            const itemId = firstIdOf(nonEmptyString(itemRec['id']), rawOutputIdx, callId);
            const rawItemArgs = itemRec['arguments'];
            const doneArgs = typeof rawItemArgs === 'string' && rawItemArgs.length > 0 ? rawItemArgs : undefined;
            const malformedArgs = rawItemArgs !== undefined && rawItemArgs !== null && typeof rawItemArgs !== 'string';
            upsertFnCall(itemId, callId, {
              name: nonEmptyString(itemRec['name']),
              args: doneArgs,
              overwriteArgs: doneArgs !== undefined,
              malformedArgs,
            });
          } else if (ev.type === 'response.completed' || ev.type === 'response.done' || ev.type === 'response.incomplete') {
            sawTerminalResponse = true;
            const respRec = asRecord(ev.response);
            readUsage(respRec);
            if (ev.type === 'response.incomplete' && !respRec) {
              finishReason = 'length';
            }
            if (respRec) {
              if (respRec['status'] === 'failed' || respRec['error']) {
                const rawErr = respRec['error'] ?? ev.error;
                const errRec = asRecord(rawErr);
                const errType = nonEmptyString(errRec?.['type']);
                const code = nonEmptyString(errRec?.['code']) ?? nonEmptyString(ev.code) ?? errType;
                const status = classifyOpenAiErrorStatus({
                  status: errRec?.['status'],
                  code: errRec?.['code'] ?? code,
                  type: errType,
                });
                throw saidError(endpoint, rawErr ?? { code: ev.code, message: ev.message }, { statusCode: status, errorCode: code, secrets: allSecrets });
              }
              if (text.length === 0) {
                const directOut = nonEmptyString(respRec['output_text']);
                if (directOut) {
                  kept.add(directOut.length);
                  text = directOut;
                  emitDelta(directOut);
                } else if (Array.isArray(respRec['output'])) {
                  for (const outItem of respRec['output']) {
                    const outRec = asRecord(outItem);
                    if (outRec?.['type'] === 'message' && Array.isArray(outRec['content'])) {
                      for (const part of outRec['content']) {
                        const partRec = asRecord(part);
                        const partText = nonEmptyString(partRec?.['text']) ?? nonEmptyString(partRec?.['refusal']);
                        if (partText) {
                          kept.add(partText.length);
                          text += partText;
                          emitDelta(partText);
                        }
                      }
                    }
                  }
                }
              }
              if (Array.isArray(respRec['output'])) {
                const matchedKeysInCompletedPass = new Set<string>();
                const hasCome = output.size > 0;
                for (const [place, outItem] of respRec['output'].entries()) {
                  const outRec = asRecord(outItem);
                  if (outRec && !hasCome) output.set(place, outRec);
                  if (outRec?.['type'] === 'function_call') {
                    const callId = nonEmptyString(outRec['call_id']);
                    const itemId = firstIdOf(nonEmptyString(outRec['id']), place, callId);
                    const name = typeof outRec['name'] === 'string' ? outRec['name'] : '';
                    const rawOutArgs = outRec['arguments'];
                    const outArgs = typeof rawOutArgs === 'string' && rawOutArgs.length > 0 ? rawOutArgs : undefined;
                    const malformedArgs = rawOutArgs !== undefined && rawOutArgs !== null && typeof rawOutArgs !== 'string';
                    if (name || itemId || callId) {
                      const matchedKey = upsertFnCall(
                        itemId,
                        callId,
                        {
                          name: name || undefined,
                          args: outArgs,
                          malformedArgs,
                        },
                        matchedKeysInCompletedPass,
                      );
                      matchedKeysInCompletedPass.add(matchedKey);
                    }
                  }
                }
              }
              if (ev.type === 'response.incomplete' || respRec['status'] === 'incomplete') {
                const incRec = asRecord(respRec['incomplete_details']);
                const reason = typeof incRec?.['reason'] === 'string' ? incRec['reason'].trim().toLowerCase() : '';
                finishReason = reason === 'max_output_tokens'
                  ? 'max_tokens'
                  : reason === 'content_filter'
                    ? 'content_filter'
                    : (reason || 'length');
              }
            }
          }
        }, {
          isWhole: () => sawTerminalResponse && fnAccum.size === 0,
          ...(options.isOnlyRead ? { isFinished: () => hasBegun || sawTerminalResponse } : {}),
        });
        if (options.isOnlyRead && hasBegun) return { text: '', toolCalls: [], usage: usage() };
        if (!sawTerminalResponse) throw brokenOffAnswer(endpoint);
        for (const acc of fnAccum.values()) {
          let args: Record<string, unknown> = {};
          let malformedArgs = Boolean(acc.malformedArgs);
          if (!malformedArgs) {
            try {
              const parsed = parseJsonExactly(acc.args || '{}');
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
              else malformedArgs = true;
            } catch {
              malformedArgs = true;
            }
          }
          if (acc.name) toolCalls.push({ id: acc.id, name: acc.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) });
        }
      } else {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, endpoint);
        if (!asRecord(rawJson)) throw unreadableAnswer(providerName(endpoint), 'there is no reply in it');
        readUsage(asRecord(rawJson));
        const json = rawJson as {
          status?: string;
          error?: { code?: string; message?: string };
          incomplete_details?: { reason?: string };
          output_text?: string;
          output?: Array<{ type?: string; call_id?: string; name?: string; arguments?: string; content?: Array<{ type?: string; text?: string }> }>;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            input_tokens_details?: { cached_tokens?: number };
          };
        };
        if (json.status === 'failed' || json.error) {
          const errRec = asRecord(json.error);
          const errType = nonEmptyString(errRec?.['type']);
          const code = nonEmptyString(errRec?.['code']) ?? errType;
          throw saidError(endpoint, json.error ?? {}, { statusCode: classifyOpenAiErrorStatus(errRec ?? undefined), errorCode: code, secrets: allSecrets });
        }
        if (json.status === 'incomplete') {
          const incRec = asRecord(json.incomplete_details);
          const reason = typeof incRec?.['reason'] === 'string' ? incRec['reason'].trim().toLowerCase() : '';
          finishReason = reason === 'max_output_tokens'
            ? 'max_tokens'
            : reason === 'content_filter'
              ? 'content_filter'
              : (reason || 'length');
        }
        if (typeof json.output_text === 'string' && json.output_text) {
          text = json.output_text;
          emitDelta(text);
        }
        if (!Array.isArray(json.output) && (typeof json.output_text !== 'string' || (json.output !== undefined && json.output !== null))) {
          throw unreadableAnswer(providerName(endpoint), 'there is no reply in it');
        }
        const hasOutputText = typeof json.output_text === 'string' && json.output_text.length > 0;
        for (const [place, rawItem] of (Array.isArray(json.output) ? json.output : []).entries()) {
          const itemRec = asRecord(rawItem);
          if (!itemRec) continue;
          output.set(place, itemRec);
          const itemType = typeof itemRec['type'] === 'string' ? itemRec['type'] : '';
          if (itemType === 'function_call' && typeof itemRec['name'] === 'string' && itemRec['name']) {
            let args: Record<string, unknown> = {};
            let malformedArgs = false;
            const rawArgs = itemRec['arguments'];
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
              id: typeof itemRec['call_id'] === 'string' && itemRec['call_id'] ? itemRec['call_id'] : randomUUID(),
              name: itemRec['name'],
              args,
              ...(malformedArgs ? { malformedArgs: true } : {}),
            });
          } else if (!hasOutputText && itemType === 'message') {
            const rawItemContent = itemRec['content'];
            if (rawItemContent !== undefined && rawItemContent !== null && !Array.isArray(rawItemContent)) {
              throw unreadableAnswer(providerName(endpoint), 'the text in it is not a list of parts');
            }
            for (const rawPart of Array.isArray(rawItemContent) ? rawItemContent : []) {
              const partRec = asRecord(rawPart);
              const partText = nonEmptyString(partRec?.['text']) ?? nonEmptyString(partRec?.['refusal']);
              if (partText) {
                text += partText;
                emitDelta(partText);
              }
            }
          }
        }
      }

      if (options.isOnlyRead) return { text: '', toolCalls: [], usage: usage() };
      const answer = { text, toolCalls: deduplicateToolCallIds(toolCalls) };
      const inOrder = [...output].sort(([a], [b]) => a - b).map(([, item]) => item);
      const thinkingBlocks = finishReason ? [] : keptOutput(inOrder, answer, endpoint.baseUrl);
      return endOfAnswer(endpoint, messages, {
        ...answer,
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
        ...(finishReason ? { finishReason } : {}),
        usage: usage(),
      }, { secrets: allSecrets, canAskAgain: canRetryAttempt() });
    }),
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}
