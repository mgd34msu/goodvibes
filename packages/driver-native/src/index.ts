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
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  discoverOpenAiModels,
  readBoundedJsonStrict,
} from '@goodvibes/sandbox';
import {
  assertSafePublicHttpUrl,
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
  estimateCostUsd,
  getModelPricing,
  REASONING_BUDGET_TOKENS,
  type BuiltinProviderSpec,
} from './provider-catalog.ts';
import {
  computeUsageCostUsd,
  ContextWindowRegistry,
  resolveModelPricing,
} from './catalog.ts';
import {
  assertValidCloudRegion,
  buildVertexAnthropicUrl,
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  isAllowedCopilotApiHost,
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
  CompactionManager,
  CompactionSnapshotStore,
  estimateConversationTokens,
  routeCompactionStrategy,
  shouldAutoCompact,
  type CompactableMessage,
} from './compaction.ts';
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
export * from './cloud-auth.ts';
export * from './compaction.ts';
export * from './routing-batteries.ts';
export * from './prompt-cache.ts';
export * from './retry.ts';
export * from './tool-batch.ts';

export type NativeProviderKind = 'openai' | 'openai-responses' | 'anthropic' | 'google' | 'openrouter' | 'ollama' | 'custom';

export interface NativeProviderEndpoint {
  readonly kind: NativeProviderKind;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly awsSigV4?: AwsCredentials | undefined;
  readonly vertexProjectId?: string | undefined;
  readonly vertexRegion?: string | undefined;
}

export interface ThinkingBlockRecord {
  readonly thinking: string;
  readonly signature?: string | undefined;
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
  readonly maxToolRounds?: number | undefined;
  readonly maxParallelToolCalls?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly fallbackModels?: readonly string[] | (() => readonly string[]) | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly compactionSnapshotDir?: string | undefined;
  readonly contextWindowOverridesPath?: string | undefined;
  readonly cacheConfig?: CacheStrategyConfig | undefined;
  readonly promptCacheWarming?: Partial<PromptCacheWarmingSettings> | undefined;
  readonly preferDistillerCompaction?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
  attachments?: readonly AttachmentRecord[] | undefined;
  images?: readonly ReadImage[] | undefined;
}

interface ParsedLlmResponse {
  readonly text: string;
  readonly thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  readonly toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown>; readonly malformedArgs?: boolean | undefined }>;
  readonly usage?: (DriverTurnUsage & { readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined }) | undefined;
  readonly finishReason?: string | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_COMPLETION_REPAIR_ROUNDS = 2;

function lookupCredential(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): string | undefined {
  if (!key) return undefined;
  return secretResolver?.(key)?.trim() || env[key]?.trim() || undefined;
}

