import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cost, OwnPrice } from '@goodvibes/contracts/usage';
import type { RequestTokens } from '@goodvibes/driver-core';
import { listedPrice, modelKey, priceOrigin, ratesForRequest, type ListedPrice, type PriceList } from '@goodvibes/driver-core/price-list';

/**
 * What a model costs and how much it can read at once: the user's own price, that of
 * its provider, that of its maker in the downloaded list; the context window as given,
 * learned from the provider or known; and the cost of a request with its cache reads
 * and writes.
 */

export interface ModelPrice {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok?: number | undefined;
  readonly cacheWritePerMTok?: number | undefined;
  readonly longRequests?: ListedPrice['longRequests'];
  readonly fast?: ListedPrice['fast'];
}

export interface DetailedModelPricing extends ModelPrice {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly tier?: 'standard' | 'subscription' | undefined;
  readonly asOf?: string | undefined;
}

export type PricingResolution =
  | { readonly status: 'priced'; readonly source: 'user' | 'provider' | 'list'; readonly rates: ModelPrice; readonly provider?: string | undefined }
  | { readonly status: 'priced'; readonly source: 'catalog'; readonly rates: DetailedModelPricing; readonly provider?: string | undefined }
  | { readonly status: 'subscription'; readonly source: 'catalog' }
  | { readonly status: 'unknown' };

export interface UsageCostInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly cacheWriteLongTokens?: number | undefined;
  readonly isFast?: boolean | undefined;
}

export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const DEFAULT_FALLBACK_CONTEXT_WINDOW = 8_192;
export const MIN_LEARNED_CONTEXT_WINDOW = 1_024;
export const MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000;
export const LOCAL_NAME_SUFFIXES = ['.lan', '.internal', '.home.arpa'] as const;

interface CatalogEntry {
  readonly provider: string;
  readonly match: RegExp;
  readonly pricing: DetailedModelPricing;
}

const CATALOG_AS_OF = '2026-04-01';

