import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { AttachmentRecord } from '@goodvibes/contracts';
import {
  inferProviderFamily,
  type DriverSession,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  readBoundedTextStream,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { imagesOfCall, type ReadImage } from '@goodvibes/tools-core';
import { BUILTIN_PROVIDER_MAP } from './provider-catalog.ts';
import {
  BARE_MODEL_TAG_SUFFIX_RE,
  computeUsageCostUsd,
  KNOWN_COLON_PROVIDER_PREFIXES,
  type ResolvePricingOptions,
} from './catalog.ts';
import type { AwsCredentials } from './cloud-auth.ts';
import type { ContextEditEntry, ContextEditInput } from './compaction.ts';
import {
  extractErrorCodeFromBody,
  parseRetryAfterMs,
  ProviderHttpError,
} from './retry.ts';
import { boundToolImages } from './tool-round-executor.ts';

export interface NativePriorHistoryToolEntry {
  readonly callId: string;
  readonly toolName: string;
  readonly label?: string | undefined;
  readonly detail?: string | undefined;
  readonly status?: 'running' | 'done' | 'error' | 'cancelled' | undefined;
  readonly error?: string | undefined;
  readonly arguments?: string | undefined;
}

export interface NativePriorHistoryMessage {
  readonly id?: string | undefined;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  readonly tools?: readonly NativePriorHistoryToolEntry[] | undefined;
  readonly toolCallId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolCalls?: ConversationMessage['toolCalls'];
  readonly isError?: boolean | undefined;
}

export interface NativeDriverSession extends DriverSession {
  setReasoningEffort(effort: string | undefined): void;
  addContextEdit?(edit: ContextEditInput): ContextEditEntry;
  getContextEdits?(): readonly ContextEditEntry[];
  clearContextEdits?(): void;
  replaceHistory?(messages: readonly NativePriorHistoryMessage[]): void;
  getHistoryMessageIds?(): readonly { readonly index: number; readonly id: string; readonly role: ConversationMessage['role']; readonly turnMessageId?: string | undefined }[];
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
  readonly resolvedAddresses?: readonly string[] | undefined;
  readonly localOnly?: boolean | undefined;
}

export interface ThinkingBlockRecord {
  readonly thinking: string;
  readonly signature?: string | undefined;
  readonly redacted?: boolean | undefined;
  readonly data?: string | undefined;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;


export interface ConversationMessage {
  id?: string | undefined;
  turnMessageId?: string | undefined;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  isError?: boolean | undefined;
  thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string | undefined }> | undefined;
  attachments?: readonly AttachmentRecord[] | undefined;
  images?: readonly ReadImage[] | undefined;
}

export interface TruncatedToolCallResult {
  readonly id: string;
  readonly role: 'tool';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: string;
  readonly isError: true;
}

/** True when a provider stop/finish reason indicates the assistant output hit the token length limit. */
export function isTruncatedStopReason(finishReason: string | undefined): boolean {
  if (!finishReason) return false;
  const normalized = finishReason.trim().toLowerCase();
  return normalized === 'max_tokens' || normalized === 'length' || normalized === 'max_output_tokens';
}

/**
 * Produce explicit `isError: true` tool results for every tool call emitted in a
 * length/max_tokens-truncated assistant message so truncated/salvaged arguments
 * are never executed and the model is instructed to re-issue them cleanly.
 */
export function failToolCallsFromTruncatedMessage(
  toolCalls: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  stopReason: string,
): TruncatedToolCallResult[] {
  return toolCalls.map((tc) => ({
    id: `tool_${tc.id}`,
    role: 'tool' as const,
    toolCallId: tc.id,
    toolName: tc.name,
    isError: true as const,
    content: `Error: Tool call "${tc.name}" was not executed because the assistant response hit the output length limit (stopReason: ${stopReason}). Arguments may be truncated or incomplete. Please re-issue the tool call(s) in a shorter response.`,
  }));
}

export interface ParsedLlmResponse {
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

export const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_TOTAL_STREAM_BYTES = 32 * 1024 * 1024;
export const MAX_ACCUMULATED_RESPONSE_CHARS = 16 * 1024 * 1024;
export const MAX_STREAM_TOOL_CALLS = 256;
export const MAX_STREAM_THINKING_BLOCKS = 256;
export const MAX_NON_SSE_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_HTTP_ERROR_BODY_BYTES = 64 * 1024;
export const MAX_COMPLETION_REPAIR_ROUNDS = 2;

export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function nonNegativeFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

const UNRESOLVED_SECRET_REF_RE = /^(?:(?:Bearer|Basic|Token|ApiKey)\s+)?(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const AUTH_SCHEME_SECRET_REF_RE = /^(Bearer|Basic|Token|ApiKey)(\s+)((?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):).+)$/i;

export function isUnresolvedSecretRef(value: string): boolean {
  return UNRESOLVED_SECRET_REF_RE.test(value.trim());
}

/**
 * Split an optional auth scheme prefix (`Bearer `, `Basic `, `Token `) from an unresolved
 * secret reference (`op://...`, `secret://...`, `goodvibes://...`) so resolvers receive
 * the bare ref and the scheme prefix is preserved on the resolved credential.
 */
export function splitAuthSchemeSecretRef(
  value: string,
): { readonly schemePrefix: string; readonly ref: string } | undefined {
  const match = AUTH_SCHEME_SECRET_REF_RE.exec(value.trim());
  if (!match) return undefined;
  return { schemePrefix: `${match[1]}${match[2]}`, ref: match[3]! };
}

function reapplySchemePrefix(schemePrefix: string, resolved: string): string {
  const schemeWord = schemePrefix.trim().toLowerCase();
  if (resolved.toLowerCase().startsWith(`${schemeWord} `)) {
    return resolved;
  }
  return `${schemePrefix}${resolved}`;
}

export function lookupCredential(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): string | undefined {
  if (!key) return undefined;
  const schemeSplit = splitAuthSchemeSecretRef(key);
  const lookupKey = schemeSplit ? schemeSplit.ref : key;
  try {
    const resolved = secretResolver?.(lookupKey)?.trim();
    if (resolved && !isUnresolvedSecretRef(resolved)) {
      return schemeSplit ? reapplySchemePrefix(schemeSplit.schemePrefix, resolved) : resolved;
    }
  } catch {
    // Sync resolver may throw on uncached async external refs (e.g. op://); fail closed
  }
  if (isUnresolvedSecretRef(key)) return undefined;
  const envVal = Object.hasOwn(env, key) ? env[key] : undefined;
  const fromEnv = typeof envVal === 'string' ? envVal.trim() : undefined;
  if (fromEnv) {
    if (isUnresolvedSecretRef(fromEnv)) {
      if (secretResolver) {
        const envSchemeSplit = splitAuthSchemeSecretRef(fromEnv);
        try {
          const deref = secretResolver(envSchemeSplit ? envSchemeSplit.ref : fromEnv)?.trim();
          if (deref && !isUnresolvedSecretRef(deref)) {
            return envSchemeSplit ? reapplySchemePrefix(envSchemeSplit.schemePrefix, deref) : deref;
          }
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    return fromEnv;
  }
  return undefined;
}

export async function lookupCredentialAsync(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  secretResolverAsync?: (k: string) => Promise<string | undefined>,
  secretResolver?: (k: string) => string | undefined,
): Promise<string | undefined> {
  if (!key) return undefined;
  const schemeSplit = splitAuthSchemeSecretRef(key);
  const lookupKey = schemeSplit ? schemeSplit.ref : key;
  if (secretResolverAsync) {
    try {
      const asyncVal = (await secretResolverAsync(lookupKey))?.trim();
      if (asyncVal && !isUnresolvedSecretRef(asyncVal)) {
        return schemeSplit ? reapplySchemePrefix(schemeSplit.schemePrefix, asyncVal) : asyncVal;
      }
    } catch {
      // Never fall through to sync resolver (which would re-spawn op read / throw) or forward literal refs
    }
    if (isUnresolvedSecretRef(key)) return undefined;
  } else if (secretResolver) {
    try {
      const syncVal = secretResolver(lookupKey)?.trim();
      if (syncVal && !isUnresolvedSecretRef(syncVal)) {
        return schemeSplit ? reapplySchemePrefix(schemeSplit.schemePrefix, syncVal) : syncVal;
      }
    } catch {
      // Sync resolver may throw on uncached async external refs (e.g. op://); fail closed
    }
    if (isUnresolvedSecretRef(key)) return undefined;
  } else if (isUnresolvedSecretRef(key)) {
    return undefined;
  }
  const envVal = Object.hasOwn(env, key) ? env[key] : undefined;
  const fromEnv = typeof envVal === 'string' ? envVal.trim() : undefined;
  if (fromEnv) {
    if (isUnresolvedSecretRef(fromEnv)) {
      const envSchemeSplit = splitAuthSchemeSecretRef(fromEnv);
      const envRef = envSchemeSplit ? envSchemeSplit.ref : fromEnv;
      if (secretResolverAsync) {
        try {
          const deref = (await secretResolverAsync(envRef))?.trim();
          if (deref && !isUnresolvedSecretRef(deref)) {
            return envSchemeSplit ? reapplySchemePrefix(envSchemeSplit.schemePrefix, deref) : deref;
          }
        } catch {
          return undefined;
        }
      } else if (secretResolver) {
        try {
          const deref = secretResolver(envRef)?.trim();
          if (deref && !isUnresolvedSecretRef(deref)) {
            return envSchemeSplit ? reapplySchemePrefix(envSchemeSplit.schemePrefix, deref) : deref;
          }
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    return fromEnv;
  }
  return undefined;
}

/**
 * Ensure every tool call returned by a provider has a unique non-empty `id`.
 * Local runtimes (Ollama, vLLM, llama.cpp) and some proxies emit repeated `"call_0"` IDs
 * across parallel tool calls, which otherwise causes HTTP 400 on the next turn and UI collisions.
 */
export function deduplicateToolCallIds<T extends { readonly id: string }>(
  calls: readonly T[],
  existingIds?: ReadonlySet<string>,
): T[] {
  if (calls.length === 0) return [];
  if (calls.length === 1 && (!existingIds || existingIds.size === 0) && calls[0]!.id) {
    return [...calls];
  }
  const seen = new Set<string>(existingIds);
  let hasDup = false;
  for (const call of calls) {
    if (!call.id || seen.has(call.id)) {
      hasDup = true;
      break;
    }
    seen.add(call.id);
  }
  if (!hasDup) return [...calls];
  const used = new Set<string>(existingIds);
  const nextSuffix = new Map<string, number>();
  return calls.map((call) => {
    const base = call.id || randomUUID();
    if (!used.has(base)) {
      used.add(base);
      return base === call.id ? call : { ...call, id: base };
    }
    let suffix = nextSuffix.get(base) ?? 2;
    while (used.has(`${base}_${suffix}`)) {
      suffix += 1;
    }
    const uniqueId = `${base}_${suffix}`;
    nextSuffix.set(base, suffix + 1);
    used.add(uniqueId);
    return { ...call, id: uniqueId };
  });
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

export interface LocalEnvEndpointSpec {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
}

/**
 * Parse `GOODVIBES_LOCAL_ENDPOINTS` (comma-separated OpenAI-compatible base URLs) into
 * deterministic, colon-free provider IDs (`local-endpoint-<host-port>`) shared by both
 * `ModelCatalogService` discovery and runtime endpoint resolution.
 */
export function parseLocalEnvEndpoints(
  env: Readonly<Record<string, string | undefined>>,
): readonly LocalEnvEndpointSpec[] {
  const rawList = Object.hasOwn(env, 'GOODVIBES_LOCAL_ENDPOINTS')
    ? env['GOODVIBES_LOCAL_ENDPOINTS']?.trim()
    : undefined;
  if (!rawList) return [];
  const out: LocalEnvEndpointSpec[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  let fallbackIdx = 0;
  for (const entry of rawList.split(',').map((s) => s.trim()).filter(Boolean)) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const normUrl = entry.replace(/\/+$/, '');
    const normUrlKey = normUrl.toLowerCase();
    if (seenUrls.has(normUrlKey)) continue;
    seenUrls.add(normUrlKey);
    const slug = parsed.host
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const baseId = slug ? `local-endpoint-${slug}` : `local-endpoint-${++fallbackIdx}`;
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    seenIds.add(id);
    out.push({
      id,
      displayName: `Local (${parsed.host})`,
      baseUrl: normUrl,
    });
  }
  return out;
}

export function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): NativeProviderEndpoint | undefined {
  const localEnvEndpoints = parseLocalEnvEndpoints(env);
  const localEnvIds = localEnvEndpoints.length > 0 ? new Set(localEnvEndpoints.map((e) => e.id)) : undefined;
  const { provider: prefix } = parseProviderModel(model, localEnvIds);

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
    const localEnvEp = localEnvEndpoints.find((e) => e.id === prefix);
    if (localEnvEp) {
      return { kind: 'custom', baseUrl: localEnvEp.baseUrl, apiKey: 'local' };
    }
    // Fail closed on unknown explicit provider prefixes instead of silently routing to OpenAI
    return undefined;
  }

  const family = inferProviderFamily(model);
  if (family === 'anthropic') {
    const baseUrl = (Object.hasOwn(env, 'ANTHROPIC_BASE_URL') ? env['ANTHROPIC_BASE_URL']?.trim() : undefined) || 'https://api.anthropic.com';
    return {
      kind: 'anthropic',
      baseUrl,
      apiKey: lookupCredential('ANTHROPIC_API_KEY', env, secretResolver),
    };
  }
  if (family === 'google') {
    const baseUrl = (Object.hasOwn(env, 'GEMINI_BASE_URL') ? env['GEMINI_BASE_URL']?.trim() : undefined) || 'https://generativelanguage.googleapis.com/v1beta';
    return {
      kind: 'google',
      baseUrl,
      apiKey: lookupCredential('GEMINI_API_KEY', env, secretResolver) ?? lookupCredential('GOOGLE_API_KEY', env, secretResolver),
    };
  }
  const openAiBaseUrl = (Object.hasOwn(env, 'OPENAI_BASE_URL') ? env['OPENAI_BASE_URL']?.trim() : undefined) || 'https://api.openai.com/v1';
  return {
    kind: 'openai',
    baseUrl: openAiBaseUrl,
    apiKey: lookupCredential('OPENAI_API_KEY', env, secretResolver),
  };
}

export async function defaultResolveEndpointAsync(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolverAsync?: (k: string) => Promise<string | undefined>,
  secretResolver?: (k: string) => string | undefined,
): Promise<NativeProviderEndpoint | undefined> {
  const localEnvEndpoints = parseLocalEnvEndpoints(env);
  const localEnvIds = localEnvEndpoints.length > 0 ? new Set(localEnvEndpoints.map((e) => e.id)) : undefined;
  const { provider: prefix } = parseProviderModel(model, localEnvIds);

  if (prefix) {
    const spec = BUILTIN_PROVIDER_MAP.get(prefix);
    if (spec) {
      const baseUrl = (spec.baseUrlEnv && Object.hasOwn(env, spec.baseUrlEnv) ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
      const apiKey =
        (await lookupCredentialAsync(spec.apiKeyEnv, env, secretResolverAsync, secretResolver))
        ?? (await lookupCredentialAsync(spec.altApiKeyEnv, env, secretResolverAsync, secretResolver))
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
    const localEnvEp = localEnvEndpoints.find((e) => e.id === prefix);
    if (localEnvEp) {
      return { kind: 'custom', baseUrl: localEnvEp.baseUrl, apiKey: 'local' };
    }
    // Fail closed on unknown explicit provider prefixes instead of silently routing to OpenAI
    return undefined;
  }

  const family = inferProviderFamily(model);
  if (family === 'anthropic') {
    const baseUrl = (Object.hasOwn(env, 'ANTHROPIC_BASE_URL') ? env['ANTHROPIC_BASE_URL']?.trim() : undefined) || 'https://api.anthropic.com';
    return {
      kind: 'anthropic',
      baseUrl,
      apiKey: await lookupCredentialAsync('ANTHROPIC_API_KEY', env, secretResolverAsync, secretResolver),
    };
  }
  if (family === 'google') {
    const baseUrl = (Object.hasOwn(env, 'GEMINI_BASE_URL') ? env['GEMINI_BASE_URL']?.trim() : undefined) || 'https://generativelanguage.googleapis.com/v1beta';
    return {
      kind: 'google',
      baseUrl,
      apiKey:
        (await lookupCredentialAsync('GEMINI_API_KEY', env, secretResolverAsync, secretResolver))
        ?? (await lookupCredentialAsync('GOOGLE_API_KEY', env, secretResolverAsync, secretResolver)),
    };
  }
  const openAiBaseUrl = (Object.hasOwn(env, 'OPENAI_BASE_URL') ? env['OPENAI_BASE_URL']?.trim() : undefined) || 'https://api.openai.com/v1';
  return {
    kind: 'openai',
    baseUrl: openAiBaseUrl,
    apiKey: await lookupCredentialAsync('OPENAI_API_KEY', env, secretResolverAsync, secretResolver),
  };
}

export function stripProviderPrefix(model: string, customProviderIds?: ReadonlySet<string>): string {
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

export async function readSseLines(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  options?: { readonly maxTotalBytes?: number | undefined },
): Promise<{ readonly sawDone: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_SSE_TOTAL_STREAM_BYTES;
  let totalBytes = 0;
  let buf = '';
  let finished = false;
  let sawDone = false;
  const dataLines: string[] = [];
  let dataBytes = 0;
  const isCompleteJsonPayload = (candidate: string): boolean => {
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    const isObj = trimmed.startsWith('{') && trimmed.endsWith('}');
    const isArr = trimmed.startsWith('[') && trimmed.endsWith(']');
    if (!isObj && !isArr) return false;
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      return false;
    }
  };
  // Incremental O(line.length) JSON brace/bracket depth tracker so blank-line-free
  // speculative JSON flushing never degrades to quadratic O(N^2) join+JSON.parse on
  // multi-line `data:` streams.
  let jsonStarted = false;
  let jsonInvalid = false;
  let jsonDepth = 0;
  let jsonInString = false;
  let jsonEscaped = false;
  let jsonBalancedAtRoot = false;

  const resetJsonScan = (): void => {
    jsonStarted = false;
    jsonInvalid = false;
    jsonDepth = 0;
    jsonInString = false;
    jsonEscaped = false;
    jsonBalancedAtRoot = false;
  };

  const scanJsonLine = (val: string, isContinuationLine: boolean): void => {
    if (jsonInvalid) return;
    if (isContinuationLine) {
      if (jsonInString) {
        // Raw unescaped newline inside a JSON string literal is invalid JSON
        jsonInvalid = true;
        jsonBalancedAtRoot = false;
        return;
      }
      jsonEscaped = false;
    }
    for (let i = 0; i < val.length; i += 1) {
      const ch = val[i]!;
      if (jsonInString) {
        if (jsonEscaped) {
          jsonEscaped = false;
        } else if (ch === '\\') {
          jsonEscaped = true;
        } else if (ch === '"') {
          jsonInString = false;
        }
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
      if (jsonBalancedAtRoot) {
        jsonInvalid = true;
        jsonBalancedAtRoot = false;
        return;
      }
      if (!jsonStarted) {
        if (ch === '{' || ch === '[') {
          jsonStarted = true;
          jsonDepth = 1;
        } else {
          jsonInvalid = true;
          return;
        }
      } else if (ch === '"') {
        jsonInString = true;
      } else if (ch === '{' || ch === '[') {
        jsonDepth += 1;
      } else if (ch === '}' || ch === ']') {
        jsonDepth -= 1;
        if (jsonDepth === 0) {
          jsonBalancedAtRoot = true;
        } else if (jsonDepth < 0) {
          jsonInvalid = true;
          return;
        }
      }
    }
  };

  const maybeFlushCompleteJson = (): void => {
    if (dataLines.length === 0 || !jsonBalancedAtRoot || jsonInvalid) return;
    if (isCompleteJsonPayload(dataLines.join('\n'))) {
      flushEvent();
    } else {
      // Once root depth reached 0 and failed JSON.parse, no trailing lines can make it valid JSON.
      jsonInvalid = true;
      jsonBalancedAtRoot = false;
    }
  };

  const flushEvent = (): void => {
    if (dataLines.length === 0) return;
    const snapshot = [...dataLines];
    dataLines.length = 0;
    dataBytes = 0;
    resetJsonScan();
    const payload = snapshot.join('\n').trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      sawDone = true;
      return;
    }
    if (snapshot.length > 1 && !isCompleteJsonPayload(payload)) {
      let anyParsed = false;
      for (const lineItem of snapshot) {
        const t = lineItem.trim();
        if (t === '[DONE]' || isCompleteJsonPayload(t)) {
          anyParsed = true;
          break;
        }
      }
      if (anyParsed) {
        for (const lineItem of snapshot) {
          const t = lineItem.trim();
          if (!t) continue;
          if (t === '[DONE]') {
            sawDone = true;
          } else {
            onData(t);
          }
        }
        return;
      }
    }
    onData(payload);
  };
  const emitLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith('event:')) {
      maybeFlushCompleteJson();
      return;
    }
    if (line.startsWith('data:')) {
      const val = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      if (val.trim() === '[DONE]') {
        flushEvent();
        sawDone = true;
        return;
      }
      maybeFlushCompleteJson();
      dataBytes += val.length + 1;
      if (dataBytes > MAX_SSE_BUFFER_BYTES) {
        throw new Error(`Provider SSE event exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
      const isContinuation = dataLines.length > 0;
      dataLines.push(val);
      scanJsonLine(val, isContinuation);
    }
  };
  const drainBufferLines = (isEof: boolean): void => {
    let start = 0;
    while (start < buf.length) {
      let eolIdx = -1;
      for (let i = start; i < buf.length; i += 1) {
        const ch = buf.charCodeAt(i);
        if (ch === 10 /* \n */ || ch === 13 /* \r */) {
          eolIdx = i;
          break;
        }
      }
      if (eolIdx === -1) break;
      // Hold a trailing CR at chunk boundary so `\r` + `\n` across chunks is parsed as a single CRLF.
      if (!isEof && buf.charCodeAt(eolIdx) === 13 && eolIdx === buf.length - 1) {
        break;
      }
      if (eolIdx - start > MAX_SSE_BUFFER_BYTES) {
        throw new Error(`Provider SSE line exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
      }
      const line = buf.slice(start, eolIdx);
      start = (buf.charCodeAt(eolIdx) === 13 && buf.charCodeAt(eolIdx + 1) === 10)
        ? eolIdx + 2
        : eolIdx + 1;
      emitLine(line);
    }
    if (isEof) {
      if (start < buf.length) {
        if (buf.length - start > MAX_SSE_BUFFER_BYTES) {
          throw new Error(`Provider SSE line exceeded ${MAX_SSE_BUFFER_BYTES} byte buffer cap`);
        }
        emitLine(buf.slice(start));
      }
      buf = '';
    } else if (start > 0) {
      buf = buf.slice(start);
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        buf += decoder.decode();
        if (buf.length > 0) {
          drainBufferLines(true);
        }
        flushEvent();
        break;
      }
      if (!value) continue;
      notePieceOfAnswer();
      totalBytes += value.byteLength;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Provider SSE stream exceeded ${maxTotalBytes} byte total cap`);
      }
      buf += decoder.decode(value, { stream: true });
      drainBufferLines(false);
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
export async function classifyResponseStream(resp: Response): Promise<{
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
  const MAX_DEFAULT_SNIFF_CHARS = 256;
  const MAX_COMMENT_SNIFF_CHARS = 8_192;
  try {
    while (!done) {
      const trimmedBefore = prefixText.replace(/^\uFEFF/, '').trimStart();
      const sniffCap = trimmedBefore.startsWith(':') ? MAX_COMMENT_SNIFF_CHARS : MAX_DEFAULT_SNIFF_CHARS;
      if (prefixText.length >= sniffCap) break;
      const { value, done: chunkDone } = await reader.read();
      if (chunkDone) {
        done = true;
        break;
      }
      if (value && value.byteLength > 0) {
        buffered.push(value);
        prefixText += decoder.decode(value, { stream: true });
        const trimmedSoFar = prefixText.replace(/^\uFEFF/, '').trimStart();
        if (trimmedSoFar.startsWith(':')) {
          if (/[\r\n]/.test(trimmedSoFar)) break;
        } else if (trimmedSoFar.length >= 8) {
          break;
        }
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
  const looksLikeSse = /^(?:event|data|id|retry)\s*:|^:[^\r\n]*(?:\r\n|\r|\n)/i.test(trimmed);
  return {
    kind: looksLikeSse ? 'sse' : 'json',
    stream: reconstructed,
    jsonResponse: new Response(reconstructed, { status: resp.status, statusText: resp.statusText, headers: resp.headers }),
  };
}

/**
 * Parse a non-SSE HTTP 200 provider JSON response body.
 * Rejects empty bodies, truncated JSON, and HTML gateway error pages with a retryable
 * `ProviderHttpError` (HTTP 502) instead of silently succeeding with `{}` or throwing a
 * non-retryable `SyntaxError`.
 */
export async function readWireJsonResponse(
  resp: Response,
  maxBytes: number,
  label: string,
): Promise<unknown> {
  const text = await readBoundedTextStrict(resp, maxBytes, label);
  if (!text.trim()) {
    throw new ProviderHttpError(`${label} returned an empty response body`, { statusCode: 502 });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderHttpError(`${label} returned invalid JSON`, { statusCode: 502 });
  }
}

export function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof ProviderHttpError) return false;
  if (!(err instanceof Error)) return false;
  if (signal !== undefined) return false;
  return err.name === 'AbortError';
}

export function mapOpenAiErrorCodeToStatus(codeOrType?: string): number | undefined {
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

export function classifyOpenAiErrorStatus(err?: { readonly status?: unknown; readonly code?: unknown; readonly type?: unknown }): number {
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

export async function buildHttpError(
  label: string,
  resp: Response,
  secretValues: readonly string[],
): Promise<ProviderHttpError> {
  const rawBody = await readBoundedTextStream(resp, MAX_HTTP_ERROR_BODY_BYTES)
    .then((r) => r.text)
    .catch(() => '');
  const safeBody = redactKnownValues(rawBody, secretValues);
  const retryAfterMs = parseRetryAfterMs(resp.headers.get('retry-after'));
  const errorCode = extractErrorCodeFromBody(safeBody);
  return new ProviderHttpError(`${label} HTTP ${resp.status}: ${safeBody.slice(0, 400)}`, {
    statusCode: resp.status,
    body: safeBody,
    retryAfterMs,
    errorCode,
  });
}

const SENSITIVE_ENDPOINT_HEADER_RE = /^(?:(?:proxy-)?authorization|cookie|set-cookie)$|(?:^|[-_])(?:api[-_]?key|auth|token|secret|password|passwd|credential|key)(?:$|[-_])/i;
const BENIGN_KEY_HEADER_SET = new Set(['idempotency-key', 'x-idempotency-key', 'sec-websocket-key']);
const HEADER_AUTH_SCHEME_RE = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i;

export function collectEndpointSecrets(
  endpoint: NativeProviderEndpoint,
  extra?: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const add = (value: string | undefined): void => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'local' || trimmed === 'sigv4') return;
    seen.add(trimmed);
  };
  if (extra) {
    for (const s of extra) {
      if (s) seen.add(s);
    }
  }
  add(endpoint.apiKey);
  if (endpoint.awsSigV4) {
    add(endpoint.awsSigV4.secretAccessKey);
    add(endpoint.awsSigV4.sessionToken);
  }
  if (endpoint.headers) {
    for (const [k, v] of Object.entries(endpoint.headers)) {
      const lower = k.toLowerCase();
      if (BENIGN_KEY_HEADER_SET.has(lower)) continue;
      if (!SENSITIVE_ENDPOINT_HEADER_RE.test(lower)) continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      seen.add(trimmed);
      const schemeMatch = HEADER_AUTH_SCHEME_RE.exec(trimmed);
      if (schemeMatch?.[1]) {
        const bare = schemeMatch[1].trim();
        if (bare) seen.add(bare);
      }
    }
  }
  return [...seen];
}

export function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, targetLower: string): boolean {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return true;
  }
  return false;
}

export function deleteHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) {
      delete headers[key];
    }
  }
}

export function setHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string, value: string): void {
  deleteHeaderCaseInsensitive(headers, targetLower);
  headers[targetLower] = value;
}

function toPinnedHeadersRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function toPinnedBody(body: RequestInit['body']): string | Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return body;
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  throw new Error('Unsupported request body type for pinned provider transport');
}

export interface ProviderResponseObserver {
  readonly onHeaders: (headers: Headers, status: number) => void;
  /** A piece of the answer arrived, also when it holds nothing to show yet. */
  readonly onPiece?: (() => void) | undefined;
}

const responseObserverStorage = new AsyncLocalStorage<ProviderResponseObserver>();

/** Run an async provider call with a live observer of its HTTP response (preserves SSRF-pinned fetchImpl === fetch). */
export function withResponseObserver<T>(
  observer: ProviderResponseObserver,
  fn: () => Promise<T>,
): Promise<T> {
  return responseObserverStorage.run(observer, fn);
}

/** Tell the observer of the running provider call that a piece of the answer arrived. */
export function notePieceOfAnswer(): void {
  responseObserverStorage.getStore()?.onPiece?.();
}

/** True when a user message in native history is a synthetic harness marker rather than a user turn. */
export function isSyntheticUserMessage(m: ConversationMessage): boolean {
  return m.content.startsWith('[Tool Loadout Update]')
    || m.content.startsWith('[Steer]: ')
    || m.content.startsWith('[Completion Repair]');
}

export function isCompactionHandoffContent(content: string, compactionHandoffHeader: string): boolean {
  return content.startsWith(compactionHandoffHeader) || content.startsWith('Earlier conversation summary');
}

/** Locate the active user turn bookmark in `history` after compaction. */
export function resolvePostCompactionTurnBookmark(
  history: readonly ConversationMessage[],
  turnUserMessageId: string,
  prompt: string,
  compactionHandoffHeader: string,
): { readonly index: number; readonly foldedIntoHandoff: boolean } {
  const isCompactionHandoff = (content: string): boolean => isCompactionHandoffContent(content, compactionHandoffHeader);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]!;
    if (m.role === 'user' && m.id === turnUserMessageId) {
      return { index: i, foldedIntoHandoff: false };
    }
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]!;
    if (m.role !== 'user' || m.id !== undefined || isCompactionHandoff(m.content) || isSyntheticUserMessage(m)) continue;
    if (m.content === prompt || (prompt === '' && m.content === '[media omitted]')) {
      return { index: i, foldedIntoHandoff: false };
    }
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]!;
    if (m.role === 'user' && isCompactionHandoff(m.content)) {
      return { index: i, foldedIntoHandoff: true };
    }
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const m = history[i]!;
    if (m.role === 'user' && !isSyntheticUserMessage(m)) {
      return { index: i, foldedIntoHandoff: true };
    }
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]!.role === 'user') {
      return { index: i, foldedIntoHandoff: true };
    }
  }
  return { index: -1, foldedIntoHandoff: false };
}

/** Race an async lifecycle hook promise against an AbortSignal without leaving unhandled rejections. */
export async function raceHookWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly aborted: true } | { readonly aborted: false; readonly value: T }> {
  void promise.catch(() => {});
  if (signal.aborted) return { aborted: true };
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
    onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const valuePromise = promise.then((value) => ({ aborted: false as const, value }));
  void valuePromise.catch(() => {});
  try {
    return await Promise.race([valuePromise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Hydrate persisted `NativePriorHistoryMessage[]` into live `ConversationMessage[]`. */
export function hydratePriorHistoryInto(
  target: ConversationMessage[],
  priorHistory: readonly NativePriorHistoryMessage[],
): void {
  for (let i = 0; i < priorHistory.length; i += 1) {
    const msg = priorHistory[i]!;
    const preservedId = typeof msg.id === 'string' && msg.id.trim().length > 0
      ? msg.id.trim()
      : `hist_${i}_${randomUUID().slice(0, 8)}`;
    const attachmentsField = msg.attachments && msg.attachments.length > 0
      ? { attachments: msg.attachments }
      : {};
    if (
      msg.role === 'assistant'
      && msg.tools
      && msg.tools.length > 0
      && (!msg.toolCalls || msg.toolCalls.length === 0)
    ) {
      const hasFinalAssistantMessage = msg.content.trim().length > 0;
      target.push({
        id: hasFinalAssistantMessage ? `${preservedId}_tools` : preservedId,
        turnMessageId: preservedId,
        role: 'assistant',
        content: '',
        toolCalls: msg.tools.map((t) => ({
          id: t.callId,
          name: t.toolName,
          arguments: t.arguments ?? '{}',
        })),
      });
      for (const t of msg.tools) {
        const isErr = t.status === 'error' || t.status === 'cancelled' || Boolean(t.error);
        const { images } = boundToolImages(imagesOfCall(t.callId, msg.attachments));
        target.push({
          id: `tool_${t.callId}`,
          turnMessageId: preservedId,
          role: 'tool',
          toolCallId: t.callId,
          toolName: t.toolName,
          content: t.error ?? t.detail ?? t.label ?? '',
          ...(isErr ? { isError: true } : {}),
          ...(images.length > 0 ? { images } : {}),
        });
      }
      if (hasFinalAssistantMessage) {
        target.push({
          id: preservedId,
          turnMessageId: preservedId,
          role: 'assistant',
          content: msg.content,
        });
      }
      continue;
    }
    target.push({
      id: preservedId,
      role: msg.role,
      content: msg.content,
      ...attachmentsField,
      ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
      ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
      ...(msg.toolCalls && msg.toolCalls.length > 0 ? { toolCalls: msg.toolCalls } : {}),
      ...(msg.isError !== undefined ? { isError: msg.isError } : {}),
    });
  }
}

export async function fetchProviderOnce(
  fetchImpl: FetchLike,
  url: string,
  initOrFactory: RequestInit | (() => RequestInit),
  options: {
    readonly label: string;
    readonly secretValues?: readonly string[] | undefined;
    readonly resolvedAddresses?: readonly string[] | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<Response> {
  const rawInit = typeof initOrFactory === 'function' ? initOrFactory() : initOrFactory;
  // Centrally refuse HTTP 30x redirects on all provider inference requests to prevent SSRF bypass & header exfiltration
  const init: RequestInit = { ...rawInit, redirect: 'error' };
  let resp: Response;
  if (fetchImpl === fetch) {
    let targetUrl: URL;
    let addresses: readonly string[];
    if (options.resolvedAddresses && options.resolvedAddresses.length > 0) {
      targetUrl = new URL(url);
      addresses = options.resolvedAddresses;
    } else {
      const dest = await resolveSafeServiceDestination(url, options.label, {
        allowQuery: true,
        ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
      });
      targetUrl = dest.url;
      addresses = dest.addresses;
    }
    resp = await pinnedHttpRequestAnyAddress(targetUrl, addresses, {
      method: init.method ?? 'GET',
      headers: toPinnedHeadersRecord(init.headers),
      body: toPinnedBody(init.body),
      signal: init.signal ?? undefined,
    });
  } else {
    resp = await fetchImpl(url, init);
  }
  const responseObserver = responseObserverStorage.getStore();
  if (responseObserver) {
    try {
      responseObserver.onHeaders(resp.headers, resp.status);
    } catch {
      // Isolate observer callback errors
    }
  }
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

export function providerCostOrFallback(
  model: string,
  usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined; readonly cacheWriteLongTokens?: number | undefined },
  options?: ResolvePricingOptions,
): number | undefined {
  const resolved = computeUsageCostUsd(model, usage, options);
  if (resolved !== null) return resolved;
  return undefined;
}
