import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cost, OwnPrice } from '@goodvibes/contracts/usage';
import type { RequestTokens } from '@goodvibes/driver-core';
import { listedPrice, modelKey, priceOrigin, ratesForRequest, type ListedPrice, type PriceList } from '@goodvibes/driver-core/price-list';

/**
 * What a model costs and how much it can read at once: the user's own price, that of
 * its provider, that of its maker; the context window as given, learned from the
 * provider or listed; and the cost of a request with its cache reads and writes.
 */

export interface ModelPrice {
  readonly inputPerMTok: number;
  readonly outputPerMTok: number;
  readonly cacheReadPerMTok?: number | undefined;
  readonly cacheWritePerMTok?: number | undefined;
  readonly longRequests?: ListedPrice['longRequests'];
  readonly fast?: ListedPrice['fast'];
}

export type PricingResolution =
  | { readonly status: 'priced'; readonly source: 'user' | 'provider' | 'list'; readonly rates: ModelPrice; readonly provider?: string | undefined }
  | { readonly status: 'subscription' }
  | { readonly status: 'unknown' };

const FREE: ModelPrice = { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0, cacheWritePerMTok: 0 };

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

/** Providers that take a fee for a time and not for each request. */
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
  /** What the models' makers take, out of the models.dev list. */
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
  // 3. A model on this computer, a subscription and a `:free` one never cost what the maker takes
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
      return { status: 'subscription' };
    }
  }
  const from = provider ? { provider } : {};
  if (/:free$/i.test(model.trim())) return { status: 'priced', source: 'list', rates: FREE, ...from };
  // 4. What its maker takes
  const listed = options?.list && listedPrice(options.list, model);
  return listed ? { status: 'priced', source: 'list', rates: modelPrice(listed), ...from } : { status: 'unknown' };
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
    const id = `${provider === 'gemini' ? 'google' : provider}/${model}`.toLowerCase();
    // Without its provider in front `openrouter/auto` is meant as well.
    const own = byId.get(id) ?? byId.get(`${id.slice(0, id.indexOf('/'))}/${id}`);
    const entry = own ?? byMaker.get(bareModelName(model));
    return entry && { entry, isOfMaker: own === undefined };
  };
}

export class ContextWindowRegistry {
  private readonly overrides = new Map<string, number>();
  private readonly observed = new Map<string, number>();
  private readonly accepted = new Map<string, number>();
  private readonly providerApiReported = new Map<string, number>();
  /** How models run on local servers right now. That can be another size with the next start, so it is not kept. */
  private readonly running = new Map<string, number>();
  private readonly persistPath?: string | undefined;
  private readonly listed?: ((model: string) => ModelLimits | undefined) | undefined;

  constructor(options?: {
    readonly persistPath?: string | undefined;
    /** What the models.dev list says. */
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

  setRunning(model: string, tokens: number): void {
    const clamped = clampContextWindow(tokens);
    if (clamped !== null) for (const key of providerSeparatorKeys(model)) this.running.set(key, clamped);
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
    for (const k of modelLookupKeys(rawModel)) {
      const rep = this.providerApiReported.get(k);
      if (rep !== undefined) {
        return { tokens: rep, provenance: 'provider_api', origin: `provider_api:${k}` };
      }
    }
    const listed = clampContextWindow(this.listed?.(rawModel)?.contextWindow ?? 0);
    return listed === null
      ? { tokens: FALLBACK_CONTEXT_WINDOW, provenance: 'fallback', origin: 'family_default' }
      : { tokens: listed, provenance: 'catalog', origin: 'models.dev' };
  }

  resolve(rawModel: string): ResolvedContextWindow {
    const keys = modelLookupKeys(rawModel);

    // 1. User configured override
    for (const k of keys) {
      const ov = this.overrides.get(k);
      if (ov !== undefined) return { tokens: ov, provenance: 'configured_cap', origin: 'user_override' };
    }

    const running = this.running.get(rawModel);
    if (running !== undefined) return { tokens: running, provenance: 'provider_api', origin: 'running' };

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

/** The name of a Claude model without its provider, region, date and variant. */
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
