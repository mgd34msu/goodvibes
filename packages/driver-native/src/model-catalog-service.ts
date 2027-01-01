import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readableErrorBody } from '@goodvibes/contracts';
import {
  DEFAULT_LOCAL_OPENAI_RUNTIMES,
  pinnedHttpRequestAnyAddress,
  readFittingText,
  requestUntilSilent,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { orAborted, SharedQuestions } from '@goodvibes/driver-core';
import { listedPrice, readListedPrice, readPriceList, savedPriceList, type ListedPrice, type PriceList } from '@goodvibes/driver-core/price-list';
import { listedModels, resolveModelPricing, type ModelLimits, type ModelPrice } from './catalog.ts';
import { ConnectionListError, readConnectionModels, whySilent } from './connection-check.ts';
import { imageModelsOf, savedImageModels, type ImageModel } from './image-models.ts';
import knownModels from './known-models.json.gz' with { type: 'file' };
import { NO_THINKING, readListedThinking, savedThinking, type ListedThinking } from './thinking-capabilities.ts';
import { inputsOfKinds, KnownInputs, type ModelInputs } from './model-inputs.ts';
import { SUBSCRIPTION_PROVIDERS, type ProviderWithStatus } from './provider-catalog.ts';
import { NoModelListError } from './provider-discovery.ts';
import type { KeySources } from './provider-keys.ts';
import { atomicWriteJson } from './atomic-json-write.ts';
import { suggestModels } from './suggested-models.ts';
import { localEndpoints, lookupCredentialAsync, qualifyDiscoveredModelId } from './wire-shared.ts';

export type ModelCatalogFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ModelCatalogPricingTier = 'free' | 'paid' | 'subscription' | 'unknown';
export type ModelCatalogQualityTier = 'frontier' | 'strong' | 'fast' | 'unknown';
export type ModelCatalogSource = 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic';

export interface ModelCatalogCapabilities extends ModelInputs {
  readonly toolCalling?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly multimodal?: boolean | undefined;
}

export interface SyntheticBackendInfo {
  readonly id: string;
  readonly provider: string;
  readonly available: boolean;
}

export interface SyntheticModelMeta {
  readonly canonicalId: string;
  readonly backendCount: number;
  readonly configuredBackendCount: number;
  readonly backends: readonly SyntheticBackendInfo[];
}

export interface ModelCatalogRecord {
  readonly id: string;
  readonly rawId: string;
  readonly bareModelName: string;
  readonly provider: string;
  readonly displayName: string;
  readonly family?: string | undefined;
  readonly pricingTier: ModelCatalogPricingTier;
  readonly qualityTier: ModelCatalogQualityTier;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly cacheReadPerMTok?: number | undefined;
  readonly cacheWritePerMTok?: number | undefined;
  /** What a request above a certain size costs. */
  readonly longRequests?: ListedPrice['longRequests'];
  readonly capabilities?: ModelCatalogCapabilities | undefined;
  readonly releaseDate?: string | undefined;
  readonly source: ModelCatalogSource;
  readonly available: boolean;
  readonly listedAt?: number | undefined;
  readonly synthetic?: SyntheticModelMeta | undefined;
}

export interface ProviderDiscoveryReport {
  readonly providerId: string;
  readonly count: number;
  /** `none`: a subscription whose list could not be read and that has no saved one; `error` says why. */
  readonly source: 'live' | 'cache' | 'builtin' | 'none';
  readonly added: number;
  readonly removed: number;
  readonly listedAt?: number | undefined;
  /** Why its list could not be read, in a sentence. */
  readonly error?: string | undefined;
  /** It isn't set up: it was asked all the same, or looked for where such a server usually is on this computer. */
  readonly isUnused?: boolean | undefined;
}

export interface ModelCatalogSnapshot {
  readonly models: readonly ModelCatalogRecord[];
  readonly fetchedAt: number | null;
  readonly stale: boolean;
  readonly sources: {
    readonly modelsDev: number;
    readonly liveProviders: number;
    readonly builtin: number;
  };
  readonly reports: readonly ProviderDiscoveryReport[];
  /** Why the list of all providers' models could not be read the last time, in a sentence. */
  readonly modelsDevProblem?: string | undefined;
}

/** What came of reading `models.dev`. */
type ModelsDevStatus = 'fetched' | 'not-modified' | 'cache' | 'unavailable';

export interface ModelCatalogRefreshResult extends ModelCatalogSnapshot {
  readonly refreshedProviders: number;
  readonly added: number;
  readonly removed: number;
  readonly modelsDevStatus: ModelsDevStatus;
}

interface StoredModelsDevEntry {
  readonly id: string;
  readonly rawId: string;
  readonly provider: string;
  readonly displayName: string;
  readonly family?: string | undefined;
  readonly pricingTier: ModelCatalogPricingTier;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly cacheReadPerMTok?: number | undefined;
  readonly cacheWritePerMTok?: number | undefined;
  readonly longRequests?: ListedPrice['longRequests'];
  readonly capabilities?: ModelCatalogCapabilities | undefined;
  /** How it thinks; left out for a model that doesn't. */
  readonly thinking?: ListedThinking | undefined;
  readonly releaseDate?: string | undefined;
  /** `alpha`, `beta` or `deprecated`. */
  readonly status?: string | undefined;
}

interface ModelsDevCacheFile {
  readonly version: typeof MODELS_DEV_CACHE_VERSION;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly etag?: string | undefined;
  readonly models: readonly StoredModelsDevEntry[];
  /** Those that make pictures. One that also writes is among `models` too. */
  readonly imageModels: readonly ImageModel[];
  /** What the makers take for all models in the list. */
  readonly prices: PriceList;
}

interface ProviderModelsCacheFile {
  readonly version: typeof PROVIDER_MODELS_VERSION;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly models: readonly string[];
  /** The account of a subscription this list belongs to. */
  readonly account?: string | undefined;
}

const MODELS_DEV = 'models.dev';
export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json';
/** A file of an earlier version is not read: it says less about the models than the list that comes with GoodVibes. */
const MODELS_DEV_CACHE_VERSION = 4;
export const SYNTHETIC_MULTI_PROVIDER_ID = 'multi';
export const CLOUD_PROVIDERS: ReadonlySet<string> = new Set(['amazon-bedrock', 'amazon-bedrock-mantle', 'anthropic-vertex']);
const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000;
const PROVIDER_MODELS_TTL_MS = 60 * 60 * 1000;
/** In a list of version 1 the provider stands only once before names of its own. It is read anew at the next opportunity. */
const PROVIDER_MODELS_VERSION = 2;
/** So long a provider still has to name its models once one after it has: usually one takes less than a second. */
const YIELDS_AFTER_MS = 2_000;

/** Map upstream `models.dev` provider slugs to GoodVibes built-in provider IDs. */
const MODELS_DEV_PROVIDER_MAP: ReadonlyMap<string, string> = new Map<string, string>(Object.entries({
  openai: 'openai',
  'openai-codex': 'openai-codex',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  openrouter: 'openrouter',
  ollama: 'ollama',
  'ollama-cloud': 'ollama-cloud',
  'lm-studio': 'lm-studio',
  lmstudio: 'lm-studio',
  'llama-cpp': 'llama-cpp',
  'github-copilot': 'github-copilot',
  'amazon-bedrock': 'amazon-bedrock',
  'google-vertex-anthropic': 'anthropic-vertex',
  deepseek: 'deepseek',
  groq: 'groq',
  cerebras: 'cerebras',
  mistral: 'mistral',
  xai: 'xai',
  togetherai: 'together',
  together: 'together',
  'fireworks-ai': 'fireworks',
  fireworks: 'fireworks',
  perplexity: 'perplexity',
  deepinfra: 'deepinfra',
  cohere: 'cohere',
  sambanova: 'sambanova',
  moonshotai: 'moonshot',
  moonshot: 'moonshot',
  'kimi-for-coding': 'kimi-code',
  'kimi-code-plan-global': 'kimi-code',
  alibaba: 'qwen',
  dashscope: 'qwen',
  qwen: 'qwen',
  'alibaba-token-plan': 'qwen-token-plan',
  'alibaba-coding-plan': 'qwen-token-plan',
  minimax: 'minimax',
  zai: 'zai',
  zhipuai: 'zai',
  'zai-coding-plan': 'zai-coding',
  'zhipuai-coding-plan': 'zai-coding',
  venice: 'venice',
  huggingface: 'huggingface',
  nvidia: 'nvidia',
  azure: 'microsoft-foundry',
  'cloudflare-ai-gateway': 'cloudflare-ai-gateway',
  vercel: 'vercel-ai-gateway',
  opencode: 'opencode-zen',
  'opencode-go': 'opencode-go',
  stepfun: 'stepfun',
  volcengine: 'volcengine',
  qianfan: 'qianfan',
  inception: 'inceptionlabs',
  aihubmix: 'aihubmix',
  synthetic: 'synthetic',
  xiaomi: 'xiaomi',
  'xiaomi-token-plan-ams': 'xiaomi-token-plan',
  'xiaomi-token-plan-sgp': 'xiaomi-token-plan',
  'xiaomi-token-plan-cn': 'xiaomi-token-plan',
  zenmux: 'zenmux',
}));


const LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'lm-studio',
  'lmstudio',
  'llama-cpp',
  'vllm',
  'sglang',
  'local',
]);

