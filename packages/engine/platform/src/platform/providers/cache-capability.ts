/** Platform module maintained in the GoodVibes engine. */

/** Cache capability types for LLM providers. */

export type CacheType = 'explicit' | 'automatic' | 'implicit' | 'none';

export interface ExplicitCacheCapability {
  type: 'explicit';
  maxBreakpoints: number;
  ttlOptions: Array<{ label: string; seconds: number; writeCostMultiplier: number }>;
  readDiscount: number;        // 0.1 = 90% off input price
  minCacheableTokens: number;  // Minimum prefix tokens to enable caching
}

export interface AutomaticCacheCapability {
  type: 'automatic';
  readDiscount: number;        // e.g. 0.5 = 50% off
  sessionAffinityHeader?: string; // e.g. 'x-session-affinity' for Fireworks
}

export interface ImplicitCacheCapability {
  type: 'implicit';
  keepAliveParam?: string;     // e.g. 'keep_alive' for Ollama
  defaultKeepAliveSeconds?: number | undefined;
}

export interface NoCacheCapability {
  type: 'none';
}

export type ProviderCacheCapability =
  | ExplicitCacheCapability
  | AutomaticCacheCapability
  | ImplicitCacheCapability
  | NoCacheCapability;

// Registry of known provider capabilities
// Map provider name -> capability
const PROVIDER_CACHE_CAPABILITIES = {
  anthropic: {
    type: 'explicit',
    maxBreakpoints: 4,
    ttlOptions: [
      { label: '5m', seconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', seconds: 3600, writeCostMultiplier: 2.0 },
    ],
    readDiscount: 0.1,
    minCacheableTokens: 1024,
  },
  gemini: {
    type: 'explicit',
    maxBreakpoints: 1, // Gemini uses cachedContents objects, effectively 1 cache object at a time
    ttlOptions: [
      { label: 'configurable', seconds: 3600, writeCostMultiplier: 1.0 }, // standard + storage/hr
    ],
    readDiscount: 0.25, // 75% off
    minCacheableTokens: 32768,
  },
  openai: {
    type: 'automatic',
    readDiscount: 0.5,
  },
  // OpenRouter caches the way OpenAI does (the terms of the openai row).
  openrouter: {
    type: 'automatic',
    readDiscount: 0.5,
  },
  // GitHub Copilot injects explicit Anthropic cache_control breakpoints for Claude models
  // and stable prompt_cache_key routing for OpenAI models.
  'github-copilot': {
    type: 'explicit',
    maxBreakpoints: 4,
    ttlOptions: [
      { label: '5m', seconds: 300, writeCostMultiplier: 1.25 },
      { label: '1h', seconds: 3600, writeCostMultiplier: 2.0 },
    ],
    readDiscount: 0.1,
    minCacheableTokens: 1024,
  },
  deepseek: {
    type: 'automatic',
    readDiscount: 0.1,
  },
  groq: {
    type: 'automatic',
    readDiscount: 0.5,
  },
  fireworks: {
    type: 'automatic',
    readDiscount: 0.5,
    sessionAffinityHeader: 'x-session-affinity',
  },
  together: {
    type: 'automatic',
    readDiscount: 0.5,
  },
  // No caching
  mistral: {
    type: 'none',
  },
} as const satisfies Record<string, ProviderCacheCapability>;

/**
 * Local runtimes, keyed by the server type discovery found (`ServerType`), not
 * by the name the server is registered under: a discovered server's name is a
 * display name ('LM Studio', 'Ollama (192.168.1.5)') that no table row matches.
 */
const LOCAL_SERVER_CACHE_CAPABILITIES = {
  ollama: {
    type: 'implicit',
    keepAliveParam: 'keep_alive',
    defaultKeepAliveSeconds: -1, // -1 = keep loaded indefinitely
  },
  'lm-studio': {
    type: 'implicit',
  },
  vllm: {
    type: 'implicit', // Automatic prefix caching in GPU memory
  },
  llamacpp: {
    type: 'implicit',
  },
  sglang: {
    type: 'implicit', // RadixAttention, best automatic local caching
  },
} as const satisfies Record<string, ProviderCacheCapability>;

/** The cache capability of a discovered local server of `serverType`; none for a server type without a row. */
export function getLocalServerCacheCapability(serverType: string): ProviderCacheCapability {
  const key = serverType as keyof typeof LOCAL_SERVER_CACHE_CAPABILITIES;
  return Object.hasOwn(LOCAL_SERVER_CACHE_CAPABILITIES, key) ? LOCAL_SERVER_CACHE_CAPABILITIES[key] : { type: 'none' };
}

/**
 * Get the cache capability for a provider.
 *
 * The provider's own row when the table has one; every other provider has no
 * caching. A discovered local server carries its own capability from
 * `getLocalServerCacheCapability`. A provider on the Anthropic-compatible or SDK adapters is
 * deliberately not given the Anthropic row: those adapters send no
 * `cache_control` blocks, so claiming explicit caching for them would be false.
 */
export function getCacheCapability(providerName: string): ProviderCacheCapability {
  // Normalize provider name (lowercase, strip trailing whitespace)
  const normalized = providerName.toLowerCase().trim();

  // Check direct match
  const normalizedKey = normalized as keyof typeof PROVIDER_CACHE_CAPABILITIES;
  if (PROVIDER_CACHE_CAPABILITIES[normalizedKey]) {
    return PROVIDER_CACHE_CAPABILITIES[normalizedKey];
  }

  // Unknown provider, no caching
  return { type: 'none' };
}

/**
 * Check if a provider supports any form of caching.
 *
 * @remarks Intentionally exported for future consumers such as UI display
 * components and config validation that need a simple boolean check.
 */
export function supportsCaching(providerName: string): boolean {
  return getCacheCapability(providerName).type !== 'none';
}

/**
 * The price of a one-hour cache write as a multiple of the fresh input rate,
 * from the provider's own row; undefined when the provider has no one-hour
 * lifetime. The cost path prices one-hour writes with it.
 */
export function oneHourWriteCostMultiplier(providerName: string): number | undefined {
  const cap = getCacheCapability(providerName);
  if (cap.type !== 'explicit') return undefined;
  return cap.ttlOptions.find((option) => option.label === '1h')?.writeCostMultiplier;
}

/** Get the default TTL option for stable content (system prompt + tools): prefers 5m (1.25x write cost); 1h remains explicitly selectable. */
export function getStableTtl(cap: ProviderCacheCapability): { label: string; seconds: number } | null {
  if (cap.type !== 'explicit') return null;
  const fiveMin = cap.ttlOptions.find((option) => option.label === '5m');
  if (fiveMin) return { label: fiveMin.label, seconds: fiveMin.seconds };
  const sorted = [...cap.ttlOptions].sort((a, b) => a.seconds - b.seconds);
  return sorted[0] ? { label: sorted[0].label, seconds: sorted[0].seconds } : null;
}

/** Get the default (shortest) TTL for dynamic content. */
export function getDynamicTtl(cap: ProviderCacheCapability): { label: string; seconds: number } | null {
  if (cap.type !== 'explicit') return null;
  const sorted = [...cap.ttlOptions].sort((a, b) => a.seconds - b.seconds);
  return sorted[0] ? { label: sorted[0].label, seconds: sorted[0].seconds } : null;
}
