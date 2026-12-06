/**
 * cache.ts, daemon-owned exact + semantic cache for normalized web search
 * responses and public page evidence.
 *
 * Design:
 *   1. Exact lookup first (O(1) by normalized query + filter tuple) — 0ms, zero
 *      embedding cost.
 *   2. Semantic lookup second (cosine similarity >= threshold in the exact same
 *      `embeddingSpace`) — ONLY when a real non-deterministic neural embedding
 *      provider is active (never on the hashed fallback) and ONLY for non-live
 *      queries (`timeRange` not `day` or `week`).
 *   3. Tiered TTLs derived from `webSearch.cache.ttlSeconds` (default 3600s):
 *      - `day`:  capped at 600s (10m), exact-only
 *      - `week`: capped at 1800s (30m), exact-only
 *      - general (`any` / `month` / `year`): full `ttlSeconds` (1h), exact + semantic
 *      - public evidence pages: `evidenceTtlSeconds` (default 6h)
 *   4. Bounded SQLite storage (lazy `bun:sqlite` so Node ESM loaders remain safe)
 *      plus a small in-memory hot map, implementing `RegisteredCache` so the
 *      daemon's `MemoryGovernor` can observe and trim/flush it under RAM pressure.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { Database } from 'bun:sqlite';
import type { RegisteredCache, CacheTrimLevel } from '../runtime/memory/cache-registry.js';
import type { MemoryEmbeddingProviderRegistry } from '../state/memory-embeddings.js';
import { embeddingSpaceOf } from '../state/embedding-space.js';
import { MEMORY_VECTOR_DIMS } from '../state/embedding-dims.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { WebSearchRequest, WebSearchResponse, WebSearchTimeRange } from './types.js';

export const DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS = 3600;
export const DEFAULT_WEB_SEARCH_EVIDENCE_TTL_SECONDS = 21600;
export const DEFAULT_WEB_SEARCH_SEMANTIC_THRESHOLD = 0.92;
export const DAY_RANGE_MAX_TTL_SECONDS = 600;
export const WEEK_RANGE_MAX_TTL_SECONDS = 1800;
export const MAX_SEARCH_CACHE_ENTRIES = 1000;
const HOT_CACHE_MAX_ENTRIES = 128;
const FLOOR_TRIM_ENTRIES = 200;
const SCHEMA_VERSION = 1;

export interface WebSearchCachePolicy {
  readonly enabled: boolean;
  readonly ttlSeconds: number;
  readonly evidenceTtlSeconds: number;
  readonly semanticEnabled: boolean;
  readonly semanticThreshold: number;
  readonly shareWithPeers: boolean;
}

export const DEFAULT_WEB_SEARCH_CACHE_POLICY: WebSearchCachePolicy = Object.freeze({
  enabled: true,
  ttlSeconds: DEFAULT_WEB_SEARCH_CACHE_TTL_SECONDS,
  evidenceTtlSeconds: DEFAULT_WEB_SEARCH_EVIDENCE_TTL_SECONDS,
  semanticEnabled: true,
  semanticThreshold: DEFAULT_WEB_SEARCH_SEMANTIC_THRESHOLD,
  shareWithPeers: true,
});

export interface EmbeddedQueryVector {
  readonly embeddingSpace: string;
  readonly vector: Float32Array;
}

export interface WebSearchCacheEmbedder {
  embedQuery(text: string, signal?: AbortSignal): Promise<EmbeddedQueryVector | null>;
}

export interface WebSearchCacheHit {
  readonly response: WebSearchResponse;
  readonly match: 'exact' | 'semantic';
  readonly source: 'local' | 'peer';
  readonly cachedAt: number;
  readonly ageSeconds: number;
  readonly similarity?: number | undefined;
  readonly matchedQuery?: string | undefined;
  readonly peerNodeId?: string | undefined;
}

export interface WebSearchCacheStats {
  readonly entries: number;
  readonly hotEntries: number;
  readonly exactHits: number;
  readonly semanticHits: number;
  readonly peerHits: number;
  readonly misses: number;
  readonly writes: number;
}

export interface WebSearchCacheOptions {
  /** SQLite file path, or `:memory:` for an in-memory database. */
  readonly dbPath?: string | undefined;
  /** Optional neural embedding adapter for semantic cache matching. */
  readonly embedder?: WebSearchCacheEmbedder | undefined;
  /** Clock override for deterministic unit tests. */
  readonly now?: (() => number) | undefined;
  /** Max retained SQLite entries before LRU eviction (default 1000). */
  readonly maxEntries?: number | undefined;
}

