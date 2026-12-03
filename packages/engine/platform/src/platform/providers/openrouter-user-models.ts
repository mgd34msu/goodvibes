import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { fetchWithTimeout, instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { TTL_24H_MS, isTtlCacheStale } from './json-ttl-cache.js';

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
  readonly version: 1;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly modelIds: readonly string[];
}

function parseOpenRouterModelIds(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)['id'] === 'string') {
      const id = ((item as Record<string, unknown>)['id'] as string).trim();
      if (id) ids.push(id);
    }
  }
  return [...new Set(ids)];
}

function readCache(cachePath: string | undefined): CachedUserModels | null {
  if (!cachePath || !existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf-8')) as Partial<CachedUserModels>;
    if (parsed.version !== 1 || !Array.isArray(parsed.modelIds) || typeof parsed.fetchedAt !== 'number') return null;
    return {
      version: 1,
      fetchedAt: parsed.fetchedAt,
      ttlMs: typeof parsed.ttlMs === 'number' ? parsed.ttlMs : TTL_24H_MS,
      modelIds: parsed.modelIds.filter((id): id is string => typeof id === 'string'),
    };
  } catch {
    return null;
  }
}

function writeCache(cachePath: string | undefined, modelIds: readonly string[]): void {
  if (!cachePath) return;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeJsonFileAtomic(
      cachePath,
      { version: 1, fetchedAt: Date.now(), ttlMs: TTL_24H_MS, modelIds },
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal cache write error
  }
}

/**
 * Fetch the API-key-scoped model catalog from OpenRouter (`GET /api/v1/models/user`),
 * falling back cleanly to cached models (offline) or the public `/models` endpoint
 * (e.g. when routed through a proxy that does not implement `/models/user`).
 */
export async function fetchOpenRouterUserModelIds(
  apiKey: string,
  options: OpenRouterUserModelsOptions = {},
): Promise<OpenRouterUserModelsResult> {
  const cached = readCache(options.cachePath);
  if (!options.force && cached && !isTtlCacheStale(cached)) {
    return { modelIds: cached.modelIds, source: 'cache' };
  }

  const base = (options.baseURL ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? instrumentedFetch;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey.trim()) headers['Authorization'] = `Bearer ${apiKey.trim()}`;

  // 1. Try key-scoped /models/user when an API key is available
  if (apiKey.trim()) {
    try {
      const res = await fetchWithTimeout(
        `${base}/models/user`,
        { headers, ...(options.signal ? { signal: options.signal } : {}) },
        15_000,
        doFetch,
      );
      if (res.ok) {
        const ids = parseOpenRouterModelIds(await res.json());
        if (ids.length > 0) {
          writeCache(options.cachePath, ids);
          return { modelIds: ids, source: 'user-endpoint' };
        }
      }
    } catch {
      // Fall through to public /models or offline cache
    }
  }

  // 2. Fallback to public /models (proxy compatibility)
  try {
    const res = await fetchWithTimeout(
      `${base}/models`,
      { headers, ...(options.signal ? { signal: options.signal } : {}) },
      15_000,
      doFetch,
    );
    if (res.ok) {
      const ids = parseOpenRouterModelIds(await res.json());
      if (ids.length > 0) {
        writeCache(options.cachePath, ids);
        return { modelIds: ids, source: 'public-fallback' };
      }
    }
  } catch {
    // Fall through to stale cache
  }

  return { modelIds: cached?.modelIds ?? [], source: 'cache' };
}
