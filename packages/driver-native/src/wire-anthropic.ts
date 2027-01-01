import { randomUUID } from 'node:crypto';
import { parseJsonExactly } from '@goodvibes/redaction';
import { hasRoom, KeptInMemory, Pace, sizeText, TooLargeError } from '@goodvibes/sandbox';
import { getToolJsonSchema, type CoreToolDefinition } from '@goodvibes/tools-core';
import { answerBlocks, bindsThinking, bindThinking, isReplayable, isThinkingRefused, readRequest, type AnthropicTurn } from './anthropic-thinking-replay.ts';
import { normalizedAnthropicCapKey } from './catalog.ts';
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
import { endOfAnswer } from './answer-end-reason.ts';
import { budgetFor, isLevelRefused, nearestLevel, NO_THINKING, type AskedLevel, type ListedThinking, type ThinkingLevel } from './thinking-capabilities.ts';
import { brokenOffAnswer, providerName, refusedInProject, saidError, unreadableAnswer } from './provider-error.ts';
import { ProviderHttpError, withRetry } from './retry.ts';
import { ANTHROPIC_IDS, callIdFor } from './tool-call-ids.ts';
import { loadedIn, noteRefusalOfTools, splitTools, withoutFinder } from './tools-on-demand.ts';
import { SentSampling, shorter, type WishedFields } from './sampling-options.ts';
import {
  asRecord,
  classifyResponseStream,
  collectEndpointSecrets,
  countedWhenBrokenOff,
  deduplicateToolCallIds,
  deleteHeaderCaseInsensitive,
  errorInAnswer,
  fetchProviderOnce,
  finiteNumber,
  nonNegativeFiniteNumber,
  hasHeaderCaseInsensitive,
  isWholeWithoutEnd,
  nonEmptyString,
  noteCallBegun,
  notePieceOfAnswer,
  ONE_EVENT,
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

/** What Anthropic charges for also when it refuses before a word of the answer. Any other such refusal is free, though it says how many tokens it had. */
const PAID_REFUSALS: ReadonlySet<string> = new Set(['bio', 'frontier_llm', 'reasoning_extraction']);

/** The connections that take their key as `Authorization: Bearer`, as was found out by asking. */
const BEARER_ADDRESSES = new Set<string>();

function setKeyHeader(headers: Record<string, string>, key: string, isBearer: boolean): void {
  deleteHeaderCaseInsensitive(headers, isBearer ? 'x-api-key' : 'authorization');
  setHeaderCaseInsensitive(headers, isBearer ? 'authorization' : 'x-api-key', isBearer ? `Bearer ${key}` : key);
}

const BEDROCK = { name: 'Amazon Bedrock', kind: 'anthropic' } as const;
const brokenPiece = (): ProviderHttpError => unreadableAnswer(BEDROCK.name, 'a piece of it is broken');

function decodeBedrockEventStreamHeaders(headerBytes: Uint8Array, decoder: TextDecoder): Map<string, string> {
  const headers = new Map<string, string>();
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  let offset = 0;
  while (offset < headerBytes.length) {
    const nameLen = headerBytes[offset]!;
    offset += 1;
    if (offset + nameLen + 1 > headerBytes.length) throw brokenPiece();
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
        if (offset + 2 > headerBytes.length) throw brokenPiece();
        const len = view.getUint16(offset, false);
        offset += 2 + len;
        break;
      }
      case 7: {
        if (offset + 2 > headerBytes.length) throw brokenPiece();
        const len = view.getUint16(offset, false);
        offset += 2;
        if (offset + len > headerBytes.length) throw brokenPiece();
        headers.set(name, decoder.decode(headerBytes.subarray(offset, offset + len)));
        offset += len;
        break;
      }
      default:
        throw brokenPiece();
    }
    if (offset > headerBytes.length) throw brokenPiece();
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
  options?: Pick<NonNullable<Parameters<typeof readSseLines>[2]>, 'isWhole'>,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = new Uint8Array(0);
  let bufStart = 0;
  let bufEnd = 0;
  const pace = new Pace();
  let isReading = false;
  let finished = false;
  try {
    while (true) {
      isReading = true;
      const { value, done } = await reader.read();
      isReading = false;
      if (done) finished = true;
      if (value && value.length > 0) {
        notePieceOfAnswer();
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
        if (totalLength < 16) throw brokenPiece();
        if (!hasRoom(totalLength)) {
          throw new TooLargeError(`${ONE_EVENT} is too large for the free memory of this computer (${sizeText(totalLength)}).`);
        }
        if (headersLength > totalLength - 16) throw brokenPiece();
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
            || errorCode;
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
        if (pace.isDue()) await pace.rest();
      }
      if (bufStart === bufEnd) {
        bufStart = 0;
        bufEnd = 0;
        if (buf.byteLength > 64 * 1024) {
          buf = new Uint8Array(0);
        }
      }
      if (done) {
        if (bufEnd - bufStart > 0) throw brokenOffAnswer(BEDROCK);
        break;
      }
    }
  } catch (err) {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    if (isReading && options?.isWhole?.()) return;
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

/**
 * The Claude models that decide themselves how much to think and do it only when a request says so. The later ones
 * think without being told; the model list doesn't tell the two apart.
 */
const THINKS_WHEN_ASKED_RE = /^claude-(?:opus|sonnet|haiku)-4-/;

/** The longest answer asked of a model that is not in the list. One that takes less says so, see `mostOutputSaid`. */
const UNLISTED_MAX_OUTPUT = 64_000;

/** One that is not in the list is asked for the chosen level; if it doesn't take it, it is asked without. */
const UNLISTED_THINKING: ListedThinking = { canThink: true, canBeOff: true, levels: ['low', 'medium', 'high', 'max'] };

export function resolveAnthropicReasoningParams(
  model: string,
  reasoningEffort?: AskedLevel,
  options?: {
    readonly maxTokensOverride?: number | undefined;
    readonly customProviderIds?: ReadonlySet<string> | undefined;
    /** How much the model can answer, and how it thinks, as the model list has it. */
    readonly maxOutputTokens?: number | undefined;
    readonly thinking?: ListedThinking | undefined;
  },
): {
  readonly mode: 'effort' | 'budget' | 'none';
  readonly maxTokens: number;
  readonly thinkingBudget: number;
  readonly outputEffort?: ThinkingLevel | undefined;
  /** Whether the request asks for thinking. Its text comes only when asked for, too: most models leave it empty. */
  readonly isAdaptive?: boolean | undefined;
  /** Whether the request says that the model is not to think. */
  readonly isOff?: boolean | undefined;
} {
  const { canThink, canBeOff, levels, budget } = options?.thinking ?? UNLISTED_THINKING;
  const modelOutputCap = options?.maxOutputTokens ?? UNLISTED_MAX_OUTPUT;
  const maxTokens = options?.maxTokensOverride === undefined
    ? modelOutputCap
    : Math.min(modelOutputCap, Math.max(1, Math.floor(options.maxTokensOverride)));
  // Those that take a budget and don't know the level `max` think only by the budget.
  const hasOnlyBudget = budget !== undefined && !levels.includes('max');
  const mode = !canThink ? 'none' : hasOnlyBudget ? 'budget' : levels.length > 0 ? 'effort' : 'none';
  const isOff = canThink && canBeOff && reasoningEffort === 'none' && options?.thinking !== undefined;
  if (mode === 'none' || isOff) return { mode, maxTokens, thinkingBudget: 0, ...(isOff ? { isOff } : {}) };
  if (mode === 'budget') {
    // Anthropic takes a budget only below the longest answer.
    const isAsked = budget !== undefined && reasoningEffort !== undefined && reasoningEffort !== 'none' && maxTokens >= 2048;
    return { mode, maxTokens, thinkingBudget: isAsked ? Math.min(budgetFor(budget, reasoningEffort), maxTokens - 1024) : 0 };
  }
  const outputEffort = reasoningEffort && !(canBeOff && reasoningEffort === 'none') ? nearestLevel(levels, reasoningEffort) : undefined;
  const thinksUntold = options?.thinking !== undefined
    && !THINKS_WHEN_ASKED_RE.test(normalizedAnthropicCapKey(stripProviderPrefix(model, options.customProviderIds)));
  const isAdaptive = outputEffort !== undefined || (reasoningEffort === undefined && thinksUntold);
  return { mode, maxTokens, thinkingBudget: 0, ...(outputEffort ? { outputEffort } : {}), ...(isAdaptive ? { isAdaptive } : {}) };
}

function anthropicPart(part: WirePart): Record<string, unknown> {
  if (part.type === 'text') return { ...part };
  return part.type === 'picture'
    ? { type: 'image', source: { type: 'base64', media_type: part.mimeType, data: part.dataBase64 } }
    : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: part.dataBase64 } };
}