interface StoredSearchRow {
  readonly cache_key: string;
  readonly normalized_query: string;
  readonly filter_key: string;
  readonly provider_id: string;
  readonly requested_max_results: number;
  readonly response_json: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly last_hit_at: number;
  readonly hit_count: number;
  readonly source: string;
  readonly peer_node_id: string | null;
  readonly embedding_space: string | null;
  readonly embedding_blob: Uint8Array | null;
}

interface HotCacheRecord {
  readonly normalizedQuery: string;
  readonly filterKey: string;
  readonly requestedMaxResults: number;
  readonly response: WebSearchResponse;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly source: 'local' | 'peer';
  readonly peerNodeId?: string | undefined;
}

let bunDatabaseCtor: typeof import('bun:sqlite').Database | null = null;
function openBunSqlite(path: string): Database {
  if (!bunDatabaseCtor) {
    bunDatabaseCtor = (createRequire(import.meta.url)('bun:sqlite') as typeof import('bun:sqlite')).Database;
  }
  return new bunDatabaseCtor(path, { create: true });
}

/** Normalize a search query so trivial casing, spacing, and trailing punctuation map to the same exact key. */
export function normalizeSearchQuery(query: string): string {
  const collapsed = query
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  let end = collapsed.length;
  while (end > 0) {
    const ch = collapsed[end - 1];
    if (ch !== '?' && ch !== '!' && ch !== '.') break;
    end -= 1;
  }
  return collapsed.slice(0, end).trim();
}

/** Build the canonical filter tuple that governs whether a cached search can satisfy another request. */
export function buildSearchFilterKey(request: Pick<WebSearchRequest, 'providerId' | 'region' | 'safeSearch' | 'timeRange' | 'includeInstantAnswer'>): string {
  const provider = (request.providerId ?? '').trim().toLowerCase();
  const region = (request.region ?? '').trim().toLowerCase();
  const safeSearch = request.safeSearch ?? 'moderate';
  const timeRange: WebSearchTimeRange = request.timeRange ?? 'any';
  const instant = request.includeInstantAnswer === true ? '1' : '0';
  return JSON.stringify({ provider, region, safeSearch, timeRange, instant });
}

/** Deterministic exact-match key for a normalized search query and filter tuple. */
export function buildSearchCacheKey(normalizedQuery: string, filterKey: string): string {
  return createHash('sha256').update(`${normalizedQuery}\0${filterKey}`, 'utf8').digest('hex');
}

/** Derive effective TTL and semantic eligibility for a search request based on its timeRange. */
export function effectiveSearchCacheWindow(
  request: Pick<WebSearchRequest, 'timeRange'>,
  policy: Pick<WebSearchCachePolicy, 'ttlSeconds' | 'semanticEnabled'>,
): { readonly ttlSeconds: number; readonly allowSemantic: boolean } {
  const base = Math.max(0, Math.floor(policy.ttlSeconds));
  if (base === 0) return { ttlSeconds: 0, allowSemantic: false };
  const range = request.timeRange ?? 'any';
  if (range === 'day') {
    return { ttlSeconds: Math.min(base, DAY_RANGE_MAX_TTL_SECONDS), allowSemantic: false };
  }
  if (range === 'week') {
    return { ttlSeconds: Math.min(base, WEEK_RANGE_MAX_TTL_SECONDS), allowSemantic: false };
  }
  return { ttlSeconds: base, allowSemantic: policy.semanticEnabled };
}

/** Normalize a numeric vector to unit length as Float32Array; returns null for empty/zero vectors. */
export function normalizeVector(values: Float32Array | readonly number[]): Float32Array | null {
  if (values.length === 0) return null;
  const out = new Float32Array(values.length);
  let normSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? 0;
    if (!Number.isFinite(v)) return null;
    out[i] = v;
    normSq += v * v;
  }
  if (normSq <= 0) return null;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < out.length; i++) out[i] = out[i]! * inv;
  return out;
}

/** Cosine similarity between two unit-normalized vectors of matching length. */
export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return -1;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}

function encodeVectorBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

function decodeVectorBlob(blob: Uint8Array | null): Float32Array | null {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  const aligned = new Uint8Array(blob.byteLength);
  aligned.set(blob);
  return new Float32Array(aligned.buffer);
}

