import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Full model pricing & context-window catalog with 5-tier pricing precedence,
 * 7-tier context-window resolution, learned provider-rejection limits, and
 * cache-read / 5m-write / 1h-write usage cost computation lifted from `main`.
 */

export interface DetailedModelPricing {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok?: number | undefined;
  readonly cacheWritePerMTok?: number | undefined;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly tier?: 'standard' | 'subscription' | undefined;
  readonly asOf?: string | undefined;
}

export type PricingResolution =
  | { readonly status: 'priced'; readonly source: 'user' | 'provider' | 'catalog'; readonly rates: DetailedModelPricing; readonly provider?: string | undefined }
  | { readonly status: 'subscription'; readonly source: 'catalog' }
  | { readonly status: 'unknown' };

export interface UsageCostInput {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly cacheWriteLongTokens?: number | undefined;
}

export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const LEGACY_GUESSED_CONTEXT_WINDOW = 8_192;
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
  { provider: 'anthropic', match: /claude-opus-4(?:[-.](?:6|5|1|0))?/i, pricing: { inputPerMTok: 15, outputPerMTok: 75, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75, contextWindow: 200_000, maxOutputTokens: 32_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-sonnet-4(?:[-.](?:6|5|0))?/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 64_000, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-haiku-4(?:[-.](?:5|0))?/i, pricing: { inputPerMTok: 1, outputPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-3-7-sonnet|claude-3-5-sonnet/i, pricing: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  { provider: 'anthropic', match: /claude-3-5-haiku/i, pricing: { inputPerMTok: 0.8, outputPerMTok: 4, cacheReadPerMTok: 0.08, cacheWritePerMTok: 1.0, contextWindow: 200_000, maxOutputTokens: 8_192, asOf: CATALOG_AS_OF } },
  // OpenAI & Codex Subscription
  { provider: 'openai-codex', match: /.+/i, pricing: { inputPerMTok: 0, outputPerMTok: 0, contextWindow: 400_000, maxOutputTokens: 128_000, tier: 'subscription', asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-5(?:\.[0-9]+)?(?:-codex)?/i, pricing: { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25, contextWindow: 400_000, maxOutputTokens: 128_000, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1-mini/i, pricing: { inputPerMTok: 0.4, outputPerMTok: 1.6, cacheReadPerMTok: 0.1, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1-nano/i, pricing: { inputPerMTok: 0.1, outputPerMTok: 0.4, cacheReadPerMTok: 0.025, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4\.1/i, pricing: { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, contextWindow: 1_047_576, maxOutputTokens: 32_768, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4o-mini/i, pricing: { inputPerMTok: 0.15, outputPerMTok: 0.6, cacheReadPerMTok: 0.075, contextWindow: 128_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /gpt-4o/i, pricing: { inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25, contextWindow: 128_000, maxOutputTokens: 16_384, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /o3-mini|o4-mini/i, pricing: { inputPerMTok: 1.1, outputPerMTok: 4.4, cacheReadPerMTok: 0.55, contextWindow: 200_000, maxOutputTokens: 100_000, asOf: CATALOG_AS_OF } },
  { provider: 'openai', match: /\bo3\b/i, pricing: { inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: 0.5, contextWindow: 200_000, maxOutputTokens: 100_000, asOf: CATALOG_AS_OF } },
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
];

function splitModelKey(rawModel: string): { readonly provider?: string | undefined; readonly model: string } {
  const idx = rawModel.indexOf('/');
  if (idx > 0) {
    return { provider: rawModel.slice(0, idx).toLowerCase(), model: rawModel.slice(idx + 1) };
  }
  const colonIdx = rawModel.indexOf(':');
  if (colonIdx > 0 && !rawModel.startsWith('hf:')) {
    return { provider: rawModel.slice(0, colonIdx).toLowerCase(), model: rawModel.slice(colonIdx + 1) };
  }
  return { model: rawModel };
}

export interface ResolvePricingOptions {
  readonly userOverrides?: Readonly<Record<string, DetailedModelPricing>> | undefined;
  readonly providerServedPricing?: Readonly<Record<string, DetailedModelPricing>> | undefined;
}

export function resolveModelPricing(rawModel: string, options?: ResolvePricingOptions): PricingResolution {
  const { provider, model } = splitModelKey(rawModel);
  const lookupKeys = [rawModel, provider ? `${provider}:${model}` : model, model];

  // 1. User overrides
  if (options?.userOverrides) {
    for (const k of lookupKeys) {
      const hit = options.userOverrides[k];
      if (hit) return { status: 'priced', source: 'user', rates: hit, ...(provider ? { provider } : {}) };
    }
  }
  // 2. Provider-served API pricing (e.g. OpenRouter /v1/models)
  if (options?.providerServedPricing) {
    for (const k of lookupKeys) {
      const hit = options.providerServedPricing[k];
      if (hit) return { status: 'priced', source: 'provider', rates: hit, ...(provider ? { provider } : {}) };
    }
  }
  // 3. Own-provider catalog match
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
  const { provider } = splitModelKey(rawModel);
  const mult = defaultCacheMultipliers(provider ?? resolved.provider);
  const rates = resolved.rates;

  const freshInput = Math.max(0, usage.inputTokens);
  const output = Math.max(0, usage.outputTokens);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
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

interface PersistedContextWindowState {
  readonly version: 2;
  readonly overrides: Record<string, number>;
  readonly observed: Record<string, number>;
  readonly accepted: Record<string, number>;
}

function clampContextWindow(tokens: number): number | null {
  const floored = Math.floor(tokens);
  if (!Number.isSafeInteger(floored) || floored < MIN_LEARNED_CONTEXT_WINDOW || floored > MAX_CONTEXT_WINDOW_OVERRIDE) {
    return null;
  }
  return floored;
}

export class ContextWindowRegistry {
  private readonly overrides = new Map<string, number>();
  private readonly observed = new Map<string, number>();
  private readonly accepted = new Map<string, number>();
  private readonly providerApiReported = new Map<string, number>();
  private readonly persistPath?: string | undefined;

  constructor(options?: { readonly persistPath?: string | undefined }) {
    this.persistPath = options?.persistPath;
    if (this.persistPath) {
      this.hydrateFromDisk();
    }
  }

  private hydrateFromDisk(): void {
    if (!this.persistPath || !existsSync(this.persistPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.persistPath, 'utf8')) as Partial<PersistedContextWindowState>;
      for (const [k, v] of Object.entries(raw.overrides ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.overrides.set(k, clamped);
      }
      for (const [k, v] of Object.entries(raw.observed ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.observed.set(k, clamped);
      }
      for (const [k, v] of Object.entries(raw.accepted ?? {})) {
        const clamped = typeof v === 'number' ? clampContextWindow(v) : null;
        if (clamped !== null) this.accepted.set(k, clamped);
      }
    } catch {
      // Ignore corrupt override file
    }
  }

  private persist(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true, mode: 0o700 });
    const payload: PersistedContextWindowState = {
      version: 2,
      overrides: Object.fromEntries(this.overrides),
      observed: Object.fromEntries(this.observed),
      accepted: Object.fromEntries(this.accepted),
    };
    const tmp = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.persistPath);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }

  setOverride(modelKey: string, tokens: number | null): void {
    if (tokens === null) {
      this.overrides.delete(modelKey);
    } else {
      const clamped = clampContextWindow(tokens);
      if (clamped === null) {
        throw new Error(`Context window override must be between ${MIN_LEARNED_CONTEXT_WINDOW} and ${MAX_CONTEXT_WINDOW_OVERRIDE}`);
      }
      this.overrides.set(modelKey, clamped);
    }
    this.persist();
  }

  recordProviderReportedWindow(modelKey: string, tokens: number): void {
    const clamped = clampContextWindow(tokens);
    if (clamped !== null) this.providerApiReported.set(modelKey, clamped);
  }

  /** Record a stated context-window limit learned from a provider HTTP 400/413/422 rejection. */
  recordContextWindowRejection(modelKey: string, statedLimit: number): boolean {
    const clamped = clampContextWindow(statedLimit);
    if (clamped === null) return false;
    const prev = this.observed.get(modelKey);
    const prevAccepted = this.accepted.get(modelKey);
    if (prev !== undefined && prev <= clamped && (prevAccepted === undefined || prevAccepted <= clamped)) {
      return false;
    }
    this.observed.set(modelKey, clamped);
    // Clear stale higher accepted floor so a newly lowered endpoint limit takes effect immediately
    if (prevAccepted !== undefined && prevAccepted > clamped) {
      this.accepted.delete(modelKey);
    }
    this.persist();
    return true;
  }

  /** Record real billed input tokens accepted by the provider; only persists when raising above baseline or clearing an outdated observed cap. */
  recordAcceptedInputTokens(modelKey: string, inputTokens: number): void {
    const clamped = clampContextWindow(inputTokens);
    if (clamped === null) return;
    const obs = this.observed.get(modelKey);
    const baseline = this.resolveBaseline(modelKey).tokens;
    const disprovesObserved = obs !== undefined && obs < clamped;
    const exceedsBaseline = clamped > baseline;
    if (!disprovesObserved && !exceedsBaseline) return;
    const prevFloor = this.accepted.get(modelKey) ?? 0;
    let changed = false;
    if (clamped > prevFloor) {
      this.accepted.set(modelKey, clamped);
      changed = true;
    }
    if (disprovesObserved) {
      this.observed.delete(modelKey);
      changed = true;
    }
    if (changed) this.persist();
  }

  private resolveBaseline(rawModel: string): ResolvedContextWindow {
    const { provider, model } = splitModelKey(rawModel);
    const keys = [rawModel, provider ? `${provider}:${model}` : model, model];
    let baseline: ResolvedContextWindow = { tokens: FALLBACK_CONTEXT_WINDOW, provenance: 'fallback', origin: 'family_default' };
    for (const k of keys) {
      const rep = this.providerApiReported.get(k);
      if (rep !== undefined) {
        return { tokens: rep, provenance: 'provider_api', origin: `provider_api:${k}` };
      }
    }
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
    const { provider, model } = splitModelKey(rawModel);
    const keys = [rawModel, provider ? `${provider}:${model}` : model, model];

    // 1. User configured override
    for (const k of keys) {
      const ov = this.overrides.get(k);
      if (ov !== undefined) return { tokens: ov, provenance: 'configured_cap', origin: 'user_override' };
    }

    const baseline = this.resolveBaseline(rawModel);

    // 2. Learned observed limit (from provider context rejection) if smaller than baseline and >= accepted floor
    let acceptedFloor = 0;
    for (const k of keys) {
      const acc = this.accepted.get(k);
      if (acc !== undefined && acc > acceptedFloor) acceptedFloor = acc;
    }
    for (const k of keys) {
      const obs = this.observed.get(k);
      if (obs !== undefined && obs >= acceptedFloor && obs < baseline.tokens) {
        return { tokens: obs, provenance: 'observed_limit', origin: `observed:${k}` };
      }
    }

    // 3. Learned accepted floor (real billed input larger than stated catalog window)
    if (acceptedFloor > baseline.tokens) {
      return { tokens: acceptedFloor, provenance: 'accepted_floor', origin: 'accepted_floor' };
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
