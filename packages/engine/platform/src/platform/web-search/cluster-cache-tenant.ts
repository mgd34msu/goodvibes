/**
 * cluster-cache-tenant.ts, pull-through web search cache sharing across
 * connected LAN cluster daemons over the existing signed `GroupTenantHost`.
 *
 * Security & privacy boundaries:
 *   - Runs exclusively over the cluster group's authenticated, Ed25519 + HMAC-SHA256
 *     signed channel (group-tenants.ts); outside an active group nothing is sent.
 *   - Only shares public, unauthenticated normalized web-search results (never
 *     authenticated fetches, private hosts, or local files).
 *   - Every peer answer is strictly validated field-by-field before acceptance,
 *     bounded well below the 32 KiB cluster UDP envelope cap, and the consuming
 *     daemon ALWAYS records the results in its own untrusted-content ledger.
 *   - Bounded wait (`PEER_CACHE_WAIT_MS = 250`): a miss or quiet LAN adds at
 *     most 250 ms before falling through to the local provider chain.
 */

import type { GroupTenantHost } from '../cluster/group-tenants.js';
import type { WebSearchCache, WebSearchCacheHit, WebSearchCachePolicy, EmbeddedQueryVector } from './cache.js';
import { buildSearchFilterKey, effectiveSearchCacheWindow, normalizeSearchQuery, normalizeVector } from './cache.js';
import type { WebSearchInstantAnswer, WebSearchRequest, WebSearchResponse, WebSearchResult } from './types.js';

export const WEB_SEARCH_CACHE_MESSAGE_TYPES = ['WEB_SEARCH_CACHE_ASK', 'WEB_SEARCH_CACHE_HIT'] as const;

/** Fast LAN pull-through budget before falling through to external search providers. */
export const PEER_CACHE_WAIT_MS = 250;

/** Max serialized response payload bytes kept well under the 32 KiB UDP envelope limit. */
const MAX_PEER_RESPONSE_BYTES = 20_000;
const MAX_PEER_RESULTS = 25;
const MAX_QUERY_CHARS = 512;
const MAX_VECTOR_DIMS = 1536;

export interface WebSearchPeerLookup {
  lookupPeer(
    request: WebSearchRequest,
    policy: WebSearchCachePolicy,
    vector: EmbeddedQueryVector | null,
    signal?: AbortSignal,
  ): Promise<WebSearchCacheHit | null>;
}

