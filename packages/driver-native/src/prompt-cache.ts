import { createHash } from 'node:crypto';
import { readBoundedJsonStrict, readBoundedTextStrict } from '@goodvibes/sandbox';

/**
 * Full prompt-caching capability registry, multi-breakpoint strategy engine,
 * Anthropic/OpenAI/Gemini wire placement, hit-rate tracking, and EV-guarded
 * prompt-cache warming lifted from `main`.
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
  readonly keepAlive?: number | undefined;
}

export const PROVIDER_CACHE_CAPABILITIES: Readonly<Record<string, ProviderCacheCapability>> = {
  anthropic: {
    provider: 'anthropic',
    type: 'explicit',
    maxBreakpoints: 4,
    minCacheableTokens: 1_024,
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
    minCacheableTokens: 1_024,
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
    minCacheableTokens: 1_024,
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
    minCacheableTokens: 1_024,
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
    keepAlive: -1,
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

export type CacheBreakpointTarget = 'system_and_tools' | 'conversation_prefix' | 'last_tool_result' | 'dynamic';

export interface CacheBreakpointPlan {
  readonly target: CacheBreakpointTarget;
  readonly ttl: CacheTtlLabel;
}

export interface CacheStrategyContext {
  readonly provider: string;
  readonly systemPromptTokens: number;
  readonly toolTokens: number;
  readonly conversationTurns: number;
  readonly conversationTokens: number;
  readonly recentCacheHitRate?: number | undefined;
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

  // BP1: static system prompt + tool definitions
  if (context.systemPromptTokens + context.toolTokens >= cap.minCacheableTokens && breakpoints.length < cap.maxBreakpoints) {
    breakpoints.push({ target: 'system_and_tools', ttl: stableTtl });
  }
  // BP2: conversation prefix checkpoint
  if (
    breakpoints.length < cap.maxBreakpoints
    && context.conversationTurns >= 2
    && context.conversationTokens >= cap.minCacheableTokens
  ) {
    breakpoints.push({ target: 'conversation_prefix', ttl: dynamicTtl });
  }
  // BP3: largest recent tool result checkpoint
  if (breakpoints.length < cap.maxBreakpoints && context.conversationTurns >= 3) {
    breakpoints.push({ target: 'last_tool_result', ttl: dynamicTtl });
  }
  // BP4: dynamic fallback breakpoint when recent hit rate drops below 30%
  if (
    breakpoints.length < cap.maxBreakpoints
    && context.recentCacheHitRate !== undefined
    && context.recentCacheHitRate < 0.3
  ) {
    breakpoints.push({ target: 'dynamic', ttl: dynamicTtl });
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
    const denom = this.freshInput + this.cacheRead;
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
  cache_control?: { type: 'ephemeral'; ttl?: '1h' } | undefined;
}

export interface AnthropicCachePlacementResult {
  readonly appliedBreakpoints: number;
  readonly needsExtendedTtlBeta: boolean;
}

function makeCacheControl(ttl: CacheTtlLabel): { type: 'ephemeral'; ttl?: '1h' } {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

/**
 * Mutate an Anthropic `/v1/messages` request payload in-place to apply BP1 (system/tools),
 * BP2 (last non-thinking assistant content block), and BP3 (largest tool_result > 500 chars
 * at distance > 2 from BP2). Never places `cache_control` on `thinking` or `redacted_thinking` blocks.
 */
