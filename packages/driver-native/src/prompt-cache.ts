import { createHash } from 'node:crypto';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  requestUntilSilent,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { nameForModels } from '@goodvibes/tools-core';

/**
 * Full prompt-caching capability registry, multi-breakpoint strategy engine,
 * Anthropic/OpenAI/Gemini wire placement, and hit-rate tracking.
 */

export type CacheMechanism = 'explicit' | 'automatic' | 'implicit' | 'none';
export type CacheTtlLabel = '5m' | '1h' | 'configurable';

export interface CacheTtlOption {
  readonly label: CacheTtlLabel;
  readonly ttlSeconds: number;
  readonly writeCostMultiplier: number;
}

export interface ProviderCacheCapability {
  readonly provider: string;
  readonly type: CacheMechanism;
  readonly maxBreakpoints: number;
  readonly minCacheableTokens: number;
  readonly readCostMultiplier: number;
  readonly defaultStableTtl: CacheTtlLabel;
  readonly ttlOptions: readonly CacheTtlOption[];
  readonly sessionAffinityHeader?: string | undefined;
}

export const PROVIDER_CACHE_CAPABILITIES: Readonly<Record<string, ProviderCacheCapability>> = {
  anthropic: {
    provider: 'anthropic',
    type: 'explicit',
    maxBreakpoints: 4,
    minCacheableTokens: 512,
    readCostMultiplier: 0.1,
    defaultStableTtl: '5m',
    ttlOptions: [
      { label: '5m', ttlSeconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', ttlSeconds: 3_600, writeCostMultiplier: 2.0 },
    ],
  },
  'anthropic-vertex': {
    provider: 'anthropic-vertex',
    type: 'explicit',
    maxBreakpoints: 4,
    minCacheableTokens: 512,
    readCostMultiplier: 0.1,
    defaultStableTtl: '5m',
    ttlOptions: [
      { label: '5m', ttlSeconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', ttlSeconds: 3_600, writeCostMultiplier: 2.0 },
    ],
  },
  'amazon-bedrock': {
    provider: 'amazon-bedrock',
    type: 'explicit',
    maxBreakpoints: 4,
    minCacheableTokens: 512,
    readCostMultiplier: 0.1,
    defaultStableTtl: '5m',
    ttlOptions: [
      { label: '5m', ttlSeconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', ttlSeconds: 3_600, writeCostMultiplier: 2.0 },
    ],
  },
  'github-copilot': {
    provider: 'github-copilot',
    type: 'explicit',
    maxBreakpoints: 4,
    minCacheableTokens: 512,
    readCostMultiplier: 0.1,
    defaultStableTtl: '5m',
    ttlOptions: [
      { label: '5m', ttlSeconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', ttlSeconds: 3_600, writeCostMultiplier: 2.0 },
    ],
  },
  google: {
    provider: 'google',
    type: 'explicit',
    maxBreakpoints: 1,
    minCacheableTokens: 32_768,
    readCostMultiplier: 0.25,
    defaultStableTtl: 'configurable',
    ttlOptions: [{ label: 'configurable', ttlSeconds: 3_600, writeCostMultiplier: 1.0 }],
  },
  openai: {
    provider: 'openai',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  'openai-codex': {
    provider: 'openai-codex',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  openrouter: {
    provider: 'openrouter',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  groq: {
    provider: 'groq',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  together: {
    provider: 'together',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  fireworks: {
    provider: 'fireworks',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 1_024,
    readCostMultiplier: 0.5,
    defaultStableTtl: '5m',
    ttlOptions: [],
    sessionAffinityHeader: 'x-session-affinity',
  },
  deepseek: {
    provider: 'deepseek',
    type: 'automatic',
    maxBreakpoints: 0,
    minCacheableTokens: 64,
    readCostMultiplier: 0.1,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  ollama: {
    provider: 'ollama',
    type: 'implicit',
    maxBreakpoints: 0,
    minCacheableTokens: 0,
    readCostMultiplier: 1.0,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  'lm-studio': {
    provider: 'lm-studio',
    type: 'implicit',
    maxBreakpoints: 0,
    minCacheableTokens: 0,
    readCostMultiplier: 1.0,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  'llama-cpp': {
    provider: 'llama-cpp',
    type: 'implicit',
    maxBreakpoints: 0,
    minCacheableTokens: 0,
    readCostMultiplier: 1.0,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
  sglang: {
    provider: 'sglang',
    type: 'implicit',
    maxBreakpoints: 0,
    minCacheableTokens: 0,
    readCostMultiplier: 1.0,
    defaultStableTtl: '5m',
    ttlOptions: [],
  },
};

export function getCacheCapability(provider: string): ProviderCacheCapability {
  const norm = provider.toLowerCase() === 'gemini' ? 'google' : provider.toLowerCase();
  return (Object.hasOwn(PROVIDER_CACHE_CAPABILITIES, norm) ? PROVIDER_CACHE_CAPABILITIES[norm] : undefined) ?? {
    provider: norm,
    type: 'none',
    maxBreakpoints: 0,
    minCacheableTokens: 0,
    readCostMultiplier: 1.0,
    defaultStableTtl: '5m',
    ttlOptions: [],
  };
}

export function oneHourWriteCostMultiplier(provider: string): number | undefined {
  const cap = getCacheCapability(provider);
  return cap.ttlOptions.find((o) => o.label === '1h')?.writeCostMultiplier;
}

// ---------------------------------------------------------------------------
// Breakpoint Strategy Resolution & Hit-Rate Tracking
// ---------------------------------------------------------------------------

export type CacheBreakpointTarget = 'system_and_tools' | 'conversation';

export interface CacheBreakpointPlan {
  readonly target: CacheBreakpointTarget;
  readonly ttl: CacheTtlLabel;
}

export interface CacheStrategyContext {
  readonly provider: string;
  readonly systemPromptTokens: number;
  readonly toolTokens: number;
  readonly conversationTokens: number;
  readonly noCacheWrite?: boolean | undefined;
}

export interface CacheStrategyConfig {
  readonly enabled?: boolean | undefined;
  readonly stableTtl?: '5m' | '1h' | undefined;
}

export interface ResolvedCacheStrategy {
  readonly capability: ProviderCacheCapability;
  readonly prefixStable: boolean;
  readonly breakpoints: readonly CacheBreakpointPlan[];
  readonly refreshAfterTurns: number;
}

export function resolveCacheStrategy(
  context: CacheStrategyContext,
  config?: CacheStrategyConfig,
): ResolvedCacheStrategy {
  const cap = getCacheCapability(context.provider);
  if (config?.enabled === false || context.noCacheWrite === true || cap.type === 'none') {
    return { capability: cap, prefixStable: false, breakpoints: [], refreshAfterTurns: 10 };
  }
  if (cap.type !== 'explicit') {
    return { capability: cap, prefixStable: true, breakpoints: [], refreshAfterTurns: 10 };
  }

  const stableTtl: CacheTtlLabel = config?.stableTtl ?? cap.defaultStableTtl;
  const dynamicTtl: CacheTtlLabel = cap.ttlOptions.some((o) => o.label === '5m') ? '5m' : cap.defaultStableTtl;
  const breakpoints: CacheBreakpointPlan[] = [];

  const beginning = context.systemPromptTokens + context.toolTokens;
  if (beginning >= cap.minCacheableTokens && cap.maxBreakpoints > 0) {
    breakpoints.push({ target: 'system_and_tools', ttl: stableTtl });
  }
  if (beginning + context.conversationTokens >= cap.minCacheableTokens && cap.maxBreakpoints > breakpoints.length) {
    breakpoints.push({ target: 'conversation', ttl: dynamicTtl });
  }

  return {
    capability: cap,
    prefixStable: true,
    breakpoints,
    refreshAfterTurns: 10,
  };
}

export interface CacheHitMetrics {
  readonly turnsRecorded: number;
  readonly totalFreshInputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalCacheWriteLongTokens: number;
  readonly hitRate: number;
}

export class CacheHitTracker {
  private turns = 0;
  private freshInput = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private cacheWriteLong = 0;

  recordTurn(usage: {
    readonly inputTokens: number;
    readonly cacheReadTokens?: number | undefined;
    readonly cacheWriteTokens?: number | undefined;
    readonly cacheWriteLongTokens?: number | undefined;
  }): number {
    this.turns += 1;
    this.freshInput += Math.max(0, usage.inputTokens);
    this.cacheRead += Math.max(0, usage.cacheReadTokens ?? 0);
    this.cacheWrite += Math.max(0, usage.cacheWriteTokens ?? 0);
    this.cacheWriteLong += Math.max(0, usage.cacheWriteLongTokens ?? 0);
    return this.getHitRate();
  }

  getHitRate(): number {
    const denom = this.freshInput + this.cacheRead + this.cacheWrite;
    if (denom <= 0) return 0;
    return this.cacheRead / denom;
  }

  getMetrics(): CacheHitMetrics {
    return {
      turnsRecorded: this.turns,
      totalFreshInputTokens: this.freshInput,
      totalCacheReadTokens: this.cacheRead,
      totalCacheWriteTokens: this.cacheWrite,
      totalCacheWriteLongTokens: this.cacheWriteLong,
      hitRate: this.getHitRate(),
    };
  }
}

// ---------------------------------------------------------------------------
// Anthropic Wire-Level Cache Breakpoint Placement
// ---------------------------------------------------------------------------

export interface AnthropicSystemBlock {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral'; ttl?: '1h' } | undefined;
}

export interface AnthropicContentBlock {
  type: string;
  text?: string | undefined;
  content?: string | undefined;
  cache_control?: { type: 'ephemeral'; ttl?: '1h' } | undefined;
  [key: string]: unknown;
}

export interface AnthropicMessageWire {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

export interface AnthropicToolWire {
  name: string;
  description: string;
  input_schema: unknown;
  /** Claude reads it only once something in the conversation refers to it. */
  defer_loading?: true | undefined;
  cache_control?: { type: 'ephemeral'; ttl?: '1h' } | undefined;
}

export interface AnthropicCachePlacementBody {
  system?: AnthropicSystemBlock[] | undefined;
  tools?: AnthropicToolWire[] | undefined;
  messages: AnthropicMessageWire[];
}

export interface AnthropicCachePlacementResult {
  readonly appliedBreakpoints: number;
  readonly needsExtendedTtlBeta: boolean;
  readonly body: AnthropicCachePlacementBody;
}

export function makeCacheControl(ttl: CacheTtlLabel): { type: 'ephemeral'; ttl?: '1h' } {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

function cloneAnthropicBody(body: {
  readonly system?: readonly AnthropicSystemBlock[] | undefined;
  readonly tools?: readonly AnthropicToolWire[] | undefined;
  readonly messages: readonly AnthropicMessageWire[];
}): AnthropicCachePlacementBody {
  const system: AnthropicSystemBlock[] | undefined = body.system
    ? body.system.map((s) => ({
        ...s,
        ...(s.cache_control ? { cache_control: { ...s.cache_control } } : {}),
      }))
    : undefined;
  const tools: AnthropicToolWire[] | undefined = body.tools
    ? body.tools.map((t) => ({
        ...t,
        ...(t.cache_control ? { cache_control: { ...t.cache_control } } : {}),
      }))
    : undefined;
  const messages: AnthropicMessageWire[] = body.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string'
      ? m.content
      : m.content.map((b) => ({
          ...b,
          ...(b.cache_control ? { cache_control: { ...b.cache_control } } : {}),
        })),
  }));
  return {
    ...(system !== undefined ? { system } : {}),
    ...(tools !== undefined ? { tools } : {}),
    messages,
  };
}

function countExistingCacheControls(body: AnthropicCachePlacementBody): { readonly count: number; readonly has1h: boolean } {
  let count = 0;
  let has1h = false;
  for (const s of body.system ?? []) {
    if (s.cache_control !== undefined) {
      count += 1;
      if (s.cache_control.ttl === '1h') has1h = true;
    }
  }
  for (const t of body.tools ?? []) {
    if (t.cache_control !== undefined) {
      count += 1;
      if (t.cache_control.ttl === '1h') has1h = true;
    }
  }
  for (const m of body.messages) {
    if (typeof m.content === 'string') continue;
    for (const b of m.content) {
      if (b.cache_control !== undefined) {
        count += 1;
        if (b.cache_control.ttl === '1h') has1h = true;
      }
    }
  }
  return { count, has1h };
}

function isCacheableAnthropicBlock(block: AnthropicContentBlock): boolean {
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false;
  if (block.type === 'text') {
    return typeof block.text === 'string' && block.text.trim().length > 0;
  }
  if (block.type === 'tool_result') {
    if (typeof block.content === 'string') {
      return block.content.trim().length > 0;
    }
    if (Array.isArray(block.content)) {
      return (block.content as unknown[]).some((part) => {
        if (!part || typeof part !== 'object') return false;
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === 'text') {
          return typeof p.text === 'string' && p.text.trim().length > 0;
        }
        return true;
      });
    }
    return false;
  }
  return true;
}

type Markable = { cache_control?: { type: 'ephemeral'; ttl?: '1h' } | undefined };

/** The last thing in a message that a mark can stand on. */
function endOf(message: AnthropicMessageWire): Markable | undefined {
  if (typeof message.content !== 'string') return message.content.findLast(isCacheableAnthropicBlock);
  if (!message.content.trim()) return undefined;
  const block: AnthropicContentBlock = { type: 'text', text: message.content };
  message.content = [block];
  return block;
}

/**
 * Says with marks in a copy of the request what Claude is to keep: the tools and the instructions, and the conversation up to
 * its end, where the next request goes on. Claude looks for what it kept only a short way back from a mark, so another one
 * stands where the request before this one ended.
 */
export function applyAnthropicCacheBreakpoints(
  body: {
    readonly system?: readonly AnthropicSystemBlock[] | undefined;
    readonly tools?: readonly AnthropicToolWire[] | undefined;
    readonly messages: readonly AnthropicMessageWire[];
  },
  strategy: ResolvedCacheStrategy,
): AnthropicCachePlacementResult {
  const cloned = cloneAnthropicBody(body);
  const existing = countExistingCacheControls(cloned);
  let left = Math.max(0, strategy.capability.maxBreakpoints - existing.count);
  let appliedBreakpoints = 0;
  let needsExtendedTtlBeta = existing.has1h;
  const mark = (target: CacheBreakpointTarget, places: () => ReadonlyArray<Markable | undefined>): void => {
    const ttl = strategy.breakpoints.find((planned) => planned.target === target)?.ttl;
    if (ttl === undefined) return;
    for (const place of places()) {
      if (!place || place.cache_control !== undefined || left === 0) continue;
      place.cache_control = makeCacheControl(ttl);
      left -= 1;
      appliedBreakpoints += 1;
      needsExtendedTtlBeta ||= ttl === '1h';
    }
  };
  mark('system_and_tools', () => [cloned.system?.findLast(({ text }) => text.trim().length > 0) ?? cloned.tools?.findLast((tool) => !tool.defer_loading)]);
  mark('conversation', () => {
    const { messages } = cloned;
    const before = messages.slice(0, Math.max(0, messages.findLastIndex(({ role }) => role === 'assistant'))).findLast(({ role }) => role === 'user');
    return [messages.at(-1), before].map((message) => message && endOf(message));
  });
  return { appliedBreakpoints, needsExtendedTtlBeta, body: cloned };
}

/** Stable OpenAI prompt cache key deliberately excluding `reasoningEffort`. */
export function computeStablePromptCacheKey(provider: string, model: string, systemPrompt?: string): string {
  const digest = createHash('sha256')
    .update(`${provider.toLowerCase()}\0${model}\0${systemPrompt ?? ''}`)
    .digest('hex')
    .slice(0, 24);
  return `gv-pc-${digest}`;
}

// ---------------------------------------------------------------------------
// Gemini Explicit `cachedContents` Manager
// ---------------------------------------------------------------------------

export const GEMINI_CACHE_TTL_SECONDS = 3_600;
export const GEMINI_CACHED_CONTENT_LIMIT = 4;
export const GEMINI_SEEN_INPUT_LIMIT = 16;
export const GEMINI_MIN_CACHE_ESTIMATED_TOKENS = 28_000;
const GEMINI_BELOW_CACHE_MINIMUM_RE = /min_total_token_count|too small/i;
/** From Gemini 4 on, Google keeps the beginning of a chat by itself and takes none that is made by hand. */
const KEPT_BY_GOOGLE_ITSELF_RE = /^(?:models\/)?gemini-(?:[4-9]|helium)(?=[-.]|$)/i;
const GEMINI_RESOURCE_NAME_RE = /^cachedContents\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

interface GeminiCacheEntry {
  readonly resourceName: string;
  readonly scopeHash: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly fetchImpl: CacheFetchLike;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly expiresAt: number;
  lastUsedAt: number;
}

export type CacheFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** What every request of a chat begins with, and where it goes. */
interface GeminiBeginning {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly systemPrompt?: string | undefined;
  readonly tools?: unknown;
  readonly fetchImpl: CacheFetchLike;
  readonly resolvedAddresses?: readonly string[] | undefined;
}

export class GeminiExplicitCacheManager {
  private readonly seenOnce = new Set<string>();
  private readonly entries = new Map<string, GeminiCacheEntry>();
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  private readonly claimedForDeletion = new WeakSet<GeminiCacheEntry>();
  private uncacheableKey?: string | undefined;
  private generation = 0;
  private readonly defaultDnsLookupFn?: DnsLookupFn | undefined;

  constructor(options?: { readonly dnsLookupFn?: DnsLookupFn | undefined }) {
    this.defaultDnsLookupFn = options?.dnsLookupFn;
  }

  computeKey(model: string, systemPrompt: string | undefined, tools: unknown): string {
    return createHash('sha256')
      .update(`${model}\0${systemPrompt ?? ''}\0${JSON.stringify(tools ?? [])}`)
      .digest('hex');
  }

  private computeScopeHash(baseUrl: string, apiKey: string): string {
    const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
    const apiKeyHash = createHash('sha256').update(apiKey).digest('hex');
    return createHash('sha256')
      .update(`${normalizedBase}\0${apiKeyHash}`)
      .digest('hex');
  }

  computeScopedKey(baseUrl: string, apiKey: string, contentKey: string): string {
    const scopeHash = this.computeScopeHash(baseUrl, apiKey);
    return createHash('sha256')
      .update(`${scopeHash}\0${contentKey}`)
      .digest('hex');
  }

  invalidateByResource(resourceName: string, scope?: { readonly baseUrl: string; readonly apiKey: string }): void {
    const targetScopeHash = scope ? this.computeScopeHash(scope.baseUrl, scope.apiKey) : undefined;
    for (const [k, v] of this.entries.entries()) {
      if (v.resourceName === resourceName && (!targetScopeHash || v.scopeHash === targetScopeHash)) {
        this.entries.delete(k);
        if (targetScopeHash) return;
      }
    }
  }

  invalidateByName(cachedContentName: string, scope?: { readonly baseUrl: string; readonly apiKey: string }): void {
    this.invalidateByResource(cachedContentName, scope);
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.seenOnce.clear();
    this.inflight.clear();
    this.uncacheableKey = undefined;
  }

  /** What it is kept under, unless it is too short to be or the model keeps it by itself. */
  private keyOf({ baseUrl, apiKey, model, systemPrompt, tools }: GeminiBeginning): string | undefined {
    if (KEPT_BY_GOOGLE_ITSELF_RE.test(model)) return undefined;
    const estimatedChars = (systemPrompt?.length ?? 0) + JSON.stringify(tools ?? []).length;
    if (estimatedChars / 3 < GEMINI_MIN_CACHE_ESTIMATED_TOKENS) return undefined;
    return this.computeScopedKey(baseUrl, apiKey, this.computeKey(model, systemPrompt, tools));
  }

  /** The name to send for the beginning of a chat. The first time there is none: it is made meanwhile, for the requests after this one. */
  nameFor(input: GeminiBeginning): string | undefined {
    const key = this.keyOf(input);
    if (key === undefined) return undefined;
    const kept = this.keptName(key, Date.now());
    if (kept === undefined) void this.resolveOrCreate(input);
    return kept;
  }

  private keptName(key: string, now: number): string | undefined {
    const existing = this.entries.get(key);
    if (!existing || existing.expiresAt <= now + 60_000) return undefined;
    existing.lastUsedAt = now;
    return existing.resourceName;
  }

  async resolveOrCreate(input: GeminiBeginning & {
    readonly signal?: AbortSignal | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly now?: (() => number) | undefined;
  }): Promise<string | undefined> {
    const now = (input.now ?? Date.now)();
    const key = this.keyOf(input);
    if (key === undefined || this.uncacheableKey === key) return undefined;
    const scopeHash = this.computeScopeHash(input.baseUrl, input.apiKey);

    const kept = this.keptName(key, now);
    if (kept !== undefined) return kept;
    // Remove expired entry immediately so it does not cause evictIfFull to evict a live entry
    this.entries.delete(key);

    // First encounter records in seenOnce (implicit caching handles single-use requests)
    if (!this.seenOnce.has(key)) {
      if (this.seenOnce.size >= GEMINI_SEEN_INPUT_LIMIT) {
        const oldest = this.seenOnce.values().next().value;
        if (oldest !== undefined) this.seenOnce.delete(oldest);
      }
      this.seenOnce.add(key);
      return undefined;
    }

    const raceCallerSignal = (promise: Promise<string | undefined>, signal?: AbortSignal): Promise<string | undefined> => {
      if (!signal) return promise;
      if (signal.aborted) return Promise.resolve(undefined);
      return new Promise<string | undefined>((resolve) => {
        const onAbort = (): void => resolve(undefined);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          () => {
            signal.removeEventListener('abort', onAbort);
            resolve(undefined);
          },
        );
      });
    };

    const active = this.inflight.get(key);
    if (active) return raceCallerSignal(active, input.signal);
    if (input.signal?.aborted) return undefined;

    const startGen = this.generation;
    const effectiveDnsLookupFn = input.dnsLookupFn ?? this.defaultDnsLookupFn;
    const createPromise: Promise<string | undefined> = (async (): Promise<string | undefined> => {
      try {
        const normalizedModel = input.model.startsWith('models/') ? input.model : `models/${input.model}`;
        let safeBase: string;
        let pinnedAddresses: readonly string[] | undefined;
        if (input.resolvedAddresses && input.resolvedAddresses.length > 0 && !effectiveDnsLookupFn) {
          safeBase = assertSafeServiceBaseUrl(input.baseUrl, 'Gemini explicit cache baseUrl');
          pinnedAddresses = input.resolvedAddresses;
        } else {
          const dest = await resolveSafeServiceDestination(input.baseUrl, 'Gemini explicit cache baseUrl', {
            ...(effectiveDnsLookupFn ? { dnsLookupFn: effectiveDnsLookupFn } : {}),
            allowUnresolvedDns: input.fetchImpl !== fetch && !effectiveDnsLookupFn,
          });
          safeBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
          pinnedAddresses = dest.addresses;
        }
        const url = `${safeBase}/cachedContents`;
        const body: Record<string, unknown> = {
          model: normalizedModel,
          ttl: `${GEMINI_CACHE_TTL_SECONDS}s`,
        };
        if (input.systemPrompt) {
          body['systemInstruction'] = { parts: [{ text: input.systemPrompt }] };
        }
        if (Array.isArray(input.tools) && input.tools.length > 0) {
          body['tools'] = input.tools;
        }
        const reqHeaders = {
          'Content-Type': 'application/json',
          'x-goog-api-key': input.apiKey,
        };
        const reqBody = JSON.stringify(body);
        const res = await requestUntilSilent('Gemini', (reqSignal) => input.fetchImpl === fetch && pinnedAddresses && pinnedAddresses.length > 0
          ? pinnedHttpRequestAnyAddress(new URL(url), pinnedAddresses, {
              method: 'POST',
              headers: reqHeaders,
              body: reqBody,
              signal: reqSignal,
            })
          : input.fetchImpl(url, {
              method: 'POST',
              redirect: 'manual',
              signal: reqSignal,
              headers: reqHeaders,
              body: reqBody,
            }));
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => {});
          return undefined;
        }
        if (!res.ok) {
          const errText = await readBoundedTextStrict(res, 64 * 1024, 'Gemini cache error').catch(() => '');
          if (res.status === 400 && GEMINI_BELOW_CACHE_MINIMUM_RE.test(errText)) {
            this.uncacheableKey = key;
          }
          return undefined;
        }
        const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'Gemini')) as {
          name?: unknown;
          expireTime?: unknown;
        };
        if (typeof json.name !== 'string' || !GEMINI_RESOURCE_NAME_RE.test(json.name)) return undefined;
        // Generation fence: if clear()/dispose() ran while create was in flight, delete the orphan server resource!
        if (this.generation !== startGen) {
          await this.deleteRemoteResource(safeBase, input.apiKey, json.name, input.fetchImpl, effectiveDnsLookupFn);
          return undefined;
        }
        const parsedExpireMs = typeof json.expireTime === 'string' ? Date.parse(json.expireTime) : Number.NaN;
        const expiresAt = Number.isFinite(parsedExpireMs) && parsedExpireMs > now
          ? parsedExpireMs
          : now + GEMINI_CACHE_TTL_SECONDS * 1000;
        // Synchronously collect and remove LRU victims + insert the new entry in one atomic turn
        // so concurrent resolveOrCreate() calls can never exceed GEMINI_CACHED_CONTENT_LIMIT.
        const evictedVictims = this.collectEvictionVictims();
        const entry: GeminiCacheEntry = {
          resourceName: json.name,
          scopeHash,
          baseUrl: safeBase,
          apiKey: input.apiKey,
          fetchImpl: input.fetchImpl,
          ...(effectiveDnsLookupFn ? { dnsLookupFn: effectiveDnsLookupFn } : {}),
          expiresAt,
          lastUsedAt: now,
        };
        this.entries.set(key, entry);
        if (evictedVictims.length > 0) {
          await Promise.all(
            evictedVictims.map((v) =>
              this.deleteRemoteResource(v.baseUrl, v.apiKey, v.resourceName, v.fetchImpl, v.dnsLookupFn),
            ),
          );
        }
        if (this.generation !== startGen) {
          // If clear() (not dispose()/eviction) invalidated this generation while eviction DELETEs
          // were in flight, delete the newly created server resource so it never leaks as an orphan.
          if (!this.claimedForDeletion.has(entry)) {
            this.claimedForDeletion.add(entry);
            await this.deleteRemoteResource(safeBase, input.apiKey, json.name, input.fetchImpl, effectiveDnsLookupFn);
          }
          return undefined;
        }
        return json.name;
      } catch {
        return undefined;
      }
    })();
    void createPromise.finally(() => {
      if (this.inflight.get(key) === createPromise) {
        this.inflight.delete(key);
      }
    });

    this.inflight.set(key, createPromise);
    return raceCallerSignal(createPromise, input.signal);
  }

  private async deleteRemoteResource(
    baseUrl: string,
    apiKey: string,
    resourceName: string,
    fetchImpl: CacheFetchLike,
    dnsLookupFn?: DnsLookupFn,
  ): Promise<void> {
    if (!GEMINI_RESOURCE_NAME_RE.test(resourceName)) return;
    const effectiveDnsLookupFn = dnsLookupFn ?? this.defaultDnsLookupFn;
    try {
      const dest = await resolveSafeServiceDestination(baseUrl, 'Gemini explicit cache baseUrl', {
        ...(effectiveDnsLookupFn ? { dnsLookupFn: effectiveDnsLookupFn } : {}),
        allowUnresolvedDns: fetchImpl !== fetch && !effectiveDnsLookupFn,
      });
      const safeBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const deleteUrl = `${safeBase}/${resourceName}`;
      const reqHeaders = { 'x-goog-api-key': apiKey };
      const res = await requestUntilSilent('Gemini', (reqSignal) => fetchImpl === fetch && dest.addresses.length > 0
        ? pinnedHttpRequestAnyAddress(new URL(deleteUrl), dest.addresses, {
            method: 'DELETE',
            headers: reqHeaders,
            signal: reqSignal,
          })
        : fetchImpl(deleteUrl, {
            method: 'DELETE',
            redirect: 'manual',
            signal: reqSignal,
            headers: reqHeaders,
          }));
      await res.body?.cancel().catch(() => {});
    } catch {
      // best-effort cleanup
    }
  }

  private collectEvictionVictims(): GeminiCacheEntry[] {
    const victims: GeminiCacheEntry[] = [];
    while (this.entries.size >= GEMINI_CACHED_CONTENT_LIMIT) {
      let oldestKey: string | undefined;
      let oldestTs = Infinity;
      for (const [k, v] of this.entries.entries()) {
        if (v.lastUsedAt < oldestTs) {
          oldestTs = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const victim = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.claimedForDeletion.add(victim);
      victims.push(victim);
    }
    return victims;
  }

  async dispose(_baseUrl?: string, _apiKey?: string, _fetchImpl?: CacheFetchLike): Promise<void> {
    this.generation += 1;
    const victims = [...this.entries.values()];
    for (const v of victims) {
      this.claimedForDeletion.add(v);
    }
    this.entries.clear();
    this.seenOnce.clear();
    this.inflight.clear();
    this.uncacheableKey = undefined;
    await Promise.all(
      victims.map((v) => this.deleteRemoteResource(v.baseUrl, v.apiKey, v.resourceName, v.fetchImpl, v.dnsLookupFn)),
    );
  }
}

// ---------------------------------------------------------------------------
// Cache-Preserving Append-Only Tool-Loadout Deltas
// ---------------------------------------------------------------------------

export interface ToolLoadoutDelta {
  readonly toolsAdded: readonly string[];
  readonly toolsRemoved: readonly string[];
  readonly changed: boolean;
}

/**
 * Compute a deterministic diff between a session's previous active tool names
 * and the current live tool names so mid-session tool changes can be emitted as
 * append-only context deltas without mutating turn-1 cached prefixes.
 */
export function computeToolLoadoutDelta(
  previousToolNames: readonly string[],
  currentToolNames: readonly string[],
): ToolLoadoutDelta {
  const prevSet = new Set(previousToolNames);
  const currSet = new Set(currentToolNames);
  const toolsAdded = [...currSet].filter((name) => !prevSet.has(name)).sort();
  const toolsRemoved = [...prevSet].filter((name) => !currSet.has(name)).sort();
  return {
    toolsAdded,
    toolsRemoved,
    changed: toolsAdded.length > 0 || toolsRemoved.length > 0,
  };
}

/**
 * Format a deterministic append-only `[Tool Loadout Update]` context delta
 * message describing mid-session tool additions and removals.
 */
export function formatToolLoadoutDeltaNotice(
  delta: Pick<ToolLoadoutDelta, 'toolsAdded' | 'toolsRemoved'>,
  addedToolSummaries?: ReadonlyArray<{ readonly name: string; readonly description: string }>,
  /** What the model has to do with an added tool before it can call it. */
  first?: 'load' | 'look up' | undefined,
): string {
  const lines: string[] = ['[Tool Loadout Update]'];
  if (delta.toolsAdded.length > 0) {
    lines.push(`Tools added: ${delta.toolsAdded.map(nameForModels).join(', ')}`);
    if (addedToolSummaries && addedToolSummaries.length > 0) {
      const byName = new Map(addedToolSummaries.map((t) => [t.name, t.description]));
      for (const name of delta.toolsAdded) {
        const desc = byName.get(name)?.trim();
        if (desc) {
          lines.push(`- ${nameForModels(name)}: ${desc}`);
        }
      }
    }
  }
  if (delta.toolsRemoved.length > 0) {
    lines.push(`Tools removed: ${delta.toolsRemoved.map(nameForModels).join(', ')}`);
  }
  lines.push(!first || delta.toolsAdded.length === 0 ? 'Active callable tool availability has been updated accordingly.'
    : first === 'load' ? 'Load an added tool with find_tools before you first call it.'
      : 'Look an added tool up with describe_tools before you first use it with call_tool.');
  return lines.join('\n');
}