export function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): NativeProviderEndpoint | undefined {
  const slashIdx = model.indexOf('/');
  const prefix = slashIdx > 0 ? model.slice(0, slashIdx).toLowerCase() : undefined;

  if (prefix) {
    const spec = BUILTIN_PROVIDER_MAP.get(prefix);
    if (spec) {
      const baseUrl = (spec.baseUrlEnv ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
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
      parameters: getToolJsonSchema(t),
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
      if (buf.length > MAX_SSE_BUFFER_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`Provider SSE stream exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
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

async function buildHttpError(
  label: string,
  resp: Response,
  secretValues: readonly string[],
): Promise<ProviderHttpError> {
  const rawBody = await resp.text().catch(() => '');
  const safeBody = redactLocalText(rawBody, secretValues);
  const retryAfterMs = parseRetryAfterMs(resp.headers.get('retry-after'));
  const errorCode = extractErrorCodeFromBody(rawBody);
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

async function fetchWithRetry(
  fetchImpl: FetchLike,
  url: string,
  initOrFactory: RequestInit | (() => RequestInit),
  options: {
    readonly maxRetries: number;
    readonly baseDelayMs: number;
    readonly signal: AbortSignal;
    readonly label: string;
    readonly secretValues?: readonly string[] | undefined;
    readonly canRetry?: (() => boolean) | undefined;
  },
): Promise<Response> {
  return withRetry(
    async () => {
      const init = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
      const resp = await fetchImpl(url, init);
      if (!resp.ok) {
        throw await buildHttpError(options.label, resp, options.secretValues ?? []);
      }
      return resp;
    },
    {
      maxRetries: options.maxRetries,
      initialDelayMs: options.baseDelayMs,
      signal: options.signal,
      canRetry: options.canRetry,
    },
  );
}

function providerCostOrFallback(
  model: string,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined },
): number {
  const resolved = computeUsageCostUsd(model, usage);
  if (resolved !== null) return resolved;
  const pricingStatus = resolveModelPricing(model);
  if (pricingStatus.status === 'subscription') return 0;
  // estimateCostUsd expects total prompt tokens (including cacheReadTokens) and subtracts cacheReadTokens internally
  return estimateCostUsd(model, usage.inputTokens + (usage.cacheReadTokens ?? 0), usage.outputTokens, usage.cacheReadTokens ?? 0);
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
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: { readonly noCacheWrite?: boolean | undefined; readonly sessionId?: string | undefined; readonly providerId?: string | undefined },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey && !endpoint.awsSigV4) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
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
      const parts: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }];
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
      wireMessages.push({ role: 'user', content: parts });
      continue;
    }
    wireMessages.push({ role: m.role, content: m.content });
  }
  flushToolVision();

  const strippedModel = stripProviderPrefix(model);
  const supportsReasoningEffort = /^(?:o[134](?:-|$)|gpt-5|deepseek-reasoner|qwq|.*-r1\b|.*sol\b)/i.test(strippedModel);
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const bodyObj: Record<string, unknown> = {
    model: strippedModel,
    messages: wireMessages,
    stream: true,
    stream_options: { include_usage: true },
    ...(tools.length > 0 ? { tools: openAiToolSchemas(tools) } : {}),
  };
  if (!cacheOpts?.noCacheWrite && systemText && (endpoint.kind === 'openai' || endpoint.kind === 'openrouter')) {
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
      return { method: 'POST', headers, signal, body: payloadStr };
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
    return { method: 'POST', headers: { ...lowerHeaders, ...signed }, signal, body: payloadStr };
  };
  const allSecrets = collectEndpointSecrets(endpoint, secretValues);

  let resp: Response;
  try {
    resp = await fetchWithRetry(
      fetchImpl,
      targetUrl,
      buildSignedInit(JSON.stringify(bodyObj)),
      { ...retryOpts, signal, label: `Provider ${endpoint.kind}`, secretValues: allSecrets },
    );
  } catch (err) {
    if (
      err instanceof ProviderHttpError
      && err.statusCode === 400
      && bodyObj['reasoning_effort'] !== undefined
      && /reasoning_effort/i.test(err.body)
    ) {
      delete bodyObj['reasoning_effort'];
      resp = await fetchWithRetry(
        fetchImpl,
        targetUrl,
        buildSignedInit(JSON.stringify(bodyObj)),
        { ...retryOpts, signal, label: `Provider ${endpoint.kind}`, secretValues: allSecrets },
      );
    } else {
      throw err;
    }
  }

  const contentType = resp.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !resp.body) {
    const json = (await resp.json()) as {
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    const msg = json.choices?.[0]?.message;
    const finishReason = json.choices?.[0]?.finish_reason ?? undefined;
    if (msg?.reasoning_content) callbacks.onThinkingDelta?.(msg.reasoning_content);
    const text = msg?.content ?? '';
    if (text) callbacks.onDelta(text);
    const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      let malformedArgs = false;
      try {
        const parsed = JSON.parse(tc.function?.arguments ?? '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        else malformedArgs = true;
      } catch {
        malformedArgs = true;
      }
      return { id: tc.id ?? randomUUID(), name: tc.function?.name ?? '', args, ...(malformedArgs ? { malformedArgs: true } : {}) };
    });
    const promptTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const cacheReadTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const freshInput = Math.max(0, promptTokens - cacheReadTokens);
    return {
      text,
      toolCalls,
      ...(finishReason ? { finishReason } : {}),
      usage: json.usage
        ? {
            inputTokens: promptTokens,
            outputTokens,
            cacheReadTokens,
            costUsd: providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens }),
          }
        : undefined,
    };
  }

  let text = '';
  const pendingTools = new Map<number, { id: string; name: string; args: string }>();
  let usage: (DriverTurnUsage & { readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined }) | undefined;
  let finishReason: string | undefined;

  await readSseLines(resp.body, (data) => {
    try {
      const chunk = JSON.parse(data) as {
        choices?: Array<{
          finish_reason?: string | null;
          delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
      };
      if (chunk.usage) {
        const promptTokens = chunk.usage.prompt_tokens ?? 0;
        const outputTokens = chunk.usage.completion_tokens ?? 0;
        const cacheReadTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        const freshInput = Math.max(0, promptTokens - cacheReadTokens);
        usage = {
          inputTokens: promptTokens,
          outputTokens,
          cacheReadTokens,
          costUsd: providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens }),
        };
      }
      if (chunk.choices?.[0]?.finish_reason) {
        finishReason = chunk.choices[0].finish_reason;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.reasoning_content) {
        callbacks.onThinkingDelta?.(delta.reasoning_content);
      }
      if (delta?.content) {
        text += delta.content;
        callbacks.onDelta(delta.content);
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
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: {
    readonly config?: CacheStrategyConfig | undefined;
    readonly recentCacheHitRate?: number | undefined;
    readonly noCacheWrite?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly maxTokensOverride?: number | undefined;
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
              { type: 'text', text: m.content },
              ...m.images.map((img) =>
                img.mimeType === 'application/pdf'
                  ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: img.dataBase64 } }
                  : { type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 } },
              ),
            ]
          : m.content;
      const block = { type: 'tool_result', tool_use_id: m.toolCallId ?? 'call', content: toolContent };
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(block);
      } else {
        wireMessages.push({ role: 'user', content: [block] });
      }
    } else if (m.role === 'assistant') {
      const signedThinking = (m.thinkingBlocks ?? []).filter((tb) => Boolean(tb.signature));
      if ((m.toolCalls && m.toolCalls.length > 0) || signedThinking.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        // Preserve ONLY signed thinking blocks on assistant turns (Anthropic API rejects unsigned thinking blocks with HTTP 400)
        for (const tb of signedThinking) {
          blocks.push({
            type: 'thinking',
            thinking: tb.thinking,
            signature: tb.signature,
          });
        }
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls ?? []) {
          let input: Record<string, unknown> = {};
          try { input = JSON.parse(tc.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
        }
        if (blocks.length > 0) {
          wireMessages.push({ role: 'assistant', content: blocks });
        }
      } else if (m.content) {
        wireMessages.push({ role: 'assistant', content: m.content });
      }
    } else if (m.role === 'user') {
      const userBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: m.content }];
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
        }
      }
      const prev = wireMessages[wireMessages.length - 1];
      if (prev && prev.role === 'user') {
        const blocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }];
        blocks.push(...userBlocks);
        prev.content = blocks;
      } else {
        wireMessages.push({ role: 'user', content: userBlocks.length === 1 ? m.content : userBlocks });
      }
    } else {
      wireMessages.push({ role: m.role, content: m.content });
    }
  }

  const pricing = getModelPricing(model);
  const thinkingBudget = reasoningEffort ? REASONING_BUDGET_TOKENS[reasoningEffort] : 0;
  const maxTokens = cacheOpts?.maxTokensOverride !== undefined
    ? Math.max(1, Math.floor(cacheOpts.maxTokensOverride))
    : Math.max(pricing.maxOutputTokens, thinkingBudget > 0 ? thinkingBudget + 4096 : pricing.maxOutputTokens);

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

  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model),
    max_tokens: maxTokens,
    stream: true,
    ...(systemBlocks ? { system: systemBlocks } : {}),
    messages: wireMessages,
    ...(toolPayload.length > 0 ? { tools: toolPayload } : {}),
    ...(thinkingBudget > 0 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
  };

  const base = endpoint.baseUrl.replace(/\/$/, '');
  let isVertexAnthropic = Boolean(endpoint.vertexProjectId);
  if (!isVertexAnthropic) {
    try {
      const h = new URL(base).hostname.toLowerCase();
      isVertexAnthropic = h === 'aiplatform.googleapis.com' || h.endsWith('.aiplatform.googleapis.com');
    } catch {
      isVertexAnthropic = false;
    }
  }
  const modelName = stripProviderPrefix(model);
  const anthropicUrl = isVertexAnthropic
    ? (endpoint.vertexProjectId
        ? buildVertexAnthropicUrl({
            baseUrl: base,
            projectId: endpoint.vertexProjectId,
            region: endpoint.vertexRegion ?? 'global',
            model: modelName,
            stream: true,
          })
        : `${base}/publishers/anthropic/models/${encodeURIComponent(modelName)}:streamRawPredict`)
    : `${base}/v1/messages`;
  if (isVertexAnthropic) {
    if (endpoint.apiKey) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
    delete headers['x-api-key'];
    delete headers['anthropic-version'];
    bodyObj['anthropic_version'] = 'vertex-2023-10-16';
    delete bodyObj['model'];
  }

  const resp = await fetchWithRetry(
    fetchImpl,
    anthropicUrl,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal, label: 'Anthropic', secretValues: collectEndpointSecrets(endpoint, secretValues) },
  );

  let text = '';
  const thinkingBlocks: ThinkingBlockRecord[] = [];
  let activeThinking: { thinking: string; signature: string } | null = null;
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
  let activeTool: { id: string; name: string; json: string } | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let cacheWriteLongTokens = 0;
  let finishReason: string | undefined;

  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          message?: {
            usage?: {
              input_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
              cache_creation?: { ephemeral_1h_input_tokens?: number };
            };
          };
          usage?: { output_tokens?: number };
          content_block?: { type?: string; id?: string; name?: string; thinking?: string; signature?: string };
          delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
        };
        if (ev.type === 'message_start' && ev.message?.usage) {
          inputTokens = ev.message.usage.input_tokens ?? inputTokens;
          cacheReadTokens = ev.message.usage.cache_read_input_tokens ?? cacheReadTokens;
          cacheWriteTokens = ev.message.usage.cache_creation_input_tokens ?? cacheWriteTokens;
          cacheWriteLongTokens = ev.message.usage.cache_creation?.ephemeral_1h_input_tokens ?? cacheWriteLongTokens;
        } else if (ev.type === 'message_delta') {
          if (ev.usage?.output_tokens) outputTokens = ev.usage.output_tokens;
          if (ev.delta?.stop_reason) finishReason = ev.delta.stop_reason;
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
          activeThinking = {
            thinking: ev.content_block.thinking ?? '',
            signature: ev.content_block.signature ?? '',
          };
        } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          activeTool = {
            id: ev.content_block.id ?? randomUUID(),
            name: ev.content_block.name ?? '',
            json: '',
          };
        } else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
            if (!activeThinking) activeThinking = { thinking: '', signature: '' };
            activeThinking.thinking += ev.delta.thinking;
            callbacks.onThinkingDelta?.(ev.delta.thinking);
          } else if (ev.delta?.type === 'signature_delta' && ev.delta.signature) {
            if (!activeThinking) activeThinking = { thinking: '', signature: '' };
            activeThinking.signature += ev.delta.signature;
          } else if (ev.delta?.type === 'text_delta' && ev.delta.text) {
            text += ev.delta.text;
            callbacks.onDelta(ev.delta.text);
          } else if (ev.delta?.type === 'input_json_delta' && ev.delta.partial_json && activeTool) {
            activeTool.json += ev.delta.partial_json;
          }
        } else if (ev.type === 'content_block_stop') {
          if (activeThinking) {
            thinkingBlocks.push({
              thinking: activeThinking.thinking,
              ...(activeThinking.signature ? { signature: activeThinking.signature } : {}),
            });
            activeThinking = null;
          } else if (activeTool) {
            let args: Record<string, unknown> = {};
            let malformedArgs = false;
            try {
              const parsed = JSON.parse(activeTool.json || '{}') as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
              else malformedArgs = true;
            } catch {
              malformedArgs = true;
            }
            toolCalls.push({ id: activeTool.id, name: activeTool.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) });
            activeTool = null;
          }
        }
      } catch {
        // ignore malformed chunk
      }
    });
  } else {
    const json = (await resp.json()) as {
      stop_reason?: string;
      content?: Array<{ type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_creation?: { ephemeral_1h_input_tokens?: number };
      };
    };
    finishReason = json.stop_reason;
    for (const block of json.content ?? []) {
      if (block.type === 'thinking' && block.thinking) {
        thinkingBlocks.push({
          thinking: block.thinking,
          ...(block.signature ? { signature: block.signature } : {}),
        });
        callbacks.onThinkingDelta?.(block.thinking);
      } else if (block.type === 'text' && block.text) {
        text += block.text;
        callbacks.onDelta(block.text);
      } else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({ id: block.id ?? randomUUID(), name: block.name, args: block.input ?? {} });
      }
    }
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
    cacheReadTokens = json.usage?.cache_read_input_tokens ?? 0;
    cacheWriteTokens = json.usage?.cache_creation_input_tokens ?? 0;
    cacheWriteLongTokens = json.usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  }

  const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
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
      costUsd: providerCostOrFallback(model, {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheWriteLongTokens,
      }),
    },
  };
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
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
  cacheOpts?: { readonly noCacheWrite?: boolean | undefined },
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['authorization'] = `Bearer ${endpoint.apiKey}`;
  const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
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
      const parts: Array<Record<string, unknown>> = [{ type: 'input_text', text: m.content }];
      for (const att of m.attachments) {
        if (att.mimeType.startsWith('image/') && att.dataBase64) {
          parts.push({ type: 'input_image', image_url: `data:${att.mimeType};base64,${att.dataBase64}` });
        } else if (att.mimeType === 'application/pdf' && att.dataBase64) {
          parts.push({
            type: 'input_file',
            filename: att.name || 'document.pdf',
            file_data: `data:application/pdf;base64,${att.dataBase64}`,
          });
        }
      }
      inputItems.push({ role: 'user', content: parts });
    } else {
      inputItems.push({ role: m.role, content: m.content });
    }
  }
  flushRespVision();
  const bodyObj: Record<string, unknown> = {
    model: stripProviderPrefix(model),
    store: false,
    ...(instructions ? { instructions } : {}),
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

  const resp = await fetchWithRetry(
    fetchImpl,
    `${endpoint.baseUrl.replace(/\/$/, '')}/responses`,
    { method: 'POST', headers, signal, body: JSON.stringify(bodyObj) },
    { ...retryOpts, signal, label: 'OpenAI Responses', secretValues: collectEndpointSecrets(endpoint, secretValues) },
  );

  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown>; malformedArgs?: boolean | undefined }> = [];
  const fnAccum = new Map<string, { id: string; name: string; args: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let finishReason: string | undefined;

  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try {
        const ev = JSON.parse(data) as {
          type?: string;
          delta?: string;
          item_id?: string;
          item?: { id?: string; call_id?: string; type?: string; name?: string; arguments?: string };
          response?: {
            status?: string;
            incomplete_details?: { reason?: string };
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              input_tokens_details?: { cached_tokens?: number };
            };
          };
        };
        if (ev.type === 'response.output_text.delta' && ev.delta) {
          text += ev.delta;
          callbacks.onDelta(ev.delta);
        } else if (ev.type === 'response.reasoning_summary_text.delta' && ev.delta) {
          callbacks.onThinkingDelta?.(ev.delta);
        } else if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') {
          const key = ev.item.id ?? ev.item.call_id ?? randomUUID();
          fnAccum.set(key, { id: ev.item.call_id ?? key, name: ev.item.name ?? '', args: ev.item.arguments ?? '' });
        } else if (ev.type === 'response.function_call_arguments.delta' && ev.item_id && ev.delta) {
          const acc = fnAccum.get(ev.item_id);
          if (acc) acc.args += ev.delta;
        } else if ((ev.type === 'response.completed' || ev.type === 'response.incomplete') && ev.response) {
          if (ev.response.usage) {
            inputTokens = ev.response.usage.input_tokens ?? inputTokens;
            outputTokens = ev.response.usage.output_tokens ?? outputTokens;
            cacheReadTokens = ev.response.usage.input_tokens_details?.cached_tokens ?? cacheReadTokens;
          }
          if (ev.type === 'response.incomplete' || ev.response.status === 'incomplete') {
            finishReason = ev.response.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'length';
          }
        }
      } catch { /* ignore */ }
    });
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
    const json = (await resp.json()) as {
      status?: string;
      incomplete_details?: { reason?: string };
      output_text?: string;
      output?: Array<{ type?: string; call_id?: string; name?: string; arguments?: string; content?: Array<{ type?: string; text?: string }> }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
    };
    if (json.status === 'incomplete') {
      finishReason = json.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'length';
    }
    if (json.output_text) {
      text = json.output_text;
      callbacks.onDelta(text);
    }
    for (const item of json.output ?? []) {
      if (item.type === 'function_call' && item.name) {
        let args: Record<string, unknown> = {};
        let malformedArgs = false;
        try {
          const parsed = JSON.parse(item.arguments || '{}') as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          else malformedArgs = true;
        } catch {
          malformedArgs = true;
        }
        toolCalls.push({ id: item.call_id ?? randomUUID(), name: item.name, args, ...(malformedArgs ? { malformedArgs: true } : {}) });
      } else if (!json.output_text && item.type === 'message') {
        for (const c of item.content ?? []) {
          if (c.text) { text += c.text; callbacks.onDelta(c.text); }
        }
      }
    }
    inputTokens = json.usage?.input_tokens ?? 0;
    outputTokens = json.usage?.output_tokens ?? 0;
    cacheReadTokens = json.usage?.input_tokens_details?.cached_tokens ?? 0;
  }

  const freshInput = Math.max(0, inputTokens - cacheReadTokens);
  return {
    text,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      costUsd: providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens }),
    },
  };
}

/** Exchange a GitHub OAuth token for a short-lived GitHub Copilot API session token and dynamic endpoint host. */
export async function exchangeCopilotToken(
  githubToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly token: string; readonly expiresAt: number; readonly apiBaseUrl?: string | undefined }> {
  const resp = await fetchImpl('https://api.github.com/copilot_internal/v2/token', {
    method: 'GET',
    redirect: 'error',
    headers: {
      authorization: `token ${githubToken.trim()}`,
      accept: 'application/json',
      'user-agent': 'GoodVibes/4.0',
      'editor-version': 'vscode/1.99.0',
      'editor-plugin-version': 'copilot-chat/0.26.0',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`GitHub Copilot token exchange failed: HTTP ${resp.status}`);
  const data = (await resp.json()) as { token?: string; expires_at?: number; endpoints?: { api?: string } };
  if (!data.token) throw new Error('GitHub Copilot token exchange returned empty token');
  let apiBaseUrl: string | undefined;
  if (typeof data.endpoints?.api === 'string' && data.endpoints.api.trim()) {
    try {
      const parsedApi = fetchImpl === fetch
        ? await assertSafePublicHttpUrlResolved(data.endpoints.api.trim())
        : assertSafePublicHttpUrl(data.endpoints.api.trim());
      if (
        parsedApi.protocol === 'https:'
        && (parsedApi.port === '' || parsedApi.port === '443')
        && isAllowedCopilotApiHost(parsedApi.hostname, 'github.com')
      ) {
        apiBaseUrl = parsedApi.toString().replace(/\/$/, '');
      }
    } catch { /* fallback to default Copilot API base */ }
  }
  return {
    token: data.token,
    expiresAt: (data.expires_at ?? Math.floor(Date.now() / 1000) + 1500) * 1000,
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
  };
}

/** Poll an RFC 8628 OAuth 2.0 Device Authorization token endpoint once (returns pending, slow_down, or accessToken). */
export async function pollDeviceCodeOAuth(
  input: { readonly tokenUrl: string; readonly clientId: string; readonly deviceCode: string },
  fetchImpl: FetchLike = fetch,
): Promise<
  | { readonly status: 'authorized'; readonly accessToken: string; readonly tokenType?: string | undefined; readonly scope?: string | undefined }
  | { readonly status: 'pending' | 'slow_down' | 'expired' | 'denied'; readonly error?: string | undefined }
> {
  const parsedTokenUrl = fetchImpl === fetch
    ? await assertSafePublicHttpUrlResolved(input.tokenUrl.trim())
    : assertSafePublicHttpUrl(input.tokenUrl.trim());
  if (parsedTokenUrl.protocol !== 'https:') {
    throw new Error('OAuth tokenUrl must use https://');
  }
  const resp = await fetchImpl(parsedTokenUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: input.clientId,
      device_code: input.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok && resp.status !== 400) throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  const data = (await resp.json().catch(() => null)) as { access_token?: string; token_type?: string; scope?: string; error?: string; error_description?: string } | null;
  if (!data || (!resp.ok && typeof data.error !== 'string')) {
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  if (data.access_token) {
    return {
      status: 'authorized',
      accessToken: data.access_token,
      ...(data.token_type ? { tokenType: data.token_type } : {}),
      ...(data.scope ? { scope: data.scope } : {}),
    };
  }
  if (data.error === 'authorization_pending') return { status: 'pending' };
  if (data.error === 'slow_down') return { status: 'slow_down' };
  if (data.error === 'expired_token') return { status: 'expired', error: data.error_description ?? 'Device code expired' };
  return { status: 'denied', error: data.error_description ?? data.error ?? 'Authorization denied' };
}

/** Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub / OpenAI device auth). */
export async function startDeviceCodeOAuth(
  input: { readonly deviceAuthUrl: string; readonly clientId: string; readonly scope?: string | undefined },
  fetchImpl: FetchLike = fetch,
): Promise<{ readonly deviceCode: string; readonly userCode: string; readonly verificationUri: string; readonly intervalSec: number; readonly expiresInSec: number }> {
  const parsedAuthUrl = fetchImpl === fetch
    ? await assertSafePublicHttpUrlResolved(input.deviceAuthUrl.trim())
    : assertSafePublicHttpUrl(input.deviceAuthUrl.trim());
  if (parsedAuthUrl.protocol !== 'https:') {
    throw new Error('OAuth deviceAuthUrl must use https://');
  }
  const resp = await fetchImpl(parsedAuthUrl.toString(), {
    method: 'POST',
    redirect: 'error',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: input.clientId, ...(input.scope ? { scope: input.scope } : {}) }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`OAuth device code request failed: HTTP ${resp.status}`);
  const data = (await resp.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error('OAuth device code response missing required fields');
  }
  const parsedVerify = fetchImpl === fetch
    ? await assertSafePublicHttpUrlResolved(data.verification_uri)
    : assertSafePublicHttpUrl(data.verification_uri);
  if (parsedVerify.protocol !== 'https:') {
    throw new Error('OAuth verification_uri must use https://');
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: parsedVerify.toString(),
    intervalSec: data.interval ?? 5,
    expiresInSec: data.expires_in ?? 900,
  };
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
  retryOpts: { readonly maxRetries: number; readonly baseDelayMs: number } = { maxRetries: 2, baseDelayMs: 250 },
  geminiCache?: GeminiExplicitCacheManager,
  secretValues?: readonly string[] | undefined,
): Promise<ParsedLlmResponse> {
  const modelId = stripProviderPrefix(model);
  const url = `${endpoint.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
  const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');

  // Proper Gemini multi-turn encoding: functionCall on model turns, functionResponse on tool turns, inlineData for images
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>; } catch { /* ignore */ }
        parts.push({ functionCall: { name: tc.name, args } });
      }
      if (parts.length === 0) parts.push({ text: '' });
      contents.push({ role: 'model', parts });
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
      if (prev && prev.role === 'user' && prev.parts.some((p) => 'functionResponse' in p)) {
        prev.parts.push(...toolParts);
      } else {
        contents.push({ role: 'user', parts: toolParts });
      }
    } else {
      const parts: Array<Record<string, unknown>> = [{ text: m.content }];
      for (const att of m.attachments ?? []) {
        if ((att.mimeType.startsWith('image/') || att.mimeType === 'application/pdf') && att.dataBase64) {
          parts.push({ inlineData: { mimeType: att.mimeType, data: att.dataBase64 } });
        } else if (att.path) {
          parts.push({ text: `[Attached file: ${att.name} (${att.mimeType}) at ${att.path}]` });
        }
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
    ...(endpoint.headers ?? {}),
  };
  if (endpoint.apiKey) headers['x-goog-api-key'] = endpoint.apiKey;
  const thinkingBudget = reasoningEffort ? REASONING_BUDGET_TOKENS[reasoningEffort] : 0;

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
      })
    : undefined;

  const buildGeminiBody = (cacheName: string | undefined): Record<string, unknown> => ({
    ...(cacheName ? { cachedContent: cacheName } : {}),
    ...(!cacheName && systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(thinkingBudget > 0 ? { generationConfig: { thinkingConfig: { thinkingBudget } } } : {}),
    ...(!cacheName && geminiToolsPayload ? { tools: geminiToolsPayload } : {}),
  });

  const allSecrets = collectEndpointSecrets(endpoint, secretValues);
  let resp: Response;
  try {
    resp = await fetchWithRetry(
      fetchImpl,
      url,
      { method: 'POST', headers, signal, body: JSON.stringify(buildGeminiBody(cachedContentName)) },
      { ...retryOpts, signal, label: 'Gemini', secretValues: allSecrets },
    );
  } catch (err) {
    if (
      cachedContentName
      && err instanceof ProviderHttpError
      && (err.statusCode === 404 || (err.statusCode === 400 && /cachedContent|cached_content/i.test(err.body)))
    ) {
      geminiCache?.invalidateByResource(cachedContentName);
      resp = await fetchWithRetry(
        fetchImpl,
        url,
        { method: 'POST', headers, signal, body: JSON.stringify(buildGeminiBody(undefined)) },
        { ...retryOpts, signal, label: 'Gemini', secretValues: allSecrets },
      );
    } else {
      throw err;
    }
  }

  let text = '';
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let finishReason: string | undefined;
  const consumeChunk = (chunk: {
    candidates?: Array<{
      finishReason?: string;
      content?: { parts?: Array<{ text?: string; thought?: boolean; functionCall?: { name?: string; args?: Record<string, unknown> } }> };
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
  }): void => {
    if (chunk.candidates?.[0]?.finishReason) finishReason = chunk.candidates[0].finishReason;
    for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
      if (part.text) {
        if (part.thought) {
          callbacks.onThinkingDelta?.(part.text);
        } else {
          text += part.text;
          callbacks.onDelta(part.text);
        }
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
      cacheReadTokens = chunk.usageMetadata.cachedContentTokenCount ?? cacheReadTokens;
    }
  };
  if (resp.body && (resp.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await readSseLines(resp.body, (data) => {
      try { consumeChunk(JSON.parse(data) as Parameters<typeof consumeChunk>[0]); } catch { /* ignore */ }
    });
  } else {
    const json = (await resp.json()) as Parameters<typeof consumeChunk>[0] | Array<Parameters<typeof consumeChunk>[0]>;
    for (const item of Array.isArray(json) ? json : [json]) consumeChunk(item);
  }
  const freshInput = Math.max(0, inputTokens - cacheReadTokens);
  return {
    text,
    toolCalls,
    ...(finishReason ? { finishReason } : {}),
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      costUsd: providerCostOrFallback(model, { inputTokens: freshInput, outputTokens, cacheReadTokens }),
    },
  };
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
    this.vertexAuth = new GoogleVertexAuthManager({
      env: options.env,
      fetchImpl: options.fetchImpl,
    });
    this.codexAuth = new OpenAiCodexAuthManager({
      fetchImpl: options.fetchImpl,
      onTokensUpdated: (bundle: CodexTokenBundle) => {
        this.options.secretWriter?.('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken);
        if (bundle.refreshToken) {
          this.options.secretWriter?.('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken);
        }
      },
    });
    this.copilotAuth = new GitHubCopilotSessionManager({
      fetchImpl: options.fetchImpl,
      ...(options.fetchImpl && options.fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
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
    const rawBaseUrl = (spec.baseUrlEnv ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
    const apiKey = lookupCredential(spec.apiKeyEnv, env, this.options.secretResolver)
      ?? lookupCredential(spec.altApiKeyEnv, env, this.options.secretResolver);
    const fetchImpl = this.options.fetchImpl ?? fetch;
    try {
      // Amazon Bedrock control-plane model & inference-profile discovery (SigV4 or Bearer)
      if (spec.id === 'amazon-bedrock' || spec.id === 'amazon-bedrock-mantle') {
        const region = env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1';
        const bearerToken = lookupCredential('AWS_BEARER_TOKEN_BEDROCK', env, this.options.secretResolver);
        const accessKeyId = lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver);
        const secretAccessKey = lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver);
        const sessionToken = lookupCredential('AWS_SESSION_TOKEN', env, this.options.secretResolver);
        if (bearerToken || (accessKeyId && secretAccessKey)) {
          const listed = await listBedrockModels({
            region,
            bearerToken,
            awsCredentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
            fetchImpl,
            ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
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
          baseUrlOverride: env['ANTHROPIC_VERTEX_BASE_URL'],
          fetchImpl,
          ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
        });
        return listed.length > 0 ? listed : [...spec.defaultModels];
      }
      const safeBase = await assertSafeServiceBaseUrlResolved(rawBaseUrl, `Provider "${spec.id}" baseUrl`, {
        ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
      });
      if (spec.protocol === 'anthropic') {
        const resp = await fetchImpl(`${safeBase.replace(/\/$/, '')}/v1/models`, {
          redirect: 'error',
          headers: {
            accept: 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!resp.ok) return [...spec.defaultModels];
        const data = (await readBoundedJsonStrict(resp, 512 * 1024, 'Anthropic models')) as { data?: Array<{ id?: string }> };
        const ids = (data.data ?? [])
          .map((m) => (typeof m.id === 'string' ? m.id.trim() : ''))
          .filter(Boolean)
          .slice(0, 100)
          .map((id) => (id.includes('/') ? id : `${spec.id}/${id}`));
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
        if (!resp.ok) return [...spec.defaultModels];
        const data = (await readBoundedJsonStrict(resp, 512 * 1024, 'Gemini models')) as { models?: Array<{ name?: string }> };
        const ids = (data.models ?? [])
          .map((m) => (typeof m.name === 'string' ? m.name.replace(/^models\//, '').trim() : ''))
          .filter((id) => Boolean(id) && !id.startsWith('embedding'))
          .slice(0, 100)
          .map((id) => (id.includes('/') ? id : `${spec.id}/${id}`));
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      let effectiveBase = safeBase;
      let effectiveToken = apiKey;
      const extraHeaders: Record<string, string> = {};
      if (spec.id === 'github-copilot' && apiKey) {
        const session = await this.copilotAuth.resolveSession(apiKey);
        effectiveToken = session.token;
        effectiveBase = await assertSafeServiceBaseUrlResolved(session.apiBaseUrl, 'GitHub Copilot API baseUrl', {
          ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
        });
        extraHeaders['Editor-Version'] = 'GoodVibes/4.0.0';
        extraHeaders['Editor-Plugin-Version'] = 'copilot-chat/0.26.0';
        extraHeaders['Copilot-Integration-Id'] = 'vscode-chat';
      }
      if (Object.keys(extraHeaders).length === 0) {
        const discovered = await discoverOpenAiModels(effectiveBase, {
          apiKey: effectiveToken,
          timeoutMs: 8_000,
          maxModels: 100,
          fetchImpl,
        });
        const ids = discovered.map((id) => (id.includes('/') ? id : `${spec.id}/${id}`));
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      const resp = await fetchImpl(`${effectiveBase.replace(/\/$/, '')}/models`, {
        redirect: 'error',
        headers: { accept: 'application/json', ...extraHeaders, ...(effectiveToken ? { authorization: `Bearer ${effectiveToken}` } : {}) },
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok) return [...spec.defaultModels];
      const data = (await readBoundedJsonStrict(resp, 512 * 1024, 'Provider models')) as { data?: Array<{ id?: string }> };
      const ids = (data.data ?? [])
        .map((m) => (typeof m.id === 'string' ? m.id.trim() : ''))
        .filter(Boolean)
        .slice(0, 100)
        .map((id) => (id.includes('/') ? id : `${spec.id}/${id}`));
      return ids.length > 0 ? ids : [...spec.defaultModels];
    } catch {
      return [...spec.defaultModels];
    }
  }

  /** Resolve a live endpoint for `model`, transparently exchanging GitHub Copilot OAuth tokens when needed. */
  private async resolveLiveEndpoint(
    model: string,
    env: Readonly<Record<string, string | undefined>>,
    fetchImpl: FetchLike,
  ): Promise<NativeProviderEndpoint | undefined> {
    const customResolved = this.options.resolveEndpoint?.(model);
    let ep: NativeProviderEndpoint | undefined = customResolved;
    if (!ep) {
      const slash = model.indexOf('/');
      const prefix = slash > 0 ? model.slice(0, slash).toLowerCase() : '';
      const custom = prefix && !BUILTIN_PROVIDER_MAP.has(prefix)
        ? this.loadCustomProviders().find((p) => p.id === prefix)
        : undefined;
      if (custom) {
        const apiKey = lookupCredential(custom.apiKeyEnv, env, this.options.secretResolver) ?? (custom.localOnly ? 'local' : undefined);
        if (apiKey) {
          ep = {
            kind: custom.protocol === 'anthropic' ? 'anthropic' : custom.protocol === 'gemini' ? 'google' : 'openai',
            baseUrl: custom.defaultBaseUrl,
            apiKey,
          };
        }
      }
    }
    if (!ep) {
      ep = defaultResolveEndpoint(model, env, this.options.secretResolver);
    }
    const lowerModel = model.toLowerCase();

    // Derive region-specific Amazon Bedrock runtime base URL when not overridden via custom resolveEndpoint
    if (ep && !customResolved && (lowerModel.startsWith('amazon-bedrock/') || lowerModel.startsWith('amazon-bedrock-mantle/'))) {
      const isMantle = lowerModel.startsWith('amazon-bedrock-mantle/');
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      const override = isMantle
        ? (env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim())
        : (env['BEDROCK_BASE_URL']?.trim() || env['AWS_BEDROCK_BASE_URL']?.trim());
      ep = { ...ep, baseUrl: resolveBedrockRuntimeBaseUrl(region, isMantle, override) };
    }
    if (ep) {
      const safeBase = await assertSafeServiceBaseUrlResolved(ep.baseUrl, `Provider endpoint for "${model}"`, {
        ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
      });
      ep = { ...ep, baseUrl: safeBase };
    }

    // Amazon Bedrock AWS SigV4 fallback when AWS_BEARER_TOKEN_BEDROCK is absent
    if (ep && (lowerModel.startsWith('amazon-bedrock/') || lowerModel.startsWith('amazon-bedrock-mantle/')) && !ep.apiKey) {
      const isMantle = lowerModel.startsWith('amazon-bedrock-mantle/');
      const accessKeyId = lookupCredential('AWS_ACCESS_KEY_ID', env, this.options.secretResolver);
      const secretAccessKey = lookupCredential('AWS_SECRET_ACCESS_KEY', env, this.options.secretResolver);
      const sessionToken = lookupCredential('AWS_SESSION_TOKEN', env, this.options.secretResolver);
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      if (accessKeyId && secretAccessKey) {
        return {
          ...ep,
          apiKey: 'sigv4',
          awsSigV4: {
            accessKeyId,
            secretAccessKey,
            sessionToken,
            region,
            service: isMantle ? 'bedrock-mantle' : 'bedrock',
          },
        };
      }
    }

    // Anthropic on Google Vertex: resolve OAuth access token from ADC (authorized_user / service_account)
    if (ep && lowerModel.startsWith('anthropic-vertex/')) {
      const region = assertValidCloudRegion(
        ep.vertexRegion ?? (env['GOOGLE_CLOUD_LOCATION']?.trim() || env['CLOUD_ML_REGION']?.trim() || 'global'),
        'Vertex region',
      );
      const vertexBase = customResolved
        ? ep.baseUrl
        : await assertSafeServiceBaseUrlResolved(
            resolveVertexBaseUrl(region, env['ANTHROPIC_VERTEX_BASE_URL']),
            'Vertex AI base URL',
            { ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}) },
          );
      const hasAdcConfig = Boolean(env['GOOGLE_APPLICATION_CREDENTIALS']?.trim())
        || existsSync(resolveWellKnownAdcPath(env));
      if (!ep.apiKey && !hasAdcConfig) {
        return { ...ep, baseUrl: vertexBase, vertexRegion: region };
      }
      const token = await this.vertexAuth.getAccessToken(ep.apiKey);
      const projectId = ep.vertexProjectId ?? token.projectId ?? resolveVertexProjectId(env);
      return {
        ...ep,
        baseUrl: vertexBase,
        apiKey: token.accessToken,
        ...(projectId ? { vertexProjectId: projectId } : {}),
        vertexRegion: region,
      };
    }

    // OpenAI ChatGPT / Codex OAuth subscription silent refresh + JWT chatgpt-account-id header
    if (ep && lowerModel.startsWith('openai-codex/') && ep.apiKey) {
      const refreshToken = lookupCredential('OPENAI_CODEX_REFRESH_TOKEN', env, this.options.secretResolver);
      const fresh = await this.codexAuth.resolveFreshToken({
        accessToken: ep.apiKey,
        ...(refreshToken ? { refreshToken } : {}),
      });
      const accountId = extractChatGptAccountId(fresh.accessToken);
      return {
        ...ep,
        apiKey: fresh.accessToken,
        headers: {
          ...ep.headers,
          originator: 'goodvibes',
          'OpenAI-Beta': 'responses=experimental',
          ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
        },
      };
    }

    // GitHub Copilot multi-domain session exchange + proxy-ep allowlist + 403/404 direct fallback
    if (ep && lowerModel.startsWith('github-copilot/') && ep.apiKey) {
      const session = await this.copilotAuth.resolveSession(ep.apiKey);
      const dynamicBase = await assertSafeServiceBaseUrlResolved(session.apiBaseUrl, 'GitHub Copilot API baseUrl', {
        ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
      });
      const isCopilotClaude = /^github-copilot\/claude-/i.test(model);
      return {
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
      };
    }
    return ep;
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
    return [...BUILTIN_PROVIDERS, ...this.loadCustomProviders()].map((p) => {
      const hasKey = Boolean(
        lookupCredential(p.apiKeyEnv, env, this.options.secretResolver)
        || lookupCredential(p.altApiKeyEnv, env, this.options.secretResolver)
        || (p.localOnly && p.baseUrlEnv && env[p.baseUrlEnv])
        || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && hasAwsSigV4)
        || (p.id === 'anthropic-vertex' && hasGoogleAdc),
      );
      return { ...p, configured: hasKey };
    });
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

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const maxRounds = this.options.maxToolRounds ?? 24;
    const maxParallelToolCalls = Math.max(1, this.options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS);
    const maxChars = this.options.maxContextChars ?? 160_000;
    const retryOpts = {
      maxRetries: this.options.maxRetries ?? 2,
      baseDelayMs: this.options.retryBaseDelayMs ?? 250,
    };
    let activeModel = sessionOpts.model ?? 'openai/gpt-4.1';
    let currentResolvedModel = activeModel;
    const reasoningEffort = sessionOpts.reasoningEffort;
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
    const errorBreaker = new ConsecutiveErrorBreaker();
    const compactionManager = new CompactionManager({
      sessionId: sessionOpts.sessionId,
      contextWindow: () => this.contextWindows.resolve(currentResolvedModel).tokens,
      snapshotStore: this.compactionSnapshots,
    });
    const trackedReadFiles = new Set<string>();
    const trackedModifiedFiles = new Set<string>();

    let lastWarmEndpoint: { ep: NativeProviderEndpoint; model: string } | null = null;
    const cacheWarmer = this.options.promptCacheWarming?.enabled
      ? new PromptCacheWarmer({
          settings: this.options.promptCacheWarming,
          shouldWarm: () => {
            if (currentAbort !== null) return 'in-flight';
            if (reasoningEffort && reasoningEffort !== 'none') return 'unreplayable-thinking';
            if (!lastWarmEndpoint || lastWarmEndpoint.ep.kind !== 'anthropic' || !history.some((m) => m.role !== 'system')) return 'skipped';
            const tailMsg = history[history.length - 1];
            if (tailMsg?.role === 'assistant' && tailMsg.toolCalls && tailMsg.toolCalls.length > 0) return 'skipped';
            return null;
          },
          getCacheableTokens: () => estimateConversationTokens(history as readonly CompactableMessage[]),
          ping: async (warmSignal) => {
            if (!lastWarmEndpoint) return { cacheHit: false };
            const { ep, model: mdl } = lastWarmEndpoint;
            if (ep.kind !== 'anthropic') return { cacheHit: false };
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
                  providerId: mdl.includes('/') ? mdl.slice(0, mdl.indexOf('/')).toLowerCase() : ep.kind,
                  maxTokensOverride: 1,
                },
                this.options.secretValuesProvider?.(),
              );
              return { cacheHit: (warmRes.usage?.cacheReadTokens ?? 0) > 0 };
            } catch {
              return { cacheHit: false };
            }
          },
        })
      : undefined;
    if (cacheWarmer) this.activeWarmers.add(cacheWarmer);

    const session: DriverSession = {
      driverId: 'native',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (errorBreaker.consecutiveErrors >= CONSECUTIVE_ERROR_BREAK) {
          throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
        }
        cacheWarmer?.pause();

        turnBookmarks.push(history.length);
        history.push({
          role: 'user',
          content: prompt,
          ...(callbacks.attachments && callbacks.attachments.length > 0 ? { attachments: callbacks.attachments } : {}),
        });

        const dynamicFallbacks = typeof this.options.fallbackModels === 'function'
          ? this.options.fallbackModels()
          : (this.options.fallbackModels ?? []);
        const candidateModels = [activeModel, ...dynamicFallbacks.filter((m) => m !== activeModel)];
        let resolvedModel = activeModel;
        let endpoint: NativeProviderEndpoint | undefined;
        let firstUnhealthyReady: { ep: NativeProviderEndpoint; model: string } | undefined;
        let firstUnauthenticated: { ep: NativeProviderEndpoint; model: string; spec?: BuiltinProviderSpec | undefined } | undefined;
        let firstEndpointError: unknown;
        for (const cand of candidateModels) {
          let ep: NativeProviderEndpoint | undefined;
          try {
            ep = await this.resolveLiveEndpoint(cand, env, fetchImpl);
          } catch (epErr) {
            if (!firstEndpointError) firstEndpointError = epErr;
            continue;
          }
          if (!ep) continue;
          const candPrefix = cand.includes('/') ? cand.slice(0, cand.indexOf('/')).toLowerCase() : '';
          const spec = BUILTIN_PROVIDER_MAP.get(candPrefix) ?? this.loadCustomProviders().find((p) => p.id === candPrefix);
          const isReady = Boolean(ep.apiKey) || Boolean(this.options.resolveEndpoint) || Boolean(spec?.localOnly) || ep.kind === 'ollama';
          if (isReady) {
            const provKey = candPrefix || ep.kind;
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
        if (!endpoint && firstUnhealthyReady) {
          endpoint = firstUnhealthyReady.ep;
          resolvedModel = firstUnhealthyReady.model;
        }
        if (!endpoint && firstUnauthenticated) {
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
          if (firstEndpointError instanceof Error) throw firstEndpointError;
          throw new Error(`No provider endpoint configured for model "${activeModel}"`);
        }
        currentResolvedModel = resolvedModel;
        lastWarmEndpoint = { ep: endpoint, model: resolvedModel };

        let totalInput = 0;
        let totalOutput = 0;
        let totalCacheRead = 0;
        let totalCostUsd = 0;
        let fullText = '';
        let contextOverflowRetried = false;
        let completionRepairsUsed = 0;
        let pendingRepairContext: string | undefined;

        const localAbort = new AbortController();
        currentAbort = localAbort;
        const onOuterAbort = (): void => localAbort.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });

        const providerIdFor = (mdl: string, ep: NativeProviderEndpoint): string =>
          mdl.includes('/') ? mdl.slice(0, mdl.indexOf('/')).toLowerCase() : ep.kind;

        const resolveJudgmentPort = (): JudgmentPort | undefined =>
          typeof this.options.judgmentPort === 'function' ? this.options.judgmentPort() : this.options.judgmentPort;

        const invokeWithEndpoint = async (
          ep: NativeProviderEndpoint,
          mdl: string,
          msgs: readonly ConversationMessage[],
          toolList: readonly CoreToolDefinition[],
          cbs: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
          extra?: { readonly noCacheWrite?: boolean | undefined },
        ): Promise<ParsedLlmResponse> => {
          const provId = providerIdFor(mdl, ep);
          const extraSecrets = this.options.secretValuesProvider?.();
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
              localAbort.signal,
              fetchImpl,
              reasoningEffort,
              retryOpts,
              {
                config: this.options.cacheConfig,
                recentCacheHitRate: this.cacheHits.getMetrics().turnsRecorded > 0 ? this.cacheHits.getHitRate() : undefined,
                noCacheWrite: extra?.noCacheWrite,
                providerId: provId,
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
              localAbort.signal,
              fetchImpl,
              reasoningEffort,
              retryOpts,
              extra?.noCacheWrite ? undefined : this.geminiCache,
              extraSecrets,
            );
          }
          if (epWithSession.kind === 'openai-responses') {
            return callOpenAiResponses(
              epWithSession,
              mdl,
              msgs,
              toolList,
              cbs,
              localAbort.signal,
              fetchImpl,
              reasoningEffort,
              retryOpts,
              { noCacheWrite: extra?.noCacheWrite },
              extraSecrets,
            );
          }
          return callOpenAiCompatible(
            epWithSession,
            mdl,
            msgs,
            toolList,
            cbs,
            localAbort.signal,
            fetchImpl,
            reasoningEffort,
            retryOpts,
            { noCacheWrite: extra?.noCacheWrite, sessionId: sessionOpts.sessionId, providerId: provId },
            extraSecrets,
          );
        };

        try {
          for (let round = 0; round < maxRounds; round += 1) {
            const activeRepairContext = pendingRepairContext;
            pendingRepairContext = undefined;

            if (localAbort.signal.aborted) {
              return {
                content: fullText,
                cancelled: true,
                usage: {
                  inputTokens: totalInput,
                  outputTokens: totalOutput,
                  cacheReadTokens: totalCacheRead,
                  costUsd: totalCostUsd,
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
            const charBudgetExceeded = history.reduce((sum, m) => sum + m.content.length, 0) > maxChars;
            if (autoDecision.shouldCompact || charBudgetExceeded) {
              const routed = routeCompactionStrategy({
                contextWindow: resolvedWindow,
                messageCount: history.length,
              });
              if (routed) {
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
                            { noCacheWrite: true },
                          );
                          return dRes.text;
                        }
                      : undefined,
                  });
                  history.splice(0, history.length, ...(outcome.messages as ConversationMessage[]));
                  turnBookmarks.length = 0;
                } catch {
                  // Fallback mechanical trim if quality guard or small history declined compaction
                  if (charBudgetExceeded) {
                    const fallbackCompacted = compactConversationHistory(history, maxChars);
                    history.splice(0, history.length, ...fallbackCompacted);
                    turnBookmarks.length = 0;
                  }
                }
              }
            }

            const tools = this.options.tools.list();
            const llmCallbacks = { onDelta: callbacks.onDelta, onThinkingDelta: callbacks.onThinkingDelta };

            let res: ParsedLlmResponse;
            try {
              res = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks);
              this.providerHealth.recordCallOutcome(providerIdFor(resolvedModel, endpoint));
              errorBreaker.recordSuccess();
            } catch (primaryErr) {
              const primaryProv = providerIdFor(resolvedModel, endpoint);
              let recoveredFromPrimary: ParsedLlmResponse | undefined;
              let effectivePrimaryErr: unknown = primaryErr;

              // 1a. OpenAI Codex 401/403 post-rejection token refresh backstop (single retry)
              if (
                resolvedModel.toLowerCase().startsWith('openai-codex/')
                && primaryErr instanceof ProviderHttpError
                && (primaryErr.statusCode === 401 || primaryErr.statusCode === 403)
                && endpoint.apiKey
              ) {
                const refreshToken = lookupCredential('OPENAI_CODEX_REFRESH_TOKEN', env, this.options.secretResolver);
                const refreshed = await this.codexAuth.refreshAfterRejection(endpoint.apiKey, {
                  accessToken: endpoint.apiKey,
                  ...(refreshToken ? { refreshToken } : {}),
                });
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
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks);
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                } else if (refreshed.status === 'session-dead') {
                  effectivePrimaryErr = new ProviderHttpError(refreshed.reason, { statusCode: 401 });
                }
              } else if (
                // 1b. Anthropic Vertex 401 token invalidation + single refresh retry
                resolvedModel.toLowerCase().startsWith('anthropic-vertex/')
                && primaryErr instanceof ProviderHttpError
                && primaryErr.statusCode === 401
              ) {
                this.vertexAuth.invalidate();
                const refreshedEp = await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl).catch(() => undefined);
                if (refreshedEp?.apiKey && refreshedEp.apiKey !== endpoint.apiKey) {
                  endpoint = refreshedEp;
                  lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                  try {
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks);
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                }
              } else if (isContextSizeExceededError(primaryErr) && !contextOverflowRetried) {
                // 2. Reactive HTTP 400/413/422 context-length error learning + immediate compaction retry
                contextOverflowRetried = true;
                const errText = primaryErr instanceof ProviderHttpError
                  ? `${primaryErr.message} ${primaryErr.body}`
                  : (primaryErr instanceof Error ? primaryErr.message : String(primaryErr));
                const statedLimit = extractStatedContextLimit(errText);
                if (statedLimit !== null) {
                  this.contextWindows.recordContextWindowRejection(resolvedModel, statedLimit);
                }
                try {
                  const reactiveOutcome = await compactionManager.run({
                    messages: history as readonly CompactableMessage[],
                    strategy: 'reactive',
                    trigger: 'prompt_too_long',
                    judgmentPort: resolveJudgmentPort(),
                    trackedModifiedFiles: [...trackedModifiedFiles],
                    trackedReadFiles: [...trackedReadFiles],
                    signal: localAbort.signal,
                  });
                  history.splice(0, history.length, ...(reactiveOutcome.messages as ConversationMessage[]));
                  turnBookmarks.length = 0;
                  recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, history, tools, llmCallbacks);
                  this.providerHealth.recordCallOutcome(primaryProv);
                  errorBreaker.recordSuccess();
                } catch {
                  // Fall through to model fallback chain or primary error reporting if history cannot be compacted further
                }
              }

              if (recoveredFromPrimary) {
                res = recoveredFromPrimary;
              } else {
                this.providerHealth.recordCallOutcome(primaryProv, effectivePrimaryErr);
                const remainingFallbacks = candidateModels.filter((m) => m !== resolvedModel);
                let recovered: ParsedLlmResponse | undefined;
                const fallbackErrors: string[] = [];
                for (const fbModel of remainingFallbacks) {
                  if (localAbort.signal.aborted) break;
                  const fbEp = await this.resolveLiveEndpoint(fbModel, env, fetchImpl).catch(() => undefined);
                  if (!fbEp) {
                    fallbackErrors.push(`${fbModel}: unconfigured`);
                    continue;
                  }
                  const fbPrefix = fbModel.includes('/') ? fbModel.slice(0, fbModel.indexOf('/')).toLowerCase() : '';
                  const fbSpec = BUILTIN_PROVIDER_MAP.get(fbPrefix) ?? this.loadCustomProviders().find((p) => p.id === fbPrefix);
                  const fbReady = Boolean(fbEp.apiKey) || Boolean(this.options.resolveEndpoint) || Boolean(fbSpec?.localOnly) || fbEp.kind === 'ollama';
                  if (!fbReady) {
                    fallbackErrors.push(`${fbModel}: missing credentials`);
                    continue;
                  }
                  try {
                    recovered = await invokeWithEndpoint(fbEp, fbModel, history, tools, llmCallbacks);
                    endpoint = fbEp;
                    resolvedModel = fbModel;
                    currentResolvedModel = fbModel;
                    lastWarmEndpoint = { ep: fbEp, model: fbModel };
                    this.providerHealth.recordCallOutcome(providerIdFor(fbModel, fbEp));
                    errorBreaker.recordSuccess();
                    break;
                  } catch (fbErr) {
                    this.providerHealth.recordCallOutcome(providerIdFor(fbModel, fbEp), fbErr);
                    fallbackErrors.push(`${fbModel}: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`);
                  }
                }
                if (!recovered) {
                  const breakerState = errorBreaker.recordAllFailed();
                  if (breakerState === 'break') {
                    throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
                  }
                  if (breakerState === 'warn') {
                    callbacks.onThinkingDelta?.(`[Provider warning: ${errorBreaker.consecutiveErrors} consecutive failures; one more will trip the circuit breaker]`);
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

            if (res.text) fullText += res.text;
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
              totalCostUsd += roundCost;
              this.contextWindows.recordAcceptedInputTokens(resolvedModel, res.usage.inputTokens);
              this.cacheHits.recordTurn({
                inputTokens: roundFreshInput,
                cacheReadTokens: roundCacheRead,
                cacheWriteTokens: roundCacheWrite,
                cacheWriteLongTokens: roundCacheWriteLong,
              });
              callbacks.onUsage?.({
                inputTokens: totalInput,
                outputTokens: totalOutput,
                cacheReadTokens: totalCacheRead,
                costUsd: totalCostUsd,
              });
            }

            // Response-completion repair loop: handle truncated output (max_tokens/length) or malformed tool JSON
            const truncated = res.finishReason === 'max_tokens' || res.finishReason === 'length' || res.finishReason === 'MAX_TOKENS';
            const hasMalformedToolJson = res.toolCalls.some((tc) => tc.malformedArgs === true);
            if (
              completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
              && ((truncated && res.toolCalls.length === 0 && res.text.length > 0) || hasMalformedToolJson)
            ) {
              completionRepairsUsed += 1;
              pendingRepairContext = `repair-round-${completionRepairsUsed}`;
              if (hasMalformedToolJson) {
                history.push({
                  role: 'assistant',
                  content: res.text,
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
                history.push({
                  role: 'user',
                  content: '[Completion Repair] One or more tool call arguments contained invalid JSON. Re-emit the intended tool call(s) with strictly valid JSON arguments.',
                });
                continue;
              }
              history.push({
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              history.push({
                role: 'user',
                content: '[Completion Repair] Your previous response was truncated at the token limit. Continue seamlessly from exactly where you stopped without repeating earlier text.',
              });
              continue;
            }

            if (res.toolCalls.length === 0) {
              history.push({
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              if (steerQueue.length > 0) continue;
              cacheWarmer?.touch();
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
              })),
            });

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
            const toolResultsByIndex = new Array<ConversationMessage | undefined>(preparedCalls.length);

            try {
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
                        let approved = false;
                        try {
                          approved = await callbacks.onApproval({
                            callId: item.callId,
                            toolName: tool.name,
                            riskClass: tool.riskClass,
                            summary: desc.label,
                            command: desc.command,
                            targetPaths: desc.targetPaths,
                          });
                        } catch (approvalErr) {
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
                        if (!approved) {
                          callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Denied by policy or operator');
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: 'Tool execution denied by policy or operator.',
                          };
                          return;
                        }

                        const releaseLane = await admittedLanes.enter(lane);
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
                          const toolOut = await tool.execute(data, {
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
                          for (const p of desc.targetPaths ?? []) {
                            if (tool.riskClass === 'read') trackedReadFiles.add(p);
                            else if (tool.riskClass === 'write') trackedModifiedFiles.add(p);
                          }
                          const extraSecrets = this.options.secretValuesProvider?.();
                          const safeDetail = (toolOut.summary ?? desc.detail)
                            ? redactLocalText((toolOut.summary ?? desc.detail)!, extraSecrets)
                            : undefined;
                          const safeError = toolOut.error ? redactLocalText(toolOut.error, extraSecrets) : undefined;
                          callbacks.onToolResult(
                            item.callId,
                            toolOut.ok ? 'done' : 'error',
                            safeDetail,
                            safeError,
                          );
                          const baseToolContent = toolOut.ok
                            ? toolOut.output
                            : `Error: ${toolOut.error ?? 'failed'}\n${toolOut.output}`;
                          const rawToolContent =
                            item.unknownParamHints.length > 0
                              ? `${baseToolContent}\n[Parameter hints: ${item.unknownParamHints.join(' ')}]`
                              : baseToolContent;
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
                          const safeDetail = desc.detail ? redactLocalText(desc.detail, extraSecrets) : undefined;
                          callbacks.onToolResult(item.callId, 'error', safeDetail, safeMsg);
                          toolResultsByIndex[origIdx] = {
                            role: 'tool',
                            toolCallId: item.callId,
                            toolName: tool.name,
                            content: `Error: ${safeMsg}`,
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
              for (let idx = 0; idx < preparedCalls.length; idx += 1) {
                const existing = toolResultsByIndex[idx];
                if (existing) {
                  history.push(existing);
                } else {
                  const item = preparedCalls[idx]!;
                  const toolName = item.kind === 'error' ? item.toolName : item.tool.name;
                  if (item.kind === 'ready') {
                    callbacks.onToolResult(item.callId, 'cancelled', undefined, 'Turn aborted');
                  }
                  history.push({
                    role: 'tool',
                    toolCallId: item.callId,
                    toolName,
                    content: 'Tool execution cancelled.',
                  });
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
              costUsd: totalCostUsd,
            },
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
        currentResolvedModel = model;
        lastWarmEndpoint = null;
        cacheWarmer?.pause();
      },
      rollback: async (turns: number) => {
        const count = Math.max(0, Math.min(turns, turnBookmarks.length));
        if (count === 0) return true;
        const cutIdx = turnBookmarks[turnBookmarks.length - count]!;
        history.splice(cutIdx);
        turnBookmarks.splice(turnBookmarks.length - count);
        cacheWarmer?.pause();
        return true;
      },
      stop: async () => {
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
