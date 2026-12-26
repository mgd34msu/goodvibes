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
import { unrefTimer } from '@goodvibes/contracts';
import { nameForModels } from '@goodvibes/tools-core';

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

function makeCacheControl(ttl: CacheTtlLabel): { type: 'ephemeral'; ttl?: '1h' } {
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

/**
 * Clone an Anthropic `/v1/messages` request payload and apply BP1 (last non-empty system block
 * or last tool), BP2 (last non-thinking assistant content block), BP3 (largest tool_result > 500
 * chars at distance > 2 from BP2), and BP4 (dynamic midpoint fallback) without mutating the caller's
 * payload in place and while strictly respecting `strategy.capability.maxBreakpoints` inclusive of
 * any pre-existing `cache_control` markers. Never places `cache_control` on `thinking` or
 * `redacted_thinking` blocks.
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
  if (strategy.breakpoints.length === 0) {
    return { appliedBreakpoints: 0, needsExtendedTtlBeta: existing.has1h, body: cloned };
  }

  const maxBreakpoints = Math.max(0, strategy.capability.maxBreakpoints);
  let totalBreakpoints = existing.count;
  let applied = 0;
  let needsExtendedTtlBeta = existing.has1h;

  const bp1 = strategy.breakpoints.find((b) => b.target === 'system_and_tools');
  if (bp1 && totalBreakpoints < maxBreakpoints) {
    const cc = makeCacheControl(bp1.ttl);
    let lastCacheableSys: AnthropicSystemBlock | undefined;
    if (cloned.system) {
      for (let i = cloned.system.length - 1; i >= 0; i -= 1) {
        const candidate = cloned.system[i]!;
        if (candidate.text.trim().length > 0) {
          lastCacheableSys = candidate;
          break;
        }
      }
    }
    if (lastCacheableSys) {
      if (lastCacheableSys.cache_control === undefined) {
        lastCacheableSys.cache_control = cc;
        applied += 1;
        totalBreakpoints += 1;
        if (bp1.ttl === '1h') needsExtendedTtlBeta = true;
      }
    } else if (cloned.tools && cloned.tools.length > 0) {
      const lastTool = cloned.tools[cloned.tools.length - 1]!;
      if (lastTool.cache_control === undefined) {
        lastTool.cache_control = cc;
        applied += 1;
        totalBreakpoints += 1;
        if (bp1.ttl === '1h') needsExtendedTtlBeta = true;
      }
    }
  }

  let bp2MessageIdx = -1;
  const bp2 = strategy.breakpoints.find((b) => b.target === 'conversation_prefix');
  if (bp2 && cloned.messages.length >= 3 && totalBreakpoints < maxBreakpoints) {
    const cc = makeCacheControl(bp2.ttl);
    for (let i = cloned.messages.length - 2; i >= 0; i -= 1) {
      const msg = cloned.messages[i]!;
      if (msg.role !== 'assistant') continue;
      if (typeof msg.content === 'string') {
        if (msg.content.trim().length > 0) {
          msg.content = [{ type: 'text', text: msg.content, cache_control: cc }];
          bp2MessageIdx = i;
          applied += 1;
          totalBreakpoints += 1;
          if (bp2.ttl === '1h') needsExtendedTtlBeta = true;
          break;
        }
        continue;
      }
      if (msg.content.some((b) => b.cache_control !== undefined)) continue;
      for (let b = msg.content.length - 1; b >= 0; b -= 1) {
        const block = msg.content[b]!;
        if (!isCacheableAnthropicBlock(block) || block.cache_control !== undefined) continue;
        block.cache_control = cc;
        bp2MessageIdx = i;
        applied += 1;
        totalBreakpoints += 1;
        if (bp2.ttl === '1h') needsExtendedTtlBeta = true;
        break;
      }
      if (bp2MessageIdx >= 0) break;
    }
  }

  let bp3MessageIdx = -1;
  const bp3 = strategy.breakpoints.find((b) => b.target === 'last_tool_result');
  if (bp3 && cloned.messages.length >= 4 && totalBreakpoints < maxBreakpoints) {
    const cc = makeCacheControl(bp3.ttl);
    let bestBlock: AnthropicContentBlock | undefined;
    let bestLen = 500;
    for (let i = 0; i <= cloned.messages.length - 2; i += 1) {
      if (bp2MessageIdx >= 0 && Math.abs(i - bp2MessageIdx) <= 2) continue;
      const msg = cloned.messages[i]!;
      if (msg.role !== 'user' || typeof msg.content === 'string') continue;
      if (msg.content.some((b) => b.cache_control !== undefined)) continue;
      for (const block of msg.content) {
        if (block.type === 'tool_result' && typeof block.content === 'string' && block.content.trim().length > bestLen) {
          bestLen = block.content.trim().length;
          bestBlock = block;
          bp3MessageIdx = i;
        }
      }
    }
    if (bestBlock) {
      bestBlock.cache_control = cc;
      applied += 1;
      totalBreakpoints += 1;
      if (bp3.ttl === '1h') needsExtendedTtlBeta = true;
    } else {
      bp3MessageIdx = -1;
    }
  }

  // BP4: dynamic midpoint fallback breakpoint when recent hit rate drops below threshold
  const bp4 = strategy.breakpoints.find((b) => b.target === 'dynamic');
  if (bp4 && cloned.messages.length >= 2 && totalBreakpoints < maxBreakpoints) {
    const cc = makeCacheControl(bp4.ttl);
    const maxCandidateIdx = cloned.messages.length - 2;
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
      const msg = cloned.messages[idx]!;
      if (typeof msg.content === 'string') {
        if (msg.content.trim().length > 0) {
          msg.content = [{ type: 'text', text: msg.content, cache_control: cc }];
          applied += 1;
          totalBreakpoints += 1;
          if (bp4.ttl === '1h') needsExtendedTtlBeta = true;
          break;
        }
        continue;
      }
      if (msg.content.some((b) => b.cache_control !== undefined)) continue;
      let placed = false;
      for (let b = msg.content.length - 1; b >= 0; b -= 1) {
        const block = msg.content[b]!;
        if (!isCacheableAnthropicBlock(block) || block.cache_control !== undefined) continue;
        block.cache_control = cc;
        applied += 1;
        totalBreakpoints += 1;
        if (bp4.ttl === '1h') needsExtendedTtlBeta = true;
        placed = true;
        break;
      }
      if (placed) break;
    }
  }

  return { appliedBreakpoints: applied, needsExtendedTtlBeta, body: cloned };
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

  /** What it is kept under, unless it is too short to be. */
  private keyOf({ baseUrl, apiKey, model, systemPrompt, tools }: GeminiBeginning): string | undefined {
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
        const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'Gemini cachedContents')) as {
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

export interface PromptCacheWarmerUpdate extends Partial<PromptCacheWarmingSettings> {
  readonly budgetAlertUsd?: number | null | undefined;
}

export class PromptCacheWarmer {
  private settings: PromptCacheWarmingSettings;
  private budgetAlertUsd: number;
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
    this.budgetAlertUsd = typeof options.budgetAlertUsd === 'number' && Number.isFinite(options.budgetAlertUsd) && options.budgetAlertUsd > 0
      ? options.budgetAlertUsd
      : 0;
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

  getBudgetAlertUsd(): number {
    return this.budgetAlertUsd;
  }

  updateSettings(next: PromptCacheWarmerUpdate): void {
    this.settings = normalizePromptCacheWarmingSettings({ ...this.settings, ...next });
    if ('budgetAlertUsd' in next) {
      this.budgetAlertUsd =
        typeof next.budgetAlertUsd === 'number' && Number.isFinite(next.budgetAlertUsd) && next.budgetAlertUsd > 0
          ? next.budgetAlertUsd
          : 0;
    }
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
    unrefTimer(this.timer);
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
    const budget = this.budgetAlertUsd;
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
  lines.push('Active callable tool availability has been updated accordingly.');
  return lines.join('\n');
}
