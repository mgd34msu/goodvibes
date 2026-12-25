import { randomUUID } from 'node:crypto';
import type { ReasoningEffort } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { REASONING_BUDGET_TOKENS } from './provider-catalog.ts';
import { documentedMaxOutput, normalizedAnthropicCapKey } from './catalog.ts';
import {
  buildVertexAnthropicUrl,
  encodeSafePathSegment,
  signAwsSigV4Request,
} from './cloud-auth.ts';
import {
  applyAnthropicCacheBreakpoints,
  resolveCacheStrategy,
  type AnthropicMessageWire,
  type AnthropicSystemBlock,
  type AnthropicToolWire,
  type CacheStrategyConfig,
} from './prompt-cache.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import {
  asRecord,
  classifyResponseStream,
  collectEndpointSecrets,
  deduplicateToolCallIds,
  deleteHeaderCaseInsensitive,
  errorInAnswer,
  fetchProviderOnce,
  finiteNumber,
  nonNegativeFiniteNumber,
  hasHeaderCaseInsensitive,
  MAX_ACCUMULATED_RESPONSE_CHARS,
  MAX_NON_SSE_RESPONSE_BYTES,
  MAX_SSE_BUFFER_BYTES,
  MAX_SSE_TOTAL_STREAM_BYTES,
  MAX_STREAM_THINKING_BLOCKS,
  MAX_STREAM_TOOL_CALLS,
  mayLackFinalEvent,
  nonEmptyString,
  notePieceOfAnswer,
  readSseLines,
  readWireJsonResponse,
  setHeaderCaseInsensitive,
  stripProviderPrefix,
  type ConversationMessage,
  type FetchLike,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
  type ThinkingBlockRecord,
} from './wire-shared.ts';

/** The connections that take their key as `Authorization: Bearer`, as was found out by asking. */
const BEARER_ADDRESSES = new Set<string>();

function setKeyHeader(headers: Record<string, string>, key: string, isBearer: boolean): void {
  deleteHeaderCaseInsensitive(headers, isBearer ? 'x-api-key' : 'authorization');
  setHeaderCaseInsensitive(headers, isBearer ? 'authorization' : 'x-api-key', isBearer ? `Bearer ${key}` : key);
}

function decodeBedrockEventStreamHeaders(headerBytes: Uint8Array, decoder: TextDecoder): Map<string, string> {
  const headers = new Map<string, string>();
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  let offset = 0;
  while (offset < headerBytes.length) {
    const nameLen = headerBytes[offset]!;
    offset += 1;
    if (offset + nameLen + 1 > headerBytes.length) {
      throw new Error('Bedrock EventStream malformed header (truncated name/type)');
    }
    const name = decoder.decode(headerBytes.subarray(offset, offset + nameLen));
    offset += nameLen;
    const valueType = headerBytes[offset]!;
    offset += 1;
    switch (valueType) {
      case 0:
      case 1:
        break;
      case 2:
        offset += 1;
        break;
      case 3:
        offset += 2;
        break;
      case 4:
        offset += 4;
        break;
      case 5:
      case 8:
        offset += 8;
        break;
      case 9:
        offset += 16;
        break;
      case 6: {
        if (offset + 2 > headerBytes.length) {
          throw new Error('Bedrock EventStream malformed binary header length');
        }
        const len = view.getUint16(offset, false);
        offset += 2 + len;
        break;
      }
      case 7: {
        if (offset + 2 > headerBytes.length) {
          throw new Error('Bedrock EventStream malformed string header length');
        }
        const len = view.getUint16(offset, false);
        offset += 2;
        if (offset + len > headerBytes.length) {
          throw new Error('Bedrock EventStream malformed string header value');
        }
        headers.set(name, decoder.decode(headerBytes.subarray(offset, offset + len)));
        offset += len;
        break;
      }
      default:
        throw new Error(`Bedrock EventStream unsupported header type (${valueType})`);
    }
    if (offset > headerBytes.length) {
      throw new Error('Bedrock EventStream malformed header (exceeds headers section)');
    }
  }
  return headers;
}

function mapBedrockExceptionToAnthropicErrorType(exceptionType?: string, errorCode?: string): string {
  const key = (exceptionType ?? errorCode ?? '').toLowerCase();
  switch (key) {
    case 'throttlingexception':
      return 'rate_limit_error';
    case 'validationexception':
      return 'invalid_request_error';
    case 'accessdeniedexception':
      return 'permission_error';
    case 'resourcenotfoundexception':
      return 'not_found_error';
    case 'serviceunavailableexception':
    case 'modeltimeoutexception':
      return 'overloaded_error';
    default:
      return 'api_error';
  }
}

