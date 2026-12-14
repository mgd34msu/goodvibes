import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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
import { concludedAnswer, type JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  discoverOpenAiModels,
  readBoundedJsonStrict,
  readBoundedTextStream,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  assertSafePublicHttpUrlResolved,
  getToolJsonSchema,
  jsonSchemaToGeminiSchema,
  type CoreToolDefinition,
  type ReadImage,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  REASONING_BUDGET_TOKENS,
  type BuiltinProviderSpec,
} from './provider-catalog.ts';
import {
  BARE_MODEL_TAG_SUFFIX_RE,
  computeUsageCostUsd,
  ContextWindowRegistry,
  documentedMaxOutput,
  KNOWN_COLON_PROVIDER_PREFIXES,
  normalizedAnthropicCapKey,
} from './catalog.ts';
import { ModelCatalogService } from './model-catalog-service.ts';
import {
  assertValidCloudRegion,
  buildVertexAnthropicUrl,
  encodeSafePathSegment,
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  listBedrockModels,
  listVertexAnthropicModels,
  OpenAiCodexAuthManager,
  resolveBedrockRuntimeBaseUrl,
  resolveVertexBaseUrl,
  resolveVertexProjectId,
  resolveWellKnownAdcPath,
  signAwsSigV4Request,
  type AwsCredentials,
  type CodexTokenBundle,
} from './cloud-auth.ts';
import {
  COMPACTION_HANDOFF_HEADER,
  CompactionManager,
  CompactionQualityError,
  CompactionSnapshotStore,
  estimateConversationTokens,
  extractCumulativeTrackedFiles,
  routeCompactionStrategy,
  shouldAutoCompact,
  type CompactableMessage,
  type CompactionStrategy,
} from './compaction.ts';
import {
  completionApplicabilityBattery,
  responseCompletionBattery,
} from './routing-batteries.ts';
import {
  applyAnthropicCacheBreakpoints,
  CacheHitTracker,
  computeStablePromptCacheKey,
  GeminiExplicitCacheManager,
  PromptCacheWarmer,
  resolveCacheStrategy,
  type AnthropicMessageWire,
  type AnthropicSystemBlock,
  type AnthropicToolWire,
  type CacheStrategyConfig,
  type PromptCacheWarmingSettings,
} from './prompt-cache.ts';
import {
  CIRCUIT_BREAKER_TRIPPED,
  CONSECUTIVE_ERROR_BREAK,
  ConsecutiveErrorBreaker,
  extractErrorCodeFromBody,
  extractStatedContextLimit,
  isContextSizeExceededError,
  normalizeHealthProviderKey,
  parseRetryAfterMs,
  ProviderHealthTracker,
  ProviderHttpError,
  withCompletionRepairContext,
  withRetry,
} from './retry.ts';
import {
  AdmittedLanes,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  planToolBatch,
  runBounded,
  toolCallLane,
} from './tool-batch.ts';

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
export * from './catalog.ts';
export * from './model-catalog-service.ts';
export * from './cloud-auth.ts';
export * from './compaction.ts';
export * from './routing-batteries.ts';
export * from './prompt-cache.ts';
export * from './retry.ts';
export * from './tool-batch.ts';

export interface NativeDriverSession extends DriverSession {
  setReasoningEffort(effort: ReasoningEffort | undefined): void;
}

export type NativeProviderKind = 'openai' | 'openai-responses' | 'anthropic' | 'google' | 'openrouter' | 'ollama' | 'custom';

export interface NativeProviderEndpoint {
  readonly kind: NativeProviderKind;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly awsSigV4?: AwsCredentials | undefined;
  readonly vertexProjectId?: string | undefined;
  readonly vertexQuotaProjectId?: string | undefined;
  readonly vertexRegion?: string | undefined;
}

export interface ThinkingBlockRecord {
  readonly thinking: string;
  readonly signature?: string | undefined;
  readonly redacted?: boolean | undefined;
  readonly data?: string | undefined;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NativeDriverOptions {
  readonly tools: ToolRegistry;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | (() => JudgmentPort | undefined) | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretWriter?: ((key: string, value: string) => void) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  /** Optional DNS lookup override (for offline unit tests; never inferred from custom fetchImpl). */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly promptCacheWarmingBudgetAlertUsd?: number | undefined;
  readonly maxToolRounds?: number | undefined;
  readonly maxParallelToolCalls?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly fallbackModels?: readonly string[] | (() => readonly string[]) | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly compactionSnapshotDir?: string | undefined;
  readonly contextWindowOverridesPath?: string | undefined;
  readonly modelCatalogCacheDir?: string | undefined;
  readonly modelsDevUrl?: string | undefined;
  readonly cacheConfig?: CacheStrategyConfig | undefined;
  readonly promptCacheWarming?: Partial<PromptCacheWarmingSettings> | undefined;
  readonly preferDistillerCompaction?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onPreCompact?: ((ctx: {
    readonly sessionId: string;
    readonly strategy: CompactionStrategy;
    readonly trigger: 'auto' | 'manual' | 'prompt_too_long';
    readonly messageCount: number;
  }) => Promise<{ readonly allow: boolean; readonly reason?: string | undefined }> | { readonly allow: boolean; readonly reason?: string | undefined }) | undefined;
  readonly onPostCompact?: ((ctx: {
    readonly sessionId: string;
    readonly strategy: CompactionStrategy;
    readonly trigger: 'auto' | 'manual' | 'prompt_too_long';
    readonly messagesBefore: number;
    readonly messagesAfter: number;
    readonly snapshotId?: string | undefined;
  }) => Promise<void> | void) | undefined;
}

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string | undefined }> | undefined;
  attachments?: readonly AttachmentRecord[] | undefined;
  images?: readonly ReadImage[] | undefined;
}

interface ParsedLlmResponse {
  readonly text: string;
  readonly thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  readonly toolCalls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly malformedArgs?: boolean | undefined;
    readonly thoughtSignature?: string | undefined;
  }>;
  readonly usage?: (DriverTurnUsage & { readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined }) | undefined;
  readonly finishReason?: string | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_NON_SSE_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_HTTP_ERROR_BODY_BYTES = 64 * 1024;
const MAX_COMPLETION_REPAIR_ROUNDS = 2;

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function lookupCredential(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): string | undefined {
  if (!key) return undefined;
  const envVal = Object.hasOwn(env, key) ? env[key] : undefined;
  return secretResolver?.(key)?.trim() || (typeof envVal === 'string' ? envVal.trim() : undefined) || undefined;
}

const BARE_BEDROCK_MODEL_RE =
  /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen|writer|luma|twelvelabs)\./i;

const COLON_PROVIDER_CANDIDATE_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const MODEL_FAMILY_TOKEN_RE = /(?:claude|gpt-|gemini|llama|muse|codex)|^o[134](?:$|[-.])/;

export function qualifyDiscoveredModelId(providerId: string, modelId: string): string {
  return modelId.toLowerCase().startsWith(`${providerId.toLowerCase()}/`) ? modelId : `${providerId}/${modelId}`;
}

export function parseProviderModel(
  model: string,
  customProviderIds?: ReadonlySet<string>,
): { readonly provider?: string | undefined; readonly bareModel: string } {
  const trimmed = model.trim();
  if (!trimmed) return { bareModel: '' };
  if (trimmed.toLowerCase().startsWith('hf:')) {
    return { bareModel: trimmed };
  }
  const slashIdx = trimmed.indexOf('/');
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const candidate = trimmed.slice(0, colonIdx).toLowerCase();
    const suffix = trimmed.slice(colonIdx + 1);
    const suffixLower = suffix.toLowerCase();
    if (
      suffix.length > 0
      && (
        Boolean(customProviderIds?.has(candidate))
        || (
          (BUILTIN_PROVIDER_MAP.has(candidate) || KNOWN_COLON_PROVIDER_PREFIXES.has(candidate))
          && !BARE_MODEL_TAG_SUFFIX_RE.test(suffixLower)
        )
      )
    ) {
      return { provider: candidate, bareModel: suffix };
    }
    if (
      suffix.length > 0
      && !BARE_BEDROCK_MODEL_RE.test(trimmed)
      && COLON_PROVIDER_CANDIDATE_RE.test(candidate)
      && (
        suffix.includes('/')
        || MODEL_FAMILY_TOKEN_RE.test(suffixLower)
        || !BARE_MODEL_TAG_SUFFIX_RE.test(suffixLower)
      )
    ) {
      return { provider: candidate, bareModel: suffix };
    }
  }
  if (slashIdx > 0) {
    return { provider: trimmed.slice(0, slashIdx).toLowerCase(), bareModel: trimmed.slice(slashIdx + 1) };
  }
  if (BARE_BEDROCK_MODEL_RE.test(trimmed)) {
    return { provider: 'amazon-bedrock', bareModel: trimmed };
  }
  return { bareModel: trimmed };
}

