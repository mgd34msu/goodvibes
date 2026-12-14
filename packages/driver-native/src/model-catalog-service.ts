import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertSafeServiceBaseUrlResolved,
  discoverLocalOpenAiRuntimes,
  readBoundedJsonStrict,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { FALLBACK_CONTEXT_WINDOW, resolveModelPricing } from './catalog.ts';
import type { BuiltinProviderSpec } from './provider-catalog.ts';

export type ModelCatalogFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ModelCatalogPricingTier = 'free' | 'paid' | 'subscription' | 'unknown';
export type ModelCatalogQualityTier = 'frontier' | 'strong' | 'fast' | 'unknown';
export type ModelCatalogSource = 'live' | 'models.dev' | 'cache' | 'builtin' | 'synthetic';

export interface ModelCatalogCapabilities {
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
  readonly source: 'live' | 'cache' | 'builtin';
  readonly added: number;
  readonly removed: number;
  readonly listedAt?: number | undefined;
  readonly error?: string | undefined;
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
}

export interface ModelCatalogRefreshResult extends ModelCatalogSnapshot {
  readonly refreshedProviders: number;
  readonly added: number;
  readonly removed: number;
  readonly modelsDevStatus: 'fetched' | 'not-modified' | 'cache' | 'unavailable';
}

interface StoredModelsDevEntry {
  readonly id: string;
  readonly rawId: string;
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
  readonly capabilities?: ModelCatalogCapabilities | undefined;
  readonly releaseDate?: string | undefined;
}

interface ModelsDevCacheFile {
  readonly version: typeof MODELS_DEV_CACHE_VERSION;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly etag?: string | undefined;
  readonly models: readonly StoredModelsDevEntry[];
}

interface ProviderModelsCacheFile {
  readonly version: 1;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly models: readonly string[];
}

export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json';
const MODELS_DEV_CACHE_VERSION = 2;
export const SYNTHETIC_MULTI_PROVIDER_ID = 'multi';
const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000;
const PROVIDER_MODELS_TTL_MS = 60 * 60 * 1000;
const MAX_MODELS_DEV_BYTES = 16 * 1024 * 1024;
const MODELS_DEV_TIMEOUT_MS = 12_000;

/** Map upstream `models.dev` provider slugs to GoodVibes built-in provider IDs. */
const MODELS_DEV_PROVIDER_MAP: Readonly<Record<string, string>> = {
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
};

const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set([
  'openai-codex',
  'github-copilot',
  'qwen-token-plan',
  'xiaomi-token-plan',
  'zai-coding',
  'kimi-code',
  'opencode-go',
]);

const LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'lm-studio',
  'lmstudio',
  'llama-cpp',
  'vllm',
  'sglang',
  'local',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return MODELS_DEV_PROVIDER_MAP[lower] ?? lower;
}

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

/**
 * Group models across >= 2 distinct providers sharing the same canonical model identity
 * AND the exact same billing tier (`free`, `paid`, or `subscription`) into synthetic
 * multi-provider failover models (`multi/<slug>`).
 * Free synthetic pools NEVER fail over to paid backends.
 */