export interface WebSearchClusterCacheTenantOptions {
  /** Whether peer cache sharing is currently enabled (`webSearch.cache.shareWithPeers`). */
  readonly isSharingEnabled?: (() => boolean) | undefined;
  /** Override LAN lookup wait budget in milliseconds (default 250). */
  readonly waitMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

function safeText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function isPublicHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function encodeVectorBase64(vec: Float32Array): string | undefined {
  if (vec.length === 0 || vec.length > MAX_VECTOR_DIMS) return undefined;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64');
}

function decodeVectorBase64(raw: unknown): Float32Array | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_VECTOR_DIMS * 6) return undefined;
  try {
    const buf = Buffer.from(raw, 'base64');
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0 || buf.byteLength / 4 > MAX_VECTOR_DIMS) return undefined;
    const aligned = new Uint8Array(buf.byteLength);
    aligned.set(buf);
    return normalizeVector(new Float32Array(aligned.buffer)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Compact a normalized search response (no raw page evidence bodies) so it fits in one signed cluster datagram. */
function compactResponseForWire(response: WebSearchResponse): WebSearchResponse | null {
  const results: WebSearchResult[] = [];
  for (const item of response.results.slice(0, MAX_PEER_RESULTS)) {
    if (!isPublicHttpUrl(item.url)) continue;
    results.push({
      rank: item.rank,
      url: item.url.slice(0, 1024),
      ...(item.title ? { title: item.title.slice(0, 240) } : {}),
      ...(item.snippet ? { snippet: item.snippet.slice(0, 500) } : {}),
      ...(item.displayUrl ? { displayUrl: item.displayUrl.slice(0, 240) } : {}),
      ...(item.domain ? { domain: item.domain.slice(0, 160) } : {}),
      type: item.type,
      providerId: item.providerId.slice(0, 64),
      metadata: {},
    });
  }
  const base: WebSearchResponse = {
    providerId: response.providerId.slice(0, 64),
    providerLabel: response.providerLabel.slice(0, 120),
    query: response.query.slice(0, MAX_QUERY_CHARS),
    verbosity: 'snippets',
    results,
    ...(response.instantAnswer ? {
      instantAnswer: {
        ...(response.instantAnswer.heading ? { heading: response.instantAnswer.heading.slice(0, 200) } : {}),
        ...(response.instantAnswer.answer ? { answer: response.instantAnswer.answer.slice(0, 800) } : {}),
        ...(response.instantAnswer.abstract ? { abstract: response.instantAnswer.abstract.slice(0, 800) } : {}),
        ...(response.instantAnswer.source ? { source: response.instantAnswer.source.slice(0, 160) } : {}),
        ...(response.instantAnswer.url && isPublicHttpUrl(response.instantAnswer.url) ? { url: response.instantAnswer.url.slice(0, 1024) } : {}),
        type: response.instantAnswer.type.slice(0, 64),
        related: [],
        metadata: {},
      },
    } : {}),
    metadata: {},
  };

  if (Buffer.byteLength(JSON.stringify(base), 'utf8') <= MAX_PEER_RESPONSE_BYTES) {
    return base;
  }

  // Trim results until the wire payload fits safely under the UDP envelope limit.
  const trimmed = [...base.results];
  while (trimmed.length > 0) {
    trimmed.pop();
    const candidate: WebSearchResponse = { ...base, results: trimmed };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_PEER_RESPONSE_BYTES) {
      return candidate;
    }
  }
  return null;
}

/** Validate a peer-supplied response field by field; malformed payloads are dropped. */
function parsePeerResponse(raw: unknown): WebSearchResponse | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const providerId = safeText(obj['providerId'], 64);
  const providerLabel = safeText(obj['providerLabel'], 120);
  const query = safeText(obj['query'], MAX_QUERY_CHARS);
  if (!providerId || !query || !Array.isArray(obj['results'])) return null;

  const results: WebSearchResult[] = [];
  for (const entry of obj['results'].slice(0, MAX_PEER_RESULTS)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    const url = safeText(r['url'], 1024);
    if (!isPublicHttpUrl(url)) continue;
    const rank = typeof r['rank'] === 'number' && Number.isFinite(r['rank']) ? Math.max(1, Math.floor(r['rank'])) : results.length + 1;
    const title = safeText(r['title'], 240);
    const snippet = safeText(r['snippet'], 500);
    const displayUrl = safeText(r['displayUrl'], 240);
    const domain = safeText(r['domain'], 160);
    const rProvider = safeText(r['providerId'], 64) || providerId;
    const type = r['type'] === 'instant_answer' || r['type'] === 'related_topic' ? r['type'] : 'organic';
    results.push({
      rank,
      url,
      ...(title ? { title } : {}),
      ...(snippet ? { snippet } : {}),
      ...(displayUrl ? { displayUrl } : {}),
      ...(domain ? { domain } : {}),
      type,
      providerId: rProvider,
      metadata: {},
    });
  }

  let instantAnswer: WebSearchInstantAnswer | undefined;
  const rawInstant = obj['instantAnswer'];
  if (typeof rawInstant === 'object' && rawInstant !== null && !Array.isArray(rawInstant)) {
    const ia = rawInstant as Record<string, unknown>;
    const heading = safeText(ia['heading'], 200);
    const answer = safeText(ia['answer'], 800);
    const abstract = safeText(ia['abstract'], 800);
    const source = safeText(ia['source'], 160);
    const url = safeText(ia['url'], 1024);
    const type = safeText(ia['type'], 64) || 'instant_answer';
    if (heading || answer || abstract) {
      instantAnswer = {
        ...(heading ? { heading } : {}),
        ...(answer ? { answer } : {}),
        ...(abstract ? { abstract } : {}),
        ...(source ? { source } : {}),
        ...(url && isPublicHttpUrl(url) ? { url } : {}),
        type,
        related: [],
        metadata: {},
      };
    }
  }

  if (results.length === 0 && !instantAnswer) return null;
  return {
    providerId,
    providerLabel: providerLabel || providerId,
    query,
    verbosity: 'snippets',
    results,
    ...(instantAnswer ? { instantAnswer } : {}),
    metadata: {},
  };
}

