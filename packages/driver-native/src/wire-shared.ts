import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { errorTextIn, firstChars, type AttachmentRecord } from '@goodvibes/contracts';
import {
  inferProviderFamily,
  type DriverSession,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { parseJsonExactly } from '@goodvibes/redaction';
import {
  KeptInMemory,
  Pace,
  pinnedHttpRequestAnyAddress,
  readFittingText,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import type { PagePart, ReadImage } from '@goodvibes/tools-core';
import { sendOrTake, type AnswerAhead } from './speculative-answer.ts';
import { BUILTIN_PROVIDER_MAP, type BuiltinProviderSpec } from './provider-catalog.ts';
import { BARE_MODEL_TAG_SUFFIX_RE, KNOWN_COLON_PROVIDER_PREFIXES } from './catalog.ts';
import type { AwsCredentials } from './cloud-auth.ts';
import type { ContextEditEntry, ContextEditInput } from './compaction.ts';
import type { KeptReasoning } from './chat-reasoning-replay.ts';
import type { KeptOutput } from './openai-reasoning-replay.ts';
import { providerName, refusedRequest, sentElsewhere, unreadableAnswer } from './provider-error.ts';
import { addressOf } from './provider-keys.ts';
import { ProviderHttpError } from './retry.ts';
import { teller } from './summary-source.ts';
import {
  canBeFirst,
  fillerBefore,
  isQuestion,
  isSummary,
  shortened,
  TRIMMED_HANDOFF_HEADER,
  userMessagesSection,
  withoutFillers,
  withoutUserMessages,
} from './user-messages.ts';

export interface NativeDriverSession extends DriverSession {
  setReasoningEffort(effort: string | undefined): void;
  addContextEdit?(edit: ContextEditInput): ContextEditEntry;
  /** Does nothing when a summary has taken it in already. */
  removeContextEdit?(editId: string): void;
  getContextEdits?(): readonly ContextEditEntry[];
  /** The model that answered last, when one did or was chosen, and the tokens the next request takes. */
  contextUse?(): { readonly model?: string; readonly usedTokens: number; readonly toolTokens: number };
  /**
   * Begins the answer to a message that is perhaps not over yet, without changing anything in the conversation. The turn
   * that gets it as `ahead` goes on with it, when that asks the model for the same.
   */
  answerAhead?(prompt: string, about: AboutTurn): Promise<AnswerAhead>;
  getHistoryMessageIds?(): readonly { readonly index: number; readonly id: string; readonly role: ConversationMessage['role']; readonly turnMessageId?: string | undefined }[];
}

/** What the first request of a turn depends on beside the prompt. */
export interface AboutTurn {
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** What the user wrote, when the prompt has more than that around it. */
  readonly userText?: string | undefined;
  /** The model that gave the reply before this one, as it was chosen; missing when that is not kept. */
  readonly lastModel?: string | undefined;
}

export type NativeProviderKind = 'openai' | 'openai-responses' | 'anthropic' | 'google' | 'openrouter' | 'ollama' | 'custom';

export interface NativeProviderEndpoint {
  readonly kind: NativeProviderKind;
  /** What it is called in the settings. */
  readonly name?: string | undefined;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly awsSigV4?: AwsCredentials | undefined;
  readonly vertexProjectId?: string | undefined;
  readonly vertexQuotaProjectId?: string | undefined;
  readonly vertexRegion?: string | undefined;
  readonly resolvedAddresses?: readonly string[] | undefined;
  readonly localOnly?: boolean | undefined;
  /** A connection of `providers.json`. */
  readonly isConnection?: boolean | undefined;
  /** It takes requests without a key. */
  readonly isKeyless?: boolean | undefined;
  /** How much of a chat its model is to take in at once, where each request says so. */
  readonly contextTokens?: number | undefined;
  /** Finds out whether its answers all end without the event that says so. Asked when one has. */
  readonly leavesOutEnd?: (() => Promise<boolean>) | undefined;
}

/** Whether a request can be sent: there is a key, or none is needed. */
export function canReach(endpoint: NativeProviderEndpoint): boolean {
  return Boolean(endpoint.apiKey || endpoint.awsSigV4 || endpoint.localOnly || endpoint.isKeyless) || endpoint.kind === 'ollama';
}

/**
 * Whether an answer is whole whose stream ended in order, but without the event that says so. Proxies and local servers
 * often leave that out. A proxy that loses the connection to the model ends its stream in the same way, so with a text it
 * counts how the server ends its other answers. What is cut off in a tool call shows in the call.
 */
export async function isWholeWithoutEnd(endpoint: NativeProviderEndpoint, answer: { readonly text: string; readonly hasCalls: boolean }): Promise<boolean> {
  if (!endpoint.isConnection && !endpoint.localOnly) return false;
  return answer.hasCalls || (answer.text !== '' && (await endpoint.leavesOutEnd?.() ?? true));
}

export interface ThinkingBlockRecord {
  readonly thinking: string;
  readonly signature?: string | undefined;
  readonly redacted?: boolean | undefined;
  readonly data?: string | undefined;
  /** How much of the text and how many of the calls of its answer came before it. */
  readonly textBefore?: number | undefined;
  readonly callsBefore?: number | undefined;
  /** A fingerprint of all that stood before it, and which thinking it followed then; see anthropic-thinking-replay.ts. */
  readonly before?: string | undefined;
  readonly previous?: string | undefined;
  /** Stands alone, for the whole answer: what an OpenAI model gave beside it. */
  readonly output?: KeptOutput | undefined;
  /** The same in OpenAI's chat format, which many services have. */
  readonly chat?: KeptReasoning | undefined;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;


export interface ConversationMessage {
  id?: string | undefined;
  turnMessageId?: string | undefined;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** What the user wrote of a user message that holds more than that; empty when the agent wrote it. */
  written?: string | undefined;
  isError?: boolean | undefined;
  thinkingBlocks?: readonly ThinkingBlockRecord[] | undefined;
  /** The provider refused the thinking from before this answer: it is not sent again. */
  isEarlierThinkingRefused?: boolean | undefined;
  /** The rules of a provider ended the turn here. The models named refused its message, and do not get the turn again. */
  stoppedFor?: readonly string[] | undefined;
  toolCallId?: string | undefined;
  toolName?: string | undefined;
  toolCalls?: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string | undefined }> | undefined;
  attachments?: readonly AttachmentRecord[] | undefined;
  images?: readonly ReadImage[] | undefined;
  /** It only keeps two messages of the user apart. */
  isFiller?: boolean | undefined;
  /** The place of the result of a call that goes on beside the conversation. */
  goesOn?: true | undefined;
  /** It holds the result of this call, which went on beside the conversation. */
  endsCall?: string | undefined;
  /** The user wrote it into a reply. Whether it is still to be answered: the model may have done that beside another step of its work. */
  takenIn?: 'to-answer' | 'answered' | undefined;
}

/** What goes to a model with the text of a message, in this order. */
export type WirePart = PagePart;

/** A message as it goes to a provider: its files in the form the model gets them. */
export interface WireMessage extends Omit<ConversationMessage, 'attachments' | 'images'> {
  parts?: readonly WirePart[] | undefined;
}

export interface TruncatedToolCallResult {
  readonly id: string;
  readonly role: 'tool';
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: string;
  readonly isError: true;
}

/** How a provider says that an answer breaks off because it reached its longest length, or the end of the model's window. */
const CUT_OFF_REASONS: ReadonlySet<string> = new Set(['max_tokens', 'length', 'max_output_tokens', 'model_context_window_exceeded']);

export function isTruncatedStopReason(finishReason: string | undefined): boolean {
  return finishReason !== undefined && CUT_OFF_REASONS.has(finishReason.trim().toLowerCase());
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
  /** Without the cost: that depends on prices only the driver knows. */
  readonly usage?: (Omit<DriverTurnUsage, 'costUsd'> & { readonly cacheWriteLongTokens?: number | undefined }) | undefined;
  readonly finishReason?: string | undefined;
}

/** Begins the sentence about one event of a reply that is too large. */
export const ONE_EVENT = 'One piece of the reply';
/** Begins the sentence about a reply that is too large with all its text and tool calls. */
export const WHOLE_REPLY = 'The reply';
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

/**
 * The id of a model that its provider calls `modelId`. Some providers put themselves in front of names of their own, such as
 * `openrouter/auto`, and want them back whole. So they too get the provider before them: `openrouter/openrouter/auto`.
 */
export const qualifyDiscoveredModelId = (providerId: string, modelId: string): string => `${providerId}/${modelId}`;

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

export interface LocalEndpoint {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
}

/**
 * Model servers of one's own that answer as OpenAI does: those in `GOODVIBES_LOCAL_ENDPOINTS`, with commas between them, and the
 * `saved` ones. Each has an id without a colon (`local-endpoint-<host-port>`), which its models have before their name.
 */
export function localEndpoints(
  env: Readonly<Record<string, string | undefined>>,
  saved: readonly string[] = [],
): readonly LocalEndpoint[] {
  const ofEnv = Object.hasOwn(env, 'GOODVIBES_LOCAL_ENDPOINTS') ? env['GOODVIBES_LOCAL_ENDPOINTS']?.split(',') ?? [] : [];
  const out: LocalEndpoint[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  let fallbackIdx = 0;
  for (const typed of [...ofEnv, ...saved].map((s) => s.trim()).filter(Boolean)) {
    const entry = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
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

/** OpenAI itself, also at its addresses for one region. All its models answer at `/responses`, not all at `/chat/completions`. */
export const isOpenAiItself = (address: string): boolean =>
  URL.canParse(address) && /(?:^|\.)api\.openai\.com$/i.test(new URL(address).hostname);

/** In which format a provider is asked. */
export function kindOf(spec: BuiltinProviderSpec, baseUrl: string): NativeProviderKind {
  if (spec.protocol === 'anthropic') return 'anthropic';
  if (spec.protocol === 'gemini') return 'google';
  if (spec.id === 'openai-codex' || isOpenAiItself(baseUrl)) return 'openai-responses';
  return spec.id === 'openrouter' || spec.id === 'ollama' || spec.id === 'openai' ? spec.id : 'custom';
}

/** Where a model is asked that has no provider in its name: `claude-sonnet-4-6` at Anthropic. */
export function makerOf(model: string): 'anthropic' | 'google' | 'openai' {
  const family = inferProviderFamily(model);
  return family === 'anthropic' || family === 'google' ? family : 'openai';
}

export function defaultResolveEndpoint(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolver?: (k: string) => string | undefined,
): NativeProviderEndpoint | undefined {
  const ownServers = localEndpoints(env);
  const { provider: prefix } = parseProviderModel(model, new Set(ownServers.map((e) => e.id)));

  const spec = BUILTIN_PROVIDER_MAP.get(prefix ?? makerOf(model));
  if (spec) {
    const baseUrl = addressOf(spec, env);
    const apiKey =
      lookupCredential(spec.apiKeyEnv, env, secretResolver)
      ?? lookupCredential(spec.altApiKeyEnv, env, secretResolver)
      ?? (spec.localOnly ? 'local' : undefined);
    return { kind: kindOf(spec, baseUrl), baseUrl, apiKey };
  }
  // An unknown provider is not taken for OpenAI.
  return atOwnServer(ownServers, prefix);
}

const atOwnServer = (ownServers: readonly LocalEndpoint[], id: string | undefined): NativeProviderEndpoint | undefined => {
  const server = ownServers.find((e) => e.id === id);
  return server && { kind: 'custom', baseUrl: server.baseUrl, apiKey: 'local' };
};

export async function defaultResolveEndpointAsync(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  secretResolverAsync?: (k: string) => Promise<string | undefined>,
  secretResolver?: (k: string) => string | undefined,
  ownServers: readonly LocalEndpoint[] = localEndpoints(env),
): Promise<NativeProviderEndpoint | undefined> {
  const { provider: prefix } = parseProviderModel(model, new Set(ownServers.map((e) => e.id)));

  const spec = BUILTIN_PROVIDER_MAP.get(prefix ?? makerOf(model));
  if (spec) {
    const baseUrl = addressOf(spec, env);
    const apiKey =
      (await lookupCredentialAsync(spec.apiKeyEnv, env, secretResolverAsync, secretResolver))
      ?? (await lookupCredentialAsync(spec.altApiKeyEnv, env, secretResolverAsync, secretResolver))
      ?? (spec.localOnly ? 'local' : undefined);
    return { kind: kindOf(spec, baseUrl), baseUrl, apiKey };
  }
  return atOwnServer(ownServers, prefix);
}

export function stripProviderPrefix(model: string, customProviderIds?: ReadonlySet<string>): string {
  return parseProviderModel(model, customProviderIds).bareModel;
}

/** Compact older middle turns when conversation character budget is exceeded. When the user asked for it, the last question stays with its whole reply. */
export function compactConversationHistory(
  messages: ConversationMessage[],
  maxChars: number,
  isByHand = false,
): ConversationMessage[] {
  const total = messages.reduce((sum, m) => sum + m.content.length, 0);
  if (total <= maxChars || messages.length <= 6) return messages;
  const system = messages.filter((m) => m.role === 'system');
  const nonSystem = messages.filter((m) => m.role !== 'system');
  let splitIdx = Math.max(0, nonSystem.length - 4);
  // Walk back so the retained tail always starts on a 'user' turn (never orphaned 'tool' or 'assistant')
  while (splitIdx > 0 && !canBeFirst(nonSystem[splitIdx])) {
    splitIdx -= 1;
  }
  const question = nonSystem.findLastIndex(isQuestion);
  if (question >= 0 && question < splitIdx && (isByHand || nonSystem.slice(question).reduce((sum, m) => sum + m.content.length, 0) <= maxChars)) {
    splitIdx = question;
  }
  const keepTail = nonSystem.slice(splitIdx);
  const dropped = withoutFillers(nonSystem.slice(0, splitIdx));
  if (dropped.length === 0) return messages;
  const summaryLines = [
    // What was said before an earlier summary stands only there.
    ...dropped.filter(isSummary).map((m) => `[earlier summary] ${shortened(withoutUserMessages(m), Math.max(160, Math.floor(maxChars / 4)))}`),
    ...dropped.flatMap(teller(nonSystem, dropped)).filter(({ role }) => role !== 'earlier summary').slice(-12)
      .map(({ role, content }) => `[${role}] ${firstChars(content.replace(/\s+/g, ' '), 160)}`),
  ];
  const written = userMessagesSection(dropped, Math.floor(maxChars / 8));
  const summaryMessage: ConversationMessage = {
    role: 'user',
    content: [
      `${TRIMMED_HANDOFF_HEADER}${dropped.length} compacted messages):\n${summaryLines.join('\n')}`,
      ...(written ? [written] : []),
    ].join('\n\n'),
  };
  return [
    ...system,
    summaryMessage,
    ...fillerBefore(keepTail[0]),
    ...keepTail,
  ];
}

/** Reads until the stream ends, or until its last event where a server then leaves the connection open. */
export async function readSseLines(
  stream: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
  options?: {
    /** The last event has come. */
    readonly isFinished?: (() => boolean) | undefined;
    /** The answer is all there, though more may be said about it: it then doesn't matter that the line breaks or is cut. */
    readonly isWhole?: (() => boolean) | undefined;
  },
): Promise<{ readonly sawDone: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  /** The line that has begun and not ended yet. */
  let begun: string[] = [];
  let isAfterCr = false;
  let isReading = false;
  let finished = false;
  let sawDone = false;
  const dataLines: string[] = [];
  // A reply can be as long as it wants: only the line and the event that come in just now have to fit.
  const keptOfLine = new KeptInMemory(ONE_EVENT);
  const keptOfEvent = new KeptInMemory(ONE_EVENT);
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
  /** Most events are one line and end with a blank one: then nothing has to be scanned. */
  let scannedLines = 0;

  const resetJsonScan = (): void => {
    scannedLines = 0;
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
    for (; scannedLines < dataLines.length; scannedLines += 1) scanJsonLine(dataLines[scannedLines]!, scannedLines > 0);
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
    keptOfEvent.clear();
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
  const emitLine = (line: string): void => {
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
      keptOfEvent.add(val.length + 1);
      dataLines.push(val);
    }
  };
  // What has come in already is read without a wait, and a fast server can send for seconds on end.
  const pace = new Pace();
  const takeText = async (text: string): Promise<void> => {
    // The line feed of a CR LF that lies across two pieces ends no line of its own.
    let start = isAfterCr && text.startsWith('\n') ? 1 : 0;
    if (text) isAfterCr = false;
    let feed = -2;
    let carriage = -2;
    while (start < text.length) {
      if (feed !== -1 && feed < start) feed = text.indexOf('\n', start);
      if (carriage !== -1 && carriage < start) carriage = text.indexOf('\r', start);
      const end = feed === -1 || (carriage !== -1 && carriage < feed) ? carriage : feed;
      const piece = text.slice(start, end === -1 ? undefined : end);
      if (end === -1) {
        keptOfLine.add(piece.length);
        begun.push(piece);
        return;
      }
      const line = begun.length > 0 ? `${begun.join('')}${piece}` : piece;
      keptOfLine.clear();
      begun = [];
      start = end + 1;
      if (end === carriage && text[start] === '\n') start += 1;
      else isAfterCr = end === carriage && start === text.length;
      emitLine(line);
      if (pace.isDue()) await pace.rest();
    }
  };
  try {
    while (true) {
      isReading = true;
      const { value, done } = await reader.read();
      isReading = false;
      if (done) {
        finished = true;
        await takeText(decoder.decode());
        if (begun.length > 0) emitLine(begun.join(''));
        flushEvent();
        break;
      }
      if (!value) continue;
      notePieceOfAnswer();
      await takeText(decoder.decode(value, { stream: true }));
      if (sawDone || options?.isFinished?.()) {
        finished = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
    return { sawDone };
  } catch (err) {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    if (isReading && options?.isWhole?.()) return { sawDone };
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
  endpoint: NativeProviderEndpoint,
): Promise<unknown> {
  const text = await readFittingText(resp, WHOLE_REPLY);
  if (!text.trim()) throw unreadableAnswer(providerName(endpoint), 'there is nothing in it');
  try {
    return parseJsonExactly(text);
  } catch {
    throw unreadableAnswer(providerName(endpoint), /^\s*</.test(text) ? 'it is a web page' : 'it is not JSON, or not all of it came');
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
    case 'slow_down':
    case 'credit_balance_exhausted':
    case 'organization_spend_limit_exceeded':
    case 'project_spend_limit_exceeded':
    case 'api_key_spend_limit_exceeded':
    case 'organization_usage_limit_exceeded':
      return 429;
    case 'context_length_exceeded':
    case 'invalid_request_error':
    case 'invalid_request':
    case 'invalid_prompt':
    case 'content_policy_violation':
    case 'bad_request':
    // What OpenAI says of a request that would fail again.
    case 'data_residency_mismatch':
    case 'bio_policy':
    case 'misalignment_policy_violation':
    case 'invalid_image':
    case 'invalid_image_format':
    case 'invalid_base64_image':
    case 'invalid_image_mode':
    case 'unsupported_image_media_type':
    case 'image_too_large':
    case 'image_too_small':
    case 'image_file_too_large':
    case 'image_parse_error':
    case 'image_content_policy_violation':
    case 'empty_image_file':
      return 400;
    case 'server_error':
    case 'server_is_overloaded':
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

/** What a proxy says in an answer that is none, sent as a success and without the `error` the formats have. */
export function errorInAnswer(answer: unknown): string | undefined {
  const { message, msg, detail } = asRecord(answer) ?? {};
  return errorTextIn({ message, msg, detail });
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
  /** The model has begun to write a call of a tool. */
  readonly onCallBegun?: (() => void) | undefined;
  /** A request that a provider had begun to answer ended by an error or a Stop. Each try is told once. */
  readonly onBrokenOff?: ((used: UsedSoFar) => void) | undefined;
}

/** What a request has used until now: what the provider said, and how many characters came that it has not counted yet. */
export interface UsedSoFar {
  readonly said?: ParsedLlmResponse['usage'];
  readonly uncounted: number;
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

/** Tell the observer of the running provider call that the model has begun to write a call of a tool. */
export function noteCallBegun(): void {
  responseObserverStorage.getStore()?.onCallBegun?.();
}

/** One try of a request. It says how to read what it has used as soon as the provider answers, which counts also when no answer comes of it. */
export async function countedWhenBrokenOff<T>(attempt: (usesNow: (read: () => UsedSoFar) => void) => Promise<T>): Promise<T> {
  let read: (() => UsedSoFar) | undefined;
  try {
    return await attempt((usedSoFar) => { read = usedSoFar; });
  } catch (error) {
    if (read) responseObserverStorage.getStore()?.onBrokenOff?.(read());
    throw error;
  }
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
  const send = async (signal: AbortSignal | undefined): Promise<Response> => {
    // Centrally refuse HTTP 30x redirects on all provider inference requests to prevent SSRF bypass & header exfiltration
    const init: RequestInit = { ...rawInit, redirect: 'error', ...(signal ? { signal } : {}) };
    if (fetchImpl !== fetch) return fetchImpl(url, init);
    let targetUrl: URL;
    let addresses: readonly string[];
    if (options.resolvedAddresses && options.resolvedAddresses.length > 0) {
      targetUrl = new URL(url);
      addresses = options.resolvedAddresses;
    } else {
      const dest = await resolveSafeServiceDestination(url, `the address of ${options.label}`, {
        allowQuery: true,
        ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
        signal,
      });
      targetUrl = dest.url;
      addresses = dest.addresses;
    }
    return pinnedHttpRequestAnyAddress(targetUrl, addresses, {
      method: init.method ?? 'GET',
      headers: toPinnedHeadersRecord(init.headers),
      body: toPinnedBody(init.body),
      signal,
    });
  };
  const signal = rawInit.signal ?? undefined;
  // What asks a model is a POST; the others only read what it can do
  const resp = rawInit.method === 'POST' ? await sendOrTake({ url, body: rawInit.body }, send, signal) : await send(signal);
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
    throw sentElsewhere(options.label, resp, url);
  }
  if (!resp.ok) throw await refusedRequest(options.label, resp, options.secretValues ?? []);
  return resp;
}