export function applyAnthropicCacheBreakpoints(
  body: {
    system?: AnthropicSystemBlock[] | undefined;
    tools?: AnthropicToolWire[] | undefined;
    messages: AnthropicMessageWire[];
  },
  strategy: ResolvedCacheStrategy,
): AnthropicCachePlacementResult {
  if (strategy.breakpoints.length === 0) {
    return { appliedBreakpoints: 0, needsExtendedTtlBeta: false };
  }

  let applied = 0;
  let needsExtendedTtlBeta = false;

  const bp1 = strategy.breakpoints.find((b) => b.target === 'system_and_tools');
  if (bp1) {
    const cc = makeCacheControl(bp1.ttl);
    if (body.system && body.system.length > 0 && body.system[0]!.text.length > 0) {
      body.system[0]!.cache_control = cc;
      applied += 1;
      if (bp1.ttl === '1h') needsExtendedTtlBeta = true;
    } else if (body.tools && body.tools.length > 0) {
      body.tools[body.tools.length - 1]!.cache_control = cc;
      applied += 1;
      if (bp1.ttl === '1h') needsExtendedTtlBeta = true;
    }
  }

  let bp2MessageIdx = -1;
  const bp2 = strategy.breakpoints.find((b) => b.target === 'conversation_prefix');
  if (bp2 && body.messages.length >= 3) {
    const cc = makeCacheControl(bp2.ttl);
    for (let i = body.messages.length - 2; i >= 0; i -= 1) {
      const msg = body.messages[i]!;
      if (msg.role !== 'assistant') continue;
      if (typeof msg.content === 'string') {
        if (msg.content.trim().length > 0) {
          msg.content = [{ type: 'text', text: msg.content, cache_control: cc }];
          bp2MessageIdx = i;
          applied += 1;
          if (bp2.ttl === '1h') needsExtendedTtlBeta = true;
          break;
        }
        continue;
      }
      for (let b = msg.content.length - 1; b >= 0; b -= 1) {
        const block = msg.content[b]!;
        if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
        if (block.type === 'text' && (!block.text || block.text.length === 0)) continue;
        block.cache_control = cc;
        bp2MessageIdx = i;
        applied += 1;
        if (bp2.ttl === '1h') needsExtendedTtlBeta = true;
        break;
      }
      if (bp2MessageIdx >= 0) break;
    }
  }

  let bp3MessageIdx = -1;
  const bp3 = strategy.breakpoints.find((b) => b.target === 'last_tool_result');
  if (bp3 && body.messages.length >= 4) {
    const cc = makeCacheControl(bp3.ttl);
    let bestBlock: AnthropicContentBlock | undefined;
    let bestLen = 500;
    for (let i = 0; i <= body.messages.length - 2; i += 1) {
      if (bp2MessageIdx >= 0 && Math.abs(i - bp2MessageIdx) <= 2) continue;
      const msg = body.messages[i]!;
      if (msg.role !== 'user' || typeof msg.content === 'string') continue;
      if (msg.content.some((b) => b.cache_control !== undefined)) continue;
      for (const block of msg.content) {
        if (block.type === 'tool_result' && typeof block.content === 'string' && block.content.length > bestLen) {
          bestLen = block.content.length;
          bestBlock = block;
          bp3MessageIdx = i;
        }
      }
    }
    if (bestBlock) {
      bestBlock.cache_control = cc;
      applied += 1;
      if (bp3.ttl === '1h') needsExtendedTtlBeta = true;
    } else {
      bp3MessageIdx = -1;
    }
  }

  // BP4: dynamic midpoint fallback breakpoint when recent hit rate drops below threshold
  const bp4 = strategy.breakpoints.find((b) => b.target === 'dynamic');
  if (bp4 && body.messages.length >= 2 && applied < strategy.capability.maxBreakpoints) {
    const cc = makeCacheControl(bp4.ttl);
    const maxCandidateIdx = body.messages.length - 2;
    const mid = Math.floor(maxCandidateIdx / 2);
    const candidateOrder: number[] = [];
    for (let offset = 0; offset <= maxCandidateIdx; offset += 1) {
      const left = mid - offset;
      const right = mid + offset;
      if (left >= 0) candidateOrder.push(left);
      if (offset > 0 && right <= maxCandidateIdx) candidateOrder.push(right);
    }
    for (const idx of candidateOrder) {
      if (idx === bp2MessageIdx || idx === bp3MessageIdx) continue;
      const msg = body.messages[idx]!;
      if (typeof msg.content === 'string') {
        if (msg.content.trim().length > 0) {
          msg.content = [{ type: 'text', text: msg.content, cache_control: cc }];
          applied += 1;
          if (bp4.ttl === '1h') needsExtendedTtlBeta = true;
          break;
        }
        continue;
      }
      if (msg.content.some((b) => b.cache_control !== undefined)) continue;
      let placed = false;
      for (let b = msg.content.length - 1; b >= 0; b -= 1) {
        const block = msg.content[b]!;
        if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
        if (block.type === 'text' && (!block.text || block.text.length === 0)) continue;
        block.cache_control = cc;
        applied += 1;
        if (bp4.ttl === '1h') needsExtendedTtlBeta = true;
        placed = true;
        break;
      }
      if (placed) break;
    }
  }

  return { appliedBreakpoints: applied, needsExtendedTtlBeta };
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
const GEMINI_RESOURCE_NAME_RE = /^cachedContents\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

interface GeminiCacheEntry {
  readonly resourceName: string;
  readonly scopeHash: string;
  readonly expiresAt: number;
  lastUsedAt: number;
}

export type CacheFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class GeminiExplicitCacheManager {
  private readonly seenOnce = new Set<string>();
  private readonly entries = new Map<string, GeminiCacheEntry>();
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  private uncacheableKey?: string | undefined;
  private generation = 0;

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

  async resolveOrCreate(input: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly model: string;
    readonly systemPrompt?: string | undefined;
    readonly tools?: unknown;
    readonly signal?: AbortSignal | undefined;
    readonly fetchImpl: CacheFetchLike;
    readonly now?: (() => number) | undefined;
  }): Promise<string | undefined> {
    const now = (input.now ?? Date.now)();
    const estimatedChars = (input.systemPrompt?.length ?? 0) + JSON.stringify(input.tools ?? []).length;
    if (estimatedChars / 3 < GEMINI_MIN_CACHE_ESTIMATED_TOKENS) {
      return undefined;
    }
    const contentKey = this.computeKey(input.model, input.systemPrompt, input.tools);
    const scopeHash = this.computeScopeHash(input.baseUrl, input.apiKey);
    const key = this.computeScopedKey(input.baseUrl, input.apiKey, contentKey);
    if (this.uncacheableKey === key) return undefined;

    const existing = this.entries.get(key);
    if (existing) {
      if (existing.expiresAt > now + 60_000) {
        existing.lastUsedAt = now;
        return existing.resourceName;
      }
      // Remove expired entry immediately so it does not cause evictIfFull to evict a live entry
      this.entries.delete(key);
    }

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
    const createPromise: Promise<string | undefined> = (async (): Promise<string | undefined> => {
      try {
        const normalizedModel = input.model.startsWith('models/') ? input.model : `models/${input.model}`;
        const url = `${input.baseUrl.replace(/\/$/, '')}/cachedContents`;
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
        const res = await input.fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': input.apiKey,
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const errText = await readBoundedTextStrict(res, 64 * 1024, 'Gemini cache error').catch(() => '');
          if (res.status === 400 && GEMINI_BELOW_CACHE_MINIMUM_RE.test(errText)) {
            this.uncacheableKey = key;
          }
          return undefined;
        }
        const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'Gemini cachedContents')) as {
          name?: unknown;
          expireTime?: unknown;
        };
        if (typeof json.name !== 'string' || !GEMINI_RESOURCE_NAME_RE.test(json.name)) return undefined;
        // Generation fence: if clear()/dispose() ran while create was in flight, delete the orphan server resource!
        if (this.generation !== startGen) {
          await this.deleteRemoteResource(input.baseUrl, input.apiKey, json.name, input.fetchImpl);
          return undefined;
        }
        const parsedExpireMs = typeof json.expireTime === 'string' ? Date.parse(json.expireTime) : Number.NaN;
        const expiresAt = Number.isFinite(parsedExpireMs) && parsedExpireMs > now
          ? parsedExpireMs
          : now + GEMINI_CACHE_TTL_SECONDS * 1000;
        await this.evictIfFull(input.baseUrl, input.apiKey, scopeHash, input.fetchImpl);
        // Second generation fence: if clear()/dispose() ran while evictIfFull was awaiting DELETE, delete the newly created orphan resource too!
        if (this.generation !== startGen) {
          await this.deleteRemoteResource(input.baseUrl, input.apiKey, json.name, input.fetchImpl);
          return undefined;
        }
        this.entries.set(key, {
          resourceName: json.name,
          scopeHash,
          expiresAt,
          lastUsedAt: now,
        });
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
  ): Promise<void> {
    if (!GEMINI_RESOURCE_NAME_RE.test(resourceName)) return;
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/${resourceName}`, {
        method: 'DELETE',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { 'x-goog-api-key': apiKey },
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // best-effort cleanup
    }
  }

  private async evictIfFull(baseUrl: string, apiKey: string, currentScopeHash: string, fetchImpl: CacheFetchLike): Promise<void> {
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
      if (victim.scopeHash === currentScopeHash) {
        await this.deleteRemoteResource(baseUrl, apiKey, victim.resourceName, fetchImpl);
      }
    }
  }

  async dispose(baseUrl: string, apiKey: string, fetchImpl: CacheFetchLike): Promise<void> {
    this.generation += 1;
    const currentScopeHash = this.computeScopeHash(baseUrl, apiKey);
    const victims = [...this.entries.values()];
    this.entries.clear();
    this.seenOnce.clear();
    this.inflight.clear();
    await Promise.all(
      victims
        .filter((v) => v.scopeHash === currentScopeHash)
        .map((v) => this.deleteRemoteResource(baseUrl, apiKey, v.resourceName, fetchImpl)),
    );
  }
}

// ---------------------------------------------------------------------------
// EV-Guarded Prompt Cache Warmer
// ---------------------------------------------------------------------------

export interface PromptCacheWarmingSettings {
  readonly enabled: boolean;
  readonly maxIdleWindowMinutes: number;
  readonly intervalMinutes: number;
}

export const DEFAULT_PROMPT_CACHE_WARMING_SETTINGS: PromptCacheWarmingSettings = {
  enabled: false,
  maxIdleWindowMinutes: 15,
  intervalMinutes: 4,
};

export const MAX_PROMPT_CACHE_WARM_IDLE_MINUTES = 30;
export const DEFAULT_PROMPT_CACHE_WARM_MAX_MISS_STREAK = 2;

export function normalizePromptCacheWarmingSettings(
  raw?: Partial<PromptCacheWarmingSettings>,
): PromptCacheWarmingSettings {
  const rawMaxIdle = typeof raw?.maxIdleWindowMinutes === 'number' && Number.isFinite(raw.maxIdleWindowMinutes)
    ? raw.maxIdleWindowMinutes
    : DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.maxIdleWindowMinutes;
  const maxIdle = Math.max(
    1,
    Math.min(MAX_PROMPT_CACHE_WARM_IDLE_MINUTES, Math.floor(rawMaxIdle)),
  );
  const rawInterval = typeof raw?.intervalMinutes === 'number' && Number.isFinite(raw.intervalMinutes)
    ? raw.intervalMinutes
    : DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.intervalMinutes;
  const interval = Math.max(
    1,
    Math.min(15, maxIdle, Math.floor(rawInterval)),
  );
  return {
    enabled: raw?.enabled ?? DEFAULT_PROMPT_CACHE_WARMING_SETTINGS.enabled,
    maxIdleWindowMinutes: maxIdle,
    intervalMinutes: interval,
  };
}

export type PromptCacheWarmSkipReason =
  | 'disabled'
  | 'paused'
  | 'idle-window-expired'
  | 'budget-exceeded'
  | 'negative-ev'
  | 'unreplayable-thinking'
  | 'miss-streak-disabled'
  | 'in-flight'
  | 'skipped'
  | 'disposed';

export type PromptCacheWarmOutcome =
  | { readonly warmed: true; readonly cacheHit: boolean }
  | { readonly warmed: false; readonly reason: PromptCacheWarmSkipReason };

export interface PromptCacheWarmerOptions {
  readonly settings?: Partial<PromptCacheWarmingSettings> | undefined;
  readonly maxMissStreak?: number | undefined;
  readonly minExpectedValueRatio?: number | undefined;
  readonly minCacheableTokens?: number | undefined;
  readonly getCacheableTokens?: (() => number) | undefined;
  readonly getEstimatedPingCostUsd?: (() => number) | undefined;
  readonly getEstimatedSavingsUsd?: (() => number | undefined) | undefined;
  readonly getSessionSpendUsd?: (() => number) | undefined;
  readonly budgetAlertUsd?: number | undefined;
  readonly shouldWarm?: (() => PromptCacheWarmSkipReason | null) | undefined;
  readonly ping: (signal: AbortSignal) => Promise<{ readonly cacheHit: boolean }>;
  readonly now?: (() => number) | undefined;
}

export class PromptCacheWarmer {
  private settings: PromptCacheWarmingSettings;
  private readonly maxMissStreak: number;
  private readonly minExpectedValueRatio: number;
  private readonly minCacheableTokens: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlightAbort: AbortController | null = null;
  private lastActivityAt: number;
  private consecutiveMisses = 0;
  private paused = false;
  private disposed = false;
  private resetGeneration = 0;

  constructor(private readonly options: PromptCacheWarmerOptions) {
    this.settings = normalizePromptCacheWarmingSettings(options.settings);
    const rawMaxMissStreak = typeof options.maxMissStreak === 'number' && Number.isFinite(options.maxMissStreak)
      ? options.maxMissStreak
      : DEFAULT_PROMPT_CACHE_WARM_MAX_MISS_STREAK;
    this.maxMissStreak = Math.max(1, Math.floor(rawMaxMissStreak));
    this.minExpectedValueRatio = typeof options.minExpectedValueRatio === 'number' && Number.isFinite(options.minExpectedValueRatio)
      ? options.minExpectedValueRatio
      : 1;
    this.minCacheableTokens = typeof options.minCacheableTokens === 'number' && Number.isFinite(options.minCacheableTokens)
      ? options.minCacheableTokens
      : 1_024;
    this.now = options.now ?? (() => Date.now());
    this.lastActivityAt = this.now();
  }

  updateSettings(next: Partial<PromptCacheWarmingSettings>): void {
    this.settings = normalizePromptCacheWarmingSettings({ ...this.settings, ...next });
    if (!this.settings.enabled) {
      this.resetGeneration += 1;
      this.clearTimer();
      this.inFlightAbort?.abort();
      this.inFlightAbort = null;
    } else {
      this.schedule();
    }
  }

  touch(): void {
    if (this.disposed) return;
    this.lastActivityAt = this.now();
    this.paused = false;
    this.consecutiveMisses = 0;
    this.schedule();
  }

  pause(): void {
    this.paused = true;
    this.resetGeneration += 1;
    this.clearTimer();
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
  }

  reset(): void {
    this.resetGeneration += 1;
    this.consecutiveMisses = 0;
    this.clearTimer();
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (this.disposed || this.paused || !this.settings.enabled) return;
    const maxIdleMs = this.settings.maxIdleWindowMinutes * 60_000;
    const intervalMs = this.settings.intervalMinutes * 60_000;
    const idleMs = Math.max(0, this.now() - this.lastActivityAt);
    if (idleMs >= maxIdleMs) return;
    const delay = Math.min(intervalMs, Math.max(1_000, maxIdleMs - idleMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().then((outcome) => {
        if (this.disposed || this.paused || !this.settings.enabled) return;
        if (!outcome.warmed && (
          outcome.reason === 'miss-streak-disabled'
          || outcome.reason === 'budget-exceeded'
          || outcome.reason === 'idle-window-expired'
          || outcome.reason === 'disabled'
          || outcome.reason === 'paused'
          || outcome.reason === 'disposed'
        )) {
          return;
        }
        if (this.consecutiveMisses < this.maxMissStreak) {
          this.schedule();
        }
      });
    }, delay);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  async tick(): Promise<PromptCacheWarmOutcome> {
    if (this.disposed) return { warmed: false, reason: 'disposed' };
    if (this.paused) return { warmed: false, reason: 'paused' };
    if (this.inFlightAbort) return { warmed: false, reason: 'in-flight' };
    if (!this.settings.enabled) return { warmed: false, reason: 'disabled' };
    if (this.consecutiveMisses >= this.maxMissStreak) {
      return { warmed: false, reason: 'miss-streak-disabled' };
    }
    const idleMs = Math.max(0, this.now() - this.lastActivityAt);
    if (idleMs > this.settings.maxIdleWindowMinutes * 60_000) {
      return { warmed: false, reason: 'idle-window-expired' };
    }
    const pingCost = this.options.getEstimatedPingCostUsd?.() ?? 0.005;
    const budget = this.options.budgetAlertUsd ?? 0;
    const spend = this.options.getSessionSpendUsd?.() ?? 0;
    if (budget > 0 && spend + pingCost >= budget) {
      return { warmed: false, reason: 'budget-exceeded' };
    }
    const skipReason = this.options.shouldWarm?.();
    if (skipReason) {
      return { warmed: false, reason: skipReason };
    }
    const cacheableTokens = this.options.getCacheableTokens?.() ?? this.minCacheableTokens;
    if (cacheableTokens < this.minCacheableTokens) {
      return { warmed: false, reason: 'skipped' };
    }
    if (this.options.getEstimatedSavingsUsd) {
      const savings = this.options.getEstimatedSavingsUsd();
      if (
        (savings === undefined && pingCost > 0)
        || (savings !== undefined && savings <= pingCost * this.minExpectedValueRatio)
      ) {
        return { warmed: false, reason: 'negative-ev' };
      }
    }

    const gen = this.resetGeneration;
    const abort = new AbortController();
    this.inFlightAbort = abort;
    try {
      const res = await this.options.ping(abort.signal);
      if (this.disposed) return { warmed: false, reason: 'disposed' };
      if (this.paused) return { warmed: false, reason: 'paused' };
      if (!this.settings.enabled) return { warmed: false, reason: 'disabled' };
      if (gen !== this.resetGeneration) return { warmed: false, reason: 'skipped' };
      if (res.cacheHit) this.consecutiveMisses = 0;
      else this.consecutiveMisses += 1;
      return { warmed: true, cacheHit: res.cacheHit };
    } catch {
      if (gen === this.resetGeneration) {
        this.consecutiveMisses += 1;
      }
      if (this.disposed) return { warmed: false, reason: 'disposed' };
      if (this.paused) return { warmed: false, reason: 'paused' };
      if (!this.settings.enabled) return { warmed: false, reason: 'disabled' };
      return { warmed: false, reason: 'skipped' };
    } finally {
      if (this.inFlightAbort === abort) this.inFlightAbort = null;
    }
  }
}