/**
 * Wrap the platform's shared `MemoryEmbeddingProviderRegistry` for semantic search
 * caching. Strictly refuses deterministic/hashed fallback providers so fuzzy
 * matching only activates when a real neural embedder is configured.
 */
export function createRegistrySearchEmbedder(registry: MemoryEmbeddingProviderRegistry): WebSearchCacheEmbedder {
  return {
    async embedQuery(text: string, signal?: AbortSignal): Promise<EmbeddedQueryVector | null> {
      try {
        const provider = registry.getDefaultProviderOrNull();
        if (!provider || provider.deterministic === true || typeof provider.embed !== 'function') {
          return null;
        }
        const dimensions = provider.dimensions || MEMORY_VECTOR_DIMS;
        const result = await provider.embed({
          text,
          dimensions,
          usage: 'query',
          ...(signal ? { signal } : {}),
        });
        const vector = normalizeVector(result.vector);
        if (!vector) return null;
        const space = embeddingSpaceOf({
          id: provider.id,
          model: result.modelId ?? provider.model?.() ?? provider.id,
          dimensions: vector.length,
        }).id;
        return { embeddingSpace: space, vector };
      } catch (err: unknown) {
        logger.debug('Web search semantic cache embedding skipped', { error: summarizeError(err) });
        return null;
      }
    },
  };
}

/**
 * Persistent SQLite + in-memory hot cache for normalized web search responses.
 * Implements `RegisteredCache` so `MemoryGovernor` can inspect and trim it.
 */
export class WebSearchCache implements RegisteredCache {
  readonly name = 'web search exact + semantic cache';

  private db: Database | null = null;
  private readonly hot = new Map<string, HotCacheRecord>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly embedder: WebSearchCacheEmbedder | undefined;
  private exactHits = 0;
  private semanticHits = 0;
  private peerHits = 0;
  private misses = 0;
  private writes = 0;
  private closed = false;

  constructor(options: WebSearchCacheOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxEntries = Math.max(16, Math.floor(options.maxEntries ?? MAX_SEARCH_CACHE_ENTRIES));
    this.embedder = options.embedder;
    this.initDb(options.dbPath ?? ':memory:');
  }

