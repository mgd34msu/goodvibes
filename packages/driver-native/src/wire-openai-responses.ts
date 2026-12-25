import { randomUUID } from 'node:crypto';
import type { ReasoningEffort } from '@goodvibes/contracts';
import { parseJsonExactly, redactKnownValues } from '@goodvibes/redaction';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { ProviderHttpError, withRetry } from './retry.ts';
import {
  asRecord,
  classifyOpenAiErrorStatus,
  classifyResponseStream,
  collectEndpointSecrets,
  deduplicateToolCallIds,
  fetchProviderOnce,
  finiteNumber,
  nonNegativeFiniteNumber,
  MAX_ACCUMULATED_RESPONSE_CHARS,
  MAX_NON_SSE_RESPONSE_BYTES,
  MAX_STREAM_TOOL_CALLS,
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

/** OpenAI Codex / Responses API (`/responses`) streaming adapter. */
export async function callOpenAiResponses(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: { readonly noCacheWrite?: boolean | undefined; readonly customProviderIds?: ReadonlySet<string> | undefined },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) {
    setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${endpoint.apiKey}`);
  }
  const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n').trim()
    || 'You are a helpful assistant.';
  const inputItems: Array<Record<string, unknown>> = [];
  let pendingRespVision: Array<Record<string, unknown>> = [];
  const flushRespVision = (): void => {
    if (pendingRespVision.length > 0) {
      inputItems.push({ role: 'user', content: pendingRespVision });
      pendingRespVision = [];
    }
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      inputItems.push({ type: 'function_call_output', call_id: m.toolCallId ?? 'call', output: m.content });
      if (m.images && m.images.length > 0) {
        const imgs = m.images.filter((img) => img.mimeType.startsWith('image/'));
        const pdfs = m.images.filter((img) => img.mimeType === 'application/pdf');
        if (imgs.length > 0) {
          pendingRespVision.push({ type: 'input_text', text: `[Visual content from ${m.toolName ?? 'tool'}]` });
          for (const img of imgs) {
            pendingRespVision.push({ type: 'input_image', image_url: `data:${img.mimeType};base64,${img.dataBase64}` });
          }
        }
        for (const pdf of pdfs) {
          pendingRespVision.push({
            type: 'input_file',
            filename: pdf.path ?? 'document.pdf',
            file_data: `data:application/pdf;base64,${pdf.dataBase64}`,
          });
        }
      }
      continue;
    }
    flushRespVision();
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      if (m.content) inputItems.push({ role: 'assistant', content: m.content });
      for (const tc of m.toolCalls) {
        inputItems.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
      }
    } else if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content.length > 0) {
        parts.push({ type: 'input_text', text: m.content });
      }
      for (const att of m.attachments) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ type: 'input_image', image_url: `data:${att.mimeType};base64,${att.dataBase64}` });
        } else if (att.mimeType === 'application/pdf' && att.dataBase64) {
          parts.push({
            type: 'input_file',
            filename: att.name || 'document.pdf',
            file_data: `data:application/pdf;base64,${att.dataBase64}`,
          });
        } else if (att.path) {
          parts.push({ type: 'input_text', text: `[Attached file: ${att.name} (${att.mimeType}) at ${att.path}]` });
        }
      }
      inputItems.push({ role: 'user', content: parts.length > 0 ? parts : m.content });
    } else {
      inputItems.push({ role: m.role, content: m.content });
    }
  }
  flushRespVision();
  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model, cacheOpts?.customProviderIds),
    store: false,
    instructions,
    input: inputItems,
    stream: true,
    parallel_tool_calls: true,
    ...(!cacheOpts?.noCacheWrite && endpoint.headers?.['session_id'] ? { prompt_cache_key: endpoint.headers['session_id'] } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: getToolJsonSchema(t),
            // Left out, this API makes every optional field required and the model invents values for them.
            strict: false,
          })),
        }
      : {}),
    ...(reasoningEffort && reasoningEffort !== 'none'
      ? { reasoning: { effort: reasoningEffort === 'max' ? 'high' : reasoningEffort, summary: 'auto' } }
      : {}),
  };

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  const responsesUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/responses`;
  const responsesBodyStr = JSON.stringify(bodyObj);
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
      const resp = await fetchProviderOnce(
        fetchImpl,
        responsesUrl,
        { method: 'POST', redirect: 'error', headers, signal, body: responsesBodyStr },
        {
          label: 'OpenAI Responses',
          secretValues: allSecrets,
          ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        },
      );

      let text = '';
      let accumulatedChars = 0;
      const chargeAccumulatedChars = (n: number): void => {
        accumulatedChars += n;
        if (accumulatedChars > MAX_ACCUMULATED_RESPONSE_CHARS) {
          throw new Error(`OpenAI Responses stream exceeded ${MAX_ACCUMULATED_RESPONSE_CHARS} accumulated character cap`);
        }
      };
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
        if (!fnAccum.has(canonicalKey) && fnAccum.size >= MAX_STREAM_TOOL_CALLS) {
          throw new Error(`OpenAI Responses stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
        }
        const nextName = patch.name || mergedName;
        const nextArgs = patch.args !== undefined && (patch.overwriteArgs || (patch.args.length > 0 && mergedArgs.length === 0))
          ? patch.args
          : (patch.args !== undefined && patch.args.length > 0 && !mergedArgs ? patch.args : mergedArgs);
        const nextMalformed = patch.overwriteArgs
          ? Boolean(patch.malformedArgs)
          : (mergedMalformed || Boolean(patch.malformedArgs));
        if (patch.name && patch.name !== mergedName) chargeAccumulatedChars(patch.name.length);
        if (nextArgs.length > mergedArgs.length) chargeAccumulatedChars(nextArgs.length - mergedArgs.length);
        fnAccum.set(canonicalKey, {
          id: mergedId ?? canonicalKey,
          name: nextName,
          args: nextArgs,
          hasExplicitItemId: nextHasExplicitItemId,
          ...(nextMalformed ? { malformedArgs: true } : {}),
        });
        return canonicalKey;
      };
      const deltaSeenTextParts = new Set<string>();
      const doneSeenTextParts = new Set<string>();
      let sawUnkeyedTextDelta = false;
      let sawUnkeyedTextDone = false;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let thinkingTokens: number | undefined;
      let finishReason: string | undefined;
      let sawTerminalResponse = false;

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
            const rawErr = respRec?.['error'] ?? ev.error;
            const errRec = asRecord(rawErr);
            const errType = nonEmptyString(errRec?.['type']);
            const code = nonEmptyString(errRec?.['code']) ?? nonEmptyString(ev.code) ?? errType;
            const status = classifyOpenAiErrorStatus({
              status: errRec?.['status'],
              code: errRec?.['code'] ?? code,
              type: errType,
            });
            const safeBody = redactKnownValues(JSON.stringify(rawErr ?? ev) ?? 'error', allSecrets);
            const rawMsg = nonEmptyString(errRec?.['message'])
              ?? nonEmptyString(rawErr)
              ?? nonEmptyString(ev.message);
            const safeMsg = rawMsg !== undefined
              ? redactKnownValues(rawMsg, allSecrets)
              : (errRec?.['message'] !== undefined || ev.message !== undefined ? safeBody : `OpenAI Responses ${ev.type}`);
            throw new ProviderHttpError(`OpenAI Responses stream error: ${safeMsg}`, {
              statusCode: status,
              errorCode: code,
              body: safeBody,
            });
          }
          const deltaStr = nonEmptyString(ev.delta);
          const itemIdStr = nonEmptyString(ev.item_id);
          const itemRec = asRecord(ev.item);
          const rawEvRec = rawEv as Record<string, unknown>;
          const rawContentIdx = finiteNumber(rawEvRec['content_index']);
          const rawOutputIdx = finiteNumber(rawEvRec['output_index']);
          const textPartKeys: string[] = [];
          if (itemIdStr) textPartKeys.push(`item:${itemIdStr}:${rawContentIdx ?? 0}`);
          if (rawOutputIdx !== undefined) textPartKeys.push(`out:${rawOutputIdx}:${rawContentIdx ?? 0}`);
          if (ev.type === 'response.output_text.delta' && deltaStr) {
            if (textPartKeys.length > 0) {
              for (const k of textPartKeys) deltaSeenTextParts.add(k);
            } else {
              sawUnkeyedTextDelta = true;
            }
            chargeAccumulatedChars(deltaStr.length);
            text += deltaStr;
            emitDelta(deltaStr);
          } else if (ev.type === 'response.output_text.done' && typeof ev.text === 'string' && ev.text) {
            const alreadyStreamed = textPartKeys.length > 0
              ? sawUnkeyedTextDelta || textPartKeys.some((k) => deltaSeenTextParts.has(k) || doneSeenTextParts.has(k))
              : sawUnkeyedTextDelta || sawUnkeyedTextDone || deltaSeenTextParts.size > 0 || doneSeenTextParts.size > 0;
            if (!alreadyStreamed) {
              if (textPartKeys.length > 0) {
                for (const k of textPartKeys) doneSeenTextParts.add(k);
              } else {
                sawUnkeyedTextDone = true;
              }
              chargeAccumulatedChars(ev.text.length);
              text += ev.text;
              emitDelta(ev.text);
            }
          } else if ((ev.type === 'response.reasoning_summary_text.delta' || ev.type === 'response.reasoning_text.delta') && deltaStr) {
            chargeAccumulatedChars(deltaStr.length);
            emitThinkingDelta(deltaStr);
          } else if (ev.type === 'response.output_item.added' && itemRec?.['type'] === 'function_call') {
            const itemId = nonEmptyString(itemRec['id']);
            const callId = nonEmptyString(itemRec['call_id']);
            const rawItemArgs = itemRec['arguments'];
            const addedArgs = typeof rawItemArgs === 'string' && rawItemArgs.length > 0 ? rawItemArgs : undefined;
            const malformedArgs = rawItemArgs !== undefined && rawItemArgs !== null && typeof rawItemArgs !== 'string';
            upsertFnCall(itemId, callId, {
              name: nonEmptyString(itemRec['name']),
              args: addedArgs,
              malformedArgs,
            });
          } else if (ev.type === 'response.function_call_arguments.delta' && itemIdStr && deltaStr) {
            chargeAccumulatedChars(deltaStr.length);
            const acc = fnAccum.get(itemIdStr);
            if (acc) {
              acc.args += deltaStr;
            } else {
              if (fnAccum.size >= MAX_STREAM_TOOL_CALLS) {
                throw new Error(`OpenAI Responses stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
              }
              fnAccum.set(itemIdStr, { id: itemIdStr, name: '', args: deltaStr, hasExplicitItemId: true });
            }
          } else if (ev.type === 'response.function_call_arguments.done' && itemIdStr && typeof ev.arguments === 'string') {
            const acc = fnAccum.get(itemIdStr);
            if (acc) {
              if (ev.arguments.length > 0) {
                if (ev.arguments.length > acc.args.length) {
                  chargeAccumulatedChars(ev.arguments.length - acc.args.length);
                }
                acc.args = ev.arguments;
                acc.malformedArgs = undefined;
              }
            } else {
              if (fnAccum.size >= MAX_STREAM_TOOL_CALLS) {
                throw new Error(`OpenAI Responses stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
              }
              chargeAccumulatedChars(ev.arguments.length);
              fnAccum.set(itemIdStr, { id: itemIdStr, name: '', args: ev.arguments, hasExplicitItemId: true });
            }
          } else if (ev.type === 'response.output_item.done' && itemRec?.['type'] === 'function_call') {
            const itemId = nonEmptyString(itemRec['id']);
            const callId = nonEmptyString(itemRec['call_id']);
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
                const safeBody = redactKnownValues(JSON.stringify(rawErr ?? respRec) ?? 'error', allSecrets);
                const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(rawErr) ?? nonEmptyString(ev.message);
                const safeMsg = rawMsg !== undefined
                  ? redactKnownValues(rawMsg, allSecrets)
                  : (errRec?.['message'] !== undefined || ev.message !== undefined ? safeBody : 'failed');
                throw new ProviderHttpError(`OpenAI Responses stream error: ${safeMsg}`, {
                  statusCode: status,
                  errorCode: code,
                  body: safeBody,
                });
              }
              if (text.length === 0) {
                const directOut = nonEmptyString(respRec['output_text']);
                if (directOut) {
                  chargeAccumulatedChars(directOut.length);
                  text = directOut;
                  emitDelta(directOut);
                } else if (Array.isArray(respRec['output'])) {
                  for (const outItem of respRec['output']) {
                    const outRec = asRecord(outItem);
                    if (outRec?.['type'] === 'message' && Array.isArray(outRec['content'])) {
                      for (const part of outRec['content']) {
                        const partRec = asRecord(part);
                        const partText = nonEmptyString(partRec?.['text']);
                        if (partText) {
                          chargeAccumulatedChars(partText.length);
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
                for (const outItem of respRec['output']) {
                  const outRec = asRecord(outItem);
                  if (outRec?.['type'] === 'function_call') {
                    const itemId = nonEmptyString(outRec['id']);
                    const callId = nonEmptyString(outRec['call_id']);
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
              const usageRec = asRecord(respRec['usage']);
              if (usageRec) {
                const inTok = nonNegativeFiniteNumber(usageRec['input_tokens']);
                const outTok = nonNegativeFiniteNumber(usageRec['output_tokens']);
                const inDetailsRec = asRecord(usageRec['input_tokens_details']);
                const cachedTok = nonNegativeFiniteNumber(inDetailsRec?.['cached_tokens']);
                if (inTok !== undefined) inputTokens = inTok;
                if (outTok !== undefined) outputTokens = outTok;
                if (cachedTok !== undefined) cacheReadTokens = cachedTok;
                thinkingTokens = nonNegativeFiniteNumber(asRecord(usageRec['output_tokens_details'])?.['reasoning_tokens']) ?? thinkingTokens;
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
        });
        if (!sawTerminalResponse) {
          throw new ProviderHttpError('OpenAI Responses stream ended without a terminal response', { statusCode: 502 });
        }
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
        const rawJson = await readWireJsonResponse(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'OpenAI Responses');
        if (!asRecord(rawJson)) {
          throw new ProviderHttpError('OpenAI Responses returned a non-object JSON response', { statusCode: 502 });
        }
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
          const status = classifyOpenAiErrorStatus(errRec ?? undefined);
          const safeBody = redactKnownValues(JSON.stringify(json.error ?? json) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined
            ? redactKnownValues(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'failed');
          throw new ProviderHttpError(`OpenAI Responses error: ${safeMsg}`, {
            statusCode: status,
            errorCode: code,
            body: safeBody,
          });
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
        if (json.output !== undefined && json.output !== null && !Array.isArray(json.output)) {
          throw new ProviderHttpError('OpenAI Responses returned malformed output array', { statusCode: 502 });
        }
        if (!Array.isArray(json.output) && typeof json.output_text !== 'string') {
          throw new ProviderHttpError('OpenAI Responses returned missing output and output_text', { statusCode: 502 });
        }
        const hasOutputText = typeof json.output_text === 'string' && json.output_text.length > 0;
        for (const rawItem of Array.isArray(json.output) ? json.output : []) {
          const itemRec = asRecord(rawItem);
          if (!itemRec) continue;
          const itemType = typeof itemRec['type'] === 'string' ? itemRec['type'] : '';
          if (itemType === 'function_call' && typeof itemRec['name'] === 'string' && itemRec['name']) {
            if (toolCalls.length >= MAX_STREAM_TOOL_CALLS) {
              throw new Error(`OpenAI Responses response exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
            }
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
              throw new ProviderHttpError('OpenAI Responses returned malformed message content array', { statusCode: 502 });
            }
            for (const rawPart of Array.isArray(rawItemContent) ? rawItemContent : []) {
              const partRec = asRecord(rawPart);
              if (typeof partRec?.['text'] === 'string' && partRec['text']) {
                text += partRec['text'];
                emitDelta(partRec['text']);
              }
            }
          }
        }
        const usageRec = asRecord(json.usage);
        const inDetailsRec = asRecord(usageRec?.['input_tokens_details']);
        inputTokens = nonNegativeFiniteNumber(usageRec?.['input_tokens']) ?? 0;
        outputTokens = nonNegativeFiniteNumber(usageRec?.['output_tokens']) ?? 0;
        cacheReadTokens = nonNegativeFiniteNumber(inDetailsRec?.['cached_tokens']) ?? 0;
        thinkingTokens = nonNegativeFiniteNumber(asRecord(usageRec?.['output_tokens_details'])?.['reasoning_tokens']);
      }

      return {
        text,
        toolCalls: deduplicateToolCallIds(toolCalls),
        ...(finishReason ? { finishReason } : {}),
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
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