export function buildSyntheticMultiProviderModels(
  directModels: readonly ModelCatalogRecord[],
): ModelCatalogRecord[] {
  const groups = new Map<string, ModelCatalogRecord[]>();
  for (const m of directModels) {
    if (m.provider === SYNTHETIC_MULTI_PROVIDER_ID) continue;
    if (m.pricingTier !== 'free' && m.pricingTier !== 'paid' && m.pricingTier !== 'subscription') continue;
    if (LOCAL_PROVIDERS.has(m.provider.toLowerCase())) continue;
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
        || a.provider.localeCompare(b.provider),
    );
    validGroups.push({ slug, tier, members });
  }

  // Count how many distinct billing tiers exist for each canonical slug so IDs stay unambiguous
  const tiersPerSlug = new Map<string, number>();
  for (const g of validGroups) {
    tiersPerSlug.set(g.slug, (tiersPerSlug.get(g.slug) ?? 0) + 1);
  }

  validGroups.sort((a, b) => a.slug.localeCompare(b.slug) || a.tier.localeCompare(b.tier));

  const out: ModelCatalogRecord[] = [];
  for (const g of validGroups) {
    const idSlug = (tiersPerSlug.get(g.slug) ?? 1) > 1 ? `${g.slug}-${g.tier}` : g.slug;
    const rep = g.members[0]!;
    const configuredCount = g.members.filter((m) => m.available).length;
    const maxContext = g.members.reduce((max, m) => Math.max(max, m.contextWindow ?? 0), 0);
    const maxOut = g.members.reduce((max, m) => Math.max(max, m.maxOutputTokens ?? 0), 0);
    const bestInput = g.members.reduce<number | undefined>(
      (min, m) => (m.inputPerMTok !== undefined ? (min === undefined ? m.inputPerMTok : Math.min(min, m.inputPerMTok)) : min),
      undefined,
    );
    const bestOutput = g.members.reduce<number | undefined>(
      (min, m) => (m.outputPerMTok !== undefined ? (min === undefined ? m.outputPerMTok : Math.min(min, m.outputPerMTok)) : min),
      undefined,
    );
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
      ...(maxContext > 0 ? { contextWindow: maxContext } : {}),
      ...(maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
      ...(bestInput !== undefined ? { inputPerMTok: bestInput } : {}),
      ...(bestOutput !== undefined ? { outputPerMTok: bestOutput } : {}),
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

function inferQualityTier(modelId: string, inputPerMTok?: number, reasoning?: boolean): ModelCatalogQualityTier {
  const lower = modelId.toLowerCase();
  if (
    lower.includes('opus')
    || lower.includes('gpt-5')
    || lower.includes('o3-pro')
    || lower.includes('o1-pro')
    || lower.includes('gemini-2.5-pro')
    || lower.includes('gemini-3')
    || lower.includes('grok-4')
    || lower.includes('sonnet-4')
    || lower.includes('reasoner')
    || lower.includes('r1')
    || (inputPerMTok !== undefined && inputPerMTok >= 2.5)
  ) {
    return 'frontier';
  }
  if (
    lower.includes('mini')
    || lower.includes('nano')
    || lower.includes('haiku')
    || lower.includes('flash')
    || lower.includes('lite')
    || lower.includes('8b')
    || lower.includes('7b')
    || lower.includes('3b')
    || (inputPerMTok !== undefined && inputPerMTok > 0 && inputPerMTok <= 0.35)
  ) {
    return 'fast';
  }
  if (reasoning || lower.includes('coder') || lower.includes('pro') || lower.includes('large') || lower.includes('70b') || lower.includes('480b')) {
    return 'strong';
  }
  return 'strong';
}

function inferPricingTier(
  providerId: string,
  modelId: string,
  inputPerMTok?: number,
  outputPerMTok?: number,
): ModelCatalogPricingTier {
  if (SUBSCRIPTION_PROVIDERS.has(providerId)) return 'subscription';
  if (LOCAL_PROVIDERS.has(providerId)) return 'free';
  if (modelId.toLowerCase().endsWith(':free')) return 'free';
  if (inputPerMTok === 0 && outputPerMTok === 0) return 'free';
  if ((inputPerMTok !== undefined && inputPerMTok > 0) || (outputPerMTok !== undefined && outputPerMTok > 0)) return 'paid';
  return 'unknown';
}

function isOpenAiCodexCompatibleModel(rawId: string): boolean {
  const lower = rawId.toLowerCase();
  return !lower.includes('audio') && !lower.includes('realtime') && !lower.includes('transcribe');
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

      const qualified = qualifyModel(providerId, rawId);
      if (!qualified || seen.has(qualified.toLowerCase())) continue;
      seen.add(qualified.toLowerCase());

      const cost = asRecord(m['cost']);
      const inputPerMTok = asFiniteNumber(cost?.['input']);
      const outputPerMTok = asFiniteNumber(cost?.['output']);
      const cacheReadPerMTok = asFiniteNumber(cost?.['cache_read']);
      const cacheWritePerMTok = asFiniteNumber(cost?.['cache_write']);
      const limit = asRecord(m['limit']);
      const contextWindow = asFiniteNumber(limit?.['context']);
      const maxOutputTokens = asFiniteNumber(limit?.['output']);
      const reasoning = m['reasoning'] === true;
      const toolCalling = m['tool_call'] === true;
      const multimodal = Boolean(inputMods?.some((mod) => mod === 'image' || mod === 'pdf' || mod === 'video' || mod === 'audio'));
      const displayName = typeof m['name'] === 'string' && m['name'].trim() ? m['name'].trim() : rawId;
      const family = typeof m['family'] === 'string' && m['family'].trim() ? m['family'].trim() : undefined;
      const releaseDate = typeof m['release_date'] === 'string' && m['release_date'].trim() ? m['release_date'].trim() : undefined;

      entries.push({
        id: qualified,
        rawId,
        provider: providerId,
        displayName,
        ...(family ? { family } : {}),
        pricingTier: inferPricingTier(providerId, rawId, inputPerMTok, outputPerMTok),
        qualityTier: inferQualityTier(rawId, inputPerMTok, reasoning),
        ...(contextWindow && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
        ...(maxOutputTokens && maxOutputTokens > 0 ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
        ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
        ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
        ...(cacheReadPerMTok !== undefined ? { cacheReadPerMTok } : {}),
        ...(cacheWritePerMTok !== undefined ? { cacheWritePerMTok } : {}),
        capabilities: {
          ...(toolCalling ? { toolCalling: true } : {}),
          ...(reasoning ? { reasoning: true } : {}),
          ...(multimodal ? { multimodal: true } : {}),
        },
        ...(releaseDate ? { releaseDate } : {}),
      });
      // Project OpenAI ChatGPT/Codex-compatible models onto `openai-codex` (models.dev publishes them under `openai`)
      if (
        providerId === 'openai'
        && isOpenAiCodexCompatibleModel(rawId)
        && (!knownProviderIds || knownProviderIds.size === 0 || knownProviderIds.has('openai-codex'))
      ) {
        const codexQualified = qualifyModel('openai-codex', rawId);
        if (codexQualified && !seen.has(codexQualified.toLowerCase())) {
          seen.add(codexQualified.toLowerCase());
          entries.push({
            id: codexQualified,
            rawId,
            provider: 'openai-codex',
            displayName,
            ...(family ? { family } : {}),
            pricingTier: 'subscription',
            qualityTier: inferQualityTier(rawId, inputPerMTok, reasoning),
            ...(contextWindow && contextWindow > 0 ? { contextWindow: Math.floor(contextWindow) } : {}),
            ...(maxOutputTokens && maxOutputTokens > 0 ? { maxOutputTokens: Math.floor(maxOutputTokens) } : {}),
            capabilities: {
              ...(toolCalling ? { toolCalling: true } : {}),
              ...(reasoning ? { reasoning: true } : {}),
              ...(multimodal ? { multimodal: true } : {}),
            },
            ...(releaseDate ? { releaseDate } : {}),
          });
        }
      }
    }
  }
  return entries;
}

export interface ModelCatalogServiceOptions {
  readonly cacheDir?: string | undefined;
  readonly modelsDevUrl?: string | undefined;
  readonly listProviders: () => readonly (BuiltinProviderSpec & { readonly configured: boolean })[];
  readonly discoverProviderModels: (providerId: string) => Promise<string[]>;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: ModelCatalogFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Unified live model catalog & provider discovery service (v3 parity):
 * - Caches `models.dev/api.json` on disk with 24h TTL + ETag conditional 304 checks.
 * - Caches per-provider live `/models` discovery on disk with 1h TTL.
 * - Probes local OpenAI-compatible runtimes (Ollama, LM Studio, llama.cpp, vLLM, SGLang).
 * - Merges live provider lists with `models.dev` metadata and built-in fallbacks so the catalog is never empty and never silently stale.
 */
export class ModelCatalogService {
  private modelsDevCache: ModelsDevCacheFile | null = null;
  private readonly providerCaches = new Map<string, ProviderModelsCacheFile>();
  private readonly lastReports = new Map<string, ProviderDiscoveryReport>();
  private diskHydrated = false;
  private inFlightFullRefresh: Promise<ModelCatalogRefreshResult> | null = null;

  constructor(private readonly options: ModelCatalogServiceOptions) {}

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
        const parsed = JSON.parse(readFileSync(mdPath, 'utf8')) as unknown;
        const rec = asRecord(parsed);
        if (rec && rec['version'] === MODELS_DEV_CACHE_VERSION && typeof rec['fetchedAt'] === 'number' && Array.isArray(rec['models'])) {
          this.modelsDevCache = {
            version: MODELS_DEV_CACHE_VERSION,
            fetchedAt: rec['fetchedAt'],
            ttlMs: typeof rec['ttlMs'] === 'number' ? rec['ttlMs'] : MODELS_DEV_TTL_MS,
            etag: typeof rec['etag'] === 'string' ? rec['etag'] : undefined,
            models: rec['models'] as StoredModelsDevEntry[],
          };
        }
      } catch {
        // Ignore corrupt cache file; next refresh will rewrite atomically
      }
    }
    const providers = this.options.listProviders();
    for (const p of providers) {
      this.loadProviderCacheFromDisk(p.id);
    }
  }

  private loadProviderCacheFromDisk(providerId: string): ProviderModelsCacheFile | undefined {
    const existing = this.providerCaches.get(providerId);
    if (existing) return existing;
    const path = this.getProviderCachePath(providerId);
    if (!path || !existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const rec = asRecord(parsed);
      if (rec && rec['version'] === 1 && typeof rec['fetchedAt'] === 'number' && Array.isArray(rec['models'])) {
        const entry: ProviderModelsCacheFile = {
          version: 1,
          fetchedAt: rec['fetchedAt'],
          ttlMs: typeof rec['ttlMs'] === 'number' ? rec['ttlMs'] : PROVIDER_MODELS_TTL_MS,
          models: rec['models'].filter((m): m is string => typeof m === 'string' && m.trim().length > 0),
        };
        this.providerCaches.set(providerId, entry);
        return entry;
      }
    } catch {
      // Ignore corrupt per-provider cache
    }
    return undefined;
  }

  private isModelsDevStale(): boolean {
    if (!this.modelsDevCache || this.modelsDevCache.models.length === 0) return true;
    return this.now() - this.modelsDevCache.fetchedAt >= this.modelsDevCache.ttlMs;
  }

  private isProviderCacheStale(providerId: string): boolean {
    const cached = this.loadProviderCacheFromDisk(providerId);
    if (!cached || cached.models.length === 0) return true;
    return this.now() - cached.fetchedAt >= cached.ttlMs;
  }

  /** Build the unified merged catalog synchronously from memory/disk caches + built-in defaults (instant, zero network). */
  getSnapshot(opts: { readonly providerId?: string | undefined; readonly includeUnconfigured?: boolean | undefined } = {}): ModelCatalogSnapshot {
    this.hydrateFromDisk();
    const providers = this.options.listProviders();
    const providerById = new Map<string, BuiltinProviderSpec & { readonly configured: boolean }>();
    for (const p of providers) providerById.set(p.id.toLowerCase(), p);

    const filterProvider = opts.providerId?.trim().toLowerCase();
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
        return {
          ...md,
          id: qualifiedId,
          rawId,
          bareModelName,
          provider: providerId,
          pricingTier: SUBSCRIPTION_PROVIDERS.has(providerId)
            ? 'subscription'
            : LOCAL_PROVIDERS.has(providerId)
              ? 'free'
              : md.pricingTier,
          source,
          available,
          ...(listedAt !== undefined ? { listedAt } : {}),
        };
      }
      const pricing = resolveModelPricing(qualifiedId);
      const rates = pricing.status === 'priced' ? pricing.rates : undefined;
      const pricingTier: ModelCatalogPricingTier =
        pricing.status === 'subscription'
          ? 'subscription'
          : rates
            ? inferPricingTier(providerId, rawId, rates.inputPerMTok, rates.outputPerMTok)
            : inferPricingTier(providerId, rawId);
      const contextWindow = rates?.contextWindow
        ?? (rawId.toLowerCase().includes('gemini') ? 1_048_576
          : rawId.toLowerCase().includes('claude') ? 200_000
            : rawId.toLowerCase().includes('gpt-5') ? 400_000
              : rawId.toLowerCase().includes('gpt-4.1') ? 1_047_576
                : FALLBACK_CONTEXT_WINDOW);
      return {
        id: qualifiedId,
        rawId,
        bareModelName,
        provider: providerId,
        displayName: bareModelName || rawId,
        family: bareModelName.split(/[-/:]/)[0] ?? providerId,
        pricingTier,
        qualityTier: inferQualityTier(rawId, rates?.inputPerMTok),
        contextWindow,
        ...(rates?.maxOutputTokens ? { maxOutputTokens: rates.maxOutputTokens } : {}),
        ...(rates ? { inputPerMTok: rates.inputPerMTok, outputPerMTok: rates.outputPerMTok } : {}),
        ...(rates?.cacheReadPerMTok !== undefined ? { cacheReadPerMTok: rates.cacheReadPerMTok } : {}),
        ...(rates?.cacheWritePerMTok !== undefined ? { cacheWritePerMTok: rates.cacheWritePerMTok } : {}),
        source,
        available,
        ...(listedAt !== undefined ? { listedAt } : {}),
      };
    };

    // 1. Live / cached provider-discovered models first (authoritative for configured/local providers)
    for (const p of providers) {
      const pid = p.id.toLowerCase();
      if (filterProvider && pid !== filterProvider) continue;
      if (!includeUnconfigured && !p.configured) continue;
      const cached = this.loadProviderCacheFromDisk(pid);
      if (cached && cached.models.length > 0) {
        liveProvidersCount += 1;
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

    // 2. models.dev shared catalog entries (gives thousands of models with real context windows, pricing, capabilities)
    for (const entry of this.modelsDevCache?.models ?? []) {
      const pid = entry.provider.toLowerCase();
      if (filterProvider && pid !== filterProvider) continue;
      const spec = providerById.get(pid);
      const available = Boolean(spec?.configured);
      if (!includeUnconfigured && !available) continue;
      const k = entry.id.toLowerCase();
      if (merged.has(k)) continue;
      merged.set(k, {
        ...entry,
        bareModelName: extractBareModelName(pid, entry.id),
        source: 'models.dev',
        available,
        ...(this.modelsDevCache ? { listedAt: this.modelsDevCache.fetchedAt } : {}),
      });
      modelsDevCount += 1;
    }

    // 3. Built-in defaults for any provider that still has no models
    for (const p of providers) {
      const pid = p.id.toLowerCase();
      if (filterProvider && pid !== filterProvider) continue;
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
      !filterProvider || filterProvider === SYNTHETIC_MULTI_PROVIDER_ID
        ? buildSyntheticMultiProviderModels(directModels).filter((m) => includeUnconfigured || m.available)
        : [];

    const models = [...syntheticModels, ...directModels].sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      if (a.provider === SYNTHETIC_MULTI_PROVIDER_ID && b.provider !== SYNTHETIC_MULTI_PROVIDER_ID) return -1;
      if (b.provider === SYNTHETIC_MULTI_PROVIDER_ID && a.provider !== SYNTHETIC_MULTI_PROVIDER_ID) return 1;
      const pCmp = a.provider.localeCompare(b.provider);
      if (pCmp !== 0) return pCmp;
      return a.id.localeCompare(b.id);
    });

    const anyConfiguredStale = providers.some((p) => p.configured && this.isProviderCacheStale(p.id.toLowerCase()));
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
      reports: [...this.lastReports.values()],
    };
  }

  /** Expand a synthetic multi-provider model (`multi/<slug>`) into its ordered list of configured backend model IDs. */
  resolveSyntheticBackends(modelId: string): string[] {
    const clean = modelId.trim().toLowerCase();
    if (!clean.startsWith(`${SYNTHETIC_MULTI_PROVIDER_ID}/`)) return [];
    const snap = this.getSnapshot({ includeUnconfigured: true });
    const found = snap.models.find((m) => m.id.toLowerCase() === clean && m.synthetic);
    if (!found?.synthetic) return [];
    const configured = found.synthetic.backends.filter((b) => b.available).map((b) => b.id);
    return configured.length > 0 ? configured : found.synthetic.backends.map((b) => b.id);
  }

  /** Fetch/refresh `models.dev/api.json` with SSRF protection, bounded JSON read, ETag 304, and atomic disk persistence. */
  async refreshModelsDev(force = false): Promise<'fetched' | 'not-modified' | 'cache' | 'unavailable'> {
    this.hydrateFromDisk();
    if (!force && !this.isModelsDevStale()) {
      return 'cache';
    }
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const targetUrl = this.options.modelsDevUrl ?? DEFAULT_MODELS_DEV_URL;
    try {
      const safeUrl = await assertSafeServiceBaseUrlResolved(targetUrl, 'models.dev catalog URL', {
        ...(this.options.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'GoodVibes/4.0.0',
      };
      if (!force && this.modelsDevCache?.etag) {
        headers['if-none-match'] = this.modelsDevCache.etag;
      }
      const resp = await fetchImpl(safeUrl, {
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(MODELS_DEV_TIMEOUT_MS),
      });
      if (resp.status === 304 && this.modelsDevCache) {
        await resp.body?.cancel().catch(() => {});
        const renewed: ModelsDevCacheFile = {
          ...this.modelsDevCache,
          fetchedAt: this.now(),
        };
        this.modelsDevCache = renewed;
        const path = this.getModelsDevCachePath();
        if (path) {
          try { atomicWriteJson(path, renewed); } catch { /* non-fatal */ }
        }
        return 'not-modified';
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return this.modelsDevCache ? 'cache' : 'unavailable';
      }
      const rawJson = await readBoundedJsonStrict(resp, MAX_MODELS_DEV_BYTES, 'models.dev catalog');
      const knownIds = new Set(this.options.listProviders().map((p) => p.id.toLowerCase()));
      const parsed = parseModelsDevApiJson(rawJson, knownIds);
      if (parsed.length === 0) {
        return this.modelsDevCache ? 'cache' : 'unavailable';
      }
      const etag = resp.headers.get('etag')?.trim() || undefined;
      const nextCache: ModelsDevCacheFile = {
        version: MODELS_DEV_CACHE_VERSION,
        fetchedAt: this.now(),
        ttlMs: MODELS_DEV_TTL_MS,
        ...(etag ? { etag } : {}),
        models: parsed,
      };
      this.modelsDevCache = nextCache;
      const path = this.getModelsDevCachePath();
      if (path) {
        try { atomicWriteJson(path, nextCache); } catch { /* non-fatal */ }
      }
      return 'fetched';
    } catch {
      return this.modelsDevCache ? 'cache' : 'unavailable';
    }
  }

  /** Refresh live `/models` for a single provider or all configured providers + reachable local runtimes. */
  async refresh(opts: {
    readonly force?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly includeModelsDev?: boolean | undefined;
  } = {}): Promise<ModelCatalogRefreshResult> {
    if (!opts.force && !opts.providerId && opts.includeModelsDev !== false && this.inFlightFullRefresh) {
      return this.inFlightFullRefresh;
    }
    const run = this.executeRefresh(opts);
    if (!opts.force && !opts.providerId && opts.includeModelsDev !== false) {
      this.inFlightFullRefresh = run;
      try {
        return await run;
      } finally {
        if (this.inFlightFullRefresh === run) this.inFlightFullRefresh = null;
      }
    }
    return run;
  }

  private async executeRefresh(opts: {
    readonly force?: boolean | undefined;
    readonly providerId?: string | undefined;
    readonly includeModelsDev?: boolean | undefined;
  } = {}): Promise<ModelCatalogRefreshResult> {
    this.hydrateFromDisk();
    const force = Boolean(opts.force);
    const includeModelsDev = opts.includeModelsDev !== false;
    const providers = this.options.listProviders();
    const targetFilter = opts.providerId?.trim().toLowerCase();

    const targets = targetFilter
      ? providers.filter((p) => p.id.toLowerCase() === targetFilter)
      : providers.filter((p) => p.configured);

    let totalAdded = 0;
    let totalRemoved = 0;
    let refreshedProviders = 0;

    const refreshOneProvider = async (spec: BuiltinProviderSpec & { readonly configured: boolean }): Promise<void> => {
      const pid = spec.id.toLowerCase();
      const prev = this.loadProviderCacheFromDisk(pid);
      if (!force && prev && !this.isProviderCacheStale(pid)) {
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
      try {
        const discovered = await this.options.discoverProviderModels(pid);
        const unique = [...new Set(discovered.map((m) => qualifyModel(pid, m)).filter(Boolean))];
        const defaultsSet = new Set(spec.defaultModels.map((m) => qualifyModel(pid, m).toLowerCase()));
        const isOnlyFallbackDefaults =
          unique.length === spec.defaultModels.length
          && unique.every((m) => defaultsSet.has(m.toLowerCase()));
        // If discovery fell back to built-in defaults while we have a richer cache, keep the cache on non-force
        if (isOnlyFallbackDefaults && prev && prev.models.length > unique.length && !force) {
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
        const prevSet = new Set((prev?.models ?? []).map((m) => m.toLowerCase()));
        const nextSet = new Set(unique.map((m) => m.toLowerCase()));
        let added = 0;
        let removed = 0;
        for (const m of nextSet) if (!prevSet.has(m)) added += 1;
        for (const m of prevSet) if (!nextSet.has(m)) removed += 1;
        totalAdded += added;
        totalRemoved += removed;
        const nowTs = this.now();
        const entry: ProviderModelsCacheFile = {
          version: 1,
          fetchedAt: nowTs,
          ttlMs: PROVIDER_MODELS_TTL_MS,
          models: unique,
        };
        this.providerCaches.set(pid, entry);
        const path = this.getProviderCachePath(pid);
        if (path) {
          try { atomicWriteJson(path, entry); } catch { /* non-fatal */ }
        }
        refreshedProviders += 1;
        this.lastReports.set(pid, {
          providerId: pid,
          count: unique.length,
          source: isOnlyFallbackDefaults ? 'builtin' : 'live',
          added,
          removed,
          listedAt: nowTs,
        });
      } catch (err) {
        this.lastReports.set(pid, {
          providerId: pid,
          count: prev?.models.length ?? spec.defaultModels.length,
          source: prev ? 'cache' : 'builtin',
          added: 0,
          removed: 0,
          ...(prev ? { listedAt: prev.fetchedAt } : {}),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const refreshLocalRuntimes = async (): Promise<void> => {
      if (targetFilter && !LOCAL_PROVIDERS.has(targetFilter)) return;
      try {
        const locals = await discoverLocalOpenAiRuntimes({
          env: this.options.env,
          timeoutMs: 1_200,
          ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        });
        for (const rt of locals) {
          if (!rt.reachable || rt.models.length === 0) continue;
          const pid = rt.id.toLowerCase();
          if (targetFilter && pid !== targetFilter) continue;
          const prev = this.loadProviderCacheFromDisk(pid);
          const unique = [...new Set(rt.models.map((m) => qualifyModel(pid, m)).filter(Boolean))];
          const prevSet = new Set((prev?.models ?? []).map((m) => m.toLowerCase()));
          const nextSet = new Set(unique.map((m) => m.toLowerCase()));
          let added = 0;
          let removed = 0;
          for (const m of nextSet) if (!prevSet.has(m)) added += 1;
          for (const m of prevSet) if (!nextSet.has(m)) removed += 1;
          totalAdded += added;
          totalRemoved += removed;
          const nowTs = this.now();
          const entry: ProviderModelsCacheFile = {
            version: 1,
            fetchedAt: nowTs,
            ttlMs: PROVIDER_MODELS_TTL_MS,
            models: unique,
          };
          this.providerCaches.set(pid, entry);
          const path = this.getProviderCachePath(pid);
          if (path) {
            try { atomicWriteJson(path, entry); } catch { /* non-fatal */ }
          }
          refreshedProviders += 1;
          this.lastReports.set(pid, {
            providerId: pid,
            count: unique.length,
            source: 'live',
            added,
            removed,
            listedAt: nowTs,
          });
        }
      } catch {
        // Local probe failures are non-fatal
      }
    };

    const [modelsDevStatus] = await Promise.all([
      includeModelsDev ? this.refreshModelsDev(force) : Promise.resolve<'cache'>('cache'),
      Promise.all(targets.map((spec) => refreshOneProvider(spec))),
      refreshLocalRuntimes(),
    ]);

    const snap = this.getSnapshot({ ...(targetFilter ? { providerId: targetFilter } : {}) });
    return {
      ...snap,
      refreshedProviders,
      added: totalAdded,
      removed: totalRemoved,
      modelsDevStatus,
    };
  }
}