  private initDb(dbPath: string): void {
    try {
      if (dbPath !== ':memory:') {
        mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
        if (!existsSync(dbPath)) {
          closeSync(openSync(dbPath, 'a', 0o600));
        }
      }
      const db = openBunSqlite(dbPath);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
      const versionRow = db.query('PRAGMA user_version').get() as { user_version?: number } | null;
      const version = versionRow?.user_version ?? 0;
      if (version !== SCHEMA_VERSION) {
        db.exec('DROP TABLE IF EXISTS search_cache;');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS search_cache (
          cache_key TEXT PRIMARY KEY,
          normalized_query TEXT NOT NULL,
          filter_key TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          requested_max_results INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          last_hit_at INTEGER NOT NULL,
          hit_count INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'local',
          peer_node_id TEXT,
          embedding_space TEXT,
          embedding_blob BLOB
        );
        CREATE INDEX IF NOT EXISTS idx_search_cache_filter_exp
          ON search_cache (filter_key, expires_at);
        CREATE INDEX IF NOT EXISTS idx_search_cache_space_filter
          ON search_cache (embedding_space, filter_key, expires_at);
        CREATE INDEX IF NOT EXISTS idx_search_cache_lru
          ON search_cache (last_hit_at);
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
      this.db = db;
    } catch (err: unknown) {
      logger.warn('WebSearchCache failed to initialize SQLite; falling back to in-memory hot cache only', {
        error: summarizeError(err),
      });
      this.db = null;
    }
  }

  /** Embed a normalized query using the configured neural embedder (or null if none active). */
  async embedQuery(normalizedQuery: string, signal?: AbortSignal): Promise<EmbeddedQueryVector | null> {
    if (!this.embedder || !normalizedQuery) return null;
    return this.embedder.embedQuery(normalizedQuery, signal);
  }

  /** Look up an exact or semantic match for a search request. */
  async lookup(
    request: WebSearchRequest,
    policy: WebSearchCachePolicy,
    options: { readonly precomputedVector?: EmbeddedQueryVector | null | undefined; readonly signal?: AbortSignal | undefined } = {},
  ): Promise<{ readonly hit: WebSearchCacheHit | null; readonly vector: EmbeddedQueryVector | null }> {
    if (this.closed || !policy.enabled) return { hit: null, vector: null };
    const { ttlSeconds, allowSemantic } = effectiveSearchCacheWindow(request, policy);
    if (ttlSeconds <= 0) return { hit: null, vector: null };

    const normalizedQuery = normalizeSearchQuery(request.query);
    if (!normalizedQuery) return { hit: null, vector: null };
    const filterKey = buildSearchFilterKey(request);
    const cacheKey = buildSearchCacheKey(normalizedQuery, filterKey);
    const requestedMax = request.maxResults ?? 10;
    const nowMs = this.now();

    // Tier 1a: Hot in-memory exact match
    const hotHit = this.hot.get(cacheKey);
    if (hotHit && this.isRowUsable(hotHit.createdAt, hotHit.expiresAt, hotHit.requestedMaxResults, requestedMax, ttlSeconds, nowMs)) {
      this.exactHits += 1;
      const ageSeconds = Math.max(0, Math.floor((nowMs - hotHit.createdAt) / 1000));
      return {
        hit: {
          response: this.sliceResponse(hotHit.response, requestedMax),
          match: 'exact',
          source: hotHit.source,
          cachedAt: hotHit.createdAt,
          ageSeconds,
          ...(hotHit.peerNodeId ? { peerNodeId: hotHit.peerNodeId } : {}),
        },
        vector: options.precomputedVector ?? null,
      };
    }

    // Tier 1b: SQLite exact match
    if (this.db) {
      try {
        const row = this.db.query(
          'SELECT * FROM search_cache WHERE cache_key = ?1 LIMIT 1',
        ).get(cacheKey) as StoredSearchRow | null;
        if (row && this.isRowUsable(row.created_at, row.expires_at, row.requested_max_results, requestedMax, ttlSeconds, nowMs)) {
          const parsed = this.parseResponse(row.response_json);
          if (parsed) {
            this.touchRow(row.cache_key, nowMs);
            const source: 'local' | 'peer' = row.source === 'peer' ? 'peer' : 'local';
            this.putHot(cacheKey, {
              normalizedQuery: row.normalized_query,
              filterKey: row.filter_key,
              requestedMaxResults: row.requested_max_results,
              response: parsed,
              createdAt: row.created_at,
              expiresAt: row.expires_at,
              source,
              ...(row.peer_node_id ? { peerNodeId: row.peer_node_id } : {}),
            });
            this.exactHits += 1;
            const ageSeconds = Math.max(0, Math.floor((nowMs - row.created_at) / 1000));
            return {
              hit: {
                response: this.sliceResponse(parsed, requestedMax),
                match: 'exact',
                source,
                cachedAt: row.created_at,
                ageSeconds,
                ...(row.peer_node_id ? { peerNodeId: row.peer_node_id } : {}),
              },
              vector: options.precomputedVector ?? null,
            };
          }
        }
      } catch (err: unknown) {
        logger.debug('WebSearchCache exact SQLite lookup failed', { error: summarizeError(err) });
      }
    }

    // Tier 2: Semantic lookup (same embeddingSpace + same filterKey + similarity >= threshold)
    let queryVector: EmbeddedQueryVector | null = options.precomputedVector ?? null;
    if (allowSemantic && this.db) {
      if (!queryVector && this.embedder) {
        queryVector = await this.embedder.embedQuery(normalizedQuery, options.signal);
      }
      if (queryVector) {
        const threshold = Math.max(0.5, Math.min(0.999, policy.semanticThreshold));
        const semanticHit = this.lookupSemantic(filterKey, queryVector, requestedMax, ttlSeconds, threshold, nowMs);
        if (semanticHit) {
          this.semanticHits += 1;
          return { hit: semanticHit, vector: queryVector };
        }
      }
    }

    this.misses += 1;
    return { hit: null, vector: queryVector };
  }

  /**
   * Synchronous exact/vector lookup used by the cluster peer tenant so peer replies
   * stay sub-millisecond and never block on external embedding APIs.
   */
  lookupForPeer(params: {
    readonly normalizedQuery: string;
    readonly filterKey: string;
    readonly requestedMaxResults: number;
    readonly maxAgeSeconds: number;
    readonly allowSemantic: boolean;
    readonly semanticThreshold: number;
    readonly embeddingSpace?: string | undefined;
    readonly queryVector?: Float32Array | undefined;
  }): WebSearchCacheHit | null {
    if (this.closed || params.maxAgeSeconds <= 0) return null;
    const nowMs = this.now();
    const cacheKey = buildSearchCacheKey(params.normalizedQuery, params.filterKey);

    const hotHit = this.hot.get(cacheKey);
    if (hotHit && hotHit.source === 'local' && this.isRowUsable(hotHit.createdAt, hotHit.expiresAt, hotHit.requestedMaxResults, params.requestedMaxResults, params.maxAgeSeconds, nowMs)) {
      return {
        response: this.sliceResponse(hotHit.response, params.requestedMaxResults),
        match: 'exact',
        source: 'local',
        cachedAt: hotHit.createdAt,
        ageSeconds: Math.max(0, Math.floor((nowMs - hotHit.createdAt) / 1000)),
      };
    }

    if (!this.db) return null;
    try {
      const row = this.db.query(
        'SELECT * FROM search_cache WHERE cache_key = ?1 AND source = \'local\' LIMIT 1',
      ).get(cacheKey) as StoredSearchRow | null;
      if (row && this.isRowUsable(row.created_at, row.expires_at, row.requested_max_results, params.requestedMaxResults, params.maxAgeSeconds, nowMs)) {
        const parsed = this.parseResponse(row.response_json);
        if (parsed) {
          this.touchRow(row.cache_key, nowMs);
          return {
            response: this.sliceResponse(parsed, params.requestedMaxResults),
            match: 'exact',
            source: 'local',
            cachedAt: row.created_at,
            ageSeconds: Math.max(0, Math.floor((nowMs - row.created_at) / 1000)),
          };
        }
      }

      if (params.allowSemantic && params.embeddingSpace && params.queryVector) {
        return this.lookupSemantic(
          params.filterKey,
          { embeddingSpace: params.embeddingSpace, vector: params.queryVector },
          params.requestedMaxResults,
          params.maxAgeSeconds,
          params.semanticThreshold,
          nowMs,
          true,
        );
      }
    } catch {
      return null;
    }
    return null;
  }

  /** Store a normalized public search response in local cache (exact + optional embedding). */
  store(
    request: WebSearchRequest,
    response: WebSearchResponse,
    policy: WebSearchCachePolicy,
    options: {
      readonly vector?: EmbeddedQueryVector | null | undefined;
      readonly source?: 'local' | 'peer' | undefined;
      readonly peerNodeId?: string | undefined;
      readonly cachedAt?: number | undefined;
    } = {},
  ): void {
    if (this.closed || !policy.enabled) return;
    if (response.results.length === 0 && !response.instantAnswer) return;
    const { ttlSeconds } = effectiveSearchCacheWindow(request, policy);
    if (ttlSeconds <= 0) return;

    const normalizedQuery = normalizeSearchQuery(request.query);
    if (!normalizedQuery) return;
    const filterKey = buildSearchFilterKey(request);
    const cacheKey = buildSearchCacheKey(normalizedQuery, filterKey);
    const nowMs = this.now();
    const createdAt = options.cachedAt !== undefined && options.cachedAt <= nowMs ? options.cachedAt : nowMs;
    const expiresAt = createdAt + ttlSeconds * 1000;
    if (expiresAt <= nowMs) return;

    const requestedMax = Math.max(request.maxResults ?? 10, response.results.length);
    const source = options.source ?? 'local';
    if (source === 'peer') this.peerHits += 1;

    this.putHot(cacheKey, {
      normalizedQuery,
      filterKey,
      requestedMaxResults: requestedMax,
      response,
      createdAt,
      expiresAt,
      source,
      ...(options.peerNodeId ? { peerNodeId: options.peerNodeId } : {}),
    });

    if (!this.db) return;
    try {
      const vec = options.vector ?? null;
      const blob = vec ? encodeVectorBlob(vec.vector) : null;
      this.db.query(`
        INSERT INTO search_cache (
          cache_key, normalized_query, filter_key, provider_id, requested_max_results,
          response_json, created_at, expires_at, last_hit_at, hit_count, source, peer_node_id,
          embedding_space, embedding_blob
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11, ?12, ?13)
        ON CONFLICT(cache_key) DO UPDATE SET
          provider_id = excluded.provider_id,
          requested_max_results = excluded.requested_max_results,
          response_json = excluded.response_json,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at,
          last_hit_at = excluded.last_hit_at,
          source = excluded.source,
          peer_node_id = excluded.peer_node_id,
          embedding_space = COALESCE(excluded.embedding_space, search_cache.embedding_space),
          embedding_blob = COALESCE(excluded.embedding_blob, search_cache.embedding_blob)
      `).run(
        cacheKey,
        normalizedQuery,
        filterKey,
        response.providerId,
        requestedMax,
        JSON.stringify(response),
        createdAt,
        expiresAt,
        nowMs,
        source,
        options.peerNodeId ?? null,
        vec?.embeddingSpace ?? null,
        blob,
      );
      this.writes += 1;
      if (this.writes % 25 === 0) {
        this.pruneExpiredAndOverflow(nowMs);
      }
    } catch (err: unknown) {
      logger.debug('WebSearchCache write failed', { error: summarizeError(err) });
    }
  }

  /** Attach an embedding vector asynchronously to an existing row (fire-and-forget post-search). */
  attachEmbedding(request: WebSearchRequest, vector: EmbeddedQueryVector): void {
    if (this.closed || !this.db) return;
    const normalizedQuery = normalizeSearchQuery(request.query);
    if (!normalizedQuery) return;
    const cacheKey = buildSearchCacheKey(normalizedQuery, buildSearchFilterKey(request));
    try {
      this.db.query(
        'UPDATE search_cache SET embedding_space = ?1, embedding_blob = ?2 WHERE cache_key = ?3',
      ).run(vector.embeddingSpace, encodeVectorBlob(vector.vector), cacheKey);
    } catch {
      // Best-effort enrichment.
    }
  }

  private lookupSemantic(
    filterKey: string,
    queryVector: EmbeddedQueryVector,
    requestedMax: number,
    ttlSeconds: number,
    threshold: number,
    nowMs: number,
    localOnly = false,
  ): WebSearchCacheHit | null {
    if (!this.db) return null;
    const sql = localOnly
      ? 'SELECT * FROM search_cache WHERE embedding_space = ?1 AND filter_key = ?2 AND expires_at > ?3 AND source = \'local\' AND embedding_blob IS NOT NULL ORDER BY last_hit_at DESC LIMIT 250'
      : 'SELECT * FROM search_cache WHERE embedding_space = ?1 AND filter_key = ?2 AND expires_at > ?3 AND embedding_blob IS NOT NULL ORDER BY last_hit_at DESC LIMIT 250';
    const rows = this.db.query(sql).all(queryVector.embeddingSpace, filterKey, nowMs) as StoredSearchRow[];

    let bestRow: StoredSearchRow | null = null;
    let bestSim = threshold;
    for (const row of rows) {
      if (!this.isRowUsable(row.created_at, row.expires_at, row.requested_max_results, requestedMax, ttlSeconds, nowMs)) {
        continue;
      }
      const vec = decodeVectorBlob(row.embedding_blob);
      if (!vec || vec.length !== queryVector.vector.length) continue;
      const sim = cosineSimilarityNormalized(queryVector.vector, vec);
      if (sim >= bestSim) {
        bestSim = sim;
        bestRow = row;
      }
    }
    if (!bestRow) return null;
    const parsed = this.parseResponse(bestRow.response_json);
    if (!parsed) return null;
    this.touchRow(bestRow.cache_key, nowMs);
    const source: 'local' | 'peer' = bestRow.source === 'peer' ? 'peer' : 'local';
    return {
      response: this.sliceResponse(parsed, requestedMax),
      match: 'semantic',
      source,
      cachedAt: bestRow.created_at,
      ageSeconds: Math.max(0, Math.floor((nowMs - bestRow.created_at) / 1000)),
      similarity: Math.round(bestSim * 10_000) / 10_000,
      matchedQuery: bestRow.normalized_query,
      ...(bestRow.peer_node_id ? { peerNodeId: bestRow.peer_node_id } : {}),
    };
  }

  private isRowUsable(
    createdAt: number,
    expiresAt: number,
    storedMax: number,
    requestedMax: number,
    ttlSeconds: number,
    nowMs: number,
  ): boolean {
    if (nowMs >= expiresAt) return false;
    if (nowMs - createdAt > ttlSeconds * 1000) return false;
    if (storedMax < requestedMax) return false;
    return true;
  }

  private sliceResponse(response: WebSearchResponse, maxResults: number): WebSearchResponse {
    if (response.results.length <= maxResults) return response;
    return {
      ...response,
      results: response.results.slice(0, maxResults),
    };
  }

  private parseResponse(json: string): WebSearchResponse | null {
    try {
      const parsed: unknown = JSON.parse(json);
      if (typeof parsed !== 'object' || parsed === null) return null;
      const rec = parsed as Record<string, unknown>;
      if (typeof rec['providerId'] !== 'string' || !Array.isArray(rec['results'])) return null;
      return parsed as WebSearchResponse;
    } catch {
      return null;
    }
  }

  private touchRow(cacheKey: string, nowMs: number): void {
    try {
      this.db?.query('UPDATE search_cache SET last_hit_at = ?1, hit_count = hit_count + 1 WHERE cache_key = ?2').run(nowMs, cacheKey);
    } catch {
      // Non-fatal LRU touch failure.
    }
  }

  private putHot(cacheKey: string, record: HotCacheRecord): void {
    this.hot.delete(cacheKey);
    this.hot.set(cacheKey, record);
    while (this.hot.size > HOT_CACHE_MAX_ENTRIES) {
      const oldest = this.hot.keys().next().value;
      if (oldest === undefined) break;
      this.hot.delete(oldest);
    }
  }

  private pruneExpiredAndOverflow(nowMs: number): void {
    if (!this.db) return;
    try {
      this.db.query('DELETE FROM search_cache WHERE expires_at <= ?1').run(nowMs);
      const countRow = this.db.query('SELECT COUNT(*) as n FROM search_cache').get() as { n?: number } | null;
      const count = countRow?.n ?? 0;
      if (count > this.maxEntries) {
        const drop = count - this.maxEntries;
        this.db.query(`
          DELETE FROM search_cache
          WHERE cache_key IN (
            SELECT cache_key FROM search_cache ORDER BY last_hit_at ASC LIMIT ?1
          )
        `).run(drop);
      }
    } catch {
      // Best-effort prune.
    }
  }

  // ── RegisteredCache / MemoryGovernor interface ─────────────────────────────

  entryCount(): number {
    if (this.closed) return 0;
    if (!this.db) return this.hot.size;
    try {
      const row = this.db.query('SELECT COUNT(*) as n FROM search_cache').get() as { n?: number } | null;
      return row?.n ?? this.hot.size;
    } catch {
      return this.hot.size;
    }
  }

  estimateBytes(): number {
    if (this.closed) return 0;
    let bytes = this.hot.size * 4096;
    if (this.db) {
      try {
        const row = this.db.query(
          'SELECT COALESCE(SUM(LENGTH(response_json) + COALESCE(LENGTH(embedding_blob), 0)), 0) as b FROM search_cache',
        ).get() as { b?: number } | null;
        bytes = Math.max(bytes, row?.b ?? 0);
      } catch {
        // Keep hot estimate.
      }
    }
    return bytes;
  }

  trim(level: CacheTrimLevel): void {
    if (this.closed) return;
    const nowMs = this.now();
    this.hot.clear();
    if (!this.db) return;
    try {
      this.db.query('DELETE FROM search_cache WHERE expires_at <= ?1').run(nowMs);
      if (level === 'flush') {
        this.db.exec('DELETE FROM search_cache; PRAGMA shrink_memory;');
      } else {
        const countRow = this.db.query('SELECT COUNT(*) as n FROM search_cache').get() as { n?: number } | null;
        const count = countRow?.n ?? 0;
        if (count > FLOOR_TRIM_ENTRIES) {
          this.db.query(`
            DELETE FROM search_cache
            WHERE cache_key IN (
              SELECT cache_key FROM search_cache ORDER BY last_hit_at ASC LIMIT ?1
            )
          `).run(count - FLOOR_TRIM_ENTRIES);
        }
        this.db.exec('PRAGMA shrink_memory;');
      }
    } catch {
      // Best-effort governor trim.
    }
  }

  stats(): WebSearchCacheStats {
    return {
      entries: this.entryCount(),
      hotEntries: this.hot.size,
      exactHits: this.exactHits,
      semanticHits: this.semanticHits,
      peerHits: this.peerHits,
      misses: this.misses,
      writes: this.writes,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.hot.clear();
    try {
      this.db?.close();
    } catch {
      // Ignore close error.
    }
    this.db = null;
  }
}