const MODEL_CATALOG: readonly CatalogEntry[] = [
  // Anthropic
  { provider: 'anthropic', match: /claude-opus-4[-.](?:8|7|6)/i, pricing: { inputPerMTok: 15, outputPerMTok: 75, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75, contextWindow: 200_000, maxOutputTokens: 128_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-opus-4[-.]5/i, pricing: { inputPerMTok: 15, outputPerMTok: 75, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75, contextWindow: 200_000, maxOutputTokens: 64_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-opus-4(?:[-.](?:1|0))?/i, pricing: { inputPerMTok: 15, outputPerMTok: 75, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75, contextWindow: 200_000, maxOutputTokens: 32_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-sonnet-4[-.]6/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 128_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-sonnet-4(?:[-.](?:5|0))?/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 64_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-haiku-4[-.]5/i, pricing: { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25, contextWindow: 200_000, maxOutputTokens: 64_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-haiku-4(?:[-.]0)?/i, pricing: { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-3[-.]7-sonnet/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 64_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-3[-.]5-sonnet/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-3[-.]5-haiku/i, pricing: { inputPerMTok: 0.8, outputPerMTok: 4, cacheReadPerMTok: 0.08, cacheWritePerMTok: 1.0, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  // OpenAI & Codex Subscription
  { provider: 'openai-codex', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 400_000, maxOutputTokens: 128_000, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-5(?:\.[0-9]+)?(?:-codex)?/i, pricing: { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25, contextWindow: 400_000, maxOutputTokens: 128_000, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1-mini/i, pricing: { inputPerMTok: 0.4, outputPerMTok: 1.6, cacheReadPerMTok: 0.1, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1-nano/i, pricing: { inputPerMTok: 0.1, outputPerMTok: 0.4, cacheReadPerMTok: 0.025, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1/i, pricing: { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4o-mini/i, pricing: { inputPerMTok: 0.15, outputPerMTok: 0.6, cacheReadPerMTok: 0.075, contextWindow: 128_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4o/i, pricing: { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25, contextWindow: 128_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /o3-mini|o4-mini/i, pricing: { inputPerMTok: 1.1, outputPerMTok: 4.4, cacheReadPerMTok: 0.55, contextWindow: 200_000, maxOutputTokens: 100_000, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /\bo3\b(?!(?:-mini|-pro|-deep))/i, pricing: { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, contextWindow: 200_000, maxOutputTokens: 100_000, asOf: CATALOG_AS_OF } },
  // Google Gemini
  { provider: 'google', match: /gemini-2\.5-pro/i, pricing: { inputPerMTok: 1.25, outputPerMTok: 10, cacheReadPerMTok: 0.3125, contextWindow: 1_048_576, maxOutputTokens: 65_536, asOf: CATALOG_AS_OF } },
  { provider: 'google', match: /gemini-2\.5-flash-lite/i, pricing: { inputPerMTok: 0.075, outputPerMTok: 0.3, cacheReadPerMTok: 0.01875, contextWindow: 1_048_576, maxOutputTokens: 65_536, asOf: CATALOG_AS_OF } },
  { provider: 'google', match: /gemini-2\.5-flash|gemini-2\.0-flash/i, pricing: { inputPerMTok: 0.15, outputPerMTok: 0.6, cacheReadPerMTok: 0.0375, contextWindow: 1_048_576, maxOutputTokens: 65_536, asOf: CATALOG_AS_OF } },
  // DeepSeek / xAI / Mistral / Qwen / Moonshot / Meta
  { provider: 'deepseek', match: /deepseek-reasoner|deepseek-r1/i, pricing: { inputPerMTok: 0.55, outputPerMTok: 2.19, cacheReadPerMTok: 0.14, contextWindow: 128_000, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'deepseek', match: /deepseek-chat|deepseek-v3/i, pricing: { inputPerMTok: 0.27, outputPerMTok: 1.1, cacheReadPerMTok: 0.07, contextWindow: 128_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  { provider: 'xai', match: /grok-4/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.75, contextWindow: 256_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'xai', match: /grok-3-mini/i, pricing: { inputPerMTok: 0.3, outputPerMTok: 0.5, cacheReadPerMTok: 0.075, contextWindow: 131_072, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'xai', match: /grok-3/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.75, contextWindow: 131_072, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'mistral', match: /devstral|codestral/i, pricing: { inputPerMTok: 0.3, outputPerMTok: 0.9, contextWindow: 256_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'mistral', match: /mistral-large/i, pricing: { inputPerMTok: 2, outputPerMTok: 6, contextWindow: 128_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'qwen', match: /qwen3-coder/i, pricing: { inputPerMTok: 1.0, outputPerMTok: 5.0, contextWindow: 262_144, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'moonshot', match: /kimi-k2|kimi-for-coding/i, pricing: { inputPerMTok: 0.6, outputPerMTok: 2.5, contextWindow: 262_144, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'groq', match: /llama-3\.3-70b/i, pricing: { inputPerMTok: 0.59, outputPerMTok: 0.79, contextWindow: 128_000, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'github-copilot', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 128_000, maxOutputTokens: 16_384, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'qwen-token-plan', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 262_144, maxOutputTokens: 32_768, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'kimi-code', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 262_144, maxOutputTokens: 32_768, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'zai-coding', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 200_000, maxOutputTokens: 32_768, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'xiaomi-token-plan', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 131_072, maxOutputTokens: 16_384, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'opencode-go', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 200_000, maxOutputTokens: 32_768, tier: 'subscription', asOf: CATALOG_AS_OF } },
];

const SUBSCRIPTION_CATALOG_PROVIDERS: ReadonlySet<string> = new Set([
  'openai-codex',
  'github-copilot',
  'copilot',
  'qwen-token-plan',
  'kimi-code',
  'zai-coding',
  'xiaomi-token-plan',
  'opencode-go',
]);

const LOCAL_UNPRICED_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'lm-studio',
  'lmstudio',
  'llama-cpp',
  'vllm',
  'sglang',
  'local',
]);

export const KNOWN_COLON_PROVIDER_PREFIXES: ReadonlySet<string> = new Set([
  ...LOCAL_UNPRICED_PROVIDERS,
  'openai',
  'openai-codex',
  'anthropic',
  'google',
  'gemini',
  'openrouter',
  'ollama-cloud',
  'github-copilot',
  'amazon-bedrock',
  'amazon-bedrock-mantle',
  'anthropic-vertex',
  'deepseek',
  'groq',
  'cerebras',
  'mistral',
  'xai',
  'together',
  'fireworks',
  'perplexity',
  'deepinfra',
  'cohere',
  'sambanova',
  'moonshot',
  'kimi-code',
  'qwen',
  'qwen-token-plan',
  'minimax',
  'zai',
  'zai-coding',
  'venice',
  'huggingface',
  'nvidia',
  'microsoft-foundry',
  'litellm',
  'cloudflare-ai-gateway',
  'vercel-ai-gateway',
  'copilot-proxy',
  'opencode-zen',
  'opencode-go',
  'stepfun',
  'volcengine',
  'qianfan',
  'inceptionlabs',
  'aihubmix',
  'llm7',
  'synthetic',
  'xiaomi',
  'xiaomi-token-plan',
  'zenmux',
  'zenmux-anthropic',
  'azure',
  'azure-openai',
  'bedrock',
  'vertex',
  'copilot',
  'opencode',
  'zhipu',
  'dashscope',
  'novita',
  'nebius',
  'baseten',
  'chutes',
  'hyperbolic',
  'featherless',
  'siliconflow',
]);

export const BARE_MODEL_TAG_SUFFIX_RE =
  /^(?:latest|free|beta|extended|online|nitro|floor|exacto|thinking|preview|instruct|chat|base|code|vision|text|cloud|\d+(?:\.\d+)?[bm](?:-[a-z0-9._-]+)?|q\d[a-z0-9._-]*|fp\d+|bf\d+|f(?:16|32)|int\d+|v\d+(?:\.\d+)*|\d+)$/i;

function splitModelKey(rawModel: string): { readonly provider?: string | undefined; readonly model: string } {
  const trimmed = rawModel.trim();
  if (trimmed.toLowerCase().startsWith('hf:')) {
    return { model: trimmed };
  }
  const idx = trimmed.indexOf('/');
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && (idx === -1 || colonIdx < idx)) {
    const candidate = trimmed.slice(0, colonIdx).toLowerCase();
    const suffix = trimmed.slice(colonIdx + 1);
    if (
      suffix.length > 0
      && KNOWN_COLON_PROVIDER_PREFIXES.has(candidate)
      && !BARE_MODEL_TAG_SUFFIX_RE.test(suffix.toLowerCase())
    ) {
      return { provider: candidate, model: suffix };
    }
  }
  if (idx > 0) {
    return { provider: trimmed.slice(0, idx).toLowerCase(), model: trimmed.slice(idx + 1) };
  }
  return { model: trimmed };
}

export interface ResolvePricingOptions {
  /** What the user says a model costs. */
  readonly userOverrides?: Readonly<Record<string, ModelPrice>> | undefined;
  /** What the provider itself takes for a model, by `provider/model`. */
  readonly providerServedPricing?: Readonly<Record<string, ModelPrice>> | undefined;
  /** The downloaded prices of the models' makers. The table in this file only stands in for a list that was never fetched. */
  readonly list?: PriceList | undefined;
  readonly localProviderIds?: ReadonlySet<string> | undefined;
}

export function modelPrice({ input, output, cacheRead, cacheWrite, longRequests, fast }: ListedPrice): ModelPrice {
  return { inputPerMTok: input, outputPerMTok: output, cacheReadPerMTok: cacheRead, cacheWritePerMTok: cacheWrite, longRequests, fast };
}

/** The prices the user gave, also those taken from another model. */
export function userPrices(own: readonly OwnPrice[], list: PriceList | undefined): Readonly<Record<string, ModelPrice>> {
  const byName = new Map(own.map((price) => [price.model, price]));
  return Object.fromEntries(own.flatMap(({ model }) => {
    const from = priceOrigin(model, byName);
    if ('rates' in from) return [[model, modelPrice(from.rates)]];
    if (from.listedAs === model) return [];
    const same = resolveModelPricing(from.listedAs, { list });
    return same.status === 'priced' ? [[model, same.rates]] : [];
  }));
}

function addProviderSeparatorKeys(keys: Set<string>, provider: string | undefined, model: string): void {
  if (!provider) return;
  keys.add(`${provider}/${model}`);
  keys.add(`${provider}:${model}`);
  if (provider === 'gemini') {
    keys.add(`google/${model}`);
    keys.add(`google:${model}`);
  } else if (provider === 'google') {
    keys.add(`gemini/${model}`);
    keys.add(`gemini:${model}`);
  }
}

function modelLookupKeys(rawModel: string): string[] {
  const { provider, model } = splitModelKey(rawModel);
  const keys = new Set<string>([rawModel]);
  addProviderSeparatorKeys(keys, provider, model);
  keys.add(model);
  return [...keys];
}

function providerSeparatorKeys(rawModel: string): string[] {
  const { provider, model } = splitModelKey(rawModel);
  const keys = new Set<string>([rawModel]);
  addProviderSeparatorKeys(keys, provider, model);
  return [...keys];
}

export function resolveModelPricing(rawModel: string, options?: ResolvePricingOptions): PricingResolution {
  const { provider, model } = splitModelKey(rawModel);
  const lookupKeys = modelLookupKeys(rawModel);

  // 1. User overrides
  if (options?.userOverrides) {
    for (const k of lookupKeys) {
      const hit = Object.hasOwn(options.userOverrides, k) ? options.userOverrides[k] : undefined;
      if (hit) return { status: 'priced', source: 'user', rates: hit, ...(provider ? { provider } : {}) };
    }
  }
  // 2. What this very provider takes; the same model costs more or less elsewhere
  if (options?.providerServedPricing) {
    for (const k of providerSeparatorKeys(rawModel)) {
      const hit = Object.hasOwn(options.providerServedPricing, k) ? options.providerServedPricing[k] : undefined;
      if (hit) return { status: 'priced', source: 'provider', rates: hit, ...(provider ? { provider } : {}) };
    }
  }
  // 3. Own-provider catalog match (local/custom, subscription plans, and `:free` aggregator tiers
  //    MUST resolve before falling through to paid cross-provider pricing).
  if (provider) {
    if (
      LOCAL_UNPRICED_PROVIDERS.has(provider)
      || options?.localProviderIds?.has(provider)
      || provider.startsWith('custom:')
      || provider.startsWith('local-endpoint-')
    ) {
      return { status: 'unknown' };
    }
    if (SUBSCRIPTION_CATALOG_PROVIDERS.has(provider)) {
      return { status: 'subscription', source: 'catalog' };
    }
  }
  if (/:free$/i.test(model.trim())) {
    const baseModel = model.trim().replace(/:free$/i, '');
    const normalizedProvider = provider === 'gemini' ? 'google' : provider;
    const baseMatch =
      (normalizedProvider
        ? MODEL_CATALOG.find((e) => e.provider === normalizedProvider && e.pricing.tier !== 'subscription' && e.match.test(baseModel))
        : undefined)
      ?? MODEL_CATALOG.find((e) => e.pricing.tier !== 'subscription' && e.match.test(baseModel));
    return {
      status: 'priced',
      source: 'catalog',
      rates: {
        inputPerMTok: 0,
        outputPerMTok: 0,
        cacheReadPerMTok: 0,
        cacheWritePerMTok: 0,
        contextWindow: baseMatch?.pricing.contextWindow ?? FALLBACK_CONTEXT_WINDOW,
        maxOutputTokens: baseMatch?.pricing.maxOutputTokens ?? 16_384,
        asOf: CATALOG_AS_OF,
      },
      ...(provider ? { provider } : {}),
    };
  }
  if (options?.list) {
    const listed = listedPrice(options.list, model);
    return listed ? { status: 'priced', source: 'list', rates: modelPrice(listed), ...(provider ? { provider } : {}) } : { status: 'unknown' };
  }
  if (provider) {
    const normalizedProvider = provider === 'gemini' ? 'google' : provider;
    const own = MODEL_CATALOG.find((e) => e.provider === normalizedProvider && e.match.test(model));
    if (own) {
      if (own.pricing.tier === 'subscription') return { status: 'subscription', source: 'catalog' };
      return { status: 'priced', source: 'catalog', rates: own.pricing, provider: own.provider };
    }
  }
  // 4. Cross-provider catalog match (first most-specific match per provider, excluding subscription-only catchalls)
  const firstMatchByProvider = new Map<string, (typeof MODEL_CATALOG)[number]>();
  for (const e of MODEL_CATALOG) {
    if (e.pricing.tier === 'subscription') continue;
    if (firstMatchByProvider.has(e.provider)) continue;
    if (e.match.test(model)) {
      firstMatchByProvider.set(e.provider, e);
    }
  }
  const crossMatches = [...firstMatchByProvider.values()];
  if (crossMatches.length === 1) {
    return { status: 'priced', source: 'catalog', rates: crossMatches[0]!.pricing, provider: crossMatches[0]!.provider };
  }
  if (crossMatches.length > 1) {
    const first = crossMatches[0]!.pricing;
    const allAgree = crossMatches.every(
      (m) => m.pricing.inputPerMTok === first.inputPerMTok && m.pricing.outputPerMTok === first.outputPerMTok,
    );
    if (allAgree) return { status: 'priced', source: 'catalog', rates: first, provider: crossMatches[0]!.provider };
    // Conflicting prices without provider disambiguation -> honest unknown
    return { status: 'unknown' };
  }
  return { status: 'unknown' };
}

function defaultCacheMultipliers(provider?: string): { readonly read: number; readonly write: number; readonly writeLong?: number | undefined } {
  const p = provider?.toLowerCase();
  if (p === 'anthropic' || p === 'anthropic-vertex' || p === 'amazon-bedrock' || p === 'amazon-bedrock-mantle' || p === 'github-copilot') {
    return { read: 0.1, write: 1.25, writeLong: 2.0 };
  }
  if (p === 'google' || p === 'gemini') {
    return { read: 0.25, write: 1.0 };
  }
  if (p === 'deepseek') {
    return { read: 0.1, write: 1.0 };
  }
  if (p === 'openai' || p === 'openrouter' || p === 'groq' || p === 'together' || p === 'fireworks') {
    return { read: 0.5, write: 1.0 };
  }
  return { read: 1.0, write: 1.0 };
}

/** Some makers take more for a request above a certain size, or for a faster answer. */
function priceForRequest(price: ModelPrice, inputTokens: number, isFast: boolean): ModelPrice {
  const { inputPerMTok: input, outputPerMTok: output, longRequests, fast } = price;
  if (!longRequests && !(isFast && fast)) return price;
  const { rates } = ratesForRequest(
    { input, output, cacheRead: price.cacheReadPerMTok, cacheWrite: price.cacheWritePerMTok, longRequests, fast }, inputTokens, isFast ? 'fast' : 'standard',
  );
  return modelPrice(rates);
}

/** What requests come to that nobody said the cost of. */
export function costOfRequests(requests: readonly RequestTokens[], options: ResolvePricingOptions): Cost {
  const costs = requests.map((request) => computeUsageCostUsd(request.model, request, options)).filter((cost) => cost !== null);
  if (costs.length === 0) return {};
  return { costUsd: costs.reduce((sum, cost) => sum + cost, 0), costIs: costs.length < requests.length ? 'incomplete' : 'estimated' };
}

/**
 * Exact usage cost in USD (returns `null` when model pricing is subscription or unknown — never coerced to `$0`).
 * Accounts for fresh input, output, cache reads, 5m cache writes (1.25x on Anthropic), and 1h cache writes (2.0x on Anthropic).
 */
export function computeUsageCostUsd(
  rawModel: string,
  usage: UsageCostInput,
  options?: ResolvePricingOptions,
): number | null {
  const resolved = resolveModelPricing(rawModel, options);
  if (resolved.status !== 'priced') return null;
  const mult = defaultCacheMultipliers(modelKey(rawModel).startsWith('claude-') ? 'anthropic' : resolved.provider);

  const freshInput = Math.max(0, usage.inputTokens);
  const output = Math.max(0, usage.outputTokens);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const rates = priceForRequest(resolved.rates, freshInput + cacheRead + cacheWrite, usage.isFast === true);
  const longWrite = mult.writeLong === undefined
    ? 0
    : Math.min(cacheWrite, Math.max(0, usage.cacheWriteLongTokens ?? 0));
  const standardWrite = Math.max(0, cacheWrite - longWrite);

  const cacheReadRate = rates.cacheReadPerMTok ?? rates.inputPerMTok * mult.read;
  const cacheWriteRate = rates.cacheWritePerMTok ?? rates.inputPerMTok * mult.write;
  const longWriteRate = rates.inputPerMTok * (mult.writeLong ?? mult.write);

  const usd = (
    freshInput * rates.inputPerMTok
    + output * rates.outputPerMTok
    + cacheRead * cacheReadRate
    + standardWrite * cacheWriteRate
    + longWrite * longWriteRate
  ) / 1_000_000;

  return Math.round(usd * 1_000_000) / 1_000_000;
}

// ---------------------------------------------------------------------------
// Context Window Catalog & Learned Overrides Registry
// ---------------------------------------------------------------------------

export type ContextWindowProvenance =
  | 'configured_cap'
  | 'observed_limit'
  | 'accepted_floor'
  | 'provider_api'
  | 'catalog'
  | 'fallback';

export interface ResolvedContextWindow {
  readonly tokens: number;
  readonly provenance: ContextWindowProvenance;
  readonly origin: string;
}

/** Up to version 2, `observed` could hold the length of a refused request in the place of the model's limit. */
const FIRST_VERSION_WITH_TRUE_LIMITS = 3;

interface PersistedContextWindowState {
  readonly version: typeof FIRST_VERSION_WITH_TRUE_LIMITS;
  readonly overrides: Record<string, number>;
  readonly observed: Record<string, number>;
  readonly accepted: Record<string, number>;
  readonly reported: Record<string, number>;
}

function clampContextWindow(tokens: number): number | null {
  const floored = Math.floor(tokens);
  if (!Number.isSafeInteger(floored) || floored < MIN_LEARNED_CONTEXT_WINDOW || floored > MAX_CONTEXT_WINDOW_OVERRIDE) {
    return null;
  }
  return floored;
}

/** How much a model can read at once, and how much it can answer. */
export interface ModelLimits {
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
}

/** Providers whose own entry speaks for their models at providers that have none. */
const MODEL_MAKERS: ReadonlySet<string> = new Set([
  'anthropic', 'openai', 'google', 'xai', 'deepseek', 'mistral', 'moonshot', 'zai', 'minimax', 'qwen', 'xiaomi', 'stepfun', 'cohere', 'inceptionlabs',
]);

/** The name of a model without its provider, region, date and variant. */
const bareModelName = (model: string): string =>
  normalizedAnthropicCapKey(model.replace(/@default$/, '').replace(/:[a-z]+$/i, '')).replace(/^.*\//, '');

/** Looks a model up in a downloaded list: as its provider has it, else as its maker has it. A local server decides by itself. */
export function listedModels<E extends { readonly id: string; readonly provider: string }>(
  models: readonly E[],
): (model: string) => { readonly entry: E; readonly isOfMaker: boolean } | undefined {
  const byId = new Map<string, E>();
  const byMaker = new Map<string, E>();
  for (const entry of models) {
    byId.set(entry.id.toLowerCase(), entry);
    const name = bareModelName(entry.id);
    if (MODEL_MAKERS.has(entry.provider) && !byMaker.has(name)) byMaker.set(name, entry);
  }
  return (rawModel) => {
    const { provider, model } = splitModelKey(rawModel);
    if (provider && (LOCAL_UNPRICED_PROVIDERS.has(provider) || provider.startsWith('custom:') || provider.startsWith('local-endpoint-'))) return undefined;
    const own = byId.get(`${provider === 'gemini' ? 'google' : provider}/${model}`.toLowerCase());
    const entry = own ?? byMaker.get(bareModelName(model));
    return entry && { entry, isOfMaker: own === undefined };
  };
}

export class ContextWindowRegistry {
  private readonly overrides = new Map<string, number>();
  private readonly observed = new Map<string, number>();
  private readonly accepted = new Map<string, number>();
  private readonly providerApiReported = new Map<string, number>();
  private readonly persistPath?: string | undefined;
  private readonly listed?: ((model: string) => ModelLimits | undefined) | undefined;

  constructor(options?: {
    readonly persistPath?: string | undefined;
    /** What the downloaded model list says. The table in this file only stands in for a list that was never fetched. */
    readonly listed?: ((model: string) => ModelLimits | undefined) | undefined;
  }) {
    this.persistPath = options?.persistPath;
    this.listed = options?.listed;
    if (this.persistPath) {
      this.hydrateFromDisk();
    }
  }

  private hydrateFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.persistPath, 'utf8')) as Partial<Omit<PersistedContextWindowState, 'version'>> & { readonly version?: number };
      const hasTrueLimits = (raw.version ?? 0) >= FIRST_VERSION_WITH_TRUE_LIMITS;
      for (const [k, v] of Object.entries(raw.overrides ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.overrides.set(k, clamped);
      }
      // The provider says it again with its next refusal.
      for (const [k, v] of Object.entries((hasTrueLimits ? raw.observed : undefined) ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.observed.set(k, clamped);
      }
      for (const [k, v] of Object.entries(raw.accepted ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.accepted.set(k, clamped);
      }
      for (const [k, v] of Object.entries(raw.reported ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.providerApiReported.set(k, clamped);
      }
    } catch {
      // Ignore corrupt override file
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    const payload: PersistedContextWindowState = {
      version: FIRST_VERSION_WITH_TRUE_LIMITS,
      overrides: Object.fromEntries(this.overrides),
      observed: Object.fromEntries(this.observed),
      accepted: Object.fromEntries(this.accepted),
      reported: Object.fromEntries(this.providerApiReported),
    };
    const tmp = `${this.persistPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
    try {
      mkdirSync(dirname(this.persistPath), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.persistPath);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }

  setOverride(modelKey: string, tokens: number | null): void {
    const variantKeys = providerSeparatorKeys(modelKey);
    if (tokens === null) {
      for (const k of variantKeys) {
        this.overrides.delete(k);
      }
    } else {
      const clamped = clampContextWindow(tokens);
      if (clamped === null) {
        throw new Error(`Context window override must be between ${MIN_LEARNED_CONTEXT_WINDOW} and ${MAX_CONTEXT_WINDOW_OVERRIDE}`);
      }
      for (const k of variantKeys) {
        if (k !== modelKey) this.overrides.delete(k);
      }
      this.overrides.set(modelKey, clamped);
    }
    this.persist();
  }

  recordProviderReportedWindow(modelKey: string, tokens: number): void {
    this.recordProviderReportedWindows([[modelKey, tokens]]);
  }

  /** What the provider itself says in its list of models. */
  recordProviderReportedWindows(windows: ReadonlyArray<readonly [model: string, tokens: number]>): void {
    let isChanged = false;
    for (const [modelKey, tokens] of windows) {
      const clamped = clampContextWindow(tokens);
      if (clamped === null || this.providerApiReported.get(modelKey) === clamped) continue;
      for (const k of providerSeparatorKeys(modelKey)) this.providerApiReported.delete(k);
      this.providerApiReported.set(modelKey, clamped);
      isChanged = true;
    }
    if (isChanged) this.persist();
  }

  /** Record a stated context-window limit learned from a provider HTTP 400/413/422 rejection. */
  recordContextWindowRejection(modelKey: string, statedLimit: number): boolean {
    const clamped = clampContextWindow(statedLimit);
    if (clamped === null) return false;
    const variantKeys = providerSeparatorKeys(modelKey);
    let prev: number | undefined;
    let prevAccepted: number | undefined;
    for (const k of variantKeys) {
      const obs = this.observed.get(k);
      if (obs !== undefined && (prev === undefined || obs < prev)) prev = obs;
      const acc = this.accepted.get(k);
      if (acc !== undefined && (prevAccepted === undefined || acc > prevAccepted)) prevAccepted = acc;
    }
    if (prev !== undefined && prev <= clamped && (prevAccepted === undefined || prevAccepted <= clamped)) {
      return false;
    }
    const effectiveCap = prev !== undefined ? Math.min(prev, clamped) : clamped;
    for (const k of variantKeys) {
      this.observed.delete(k);
      const acc = this.accepted.get(k);
      if (acc !== undefined && acc > effectiveCap) {
        this.accepted.delete(k);
      }
    }
    this.observed.set(modelKey, effectiveCap);
    this.persist();
    return true;
  }

  /** Record real billed input tokens accepted by the provider; only persists when raising above baseline or clearing an outdated observed cap. */
  recordAcceptedInputTokens(modelKey: string, inputTokens: number): void {
    const clamped = clampContextWindow(inputTokens);
    if (clamped === null) return;
    const variantKeys = providerSeparatorKeys(modelKey);
    const lookupKeys = modelLookupKeys(modelKey);
    let disprovesObserved = false;
    let prevFloor = 0;
    for (const k of lookupKeys) {
      const obs = this.observed.get(k);
      if (obs !== undefined && obs < clamped) disprovesObserved = true;
    }
    for (const k of variantKeys) {
      const acc = this.accepted.get(k);
      if (acc !== undefined && acc > prevFloor) prevFloor = acc;
    }
    const baseline = this.resolveBaseline(modelKey).tokens;
    const exceedsBaseline = clamped > baseline;
    if (!disprovesObserved && !exceedsBaseline) return;
    let changed = false;
    if (clamped > prevFloor) {
      for (const k of variantKeys) {
        if (k !== modelKey) this.accepted.delete(k);
      }
      this.accepted.set(modelKey, clamped);
      changed = true;
    }
    if (disprovesObserved) {
      for (const k of variantKeys) {
        const obs = this.observed.get(k);
        if (obs !== undefined && obs < clamped) {
          this.observed.delete(k);
          changed = true;
        }
      }
    }
    if (changed) this.persist();
  }

  private resolveBaseline(rawModel: string): ResolvedContextWindow {
    const { provider, model } = splitModelKey(rawModel);
    const keys = modelLookupKeys(rawModel);
    let baseline: ResolvedContextWindow = { tokens: FALLBACK_CONTEXT_WINDOW, provenance: 'fallback', origin: 'family_default' };
    for (const k of keys) {
      const rep = this.providerApiReported.get(k);
      if (rep !== undefined) {
        return { tokens: rep, provenance: 'provider_api', origin: `provider_api:${k}` };
      }
    }
    const listed = clampContextWindow(this.listed?.(rawModel)?.contextWindow ?? 0);
    if (listed !== null) return { tokens: listed, provenance: 'catalog', origin: 'models.dev' };
    const normalizedProvider = provider === 'gemini' ? 'google' : provider;
    if (normalizedProvider) {
      // Skip subscription-only catch-all entries (`match: /.+/`) so e.g. `github-copilot/claude-sonnet-4` resolves via real model catalog
      const ownMatches = MODEL_CATALOG.filter(
        (e) => e.provider === normalizedProvider && !(e.pricing.tier === 'subscription' && e.match.source === '.+') && e.match.test(model),
      );
      if (ownMatches.length > 0) {
        const minWindow = Math.min(...ownMatches.map((m) => m.pricing.contextWindow));
        return { tokens: minWindow, provenance: 'catalog', origin: `catalog:${normalizedProvider}` };
      }
    }
    const cross = MODEL_CATALOG.filter((e) => e.pricing.tier !== 'subscription' && e.match.test(model));
    if (cross.length > 0) {
      const counts = new Map<number, number>();
      for (const c of cross) {
        counts.set(c.pricing.contextWindow, (counts.get(c.pricing.contextWindow) ?? 0) + 1);
      }
      let bestWindow = cross[0]!.pricing.contextWindow;
      let bestCount = 0;
      for (const [win, cnt] of counts.entries()) {
        if (cnt > bestCount || (cnt === bestCount && win < bestWindow)) {
          bestWindow = win;
          bestCount = cnt;
        }
      }
      baseline = { tokens: bestWindow, provenance: 'catalog', origin: `consensus:${bestCount}` };
    }
    return baseline;
  }

  resolve(rawModel: string): ResolvedContextWindow {
    const keys = modelLookupKeys(rawModel);

    // 1. User configured override
    for (const k of keys) {
      const ov = this.overrides.get(k);
      if (ov !== undefined) return { tokens: ov, provenance: 'configured_cap', origin: 'user_override' };
    }

    const baseline = this.resolveBaseline(rawModel);

    // 2. Learned observed limit (from provider context rejection) if smaller than baseline and >= applicable accepted floor
    const providerKeys = providerSeparatorKeys(rawModel);
    const providerKeySet = new Set(providerKeys);
    const isProviderQualified = splitModelKey(rawModel).provider !== undefined;
    let providerAcceptedFloor = 0;
    for (const k of providerKeys) {
      const acc = this.accepted.get(k);
      if (acc !== undefined && acc > providerAcceptedFloor) providerAcceptedFloor = acc;
    }
    let allAcceptedFloor = providerAcceptedFloor;
    for (const k of keys) {
      if (providerKeySet.has(k)) continue;
      const acc = this.accepted.get(k);
      if (acc !== undefined && acc > allAcceptedFloor) allAcceptedFloor = acc;
    }
    for (const k of keys) {
      const obs = this.observed.get(k);
      if (obs === undefined) continue;
      const applicableFloor = isProviderQualified && providerKeySet.has(k)
        ? providerAcceptedFloor
        : allAcceptedFloor;
      if (obs >= applicableFloor && (obs < baseline.tokens || baseline.provenance === 'fallback')) {
        return { tokens: obs, provenance: 'observed_limit', origin: `observed:${k}` };
      }
    }

    // 3. Learned accepted floor (real billed input larger than stated catalog window)
    if (allAcceptedFloor > baseline.tokens) {
      return { tokens: allAcceptedFloor, provenance: 'accepted_floor', origin: 'accepted_floor' };
    }

    return baseline;
  }

  snapshot(): {
    readonly overrides: Record<string, number>;
    readonly observed: Record<string, number>;
    readonly accepted: Record<string, number>;
  } {
    return {
      overrides: Object.fromEntries(this.overrides),
      observed: Object.fromEntries(this.observed),
      accepted: Object.fromEntries(this.accepted),
    };
  }
}

/**
 * Documented Anthropic output token caps (lifted from `main:providers/anthropic-output-caps.ts`).
 * Sending `max_tokens` above a model's real cap causes HTTP 400 on every request.
 */
const DOCUMENTED_ANTHROPIC_OUTPUT_CAPS: ReadonlyMap<string, number> = new Map([
  ...['claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-mythos-5-2', 'claude-mythos-5-1', 'claude-mythos-5', 'claude-mythos-preview',
    'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
    'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5'].map((id) => [id, 128_000] as const),
  ...['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5', 'claude-sonnet-4', 'claude-sonnet-4-0', 'claude-3-7-sonnet'].map((id) => [id, 64_000] as const),
  ...['claude-opus-4', 'claude-opus-4-0', 'claude-opus-4-1'].map((id) => [id, 32_000] as const),
  ...['claude-3-5-sonnet', 'claude-3-5-haiku'].map((id) => [id, 8_192] as const),
  ...['claude-3-opus', 'claude-3-sonnet', 'claude-3-haiku'].map((id) => [id, 4_096] as const),
]);

export const ANTHROPIC_SMALLEST_OUTPUT_CAP = 4_096;

export function normalizedAnthropicCapKey(model: string): string {
  const trimmed = (typeof model === 'string' ? model : '').trim().toLowerCase();
  const withoutProvider = splitModelKey(trimmed).model;
  return withoutProvider
    .replace(/^anthropic\//, '')
    .replace(/^(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.anthropic\./, '')
    .replace(/^anthropic\./, '')
    .replace(/@\d{8}$/, '')
    .replace(/(?<!^claude)-v\d+(?::\d+)?$/, '')
    .replace(/:\d+$/, '')
    .replace(/-latest$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/\./g, '-');
}

export function documentedAnthropicOutputCap(model: string): number | undefined {
  return DOCUMENTED_ANTHROPIC_OUTPUT_CAPS.get(normalizedAnthropicCapKey(model));
}

export function documentedMaxOutput(model: string): number {
  const documented = documentedAnthropicOutputCap(model);
  if (documented !== undefined) return documented;
  const { provider, model: bareModel } = splitModelKey(model);
  const normalizedProvider = provider === 'gemini' ? 'google' : provider;
  if (normalizedProvider) {
    const own = MODEL_CATALOG.find(
      (e) =>
        e.provider === normalizedProvider
        && !(e.pricing.tier === 'subscription' && e.match.source === '.+')
        && e.match.test(bareModel)
        && e.pricing.maxOutputTokens > 0,
    );
    if (own) return own.pricing.maxOutputTokens;
  }
  const cross = MODEL_CATALOG.find(
    (e) =>
      !(e.pricing.tier === 'subscription' && e.match.source === '.+')
      && e.match.test(bareModel)
      && e.pricing.maxOutputTokens > 0,
  );
  if (cross) return cross.pricing.maxOutputTokens;
  return ANTHROPIC_SMALLEST_OUTPUT_CAP;
}