/**
 * The conversation in Anthropic's form, without the `leftOut` oldest blocks of thinking. `thinking` has the others, in their order.
 * `loaded` has the tools that come into it with an answer of `find_tools`.
 */
function anthropicTurns(
  messages: readonly WireMessage[],
  leftOut: number,
  loaded: ReadonlyMap<WireMessage, readonly CoreToolDefinition[]>,
): { readonly wireMessages: AnthropicTurn[]; readonly thinking: ReadonlyMap<object, ThinkingBlockRecord> } {
  const wireMessages: AnthropicTurn[] = [];
  const thinking = new Map<object, ThinkingBlockRecord>();
  let toLeaveOut = leftOut;
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const toolContent: string | Array<Record<string, unknown>> =
        loaded.get(m)?.map(({ name }) => ({ type: 'tool_reference', tool_name: name }))
        ?? (m.parts?.length
          ? [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.parts.map(anthropicPart)]
          : m.content);
      const block: Record<string, unknown> = {
        type: 'tool_result',
        tool_use_id: callIdFor(ANTHROPIC_IDS, m.toolCallId ?? 'call'),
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
      const signed = (m.thinkingBlocks ?? []).filter(isReplayable);
      if ((m.toolCalls && m.toolCalls.length > 0) || signed.length > 0) {
        const calls = (m.toolCalls ?? []).map((tc) => {
          let input: Record<string, unknown> = {};
          try { input = asRecord(parseJsonExactly(tc.arguments || '{}')) ?? {}; } catch { /* ignore */ }
          return { id: callIdFor(ANTHROPIC_IDS, tc.id), name: tc.name, input };
        });
        const blocks = answerBlocks(m.content, calls, signed, toLeaveOut, (block, record) => thinking.set(block, record));
        toLeaveOut = Math.max(0, toLeaveOut - signed.length);
        if (blocks.length === 0) continue;
        const prev = wireMessages[wireMessages.length - 1];
        if (prev && prev.role === 'assistant') {
          const prevBlocks = Array.isArray(prev.content)
            ? prev.content
            : (prev.content ? [{ type: 'text', text: prev.content }] : []);
          prev.content = [...prevBlocks, ...blocks];
        } else {
          wireMessages.push({ role: 'assistant', content: blocks });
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
      userBlocks.push(...(m.parts ?? []).map(anthropicPart));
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
  return { wireMessages, thinking };
}

const signedBlocks = (messages: readonly WireMessage[]): number =>
  messages.reduce((sum, m) => sum + (m.thinkingBlocks ?? []).filter(isReplayable).length, 0);

/** The longest answer of models that said it in a refusal, and the models that take no thinking level, by address and name. */
const MOST_OUTPUT = new Map<string, number>();
const WITHOUT_LEVEL = new Set<string>();

/** "max_tokens: 64000 > 8192, which is the maximum allowed number of output tokens for …" */
const MOST_OUTPUT_WORDINGS = [/max_tokens\D{0,20}\d[\d,_]*\s*>\s*(\d[\d,_]*), which is the maximum/i, /exceeds the model limit of (\d[\d,_]*)/i];

function mostOutputSaid(error: unknown): number | undefined {
  if (!(error instanceof ProviderHttpError) || error.statusCode !== 400) return undefined;
  const text = `${error.message} ${error.body}`;
  const said = MOST_OUTPUT_WORDINGS.map((wording) => wording.exec(text)?.[1]).find((found) => found !== undefined);
  return said === undefined ? undefined : Number.parseInt(said.replace(/[,_]/g, ''), 10) || undefined;
}

/**
 * Sends a request. When it is refused because of the thinking in it, it goes out once more without any; when the model
 * takes no thinking level or only a shorter answer than the list says, once more without the level or with that length. Where
 * tools can't be loaded on the way, all of them are in it from the beginning.
 */
export async function callAnthropic(...request: Parameters<typeof askAnthropic>): Promise<ParsedLlmResponse> {
  const [endpoint, model, messages, tools, callbacks, signal, fetchImpl, effort, retryOpts, options, secrets] = request;
  const name = `${endpoint.baseUrl} ${stripProviderPrefix(model, options?.customProviderIds)}`;
  let isWithoutThinking = options?.isWithoutThinking;
  let offered = tools;
  const { wished } = options ?? {};
  // Claude knows no temperature above 1.
  const sampling = new SentSampling(name, { ...wished, temperature: wished?.temperature && Math.min(1, wished.temperature) }, { temperature: 'temperature', topP: 'top_p' });
  for (;;) {
    const maxOutputTokens = Math.min(options?.maxOutputTokens ?? UNLISTED_MAX_OUTPUT, MOST_OUTPUT.get(name) ?? Number.POSITIVE_INFINITY);
    const thinking = WITHOUT_LEVEL.has(name) ? NO_THINKING : options?.thinking;
    try {
      return await askAnthropic(endpoint, model, messages, offered, callbacks, signal, fetchImpl, effort, retryOpts,
        { ...options, isWithoutThinking, maxOutputTokens, thinking, sampling: sampling.fields() }, secrets);
    } catch (error) {
      const most = mostOutputSaid(error);
      if (sampling.isRefused(error)) {
        // The next one goes without.
      } else if (splitTools(offered).onDemand.length > 0 && noteRefusalOfTools(error, endpoint.baseUrl, model)) {
        offered = withoutFinder(tools);
      } else if (isThinkingRefused(error) && !isWithoutThinking && signedBlocks(messages) > 0) {
        isWithoutThinking = true;
        options?.onThinkingRefused?.();
      } else if (most !== undefined && most < maxOutputTokens) {
        MOST_OUTPUT.set(name, most);
      } else if (thinking !== NO_THINKING && isLevelRefused(error)) {
        WITHOUT_LEVEL.add(name);
      } else {
        throw error;
      }
    }
  }
}

async function askAnthropic(
  endpoint: NativeProviderEndpoint,
  model: string,
  messages: readonly WireMessage[],
  tools: readonly CoreToolDefinition[],
  callbacks: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
  signal: AbortSignal,
  fetchImpl: FetchLike,
  reasoningEffort?: AskedLevel,
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: {
    readonly config?: CacheStrategyConfig | undefined;
    readonly noCacheWrite?: boolean | undefined;
    /** Claude is only to read the request, so that it goes on keeping it, and writes no answer. */
    readonly isOnlyRead?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly maxTokensOverride?: number | undefined;
    readonly customProviderIds?: ReadonlySet<string> | undefined;
    /** How much the model can answer, and how it thinks, as the model list has it. */
    readonly maxOutputTokens?: number | undefined;
    readonly thinking?: ListedThinking | undefined;
    /** What a program asks for with the request, and the fields for how the words are picked that this model takes. */
    readonly wished?: WishedFields | undefined;
    readonly sampling?: Readonly<Record<string, number | undefined>> | undefined;
    /** None of the thinking in the messages goes along. */
    readonly isWithoutThinking?: boolean | undefined;
    /** The thinking in the messages is of no use any more. */
    readonly onThinkingRefused?: (() => void) | undefined;
  },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const { atOnce, onDemand } = splitTools(tools);
  const wireTool = (t: CoreToolDefinition): AnthropicToolWire => ({
    name: t.name,
    description: t.description,
    input_schema: getToolJsonSchema(t),
  });
  const toolsAtOnce = atOnce.map(wireTool);
  const waiting = onDemand.map((t): AnthropicToolWire => ({ ...wireTool(t), defer_loading: true }));
  const toolPayload = [...toolsAtOnce, ...waiting];
  const loaded = loadedIn(messages, onDemand);
  const definitions = new Map(waiting.map((t) => [t.name, t]));
  const readWhole = () => readRequest(systemText, toolsAtOnce, wireMessages, thinking, definitions);
  const isBound = bindsThinking(model, cacheOpts?.customProviderIds);
  let leftOut = signedBlocks(cacheOpts?.isWithoutThinking ? messages : messages.slice(0, Math.max(0, messages.findLastIndex((m) => m.isEarlierThinkingRefused))));
  let { wireMessages, thinking } = anthropicTurns(messages, leftOut, loaded);
  let whole = isBound && thinking.size > 0 ? readWhole() : undefined;
  while (whole && whole.stale > 0) {
    // An answer that was nothing but thinking goes with it, so what is left is read again.
    leftOut += whole.stale;
    ({ wireMessages, thinking } = anthropicTurns(messages, leftOut, loaded));
    whole = readWhole();
  }

  const modelName = stripProviderPrefix(model, cacheOpts?.customProviderIds);
  const { maxTokens, thinkingBudget, outputEffort, isAdaptive, isOff } = resolveAnthropicReasoningParams(model, reasoningEffort, {
    maxTokensOverride: shorter(cacheOpts?.maxTokensOverride, cacheOpts?.wished?.longest),
    customProviderIds: cacheOpts?.customProviderIds,
    maxOutputTokens: cacheOpts?.maxOutputTokens,
    thinking: cacheOpts?.thinking,
  });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
    setHeaderCaseInsensitive(headers, 'x-api-key', endpoint.apiKey);
  }
  const hasImages = messages.some((m) => m.parts?.some((part) => part.type !== 'text'));
  if (hasHeaderCaseInsensitive(headers, 'editor-version')) {
    const lastRole = messages[messages.length - 1]?.role;
    headers['X-Initiator'] = lastRole && lastRole !== 'user' ? 'agent' : 'user';
    if (hasImages) headers['Copilot-Vision-Request'] = 'true';
  }

  const systemBlocks: AnthropicSystemBlock[] | undefined = systemText
    ? [{ type: 'text', text: systemText }]
    : undefined;

  const anthropicProvider = cacheOpts?.providerId ?? 'anthropic';
  const cacheStrategy = resolveCacheStrategy(
    {
      provider: anthropicProvider,
      systemPromptTokens: Math.ceil(systemText.length / 4),
      toolTokens: Math.ceil(JSON.stringify(toolsAtOnce).length / 4),
      conversationTokens: Math.ceil(JSON.stringify(wireMessages).length / 4),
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

  const isOnlyRead = cacheOpts?.isOnlyRead === true;
  // With a budget for its thinking Claude can't be asked for no answer. It is left as soon as it has read the request.
  const isWithoutAnswer = isOnlyRead && thinkingBudget === 0;
  const bodyObj: Record<string, unknown> = {
    model: modelName,
    max_tokens: isWithoutAnswer ? 0 : maxTokens,
    ...(isWithoutAnswer ? {} : { stream: true }),
    ...(placement.body.system ? { system: placement.body.system } : {}),
    messages: placement.body.messages,
    ...(placement.body.tools && placement.body.tools.length > 0 ? { tools: placement.body.tools } : {}),
    ...(isAdaptive ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
    ...(thinkingBudget > 0 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
    ...(isOff ? { thinking: { type: 'disabled' } } : {}),
    ...(outputEffort ? { output_config: { effort: outputEffort } } : {}),
    // None of them is taken together with thinking.
    ...(isAdaptive || thinkingBudget > 0 ? {} : cacheOpts?.sampling),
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
  const who = providerName(endpoint);

  return withRetry(
    () => countedWhenBrokenOff(async (usesNow): Promise<ParsedLlmResponse> => {
      const request = (): Promise<Response> => fetchProviderOnce(
        fetchImpl,
        anthropicUrl,
        buildAnthropicInit,
        {
          label: who,
          secretValues: allSecrets,
          ...(endpoint.resolvedAddresses ? { resolvedAddresses: endpoint.resolvedAddresses } : {}),
        },
      );
      let resp: Response;
      try {
        resp = await request();
      } catch (error) {
        if (isVertexAnthropic && endpoint.vertexProjectId && error instanceof ProviderHttpError && error.statusCode === 403) {
          throw refusedInProject(who, endpoint.vertexProjectId, error);
        }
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
      cacheOpts?.wished?.onTaken?.(maxTokens);

      let text = '';
      const kept = new KeptInMemory(WHOLE_REPLY);
      const thinkingBlocks: ThinkingBlockRecord[] = [];
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
      let last: 'thinking' | 'text' | 'call' | undefined;
      /** Two texts in a row go back as one, and calls after the text. */
      let isInOtherOrder = false;
      const textBegins = (): void => {
        isInOtherOrder ||= last === 'text' || last === 'call';
        last = 'text';
      };
      /** Where a block of thinking that begins now stands in the answer. */
      const placeOfThinking = (): Pick<ThinkingBlockRecord, 'textBefore' | 'callsBefore' | 'before'> => {
        last = 'thinking';
        return {
          ...(text ? { textBefore: text.length } : {}),
          ...(toolCalls.length > 0 ? { callsBefore: toolCalls.length } : {}),
          // No fingerprint is empty: it stays out.
          ...(isInOtherOrder ? { before: '' } : {}),
        };
      };
      type ActiveAnthropicBlock =
        | { readonly kind: 'thinking'; readonly place: ReturnType<typeof placeOfThinking>; thinking: string; signature: string }
        | {
            readonly kind: 'tool_use';
            readonly id: string;
            readonly name: string;
            json: string;
            readonly initialInput?: Record<string, unknown> | undefined;
            readonly initialInputMalformed?: boolean | undefined;
          };
      const activeBlocks = new Map<number, ActiveAnthropicBlock>();
      let nextSyntheticThinkingIndex = -1;
      const setActiveBlock = (index: number, block: ActiveAnthropicBlock): void => {
        const prior = activeBlocks.get(index);
        if (prior && prior !== block) {
          activeBlocks.delete(index);
          finalizeBlock(prior);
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
            const created: ActiveAnthropicBlock = { kind: 'thinking', place: placeOfThinking(), thinking: '', signature: '' };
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
        const created: ActiveAnthropicBlock = { kind: 'thinking', place: placeOfThinking(), thinking: '', signature: '' };
        setActiveBlock(synthIdx, created);
        return created;
      };
      const finalizeBlock = (block: ActiveAnthropicBlock): void => {
        if (block.kind === 'thinking') {
          thinkingBlocks.push({
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
            ...block.place,
          });
        } else {
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          if (block.json.length > 0) {
            try {
              const parsed = parseJsonExactly(block.json);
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
      let whyRefused: string | undefined;
      let refusedFor: string | undefined;
      const readRefusal = (details: unknown): void => {
        whyRefused = nonEmptyString(asRecord(details)?.['explanation']) ?? whyRefused;
        refusedFor = nonEmptyString(asRecord(details)?.['category']) ?? refusedFor;
      };
      let sawMessageStop = false;
      let isRead = false;
      const usage = (): NonNullable<ParsedLlmResponse['usage']> => ({
        inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheWriteLongTokens,
        ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      });
      // The input is said at the start, and the length of the answer only together with its end.
      usesNow(() => (finishReason === 'refusal' && last === undefined && kept.length === 0 && !PAID_REFUSALS.has(refusedFor ?? '')
        ? { uncounted: 0 }
        : { said: usage(), uncounted: finishReason === undefined ? kept.length : 0 }));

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
          rawEv = parseJsonExactly(data);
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
          throw saidError(endpoint, ev.error ?? {}, { statusCode: classifyAnthropicErrorStatus(errType), errorCode: errType, secrets: allSecrets });
        }
        const explicitIdx = finiteNumber(ev.index);
        const idx = explicitIdx ?? 0;
        const msgRec = asRecord(ev.message);
        const blockRec = asRecord(ev.content_block);
        const deltaRec = asRecord(ev.delta);
        if (ev.type === 'message_start' && msgRec) {
          applyAnthropicUsage(msgRec['usage'], false);
          isRead = true;
        } else if (ev.type === 'message_delta') {
          applyAnthropicUsage(ev.usage, true);
          const stopReason = nonEmptyString(deltaRec?.['stop_reason']);
          if (stopReason) finishReason = stopReason;
          readRefusal(deltaRec?.['stop_details']);
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'thinking') {
          const initialThinking = typeof blockRec['thinking'] === 'string' ? blockRec['thinking'] : '';
          const initialSig = typeof blockRec['signature'] === 'string' ? blockRec['signature'] : '';
          if (initialThinking) kept.add(initialThinking.length);
          if (initialSig) kept.add(initialSig.length);
          setActiveBlock(idx, {
            kind: 'thinking',
            place: placeOfThinking(),
            thinking: initialThinking,
            signature: initialSig,
          });
          if (initialThinking) emitThinkingDelta(initialThinking);
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'text') {
          const initialText = typeof blockRec['text'] === 'string' ? blockRec['text'] : '';
          textBegins();
          if (initialText) {
            kept.add(initialText.length);
            text += initialText;
            emitDelta(initialText);
          }
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'redacted_thinking') {
          const redactedData = nonEmptyString(blockRec['data']);
          if (redactedData) {
            kept.add(redactedData.length);
            thinkingBlocks.push({ thinking: '', redacted: true, data: redactedData, ...placeOfThinking() });
          }
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'tool_use') {
          noteCallBegun();
          const rawInitialInput = blockRec['input'];
          let initialInput: Record<string, unknown> | undefined;
          let initialInputMalformed = false;
          if (rawInitialInput !== undefined && rawInitialInput !== null) {
            const inputRec = asRecord(rawInitialInput);
            if (inputRec) {
              if (Object.keys(inputRec).length > 0) {
                kept.add(JSON.stringify(inputRec).length);
                initialInput = inputRec;
              }
            } else if (typeof rawInitialInput === 'string') {
              if (rawInitialInput.trim().length > 0) {
                kept.add(rawInitialInput.length);
                try {
                  const parsed = parseJsonExactly(rawInitialInput);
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
          last = 'call';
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
              kept.add(thinkingChunk.length);
              const blk = resolveThinkingBlockForDelta(explicitIdx);
              blk.thinking += thinkingChunk;
              emitThinkingDelta(thinkingChunk);
            }
          } else if (deltaType === 'signature_delta') {
            const sigChunk = nonEmptyString(deltaRec['signature']);
            if (sigChunk) {
              kept.add(sigChunk.length);
              const blk = resolveThinkingBlockForDelta(explicitIdx);
              blk.signature += sigChunk;
            }
          } else if (deltaType === 'text_delta') {
            const textChunk = nonEmptyString(deltaRec['text']);
            if (textChunk) {
              kept.add(textChunk.length);
              if (last !== 'text') textBegins();
              text += textChunk;
              emitDelta(textChunk);
            }
          } else if (deltaType === 'input_json_delta') {
            const jsonChunk = nonEmptyString(deltaRec['partial_json']);
            if (jsonChunk) {
              kept.add(jsonChunk.length);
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

      const callsTools = (): boolean => toolCalls.length > 0 || [...activeBlocks.values()].some((block) => block.kind === 'tool_use');
      const isWhole = (): boolean => finishReason !== undefined && !callsTools();
      const classified = await classifyResponseStream(resp);
      if (classified.kind === 'sse' && classified.stream) {
        await readSseLines(classified.stream, handleAnthropicEvent, { isFinished: () => sawMessageStop || (isOnlyRead && isRead), isWhole });
        if (isOnlyRead && isRead) return { text: '', toolCalls: [], usage: usage() };
        if (!sawMessageStop && finishReason === undefined && !await isWholeWithoutEnd(endpoint, { text, hasCalls: callsTools() })) throw brokenOffAnswer(endpoint);
        for (const remaining of activeBlocks.values()) finalizeBlock(remaining);
        activeBlocks.clear();
      } else if (classified.kind === 'bedrock-eventstream' && classified.stream) {
        await readBedrockEventStream(classified.stream, handleAnthropicEvent, { isWhole });
        if (!sawMessageStop && finishReason === undefined) throw brokenOffAnswer(endpoint);
        for (const remaining of activeBlocks.values()) finalizeBlock(remaining);
        activeBlocks.clear();
      } else {
        const rawJson = await readWireJsonResponse(classified.jsonResponse, endpoint);
        if (!asRecord(rawJson)) throw unreadableAnswer(who, 'there is no reply in it');
        const json = rawJson as {
          type?: string;
          error?: { type?: string; message?: string };
          stop_reason?: string;
          stop_details?: unknown;
          content?: Array<{ type: string; text?: string; thinking?: string; signature?: string; data?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
          usage?: AnthropicUsageWire;
        };
        if (json.type === 'error' || json.error) {
          const errRec = asRecord(json.error);
          const errType = nonEmptyString(errRec?.['type']);
          throw saidError(endpoint, json.error ?? {}, { statusCode: classifyAnthropicErrorStatus(errType), errorCode: errType, secrets: allSecrets });
        }
        finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : undefined;
        readRefusal(json.stop_details);
        if (!Array.isArray(json.content)) {
          const said = errorInAnswer(rawJson);
          throw said ? saidError(endpoint, said, { statusCode: 502, secrets: allSecrets }) : unreadableAnswer(who, 'there is no reply in it');
        }
        for (const rawBlock of Array.isArray(json.content) ? json.content : []) {
          const blockRec = asRecord(rawBlock);
          if (!blockRec) continue;
          const blockType = typeof blockRec['type'] === 'string' ? blockRec['type'] : '';
          if (blockType === 'thinking') {
            const thinkingText = typeof blockRec['thinking'] === 'string' ? blockRec['thinking'] : '';
            const sig = typeof blockRec['signature'] === 'string' && blockRec['signature'] ? blockRec['signature'] : undefined;
            if (thinkingText || sig) {
              thinkingBlocks.push({
                thinking: thinkingText,
                ...(sig ? { signature: sig } : {}),
                ...placeOfThinking(),
              });
              if (thinkingText) emitThinkingDelta(thinkingText);
            }
          } else if (blockType === 'redacted_thinking' && typeof blockRec['data'] === 'string' && blockRec['data']) {
            thinkingBlocks.push({ thinking: '', redacted: true, data: blockRec['data'], ...placeOfThinking() });
          } else if (blockType === 'text' && typeof blockRec['text'] === 'string' && blockRec['text']) {
            textBegins();
            text += blockRec['text'];
            emitDelta(blockRec['text']);
          } else if (blockType === 'tool_use' && typeof blockRec['name'] === 'string' && blockRec['name']) {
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
                    const parsed = parseJsonExactly(rawInput);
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
            last = 'call';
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
      if (isOnlyRead) return { text: '', toolCalls: [], usage: usage() };

      const bound = (): ThinkingBlockRecord[] => bindThinking(
        (whole ?? readWhole()).prefix,
        [...thinking.values()].at(-1),
        text,
        toolCalls.map(({ id, name, args }) => ({ id, name, input: args })),
        thinkingBlocks,
      );
      return endOfAnswer(endpoint, messages, {
        text,
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks: isBound ? bound() : thinkingBlocks } : {}),
        toolCalls: deduplicateToolCallIds(toolCalls),
        ...(finishReason ? { finishReason } : {}),
        usage: usage(),
      }, { said: whyRefused, secrets: allSecrets, canAskAgain: canRetryAttempt() });
    }),
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}
