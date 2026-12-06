import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { fetchWithTimeout, instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { cancelResponseBody, readBoundedResponseJson } from '../utils/bounded-response.js';
import { readChatModelIds } from '../routing/model-limit-readings.js';
import { TTL_24H_MS, isTtlCacheStale } from './json-ttl-cache.js';
import { listingHttpError } from './live-model-discovery.js';

export const OPENROUTER_USER_MODELS_URL = 'https://openrouter.ai/api/v1/models/user';
export const OPENROUTER_PUBLIC_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export interface OpenRouterUserModelsOptions {
  readonly baseURL?: string | undefined;
  readonly cachePath?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly force?: boolean | undefined;
}

export interface OpenRouterUserModelsResult {
  readonly modelIds: readonly string[];
  readonly source: 'user-endpoint' | 'public-fallback' | 'cache';
}

interface CachedUserModels {
  readonly version: 2;
  readonly keyFingerprint: string;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly modelIds: readonly string[];
}

const OPENROUTER_CHAT_MODEL_SITE = 'providers.openrouter-user-models.chat-model';
const NON_CHAT_MODEL_TYPES: ReadonlySet<string> = new Set([
  'embedding',
  'reranking',
  'image',
  'video',
  'speech',
  'transcription',
  'decision',
  'realtime',
  'moderation',
  'audio',
]);
const NON_CHAT_MODEL_ID_RE = /(?:^|[/:_-])(?:text-embedding|embeddings?|rerank(?:er)?|moderation|tts|whisper|dall-e|imagen|stable-diffusion)(?:$|[/:_.-])/i;

function apiKeyFingerprint(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed ? createHash('sha256').update(trimmed).digest('hex') : 'anonymous';
}

function explicitOpenRouterChatCapability(item: Record<string, unknown>, id: string): boolean | undefined {
  const capabilities = item['capabilities'];
  if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
    const completionChat = (capabilities as Record<string, unknown>)['completion_chat'];
    if (typeof completionChat === 'boolean') return completionChat;
  }
  const type = item['type'];
  if (typeof type === 'string') {
    const lowerType = type.toLowerCase();
    if (lowerType === 'chat') return true;
    if (NON_CHAT_MODEL_TYPES.has(lowerType)) return false;
  }
  const architecture = item['architecture'];
  if (architecture && typeof architecture === 'object' && !Array.isArray(architecture)) {
    const arch = architecture as Record<string, unknown>;
    const outputModalities = arch['output_modalities'];
    if (Array.isArray(outputModalities) && outputModalities.length > 0) {
      const normalized = outputModalities.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase());
      if (normalized.length > 0 && !normalized.includes('text')) return false;
    }
    const modality = arch['modality'];
    if (typeof modality === 'string' && modality.includes('->')) {
      const outputSide = modality.slice(modality.indexOf('->') + 2).toLowerCase();
      if (outputSide.length > 0 && !outputSide.includes('text')) return false;
    }
  }
  if (NON_CHAT_MODEL_ID_RE.test(id)) return false;
  return undefined;
}

async function parseOpenRouterModelIds(body: unknown): Promise<string[]> {
  if (!body || typeof body !== 'object') return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const entries: Array<{ readonly id: string; readonly explicit: boolean | undefined }> = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record['id'] !== 'string') continue;
    const id = record['id'].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, explicit: explicitOpenRouterChatCapability(record, id) });
  }
  const unstated = entries.filter((entry) => entry.explicit === undefined).map((entry) => entry.id);
  const catalogChat = unstated.length > 0
    ? new Set(await readChatModelIds('openrouter', unstated, OPENROUTER_CHAT_MODEL_SITE))
    : new Set<string>();
  return entries
    .filter((entry) => entry.explicit ?? catalogChat.has(entry.id))
    .map((entry) => entry.id);
}