export function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): NativeProviderEndpoint | undefined {
  const { provider: prefix } = parseProviderModel(model);

  if (prefix) {
    const spec = BUILTIN_PROVIDER_MAP.get(prefix);
    if (spec) {
      const baseUrl = (spec.baseUrlEnv && Object.hasOwn(env, spec.baseUrlEnv) ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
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
    // Fail closed on unknown explicit provider prefixes instead of silently routing to OpenAI
    return undefined;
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

function stripProviderPrefix(model: string, customProviderIds?: ReadonlySet<string>): string {
  return parseProviderModel(model, customProviderIds).bareModel;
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
  const summaryMessage: ConversationMessage = {
    role: 'user',
    content: `Earlier conversation summary (${dropped.length} compacted messages):\n${summaryLines.join('\n')}`,
  };
  return [
    ...system,
    summaryMessage,
    ...(keepTail[0]?.role === 'user'
      ? [{ role: 'assistant' as const, content: 'Understood, continuing with that context.' }]
      : []),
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
): Promise<{ readonly sawDone: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finished = false;
  let sawDone = false;
  const emitLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        sawDone = true;
      } else if (payload) {
        onData(payload);
      }
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        buf += decoder.decode();
        if (buf.length > 0) {
          for (const part of buf.split('\n')) {
            if (part.length > MAX_SSE_BUFFER_BYTES) {
              throw new Error(`Provider SSE line exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
            }
            emitLine(part);
          }
        }
        break;
      }
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        if (idx > MAX_SSE_BUFFER_BYTES) {
          throw new Error(`Provider SSE line exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
        }
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        emitLine(line);
      }
      // Enforce buffer cap on the remaining incomplete line AFTER splitting completed lines
      if (buf.length > MAX_SSE_BUFFER_BYTES) {
        throw new Error(`Provider SSE stream exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
    }
    return { sawDone };
  } catch (err) {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Classify a provider HTTP response as SSE, Bedrock EventStream, or JSON.
 * Handles case-insensitive `Content-Type` headers AND peeks leading bytes when a server
 * or proxy (e.g. `chatgpt.com/backend-api/codex/responses`) returns SSE framing (`event:` / `data:`)
 * with an omitted, `text/plain`, `application/octet-stream`, or mismatched `Content-Type` header,
 * streaming live without full-body buffering.
 */
async function classifyResponseStream(resp: Response): Promise<{
  readonly kind: 'sse' | 'bedrock-eventstream' | 'json';
  readonly stream: ReadableStream<Uint8Array> | null;
  readonly jsonResponse: Response;
}> {
  const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
  if (resp.body && ct.includes('text/event-stream')) {
    return { kind: 'sse', stream: resp.body, jsonResponse: resp };
  }
  if (resp.body && ct.includes('application/vnd.amazon.eventstream')) {
    return { kind: 'bedrock-eventstream', stream: resp.body, jsonResponse: resp };
  }
  if (!resp.body) {
    return { kind: 'json', stream: null, jsonResponse: resp };
  }
  const reader = resp.body.getReader();
  const buffered: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let prefixText = '';
  let done = false;
  try {
    while (!done && prefixText.length < 64) {
      const { value, done: chunkDone } = await reader.read();
      if (chunkDone) {
        done = true;
        break;
      }
      if (value && value.byteLength > 0) {
        buffered.push(value);
        prefixText += decoder.decode(value, { stream: true });
        if (prefixText.replace(/^\uFEFF/, '').trimStart().length >= 8) break;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  const reconstructed = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk);
      if (done) controller.close();
    },
    async pull(controller) {
      if (done) return;
      const { value, done: nextDone } = await reader.read();
      if (nextDone) {
        done = true;
        controller.close();
      } else if (value) {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const trimmed = prefixText.replace(/^\uFEFF/, '').trimStart();
  const looksLikeSse = /^(?:event|data|id|retry)\s*:|^:[^\r\n]*\r?\n/i.test(trimmed);
  return {
    kind: looksLikeSse ? 'sse' : 'json',
    stream: reconstructed,
    jsonResponse: new Response(reconstructed, { status: resp.status, statusText: resp.statusText, headers: resp.headers }),
  };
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
async function readBedrockEventStream(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = new Uint8Array(0);
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) finished = true;
      if (value && value.length > 0) {
        const next = new Uint8Array(buf.length + value.length);
        next.set(buf, 0);
        next.set(value, buf.length);
        buf = next;
      }
      while (buf.length >= 12) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const totalLength = view.getUint32(0, false);
        const headersLength = view.getUint32(4, false);
        if (totalLength < 16 || totalLength > MAX_SSE_BUFFER_BYTES) {
          throw new Error(`Bedrock EventStream frame length out of bounds (${totalLength})`);
        }
        if (headersLength > totalLength - 16) {
          throw new Error(`Bedrock EventStream headers length out of bounds (${headersLength} > ${totalLength - 16})`);
        }
        if (buf.length < totalLength) break;
        const headers = headersLength > 0
          ? decodeBedrockEventStreamHeaders(buf.subarray(12, 12 + headersLength), decoder)
          : new Map<string, string>();
        const messageType = headers.get(':message-type');
        const exceptionType = headers.get(':exception-type');
        const errorCode = headers.get(':error-code');
        const payloadStart = 12 + headersLength;
        const payloadEnd = totalLength - 4;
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
        buf = buf.subarray(totalLength);
      }
      if (buf.length > MAX_SSE_BUFFER_BYTES) {
        throw new Error(`Bedrock EventStream exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
      if (done) {
        if (buf.length > 0) {
          throw new Error(`Bedrock EventStream ended with truncated trailing frame (${buf.length} bytes)`);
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

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof ProviderHttpError) return false;
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || /\baborted\b/i.test(err.message);
}

function classifyAnthropicErrorStatus(errType?: string): number {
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

function mapOpenAiErrorCodeToStatus(codeOrType?: string): number | undefined {
  switch (codeOrType) {
    case 'invalid_api_key':
    case 'authentication_error':
    case 'invalid_authentication':
    case 'unauthorized':
      return 401;
    case 'permission_error':
    case 'permission_denied':
    case 'insufficient_permissions':
    case 'forbidden':
      return 403;
    case 'not_found_error':
    case 'model_not_found':
      return 404;
    case 'request_too_large':
    case 'payload_too_large':
      return 413;
    case 'rate_limit_exceeded':
    case 'rate_limit_error':
    case 'rate_limited':
    case 'too_many_requests':
    case 'insufficient_quota':
    case 'usage_limit_reached':
      return 429;
    case 'context_length_exceeded':
    case 'invalid_request_error':
    case 'invalid_request':
    case 'invalid_prompt':
    case 'content_policy_violation':
    case 'bad_request':
      return 400;
    case 'server_error':
    case 'overloaded':
    case 'model_overloaded':
    case 'service_unavailable':
    case 'internal_error':
      return 503;
    default:
      return undefined;
  }
}

function classifyOpenAiErrorStatus(err?: { readonly status?: unknown; readonly code?: unknown; readonly type?: unknown }): number {
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) {
    return err.status;
  }
  if (typeof err?.code === 'number' && err.code >= 400 && err.code < 600) {
    return err.code;
  }
  if (typeof err?.code === 'string') {
    const byCode = mapOpenAiErrorCodeToStatus(err.code);
    if (byCode !== undefined) return byCode;
  }
  if (typeof err?.type === 'string') {
    const byType = mapOpenAiErrorCodeToStatus(err.type);
    if (byType !== undefined) return byType;
  }
  return 500;
}

function classifyGeminiErrorStatus(err?: { readonly code?: unknown; readonly status?: unknown }): number {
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

async function buildHttpError(
  label: string,
  resp: Response,
  secretValues: readonly string[],
): Promise<ProviderHttpError> {
  const rawBody = await readBoundedTextStream(resp, MAX_HTTP_ERROR_BODY_BYTES)
    .then((r) => r.text)
    .catch(() => '');
  const safeBody = redactLocalText(rawBody, secretValues);
  const retryAfterMs = parseRetryAfterMs(resp.headers.get('retry-after'));
  const errorCode = extractErrorCodeFromBody(safeBody);
  return new ProviderHttpError(`${label} HTTP ${resp.status}: ${safeBody.slice(0, 400)}`, {
    statusCode: resp.status,
    body: safeBody,
    retryAfterMs,
    errorCode,
  });
}

function collectEndpointSecrets(
  endpoint: NativeProviderEndpoint,
  extra?: readonly string[] | undefined,
): string[] {
  const out: string[] = [];
  if (extra) {
    for (const s of extra) {
      if (s) out.push(s);
    }
  }
  if (endpoint.apiKey && endpoint.apiKey !== 'local' && endpoint.apiKey !== 'sigv4') {
    out.push(endpoint.apiKey);
  }
  if (endpoint.awsSigV4) {
    if (endpoint.awsSigV4.secretAccessKey) out.push(endpoint.awsSigV4.secretAccessKey);
    if (endpoint.awsSigV4.sessionToken) out.push(endpoint.awsSigV4.sessionToken);
  }
  return out;
}

function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, targetLower: string): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return true;
  }
  return false;
}

function setHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string, value: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) {
      delete headers[key];
    }
  }
  headers[targetLower] = value;
}

function mergeAnthropicBetaHeader(headers: Record<string, string>, betaToken: string): void {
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

async function fetchProviderOnce(
  fetchImpl: FetchLike,
  url: string,
  initOrFactory: RequestInit | (() => RequestInit),
  options: {
    readonly label: string;
    readonly secretValues?: readonly string[] | undefined;
  },
): Promise<Response> {
  const rawInit = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
  // Centrally refuse HTTP 30x redirects on all provider inference requests to prevent SSRF bypass & header exfiltration
  const init: RequestInit = { ...rawInit, redirect: 'error' };
  const resp = await fetchImpl(url, init);
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new ProviderHttpError(`${options.label} redirected (HTTP ${resp.status}) — redirects are forbidden on provider endpoints`, {
      statusCode: resp.status,
    });
  }
  if (!resp.ok) {
    throw await buildHttpError(options.label, resp, options.secretValues ?? []);
  }
  return resp;
}

function providerCostOrFallback(
  model: string,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined },
): number | undefined {
  const resolved = computeUsageCostUsd(model, usage);
  if (resolved !== null) return resolved;
  return undefined;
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
  if (endpoint.headers?.['Editor-Version']) {
    const lastRole = messages[messages.length - 1]?.role;
    headers['X-Initiator'] = lastRole && lastRole !== 'user' ? 'agent' : 'user';
    if (hasVision) headers['Copilot-Vision-Request'] = 'true';
  }

  const targetUrl = `${endpoint.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const buildSignedInit = (payloadStr: string): (() => RequestInit) => () => {
    if (!endpoint.awsSigV4) {
      return { method: 'POST', redirect: 'error', headers, signal, body: payloadStr };
    }
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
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
      let resp: Response;
      try {
        resp = await fetchProviderOnce(
          fetchImpl,
          targetUrl,
          buildSignedInit(JSON.stringify(bodyObj)),
          { label: `Provider ${endpoint.kind}`, secretValues: allSecrets },
        );
      } catch (err) {
        if (
          err instanceof ProviderHttpError
          && err.statusCode === 400
          && bodyObj['reasoning_effort'] !== undefined
          && /reasoning_effort/i.test(err.body)
        ) {
          delete bodyObj['reasoning_effort'];
          resp = await fetchProviderOnce(
            fetchImpl,
            targetUrl,
            buildSignedInit(JSON.stringify(bodyObj)),
            { label: `Provider ${endpoint.kind}`, secretValues: allSecrets },
          );
        } else {
          throw err;
        }
      }

      const classified = await classifyResponseStream(resp);
      if (classified.kind !== 'sse' || !classified.stream) {
        const rawJson = await readBoundedJsonStrict(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'OpenAI response');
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
          const safeBody = redactLocalText(JSON.stringify(json.error) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined ? redactLocalText(rawMsg, allSecrets) : safeBody;
          throw new ProviderHttpError(`Provider ${endpoint.kind} error: ${safeMsg}`, {
            statusCode: status,
            errorCode: code,
            body: safeBody,
          });
        }
        if (json.choices !== undefined && json.choices !== null && !Array.isArray(json.choices)) {
          throw new ProviderHttpError(`Provider ${endpoint.kind} returned malformed choices`, { statusCode: 502 });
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
        const promptTokens = finiteNumber(usageRec?.['prompt_tokens']) ?? 0;
        const outputTokens = finiteNumber(usageRec?.['completion_tokens']) ?? 0;
        const promptDetailsRec = asRecord(usageRec?.['prompt_tokens_details']);
        const cacheReadTokens = finiteNumber(promptDetailsRec?.['cached_tokens']) ?? 0;
        const freshInput = Math.max(0, promptTokens - cacheReadTokens);
        const costUsd = usageRec ? providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens }) : undefined;
        return {
          text,
          toolCalls,
          ...(finishReason ? { finishReason } : {}),
          usage: usageRec
            ? {
                inputTokens: promptTokens,
                outputTokens,
                cacheReadTokens,
                ...(costUsd !== undefined ? { costUsd } : {}),
              }
            : undefined,
        };
      }

      let text = '';
      const pendingTools = new Map<number, { id: string; name: string; args: string }>();
      let usage: (DriverTurnUsage & { readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined }) | undefined;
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
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        };
        if (chunk.error) {
          const errRec = asRecord(chunk.error);
          const errType = nonEmptyString(errRec?.['type']);
          const errCode = nonEmptyString(errRec?.['code']) ?? errType;
          const status = classifyOpenAiErrorStatus(errRec ?? undefined);
          const safeBody = redactLocalText(JSON.stringify(chunk.error) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(chunk.error);
          const safeMsg = rawMsg !== undefined ? redactLocalText(rawMsg, allSecrets) : safeBody;
          throw new ProviderHttpError(`Provider ${endpoint.kind} stream error: ${safeMsg}`, {
            statusCode: status,
            errorCode: errCode,
            body: safeBody,
          });
        }
        const chunkUsageRec = asRecord(chunk.usage);
        if (chunkUsageRec) {
          const promptTokens = finiteNumber(chunkUsageRec['prompt_tokens']) ?? 0;
          const outputTokens = finiteNumber(chunkUsageRec['completion_tokens']) ?? 0;
          const promptDetailsRec = asRecord(chunkUsageRec['prompt_tokens_details']);
          const cacheReadTokens = finiteNumber(promptDetailsRec?.['cached_tokens']) ?? 0;
          const freshInput = Math.max(0, promptTokens - cacheReadTokens);
          const costUsd = providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens });
          usage = {
            inputTokens: promptTokens,
            outputTokens,
            cacheReadTokens,
            ...(costUsd !== undefined ? { costUsd } : {}),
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
          emitThinkingDelta(deltaReasoning);
        }
        if (typeof deltaRec?.['content'] === 'string' && deltaRec['content']) {
          text += deltaRec['content'];
          emitDelta(deltaRec['content']);
        }
        const rawDeltaToolCalls = deltaRec?.['tool_calls'];
        if (Array.isArray(rawDeltaToolCalls)) {
          for (const rawTc of rawDeltaToolCalls) {
            const tcRec = asRecord(rawTc);
            if (!tcRec) continue;
            const fnRec = asRecord(tcRec['function']);
            const tcIndex = typeof tcRec['index'] === 'number' ? tcRec['index'] : undefined;
            const tcId = typeof tcRec['id'] === 'string' && tcRec['id'] ? tcRec['id'] : undefined;
            const tcName = typeof fnRec?.['name'] === 'string' ? fnRec['name'] : undefined;
            const tcArgs = typeof fnRec?.['arguments'] === 'string' ? fnRec['arguments'] : undefined;
            const idx = resolveOpenAiToolCallSlot(pendingTools, {
              ...(tcIndex !== undefined ? { index: tcIndex } : {}),
              ...(tcId !== undefined ? { id: tcId } : {}),
              ...(fnRec ? { function: { ...(tcName !== undefined ? { name: tcName } : {}), ...(tcArgs !== undefined ? { arguments: tcArgs } : {}) } } : {}),
            });
            const entry = pendingTools.get(idx) ?? { id: tcId ?? randomUUID(), name: '', args: '' };
            if (tcId) entry.id = tcId;
            if (tcName) {
              if (!entry.name) entry.name = tcName;
              else if (tcName !== entry.name) entry.name += tcName;
            }
            if (tcArgs) entry.args += tcArgs;
            pendingTools.set(idx, entry);
          }
        }
      });
      if (!sawDone && finishReason === undefined) {
        throw new ProviderHttpError(`Provider ${endpoint.kind} stream ended prematurely before completion`, { statusCode: 502 });
      }

      const toolCalls = [...pendingTools.entries()]
        .sort(([a], [b]) => a - b)
        .filter(([, tc]) => tc.name.length > 0)
        .map(([, tc]) => {
        let args: Record<string, unknown> = {};
        let malformedArgs = false;
        try {
          const parsed = JSON.parse(tc.args || '{}') as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          else malformedArgs = true;
        } catch {
          malformedArgs = true;
        }
        return { id: tc.id, name: tc.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) };
      });

      return { text, toolCalls, usage, ...(finishReason ? { finishReason } : {}) };
    },
    {
      maxRetries: retryOpts.maxRetries,
      initialDelayMs: retryOpts.baseDelayMs,
      signal,
      canRetry: canRetryAttempt,
    },
  );
}

function resolveOpenAiToolCallSlot(
  pendingTools: Map<number, { id: string; name: string; args: string }>,
  tc: {
    readonly index?: number | undefined;
    readonly id?: string | undefined;
    readonly function?: { readonly name?: string | undefined } | undefined;
  },
): number {
  if (typeof tc.index === 'number') return tc.index;
  const last = pendingTools.size > 0 ? Math.max(...pendingTools.keys()) : -1;
  if (!tc.id) {
    if (tc.function?.name && last >= 0 && pendingTools.get(last)?.name) return last + 1;
    return Math.max(last, 0);
  }
  for (const [slot, entry] of pendingTools) {
    if (entry.id === tc.id) return slot;
  }
  return last + 1;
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
  },
): {
  readonly mode: 'effort' | 'budget' | 'none';
  readonly maxTokens: number;
  readonly thinkingBudget: number;
  readonly outputEffort?: Exclude<ReasoningEffort, 'none'> | undefined;
} {
  const modelName = stripProviderPrefix(model, options?.customProviderIds);
  const modelOutputCap = documentedMaxOutput(model);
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

async function callAnthropic(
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
      const block = { type: 'tool_result', tool_use_id: m.toolCallId ?? 'call', content: toolContent };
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
            prevBlocks.push(...blocks);
            prev.content = prevBlocks;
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
  });

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey && !hasHeaderCaseInsensitive(headers, 'authorization')) {
    headers['x-api-key'] = endpoint.apiKey;
  }
  const hasImages = messages.some(
    (m) =>
      (m.attachments ?? []).some((a) => a.mimeType.startsWith('image/') && Boolean(a.dataBase64))
      || (m.images ?? []).some((img) => img.mimeType.startsWith('image/')),
  );
  if (endpoint.headers?.['Editor-Version']) {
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
    mergeAnthropicBetaHeader(headers, 'prompt-caching-2025-04-14');
  }
  if (thinkingBudget > 0) {
    mergeAnthropicBetaHeader(headers, 'interleaved-thinking-2025-05-14');
  }

  const bodyObj: Record<string, unknown> = {
    model: modelName,
    max_tokens: maxTokens,
    stream: true,
    ...(systemBlocks ? { system: systemBlocks } : {}),
    messages: wireMessages,
    ...(toolPayload.length > 0 ? { tools: toolPayload } : {}),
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
      headers['x-goog-user-project'] = endpoint.vertexQuotaProjectId;
    }
    delete headers['x-api-key'];
    delete headers['anthropic-version'];
    bodyObj['anthropic_version'] = 'vertex-2023-10-16';
    delete bodyObj['model'];
  } else if (isBedrockAnthropic) {
    anthropicUrl = `${base}/model/${encodeSafePathSegment(modelName, 'Bedrock model ID')}/invoke-with-response-stream`;
    if (endpoint.apiKey && !endpoint.awsSigV4 && !hasHeaderCaseInsensitive(headers, 'authorization')) {
      headers['authorization'] = `Bearer ${endpoint.apiKey}`;
    }
    delete headers['x-api-key'];
    delete headers['anthropic-version'];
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
  }

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  const payloadStr = JSON.stringify(bodyObj);
  const buildAnthropicInit = (): RequestInit => {
    if (!endpoint.awsSigV4) {
      return { method: 'POST', redirect: 'error', headers, signal, body: payloadStr };
    }
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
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
      const resp = await fetchProviderOnce(
        fetchImpl,
        anthropicUrl,
        buildAnthropicInit,
        { label: anthropicLabel, secretValues: allSecrets },
      );

      let text = '';
      const thinkingBlocks: ThinkingBlockRecord[] = [];
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
      type ActiveAnthropicBlock =
        | { readonly kind: 'thinking'; thinking: string; signature: string }
        | { readonly kind: 'tool_use'; readonly id: string; readonly name: string; json: string };
      const activeBlocks = new Map<number, ActiveAnthropicBlock>();
      const finalizeBlock = (block: ActiveAnthropicBlock): void => {
        if (block.kind === 'thinking') {
          thinkingBlocks.push({
            thinking: block.thinking,
            ...(block.signature ? { signature: block.signature } : {}),
          });
        } else {
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          try {
            const parsed = JSON.parse(block.json || '{}') as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
            else malformedArgs = true;
          } catch {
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
        const inTok = finiteNumber(u['input_tokens']);
        const outTok = finiteNumber(u['output_tokens']);
        const cacheRead = finiteNumber(u['cache_read_input_tokens']);
        const cacheWrite = finiteNumber(u['cache_creation_input_tokens']);
        const cacheCreation = asRecord(u['cache_creation']);
        const cacheWriteLong = finiteNumber(cacheCreation?.['ephemeral_1h_input_tokens']);
        if (inTok !== undefined && (!isDelta || inTok > 0)) inputTokens = inTok;
        if (outTok !== undefined && (!isDelta || outTok > 0)) outputTokens = outTok;
        if (cacheRead !== undefined && (!isDelta || cacheRead > 0)) cacheReadTokens = cacheRead;
        if (cacheWrite !== undefined && (!isDelta || cacheWrite > 0)) cacheWriteTokens = cacheWrite;
        if (cacheWriteLong !== undefined && (!isDelta || cacheWriteLong > 0)) cacheWriteLongTokens = cacheWriteLong;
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
          const safeBody = redactLocalText(JSON.stringify(ev.error ?? ev) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(ev.error);
          const safeMsg = rawMsg !== undefined
            ? redactLocalText(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'unknown error');
          throw new ProviderHttpError(`Anthropic stream error (${errType}): ${safeMsg}`, {
            statusCode: status,
            errorCode: errType,
            body: safeBody,
          });
        }
        const idx = finiteNumber(ev.index) ?? 0;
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
          activeBlocks.set(idx, {
            kind: 'thinking',
            thinking: typeof blockRec['thinking'] === 'string' ? blockRec['thinking'] : '',
            signature: typeof blockRec['signature'] === 'string' ? blockRec['signature'] : '',
          });
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'redacted_thinking') {
          const redactedData = nonEmptyString(blockRec['data']);
          if (redactedData) {
            thinkingBlocks.push({ thinking: '', redacted: true, data: redactedData });
          }
        } else if (ev.type === 'content_block_start' && blockRec?.['type'] === 'tool_use') {
          activeBlocks.set(idx, {
            kind: 'tool_use',
            id: nonEmptyString(blockRec['id']) ?? randomUUID(),
            name: typeof blockRec['name'] === 'string' ? blockRec['name'] : '',
            json: '',
          });
        } else if (ev.type === 'content_block_delta' && deltaRec) {
          const deltaType = deltaRec['type'];
          if (deltaType === 'thinking_delta') {
            const thinkingChunk = nonEmptyString(deltaRec['thinking']);
            if (thinkingChunk) {
              let blk = activeBlocks.get(idx);
              if (!blk || blk.kind !== 'thinking') {
                blk = { kind: 'thinking', thinking: '', signature: '' };
                activeBlocks.set(idx, blk);
              }
              blk.thinking += thinkingChunk;
              emitThinkingDelta(thinkingChunk);
            }
          } else if (deltaType === 'signature_delta') {
            const sigChunk = nonEmptyString(deltaRec['signature']);
            if (sigChunk) {
              let blk = activeBlocks.get(idx);
              if (!blk || blk.kind !== 'thinking') {
                blk = { kind: 'thinking', thinking: '', signature: '' };
                activeBlocks.set(idx, blk);
              }
              blk.signature += sigChunk;
            }
          } else if (deltaType === 'text_delta') {
            const textChunk = nonEmptyString(deltaRec['text']);
            if (textChunk) {
              text += textChunk;
              emitDelta(textChunk);
            }
          } else if (deltaType === 'input_json_delta') {
            const jsonChunk = nonEmptyString(deltaRec['partial_json']);
            if (jsonChunk) {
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
        await readSseLines(classified.stream, handleAnthropicEvent);
        if (!sawMessageStop && finishReason === undefined) {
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
        const rawJson = await readBoundedJsonStrict(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'Anthropic response');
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
          const safeBody = redactLocalText(JSON.stringify(json.error ?? json) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined
            ? redactLocalText(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'unknown error');
          throw new ProviderHttpError(`Anthropic error: ${safeMsg}`, {
            statusCode: status,
            errorCode: errType,
            body: safeBody,
          });
        }
        finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : undefined;
        if (json.content !== undefined && json.content !== null && !Array.isArray(json.content)) {
          throw new ProviderHttpError(`${anthropicLabel} returned malformed content array`, { statusCode: 502 });
        }
        for (const rawBlock of Array.isArray(json.content) ? json.content : []) {
          const blockRec = asRecord(rawBlock);
          if (!blockRec) continue;
          const blockType = typeof blockRec['type'] === 'string' ? blockRec['type'] : '';
          if (blockType === 'thinking' && typeof blockRec['thinking'] === 'string' && blockRec['thinking']) {
            thinkingBlocks.push({
              thinking: blockRec['thinking'],
              ...(typeof blockRec['signature'] === 'string' && blockRec['signature'] ? { signature: blockRec['signature'] } : {}),
            });
            emitThinkingDelta(blockRec['thinking']);
          } else if (blockType === 'redacted_thinking' && typeof blockRec['data'] === 'string' && blockRec['data']) {
            thinkingBlocks.push({ thinking: '', redacted: true, data: blockRec['data'] });
          } else if (blockType === 'text' && typeof blockRec['text'] === 'string' && blockRec['text']) {
            text += blockRec['text'];
            emitDelta(blockRec['text']);
          } else if (blockType === 'tool_use' && typeof blockRec['name'] === 'string' && blockRec['name']) {
            const rawInput = blockRec['input'];
            const inputRec = rawInput === undefined ? {} : asRecord(rawInput);
            const malformedArgs = rawInput !== undefined && !inputRec;
            toolCalls.push({
              id: typeof blockRec['id'] === 'string' && blockRec['id'] ? blockRec['id'] : randomUUID(),
              name: blockRec['name'],
              args: inputRec ?? {},
              ...(malformedArgs ? { malformedArgs: true } : {}),
            });
          }
        }
        if (json.usage) applyAnthropicUsage(json.usage, false);
      }

      const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
      const costUsd = providerCostOrFallback(model, {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheWriteLongTokens,
      });
      return {
        text,
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
        toolCalls,
        ...(finishReason ? { finishReason } : {}),
        usage: {
          inputTokens: totalInputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          cacheWriteLongTokens,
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
        { label: 'OpenAI Responses', secretValues: allSecrets },
      );

      let text = '';
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
      const fnAccum = new Map<string, { id: string; name: string; args: string }>();
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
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
            const safeBody = redactLocalText(JSON.stringify(rawErr ?? ev) ?? 'error', allSecrets);
            const rawMsg = nonEmptyString(errRec?.['message'])
              ?? nonEmptyString(rawErr)
              ?? nonEmptyString(ev.message);
            const safeMsg = rawMsg !== undefined
              ? redactLocalText(rawMsg, allSecrets)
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
          if (ev.type === 'response.output_text.delta' && deltaStr) {
            text += deltaStr;
            emitDelta(deltaStr);
          } else if (ev.type === 'response.output_text.done' && text.length === 0 && typeof ev.text === 'string' && ev.text) {
            text += ev.text;
            emitDelta(ev.text);
          } else if ((ev.type === 'response.reasoning_summary_text.delta' || ev.type === 'response.reasoning_text.delta') && deltaStr) {
            emitThinkingDelta(deltaStr);
          } else if (ev.type === 'response.output_item.added' && itemRec?.['type'] === 'function_call') {
            const itemId = nonEmptyString(itemRec['id']);
            const callId = nonEmptyString(itemRec['call_id']);
            const key = itemId ?? callId ?? randomUUID();
            fnAccum.set(key, {
              id: callId ?? key,
              name: typeof itemRec['name'] === 'string' ? itemRec['name'] : '',
              args: typeof itemRec['arguments'] === 'string' ? itemRec['arguments'] : '',
            });
          } else if (ev.type === 'response.function_call_arguments.delta' && itemIdStr && deltaStr) {
            const acc = fnAccum.get(itemIdStr);
            if (acc) acc.args += deltaStr;
          } else if (ev.type === 'response.function_call_arguments.done' && itemIdStr && typeof ev.arguments === 'string') {
            const acc = fnAccum.get(itemIdStr);
            if (acc) acc.args = ev.arguments;
          } else if (ev.type === 'response.output_item.done' && itemRec?.['type'] === 'function_call') {
            const itemId = nonEmptyString(itemRec['id']);
            const callId = nonEmptyString(itemRec['call_id']);
            let targetKey: string | undefined;
            if (itemId && fnAccum.has(itemId)) {
              targetKey = itemId;
            } else if (callId && fnAccum.has(callId)) {
              targetKey = callId;
            } else if (callId) {
              for (const [k, v] of fnAccum.entries()) {
                if (v.id === callId) {
                  targetKey = k;
                  break;
                }
              }
            }
            const key = targetKey ?? itemId ?? callId ?? randomUUID();
            const existing = fnAccum.get(key);
            fnAccum.set(key, {
              id: callId ?? existing?.id ?? key,
              name: nonEmptyString(itemRec['name']) ?? existing?.name ?? '',
              args: typeof itemRec['arguments'] === 'string' && itemRec['arguments'].length > 0 ? itemRec['arguments'] : (existing?.args ?? ''),
            });
          } else if (ev.type === 'response.completed' || ev.type === 'response.done' || ev.type === 'response.incomplete') {
            sawTerminalResponse = true;
            const respRec = asRecord(ev.response);
            if (respRec) {
              if (text.length === 0) {
                const directOut = nonEmptyString(respRec['output_text']);
                if (directOut) {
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
                          text += partText;
                          emitDelta(partText);
                        }
                      }
                    }
                  }
                }
              }
              const usageRec = asRecord(respRec['usage']);
              if (usageRec) {
                const inTok = finiteNumber(usageRec['input_tokens']);
                const outTok = finiteNumber(usageRec['output_tokens']);
                const inDetailsRec = asRecord(usageRec['input_tokens_details']);
                const cachedTok = finiteNumber(inDetailsRec?.['cached_tokens']);
                if (inTok !== undefined) inputTokens = inTok;
                if (outTok !== undefined) outputTokens = outTok;
                if (cachedTok !== undefined) cacheReadTokens = cachedTok;
              }
              if (ev.type === 'response.incomplete' || respRec['status'] === 'incomplete') {
                const incRec = asRecord(respRec['incomplete_details']);
                finishReason = incRec?.['reason'] === 'max_output_tokens' ? 'max_tokens' : 'length';
              }
            }
          }
        });
        if (!sawTerminalResponse) {
          throw new ProviderHttpError('OpenAI Responses stream ended without a terminal response', { statusCode: 502 });
        }
        for (const acc of fnAccum.values()) {
          let args: Record<string, unknown> = {};
          let malformedArgs = false;
          try {
            const parsed = JSON.parse(acc.args || '{}') as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
            else malformedArgs = true;
          } catch {
            malformedArgs = true;
          }
          if (acc.name) toolCalls.push({ id: acc.id, name: acc.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) });
        }
      } else {
        const rawJson = await readBoundedJsonStrict(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'OpenAI Responses response');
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
          const safeBody = redactLocalText(JSON.stringify(json.error ?? json) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(json.error);
          const safeMsg = rawMsg !== undefined
            ? redactLocalText(rawMsg, allSecrets)
            : (errRec?.['message'] !== undefined ? safeBody : 'failed');
          throw new ProviderHttpError(`OpenAI Responses error: ${safeMsg}`, {
            statusCode: status,
            errorCode: code,
            body: safeBody,
          });
        }
        if (json.status === 'incomplete') {
          const incRec = asRecord(json.incomplete_details);
          finishReason = incRec?.['reason'] === 'max_output_tokens' ? 'max_tokens' : 'length';
        }
        if (typeof json.output_text === 'string' && json.output_text) {
          text = json.output_text;
          emitDelta(text);
        }
        if (json.output !== undefined && json.output !== null && !Array.isArray(json.output)) {
          throw new ProviderHttpError('OpenAI Responses returned malformed output array', { statusCode: 502 });
        }
        const hasOutputText = typeof json.output_text === 'string' && json.output_text.length > 0;
        for (const rawItem of Array.isArray(json.output) ? json.output : []) {
          const itemRec = asRecord(rawItem);
          if (!itemRec) continue;
          const itemType = typeof itemRec['type'] === 'string' ? itemRec['type'] : '';
          if (itemType === 'function_call' && typeof itemRec['name'] === 'string' && itemRec['name']) {
            let args: Record<string, unknown> = {};
            let malformedArgs = false;
            const rawArgs = itemRec['arguments'];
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
        inputTokens = finiteNumber(usageRec?.['input_tokens']) ?? 0;
        outputTokens = finiteNumber(usageRec?.['output_tokens']) ?? 0;
        cacheReadTokens = finiteNumber(inDetailsRec?.['cached_tokens']) ?? 0;
      }

      const freshInput = Math.max(0, inputTokens - cacheReadTokens);
      const costUsd = providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens });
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

/** Exchange a GitHub OAuth token for a short-lived GitHub Copilot API session token and dynamic endpoint host. */
export async function exchangeCopilotToken(
  githubToken: string,
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly token: string; readonly expiresAt: number; readonly apiBaseUrl?: string | undefined }> {
  const manager = new GitHubCopilotSessionManager({
    fetchImpl,
    ...(options?.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
  });
  const session = await manager.resolveSession(githubToken, options?.signal);
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    apiBaseUrl: session.apiBaseUrl,
  };
}

/** Poll an RFC 8628 OAuth 2.0 Device Authorization token endpoint once (returns pending, slow_down, or accessToken). */
export async function pollDeviceCodeOAuth(
  input: { readonly tokenUrl: string; readonly clientId: string; readonly deviceCode: string; readonly dnsLookupFn?: DnsLookupFn | undefined },
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<
  | { readonly status: 'authorized'; readonly accessToken: string; readonly tokenType?: string | undefined; readonly scope?: string | undefined }
  | { readonly status: 'pending' | 'slow_down' | 'expired' | 'denied'; readonly error?: string | undefined }
> {
  const dnsLookupFn = options?.dnsLookupFn ?? input.dnsLookupFn;
  const parsedTokenUrl = await assertSafePublicHttpUrlResolved(input.tokenUrl.trim(), dnsLookupFn);
  if (parsedTokenUrl.protocol !== 'https:') {
    throw new Error('OAuth tokenUrl must use https://');
  }
  const timeoutSignal = AbortSignal.timeout(15_000);
  const reqSignal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const resp = await fetchImpl(parsedTokenUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: input.clientId,
      device_code: input.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString(),
    signal: reqSignal,
  });
  if (!resp.ok && resp.status !== 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  let rawData: unknown;
  try {
    rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'OAuth token poll');
  } catch {
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('OAuth token poll returned a non-object JSON response', { statusCode: 502 });
  }
  if (resp.ok) {
    if (data['access_token'] !== undefined && typeof data['access_token'] !== 'string') {
      throw new ProviderHttpError('OAuth token poll returned a non-string access_token', { statusCode: 502 });
    }
    const accessToken = typeof data['access_token'] === 'string' ? data['access_token'] : '';
    const tokenType = typeof data['token_type'] === 'string' && data['token_type'] ? data['token_type'] : undefined;
    const scope = typeof data['scope'] === 'string' && data['scope'] ? data['scope'] : undefined;
    if (accessToken) {
      return {
        status: 'authorized',
        accessToken,
        ...(tokenType ? { tokenType } : {}),
        ...(scope ? { scope } : {}),
      };
    }
  } else if (typeof data['error'] !== 'string') {
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  const errorCode = typeof data['error'] === 'string' ? data['error'] : undefined;
  const errorDesc = typeof data['error_description'] === 'string' && data['error_description'] ? data['error_description'] : undefined;
  if (errorCode === 'authorization_pending') return { status: 'pending' };
  if (errorCode === 'slow_down') return { status: 'slow_down' };
  if (errorCode === 'expired_token') return { status: 'expired', error: errorDesc ?? 'Device code expired' };
  return { status: 'denied', error: errorDesc ?? errorCode ?? 'Authorization denied' };
}

/** Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub / OpenAI device auth). */
export async function startDeviceCodeOAuth(
  input: { readonly deviceAuthUrl: string; readonly clientId: string; readonly scope?: string | undefined; readonly dnsLookupFn?: DnsLookupFn | undefined },
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly deviceCode: string; readonly userCode: string; readonly verificationUri: string; readonly intervalSec: number; readonly expiresInSec: number }> {
  const dnsLookupFn = options?.dnsLookupFn ?? input.dnsLookupFn;
  const parsedAuthUrl = await assertSafePublicHttpUrlResolved(input.deviceAuthUrl.trim(), dnsLookupFn);
  if (parsedAuthUrl.protocol !== 'https:') {
    throw new Error('OAuth deviceAuthUrl must use https://');
  }
  const timeoutSignal = AbortSignal.timeout(15_000);
  const reqSignal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const resp = await fetchImpl(parsedAuthUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: input.clientId, ...(input.scope ? { scope: input.scope } : {}) }).toString(),
    signal: reqSignal,
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OAuth device code request failed: HTTP ${resp.status}`);
  }
  const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'OAuth device code');
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('OAuth device code returned a non-object JSON response', { statusCode: 502 });
  }
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string' ? data['verification_uri'] : '';
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('OAuth device code response missing required fields');
  }
  const parsedVerify = await assertSafePublicHttpUrlResolved(verificationUri, dnsLookupFn);
  if (parsedVerify.protocol !== 'https:') {
    throw new Error('OAuth verification_uri must use https://');
  }
  const rawInterval = data['interval'];
  const rawExpiresIn = data['expires_in'];
  return {
    deviceCode,
    userCode,
    verificationUri: parsedVerify.toString(),
    intervalSec: typeof rawInterval === 'number' && Number.isFinite(rawInterval) ? rawInterval : 5,
    expiresInSec: typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) ? rawExpiresIn : 900,
  };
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