export class WebSearchClusterCacheTenant implements WebSearchPeerLookup {
  private readonly waiting = new Map<string, { readonly settle: (hit: WebSearchCacheHit | null) => void }>();
  private readonly isSharingEnabled: () => boolean;
  private readonly waitMs: number;
  private readonly now: () => number;
  private stopRegistration: (() => void) | null = null;
  private nextId = 0;

  constructor(
    private readonly host: GroupTenantHost,
    private readonly cache: WebSearchCache,
    options: WebSearchClusterCacheTenantOptions = {},
  ) {
    this.isSharingEnabled = options.isSharingEnabled ?? (() => true);
    this.waitMs = Math.max(25, Math.min(2000, Math.floor(options.waitMs ?? PEER_CACHE_WAIT_MS)));
    this.now = options.now ?? Date.now;
  }

  /** Register message handlers on the group tenant host; returns unsubscribe. */
  start(): () => void {
    this.stopRegistration?.();
    this.stopRegistration = this.host.register({
      types: WEB_SEARCH_CACHE_MESSAGE_TYPES,
      handle: (envelope, from) => this.handleMessage(envelope.type, envelope.body, from.nodeId),
    });
    return () => this.close();
  }

  close(): void {
    this.stopRegistration?.();
    this.stopRegistration = null;
    for (const entry of this.waiting.values()) entry.settle(null);
    this.waiting.clear();
  }