function readCache(cachePath: string | undefined, keyFingerprint: string): CachedUserModels | null {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as Partial<CachedUserModels>;
    if (
      parsed.version !== 2
      || parsed.keyFingerprint !== keyFingerprint
      || !Array.isArray(parsed.modelIds)
      || typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    return {
      version: 2,
      keyFingerprint,
      fetchedAt: parsed.fetchedAt,
      ttlMs: typeof parsed.ttlMs === 'number' ? parsed.ttlMs : TTL_24H_MS,
      modelIds: parsed.modelIds.filter((id): id is string => typeof id === 'string'),
    };
  } catch {
    return null;
  }
}

function writeCache(cachePath: string | undefined, modelIds: readonly string[], keyFingerprint: string): void {
  if (!cachePath) return;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeJsonFileAtomic(
      cachePath,
      { version: 2, keyFingerprint, fetchedAt: Date.now(), ttlMs: TTL_24H_MS, modelIds },
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal cache write error
  }
}

/**
 * Fetch the API-key-scoped chat model catalog from OpenRouter (`GET /api/v1/models/user`),
 * falling back cleanly to the public `/models` endpoint (e.g. proxies without `/models/user`)
 * or a matching per-key offline cache when not forced. Throws when both endpoints fail
 * and no matching offline cache can be served (never returns an empty list as live).
 */
export async function fetchOpenRouterUserModelIds(
  apiKey: string,
  options: OpenRouterUserModelsOptions = {},
): Promise<OpenRouterUserModelsResult> {
  const keyFingerprint = apiKeyFingerprint(apiKey);
  const cached = readCache(options.cachePath, keyFingerprint);
  if (!options.force && cached && cached.modelIds.length > 0 && !isTtlCacheStale(cached)) {
    return { modelIds: cached.modelIds, source: 'cache' };
  }

  const base = (options.baseURL ?? 'https://openrouter.ai/api/v1').replace(/(?<!\/)\/+$/, '');
  const doFetch = options.fetchImpl ?? instrumentedFetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`;
  let lastError: Error | undefined;

  // 1. Try key-scoped /models/user when an API key is available
  if (apiKey.trim()) {
    try {
      const res = await fetchWithTimeout(
        `${base}/models/user`,
        { headers, redirect: 'manual', ...(options.signal ? { signal: options.signal } : {}) },
        15_000,
        doFetch,
      );
      if (res.ok) {
        const ids = await parseOpenRouterModelIds(await readBoundedResponseJson(res, 16 * 1024 * 1024, 'OpenRouter /models/user'));
        if (ids.length > 0) {
          writeCache(options.cachePath, ids, keyFingerprint);
          return { modelIds: ids, source: 'user-endpoint' };
        }
        lastError = new Error('OpenRouter /models/user returned no chat models');
      } else {
        await cancelResponseBody(res);
        lastError = listingHttpError(
          `OpenRouter model listing (${base}/models/user) returned ${res.status} ${res.statusText}`,
          res.status,
        );
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  // 2. Fallback to public /models (proxy compatibility)
  try {
    const res = await fetchWithTimeout(
      `${base}/models`,
      { headers, redirect: 'manual', ...(options.signal ? { signal: options.signal } : {}) },
      15_000,
      doFetch,
    );
    if (res.ok) {
      const ids = await parseOpenRouterModelIds(await readBoundedResponseJson(res, 16 * 1024 * 1024, 'OpenRouter /models'));
      if (ids.length > 0) {
        writeCache(options.cachePath, ids, keyFingerprint);
        return { modelIds: ids, source: 'public-fallback' };
      }
      lastError = new Error('OpenRouter /models returned no chat models');
    } else {
      await cancelResponseBody(res);
      lastError = listingHttpError(
        `OpenRouter model listing (${base}/models) returned ${res.status} ${res.statusText}`,
        res.status,
      );
    }
  } catch (err) {
    lastError = err instanceof Error ? err : new Error(String(err));
  }

  if (!options.force && cached && cached.modelIds.length > 0) {
    return { modelIds: cached.modelIds, source: 'cache' };
  }
  throw lastError ?? new Error('OpenRouter live model discovery failed.');
}