/** Decode AWS Bedrock `application/vnd.amazon.eventstream` binary frames into Anthropic JSON event strings. */
export async function readBedrockEventStream(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  options?: { readonly maxTotalBytes?: number | undefined },
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SSE_TOTAL_STREAM_BYTES;
  let totalBytes = 0;
  let buf = new Uint8Array(0);
  let bufStart = 0;
  let bufEnd = 0;
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) finished = true;
      if (value && value.length > 0) {
        notePieceOfAnswer();
        totalBytes += value.length;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`Bedrock EventStream exceeded ${maxTotalBytes} byte total cap`);
        }
        const unread = bufEnd - bufStart;
        if (unread === 0) {
          bufStart = 0;
          bufEnd = 0;
        }
        const needed = unread + value.length;
        if (bufEnd + value.length > buf.byteLength) {
          if (needed <= buf.byteLength && bufStart >= buf.byteLength / 2) {
            buf.copyWithin(0, bufStart, bufEnd);
            bufStart = 0;
            bufEnd = unread;
          } else {
            let nextCap = Math.max(4096, buf.byteLength * 2);
            while (nextCap < needed) nextCap *= 2;
            const next = new Uint8Array(nextCap);
            if (unread > 0) {
              next.set(buf.subarray(bufStart, bufEnd), 0);
            }
            buf = next;
            bufStart = 0;
            bufEnd = unread;
          }
        }
        buf.set(value, bufEnd);
        bufEnd += value.length;
      }
      while (bufEnd - bufStart >= 12) {
        const view = new DataView(buf.buffer, buf.byteOffset + bufStart, bufEnd - bufStart);
        const totalLength = view.getUint32(0, false);
        const headersLength = view.getUint32(4, false);
        if (totalLength < 16 || totalLength > MAX_SSE_BUFFER_BYTES) {
          throw new Error(`Bedrock EventStream frame length out of bounds (${totalLength})`);
        }
        if (headersLength > totalLength - 16) {
          throw new Error(`Bedrock EventStream headers length out of bounds (${headersLength} > ${totalLength - 16})`);
        }
        if (bufEnd - bufStart < totalLength) break;
        const frameStart = bufStart;
        const headers = headersLength > 0
          ? decodeBedrockEventStreamHeaders(buf.subarray(frameStart + 12, frameStart + 12 + headersLength), decoder)
          : new Map<string, string>();
        const messageType = headers.get(':message-type');
        const exceptionType = headers.get(':exception-type');
        const errorCode = headers.get(':error-code');
        const payloadStart = frameStart + 12 + headersLength;
        const payloadEnd = frameStart + totalLength - 4;
        const payloadStr = payloadStart < payloadEnd
          ? decoder.decode(buf.subarray(payloadStart, payloadEnd))
          : '';
        let parsed: { bytes?: string; message?: string; Message?: string } | undefined;
        if (payloadStr) {
          try {
            const rawPayload = asRecord(JSON.parse(payloadStr));
            if (rawPayload) {
              parsed = rawPayload as { bytes?: string; message?: string; Message?: string };
            }
          } catch {
            // Non-JSON payload (handled below for exception/error frames)
          }
        }
        if (messageType === 'exception' || messageType === 'error') {
          const errMsg =
            (typeof parsed?.message === 'string' && parsed.message)
            || (typeof parsed?.Message === 'string' && parsed.Message)
            || payloadStr
            || exceptionType
            || errorCode
            || 'Bedrock EventStream error';
          const errType = mapBedrockExceptionToAnthropicErrorType(exceptionType, errorCode);
          onData(JSON.stringify({ type: 'error', error: { type: errType, message: errMsg } }));
        } else if (parsed) {
          if (typeof parsed.bytes === 'string') {
            onData(Buffer.from(parsed.bytes, 'base64').toString('utf8'));
          } else if (typeof parsed.message === 'string' || typeof parsed.Message === 'string') {
            const errMsg = typeof parsed.message === 'string' ? parsed.message : parsed.Message!;
            const errType = mapBedrockExceptionToAnthropicErrorType(exceptionType, errorCode);
            onData(JSON.stringify({ type: 'error', error: { type: errType, message: errMsg } }));
          }
        }
        bufStart += totalLength;
      }
      if (bufStart === bufEnd) {
        bufStart = 0;
        bufEnd = 0;
        if (buf.byteLength > 64 * 1024) {
          buf = new Uint8Array(0);
        }
      } else if (bufEnd - bufStart > MAX_SSE_BUFFER_BYTES) {
        throw new Error(`Bedrock EventStream exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
      if (done) {
        if (bufEnd - bufStart > 0) {
          throw new Error(`Bedrock EventStream ended with truncated trailing frame (${bufEnd - bufStart} bytes)`);
        }
        break;
      }
    }
  } catch (err) {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export function classifyAnthropicErrorStatus(errType?: string): number {
  switch (errType) {
    case 'overloaded_error':
      return 529;
    case 'rate_limit_error':
      return 429;
    case 'invalid_request_error':
      return 400;
    case 'authentication_error':
      return 401;
    case 'permission_error':
      return 403;
    case 'not_found_error':
      return 404;
    case 'request_too_large':
      return 413;
    default:
      return 500;
  }
}

export function mergeAnthropicBetaHeader(headers: Record<string, string>, betaToken: string): void {
  const existingKeys = Object.keys(headers).filter((k) => k.toLowerCase() === 'anthropic-beta');
  const tokens = new Set<string>();
  for (const k of existingKeys) {
    const val = headers[k] ?? '';
    for (const part of val.split(',')) {
      const trimmed = part.trim();
      if (trimmed) tokens.add(trimmed);
    }
    delete headers[k];
  }
  tokens.add(betaToken);
  headers['anthropic-beta'] = [...tokens].join(',');
}

const ANTHROPIC_EFFORT_MODEL_RE =
  /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4-(?:[7-9]|[1-9]\d)|[5-9](?:-|$))/;
const ANTHROPIC_PRE_37_MODEL_RE =
  /^claude(?:$|-(?:3-5(?:$|-)|3-(?:opus|sonnet|haiku)(?:$|-)|2(?:$|-)|v\d+(?:$|-)|instant(?:$|-)))/;

function classifyAnthropicReasoningMode(normalizedModelKey: string): 'effort' | 'budget' | 'none' {
  if (ANTHROPIC_EFFORT_MODEL_RE.test(normalizedModelKey)) return 'effort';
  if (ANTHROPIC_PRE_37_MODEL_RE.test(normalizedModelKey)) return 'none';
  return 'budget';
}

export function resolveAnthropicReasoningParams(
  model: string,
  reasoningEffort?: ReasoningEffort,
  options?: {
    readonly maxTokensOverride?: number | undefined;
    readonly customProviderIds?: ReadonlySet<string> | undefined;
    /** How much the model can answer, as the downloaded model list has it. */
    readonly maxOutputTokens?: number | undefined;
  },
): {
  readonly mode: 'effort' | 'budget' | 'none';
  readonly maxTokens: number;
  readonly thinkingBudget: number;
  readonly outputEffort?: Exclude<ReasoningEffort, 'none'> | undefined;
} {
  const modelName = stripProviderPrefix(model, options?.customProviderIds);
  const modelOutputCap = options?.maxOutputTokens ?? documentedMaxOutput(model);
  const mode = classifyAnthropicReasoningMode(normalizedAnthropicCapKey(modelName));
  const requestedMaxTokens = options?.maxTokensOverride !== undefined
    ? Math.max(1, Math.floor(options.maxTokensOverride))
    : modelOutputCap;
  const maxTokens = Math.min(modelOutputCap, requestedMaxTokens);
  const rawThinkingBudget = reasoningEffort && Object.hasOwn(REASONING_BUDGET_TOKENS, reasoningEffort)
    ? REASONING_BUDGET_TOKENS[reasoningEffort]
    : 0;
  // Compute maxTokens BEFORE thinkingBudget so Anthropic's `max_tokens > budget_tokens` invariant always holds
  const thinkingBudget = mode === 'budget' && rawThinkingBudget > 0 && maxTokens >= 2048
    ? Math.min(rawThinkingBudget, maxTokens - 1024)
    : 0;
  const outputEffort = mode === 'effort' && reasoningEffort && reasoningEffort !== 'none'
    ? reasoningEffort
    : undefined;
  return { mode, maxTokens, thinkingBudget, ...(outputEffort ? { outputEffort } : {}) };
}

export async function callAnthropic(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly ConversationMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: ReasoningEffort,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: {
    readonly config?: CacheStrategyConfig | undefined;
    readonly recentCacheHitRate?: number | undefined;
    readonly noCacheWrite?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly maxTokensOverride?: number | undefined;
    readonly customProviderIds?: ReadonlySet<string> | undefined;
    readonly maxOutputTokens?: number | undefined;
  },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const wireMessages: Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const toolContent: string | Array<Record<string, unknown>> =
        m.images && m.images.length > 0
          ? [
              ...(m.content ? [{ type: 'text', text: m.content }] : []),
              ...m.images.map((img) =>
                img.mimeType === 'application/pdf'
                  ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: img.dataBase64 } }
                  : { type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 } },
              ),
            ]
          : m.content;
      const block: Record<string, unknown> = {
        type: 'tool_result',
        tool_use_id: m.toolCallId ?? 'call',
        content: toolContent,
        ...(m.isError ? { is_error: true } : {}),
      };
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user') {
        const blocks = Array.isArray(prev.content)
          ? prev.content
          : (prev.content ? [{ type: 'text', text: prev.content }] : []);
        blocks.push(block);
        prev.content = blocks;
      } else {
        wireMessages.push({ role: 'user', content: [block] });
      }
    } else if (m.role === 'assistant') {
      const replayableThinking = (m.thinkingBlocks ?? []).filter(
        (tb) => (tb.redacted && Boolean(tb.data)) || Boolean(tb.signature),
      );
      if ((m.toolCalls && m.toolCalls.length > 0) || replayableThinking.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        // Preserve signed thinking and redacted_thinking blocks verbatim on assistant turns (Anthropic API rejects unsigned thinking blocks with HTTP 400)
        for (const tb of replayableThinking) {
          if (tb.redacted && tb.data) {
            blocks.push({ type: 'redacted_thinking', data: tb.data });
          } else if (tb.signature) {
            blocks.push({
              type: 'thinking',
              thinking: tb.thinking,
              signature: tb.signature,
            });
          }
        }
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          let input: Record<string, unknown> = {};
          try { input = asRecord(JSON.parse(tc.arguments || '{}')) ?? {}; } catch { /* ignore */ }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
        }
        if (blocks.length > 0) {
          const prev = wireMessages[wireMessages.length - 1];
          if (prev && prev.role === 'assistant') {
            const prevBlocks = Array.isArray(prev.content)
              ? prev.content
              : (prev.content ? [{ type: 'text', text: prev.content }] : []);
            // Anthropic requires all thinking / redacted_thinking blocks to precede non-thinking
            // (text / tool_use) blocks in an assistant message; keep both groups in relative order.
            const combined = [...prevBlocks, ...blocks];
            const thinkingFirst: Array<Record<string, unknown>> = [];
            const nonThinking: Array<Record<string, unknown>> = [];
            for (const b of combined) {
              if (b['type'] === 'thinking' || b['type'] === 'redacted_thinking') {
                thinkingFirst.push(b);
              } else {
                nonThinking.push(b);
              }
            }
            prev.content = [...thinkingFirst, ...nonThinking];
          } else {
            wireMessages.push({ role: 'assistant', content: blocks });
          }
        }
      } else if (m.content) {
        const prev = wireMessages[wireMessages.length - 1];
        if (prev && prev.role === 'assistant') {
          const prevBlocks = Array.isArray(prev.content)
            ? prev.content
            : (prev.content ? [{ type: 'text', text: prev.content }] : []);
          prevBlocks.push({ type: 'text', text: m.content });
          prev.content = prevBlocks;
        } else {
          wireMessages.push({ role: 'assistant', content: m.content });
        }
      }
    } else if (m.role === 'user') {
      const userBlocks: Array<Record<string, unknown>> = [];
      if (m.content.length > 0) {
        userBlocks.push({ type: 'text', text: m.content });
      }
      for (const att of m.attachments ?? []) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          userBlocks.push({
            type: 'image',
            source: { type: 'base64', media_type: att.mimeType, data: att.dataBase64 },
          });
        } else if (att.mimeType === 'application/pdf' && att.dataBase64) {
          userBlocks.push({
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: att.dataBase64 },
          });
        } else if (att.path) {
          userBlocks.push({ type: 'text', text: `[Attached file: ${att.name} (${att.mimeType}) at ${att.path}]` });
        }
      }
      if (userBlocks.length === 0) {
        userBlocks.push({ type: 'text', text: '[Attached content]' });
      }
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user') {
        const blocks = Array.isArray(prev.content)
          ? prev.content
          : (prev.content ? [{ type: 'text', text: prev.content }] : []);
        blocks.push(...userBlocks);
        prev.content = blocks;
      } else {
        const singleText = userBlocks.length === 1 && userBlocks[0]?.['type'] === 'text' && typeof userBlocks[0]['text'] === 'string'
          ? userBlocks[0]['text']
          : undefined;
        wireMessages.push({
          role: 'user',
          content: singleText !== undefined ? singleText : userBlocks,
        });
      }
    } else {
      wireMessages.push({ role: m.role, content: m.content });
    }
  }

  const modelName = stripProviderPrefix(model, cacheOpts?.customProviderIds);
  const { maxTokens, thinkingBudget, outputEffort } = resolveAnthropicReasoningParams(model, reasoningEffort, {
    maxTokensOverride: cacheOpts?.maxTokensOverride,
    customProviderIds: cacheOpts?.customProviderIds,
    maxOutputTokens: cacheOpts?.maxOutputTokens,
  });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
    setHeaderCaseInsensitive(headers, 'x-api-key', endpoint.apiKey);
  }
  const hasImages = messages.some(
    (m) =>
      (m.attachments ?? []).some((a) => a.mimeType.startsWith('image/') && Boolean(a.dataBase64))
      || (m.images ?? []).some((img) => img.mimeType.startsWith('image/')),
  );
  if (hasHeaderCaseInsensitive(headers, 'editor-version')) {
    const lastRole = messages[messages.length - 1]?.role;
    headers['X-Initiator'] = lastRole && lastRole !== 'user' ? 'agent' : 'user';
    if (hasImages) headers['Copilot-Vision-Request'] = 'true';
  }

  const toolPayload: AnthropicToolWire[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: getToolJsonSchema(t),
  }));
  const systemBlocks: AnthropicSystemBlock[] | undefined = systemText
    ? [{ type: 'text', text: systemText }]
    : undefined;

  const anthropicProvider = cacheOpts?.providerId ?? 'anthropic';
  const cacheStrategy = resolveCacheStrategy(
    {
      provider: anthropicProvider,
      systemPromptTokens: Math.ceil(systemText.length / 4),
      toolTokens: Math.ceil(JSON.stringify(toolPayload).length / 4),
      conversationTurns: wireMessages.filter((m) => m.role === 'user').length,
      conversationTokens: Math.ceil(JSON.stringify(wireMessages).length / 4),
      recentCacheHitRate: cacheOpts?.recentCacheHitRate,
      noCacheWrite: cacheOpts?.noCacheWrite,
    },
    cacheOpts?.config,
  );
  const placement = applyAnthropicCacheBreakpoints(
    {
      system: systemBlocks,
      tools: toolPayload.length > 0 ? toolPayload : undefined,
      messages: wireMessages as AnthropicMessageWire[],
    },
    cacheStrategy,
  );
  if (placement.needsExtendedTtlBeta) {
    mergeAnthropicBetaHeader(headers, 'extended-cache-ttl-2025-04-11');
  }
  if (thinkingBudget > 0) {
    mergeAnthropicBetaHeader(headers, 'interleaved-thinking-2025-05-14');
  }

  const bodyObj: Record<string, unknown> = {
    model: modelName,
    max_tokens: maxTokens,
    stream: true,
    ...(placement.body.system ? { system: placement.body.system } : {}),
    messages: placement.body.messages,
    ...(placement.body.tools && placement.body.tools.length > 0 ? { tools: placement.body.tools } : {}),
    ...(thinkingBudget > 0 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
    ...(outputEffort ? { output_config: { effort: outputEffort } } : {}),
  };

  const base = endpoint.baseUrl.replace(/\/$/, '');
  let baseHostname = '';
  try {
    baseHostname = new URL(base).hostname.toLowerCase();
  } catch {
    baseHostname = '';
  }
  const isVertexAnthropic = Boolean(endpoint.vertexProjectId)
    || cacheOpts?.providerId === 'anthropic-vertex'
    || baseHostname === 'aiplatform.googleapis.com'
    || baseHostname.endsWith('.aiplatform.googleapis.com')
    || baseHostname.endsWith('-aiplatform.googleapis.com')
    || /^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/.test(baseHostname);
  const isBedrockAnthropic = !isVertexAnthropic && (
    cacheOpts?.providerId === 'amazon-bedrock'
    || Boolean(endpoint.awsSigV4 && (endpoint.awsSigV4.service ?? 'bedrock') === 'bedrock')
    || baseHostname.startsWith('bedrock-runtime.')
  );
  let anthropicUrl: string;
  if (isVertexAnthropic) {
    if (!endpoint.vertexProjectId) {
      throw new Error(
        'Anthropic on Google Vertex requires a GCP project ID. Set ANTHROPIC_VERTEX_PROJECT_ID, GOOGLE_CLOUD_PROJECT, or GOOGLE_CLOUD_PROJECT_ID (or configure ADC quota_project_id).',
      );
    }
    anthropicUrl = buildVertexAnthropicUrl({
      baseUrl: base,
      projectId: endpoint.vertexProjectId,
      region: endpoint.vertexRegion ?? 'global',
      model: modelName,
      stream: true,
    });
    if (endpoint.apiKey) {
      setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${endpoint.apiKey}`);
    }
    if (endpoint.vertexQuotaProjectId) {
      setHeaderCaseInsensitive(headers, 'x-goog-user-project', endpoint.vertexQuotaProjectId);
    }
    deleteHeaderCaseInsensitive(headers, 'x-api-key');
    deleteHeaderCaseInsensitive(headers, 'anthropic-version');
    bodyObj['anthropic_version'] = 'vertex-2023-10-16';
    delete bodyObj['model'];
  } else if (isBedrockAnthropic) {
    anthropicUrl = `${base}/model/${encodeSafePathSegment(modelName, 'Bedrock model ID')}/invoke-with-response-stream`;
    if (endpoint.apiKey && !endpoint.awsSigV4 && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      setHeaderCaseInsensitive(headers, 'authorization', `Bearer ${endpoint.apiKey}`);
    }
    deleteHeaderCaseInsensitive(headers, 'x-api-key');
    deleteHeaderCaseInsensitive(headers, 'anthropic-version');
    // Amazon Bedrock Messages expects `anthropic_beta` as a JSON array in the request body, not an HTTP header
    const bedrockBetas = new Set<string>();
    const existingBodyBetas = bodyObj['anthropic_beta'];
    if (Array.isArray(existingBodyBetas)) {
      for (const b of existingBodyBetas) {
        if (typeof b === 'string' && b.trim()) bedrockBetas.add(b.trim());
      }
    }
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === 'anthropic-beta') {
        for (const part of (headers[k] ?? '').split(',')) {
          const trimmed = part.trim();
          if (trimmed) bedrockBetas.add(trimmed);
        }
        delete headers[k];
      }
    }
    if (bedrockBetas.size > 0) {
      bodyObj['anthropic_beta'] = [...bedrockBetas];
    }
    bodyObj['anthropic_version'] = 'bedrock-2023-05-31';
    delete bodyObj['model'];
    delete bodyObj['stream'];
  } else {
    const v1Base = /\/v1$/i.test(base) ? base : `${base}/v1`;
    anthropicUrl = `${v1Base}/messages`;
    if (endpoint.isConnection && endpoint.apiKey && BEARER_ADDRESSES.has(base) && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      setKeyHeader(headers, endpoint.apiKey, true);
    }
  }

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  const payloadStr = JSON.stringify(bodyObj);
  const buildAnthropicInit = (): RequestInit => {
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
      url: anthropicUrl,
      service: endpoint.awsSigV4.service ?? 'bedrock',
      credentials: endpoint.awsSigV4,
      body: payloadStr,
      headers: lowerHeaders,
    });
    return { method: 'POST', redirect: 'error', headers: { ...lowerHeaders, ...signed }, signal, body: payloadStr };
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
  const anthropicLabel = isBedrockAnthropic ? 'Amazon Bedrock' : isVertexAnthropic ? 'Vertex Anthropic' : 'Anthropic';

  return withRetry(
    async (): Promise<ParsedLlmResponse> => {
      const request = (): Promise<Response> => fetchProviderOnce(
        fetchImpl,
        anthropicUrl,
        buildAnthropicInit,
        {
          label: anthropicLabel,
          secretValues: allSecrets,
          ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        },
      );
      let resp: Response;
      try {
        resp = await request();
      } catch (error) {
        const isRefused = error instanceof ProviderHttpError && (error.statusCode === 401 || error.statusCode === 403);
        if (!isRefused || !endpoint.isConnection || !endpoint.apiKey || hasHeaderCaseInsensitive(endpoint.headers ?? {}, 'authorization')) throw error;
        // Not every proxy for this format takes the key the way Anthropic does.
        const isBearer = BEARER_ADDRESSES.has(base);
        setKeyHeader(headers, endpoint.apiKey, !isBearer);
        try {
          resp = await request();
        } catch {
          setKeyHeader(headers, endpoint.apiKey, isBearer);
          throw error;
        }
        if (isBearer) BEARER_ADDRESSES.delete(base);
        else BEARER_ADDRESSES.add(base);
      }

      let text = '';
      let accumulatedChars = 0;
      const chargeAccumulatedChars = (n: number): void => {
        accumulatedChars += n;
        if (accumulatedChars > MAX_ACCUMULATED_RESPONSE_CHARS) {
          throw new Error(`${anthropicLabel} stream exceeded ${MAX_ACCUMULATED_RESPONSE_CHARS} accumulated character cap`);
        }
      };
      const thinkingBlocks: ThinkingBlockRecord[] = [];
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
      type ActiveAnthropicBlock =
        | { readonly kind: 'thinking'; thinking: string; signature: string }
        | {
            readonly kind: 'tool_use';
            readonly id: string;
            readonly name: string;
            json: string;
            readonly initialInput?: Record<string, unknown> | undefined;
            readonly initialInputMalformed?: boolean | undefined;
          };
      const activeBlocks = new Map<number, ActiveAnthropicBlock>();
      const maxActiveBlocks = MAX_STREAM_TOOL_CALLS + MAX_STREAM_THINKING_BLOCKS;
      let nextSyntheticThinkingIndex = -1;
      const setActiveBlock = (index: number, block: ActiveAnthropicBlock): void => {
        const prior = activeBlocks.get(index);
        if (prior && prior !== block) {
          activeBlocks.delete(index);
          finalizeBlock(prior);
        }
        if (!activeBlocks.has(index) && activeBlocks.size >= maxActiveBlocks) {
          throw new Error(`${anthropicLabel} stream exceeded ${maxActiveBlocks} active content block cap`);
        }
        activeBlocks.set(index, block);
      };
      const resolveThinkingBlockForDelta = (
        explicitIndex: number | undefined,
      ): ActiveAnthropicBlock & { readonly kind: 'thinking' } => {
        if (explicitIndex !== undefined) {
          const existing = activeBlocks.get(explicitIndex);
          if (existing?.kind === 'thinking') return existing;
          // Never overwrite an active `tool_use` block from a mismatched thinking/signature delta.
          if (!existing) {
            const created: ActiveAnthropicBlock = { kind: 'thinking', thinking: '', signature: '' };
            setActiveBlock(explicitIndex, created);
            return created;
          }
        }
        // For omitted or colliding index, reuse the most recent active thinking block if any.
        let latestThinking: (ActiveAnthropicBlock & { readonly kind: 'thinking' }) | undefined;
        for (const blk of activeBlocks.values()) {
          if (blk.kind === 'thinking') latestThinking = blk;
        }
        if (latestThinking) return latestThinking;
        const synthIdx = nextSyntheticThinkingIndex;
        nextSyntheticThinkingIndex -= 1;
        const created: ActiveAnthropicBlock = { kind: 'thinking', thinking: '', signature: '' };
        setActiveBlock(synthIdx, created);
        return created;
      };
      const pushThinkingBlock = (block: ThinkingBlockRecord): void => {
        if (thinkingBlocks.length >= MAX_STREAM_THINKING_BLOCKS) {
          throw new Error(`${anthropicLabel} stream exceeded ${MAX_STREAM_THINKING_BLOCKS} thinking block cap`);
        }
        thinkingBlocks.push(block);
      };
      const finalizeBlock = (block: ActiveAnthropicBlock): void => {
        if (block.kind === 'thinking') {
          pushThinkingBlock({
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          });
        } else {
          if (toolCalls.length >= MAX_STREAM_TOOL_CALLS) {
            throw new Error(`${anthropicLabel} stream exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
          }
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          if (block.json.length > 0) {
            try {
              const parsed = JSON.parse(block.json) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
              else malformedArgs = true;
            } catch {
              malformedArgs = true;
            }
          } else if (block.initialInput) {
            args = block.initialInput;
          } else if (block.initialInputMalformed) {
            malformedArgs = true;
          }
          if (block.name) {
            toolCalls.push({ id: block.id, name: block.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) });
          }
        }
      };
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let cacheWriteLongTokens = 0;
      let thinkingTokens: number | undefined;
      let finishReason: string | undefined;
      let sawMessageStop = false;

      type AnthropicUsageWire = {
        input_tokens?: number | null;
        output_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
        cache_creation?: { ephemeral_1h_input_tokens?: number | null } | null;
      };

      const applyAnthropicUsage = (rawUsage: unknown, isDelta: boolean): void => {
        const u = asRecord(rawUsage);
        if (!u) return;
        const inTok = nonNegativeFiniteNumber(u['input_tokens']);
        const outTok = nonNegativeFiniteNumber(u['output_tokens']);
        const cacheRead = nonNegativeFiniteNumber(u['cache_read_input_tokens']);
        const cacheWrite = nonNegativeFiniteNumber(u['cache_creation_input_tokens']);
        const cacheCreation = asRecord(u['cache_creation']);
        const cacheWriteLong = nonNegativeFiniteNumber(cacheCreation?.['ephemeral_1h_input_tokens']);
        if (inTok !== undefined && (!isDelta || inTok > 0)) inputTokens = inTok;
        if (outTok !== undefined && (!isDelta || outTok > 0)) outputTokens = outTok;
        if (cacheRead !== undefined && (!isDelta || cacheRead > 0)) cacheReadTokens = cacheRead;
        if (cacheWrite !== undefined && (!isDelta || cacheWrite > 0)) cacheWriteTokens = cacheWrite;
        if (cacheWriteLong !== undefined && (!isDelta || cacheWriteLong > 0)) cacheWriteLongTokens = cacheWriteLong;
        thinkingTokens = nonNegativeFiniteNumber(asRecord(u['output_tokens_details'])?.['thinking_tokens']) ?? thinkingTokens;
      };

      const handleAnthropicEvent = (data: string): void => {
        let rawEv: unknown;
        try {
          rawEv = JSON.parse(data);
        } catch {
          return;
        }
        if (!asRecord(rawEv)) return;
        const ev = rawEv as {
          type?: unknown;
          index?: unknown;
          error?: unknown;
          message?: unknown;
          usage?: unknown;
          content_block?: unknown;
          delta?: unknown;
        };
        if (ev.type === 'error') {
          const errRec = asRecord(ev.error);
          const errType = nonEmptyString(errRec?.['type']) ?? 'api_error';
          const status = classifyAnthropicErrorStatus(errType);
          const safeBody = redactKnownValues(JSON.stringify(ev.error ?? ev) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(ev.error);
          const safeMsg = rawMsg !== undefined
            ? redactKnownValues(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'unknown error');
          throw new ProviderHttpError(`Anthropic stream error (${errType}): ${safeMsg}`, {
            statusCode: status,
            errorCode: errType,
            body: safeBody,
          });
        }
        const explicitIdx = finiteNumber(ev.index);
        const idx = explicitIdx ?? 0;
        const msgRec = asRecord(ev.message);
        const blockRec = asRecord(ev.content_block);
        const deltaRec = asRecord(ev.delta);
        if (ev.type === 'message_start' && msgRec) {
          applyAnthropicUsage(msgRec['usage'], false);
        } else if (ev.type === 'message_delta') {
          applyAnthropicUsage(ev.usage, true);
          const stopReason = nonEmptyString(deltaRec?.['stop_reason']);
          if (stopReason) finishReason = stopReason;
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'thinking') {
          const initialThinking = typeof blockRec['thinking'] === 'string' ? blockRec['thinking'] : '';
          const initialSig = typeof blockRec['signature'] === 'string' ? blockRec['signature'] : '';
          if (initialThinking) chargeAccumulatedChars(initialThinking.length);
          if (initialSig) chargeAccumulatedChars(initialSig.length);
          setActiveBlock(idx, {
            kind: 'thinking',
            thinking: initialThinking,
            signature: initialSig,
          });
          if (initialThinking) emitThinkingDelta(initialThinking);
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'text') {
          const initialText = typeof blockRec['text'] === 'string' ? blockRec['text'] : '';
          if (initialText) {
            chargeAccumulatedChars(initialText.length);
            text += initialText;
            emitDelta(initialText);
          }
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'redacted_thinking') {
          const redactedData = nonEmptyString(blockRec['data']);
          if (redactedData) {
            chargeAccumulatedChars(redactedData.length);
            pushThinkingBlock({ thinking: '', redacted: true, data: redactedData });
          }
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'tool_use') {
          const rawInitialInput = blockRec['input'];
          let initialInput: Record<string, unknown> | undefined;
          let initialInputMalformed = false;
          if (rawInitialInput !== undefined && rawInitialInput !== null) {
            const inputRec = asRecord(rawInitialInput);
            if (inputRec) {
              if (Object.keys(inputRec).length > 0) {
                chargeAccumulatedChars(JSON.stringify(inputRec).length);
                initialInput = inputRec;
              }
            } else if (typeof rawInitialInput === 'string') {
              if (rawInitialInput.trim().length > 0) {
                chargeAccumulatedChars(rawInitialInput.length);
                try {
                  const parsed = JSON.parse(rawInitialInput) as unknown;
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    initialInput = parsed as Record<string, unknown>;
                  } else {
                    initialInputMalformed = true;
                  }
                } catch {
                  initialInputMalformed = true;
                }
              }
            } else {
              initialInputMalformed = true;
            }
          }
          setActiveBlock(idx, {
            kind: 'tool_use',
            id: nonEmptyString(blockRec['id']) ?? randomUUID(),
            name: typeof blockRec['name'] === 'string' ? blockRec['name'] : '',
            json: '',
            ...(initialInput ? { initialInput } : {}),
            ...(initialInputMalformed ? { initialInputMalformed: true } : {}),
          });
        } else if (ev.type === 'content_block_delta' && deltaRec) {
          const deltaType = deltaRec['type'];
          if (deltaType === 'thinking_delta') {
            const thinkingChunk = nonEmptyString(deltaRec['thinking']);
            if (thinkingChunk) {
              chargeAccumulatedChars(thinkingChunk.length);
              const blk = resolveThinkingBlockForDelta(explicitIdx);
              blk.thinking += thinkingChunk;
              emitThinkingDelta(thinkingChunk);
            }
          } else if (deltaType === 'signature_delta') {
            const sigChunk = nonEmptyString(deltaRec['signature']);
            if (sigChunk) {
              chargeAccumulatedChars(sigChunk.length);
              const blk = resolveThinkingBlockForDelta(explicitIdx);
              blk.signature += sigChunk;
            }
          } else if (deltaType === 'text_delta') {
            const textChunk = nonEmptyString(deltaRec['text']);
            if (textChunk) {
              chargeAccumulatedChars(textChunk.length);
              text += textChunk;
              emitDelta(textChunk);
            }
          } else if (deltaType === 'input_json_delta') {
            const jsonChunk = nonEmptyString(deltaRec['partial_json']);
            if (jsonChunk) {
              chargeAccumulatedChars(jsonChunk.length);
              const blk = activeBlocks.get(idx);
              if (blk && blk.kind === 'tool_use') {
                blk.json += jsonChunk;
              }
            }
          }
        } else if (ev.type === 'content_block_stop') {
          const blk = activeBlocks.get(idx);
          if (blk) {
            finalizeBlock(blk);
            activeBlocks.delete(idx);
          }
        } else if (ev.type === 'message_stop') {
          sawMessageStop = true;
        }
      };

      const classified = await classifyResponseStream(resp);
      if (classified.kind === 'sse' && classified.stream) {
        await readSseLines(classified.stream, handleAnthropicEvent, { isFinished: () => sawMessageStop });
        const hasAnswer = text !== '' || toolCalls.length > 0 || [...activeBlocks.values()].some((block) => block.kind === 'tool_use');
        if (!sawMessageStop && finishReason === undefined && !(hasAnswer && mayLackFinalEvent(endpoint))) {
          throw new ProviderHttpError(`${anthropicLabel} stream ended prematurely before completion`, { statusCode: 502 });
        }
        for (const remaining of activeBlocks.values()) finalizeBlock(remaining);
        activeBlocks.clear();
      } else if (classified.kind === 'bedrock-eventstream' && classified.stream) {
        await readBedrockEventStream(classified.stream, handleAnthropicEvent);
        if (!sawMessageStop && finishReason === undefined) {
          throw new ProviderHttpError(`${anthropicLabel} stream ended prematurely before completion`, { statusCode: 502 });
        }
        for (const remaining of activeBlocks.values()) finalizeBlock(remaining);
        activeBlocks.clear();
      } else {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, anthropicLabel);
        if (!asRecord(rawJson)) {
          throw new ProviderHttpError(`${anthropicLabel} returned a non-object JSON response`, { statusCode: 502 });
        }
        const json = rawJson as {
          type?: string;
          error?: { type?: string; message?: string };
          stop_reason?: string;
          content?: Array<{ type: string; text?: string; thinking?: string; signature?: string; data?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
          usage?: AnthropicUsageWire;
        };
        if (json.type === 'error' || json.error) {
          const errRec = asRecord(json.error);
          const errType = nonEmptyString(errRec?.['type']);
          const status = classifyAnthropicErrorStatus(errType);
          const safeBody = redactKnownValues(JSON.stringify(json.error ?? json) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined
            ? redactKnownValues(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'unknown error');
          throw new ProviderHttpError(`Anthropic error: ${safeMsg}`, {
            statusCode: status,
            errorCode: errType,
            body: safeBody,
          });
        }
        finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : undefined;
        if (!Array.isArray(json.content)) {
          const said = errorInAnswer(asRecord(rawJson) ?? {}, allSecrets);
          throw new ProviderHttpError(said ? `${anthropicLabel} error: ${said}` : `${anthropicLabel} returned missing or malformed content array`, { statusCode: 502 });
        }
        for (const rawBlock of Array.isArray(json.content) ? json.content : []) {
          const blockRec = asRecord(rawBlock);
          if (!blockRec) continue;
          const blockType = typeof blockRec['type'] === 'string' ? blockRec['type'] : '';
          if (blockType === 'thinking' && typeof blockRec['thinking'] === 'string') {
            const thinkingText = blockRec['thinking'];
            const sig = typeof blockRec['signature'] === 'string' && blockRec['signature'] ? blockRec['signature'] : undefined;
            if (thinkingText || sig) {
              if (thinkingBlocks.length >= MAX_STREAM_THINKING_BLOCKS) {
                throw new Error(`${anthropicLabel} response exceeded ${MAX_STREAM_THINKING_BLOCKS} thinking block cap`);
              }
              thinkingBlocks.push({
                thinking: thinkingText,
                ...(sig ? { signature: sig } : {}),
              });
              if (thinkingText) emitThinkingDelta(thinkingText);
            }
          } else if (blockType === 'redacted_thinking' && typeof blockRec['data'] === 'string' && blockRec['data']) {
            if (thinkingBlocks.length >= MAX_STREAM_THINKING_BLOCKS) {
              throw new Error(`${anthropicLabel} response exceeded ${MAX_STREAM_THINKING_BLOCKS} thinking block cap`);
            }
            thinkingBlocks.push({ thinking: '', redacted: true, data: blockRec['data'] });
          } else if (blockType === 'text' && typeof blockRec['text'] === 'string' && blockRec['text']) {
            text += blockRec['text'];
            emitDelta(blockRec['text']);
          } else if (blockType === 'tool_use' && typeof blockRec['name'] === 'string' && blockRec['name']) {
            if (toolCalls.length >= MAX_STREAM_TOOL_CALLS) {
              throw new Error(`${anthropicLabel} response exceeded ${MAX_STREAM_TOOL_CALLS} tool call cap`);
            }
            const rawInput = blockRec['input'];
            let args: Record<string, unknown> = {};
            let malformedArgs = false;
            if (rawInput !== undefined && rawInput !== null) {
              const inputRec = asRecord(rawInput);
              if (inputRec) {
                args = inputRec;
              } else if (typeof rawInput === 'string') {
                if (rawInput.trim().length > 0) {
                  try {
                    const parsed = JSON.parse(rawInput) as unknown;
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      args = parsed as Record<string, unknown>;
                    } else {
                      malformedArgs = true;
                    }
                  } catch {
                    malformedArgs = true;
                  }
                }
              } else {
                malformedArgs = true;
              }
            }
            toolCalls.push({
              id: typeof blockRec['id'] === 'string' && blockRec['id'] ? blockRec['id'] : randomUUID(),
              name: blockRec['name'],
              args,
              ...(malformedArgs ? { malformedArgs: true } : {}),
            });
          }
        }
        if (json.usage) applyAnthropicUsage(json.usage, false);
      }

      const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
      return {
        text,
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
        toolCalls: deduplicateToolCallIds(toolCalls),
        ...(finishReason ? { finishReason } : {}),
        usage: {
          inputTokens: totalInputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          cacheWriteLongTokens,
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