  async lookupPeer(
    request: WebSearchRequest,
    policy: WebSearchCachePolicy,
    vector: EmbeddedQueryVector | null,
    signal?: AbortSignal,
  ): Promise<WebSearchCacheHit | null> {
    if (!policy.enabled || !policy.shareWithPeers || !this.isSharingEnabled()) return null;
    if (signal?.aborted) return null;
    const { ttlSeconds, allowSemantic } = effectiveSearchCacheWindow(request, policy);
    if (ttlSeconds <= 0) return null;

    const normalizedQuery = normalizeSearchQuery(request.query);
    if (!normalizedQuery || normalizedQuery.length > MAX_QUERY_CHARS) return null;
    const filterKey = buildSearchFilterKey(request);
    const requestedMaxResults = Math.min(MAX_PEER_RESULTS, Math.max(1, Math.floor(request.maxResults ?? 10)));
    const askId = `${this.host.selfNode.slice(0, 8)}-${(this.nextId += 1)}-${Math.trunc(this.now())}`;

    const queryVectorB64 = allowSemantic && vector ? encodeVectorBase64(vector.vector) : undefined;
    const payload: Record<string, unknown> = {
      askId,
      normalizedQuery,
      filterKey,
      requestedMaxResults,
      maxAgeSeconds: ttlSeconds,
      allowSemantic: allowSemantic && queryVectorB64 !== undefined,
      semanticThreshold: policy.semanticThreshold,
      ...(queryVectorB64 && vector ? { embeddingSpace: vector.embeddingSpace, queryVectorB64 } : {}),
    };

    return new Promise<WebSearchCacheHit | null>((resolve) => {
      let settled = false;
      const finish = (hit: WebSearchCacheHit | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.waiting.delete(askId);
        resolve(hit);
      };
      const onAbort = (): void => finish(null);
      const timer = setTimeout(() => finish(null), this.waitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.set(askId, { settle: finish });

      void this.host.send('WEB_SEARCH_CACHE_ASK', payload).catch(() => finish(null));
    });
  }

  private async handleMessage(type: string, body: Record<string, unknown>, fromNodeId: string): Promise<void> {
    if (!this.isSharingEnabled()) return;

    if (type === 'WEB_SEARCH_CACHE_ASK') {
      const askId = safeText(body['askId'], 80);
      const normalizedQuery = safeText(body['normalizedQuery'], MAX_QUERY_CHARS);
      const filterKey = safeText(body['filterKey'], 512);
      const requestedMaxResults = typeof body['requestedMaxResults'] === 'number' && Number.isFinite(body['requestedMaxResults'])
        ? Math.min(MAX_PEER_RESULTS, Math.max(1, Math.floor(body['requestedMaxResults'])))
        : 10;
      const maxAgeSeconds = typeof body['maxAgeSeconds'] === 'number' && Number.isFinite(body['maxAgeSeconds'])
        ? Math.max(0, Math.min(86400, Math.floor(body['maxAgeSeconds'])))
        : 0;
      const allowSemantic = body['allowSemantic'] === true;
      const semanticThreshold = typeof body['semanticThreshold'] === 'number' && Number.isFinite(body['semanticThreshold'])
        ? Math.max(0.5, Math.min(0.999, body['semanticThreshold']))
        : 0.92;
      if (!askId || !normalizedQuery || !filterKey || maxAgeSeconds <= 0) return;

      const embeddingSpace = safeText(body['embeddingSpace'], 200) || undefined;
      const queryVector = allowSemantic && embeddingSpace ? decodeVectorBase64(body['queryVectorB64']) : undefined;

      const localHit = this.cache.lookupForPeer({
        normalizedQuery,
        filterKey,
        requestedMaxResults,
        maxAgeSeconds,
        allowSemantic: allowSemantic && queryVector !== undefined,
        semanticThreshold,
        ...(embeddingSpace ? { embeddingSpace } : {}),
        ...(queryVector ? { queryVector } : {}),
      });
      if (!localHit) return;

      const wireResponse = compactResponseForWire(localHit.response);
      if (!wireResponse) return;

      await this.host.send('WEB_SEARCH_CACHE_HIT', {
        askId,
        match: localHit.match,
        cachedAt: localHit.cachedAt,
        ...(localHit.similarity !== undefined ? { similarity: localHit.similarity } : {}),
        ...(localHit.matchedQuery ? { matchedQuery: localHit.matchedQuery.slice(0, MAX_QUERY_CHARS) } : {}),
        response: wireResponse,
      }, fromNodeId).catch(() => undefined);
      return;
    }

    if (type === 'WEB_SEARCH_CACHE_HIT') {
      const askId = safeText(body['askId'], 80);
      if (!askId) return;
      const pending = this.waiting.get(askId);
      if (!pending) return;

      const response = parsePeerResponse(body['response']);
      if (!response) return;

      const nowMs = this.now();
      const rawCachedAt = typeof body['cachedAt'] === 'number' && Number.isFinite(body['cachedAt']) ? body['cachedAt'] : nowMs;
      const cachedAt = Math.min(nowMs, Math.max(0, rawCachedAt));
      const ageSeconds = Math.max(0, Math.floor((nowMs - cachedAt) / 1000));
      const match: 'exact' | 'semantic' = body['match'] === 'semantic' ? 'semantic' : 'exact';
      const similarity = typeof body['similarity'] === 'number' && Number.isFinite(body['similarity']) ? body['similarity'] : undefined;
      const matchedQuery = safeText(body['matchedQuery'], MAX_QUERY_CHARS) || undefined;

      pending.settle({
        response,
        match,
        source: 'peer',
        cachedAt,
        ageSeconds,
        peerNodeId: fromNodeId,
        ...(similarity !== undefined ? { similarity } : {}),
        ...(matchedQuery ? { matchedQuery } : {}),
      });
    }
  }
}