async function callGemini(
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
  const modelId = stripProviderPrefix(model, customProviderIds);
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
          response: { content: m.content },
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
  if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey;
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
          { label: 'Gemini', secretValues: allSecrets },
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
            { label: 'Gemini', secretValues: allSecrets },
          );
        } else {
          throw err;
        }
      }

      let text = '';
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined; thoughtSignature?: string | undefined }> = [];
      let inputTokens = 0;
      let outputTokens = 0;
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
          const safeBody = redactLocalText(JSON.stringify(rawErr) ?? 'error', allSecrets);
          const rawMsg = nonEmptyString(errRec?.['message']) ?? nonEmptyString(rawErr) ?? errStatus;
          const safeMsg = rawMsg !== undefined
            ? redactLocalText(rawMsg, allSecrets)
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
          const safeBody = redactLocalText(JSON.stringify(promptFeedback), allSecrets);
          const safeMsg = redactLocalText(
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
              if (partRec['thought'] === true) {
                emitThinkingDelta(partRec['text']);
              } else {
                text += partRec['text'];
                emitDelta(partRec['text']);
              }
            }
            const fcRec = asRecord(partRec['functionCall']);
            if (typeof fcRec?.['name'] === 'string' && fcRec['name']) {
              const rawFcArgs = fcRec['args'];
              const fcArgsRec = rawFcArgs === undefined ? {} : asRecord(rawFcArgs);
              const malformedArgs = rawFcArgs !== undefined && !fcArgsRec;
              toolCalls.push({
                id: randomUUID(),
                name: fcRec['name'],
                args: fcArgsRec ?? {},
                ...(malformedArgs ? { malformedArgs: true } : {}),
                ...(typeof partRec['thoughtSignature'] === 'string' && partRec['thoughtSignature'].length > 0
                  ? { thoughtSignature: partRec['thoughtSignature'] }
                  : {}),
              });
            }
          }
        }
        const usageMetadata = asRecord(chunk['usageMetadata']);
        if (usageMetadata) {
          const promptTokens = finiteNumber(usageMetadata['promptTokenCount']);
          if (promptTokens !== undefined) {
            inputTokens = promptTokens;
          }
          const candTokens = finiteNumber(usageMetadata['candidatesTokenCount']);
          const thoughtTokens = finiteNumber(usageMetadata['thoughtsTokenCount']);
          if (candTokens !== undefined || thoughtTokens !== undefined) {
            outputTokens = (candTokens ?? 0) + (thoughtTokens ?? 0);
          }
          const cachedTokens = finiteNumber(usageMetadata['cachedContentTokenCount']);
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
        const rawJson = await readBoundedJsonStrict(classified.jsonResponse, MAX_NON_SSE_RESPONSE_BYTES, 'Gemini response');
        if (Array.isArray(rawJson)) {
          if (rawJson.length === 0) {
            throw new ProviderHttpError('Gemini returned an empty JSON array response', { statusCode: 502 });
          }
          for (const item of rawJson) {
            const itemRec = asRecord(item);
            if (!itemRec) {
              throw new ProviderHttpError('Gemini returned a non-object JSON chunk', { statusCode: 502 });
            }
            consumeChunk(itemRec, true);
          }
        } else {
          const jsonRec = asRecord(rawJson);
          if (!jsonRec) {
            throw new ProviderHttpError('Gemini returned a non-object JSON response', { statusCode: 502 });
          }
          consumeChunk(jsonRec, true);
        }
      }
      const freshInput = Math.max(0, inputTokens - cacheReadTokens);
      const costUsd = providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens });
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

  readonly providerHealth = new ProviderHealthTracker();
  readonly contextWindows: ContextWindowRegistry;
  readonly compactionSnapshots: CompactionSnapshotStore;
  readonly modelCatalog: ModelCatalogService;
  readonly cacheHits = new CacheHitTracker();
  readonly geminiCache = new GeminiExplicitCacheManager();
  private readonly vertexAuth: GoogleVertexAuthManager;
  private readonly codexAuth: OpenAiCodexAuthManager;
  private readonly copilotAuth: GitHubCopilotSessionManager;
  private readonly activeWarmers = new Set<PromptCacheWarmer>();

  constructor(private readonly options: NativeDriverOptions) {
    this.contextWindows = new ContextWindowRegistry({
      persistPath: options.contextWindowOverridesPath,
    });
    this.compactionSnapshots = new CompactionSnapshotStore({
      snapshotDir: options.compactionSnapshotDir,
    });
    this.modelCatalog = new ModelCatalogService({
      cacheDir: options.modelCatalogCacheDir,
      modelsDevUrl: options.modelsDevUrl,
      listProviders: () => this.listProviders(),
      discoverProviderModels: (pid) => this.discoverProviderModels(pid),
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    this.vertexAuth = new GoogleVertexAuthManager({
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    this.codexAuth = new OpenAiCodexAuthManager({
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
      onTokensUpdated: (bundle: CodexTokenBundle) => {
        this.options.secretWriter?.('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken);
        if (bundle.refreshToken) {
          this.options.secretWriter?.('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken);
        }
      },
    });
    this.copilotAuth = new GitHubCopilotSessionManager({
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
  }

  /** Dispose background timers (cache warmers, Gemini explicit cache state). */
  dispose(): void {
    for (const warmer of this.activeWarmers) {
      warmer.dispose();
    }
    this.activeWarmers.clear();
    this.geminiCache.clear();
  }

  /** Load optional user-defined custom providers from `~/.goodvibes/next/providers.json`. */
  private loadCustomProviders(): BuiltinProviderSpec[] {
    const path = this.options.customProvidersPath;
    if (!path || !existsSync(path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { providers?: unknown }).providers)
          ? (parsed as { providers: unknown[] }).providers
          : []);
      const out: BuiltinProviderSpec[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const id = typeof r['id'] === 'string' ? r['id'].trim().toLowerCase() : '';
        const baseUrl = typeof r['defaultBaseUrl'] === 'string' ? r['defaultBaseUrl'].trim() : typeof r['baseUrl'] === 'string' ? r['baseUrl'].trim() : '';
        if (!id || !baseUrl) continue;
        let safeBase: string;
        try {
          safeBase = assertSafeServiceBaseUrl(baseUrl, `Custom provider "${id}" baseUrl`);
        } catch {
          continue;
        }
        out.push({
          id,
          displayName: typeof r['displayName'] === 'string' ? r['displayName'] : id,
          protocol: r['protocol'] === 'anthropic' ? 'anthropic' : (r['protocol'] === 'gemini' || r['protocol'] === 'google') ? 'gemini' : 'openai',
          defaultBaseUrl: safeBase,
          apiKeyEnv: typeof r['apiKeyEnv'] === 'string' ? r['apiKeyEnv'] : undefined,
          defaultModels: Array.isArray(r['defaultModels']) ? r['defaultModels'].filter((m): m is string => typeof m === 'string') : [`${id}/default`],
          localOnly: r['localOnly'] === true,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Live `/models` discovery for OpenAI-compatible, Anthropic, and Google Gemini provider endpoints. */
  async discoverProviderModels(providerId: string): Promise<string[]> {
    const env = this.options.env ?? process.env;
    const spec = BUILTIN_PROVIDER_MAP.get(providerId.toLowerCase())
      ?? this.loadCustomProviders().find((p) => p.id === providerId.toLowerCase());
    if (!spec) return [];
    const rawBaseUrl = (spec.baseUrlEnv && Object.hasOwn(env, spec.baseUrlEnv) ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
    const apiKey = lookupCredential(spec.apiKeyEnv, env, this.options.secretResolver)
      ?? lookupCredential(spec.altApiKeyEnv, env, this.options.secretResolver);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      // Amazon Bedrock control-plane model & inference-profile discovery (SigV4 or Bearer)
      if (spec.id === 'amazon-bedrock' || spec.id === 'amazon-bedrock-mantle') {
        const region = env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1';
        const bearerToken = spec.id === 'amazon-bedrock-mantle'
          ? (lookupCredential('BEDROCK_MANTLE_API_KEY', env, this.options.secretResolver)
            ?? lookupCredential('AWS_BEARER_TOKEN_BEDROCK', env, this.options.secretResolver))
          : lookupCredential('AWS_BEARER_TOKEN_BEDROCK', env, this.options.secretResolver);
        const accessKeyId = lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver);
        const secretAccessKey = lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver);
        const sessionToken = lookupCredential('AWS_SESSION_TOKEN', env, this.options.secretResolver);
        if (bearerToken || (accessKeyId && secretAccessKey)) {
          const listed = await listBedrockModels({
            region,
            idPrefix: spec.id,
            bearerToken,
            awsCredentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
            fetchImpl,
            ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
          });
          if (listed.length > 0) return listed.map((m) => m.id);
        }
        return [...spec.defaultModels];
      }
      // Anthropic on Google Vertex live publisher model discovery via ADC/OAuth
      if (spec.id === 'anthropic-vertex') {
        const region = env['GOOGLE_CLOUD_LOCATION']?.trim() || env['CLOUD_ML_REGION']?.trim() || 'global';
        const token = await this.vertexAuth.getAccessToken(apiKey);
        const listed = await listVertexAnthropicModels({
          region,
          accessToken: token.accessToken,
          ...(token.quotaProjectId ? { quotaProjectId: token.quotaProjectId } : {}),
          baseUrlOverride: env['ANTHROPIC_VERTEX_BASE_URL'],
          fetchImpl,
          ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        });
        return listed.length > 0 ? listed : [...spec.defaultModels];
      }
      // GitHub Copilot session exchange + live /models discovery (derive GHE/proxy host before DNS check)
      if (spec.id === 'github-copilot') {
        if (!apiKey) return [...spec.defaultModels];
        const session = await this.copilotAuth.resolveSession(apiKey);
        const copilotBase = await assertSafeServiceBaseUrlResolved(session.apiBaseUrl, 'GitHub Copilot API baseUrl', {
          ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        });
        const resp = await fetchImpl(`${copilotBase.replace(/\/$/, '')}/models`, {
          redirect: 'error',
          headers: {
            accept: 'application/json',
            'Editor-Version': 'GoodVibes/4.0.0',
            'Editor-Plugin-Version': 'copilot-chat/0.26.0',
            authorization: `Bearer ${session.token}`,
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Provider models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['data']) ? dataRec['data'] : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          const caps = asRecord(m['capabilities']);
          if (typeof caps?.['type'] === 'string' && caps['type'] && caps['type'] !== 'chat') continue;
          if (m['model_picker_enabled'] === false) continue;
          const rawId = typeof m['id'] === 'string' ? m['id'].trim() : '';
          if (!rawId) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      if (spec.id === 'openai-codex' && !apiKey) return [...spec.defaultModels];
      const safeBase = await assertSafeServiceBaseUrlResolved(rawBaseUrl, `Provider "${spec.id}" baseUrl`, {
        ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
      if (spec.id === 'openai-codex') {
        if (!apiKey) return [...spec.defaultModels];
        const refreshToken = lookupCredential('OPENAI_CODEX_REFRESH_TOKEN', env, this.options.secretResolver);
        const fresh = await this.codexAuth.resolveFreshToken({
          accessToken: apiKey,
          ...(refreshToken ? { refreshToken } : {}),
        });
        const accountId = extractChatGptAccountId(fresh.accessToken);
        const resp = await fetchImpl(`${safeBase.replace(/\/$/, '')}/models?client_version=4.0.0`, {
          redirect: 'error',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${fresh.accessToken}`,
            originator: 'goodvibes',
            'OpenAI-Beta': 'responses=experimental',
            'User-Agent': 'goodvibes/4.0.0',
            ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'OpenAI Codex models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['models'])
          ? dataRec['models']
          : Array.isArray(dataRec?.['data'])
            ? dataRec['data']
            : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          if (m['visibility'] === 'hide' || m['visibility'] === 'hidden') continue;
          const rawId = typeof m['slug'] === 'string' && m['slug'].trim()
            ? m['slug'].trim()
            : typeof m['id'] === 'string'
              ? m['id'].trim()
              : '';
          if (!rawId) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      if (spec.protocol === 'anthropic') {
        const anthBase = safeBase.replace(/\/$/, '');
        const v1Base = /\/v1$/i.test(anthBase) ? anthBase : `${anthBase}/v1`;
        const resp = await fetchImpl(`${v1Base}/models`, {
          redirect: 'error',
          headers: {
            accept: 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Anthropic models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['data']) ? dataRec['data'] : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          const rawId = typeof m['id'] === 'string' ? m['id'].trim() : '';
          if (!rawId) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      if (spec.protocol === 'gemini') {
        const resp = await fetchImpl(`${safeBase.replace(/\/$/, '')}/models`, {
          redirect: 'error',
          headers: {
            accept: 'application/json',
            ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Gemini models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['models']) ? dataRec['models'] : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          const rawId = typeof m['name'] === 'string' ? m['name'].replace(/^models\//, '').trim() : '';
          if (!rawId || rawId.startsWith('embedding')) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      const discovered = await discoverOpenAiModels(safeBase, {
        apiKey,
        timeoutMs: 8_000,
        maxModels: 500,
        fetchImpl,
        ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
      const ids = discovered.map((id) => qualifyDiscoveredModelId(spec.id, id));
      return ids.length > 0 ? ids : [...spec.defaultModels];
    } catch {
      return [...spec.defaultModels];
    }
  }

  /** Return lowercased IDs of configured custom providers for prefix parsing. */
  private getCustomProviderIds(): ReadonlySet<string> {
    return new Set(this.loadCustomProviders().map((p) => p.id.toLowerCase()));
  }

  /** Resolve a live endpoint for `model`, transparently exchanging GitHub Copilot OAuth tokens when needed. */
  private async resolveLiveEndpoint(
    model: string,
    env: Readonly<Record<string, string | undefined>>,
    _fetchImpl: FetchLike,
    signal?: AbortSignal,
  ): Promise<{ readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined> {
    const customProviders = this.loadCustomProviders();
    const customProviderIds = new Set(customProviders.map((p) => p.id.toLowerCase()));
    const parsed = parseProviderModel(model, customProviderIds);
    const provider = parsed.provider;
    const customResolved = this.options.resolveEndpoint?.(model);
    const fromCustomResolver = customResolved !== undefined;
    let ep: NativeProviderEndpoint | undefined = customResolved;
    const custom = provider && !BUILTIN_PROVIDER_MAP.has(provider)
      ? customProviders.find((p) => p.id.toLowerCase() === provider)
      : undefined;
    if (!ep && custom) {
      const apiKey = lookupCredential(custom.apiKeyEnv, env, this.options.secretResolver) ?? (custom.localOnly ? 'local' : undefined);
      ep = {
        kind: custom.protocol === 'anthropic' ? 'anthropic' : custom.protocol === 'gemini' ? 'google' : 'openai',
        baseUrl: custom.defaultBaseUrl,
        apiKey,
      };
    }
    if (!ep) {
      ep = defaultResolveEndpoint(model, env, this.options.secretResolver);
    }

    // Derive region-specific Amazon Bedrock runtime base URL when not overridden via custom resolveEndpoint
    const isBedrock = provider === 'amazon-bedrock' || provider === 'amazon-bedrock-mantle';
    if (ep && !customResolved && isBedrock) {
      const isMantle = provider === 'amazon-bedrock-mantle';
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      const override = isMantle
        ? (env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim())
        : (env['BEDROCK_BASE_URL']?.trim() || env['AWS_BEDROCK_BASE_URL']?.trim());
      ep = { ...ep, baseUrl: resolveBedrockRuntimeBaseUrl(region, isMantle, override) };
    }
    const providerSpec = provider ? (BUILTIN_PROVIDER_MAP.get(provider) ?? custom) : undefined;
    const isSpecLocal = Boolean(providerSpec?.localOnly);
    const hasBedrockSigV4 = !customResolved && isBedrock && Boolean(
      lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver)
      && lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver),
    );
    // Defer DNS/SSRF base URL resolution when the provider derives its real regional/GHE host below
    // (every anthropic-vertex and authenticated github-copilot branch unconditionally validates its derived URL).
    const deferBaseUrlValidation = !customResolved && (
      provider === 'anthropic-vertex'
      || (provider === 'github-copilot' && Boolean(ep?.apiKey))
    );
    if (ep && !deferBaseUrlValidation) {
      const willConnect = Boolean(ep.apiKey)
        || Boolean(ep.awsSigV4)
        || hasBedrockSigV4
        || fromCustomResolver
        || isSpecLocal
        || ep.kind === 'ollama';
      const safeBase = willConnect
        ? await assertSafeServiceBaseUrlResolved(ep.baseUrl, `Provider endpoint for "${model}"`, {
            ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
          })
        : assertSafeServiceBaseUrl(ep.baseUrl, `Provider endpoint for "${model}"`);
      ep = { ...ep, baseUrl: safeBase };
    }

    // Amazon Bedrock AWS SigV4 fallback when AWS_BEARER_TOKEN_BEDROCK is absent and no custom resolveEndpoint was provided
    if (ep && !customResolved && isBedrock && !ep.apiKey && !ep.awsSigV4) {
      const isMantle = provider === 'amazon-bedrock-mantle';
      const accessKeyId = lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver);
      const secretAccessKey = lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver);
      const sessionToken = lookupCredential('AWS_SESSION_TOKEN', env, this.options.secretResolver);
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      if (accessKeyId && secretAccessKey) {
        return {
          ep: {
            ...ep,
            apiKey: 'sigv4',
            awsSigV4: {
              accessKeyId,
              secretAccessKey,
              sessionToken,
              region,
              service: isMantle ? 'bedrock-mantle' : 'bedrock',
            },
          },
          fromCustomResolver: false,
        };
      }
    }

    // Anthropic on Google Vertex: resolve OAuth access token from ADC (authorized_user / service_account)
    if (ep && !customResolved && provider === 'anthropic-vertex') {
      const region = assertValidCloudRegion(
        ep.vertexRegion ?? (env['GOOGLE_CLOUD_LOCATION']?.trim() || env['CLOUD_ML_REGION']?.trim() || 'global'),
        'Vertex region',
      );
      const rawVertexBase = resolveVertexBaseUrl(region, env['ANTHROPIC_VERTEX_BASE_URL']);
      const hasAdcConfig = Boolean(env['GOOGLE_APPLICATION_CREDENTIALS']?.trim())
        || existsSync(resolveWellKnownAdcPath(env));
      if (!ep.apiKey && !hasAdcConfig) {
        const syntaxSafeBase = assertSafeServiceBaseUrl(rawVertexBase, 'Vertex AI base URL');
        return { ep: { ...ep, baseUrl: syntaxSafeBase, vertexRegion: region }, fromCustomResolver: false };
      }
      const vertexBase = await assertSafeServiceBaseUrlResolved(
        rawVertexBase,
        'Vertex AI base URL',
        { ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}) },
      );
      const token = await this.vertexAuth.getAccessToken(ep.apiKey, signal);
      const projectId = ep.vertexProjectId ?? token.projectId ?? resolveVertexProjectId(env);
      const quotaProjectId = ep.vertexQuotaProjectId ?? token.quotaProjectId;
      return {
        ep: {
          ...ep,
          baseUrl: vertexBase,
          apiKey: token.accessToken,
          ...(projectId ? { vertexProjectId: projectId } : {}),
          ...(quotaProjectId ? { vertexQuotaProjectId: quotaProjectId } : {}),
          vertexRegion: region,
        },
        fromCustomResolver: false,
      };
    }

    // OpenAI ChatGPT / Codex OAuth subscription silent refresh + JWT chatgpt-account-id header
    if (ep && !customResolved && provider === 'openai-codex' && ep.apiKey) {
      const refreshToken = lookupCredential('OPENAI_CODEX_REFRESH_TOKEN', env, this.options.secretResolver);
      const fresh = await this.codexAuth.resolveFreshToken(
        {
          accessToken: ep.apiKey,
          ...(refreshToken ? { refreshToken } : {}),
        },
        signal,
      );
      const accountId = extractChatGptAccountId(fresh.accessToken);
      return {
        ep: {
          ...ep,
          apiKey: fresh.accessToken,
          headers: {
            ...ep.headers,
            originator: 'goodvibes',
            'OpenAI-Beta': 'responses=experimental',
            'User-Agent': 'goodvibes/4.0.0',
            ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
          },
        },
        fromCustomResolver: false,
      };
    }

    // GitHub Copilot multi-domain session exchange + proxy-ep allowlist + 403/404 direct fallback
    if (ep && !customResolved && provider === 'github-copilot' && ep.apiKey) {
      const session = await this.copilotAuth.resolveSession(ep.apiKey, signal);
      const dynamicBase = await assertSafeServiceBaseUrlResolved(session.apiBaseUrl, 'GitHub Copilot API baseUrl', {
        ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
      const isCopilotClaude = /^claude-/i.test(parsed.bareModel);
      return {
        ep: {
          ...ep,
          kind: isCopilotClaude ? 'anthropic' : ep.kind,
          baseUrl: dynamicBase,
          apiKey: session.token,
          headers: {
            ...ep.headers,
            'Editor-Version': 'GoodVibes/4.0.0',
            'Editor-Plugin-Version': 'copilot-chat/0.26.0',
            'Openai-Intent': 'conversation-edits',
            'X-Initiator': 'user',
            ...(isCopilotClaude ? { authorization: `Bearer ${session.token}` } : {}),
          },
        },
        fromCustomResolver: false,
      };
    }
    return ep ? { ep, fromCustomResolver } : undefined;
  }

  /** Return all built-in + custom providers with live configured status (secret store + env + cloud ADC/SigV4). */
  listProviders(): Array<BuiltinProviderSpec & { readonly configured: boolean }> {
    const env = this.options.env ?? process.env;
    const hasAwsSigV4 = Boolean(
      lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver)
      && lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver),
    );
    const hasGoogleAdc = Boolean(
      (env['GOOGLE_APPLICATION_CREDENTIALS']?.trim() && existsSync(env['GOOGLE_APPLICATION_CREDENTIALS'].trim()))
      || existsSync(resolveWellKnownAdcPath(env)),
    );
    const formatProvider = (p: BuiltinProviderSpec, isCustom: boolean): BuiltinProviderSpec & { readonly configured: boolean } => {
      const hasKey = Boolean(
        lookupCredential(p.apiKeyEnv, env, this.options.secretResolver)
        || lookupCredential(p.altApiKeyEnv, env, this.options.secretResolver)
        || (p.localOnly && (isCustom || Boolean(p.baseUrlEnv && Object.hasOwn(env, p.baseUrlEnv) && env[p.baseUrlEnv])))
        || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && hasAwsSigV4)
        || (p.id === 'anthropic-vertex' && hasGoogleAdc),
      );
      return { ...p, configured: hasKey };
    };
    return [
      ...BUILTIN_PROVIDERS.map((p) => formatProvider(p, false)),
      ...this.loadCustomProviders().map((p) => formatProvider(p, true)),
    ];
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

  async startSession(sessionOpts: DriverSessionOptions): Promise<NativeDriverSession> {
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const maxRounds = this.options.maxToolRounds ?? 24;
    const maxParallelToolCalls = Math.max(1, this.options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS);
    const explicitMaxChars = this.options.maxContextChars;
    const retryOpts = {
      maxRetries: this.options.maxRetries ?? 2,
      baseDelayMs: this.options.retryBaseDelayMs ?? 250,
    };
    let activeModel = sessionOpts.model ?? 'openai/gpt-4.1';
    let currentResolvedModel = activeModel;
    let reasoningEffort = sessionOpts.reasoningEffort;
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
    let closed = false;
    let turnInFlight = false;
    const errorBreaker = new ConsecutiveErrorBreaker();
    const sessionCacheHits = new CacheHitTracker();
    let sessionSpendUsd = 0;
    const compactionManager = new CompactionManager({
      sessionId: sessionOpts.sessionId,
      contextWindow: () => this.contextWindows.resolve(currentResolvedModel).tokens,
      snapshotStore: this.compactionSnapshots,
    });
    const cumulativeTracked = extractCumulativeTrackedFiles(history as readonly CompactableMessage[]);
    const trackedReadFiles = new Set<string>(cumulativeTracked.read);
    const trackedModifiedFiles = new Set<string>(cumulativeTracked.modified);

    let lastWarmEndpoint: { ep: NativeProviderEndpoint; model: string } | null = null;
    const cacheWarmer = this.options.promptCacheWarming?.enabled
      ? new PromptCacheWarmer({
          settings: this.options.promptCacheWarming,
          shouldWarm: () => {
            if (closed || turnInFlight || currentAbort !== null) return 'in-flight';
            if (reasoningEffort && reasoningEffort !== 'none') return 'unreplayable-thinking';
            if (!lastWarmEndpoint || lastWarmEndpoint.ep.kind !== 'anthropic' || !history.some((m) => m.role !== 'system')) return 'skipped';
            const tailMsg = history[history.length - 1];
            if (tailMsg?.role === 'assistant' && tailMsg.toolCalls && tailMsg.toolCalls.length > 0) return 'skipped';
            return null;
          },
          getCacheableTokens: () => estimateConversationTokens(history as readonly CompactableMessage[]),
          getEstimatedPingCostUsd: () => {
            if (!lastWarmEndpoint) return 0;
            const tokens = estimateConversationTokens(history as readonly CompactableMessage[]);
            return computeUsageCostUsd(lastWarmEndpoint.model, { inputTokens: 0, outputTokens: 1, cacheReadTokens: tokens }) ?? 0;
          },
          getEstimatedSavingsUsd: () => {
            if (!lastWarmEndpoint) return 0;
            const tokens = estimateConversationTokens(history as readonly CompactableMessage[]);
            const writeCost = computeUsageCostUsd(lastWarmEndpoint.model, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: tokens }) ?? 0;
            const readCost = computeUsageCostUsd(lastWarmEndpoint.model, { inputTokens: 0, outputTokens: 0, cacheReadTokens: tokens }) ?? 0;
            return Math.max(0, writeCost - readCost);
          },
          getSessionSpendUsd: () => sessionSpendUsd,
          budgetAlertUsd: this.options.promptCacheWarmingBudgetAlertUsd,
          ping: async (warmSignal) => {
            const initial = lastWarmEndpoint;
            if (!initial) return { cacheHit: false };
            const mdl = initial.model;
            // Re-resolve endpoint live so short-lived Vertex/Copilot tokens stay fresh during idle warming
            const freshEp = (await this.resolveLiveEndpoint(mdl, env, fetchImpl, warmSignal).catch(() => undefined))?.ep;
            if (warmSignal.aborted || closed || turnInFlight || currentAbort !== null || lastWarmEndpoint !== initial) {
              return { cacheHit: false };
            }
            const ep = freshEp ?? initial.ep;
            if (ep.kind !== 'anthropic') return { cacheHit: false };
            if (freshEp) lastWarmEndpoint = { ep: freshEp, model: mdl };
            const tailMsg = history[history.length - 1];
            const warmMessages: ConversationMessage[] = tailMsg?.role === 'assistant'
              ? [...history, { role: 'user', content: '[cache-keepalive]' }]
              : [...history];
            try {
              const warmRes = await callAnthropic(
                ep,
                mdl,
                warmMessages,
                this.options.tools.list(),
                { onDelta: () => {} },
                warmSignal,
                fetchImpl,
                undefined,
                { maxRetries: 0, baseDelayMs: 50 },
                {
                  config: this.options.cacheConfig,
                  providerId: parseProviderModel(mdl, this.getCustomProviderIds()).provider ?? ep.kind,
                  maxTokensOverride: 1,
                  customProviderIds: this.getCustomProviderIds(),
                },
                this.options.secretValuesProvider?.(),
              );
              if (warmRes.usage?.costUsd !== undefined) {
                sessionSpendUsd += warmRes.usage.costUsd;
              }
              return { cacheHit: (warmRes.usage?.cacheReadTokens ?? 0) > 0 };
            } catch {
              return { cacheHit: false };
            }
          },
        })
      : undefined;
    if (cacheWarmer) this.activeWarmers.add(cacheWarmer);

    const session: NativeDriverSession = {
      driverId: 'native',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (errorBreaker.consecutiveErrors >= CONSECUTIVE_ERROR_BREAK) {
          throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        turnInFlight = true;
        const localAbort = new AbortController();
        currentAbort = localAbort;
        const onOuterAbort = (): void => localAbort.abort();
        if (signal.aborted) {
          localAbort.abort();
        } else {
          signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        try {
        cacheWarmer?.pause();

        let userTurnBookmark = history.length;
        const isCompactionHandoff = (content: string): boolean =>
          content.startsWith(COMPACTION_HANDOFF_HEADER) || content.startsWith('Earlier conversation summary');
        const resolvePostCompactionTurnBookmark = (): number => {
          const promptPrefix = prompt.slice(0, Math.min(24, prompt.length));
          for (let i = history.length - 1; i >= 0; i -= 1) {
            const m = history[i]!;
            if (m.role !== 'user' || isCompactionHandoff(m.content)) continue;
            if (
              m.content === prompt
              || (promptPrefix.length > 0 && m.content.startsWith(promptPrefix))
              || (prompt === '' && m.content === '[media omitted]')
            ) {
              return i;
            }
          }
          return -1;
        };
        const resetBookmarksAfterCompaction = (): void => {
          turnBookmarks.length = 0;
          userTurnBookmark = resolvePostCompactionTurnBookmark();
          if (userTurnBookmark >= 0 && history[userTurnBookmark]?.role === 'user') {
            turnBookmarks.push(userTurnBookmark);
          }
        };
        turnBookmarks.push(userTurnBookmark);
        history.push({
          role: 'user',
          content: prompt,
          ...(callbacks.attachments && callbacks.attachments.length > 0 ? { attachments: callbacks.attachments } : {}),
        });
        let assistantCommitted = false;
        const rollbackPendingUserTurn = (): void => {
          if (
            !assistantCommitted
            && userTurnBookmark >= 0
            && turnBookmarks.length > 0
            && turnBookmarks[turnBookmarks.length - 1] === userTurnBookmark
          ) {
            history.splice(userTurnBookmark);
            turnBookmarks.pop();
          }
        };

        const dynamicFallbacks = typeof this.options.fallbackModels === 'function'
          ? this.options.fallbackModels()
          : (this.options.fallbackModels ?? []);
        const expandCandidate = (modelRef: string): string[] => {
          if (modelRef.trim().toLowerCase().startsWith('multi/')) {
            const backends = this.modelCatalog.resolveSyntheticBackends(modelRef);
            if (backends.length > 0) return backends;
          }
          return [modelRef];
        };
        const candidateModels = Array.from(
          new Set([
            ...expandCandidate(activeModel),
            ...dynamicFallbacks.flatMap((m) => expandCandidate(m)),
          ]),
        );
        let resolvedModel = activeModel;
        let endpoint: NativeProviderEndpoint | undefined;
        let firstUnhealthyReady: { ep: NativeProviderEndpoint; model: string } | undefined;
        let firstUnauthenticated: { ep: NativeProviderEndpoint; model: string; spec?: BuiltinProviderSpec | undefined } | undefined;
        let firstEndpointError: unknown;
        for (const cand of candidateModels) {
          let resolved: { readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined;
          try {
            resolved = await this.resolveLiveEndpoint(cand, env, fetchImpl, localAbort.signal);
          } catch (epErr) {
            if (!firstEndpointError) firstEndpointError = epErr;
            if (localAbort.signal.aborted) {
              firstEndpointError = epErr;
              break;
            }
            continue;
          }
          if (!resolved) continue;
          const { ep, fromCustomResolver } = resolved;
          const candCustomProviders = this.loadCustomProviders();
          const candCustomIds = new Set(candCustomProviders.map((p) => p.id.toLowerCase()));
          const candPrefix = parseProviderModel(cand, candCustomIds).provider ?? '';
          const spec = BUILTIN_PROVIDER_MAP.get(candPrefix) ?? candCustomProviders.find((p) => p.id.toLowerCase() === candPrefix);
          const isReady = Boolean(ep.apiKey) || Boolean(ep.awsSigV4) || fromCustomResolver || Boolean(spec?.localOnly) || ep.kind === 'ollama';
          if (isReady) {
            const provKey = normalizeHealthProviderKey(candPrefix || ep.kind);
            const heldUnhealthy = this.providerHealth.getProviderStatus(provKey) !== undefined;
            if (!heldUnhealthy) {
              endpoint = ep;
              resolvedModel = cand;
              break;
            }
            if (!firstUnhealthyReady) firstUnhealthyReady = { ep, model: cand };
            continue;
          }
          if (!firstUnauthenticated) firstUnauthenticated = { ep, model: cand, spec };
        }
        if (!endpoint && localAbort.signal.aborted && firstEndpointError instanceof Error) {
          rollbackPendingUserTurn();
          throw firstEndpointError;
        }
        if (!endpoint && firstUnhealthyReady) {
          endpoint = firstUnhealthyReady.ep;
          resolvedModel = firstUnhealthyReady.model;
        }
        if (!endpoint && firstUnauthenticated) {
          rollbackPendingUserTurn();
          const kindDefaultEnv = firstUnauthenticated.ep.kind === 'anthropic'
            ? 'ANTHROPIC_API_KEY'
            : firstUnauthenticated.ep.kind === 'google'
              ? 'GEMINI_API_KEY'
              : 'OPENAI_API_KEY';
          const missingKey = firstUnauthenticated.spec?.apiKeyEnv ?? kindDefaultEnv;
          const providerName = firstUnauthenticated.spec?.displayName ?? firstUnauthenticated.ep.kind;
          throw new Error(
            `${providerName} credentials not configured for "${firstUnauthenticated.model}". Set ${missingKey} via Settings → Providers or \`goodvibes secrets set ${missingKey} <value>\` (or switch to a local ollama/* model or an authenticated CLI harness).`,
          );
        }
        if (!endpoint) {
          rollbackPendingUserTurn();
          if (firstEndpointError instanceof Error) throw firstEndpointError;
          throw new Error(`No provider endpoint configured for model "${activeModel}"`);
        }
        currentResolvedModel = resolvedModel;
        lastWarmEndpoint = { ep: endpoint, model: resolvedModel };

        let totalInput = 0;
        let totalOutput = 0;
        let totalCacheRead = 0;
        let totalCostUsd = 0;
        let hasKnownCost = false;
        let fullText = '';
        let turnReactiveCompactionCount = 0;
        let completionRepairsUsed = 0;
        let pendingRepairContext: string | undefined;
        let needsSemanticRepairSeparator = false;
        let toolsExecutedThisTurn = false;
        const failedModelsThisTurn = new Set<string>();
        const toolErrorBreaker = new ConsecutiveErrorBreaker();

        const providerIdFor = (mdl: string, ep: NativeProviderEndpoint): string =>
          normalizeHealthProviderKey(parseProviderModel(mdl, this.getCustomProviderIds()).provider ?? ep.kind);

        const resolveJudgmentPort = (): JudgmentPort | undefined =>
          typeof this.options.judgmentPort === 'function' ? this.options.judgmentPort() : this.options.judgmentPort;

        const invokeWithEndpoint = async (
          ep: NativeProviderEndpoint,
          mdl: string,
          msgs: readonly ConversationMessage[],
          toolList: readonly CoreToolDefinition[],
          cbs: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
          extra?: {
            readonly noCacheWrite?: boolean | undefined;
            readonly canRetry?: (() => boolean) | undefined;
            readonly signal?: AbortSignal | undefined;
          },
        ): Promise<ParsedLlmResponse> => {
          const customProviderIds = this.getCustomProviderIds();
          const provId = parseProviderModel(mdl, customProviderIds).provider ?? ep.kind;
          const extraSecrets = this.options.secretValuesProvider?.();
          const effectiveRetryOpts = extra?.canRetry ? { ...retryOpts, canRetry: extra.canRetry } : retryOpts;
          const callSignal = extra?.signal ?? localAbort.signal;
          const epWithSession: NativeProviderEndpoint = ep.kind === 'openai-responses'
            ? { ...ep, headers: { ...(ep.headers ?? {}), session_id: sessionOpts.sessionId } }
            : ep;
          if (epWithSession.kind === 'anthropic') {
            return callAnthropic(
              epWithSession,
              mdl,
              msgs,
              toolList,
              cbs,
              callSignal,
              fetchImpl,
              reasoningEffort,
              effectiveRetryOpts,
              {
                config: this.options.cacheConfig,
                recentCacheHitRate: sessionCacheHits.getMetrics().turnsRecorded > 0 ? sessionCacheHits.getHitRate() : undefined,
                noCacheWrite: extra?.noCacheWrite,
                providerId: provId,
                customProviderIds,
              },
              extraSecrets,
            );
          }
          if (epWithSession.kind === 'google') {
            return callGemini(
              epWithSession,
              mdl,
              msgs,
              toolList,
              cbs,
              callSignal,
              fetchImpl,
              reasoningEffort,
              effectiveRetryOpts,
              extra?.noCacheWrite ? undefined : this.geminiCache,
              extraSecrets,
              customProviderIds,
            );
          }
          if (epWithSession.kind === 'openai-responses') {
            return callOpenAiResponses(
              epWithSession,
              mdl,
              msgs,
              toolList,
              cbs,
              callSignal,
              fetchImpl,
              reasoningEffort,
              effectiveRetryOpts,
              { noCacheWrite: extra?.noCacheWrite, customProviderIds },
              extraSecrets,
            );
          }
          return callOpenAiCompatible(
            epWithSession,
            mdl,
            msgs,
            toolList,
            cbs,
            callSignal,
            fetchImpl,
            reasoningEffort,
            effectiveRetryOpts,
            { noCacheWrite: extra?.noCacheWrite, sessionId: sessionOpts.sessionId, providerId: provId, customProviderIds },
            extraSecrets,
          );
        };

        for (let round = 0; round < maxRounds; round += 1) {
            let roundContextOverflowRetried = false;
            const activeRepairContext = pendingRepairContext;
            pendingRepairContext = undefined;

            if (localAbort.signal.aborted) {
              rollbackPendingUserTurn();
              return {
                content: fullText,
                cancelled: true,
                usage: {
                  inputTokens: totalInput,
                  outputTokens: totalOutput,
                  cacheReadTokens: totalCacheRead,
                  ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                },
              };
            }
            if (steerQueue.length > 0) {
              const steerText = steerQueue.splice(0, steerQueue.length).join('\n');
              history.push({ role: 'user', content: `[Steer]: ${steerText}` });
            }

            // Proactive CompactionManager check against learned/catalog context window
            const resolvedWindow = this.contextWindows.resolve(resolvedModel).tokens;
            const currentEstimatedTokens = estimateConversationTokens(history as readonly CompactableMessage[]);
            const autoDecision = shouldAutoCompact({
              currentTokens: currentEstimatedTokens,
              contextWindow: resolvedWindow,
            });
            const charBudgetExceeded = explicitMaxChars !== undefined
              && history.reduce((sum, m) => sum + m.content.length, 0) > explicitMaxChars;
            if (autoDecision.shouldCompact || charBudgetExceeded) {
              const nonSystemCount = history.filter((m) => m.role !== 'system').length;
              const routed = routeCompactionStrategy({
                contextWindow: resolvedWindow,
                messageCount: nonSystemCount,
              });
              if (routed) {
                let compactionAllowed = true;
                if (this.options.onPreCompact) {
                  try {
                    const preRes = await this.options.onPreCompact({
                      sessionId: sessionOpts.sessionId,
                      strategy: routed.strategy,
                      trigger: routed.trigger,
                      messageCount: history.length,
                    });
                    if (!preRes.allow) compactionAllowed = false;
                  } catch {
                    compactionAllowed = false;
                  }
                }
                if (compactionAllowed) {
                  const messagesBefore = history.length;
                  try {
                    const outcome = await compactionManager.run({
                      messages: history as readonly CompactableMessage[],
                      strategy: routed.strategy,
                      trigger: routed.trigger,
                      preferDistiller: this.options.preferDistillerCompaction,
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      callDistiller: this.options.preferDistillerCompaction
                        ? async (distillReq) => {
                            const dRes = await invokeWithEndpoint(
                              endpoint!,
                              resolvedModel,
                              [
                                { role: 'system', content: distillReq.systemPrompt },
                                { role: 'user', content: distillReq.transcript },
                              ],
                              [],
                              { onDelta: () => {} },
                              {
                                noCacheWrite: true,
                                ...(distillReq.signal ? { signal: distillReq.signal } : {}),
                              },
                            );
                            if (dRes.usage) {
                              const dCacheRead = dRes.usage.cacheReadTokens ?? 0;
                              const dCacheWrite = dRes.usage.cacheWriteTokens ?? 0;
                              const dCacheWriteLong = dRes.usage.cacheWriteLongTokens ?? 0;
                              const dFreshInput = Math.max(0, dRes.usage.inputTokens - dCacheRead - dCacheWrite);
                              const dCost = dRes.usage.costUsd ?? providerCostOrFallback(resolvedModel, {
                                inputTokens: dFreshInput,
                                outputTokens: dRes.usage.outputTokens,
                                cacheReadTokens: dCacheRead,
                                cacheWriteTokens: dCacheWrite,
                                cacheWriteLongTokens: dCacheWriteLong,
                              });
                              totalInput += dRes.usage.inputTokens;
                              totalOutput += dRes.usage.outputTokens;
                              totalCacheRead += dCacheRead;
                              if (dCost !== undefined) {
                                totalCostUsd += dCost;
                                sessionSpendUsd += dCost;
                                hasKnownCost = true;
                              }
                              callbacks.onUsage?.({
                                inputTokens: totalInput,
                                outputTokens: totalOutput,
                                cacheReadTokens: totalCacheRead,
                                ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                              });
                            }
                            return dRes.text;
                          }
                        : undefined,
                    });
                    if (localAbort.signal.aborted) {
                      rollbackPendingUserTurn();
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: {
                          inputTokens: totalInput,
                          outputTokens: totalOutput,
                          cacheReadTokens: totalCacheRead,
                          ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                        },
                      };
                    }
                    history.splice(0, history.length, ...(outcome.messages as ConversationMessage[]));
                    resetBookmarksAfterCompaction();
                    if (this.options.onPostCompact) {
                      await Promise.resolve(this.options.onPostCompact({
                        sessionId: sessionOpts.sessionId,
                        strategy: routed.strategy,
                        trigger: routed.trigger,
                        messagesBefore,
                        messagesAfter: history.length,
                        ...(outcome.snapshot?.snapshotId ? { snapshotId: outcome.snapshot.snapshotId } : {}),
                      })).catch(() => {});
                    }
                  } catch (compactErr) {
                    if (localAbort.signal.aborted || isAbortLikeError(compactErr, localAbort.signal)) {
                      rollbackPendingUserTurn();
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: {
                          inputTokens: totalInput,
                          outputTokens: totalOutput,
                          cacheReadTokens: totalCacheRead,
                          ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                        },
                      };
                    }
                    // Fallback mechanical trim only when explicit maxContextChars is exceeded and NOT a semantic quality floor rejection
                    if (explicitMaxChars !== undefined && charBudgetExceeded && !(compactErr instanceof CompactionQualityError)) {
                      const fallbackCompacted = compactConversationHistory(history, explicitMaxChars);
                      history.splice(0, history.length, ...fallbackCompacted);
                      resetBookmarksAfterCompaction();
                      if (this.options.onPostCompact) {
                        await Promise.resolve(this.options.onPostCompact({
                          sessionId: sessionOpts.sessionId,
                          strategy: routed.strategy,
                          trigger: routed.trigger,
                          messagesBefore,
                          messagesAfter: history.length,
                        })).catch(() => {});
                      }
                    }
                  }
                }
              }
            }

            const tools = this.options.tools.list();
            let deliveredOutput = false;
            let emittedSemanticSepThisRound = false;
            const llmCallbacks = {
              onDelta: (delta: string) => {
                if (delta) {
                  if (needsSemanticRepairSeparator && !emittedSemanticSepThisRound && fullText.length > 0 && !/\s$/.test(fullText)) {
                    emittedSemanticSepThisRound = true;
                    callbacks.onDelta('\n\n');
                  }
                  deliveredOutput = true;
                }
                callbacks.onDelta(delta);
              },
              onThinkingDelta: callbacks.onThinkingDelta
                ? (delta: string) => {
                    if (delta) deliveredOutput = true;
                    callbacks.onThinkingDelta?.(delta);
                  }
                : undefined,
            };

            let res: ParsedLlmResponse;
            try {
              res = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks, {
                canRetry: () => !deliveredOutput,
              });
              this.providerHealth.recordCallOutcome(providerIdFor(resolvedModel, endpoint));
              errorBreaker.recordSuccess();
            } catch (primaryErr) {
              if (isAbortLikeError(primaryErr, localAbort.signal)) {
                rollbackPendingUserTurn();
                throw primaryErr;
              }
              const resolvedProvider = parseProviderModel(resolvedModel, this.getCustomProviderIds()).provider;
              const primaryProv = normalizeHealthProviderKey(resolvedProvider ?? endpoint.kind);
              let recoveredFromPrimary: ParsedLlmResponse | undefined;
              let effectivePrimaryErr: unknown = primaryErr;

              // 1a. OpenAI Codex 401/403 post-rejection token refresh backstop (single retry)
              if (
                !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'openai-codex'
                && primaryErr instanceof ProviderHttpError
                && (primaryErr.statusCode === 401 || primaryErr.statusCode === 403)
                && endpoint.apiKey
              ) {
                const refreshToken = lookupCredential('OPENAI_CODEX_REFRESH_TOKEN', env, this.options.secretResolver);
                try {
                  const refreshed = await this.codexAuth.refreshAfterRejection(
                    endpoint.apiKey,
                    {
                      accessToken: endpoint.apiKey,
                      ...(refreshToken ? { refreshToken } : {}),
                    },
                    localAbort.signal,
                  );
                  if (refreshed.status === 'refreshed') {
                    const accountId = extractChatGptAccountId(refreshed.bundle.accessToken);
                    endpoint = {
                      ...endpoint,
                      apiKey: refreshed.bundle.accessToken,
                      headers: {
                        ...(endpoint.headers ?? {}),
                        ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
                      },
                    };
                    lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                    try {
                      recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks, {
                        canRetry: () => !deliveredOutput,
                      });
                      this.providerHealth.recordCallOutcome(primaryProv);
                      errorBreaker.recordSuccess();
                    } catch (retryErr) {
                      effectivePrimaryErr = retryErr;
                    }
                  } else if (refreshed.status === 'session-dead') {
                    effectivePrimaryErr = new ProviderHttpError(refreshed.reason, { statusCode: 401 });
                  }
                } catch (refreshErr) {
                  effectivePrimaryErr = refreshErr;
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              } else if (
                // 1b. Anthropic Vertex 401 token invalidation + single refresh retry
                !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'anthropic-vertex'
                && primaryErr instanceof ProviderHttpError
                && primaryErr.statusCode === 401
              ) {
                this.vertexAuth.invalidate();
                let refreshedEp: NativeProviderEndpoint | undefined;
                try {
                  refreshedEp = (await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl, localAbort.signal))?.ep;
                } catch (refreshErr) {
                  if (isAbortLikeError(refreshErr, localAbort.signal)) {
                    effectivePrimaryErr = refreshErr;
                  }
                }
                if (!localAbort.signal.aborted && refreshedEp?.apiKey && refreshedEp.apiKey !== endpoint.apiKey) {
                  endpoint = refreshedEp;
                  lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                  try {
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                    });
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              } else if (
                // 1c. GitHub Copilot 401 session token invalidation + single refresh retry
                !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'github-copilot'
                && primaryErr instanceof ProviderHttpError
                && primaryErr.statusCode === 401
              ) {
                this.copilotAuth.invalidate();
                let refreshedEp: NativeProviderEndpoint | undefined;
                try {
                  refreshedEp = (await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl, localAbort.signal))?.ep;
                } catch (refreshErr) {
                  if (isAbortLikeError(refreshErr, localAbort.signal)) {
                    effectivePrimaryErr = refreshErr;
                  }
                }
                if (!localAbort.signal.aborted && refreshedEp?.apiKey && refreshedEp.apiKey !== endpoint.apiKey) {
                  endpoint = refreshedEp;
                  lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                  try {
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                    });
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              }

              // 2. Reactive HTTP 400/413/422 context-length error learning + atomic compaction retry (only mutate history after retry succeeds)
              if (
                !recoveredFromPrimary
                && !deliveredOutput
                && !localAbort.signal.aborted
                && isContextSizeExceededError(effectivePrimaryErr)
                && !roundContextOverflowRetried
                && turnReactiveCompactionCount < 3
              ) {
                roundContextOverflowRetried = true;
                turnReactiveCompactionCount += 1;
                const errText = effectivePrimaryErr instanceof ProviderHttpError
                  ? `${effectivePrimaryErr.message} ${effectivePrimaryErr.body}`
                  : (effectivePrimaryErr instanceof Error ? effectivePrimaryErr.message : String(effectivePrimaryErr));
                const statedLimit = extractStatedContextLimit(errText);
                if (statedLimit !== null) {
                  this.contextWindows.recordContextWindowRejection(resolvedModel, statedLimit);
                }
                try {
                  let reactiveAllowed = true;
                  if (this.options.onPreCompact) {
                    try {
                      const preRes = await this.options.onPreCompact({
                        sessionId: sessionOpts.sessionId,
                        strategy: 'reactive',
                        trigger: 'prompt_too_long',
                        messageCount: history.length,
                      });
                      if (!preRes.allow) reactiveAllowed = false;
                    } catch {
                      reactiveAllowed = false;
                    }
                  }
                  if (reactiveAllowed) {
                    const messagesBefore = history.length;
                    const retryEndpoint = endpoint;
                    let retryResponse: ParsedLlmResponse | undefined;
                    const reactiveOutcome = await compactionManager.run({
                      messages: history as readonly CompactableMessage[],
                      strategy: 'reactive',
                      trigger: 'prompt_too_long',
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      beforeCommit: async (compacted) => {
                        retryResponse = await invokeWithEndpoint(
                          retryEndpoint,
                          resolvedModel,
                          compacted as ConversationMessage[],
                          tools,
                          llmCallbacks,
                          {
                            canRetry: () => !deliveredOutput,
                          },
                        );
                      },
                    });
                    const compactedMessages = reactiveOutcome.messages as ConversationMessage[];
                    recoveredFromPrimary = retryResponse;
                    history.splice(0, history.length, ...compactedMessages);
                    resetBookmarksAfterCompaction();
                    if (this.options.onPostCompact) {
                      await Promise.resolve(this.options.onPostCompact({
                        sessionId: sessionOpts.sessionId,
                        strategy: 'reactive',
                        trigger: 'prompt_too_long',
                        messagesBefore,
                        messagesAfter: history.length,
                        ...(reactiveOutcome.snapshot?.snapshotId ? { snapshotId: reactiveOutcome.snapshot.snapshotId } : {}),
                      })).catch(() => {});
                    }
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  }
                } catch (reactiveErr) {
                  if (isAbortLikeError(reactiveErr, localAbort.signal)) {
                    rollbackPendingUserTurn();
                    throw reactiveErr;
                  }
                  if (reactiveErr instanceof ProviderHttpError) {
                    effectivePrimaryErr = reactiveErr;
                  }
                }
              }

              if (recoveredFromPrimary) {
                res = recoveredFromPrimary;
              } else {
                if (isAbortLikeError(effectivePrimaryErr, localAbort.signal)) {
                  rollbackPendingUserTurn();
                  throw effectivePrimaryErr;
                }
                this.providerHealth.recordCallOutcome(primaryProv, effectivePrimaryErr);
                failedModelsThisTurn.add(resolvedModel);
                const pendingFallbacks = deliveredOutput
                  ? []
                  : candidateModels.filter((m) => m !== resolvedModel && !failedModelsThisTurn.has(m));
                const pickNextFallback = (): string | undefined => {
                  if (pendingFallbacks.length === 0) return undefined;
                  const customIds = this.getCustomProviderIds();
                  const healthyIdx = pendingFallbacks.findIndex((cand) => {
                    const rawProv = parseProviderModel(cand, customIds).provider ?? inferProviderFamily(cand);
                    const candProv = rawProv ? normalizeHealthProviderKey(rawProv) : undefined;
                    return candProv ? this.providerHealth.getProviderStatus(candProv) === undefined : true;
                  });
                  const idx = healthyIdx >= 0 ? healthyIdx : 0;
                  return pendingFallbacks.splice(idx, 1)[0];
                };
                let recovered: ParsedLlmResponse | undefined;
                const fallbackErrors: string[] = [];
                for (let fbModel = pickNextFallback(); fbModel !== undefined; fbModel = pickNextFallback()) {
                  if (localAbort.signal.aborted || deliveredOutput) break;
                  let fbResolved: { readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined;
                  try {
                    fbResolved = await this.resolveLiveEndpoint(fbModel, env, fetchImpl, localAbort.signal);
                  } catch (fbEpErr) {
                    if (isAbortLikeError(fbEpErr, localAbort.signal)) {
                      rollbackPendingUserTurn();
                      throw fbEpErr;
                    }
                  }
                  if (localAbort.signal.aborted) {
                    rollbackPendingUserTurn();
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  if (!fbResolved) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: unconfigured`);
                    continue;
                  }
                  const { ep: fbEp, fromCustomResolver: fbFromCustomResolver } = fbResolved;
                  const fbCustomProviders = this.loadCustomProviders();
                  const fbCustomIds = new Set(fbCustomProviders.map((p) => p.id.toLowerCase()));
                  const fbPrefix = parseProviderModel(fbModel, fbCustomIds).provider ?? '';
                  const fbSpec = BUILTIN_PROVIDER_MAP.get(fbPrefix) ?? fbCustomProviders.find((p) => p.id.toLowerCase() === fbPrefix);
                  const fbReady = Boolean(fbEp.apiKey) || Boolean(fbEp.awsSigV4) || fbFromCustomResolver || Boolean(fbSpec?.localOnly) || fbEp.kind === 'ollama';
                  if (!fbReady) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: missing credentials`);
                    continue;
                  }
                  try {
                    recovered = await invokeWithEndpoint(fbEp, fbModel, history, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                    });
                    endpoint = fbEp;
                    resolvedModel = fbModel;
                    currentResolvedModel = fbModel;
                    lastWarmEndpoint = { ep: fbEp, model: fbModel };
                    this.providerHealth.recordCallOutcome(providerIdFor(fbModel, fbEp));
                    errorBreaker.recordSuccess();
                    break;
                  } catch (fbErr) {
                    if (isAbortLikeError(fbErr, localAbort.signal)) {
                      rollbackPendingUserTurn();
                      throw fbErr;
                    }
                    failedModelsThisTurn.add(fbModel);
                    this.providerHealth.recordCallOutcome(providerIdFor(fbModel, fbEp), fbErr);
                    fallbackErrors.push(`${fbModel}: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`);
                  }
                }
                if (!recovered) {
                  if (localAbort.signal.aborted) {
                    rollbackPendingUserTurn();
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  rollbackPendingUserTurn();
                  const breakerState = errorBreaker.recordAllFailed();
                  if (breakerState === 'break') {
                    throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
                  }
                  if (breakerState === 'warn') {
                    const remaining = CONSECUTIVE_ERROR_BREAK - errorBreaker.consecutiveErrors;
                    callbacks.onThinkingDelta?.(`[Provider warning: ${errorBreaker.consecutiveErrors} consecutive failures; ${remaining} more will trip the circuit breaker]`);
                  }
                  if (fallbackErrors.length > 0) {
                    const baseMsg = effectivePrimaryErr instanceof Error ? effectivePrimaryErr.message : String(effectivePrimaryErr);
                    throw new Error(`${baseMsg} (fallbacks failed: ${fallbackErrors.join('; ')})`);
                  }
                  throw effectivePrimaryErr;
                }
                res = recovered;
              }
            }

            if (res.usage) {
              const roundCacheRead = res.usage.cacheReadTokens ?? 0;
              const roundCacheWrite = res.usage.cacheWriteTokens ?? 0;
              const roundCacheWriteLong = res.usage.cacheWriteLongTokens ?? 0;
              const roundFreshInput = Math.max(0, res.usage.inputTokens - roundCacheRead - roundCacheWrite);
              const roundCost = res.usage.costUsd ?? providerCostOrFallback(resolvedModel, {
                inputTokens: roundFreshInput,
                outputTokens: res.usage.outputTokens,
                cacheReadTokens: roundCacheRead,
                cacheWriteTokens: roundCacheWrite,
                cacheWriteLongTokens: roundCacheWriteLong,
              });
              totalInput += res.usage.inputTokens;
              totalOutput += res.usage.outputTokens;
              totalCacheRead += roundCacheRead;
              if (roundCost !== undefined) {
                totalCostUsd += roundCost;
                sessionSpendUsd += roundCost;
                hasKnownCost = true;
              }
              this.contextWindows.recordAcceptedInputTokens(resolvedModel, res.usage.inputTokens);
              const hitSample = {
                inputTokens: roundFreshInput,
                cacheReadTokens: roundCacheRead,
                cacheWriteTokens: roundCacheWrite,
                cacheWriteLongTokens: roundCacheWriteLong,
              };
              sessionCacheHits.recordTurn(hitSample);
              this.cacheHits.recordTurn(hitSample);
              callbacks.onUsage?.({
                inputTokens: totalInput,
                outputTokens: totalOutput,
                cacheReadTokens: totalCacheRead,
                ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
              });
            }

            const appendFullText = (chunk: string): void => {
              if (!chunk) return;
              if (needsSemanticRepairSeparator) {
                if (fullText.length > 0 && !/\s$/.test(fullText)) {
                  fullText += '\n\n';
                }
                needsSemanticRepairSeparator = false;
              }
              fullText += chunk;
            };

            // Response-completion repair loop: handle truncated output (max_tokens/length), malformed tool JSON, or semantic completion defects
            const truncated = res.finishReason === 'max_tokens' || res.finishReason === 'length' || res.finishReason === 'MAX_TOKENS';
            const hasMalformedToolJson = res.toolCalls.some((tc) => tc.malformedArgs === true);
            if (
              completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
              && round + 1 < maxRounds
              && ((truncated && res.toolCalls.length === 0 && res.text.length > 0) || hasMalformedToolJson)
            ) {
              completionRepairsUsed += 1;
              pendingRepairContext = `repair-round-${completionRepairsUsed}`;
              if (hasMalformedToolJson) {
                // Do not double-append preamble text across malformed-JSON repair; keep a non-empty assistant turn so Anthropic never merges consecutive user turns
                history.push({
                  role: 'assistant',
                  content: res.text || '[Tool call omitted due to malformed JSON arguments]',
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
                assistantCommitted = true;
                history.push({
                  role: 'user',
                  content: '[Completion Repair] One or more tool call arguments contained invalid JSON. Re-emit the intended tool call(s) with strictly valid JSON arguments without repeating earlier prose.',
                });
                continue;
              }
              appendFullText(res.text);
              history.push({
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              assistantCommitted = true;
              history.push({
                role: 'user',
                content: '[Completion Repair] Your previous response was truncated at the token limit. Continue seamlessly from exactly where you stopped without repeating earlier text.',
              });
              continue;
            }

            appendFullText(res.text);

            if (res.toolCalls.length === 0) {
              // Semantic response-completion verification when a decision model port is configured
              const judgmentPort = resolveJudgmentPort();
              if (
                judgmentPort
                && completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
                && round + 1 < maxRounds
                && res.text.trim().length > 0
                && !localAbort.signal.aborted
              ) {
                try {
                  let checkNeeded = toolsExecutedThisTurn;
                  if (!checkNeeded) {
                    const app = await completionApplicabilityBattery.run(
                      judgmentPort,
                      { request: prompt },
                      { signal: localAbort.signal },
                    );
                    const cr = app.readings.completion_required;
                    checkNeeded = concludedAnswer(cr) === 'yes';
                  }
                  if (checkNeeded) {
                    const transcriptStart = userTurnBookmark >= 0 && userTurnBookmark < history.length
                      ? userTurnBookmark
                      : Math.max(0, history.findIndex((m) => m.role !== 'system'));
                    const recentTranscript = history
                      .slice(transcriptStart)
                      .filter((m) => m.role !== 'system')
                      .slice(-12)
                      .map((m) => ({
                        role: m.role,
                        ...(m.toolName ? { toolName: m.toolName } : {}),
                        content: m.content.slice(0, 600),
                      }));
                    const review = await responseCompletionBattery.run(
                      judgmentPort,
                      {
                        request: prompt,
                        transcript: recentTranscript,
                        tools: tools.map((t) => t.name),
                        response: res.text,
                      },
                      { signal: localAbort.signal },
                    );
                    const defects = (
                      ['false_blocker', 'unfinished', 'unsupported', 'unanswered', 'unnecessary_permission'] as const
                    ).filter((k) => {
                      const r = review.readings[k];
                      return concludedAnswer(r) === 'yes';
                    });
                    if (defects.length > 0) {
                      completionRepairsUsed += 1;
                      pendingRepairContext = `semantic-repair-${completionRepairsUsed}`;
                      needsSemanticRepairSeparator = true;
                      history.push({
                        role: 'assistant',
                        content: res.text,
                        ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                      });
                      assistantCommitted = true;
                      history.push({
                        role: 'user',
                        content: `[Completion Repair] Response verification flagged: ${defects.join(', ')}. Address these gaps directly using available tools and primary evidence.`,
                      });
                      continue;
                    }
                  }
                } catch {
                  // Fail open if decision model is unavailable during semantic completion review
                }
              }

              history.push({
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              assistantCommitted = true;
              if (!localAbort.signal.aborted && steerQueue.length > 0) continue;
              if (!localAbort.signal.aborted) {
                cacheWarmer?.touch();
              }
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
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              })),
            });
            assistantCommitted = true;
            toolsExecutedThisTurn = true;

            type PreparedCall =
              | { readonly kind: 'error'; readonly callId: string; readonly toolName: string; readonly errMsg: string }
              | {
                  readonly kind: 'ready';
                  readonly callId: string;
                  readonly tool: CoreToolDefinition;
                  readonly data: unknown;
                  readonly desc: ReturnType<CoreToolDefinition['describeActivity']>;
                  readonly unknownParamHints: readonly string[];
                };
            const preparedCalls: PreparedCall[] = [];
            const toolResultsByIndex = new Array<ConversationMessage | undefined>(res.toolCalls.length);
            const toolOkByIndex = new Array<boolean>(res.toolCalls.length).fill(false);

            try {
              for (const call of res.toolCalls) {
                if (call.malformedArgs) {
                  const errMsg = `Invalid JSON arguments for ${call.name}: tool arguments could not be parsed as a JSON object`;
                  callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} JSON`, status: 'error', error: errMsg, startedAt: Date.now() });
                  preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
                  continue;
                }
                const tool = this.options.tools.get(call.name);
                if (!tool) {
                  const errMsg = `Unknown tool: ${call.name}`;
                  callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Unknown tool ${call.name}`, status: 'error', error: errMsg, startedAt: Date.now() });
                  preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
                  continue;
                }
                const resolvedJudgment =
                  typeof this.options.judgmentPort === 'function' ? this.options.judgmentPort() : this.options.judgmentPort;
                const repaired = await this.options.tools.prepareArguments(call.name, call.args, {
                  judgmentPort: resolvedJudgment,
                });
                const parsed = tool.inputSchema.safeParse(repaired.args);
                if (!parsed.success) {
                  const hintSuffix =
                    repaired.unknownParamHints.length > 0
                      ? `\nHints: ${repaired.unknownParamHints.join(' ')}`
                      : '';
                  const errMsg = `Invalid arguments for ${call.name}: ${parsed.error.message}${hintSuffix}`;
                  callbacks.onToolCall({ callId: call.id, toolName: call.name, label: `Invalid ${call.name} input`, status: 'error', error: errMsg, startedAt: Date.now() });
                  preparedCalls.push({ kind: 'error', callId: call.id, toolName: call.name, errMsg });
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
                preparedCalls.push({ kind: 'ready', callId: call.id, tool, data: parsed.data, desc, unknownParamHints: repaired.unknownParamHints });
              }

              // Wave-planned parallel execution for read-only & non-overlapping write tool calls
              const lanes = preparedCalls.map((item) =>
                item.kind === 'error'
                  ? toolCallLane({ argumentError: item.errMsg, cwd: sessionOpts.cwd })
                  : toolCallLane({
                      riskClass: item.tool.riskClass,
                      targetPaths: item.desc.targetPaths,
                      cwd: sessionOpts.cwd,
                    }),
              );
              const waves = planToolBatch(lanes);
              const admittedLanes = new AdmittedLanes();
              let approvalChain: Promise<void> = Promise.resolve();
              const runApprovalSerialized = async <T>(fn: () => Promise<T>): Promise<T> => {
                const prev = approvalChain;
                let release!: () => void;
                approvalChain = new Promise<void>((resolve) => { release = resolve; });
                await prev;
                try {
                  return await fn();
                } finally {
                  release();
                }
              };

              await withCompletionRepairContext(
                activeRepairContext,
                async () => {
                  for (const wave of waves) {
                    if (localAbort.signal.aborted) break;
                    const waveItems = wave.map((origIdx) => ({ origIdx, item: preparedCalls[origIdx]!, lane: lanes[origIdx]! }));
                    await runBounded(
                      waveItems,
                      maxParallelToolCalls,
                      async ({ origIdx, item, lane }) => {
                        if (item.kind === 'error') {
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: item.toolName,
                            content: item.errMsg,
                          };
                          return;
                        }
                        if (localAbort.signal.aborted) {
                          callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: item.tool.name,
                            content: 'Tool execution cancelled: turn aborted.',
                          };
                          return;
                        }
                        const { tool, desc, data } = item;
                        let approvalOutcome: {
                          readonly approved: boolean;
                          readonly aborted?: boolean | undefined;
                          readonly reason?: string | undefined;
                          readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
                          readonly additionalContext?: string | undefined;
                        } = { approved: false };
                        try {
                          const approvalReq = {
                            callId: item.callId,
                            toolName: tool.name,
                            riskClass: tool.riskClass,
                            summary: desc.label,
                            command: desc.command,
                            targetPaths: desc.targetPaths,
                            rawInput: (data && typeof data === 'object' && !Array.isArray(data))
                              ? (data as Record<string, unknown>)
                              : undefined,
                            signal: localAbort.signal,
                          };
                          // Serialize approval prompts across parallel write waves so interactive prompts never overlap
                          approvalOutcome = await runApprovalSerialized(async () => {
                            if (localAbort.signal.aborted) {
                              return { approved: false, aborted: true };
                            }
                            if (callbacks.onApprovalDetailed) {
                              const decision = await callbacks.onApprovalDetailed(approvalReq, localAbort.signal);
                              return {
                                approved: decision.approved,
                                ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                                ...(decision.updatedInput !== undefined ? { updatedInput: decision.updatedInput } : {}),
                                ...(decision.additionalContext !== undefined ? { additionalContext: decision.additionalContext } : {}),
                              };
                            }
                            const ok = await callbacks.onApproval(approvalReq, localAbort.signal);
                            return { approved: ok };
                          });
                        } catch (approvalErr) {
                          if (localAbort.signal.aborted) {
                            callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                            toolResultsByIndex[origIdx] = {
                              role: 'tool',
                              toolCallId: item.callId,
                              toolName: tool.name,
                              content: 'Tool execution cancelled: turn aborted.',
                            };
                            return;
                          }
                          const msg = approvalErr instanceof Error ? approvalErr.message : String(approvalErr);
                          callbacks.onToolResult(item.callId, 'error', undefined, msg);
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: `Tool approval error: ${msg}`,
                          };
                          return;
                        }
                        if (approvalOutcome.aborted || localAbort.signal.aborted) {
                          callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: 'Tool execution cancelled: turn aborted.',
                          };
                          return;
                        }
                        if (!approvalOutcome.approved) {
                          const extraSecrets = this.options.secretValuesProvider?.();
                          const rawReason = approvalOutcome.reason?.trim();
                          const safeReason = rawReason ? redactLocalText(rawReason, extraSecrets) : undefined;
                          callbacks.onToolResult(
                            item.callId,
                            'cancelled',
                            undefined,
                            safeReason ? `Denied: ${safeReason}` : 'Denied by policy or operator',
                          );
                          const deniedBase = safeReason
                            ? `Tool execution denied: ${safeReason}`
                            : 'Tool execution denied by policy or operator.';
                          const deniedContent = approvalOutcome.additionalContext
                            ? `${deniedBase}\n\n[Hook context]\n${redactLocalText(approvalOutcome.additionalContext, extraSecrets)}`
                            : deniedBase;
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: deniedContent,
                          };
                          return;
                        }

                        let effectiveData = data;
                        let effectiveDesc = desc;
                        let effectiveLane = lane;
                        if (approvalOutcome.updatedInput !== undefined) {
                          const parsedUpdated = tool.inputSchema.safeParse(approvalOutcome.updatedInput);
                          if (!parsedUpdated.success) {
                            const extraSecrets = this.options.secretValuesProvider?.();
                            const safeMsg = redactLocalText(
                              `Invalid updated arguments for ${tool.name}: ${parsedUpdated.error.message}`,
                              extraSecrets,
                            );
                            const safeDetail = desc.detail ? redactLocalText(desc.detail, extraSecrets) : undefined;
                            callbacks.onToolResult(item.callId, 'error', safeDetail, safeMsg);
                            toolResultsByIndex[origIdx] = {
                              role: 'tool',
                              toolCallId: item.callId,
                              toolName: tool.name,
                              content: `Error: ${safeMsg}`,
                            };
                            return;
                          }
                          effectiveData = parsedUpdated.data;
                          effectiveDesc = tool.describeActivity(effectiveData);
                          effectiveLane = toolCallLane({
                            riskClass: tool.riskClass,
                            targetPaths: effectiveDesc.targetPaths,
                            cwd: sessionOpts.cwd,
                          });
                        }

                        const releaseLane = await admittedLanes.enter(effectiveLane);
                        try {
                          if (localAbort.signal.aborted) {
                            callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                            toolResultsByIndex[origIdx] = {
                              role: 'tool',
                              toolCallId: item.callId,
                              toolName: tool.name,
                              content: 'Tool execution cancelled: turn aborted.',
                            };
                            return;
                          }
                          const toolOut = await tool.execute(effectiveData, {
                            sessionId: sessionOpts.sessionId,
                            workspaceRoot: sessionOpts.cwd,
                            signal: localAbort.signal,
                            exposure: this.options.exposure,
                            taintLedger: this.options.taintLedger,
                            judgmentPort:
                              typeof this.options.judgmentPort === 'function'
                                ? this.options.judgmentPort()
                                : this.options.judgmentPort,
                            secretValuesProvider: this.options.secretValuesProvider,
                          });
                          if (toolOut.ok) {
                            toolOkByIndex[origIdx] = true;
                            for (const p of effectiveDesc.targetPaths ?? []) {
                              if (tool.riskClass === 'read') trackedReadFiles.add(p);
                              else if (tool.riskClass === 'write') trackedModifiedFiles.add(p);
                            }
                          }
                          const extraSecrets = this.options.secretValuesProvider?.();
                          const safeDetail = (toolOut.summary ?? effectiveDesc.detail)
                            ? redactLocalText((toolOut.summary ?? effectiveDesc.detail)!, extraSecrets)
                            : undefined;
                          const safeError = toolOut.error ? redactLocalText(toolOut.error, extraSecrets) : undefined;
                          const postToolContextRaw = await Promise.resolve(
                            callbacks.onToolResult(
                              item.callId,
                              toolOut.ok ? 'done' : 'error',
                              safeDetail,
                              safeError,
                            ),
                          ).catch(() => undefined);
                          const postToolContext =
                            typeof postToolContextRaw === 'string' && postToolContextRaw.trim().length > 0
                              ? postToolContextRaw.trim()
                              : undefined;
                          const baseToolContent = toolOut.ok
                            ? toolOut.output
                            : `Error: ${toolOut.error ?? 'failed'}\n${toolOut.output}`;
                          const withParamHints =
                            item.unknownParamHints.length > 0
                              ? `${baseToolContent}\n[Parameter hints: ${item.unknownParamHints.join(' ')}]`
                              : baseToolContent;
                          const hookContexts = [
                            approvalOutcome.additionalContext?.trim(),
                            postToolContext,
                          ].filter((c): c is string => Boolean(c && c.length > 0));
                          const rawToolContent = hookContexts.length > 0
                            ? `${withParamHints}\n\n[Hook context]\n${hookContexts.join('\n\n')}`
                            : withParamHints;
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: redactLocalText(rawToolContent, extraSecrets),
                            ...(toolOut.images && toolOut.images.length > 0 ? { images: toolOut.images } : {}),
                          };
                        } catch (err) {
                          const rawMsg = err instanceof Error ? err.message : String(err);
                          const extraSecrets = this.options.secretValuesProvider?.();
                          const safeMsg = redactLocalText(rawMsg, extraSecrets);
                          const safeDetail = effectiveDesc.detail ? redactLocalText(effectiveDesc.detail, extraSecrets) : undefined;
                          const postToolContextRaw = await Promise.resolve(
                            callbacks.onToolResult(item.callId, 'error', safeDetail, safeMsg),
                          ).catch(() => undefined);
                          const postToolContext =
                            typeof postToolContextRaw === 'string' && postToolContextRaw.trim().length > 0
                              ? postToolContextRaw.trim()
                              : undefined;
                          const hookContexts = [
                            approvalOutcome.additionalContext?.trim(),
                            postToolContext,
                          ].filter((c): c is string => Boolean(c && c.length > 0));
                          const rawErrContent = hookContexts.length > 0
                            ? `Error: ${safeMsg}\n\n[Hook context]\n${hookContexts.join('\n\n')}`
                            : `Error: ${safeMsg}`;
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: redactLocalText(rawErrContent, extraSecrets),
                          };
                        } finally {
                          releaseLane();
                        }
                      },
                    );
                  }
                },
              );
            } finally {
              // Guarantee EVERY emitted tool call gets a paired role:'tool' result in history (never orphan tool_use)
              for (let idx = 0; idx < res.toolCalls.length; idx += 1) {
                const existing = toolResultsByIndex[idx];
                if (existing) {
                  history.push(existing);
                } else {
                  const rawCall = res.toolCalls[idx]!;
                  const item = preparedCalls[idx];
                  const toolName = item ? (item.kind === 'error' ? item.toolName : item.tool.name) : rawCall.name;
                  if (item?.kind === 'ready') {
                    try {
                      callbacks.onToolResult(rawCall.id, 'cancelled', undefined, 'Turn aborted');
                    } catch {
                      // Best-effort UI notification; never skip pushing paired history tool results
                    }
                  }
                  history.push({
                    role: 'tool',
                    toolCallId: rawCall.id,
                    toolName,
                    content: item?.kind === 'error' ? item.errMsg : 'Tool execution cancelled.',
                  });
                }
              }
            }

            // Guard against infinite all-failed tool loops (matching main:core/turn-loop.ts)
            if (!localAbort.signal.aborted && preparedCalls.length > 0) {
              if (toolOkByIndex.some(Boolean)) {
                toolErrorBreaker.recordSuccess();
              } else {
                const toolBreakerState = toolErrorBreaker.recordAllFailed();
                if (toolBreakerState === 'warn') {
                  const rem = CONSECUTIVE_ERROR_BREAK - toolErrorBreaker.consecutiveErrors;
                  callbacks.onThinkingDelta?.(`[Tool warning: ${toolErrorBreaker.consecutiveErrors} consecutive all-failed tool rounds; ${rem} more will stop the turn]`);
                } else if (toolBreakerState === 'break') {
                  throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: ${toolErrorBreaker.consecutiveErrors} consecutive tool rounds failed`);
                }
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
              ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
            },
          };
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          if (currentAbort === localAbort) currentAbort = null;
          turnInFlight = false;
        }
      },
      steer: async (prompt: string) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        steerQueue.push(prompt);
      },
      interrupt: async () => {
        currentAbort?.abort();
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        activeModel = model;
        if (!turnInFlight) {
          currentResolvedModel = model;
        }
        lastWarmEndpoint = null;
        cacheWarmer?.pause();
      },
      setReasoningEffort(effort: ReasoningEffort | undefined): void {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        reasoningEffort = effort;
        if (effort && effort !== 'none') {
          cacheWarmer?.pause();
        }
      },
      rollback: async (turns: number) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        const count = Math.max(0, Math.min(requested, turnBookmarks.length));
        if (count <= 0) return true;
        const cutIdx = turnBookmarks[turnBookmarks.length - count];
        if (cutIdx === undefined) return true;
        history.splice(cutIdx);
        turnBookmarks.splice(turnBookmarks.length - count);
        cacheWarmer?.pause();
        return true;
      },
      stop: async () => {
        closed = true;
        if (cacheWarmer) {
          cacheWarmer.dispose();
          this.activeWarmers.delete(cacheWarmer);
        }
        compactionManager.dispose();
        currentAbort?.abort();
      },
    };
    return session;
  }
}