function isLocalProviderId(providerId: string, extraLocalProviderIds?: ReadonlySet<string>): boolean {
  const lower = providerId.toLowerCase();
  return (
    LOCAL_PROVIDERS.has(lower)
    || Boolean(extraLocalProviderIds?.has(lower))
    || lower.startsWith('custom:')
    || lower.startsWith('local-endpoint-')
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const VALID_PRICING_TIERS: ReadonlySet<string> = new Set(['free', 'paid', 'subscription', 'unknown']);

function sanitizeStoredModelsDevEntry(raw: unknown): StoredModelsDevEntry | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawId = typeof rec['rawId'] === 'string' ? rec['rawId'].trim() : '';
  const provider = typeof rec['provider'] === 'string' ? rec['provider'].trim() : '';
  const displayName = typeof rec['displayName'] === 'string' && rec['displayName'].trim() ? rec['displayName'].trim() : rawId;
  if (!rawId || !provider) return null;
  // Up to 4.7.1 a name with the provider in front was saved as the id.
  const id = qualifyDiscoveredModelId(provider, rawId);
  const rawPricingTier: ModelCatalogPricingTier =
    typeof rec['pricingTier'] === 'string' && VALID_PRICING_TIERS.has(rec['pricingTier'])
      ? (rec['pricingTier'] as ModelCatalogPricingTier)
      : 'unknown';
  const isFreeTagged = rawId.toLowerCase().endsWith(':free');
  const pricingTier: ModelCatalogPricingTier = isFreeTagged ? 'free' : rawPricingTier;
  const family = typeof rec['family'] === 'string' && rec['family'].trim() ? rec['family'].trim() : undefined;
  const contextWindow = asFiniteNumber(rec['contextWindow']);
  const maxOutputTokens = asFiniteNumber(rec['maxOutputTokens']);
  const stripStoredPaidRates = pricingTier === 'subscription' || isLocalProviderId(provider) || isFreeTagged;
  const inputPerMTok = stripStoredPaidRates ? undefined : asFiniteNumber(rec['inputPerMTok']);
  const outputPerMTok = stripStoredPaidRates ? undefined : asFiniteNumber(rec['outputPerMTok']);
  const cacheReadPerMTok = stripStoredPaidRates ? undefined : asFiniteNumber(rec['cacheReadPerMTok']);
  const cacheWritePerMTok = stripStoredPaidRates ? undefined : asFiniteNumber(rec['cacheWritePerMTok']);
  const releaseDate = typeof rec['releaseDate'] === 'string' && rec['releaseDate'].trim() ? rec['releaseDate'].trim() : undefined;
  const capsRec = asRecord(rec['capabilities']);
  const capabilities: ModelCatalogCapabilities | undefined = capsRec
    ? {
        ...(capsRec['toolCalling'] === true ? { toolCalling: true } : {}),
        ...(capsRec['reasoning'] === true ? { reasoning: true } : {}),
        ...(capsRec['multimodal'] === true ? { multimodal: true } : {}),
        ...(typeof capsRec['pictures'] === 'boolean' ? { pictures: capsRec['pictures'] } : {}),
        ...(typeof capsRec['pdfs'] === 'boolean' ? { pdfs: capsRec['pdfs'] } : {}),
      }
    : undefined;
  const thinking = savedThinking(rec['thinking']);
  const status = typeof rec['status'] === 'string' ? rec['status'] : undefined;
  return {
    id,
    rawId,
    provider,
    displayName,
    ...(family ? { family } : {}),
    pricingTier,
    ...(contextWindow && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
    ...(maxOutputTokens && maxOutputTokens > 0 ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
    ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
    ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
    ...(cacheReadPerMTok !== undefined ? { cacheReadPerMTok } : {}),
    ...(cacheWritePerMTok !== undefined ? { cacheWritePerMTok } : {}),
    ...(!stripStoredPaidRates && Array.isArray(rec['longRequests']) ? { longRequests: rec['longRequests'] as ListedPrice['longRequests'] } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(thinking ? { thinking } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(status ? { status } : {}),
  };
}

function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return MODELS_DEV_PROVIDER_MAP.get(lower) ?? lower;
}

/** The id of a model from a saved list, or as somebody typed it: most have their provider before them already. */
function qualifyModel(providerId: string, rawId: string): string {
  const clean = rawId.trim();
  if (!clean) return '';
  if (clean.toLowerCase().startsWith(`${providerId.toLowerCase()}/`)) return clean;
  return `${providerId}/${clean}`;
}

/**
 * Extract the true bare model name without the GoodVibes provider prefix OR nested
 * aggregator vendor prefixes (e.g. `groq/openai/gpt-oss-120b` -> `gpt-oss-120b`,
 * `openrouter/anthropic/claude-sonnet-4` -> `claude-sonnet-4`,
 * `fireworks/accounts/fireworks/models/deepseek-v3` -> `deepseek-v3`,
 * `amazon-bedrock/anthropic.claude-sonnet-4` -> `claude-sonnet-4`).
 */
export function extractBareModelName(providerId: string, qualifiedOrRawId: string): string {
  let s = qualifiedOrRawId.trim();
  const prefix = `${providerId.toLowerCase()}/`;
  if (s.toLowerCase().startsWith(prefix)) {
    s = s.slice(prefix.length);
  }
  if (s.toLowerCase().startsWith('hf:')) {
    s = s.slice(3);
  }
  // Nested vendor path (e.g. `openai/gpt-oss-120b`, `accounts/fireworks/models/deepseek-v3`)
  if (s.includes('/')) {
    const last = s.slice(s.lastIndexOf('/') + 1).trim();
    if (last) s = last;
  }
  // Bedrock dot-prefixed vendor IDs (e.g. `anthropic.claude-sonnet-4`, `us.anthropic.claude-sonnet-4`)
  const bedrockMatch = /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen)\.(.*)$/i.exec(s);
  if (bedrockMatch?.[1]) {
    s = bedrockMatch[1];
  }
  return s;
}

/** Normalize a bare model name to a deterministic canonical identity for multi-provider synthetic pooling. */
export function canonicalModelSlug(bareModelName: string): string {
  const cleaned = bareModelName
    .trim()
    .toLowerCase()
    .replace(/:(?:free|nitro|floor|extended|thinking|exacto)$/i, '')
    .replace(/@default$/i, '')
    .replace(/-latest$/i, '')
    .replace(/[._\s]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned;
}

/** An agent reads far more than it writes. A model whose price nobody knows comes last. */
const agentsPrice = ({ inputPerMTok: input, outputPerMTok: output }: ModelCatalogRecord): number =>
  (input === undefined || output === undefined ? Number.MAX_VALUE : 10 * input + output);

/**
 * Group models across >= 2 distinct providers sharing the same canonical model identity
 * AND the exact same billing tier (`free`, `paid`, or `subscription`) into synthetic
 * multi-provider failover models (`multi/<slug>-<tier>`).
 * Every pool ID permanently carries its billing-tier suffix so a pinned free or
 * subscription pool can NEVER silently flip to paid backends across catalog refreshes.
 */
export function buildSyntheticMultiProviderModels(
  directModels: readonly ModelCatalogRecord[],
  extraLocalProviderIds?: ReadonlySet<string>,
): ModelCatalogRecord[] {
  const groups = new Map<string, ModelCatalogRecord[]>();
  for (const m of directModels) {
    if (m.provider === SYNTHETIC_MULTI_PROVIDER_ID) continue;
    if (m.pricingTier !== 'free' && m.pricingTier !== 'paid' && m.pricingTier !== 'subscription') continue;
    if (isLocalProviderId(m.provider, extraLocalProviderIds)) continue;
    const slug = canonicalModelSlug(m.bareModelName);
    if (!slug || slug === 'auto' || slug === 'default' || slug === 'local-model') continue;
    const key = `${slug}\0${m.pricingTier}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(m);
    groups.set(key, bucket);
  }

  // Keep only groups backed by >= 2 distinct providers; deduplicate multiple entries from the same provider
  const validGroups: Array<{ slug: string; tier: 'free' | 'paid' | 'subscription'; members: ModelCatalogRecord[] }> = [];
  for (const [key, list] of groups.entries()) {
    const byProv = new Map<string, ModelCatalogRecord>();
    for (const item of list) {
      const existing = byProv.get(item.provider);
      if (!existing || (item.contextWindow ?? 0) > (existing.contextWindow ?? 0)) {
        byProv.set(item.provider, item);
      }
    }
    if (byProv.size < 2) continue;
    const [slug, tier] = key.split('\0') as [string, 'free' | 'paid' | 'subscription'];
    const members = [...byProv.values()].sort(
      (a, b) =>
        Number(b.available) - Number(a.available)
        || (b.contextWindow ?? 0) - (a.contextWindow ?? 0)
        || agentsPrice(a) - agentsPrice(b)
        || a.provider.localeCompare(b.provider),
    );
    validGroups.push({ slug, tier, members });
  }

  validGroups.sort((a, b) => a.slug.localeCompare(b.slug) || a.tier.localeCompare(b.tier));

  const out: ModelCatalogRecord[] = [];
  for (const g of validGroups) {
    const idSlug = `${g.slug}-${g.tier}`;
    const rep = g.members[0]!;
    const configuredCount = g.members.filter((m) => m.available).length;
    const hasTools = g.members.some((m) => m.capabilities?.toolCalling);
    const hasReasoning = g.members.some((m) => m.capabilities?.reasoning);
    const hasMultimodal = g.members.some((m) => m.capabilities?.multimodal);

    out.push({
      id: `${SYNTHETIC_MULTI_PROVIDER_ID}/${idSlug}`,
      rawId: idSlug,
      bareModelName: rep.bareModelName,
      provider: SYNTHETIC_MULTI_PROVIDER_ID,
      displayName: `${rep.displayName} (Multi-Provider)`,
      ...(rep.family ? { family: rep.family } : {}),
      pricingTier: g.tier,
      qualityTier: rep.qualityTier,
      // What holds for the one that is asked first.
      ...(rep.contextWindow ? { contextWindow: rep.contextWindow } : {}),
      ...(rep.maxOutputTokens ? { maxOutputTokens: rep.maxOutputTokens } : {}),
      ...(rep.inputPerMTok !== undefined ? { inputPerMTok: rep.inputPerMTok } : {}),
      ...(rep.outputPerMTok !== undefined ? { outputPerMTok: rep.outputPerMTok } : {}),
      ...(rep.longRequests ? { longRequests: rep.longRequests } : {}),
      capabilities: {
        ...(hasTools ? { toolCalling: true } : {}),
        ...(hasReasoning ? { reasoning: true } : {}),
        ...(hasMultimodal ? { multimodal: true } : {}),
      },
      source: 'synthetic',
      available: configuredCount >= 2,
      synthetic: {
        canonicalId: g.slug,
        backendCount: g.members.length,
        configuredBackendCount: configuredCount,
        backends: g.members.map((m) => ({
          id: m.id,
          provider: m.provider,
          available: m.available,
        })),
      },
    });
  }
  return out;
}

const isPoolName = (model: string): boolean => model.trim().toLowerCase().startsWith(`${SYNTHETIC_MULTI_PROVIDER_ID}/`);

/** The pools that a name can mean: the one of that name, or those of the model, of which the ones with a ready provider count. */
function poolsNamed(models: readonly ModelCatalogRecord[], name: string): readonly ModelCatalogRecord[] {
  const wanted = name.trim().toLowerCase();
  const whole = models.find(({ id, synthetic }) => synthetic && id.toLowerCase() === wanted);
  // What stands behind a colon, as in `:free`, no pool has in its name.
  if (whole || wanted.includes(':')) return whole ? [whole] : [];
  const slug = canonicalModelSlug(wanted.slice(SYNTHETIC_MULTI_PROVIDER_ID.length + 1));
  const ofModel = models.filter(({ synthetic }) => synthetic?.canonicalId === slug);
  const ready = ofModel.filter(({ synthetic }) => synthetic?.configuredBackendCount);
  return ready.length > 0 ? ready : ofModel;
}

/** The models of a pool in the order in which they are asked. None when it is open which pool is meant: one can cost something, and another not. */
function backendsOf(pools: readonly ModelCatalogRecord[]): string[] {
  const backends = pools.length === 1 ? pools[0]?.synthetic?.backends ?? [] : [];
  const ready = backends.filter(({ available }) => available);
  return (ready.length > 0 ? ready : backends).map(({ id }) => id);
}

/** How strong a model is, by what its maker takes for a million tokens of input: the list has nothing else to tell it by. */
function qualityByPrice(input: number | undefined): ModelCatalogQualityTier {
  if (!input) return 'unknown';
  return input >= 2.5 ? 'frontier' : input <= 0.35 ? 'fast' : 'strong';
}

function inferPricingTier(
  providerId: string,
  modelId: string,
  inputPerMTok?: number,
  outputPerMTok?: number,
  extraLocalProviderIds?: ReadonlySet<string>,
): ModelCatalogPricingTier {
  if (SUBSCRIPTION_PROVIDERS.has(providerId)) return 'subscription';
  if (isLocalProviderId(providerId, extraLocalProviderIds)) return 'free';
  if (modelId.toLowerCase().endsWith(':free')) return 'free';
  if (inputPerMTok === 0 && outputPerMTok === 0) return 'free';
  if ((inputPerMTok !== undefined && inputPerMTok > 0) || (outputPerMTok !== undefined && outputPerMTok > 0)) return 'paid';
  return 'unknown';
}

function isNonChatModel(rawId: string, outputModalities?: readonly string[]): boolean {
  const lower = rawId.toLowerCase();
  if (
    lower.includes('embedding')
    || lower.startsWith('tts-')
    || lower.startsWith('whisper')
    || lower.startsWith('dall-e')
    || lower.startsWith('gpt-image')
    || lower.includes('moderation')
    || lower.includes('rerank')
    || lower.includes('transcribe')
  ) {
    return true;
  }
  if (outputModalities && outputModalities.length > 0 && !outputModalities.includes('text')) {
    return true;
  }
  return false;
}

/** Of a `models.dev/api.json`, the models that make pictures at the providers GoodVibes knows. */
function readImageModels(payload: unknown, knownProviderIds: ReadonlySet<string>): ImageModel[] {
  return Object.entries(asRecord(payload) ?? {}).flatMap(([key, value]) => {
    const { id = key, models } = asRecord(value) ?? {};
    const provider = normalizeProviderId(String(id));
    if (!knownProviderIds.has(provider) || LOCAL_PROVIDERS.has(provider)) return [];
    return Object.entries(asRecord(models) ?? {}).flatMap(([name, about]): ImageModel[] => {
      const { modalities, release_date: releaseDate, status } = asRecord(about) ?? {};
      const kinds = asRecord(modalities)?.['output'];
      if (!Array.isArray(kinds) || !kinds.includes('image')) return [];
      return [{
        provider,
        rawId: name,
        ...(typeof releaseDate === 'string' ? { releaseDate } : {}),
        ...(typeof status === 'string' ? { status } : {}),
      }];
    });
  });
}

/** Parse a `models.dev/api.json` payload into normalized `StoredModelsDevEntry[]`. */
export function parseModelsDevApiJson(
  payload: unknown,
  knownProviderIds?: ReadonlySet<string>,
): StoredModelsDevEntry[] {
  const root = asRecord(payload);
  if (!root) return [];
  const entries: StoredModelsDevEntry[] = [];
  const seen = new Set<string>();
  for (const [rawProviderKey, providerVal] of Object.entries(root)) {
    const providerRec = asRecord(providerVal);
    if (!providerRec) continue;
    const providerId = normalizeProviderId(
      typeof providerRec['id'] === 'string' && providerRec['id'].trim() ? providerRec['id'] : rawProviderKey,
    );
    // Local servers only serve models actually loaded locally; never pollute catalog with static models.dev demo rows
    if (LOCAL_PROVIDERS.has(providerId)) {
      continue;
    }
    if (knownProviderIds && knownProviderIds.size > 0 && !knownProviderIds.has(providerId)) {
      continue;
    }
    const modelsRec = asRecord(providerRec['models']);
    if (!modelsRec) continue;
    for (const [modelKey, modelVal] of Object.entries(modelsRec)) {
      const m = asRecord(modelVal);
      if (!m) continue;
      const rawId = typeof m['id'] === 'string' && m['id'].trim() ? m['id'].trim() : modelKey.trim();
      if (!rawId) continue;
      const modalities = asRecord(m['modalities']);
      const inputMods = Array.isArray(modalities?.['input'])
        ? modalities['input'].filter((x): x is string => typeof x === 'string')
        : undefined;
      const outputMods = Array.isArray(modalities?.['output'])
        ? modalities['output'].filter((x): x is string => typeof x === 'string')
        : undefined;
      if (isNonChatModel(rawId, outputMods)) continue;

      const qualified = qualifyDiscoveredModelId(providerId, rawId);
      if (seen.has(qualified.toLowerCase())) continue;
      seen.add(qualified.toLowerCase());

      const cost = asRecord(m['cost']);
      const inputPerMTok = asFiniteNumber(cost?.['input']);
      const outputPerMTok = asFiniteNumber(cost?.['output']);
      const cacheReadPerMTok = asFiniteNumber(cost?.['cache_read']);
      const cacheWritePerMTok = asFiniteNumber(cost?.['cache_write']);
      const longRequests = readListedPrice(m)?.longRequests;
      const limit = asRecord(m['limit']);
      const contextWindow = asFiniteNumber(limit?.['context']);
      const maxOutputTokens = asFiniteNumber(limit?.['output']);
      const thinking = readListedThinking(m);
      const toolCalling = m['tool_call'] === true;
      const multimodal = Boolean(inputMods?.some((mod) => mod === 'image' || mod === 'pdf' || mod === 'video' || mod === 'audio'));
      const displayName = typeof m['name'] === 'string' && m['name'].trim() ? m['name'].trim() : rawId;
      const family = typeof m['family'] === 'string' && m['family'].trim() ? m['family'].trim() : undefined;
      const releaseDate = typeof m['release_date'] === 'string' && m['release_date'].trim() ? m['release_date'].trim() : undefined;

      const entryPricingTier = inferPricingTier(providerId, rawId, inputPerMTok, outputPerMTok);
      const isFreeTagged = rawId.toLowerCase().endsWith(':free');
      const omitPaidRates = entryPricingTier === 'subscription' || isLocalProviderId(providerId) || isFreeTagged;
      entries.push({
        id: qualified,
        rawId,
        provider: providerId,
        displayName,
        ...(family ? { family } : {}),
        pricingTier: entryPricingTier,
        ...(contextWindow && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
        ...(maxOutputTokens && maxOutputTokens > 0 ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
        ...(!omitPaidRates && inputPerMTok !== undefined ? { inputPerMTok } : {}),
        ...(!omitPaidRates && outputPerMTok !== undefined ? { outputPerMTok } : {}),
        ...(!omitPaidRates && cacheReadPerMTok !== undefined ? { cacheReadPerMTok } : {}),
        ...(!omitPaidRates && cacheWritePerMTok !== undefined ? { cacheWritePerMTok } : {}),
        ...(!omitPaidRates && longRequests ? { longRequests } : {}),
        capabilities: {
          ...(toolCalling ? { toolCalling: true } : {}),
          ...(thinking ? { reasoning: true } : {}),
          ...(multimodal ? { multimodal: true } : {}),
          ...(inputMods ? inputsOfKinds(inputMods) : {}),
        },
        ...(thinking ? { thinking } : {}),
        ...(releaseDate ? { releaseDate } : {}),
        ...(typeof m['status'] === 'string' ? { status: m['status'] } : {}),
      });
    }
  }
  return entries;
}

/** Everything GoodVibes keeps of the `models.dev` list. */
export function keptOfModelsDev(payload: unknown, knownProviderIds: ReadonlySet<string>, fetchedAt: number): ModelsDevCacheFile {
  return {
    version: MODELS_DEV_CACHE_VERSION,
    fetchedAt,
    ttlMs: MODELS_DEV_TTL_MS,
    models: parseModelsDevApiJson(payload, knownProviderIds),
    imageModels: readImageModels(payload, knownProviderIds),
    prices: readPriceList(payload, fetchedAt),
  };
}

function savedModelsDev(text: string): ModelsDevCacheFile | null {
  const rec = asRecord(JSON.parse(text));
  if (rec?.['version'] !== MODELS_DEV_CACHE_VERSION) return null;
  const { fetchedAt, ttlMs, etag, models } = rec;
  const prices = savedPriceList(rec['prices']);
  const imageModels = savedImageModels(rec['imageModels']);
  if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || !Array.isArray(models) || !imageModels || !prices) return null;
  return {
    version: MODELS_DEV_CACHE_VERSION,
    fetchedAt,
    ttlMs: typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : MODELS_DEV_TTL_MS,
    ...(typeof etag === 'string' ? { etag } : {}),
    models: models.map(sanitizeStoredModelsDevEntry).filter((entry) => entry !== null),
    imageModels,
    prices,
  };
}

let shippedModels: ModelsDevCacheFile | null | undefined;

/** The list as it was when this version of GoodVibes was made. It stands in until the present one is there. */
function shippedModelsDev(): ModelsDevCacheFile | null {
  shippedModels ??= savedModelsDev(gunzipSync(readFileSync(knownModels)).toString('utf8'));
  return shippedModels;
}

export interface ModelCatalogServiceOptions extends KeySources {
  readonly cacheDir?: string | undefined;
  readonly modelsDevUrl?: string | undefined;
  readonly listProviders: () => readonly ProviderWithStatus[];
  readonly listProvidersAsync?: (() => Promise<readonly ProviderWithStatus[]>) | undefined;
  readonly discoverProviderModels: (providerId: string, signal: AbortSignal) => Promise<string[]>;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** The addresses of model servers of one's own that are set beside those in the environment. */
  readonly savedEndpoints?: (() => readonly string[]) | undefined;
  readonly fetchImpl?: ModelCatalogFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Which models there are, and what is known of them:
 * - A provider that is connected with a key, a sign-in or an address says itself which models there are; exactly those are shown.
 *   Its list is kept for an hour.
 * - `models.dev` says the rest: prices, sizes, thinking levels and age. Its list is kept for a day; one comes with GoodVibes.
 * - The models `models.dev` has of a provider are shown only while the provider itself has given no list.
 * - Servers on this computer (Ollama, LM Studio, llama.cpp, vLLM, SGLang) are looked for where they usually are.
 */
export class ModelCatalogService {
  private modelsDevCache: ModelsDevCacheFile | null = null;
  private pricesOfProviders: { readonly from: ModelsDevCacheFile | null; readonly prices: Readonly<Record<string, ModelPrice>> } = { from: null, prices: {} };
  private listed: { readonly from: ModelsDevCacheFile | null; readonly find: ReturnType<typeof listedModels<StoredModelsDevEntry>> } = { from: null, find: () => undefined };
  private byProvider: { readonly from: ModelsDevCacheFile | null; readonly models: ReadonlyMap<string, readonly StoredModelsDevEntry[]> } = { from: null, models: new Map() };
  /** By provider: out of its own list `own`, or out of models.dev. */
  private readonly suggested = new Map<string, { readonly own: readonly string[] | undefined; readonly models: readonly string[] }>();
  /** What the providers' own lists say of what their models read. */
  readonly inputs: KnownInputs;
  /** Hears of something new in the catalog, and of another reason why a list could not be read. */
  onChanged: (() => void) | undefined;
  /** Hears of each connection whose server answered when its models were read, also with a refusal. */
  onConnectionAnswered: ((id: string) => void) | undefined;
  private readonly providerCaches = new Map<string, ProviderModelsCacheFile>();
  private readonly lastReports = new Map<string, ProviderDiscoveryReport>();
  private diskHydrated = false;
  private isDisposed = false;
  private readonly fullRefreshes = new SharedQuestions<ModelCatalogRefreshResult>();
  private readonly modelsDevRequests = new SharedQuestions<ModelsDevStatus>();
  private modelsDevRefreshSeq = 0;
  private modelsDevLastCommittedSeq = 0;
  private readonly providerRefreshSeq = new Map<string, number>();
  private readonly providerLastCommittedSeq = new Map<string, number>();
  private readonly providerRequests = new SharedQuestions<void>();
  /** Providers that did not name their models in time for `automaticModel`: they are not waited for again until they do. */
  private readonly silentOnes = new Set<string>();
  /** Subscriptions whose service has no model list; they show what `models.dev` has for exactly that plan. */
  private readonly withoutList = new Set<string>();
  /** Why `models.dev` could not be read the last time. */
  private modelsDevProblem: string | undefined;
  private announcement: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: ModelCatalogServiceOptions) {
    this.inputs = new KnownInputs(options.cacheDir ? join(options.cacheDir, 'model-inputs.json') : undefined);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private getModelsDevCachePath(): string | undefined {
    return this.options.cacheDir ? join(this.options.cacheDir, 'model-catalog.json') : undefined;
  }

  private getProviderCachePath(providerId: string): string | undefined {
    if (!this.options.cacheDir) return undefined;
    const safe = providerId.toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    return join(this.options.cacheDir, 'provider-models', `${safe}.json`);
  }

  private hydrateFromDisk(): void {
    if (this.diskHydrated) return;
    this.diskHydrated = true;
    const mdPath = this.getModelsDevCachePath();
    if (mdPath && existsSync(mdPath)) {
      try {
        this.modelsDevCache = savedModelsDev(readFileSync(mdPath, 'utf8'));
      } catch {
        // Ignore corrupt cache file; next refresh will rewrite atomically
      }
    }
    this.modelsDevCache ??= shippedModelsDev();
    const providers = this.options.listProviders();
    for (const p of providers) {
      this.loadProviderCacheFromDisk(p.id.toLowerCase());
    }
    for (const rt of DEFAULT_LOCAL_OPENAI_RUNTIMES) {
      this.loadProviderCacheFromDisk(rt.id.toLowerCase());
    }
    const env = this.options.env ?? process.env;
    for (const localEp of localEndpoints(env, this.options.savedEndpoints?.())) {
      this.loadProviderCacheFromDisk(localEp.id);
    }
  }

  private loadProviderCacheFromDisk(providerId: string): ProviderModelsCacheFile | undefined {
    const key = providerId.toLowerCase();
    const existing = this.providerCaches.get(key);
    if (existing) return existing;
    const path = this.getProviderCachePath(key);
    if (!path || !existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const rec = asRecord(parsed);
      if (
        rec
        && (rec['version'] === PROVIDER_MODELS_VERSION || rec['version'] === 1)
        && typeof rec['fetchedAt'] === 'number'
        && Number.isFinite(rec['fetchedAt'])
        && Array.isArray(rec['models'])
      ) {
        const rawTtl = rec['ttlMs'];
        const entry: ProviderModelsCacheFile = {
          version: PROVIDER_MODELS_VERSION,
          fetchedAt: rec['fetchedAt'],
          ttlMs: rec['version'] === 1 ? 0 : typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : PROVIDER_MODELS_TTL_MS,
          models: rec['models'].filter((m): m is string => typeof m === 'string' && m.trim().length > 0),
          ...(typeof rec['account'] === 'string' ? { account: rec['account'] } : {}),
        };
        this.providerCaches.set(key, entry);
        return entry;
      }
    } catch {
      // Ignore corrupt per-provider cache
    }
    return undefined;
  }

  /** What a `provider/model` reads beside text: as its provider says, else as the downloaded list does. */
  inputsOf(model: string): ModelInputs {
    const own = this.inputs.of(model);
    const found = this.listedModel(model.replace(/^openai-codex\//i, 'openai/'));
    const listed = found?.entry.capabilities;
    return {
      pictures: own.pictures ?? listed?.pictures,
      // Another provider of the model need not take the files its maker takes.
      pdfs: own.pdfs ?? (found?.isOfMaker ? undefined : listed?.pdfs),
    };
  }

  private isModelsDevStale(): boolean {
    if (!this.modelsDevCache || this.modelsDevCache === shippedModels || this.modelsDevCache.models.length === 0) return true;
    return this.now() - this.modelsDevCache.fetchedAt >= this.modelsDevCache.ttlMs;
  }

  /** What the makers take for their models. */
  priceList(): PriceList | undefined {
    this.hydrateFromDisk();
    return this.modelsDevCache?.prices;
  }

  /** What each provider takes for the models it offers, by `provider/model`. */
  providerPrices(): Readonly<Record<string, ModelPrice>> {
    this.hydrateFromDisk();
    if (this.pricesOfProviders.from !== this.modelsDevCache) {
      const prices = (this.modelsDevCache?.models ?? []).flatMap((entry): Array<[string, ModelPrice]> => {
        const { id, inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok, longRequests } = entry;
        if (inputPerMTok === undefined || outputPerMTok === undefined) return [];
        return [[id, { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok, longRequests }]];
      });
      this.pricesOfProviders = { from: this.modelsDevCache, prices: Object.fromEntries(prices) };
    }
    return this.pricesOfProviders.prices;
  }

  /**
   * A model for a session that has none: of the first provider the user is signed in to, else of a server that
   * runs on this machine. A session keeps the one it has (`current`) while its provider is there.
   *
   * Those of which no model is known yet are asked side by side. One that is silent is waited for only while
   * none after it has a model, and `YIELDS_AFTER_MS` longer, so that the same ones give the same model again.
   */
  async automaticModel(current?: string, stop?: AbortSignal): Promise<string | undefined> {
    this.hydrateFromDisk();
    const all = await (this.options.listProvidersAsync?.() ?? this.options.listProviders());
    const providers = all
      .filter((p) => p.configured)
      // Being signed in to a cloud on this machine doesn't mean that it has models to offer.
      .sort((a, b) => Number(CLOUD_PROVIDERS.has(a.id)) - Number(CLOUD_PROVIDERS.has(b.id)));
    if (current && providers.some((p) => current.toLowerCase().startsWith(`${p.id.toLowerCase()}/`))) return current;
    /** Out of the names typed in for it, its saved list and models.dev. */
    const modelOf = (provider: ProviderWithStatus): string | undefined => {
      const listed = (this.savedList(provider)?.models ?? []).map((m) => qualifyModel(provider.id.toLowerCase(), m));
      return provider.defaultModels.find((m) => listed.length === 0 || listed.includes(m)) ?? this.suggestedModels(provider)[0] ?? listed[0];
    };
    const modelHere = (): string | undefined => {
      for (const { id } of DEFAULT_LOCAL_OPENAI_RUNTIMES) {
        const model = this.loadProviderCacheFromDisk(id)?.models[0];
        if (model) return qualifyModel(id.toLowerCase(), model);
      }
      return undefined;
    };
    /** The first that has a model, and those before it. */
    const look = (): { readonly model: string | undefined; readonly before: readonly ProviderWithStatus[] } => {
      const at = providers.findIndex((p) => modelOf(p) !== undefined);
      return at < 0 ? { model: modelHere(), before: providers } : { model: modelOf(providers[at]!), before: providers.slice(0, at) };
    };

    const asked = new Map<ProviderWithStatus, Promise<void>>();
    for (const provider of look().before) {
      asked.set(provider, this.executeRefresh({ providerId: provider.id, includeModelsDev: false, providers: all })
        .then(() => {
          if (modelOf(provider) !== undefined) this.silentOnes.delete(provider.id);
        }, () => undefined)
        .finally(() => asked.delete(provider)));
    }
    let next = Promise.withResolvers<void>();
    const goOn = (): void => next.resolve();
    let patience: ReturnType<typeof setTimeout> | undefined;
    stop?.addEventListener('abort', goOn, { once: true });
    try {
      for (;;) {
        const { model, before } = look();
        const awaited = before.filter((p) => asked.has(p) && (model === undefined || !this.silentOnes.has(p.id)));
        if (awaited.length === 0 || stop?.aborted) return model;
        if (model !== undefined) {
          patience ??= setTimeout(() => {
            patience = undefined;
            for (const { id } of asked.keys()) this.silentOnes.add(id);
            goOn();
          }, YIELDS_AFTER_MS);
        }
        next = Promise.withResolvers();
        await Promise.race([next.promise, ...awaited.map((p) => asked.get(p))]);
      }
    } finally {
      clearTimeout(patience);
      stop?.removeEventListener('abort', goOn);
    }
  }

  /** Why `automaticModel` found none although providers are set up. */
  async whyNoModel(): Promise<string | undefined> {
    const all = await (this.options.listProvidersAsync?.() ?? this.options.listProviders());
    const lists = all.filter((p) => p.configured).map(({ id, displayName }) => {
      const why = this.lastReports.get(id.toLowerCase())?.error ?? 'It has no list of its models';
      return `${displayName}: ${why}${/[.!?]$/.test(why) ? '' : '.'}`;
    });
    return lists.length === 0 ? undefined : `No model was found to answer with. ${lists.join(' ')}`;
  }

  /** The models of a provider that make pictures, the best first, as `provider/model`. */
  imageModels(providerId: string): readonly string[] {
    this.hydrateFromDisk();
    const id = providerId.toLowerCase();
    return imageModelsOf(this.modelsDevCache?.imageModels ?? [], id).map((model) => `${id}/${model}`);
  }

  /** What the downloaded list says about how much a model can read and answer. */
  listedLimits(model: string): ModelLimits | undefined {
    return this.listedModel(model)?.entry;
  }

  /** How a model thinks; `undefined` for one that is not in the list. */
  thinkingOf(model: string): ListedThinking | undefined {
    const found = this.listedModel(model);
    return found && (found.entry.thinking ?? NO_THINKING);
  }

  /** What models.dev has of a provider. */
  private modelsOf(providerId: string): readonly StoredModelsDevEntry[] {
    if (this.byProvider.from !== this.modelsDevCache) {
      const models = new Map<string, StoredModelsDevEntry[]>();
      for (const entry of this.modelsDevCache?.models ?? []) {
        const known = models.get(entry.provider);
        if (known) known.push(entry);
        else models.set(entry.provider, [entry]);
      }
      this.byProvider = { from: this.modelsDevCache, models };
      this.suggested.clear();
    }
    return this.byProvider.models.get(providerId) ?? [];
  }

  /** The models to offer first of a provider; of a subscription and a connection none, their own lists say what there is. */
  suggestedModels(provider: ProviderWithStatus): readonly string[] {
    this.hydrateFromDisk();
    const id = provider.id.toLowerCase();
    if (provider.isConnection || SUBSCRIPTION_PROVIDERS.has(id)) return [];
    const own = this.savedList(provider)?.models;
    // Only the cloud itself knows which models an account of it may use.
    if (!own && CLOUD_PROVIDERS.has(id)) return [];
    const all = this.modelsOf(id);
    const known = this.suggested.get(id);
    if (known && known.own === own) return known.models;
    const offered = own?.flatMap((name) => {
      const entry = this.listedModel(qualifyModel(id, name))?.entry;
      return entry ? [{ ...entry, id: qualifyModel(id, name) }] : [];
    });
    const models = suggestModels(offered ?? all, (maker) => normalizeProviderId(maker) === id);
    this.suggested.set(id, { own, models });
    return models;
  }

  private listedModel(model: string): { readonly entry: StoredModelsDevEntry; readonly isOfMaker: boolean } | undefined {
    this.hydrateFromDisk();
    if (this.listed.from !== this.modelsDevCache) this.listed = { from: this.modelsDevCache, find: listedModels(this.modelsDevCache?.models ?? []) };
    return this.listed.find(model);
  }

  private isStale(cached: ProviderModelsCacheFile | undefined): boolean {
    if (!cached || cached.models.length === 0) return true;
    return this.now() - cached.fetchedAt >= cached.ttlMs;
  }

  /** The saved list of a provider, as long as it is the one of the key, the sign-in or the address in use. */
  private savedList(provider: ProviderWithStatus): ProviderModelsCacheFile | undefined {
    const saved = this.loadProviderCacheFromDisk(provider.id);
    // While its key is on its way from another password manager, whose list it is can't be told.
    if (saved?.account !== provider.account && provider.hold?.why !== 'awaited') return undefined;
    return provider.configured || !(provider.isConnection || SUBSCRIPTION_PROVIDERS.has(provider.id.toLowerCase())) ? saved : undefined;
  }

  private nextProviderSeq(pid: string): number {
    const next = (this.providerRefreshSeq.get(pid) ?? 0) + 1;
    this.providerRefreshSeq.set(pid, next);
    return next;
  }

  private saveList(pid: string, list: Pick<ProviderModelsCacheFile, 'models' | 'account'>, seq: number): ProviderModelsCacheFile {
    this.providerLastCommittedSeq.set(pid, seq);
    const entry: ProviderModelsCacheFile = {
      version: PROVIDER_MODELS_VERSION,
      fetchedAt: this.now(),
      ttlMs: PROVIDER_MODELS_TTL_MS,
      models: list.models,
      ...(list.account ? { account: list.account } : {}),
    };
    this.providerCaches.set(pid, entry);
    this.save(this.getProviderCachePath(pid), entry);
    return entry;
  }

  /** What is still on its way isn't saved any more: with the service, its folder can be gone or belong to the next one. */
  dispose(): void {
    this.isDisposed = true;
    clearTimeout(this.announcement);
  }

  private save(path: string | undefined, saved: ProviderModelsCacheFile | ModelsDevCacheFile): void {
    if (!path || this.isDisposed) return;
    try { atomicWriteJson(path, saved); } catch { /* it is fetched again */ }
  }

  /** Takes over a list that was just read, so that its models are there at once. */
  keepList(providerId: string, models: readonly string[], account: string): void {
    this.hydrateFromDisk();
    const pid = providerId.toLowerCase();
    const { fetchedAt } = this.saveList(pid, { models: [...models], account }, this.nextProviderSeq(pid));
    this.lastReports.set(pid, { providerId: pid, count: models.length, source: 'live', added: 0, removed: 0, listedAt: fetchedAt });
    this.announce();
  }

  /** The list of a connection, as long as it is the one of `account`. */
  connectionList(providerId: string, account: string): Pick<ProviderModelsCacheFile, 'models' | 'fetchedAt'> | undefined {
    const saved = this.loadProviderCacheFromDisk(providerId);
    return saved?.account === account ? saved : undefined;
  }

  /** Drops what is known about the models of a provider that is gone or was changed. `error`: why its list could not be read just now. */
  forgetList(providerId: string, error?: string): void {
    const pid = providerId.toLowerCase();
    this.providerLastCommittedSeq.set(pid, this.nextProviderSeq(pid));
    this.providerCaches.delete(pid);
    if (error === undefined) this.lastReports.delete(pid);
    else this.lastReports.set(pid, { providerId: pid, count: 0, source: 'none', added: 0, removed: 0, error });
    const path = this.getProviderCachePath(pid);
    if (path) {
      try { rmSync(path, { force: true }); } catch { /* non-fatal */ }
    }
    this.announce();
  }

  /** Build the unified merged catalog synchronously from memory/disk caches + built-in defaults (instant, zero network). */
  getSnapshot(opts: { readonly providerId?: string | undefined; readonly includeUnconfigured?: boolean | undefined } = {}): ModelCatalogSnapshot {
    this.hydrateFromDisk();
    return this.buildSnapshot(this.options.listProviders(), opts);
  }

  /** Build the unified merged catalog asynchronously using `listProvidersAsync` when configured (includes async-secret `op://` providers). */
  async getSnapshotAsync(
    opts: { readonly providerId?: string | undefined; readonly includeUnconfigured?: boolean | undefined } = {},
  ): Promise<ModelCatalogSnapshot> {
    this.hydrateFromDisk();
    const providers = this.options.listProvidersAsync
      ? await this.options.listProvidersAsync()
      : this.options.listProviders();
    return this.buildSnapshot(providers, opts);
  }

  private buildSnapshot(
    providers: readonly ProviderWithStatus[],
    opts: { readonly providerId?: string | undefined; readonly includeUnconfigured?: boolean | undefined } = {},
  ): ModelCatalogSnapshot {
    const providerById = new Map<string, ProviderWithStatus>();
    const localProviderIds = new Set<string>(LOCAL_PROVIDERS);
    for (const p of providers) {
      const pid = p.id.toLowerCase();
      // Never let a duplicate/colliding entry overwrite an earlier built-in provider specification.
      if (!providerById.has(pid)) {
        providerById.set(pid, p);
      }
      if (p.localOnly || isLocalProviderId(pid)) {
        localProviderIds.add(pid);
      }
    }

    const filterProvider = opts.providerId?.trim().toLowerCase();
    const filterIsMulti = filterProvider === SYNTHETIC_MULTI_PROVIDER_ID;
    const directFilter = filterIsMulti ? undefined : filterProvider;
    const includeUnconfigured = opts.includeUnconfigured !== false;

    // Index models.dev metadata by lowercase qualified ID and by provider+rawId
    const mdById = new Map<string, StoredModelsDevEntry>();
    for (const entry of this.modelsDevCache?.models ?? []) {
      mdById.set(entry.id.toLowerCase(), entry);
    }

    const merged = new Map<string, ModelCatalogRecord>();
    let liveProvidersCount = 0;
    let modelsDevCount = 0;
    let builtinCount = 0;

    const prices = this.modelsDevCache?.prices;
    const qualityOf = (model: string): ModelCatalogQualityTier =>
      qualityByPrice(mdById.get(model.toLowerCase())?.inputPerMTok || (prices && listedPrice(prices, model)?.input));

    const enrichFromCatalog = (
      providerId: string,
      qualifiedId: string,
      available: boolean,
      source: ModelCatalogSource,
      listedAt?: number,
    ): ModelCatalogRecord => {
      const key = qualifiedId.toLowerCase();
      const rawId = key.startsWith(`${providerId}/`) ? qualifiedId.slice(providerId.length + 1) : qualifiedId;
      const md = mdById.get(key) ?? (providerId === 'openai-codex' ? mdById.get(`openai/${rawId.toLowerCase()}`) : undefined);
      const bareModelName = extractBareModelName(providerId, qualifiedId);
      if (md) {
        const effectiveTier: ModelCatalogPricingTier = SUBSCRIPTION_PROVIDERS.has(providerId)
          ? 'subscription'
          : isLocalProviderId(providerId, localProviderIds)
            ? 'free'
            : md.pricingTier;
        const stripRates =
          effectiveTier === 'subscription'
          || isLocalProviderId(providerId, localProviderIds)
          || (effectiveTier === 'free' && ((md.inputPerMTok ?? 0) > 0 || (md.outputPerMTok ?? 0) > 0));
        const { thinking: _thinking, status: _status, ...shown } = md;
        const {
          longRequests: _longRates,
          inputPerMTok: _inRate,
          outputPerMTok: _outRate,
          cacheReadPerMTok: _crRate,
          cacheWritePerMTok: _cwRate,
          ...mdBase
        } = shown;
        return {
          ...(stripRates ? mdBase : shown),
          id: qualifiedId,
          rawId,
          bareModelName,
          provider: providerId,
          pricingTier: effectiveTier,
          qualityTier: qualityOf(qualifiedId),
          source,
          available,
          ...(listedAt !== undefined ? { listedAt } : {}),
        };
      }
      const pricing = resolveModelPricing(qualifiedId, { localProviderIds, list: this.modelsDevCache?.prices });
      const rawRates = pricing.status === 'priced' ? pricing.rates : undefined;
      const ofMaker = this.listedModel(qualifiedId)?.entry;
      const pricingTier: ModelCatalogPricingTier =
        pricing.status === 'subscription' || SUBSCRIPTION_PROVIDERS.has(providerId)
          ? 'subscription'
          : rawRates
            ? inferPricingTier(providerId, rawId, rawRates.inputPerMTok, rawRates.outputPerMTok, localProviderIds)
            : inferPricingTier(providerId, rawId, undefined, undefined, localProviderIds);
      // Never attach paid cross-provider rates to subscription or free-tier catalog entries.
      const attachRates =
        rawRates && pricingTier !== 'subscription'
        && (pricingTier !== 'free' || (rawRates.inputPerMTok === 0 && rawRates.outputPerMTok === 0))
          ? rawRates
          : undefined;
      return {
        id: qualifiedId,
        rawId,
        bareModelName,
        provider: providerId,
        displayName: bareModelName || rawId,
        family: bareModelName.split(/[-/:]/)[0] ?? providerId,
        pricingTier,
        qualityTier: qualityOf(qualifiedId),
        ...(ofMaker?.contextWindow ? { contextWindow: ofMaker.contextWindow } : {}),
        ...(ofMaker?.maxOutputTokens ? { maxOutputTokens: ofMaker.maxOutputTokens } : {}),
        ...(ofMaker?.capabilities ? { capabilities: ofMaker.capabilities } : {}),
        ...(ofMaker?.releaseDate ? { releaseDate: ofMaker.releaseDate } : {}),
        ...(attachRates ? { inputPerMTok: attachRates.inputPerMTok, outputPerMTok: attachRates.outputPerMTok } : {}),
        ...(attachRates?.cacheReadPerMTok !== undefined ? { cacheReadPerMTok: attachRates.cacheReadPerMTok } : {}),
        ...(attachRates?.cacheWritePerMTok !== undefined ? { cacheWritePerMTok: attachRates.cacheWritePerMTok } : {}),
        ...(attachRates?.longRequests ? { longRequests: attachRates.longRequests } : {}),
        source,
        available,
        ...(listedAt !== undefined ? { listedAt } : {}),
      };
    };

    // 1. What the providers list themselves. It says exactly which models there are for the key or the sign-in in use.
    const visitedProviders = new Set<string>();
    const withOwnList = new Set<string>();
    for (const p of providers) {
      const pid = p.id.toLowerCase();
      visitedProviders.add(pid);
      if (directFilter && pid !== directFilter) continue;
      if (!includeUnconfigured && !p.configured && !p.localOnly) continue;
      const cached = this.savedList(p);
      if (cached && cached.models.length > 0) {
        liveProvidersCount += 1;
        withOwnList.add(pid);
        const report = this.lastReports.get(pid);
        const src: ModelCatalogSource = report?.source === 'live' ? 'live' : 'cache';
        for (const rawModelId of cached.models) {
          const qualified = qualifyModel(pid, rawModelId);
          if (!qualified) continue;
          const k = qualified.toLowerCase();
          if (merged.has(k)) continue;
          merged.set(k, enrichFromCatalog(pid, qualified, p.configured || Boolean(p.localOnly), src, cached.fetchedAt));
        }
      }
    }

    // 1b. Model servers on this computer that are not among `listProviders()`, and those of one's own that are still set
    const ownServers = new Set(localEndpoints(this.options.env ?? process.env, this.options.savedEndpoints?.()).map(({ id }) => id));
    for (const [cachedPid, cached] of this.providerCaches.entries()) {
      const pid = cachedPid.toLowerCase();
      if (visitedProviders.has(pid)) continue;
      if (!isLocalProviderId(pid)) continue;
      if (pid.startsWith('local-endpoint-') && !ownServers.has(pid)) continue;
      if (directFilter && pid !== directFilter) continue;
      if (cached.models.length === 0) continue;
      visitedProviders.add(pid);
      liveProvidersCount += 1;
      const report = this.lastReports.get(pid);
      const src: ModelCatalogSource = report?.source === 'live' ? 'live' : 'cache';
      for (const rawModelId of cached.models) {
        const qualified = qualifyModel(pid, rawModelId);
        if (!qualified) continue;
        const k = qualified.toLowerCase();
        if (merged.has(k)) continue;
        merged.set(k, enrichFromCatalog(pid, qualified, true, src, cached.fetchedAt));
      }
    }

    // 2. What models.dev has of the providers that gave no list
    for (const entry of this.modelsDevCache?.models ?? []) {
      const pid = entry.provider.toLowerCase();
      if (withOwnList.has(pid)) continue;
      if (directFilter && pid !== directFilter) continue;
      const spec = providerById.get(pid);
      const available = Boolean(spec?.configured);
      if (!includeUnconfigured && !available) continue;
      if (SUBSCRIPTION_PROVIDERS.has(pid) && !(available && this.withoutList.has(pid))) continue;
      const k = entry.id.toLowerCase();
      if (merged.has(k)) continue;
      const { thinking: _thinking, status: _status, ...shown } = entry;
      merged.set(k, {
        ...shown,
        qualityTier: qualityOf(entry.id),
        bareModelName: extractBareModelName(pid, entry.id),
        source: 'models.dev',
        available,
        ...(this.modelsDevCache ? { listedAt: this.modelsDevCache.fetchedAt } : {}),
      });
      modelsDevCount += 1;
    }

    // 3. The names typed in for a connection
    for (const p of providers) {
      const pid = p.id.toLowerCase();
      if (directFilter && pid !== directFilter) continue;
      if (!includeUnconfigured && !p.configured) continue;
      for (const m of p.defaultModels) {
        const qualified = qualifyModel(pid, m);
        const k = qualified.toLowerCase();
        if (merged.has(k)) continue;
        merged.set(k, enrichFromCatalog(pid, qualified, p.configured, 'builtin'));
        builtinCount += 1;
      }
    }

    const directModels = [...merged.values()];
    const syntheticModels =
      !filterProvider || filterIsMulti
        ? buildSyntheticMultiProviderModels(directModels, localProviderIds).filter((m) => includeUnconfigured || m.available)
        : [];

    const models = (filterIsMulti ? [...syntheticModels] : [...syntheticModels, ...directModels]).sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      if (a.provider === SYNTHETIC_MULTI_PROVIDER_ID && b.provider !== SYNTHETIC_MULTI_PROVIDER_ID) return -1;
      if (b.provider === SYNTHETIC_MULTI_PROVIDER_ID && a.provider !== SYNTHETIC_MULTI_PROVIDER_ID) return 1;
      const pCmp = a.provider.localeCompare(b.provider);
      if (pCmp !== 0) return pCmp;
      return (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.id.localeCompare(b.id);
    });

    const anyConfiguredStale = providers.some((p) => p.configured && (p.isUnanswered || this.isStale(this.savedList(p))));
    const stale = this.isModelsDevStale() || anyConfiguredStale;

    return {
      models,
      fetchedAt: this.modelsDevCache?.fetchedAt ?? null,
      stale,
      sources: {
        modelsDev: modelsDevCount,
        liveProviders: liveProvidersCount,
        builtin: builtinCount,
      },
      reports: [...this.lastReports.values()].filter(({ providerId, error, isUnused }) => {
        const provider = providerById.get(providerId);
        // What a key or a sign-in was answered that isn't there any more says nothing of the provider now.
        return !error || isUnused || !provider || provider.configured || provider.hold !== undefined;
      }),
      modelsDevProblem: this.modelsDevProblem,
    };
  }

  /** The id of a model as the lists have it. `openrouter/auto`, as it was kept up to 4.7.1 and as OpenRouter writes it, is `openrouter/openrouter/auto`. */
  wholeId(model: string): string {
    const at = model.indexOf('/');
    if (at <= 0) return model;
    this.hydrateFromDisk();
    const provider = model.slice(0, at).toLowerCase();
    const whole = `${provider}/${model}`;
    const listed = [...this.loadProviderCacheFromDisk(provider)?.models ?? [], ...this.modelsOf(provider).map(({ id }) => id)];
    const has = (id: string): boolean => listed.some((one) => one.toLowerCase() === id.toLowerCase());
    return !has(model) && has(whole) ? whole : model;
  }

  /** Expand a synthetic multi-provider model (`multi/<slug>-<tier>`, or `multi/<slug>` where only one can be meant) into its ordered list of configured backend model IDs. */
  resolveSyntheticBackends(modelId: string): string[] {
    return isPoolName(modelId) ? backendsOf(poolsNamed(this.getSnapshot({ includeUnconfigured: true }).models, modelId)) : [];
  }

  /** Expand a synthetic multi-provider model asynchronously so `op://` async-secret providers participate in failover. */
  async resolveSyntheticBackendsAsync(modelId: string): Promise<string[]> {
    return isPoolName(modelId) ? backendsOf(poolsNamed((await this.getSnapshotAsync({ includeUnconfigured: true })).models, modelId)) : [];
  }

  /** Why a name without the way it is billed leaves open which model is meant, in a sentence. */
  whyNoPool(modelId: string): string | undefined {
    const pools = isPoolName(modelId) ? poolsNamed(this.getSnapshot({ includeUnconfigured: true }).models, modelId) : [];
    return pools.length < 2 ? undefined
      : `${modelId} can be ${pools.map(({ id }) => id).join(' or ')}, which are billed differently. Choose one of them.`;
  }

  /** Fetch/refresh `models.dev/api.json` with strict public HTTPS SSRF protection, IP-pinned egress, ETag 304, single-flight coalescing, and monotonic stale-overwrite prevention. */
  async refreshModelsDev(force = false, stop?: AbortSignal): Promise<ModelsDevStatus> {
    this.hydrateFromDisk();
    if (!force && !this.isModelsDevStale()) {
      return 'cache';
    }
    const underWay = force ? undefined : this.modelsDevRequests.underWay(MODELS_DEV);
    if (underWay) return underWay.answered(stop);
    const mySeq = ++this.modelsDevRefreshSeq;
    return this.modelsDevRequests.ask(MODELS_DEV, (ended) => this.executeRefreshModelsDev(force, mySeq, ended)).answered(stop);
  }

  private async executeRefreshModelsDev(force: boolean, mySeq: number, ended: AbortSignal): Promise<ModelsDevStatus> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const targetUrl = this.options.modelsDevUrl ?? DEFAULT_MODELS_DEV_URL;
    const without = (problem: string): 'cache' | 'unavailable' => {
      if (mySeq >= this.modelsDevLastCommittedSeq) this.noteModelsDev(problem);
      return this.modelsDevCache ? 'cache' : 'unavailable';
    };
    try {
      const dest = await resolveSafePublicDestination(targetUrl, this.options.dnsLookupFn, { requireHttps: true, signal: ended });
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
      };
      if (!force && this.modelsDevCache?.etag) {
        headers['if-none-match'] = this.modelsDevCache.etag;
      }
      const { host } = dest.url;
      const resp = await requestUntilSilent(host, (signal) => fetchImpl === fetch && dest.addresses.length > 0
        ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'GET', headers, signal, isPacked: true })
        : fetchImpl(dest.url.toString(), { redirect: 'manual', headers, signal }), ended);
      if (resp.status === 304 && this.modelsDevCache) {
        await resp.body?.cancel().catch(() => {});
        if (mySeq < this.modelsDevLastCommittedSeq) {
          return 'cache';
        }
        this.noteModelsDev(undefined);
        this.modelsDevLastCommittedSeq = mySeq;
        const renewed: ModelsDevCacheFile = {
          ...this.modelsDevCache,
          fetchedAt: this.now(),
        };
        this.modelsDevCache = renewed;
        this.save(this.getModelsDevCachePath(), renewed);
        return 'not-modified';
      }
      const text = await readFittingText(resp, `The list of ${host}`);
      if (!resp.ok) {
        const said = readableErrorBody(text);
        return without(`${host} gave no list (HTTP ${resp.status}${said ? `: ${said}` : ''}).`);
      }
      let rawJson: unknown;
      try { rawJson = JSON.parse(text); } catch { /* A page, or nothing at all. */ }
      const knownIds = new Set(this.options.listProviders().map((p) => p.id.toLowerCase()));
      const kept = keptOfModelsDev(rawJson, knownIds, this.now());
      if (kept.models.length === 0) return without(`${host} answers, but not with a list of models.`);
      if (mySeq < this.modelsDevLastCommittedSeq) {
        // A newer refresh already committed fresher data; discard stale response.
        return 'cache';
      }
      this.modelsDevLastCommittedSeq = mySeq;
      const etag = resp.headers.get('etag')?.trim() || undefined;
      const nextCache: ModelsDevCacheFile = { ...kept, ...(etag ? { etag } : {}) };
      this.modelsDevCache = nextCache;
      this.save(this.getModelsDevCachePath(), nextCache);
      this.noteModelsDev(undefined);
      this.announce();
      return 'fetched';
    } catch (error) {
      ended.throwIfAborted();
      return without(whySilent(error, targetUrl));
    }
  }

  private noteModelsDev(problem: string | undefined): void {
    if (problem === this.modelsDevProblem) return;
    this.modelsDevProblem = problem;
    this.announce();
  }

  /** Keeps what a provider answered. */
  private report(report: ProviderDiscoveryReport): void {
    const before = this.lastReports.get(report.providerId);
    this.lastReports.set(report.providerId, report);
    if (report.added > 0 || report.removed > 0 || report.error !== before?.error) this.announce();
  }

  /** One provider can take a minute longer than the others, so what comes is told at once; what comes together, once. */
  announce(): void {
    if (!this.onChanged || this.announcement || this.isDisposed) return;
    this.announcement = setTimeout(() => {
      this.announcement = undefined;
      this.onChanged?.();
    }, 300);
    this.announcement.unref();
  }

  /**
   * Refresh live `/models` for a single provider or all configured providers + reachable local runtimes. With `stop` the
   * requests end that nobody else waits for. The lists that have come by then stay, and all others are as they were.
   */
  async refresh(opts: {
    readonly force?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly includeModelsDev?: boolean | undefined;
  } = {}, stop?: AbortSignal): Promise<ModelCatalogRefreshResult> {
    if (opts.force || opts.providerId || opts.includeModelsDev === false) return orAborted(this.executeRefresh(opts, stop), stop);
    return (this.fullRefreshes.underWay('all') ?? this.fullRefreshes.ask('all', (ended) => this.executeRefresh(opts, ended))).answered(stop);
  }

  private async executeRefresh(opts: {
    readonly force?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly includeModelsDev?: boolean | undefined;
    /** The providers, for who has just listed them. */
    readonly providers?: readonly ProviderWithStatus[] | undefined;
  } = {}, stop?: AbortSignal): Promise<ModelCatalogRefreshResult> {
    this.hydrateFromDisk();
    const force = Boolean(opts.force);
    const includeModelsDev = opts.includeModelsDev !== false;
    const providers = opts.providers
      ?? await (this.options.listProvidersAsync?.() ?? this.options.listProviders());
    stop?.throwIfAborted();
    const wanted = opts.providerId?.trim().toLowerCase();
    // The models of several providers are put together from the lists of all of them.
    const targetFilter = wanted === SYNTHETIC_MULTI_PROVIDER_ID ? undefined : wanted;

    const targets = targetFilter
      ? providers.filter((p) => p.id.toLowerCase() === targetFilter)
      : providers.filter((p) => p.configured);

    let totalAdded = 0;
    let totalRemoved = 0;
    let refreshedProviders = 0;

    /** Takes over a list that was just read. */
    const keep = (pid: string, models: readonly string[], prev: ProviderModelsCacheFile | undefined, seq: number, account?: string): void => {
      const unique = [...new Set(models.map((m) => qualifyModel(pid, m)).filter(Boolean))];
      const before = new Set((prev?.models ?? []).map((m) => m.toLowerCase()));
      const after = new Set(unique.map((m) => m.toLowerCase()));
      let added = 0;
      let removed = 0;
      for (const m of after) if (!before.has(m)) added += 1;
      for (const m of before) if (!after.has(m)) removed += 1;
      totalAdded += added;
      totalRemoved += removed;
      const { fetchedAt } = this.saveList(pid, { models: unique, account }, seq);
      refreshedProviders += 1;
      this.report({ providerId: pid, count: unique.length, source: 'live', added, removed, listedAt: fetchedAt });
    };

    const refreshOneProvider = async (spec: ProviderWithStatus): Promise<void> => {
      const pid = spec.id.toLowerCase();
      const subscription = SUBSCRIPTION_PROVIDERS.has(pid);
      const prev = this.savedList(spec);
      if (!force && prev && !spec.isUnanswered && !this.isStale(prev)) {
        this.lastReports.set(pid, {
          providerId: pid,
          count: prev.models.length,
          source: 'cache',
          added: 0,
          removed: 0,
          listedAt: prev.fetchedAt,
        });
        return;
      }
      const underWay = force ? undefined : this.providerRequests.underWay(pid);
      if (underWay) return underWay.answered(stop);
      const mySeq = this.nextProviderSeq(pid);
      return this.providerRequests.ask(pid, async (ended) => {
        try {
          const discovered = await this.options.discoverProviderModels(pid, ended);
          if (mySeq < (this.providerLastCommittedSeq.get(pid) ?? 0)) {
            return;
          }
          this.withoutList.delete(pid);
          // A key from another password manager is only known by now, or is another one than before.
          const now = spec.isKeptOutside ? this.options.listProviders().find(({ id }) => id.toLowerCase() === pid) ?? spec : spec;
          keep(pid, discovered, this.savedList(now) ?? prev, mySeq, now.account);
          if (spec.isConnection) this.onConnectionAnswered?.(spec.id);
        } catch (err) {
          ended.throwIfAborted();
          if (mySeq < (this.providerLastCommittedSeq.get(pid) ?? 0)) {
            return;
          }
          if (err instanceof NoModelListError) this.withoutList.add(pid);
          const latestPrev = this.savedList(spec) ?? prev;
          this.report({
            providerId: pid,
            count: latestPrev?.models.length ?? (subscription ? 0 : this.modelsOf(pid).length + spec.defaultModels.length),
            source: latestPrev ? 'cache' : subscription ? 'none' : 'builtin',
            added: 0,
            removed: 0,
            ...(latestPrev ? { listedAt: latestPrev.fetchedAt } : {}),
            // What models.dev has is all there is to have of a service that never had a list.
            ...(err instanceof NoModelListError && !subscription && !latestPrev ? {} : { error: err instanceof Error ? err.message : String(err) }),
            ...(spec.configured || spec.hold ? {} : { isUnused: true }),
          });
          if (spec.isConnection && err instanceof ConnectionListError && err.isAnswered) this.onConnectionAnswered?.(spec.id);
        }
      }).answered(stop);
    };

    const refreshLocalRuntimes = async (): Promise<Set<string>> => {
      const updatedLocalIds = new Set<string>();
      if (targetFilter && !isLocalProviderId(targetFilter)) return updatedLocalIds;
      const env = this.options.env ?? process.env;
      const seenUrls = new Set<string>();
      const localEntries: Array<{
        readonly pid: string;
        readonly baseUrl: string;
        readonly isSetUp: boolean;
        readonly apiKeyEnv?: string | undefined;
      }> = [];
      const addLocal = (pid: string, baseUrl: string, isSetUp: boolean, apiKeyEnv?: string): void => {
        const cleanUrl = baseUrl.trim();
        const norm = cleanUrl.replace(/\/+$/, '').toLowerCase();
        if (!norm || seenUrls.has(norm)) return;
        seenUrls.add(norm);
        localEntries.push({ pid: pid.toLowerCase(), baseUrl: cleanUrl, isSetUp, apiKeyEnv });
      };

      for (const rt of DEFAULT_LOCAL_OPENAI_RUNTIMES) {
        const pid = rt.id.toLowerCase();
        if (targetFilter && pid !== targetFilter) continue;
        const baseUrl = (rt.baseUrlEnv && Object.hasOwn(env, rt.baseUrlEnv) ? env[rt.baseUrlEnv]?.trim() : undefined) || rt.defaultBaseUrl;
        addLocal(pid, baseUrl, providers.some((p) => p.id.toLowerCase() === pid && p.configured), rt.apiKeyEnv);
      }
      for (const localEp of localEndpoints(env, this.options.savedEndpoints?.())) {
        if (targetFilter && localEp.id !== targetFilter) continue;
        addLocal(localEp.id, localEp.baseUrl, true);
      }

      await Promise.all(
        localEntries.map(async (rt) => {
          const pid = rt.pid;
          const own = providers.find((p) => p.id.toLowerCase() === pid);
          const savedNow = (): ProviderModelsCacheFile | undefined => (own ? this.savedList(own) : this.loadProviderCacheFromDisk(pid));
          const prev = savedNow();
          if (!force && prev && !this.isStale(prev)) {
            updatedLocalIds.add(pid);
            this.lastReports.set(pid, {
              providerId: pid,
              count: prev.models.length,
              source: 'cache',
              added: 0,
              removed: 0,
              listedAt: prev.fetchedAt,
            });
            return;
          }
          const underWay = force ? undefined : this.providerRequests.underWay(pid);
          if (underWay) {
            await underWay.answered(stop);
            updatedLocalIds.add(pid);
            return;
          }
          const mySeq = this.nextProviderSeq(pid);
          await this.providerRequests.ask(pid, async (ended) => {
            try {
              // Resolve secret references (`op://`, `secret://`, `goodvibes://`, `env:`, `file:`, etc.)
              // via async/sync resolvers and fail closed to `undefined` so literal refs are never sent over HTTP.
              const apiKey = rt.apiKeyEnv
                ? await lookupCredentialAsync(rt.apiKeyEnv, env, this.options.secretResolverAsync, this.options.secretResolver)
                : undefined;
              const listed = await readConnectionModels(
                { address: rt.baseUrl, format: 'openai', key: apiKey },
                { fetchImpl: this.options.fetchImpl, dnsLookupFn: this.options.dnsLookupFn, signal: ended },
              );
              this.inputs.list(listed.flatMap(({ id, about }) => (about ? [[qualifyDiscoveredModelId(pid, id), about] as const] : [])));
              if (mySeq < (this.providerLastCommittedSeq.get(pid) ?? 0)) return;
              keep(pid, listed.map(({ id }) => qualifyDiscoveredModelId(pid, id)), savedNow() ?? prev, mySeq, own?.account);
            } catch (error) {
              ended.throwIfAborted();
              if (mySeq < (this.providerLastCommittedSeq.get(pid) ?? 0)) return;
              const latestPrev = savedNow() ?? prev;
              const why = { error: error instanceof Error ? error.message : String(error), ...(rt.isSetUp ? {} : { isUnused: true }) };
              if (!(error instanceof ConnectionListError) || error.isKeptBack) {
                this.report({
                  providerId: pid,
                  count: latestPrev?.models.length ?? 0,
                  source: latestPrev ? 'cache' : 'none',
                  added: 0,
                  removed: 0,
                  ...(latestPrev ? { listedAt: latestPrev.fetchedAt } : {}),
                  ...why,
                });
                return;
              }
              // Local server stopped or unloaded all models: evict stale memory & disk cache!
              const removed = latestPrev?.models.length ?? 0;
              totalRemoved += removed;
              this.providerLastCommittedSeq.set(pid, mySeq);
              this.providerCaches.delete(pid);
              const cachePath = this.getProviderCachePath(pid);
              if (cachePath) {
                try { rmSync(cachePath, { force: true }); } catch { /* non-fatal */ }
              }
              this.report({ providerId: pid, count: 0, source: 'live', added: 0, removed, listedAt: this.now(), ...why });
            } finally {
              updatedLocalIds.add(pid);
            }
          }).answered(stop);
        }),
      );
      return updatedLocalIds;
    };

    // Partition remote vs local targets so configured local runtimes (`OLLAMA_BASE_URL`, etc.)
    // NEVER race between `refreshOneProvider` and `refreshLocalRuntimes` in parallel.
    const remoteTargets = targets.filter((spec) => !LOCAL_PROVIDERS.has(spec.id.toLowerCase()));
    const localTargets = targets.filter((spec) => LOCAL_PROVIDERS.has(spec.id.toLowerCase()));

    const [modelsDevStatus, , updatedLocalIds] = await Promise.all([
      includeModelsDev ? this.refreshModelsDev(force, stop) : Promise.resolve<'cache'>('cache'),
      Promise.all(remoteTargets.map((spec) => refreshOneProvider(spec))),
      refreshLocalRuntimes(),
    ]);
    const remainingLocalTargets = localTargets.filter((spec) => !updatedLocalIds.has(spec.id.toLowerCase()));
    if (remainingLocalTargets.length > 0) {
      await Promise.all(remainingLocalTargets.map((spec) => refreshOneProvider(spec)));
    }

    const snap = this.buildSnapshot(providers, { ...(wanted ? { providerId: wanted } : {}) });
    return {
      ...snap,
      refreshedProviders,
      added: totalAdded,
      removed: totalRemoved,
      modelsDevStatus,
    };
  }
}
