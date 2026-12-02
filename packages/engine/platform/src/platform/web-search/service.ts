import { FetchRuntimeService, type FetchRuntimeDeps } from '../tools/fetch/index.js';
import type { FetchExtractMode } from '../tools/fetch/schema.js';
import { recordSearchResultsAsUntrusted } from './untrusted-ingest.js';
import { WebSearchProviderRegistry, parseFallbackProviders } from './provider-registry.js';
import {
  DEFAULT_WEB_SEARCH_CACHE_POLICY,
  effectiveSearchCacheWindow,
  normalizeSearchQuery,
  type EmbeddedQueryVector,
  type WebSearchCache,
  type WebSearchCacheHit,
  type WebSearchCachePolicy,
} from './cache.js';
import type { WebSearchPeerLookup } from './cluster-cache-tenant.js';
import { RefusalError, refusal } from '@goodvibes/engine/errors';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type {
  WebSearchEvidence,
  WebSearchProvider,
  WebSearchProviderResponse,
  WebSearchRequest,
  WebSearchResponse,
  WebSearchResult,
  WebSearchVerbosity,
} from './types.js';

export type RemoteWebSearchDelegate = (
  request: WebSearchRequest,
  signal?: AbortSignal,
) => Promise<WebSearchResponse | null>;

export interface WebSearchServiceOptions {
  readonly cache?: WebSearchCache | undefined;
  readonly peerLookup?: WebSearchPeerLookup | undefined;
  readonly remoteSearch?: RemoteWebSearchDelegate | undefined;
  readonly cachePolicy?: (() => WebSearchCachePolicy) | undefined;
  readonly fallbackProviders?: (() => readonly string[]) | undefined;
}

export interface WebSearchServiceStatus {
  readonly enabled: boolean;
  readonly providerCount: number;
  readonly providers: ReturnType<WebSearchProviderRegistry['list']>;
  /** The provider a search that names none uses now (`webSearch.defaultProvider`, else the auto rule); null when none is registered. */
  readonly defaultProviderId: string | null;
  readonly note: string;
}

function selectEvidenceExtract(request: WebSearchRequest, verbosity: WebSearchVerbosity): FetchExtractMode {
  if (request.evidenceExtract) return request.evidenceExtract;
  return verbosity === 'full' ? 'readable' : 'summary';
}

/**
 * Trims a result to the asked-for verbosity. Evidence the caller asked for
 * (`includeEvidence`) is kept at every verbosity, with the reason it is missing
 * when it could not be fetched, so a requested fetch is never discarded silently.
 */
function shapeResultForVerbosity(result: WebSearchResult, verbosity: WebSearchVerbosity, keepEvidence: boolean): WebSearchResult {
  switch (verbosity) {
    case 'urls_only':
      return {
        rank: result.rank,
        url: result.url,
        ...(result.domain ? { domain: result.domain } : {}),
        type: result.type,
        providerId: result.providerId,
        metadata: result.metadata,
        ...(keepEvidence && result.evidence ? { evidence: result.evidence } : {}),
        ...(keepEvidence && result.evidenceError ? { evidenceError: result.evidenceError } : {}),
      };
    case 'titles':
      return {
        ...shapeResultForVerbosity(result, 'urls_only', keepEvidence),
        ...(result.title ? { title: result.title } : {}),
        ...(result.displayUrl ? { displayUrl: result.displayUrl } : {}),
      };
    case 'snippets':
      return {
        ...shapeResultForVerbosity(result, 'titles', keepEvidence),
        ...(result.snippet ? { snippet: result.snippet } : {}),
      };
    default:
      return result;
  }
}

export function readWebSearchCachePolicy(readConfig: (key: string) => unknown): WebSearchCachePolicy {
  const enabled = readConfig('webSearch.cache.enabled');
  const ttlSeconds = readConfig('webSearch.cache.ttlSeconds');
  const evidenceTtlSeconds = readConfig('webSearch.cache.evidenceTtlSeconds');
  const semanticEnabled = readConfig('webSearch.cache.semanticEnabled');
  const semanticThreshold = readConfig('webSearch.cache.semanticThreshold');
  const shareWithPeers = readConfig('webSearch.cache.shareWithPeers');
  return {
    enabled: typeof enabled === 'boolean' ? enabled : DEFAULT_WEB_SEARCH_CACHE_POLICY.enabled,
    ttlSeconds: typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds)
      ? Math.max(0, Math.min(86400, Math.floor(ttlSeconds)))
      : DEFAULT_WEB_SEARCH_CACHE_POLICY.ttlSeconds,
    evidenceTtlSeconds: typeof evidenceTtlSeconds === 'number' && Number.isFinite(evidenceTtlSeconds)
      ? Math.max(0, Math.min(86400, Math.floor(evidenceTtlSeconds)))
      : DEFAULT_WEB_SEARCH_CACHE_POLICY.evidenceTtlSeconds,
    semanticEnabled: typeof semanticEnabled === 'boolean' ? semanticEnabled : DEFAULT_WEB_SEARCH_CACHE_POLICY.semanticEnabled,
    semanticThreshold: typeof semanticThreshold === 'number' && Number.isFinite(semanticThreshold)
      ? Math.max(0.5, Math.min(0.999, semanticThreshold))
      : DEFAULT_WEB_SEARCH_CACHE_POLICY.semanticThreshold,
    shareWithPeers: typeof shareWithPeers === 'boolean' ? shareWithPeers : DEFAULT_WEB_SEARCH_CACHE_POLICY.shareWithPeers,
  };
}

export function readWebSearchFallbackProviders(readConfig: (key: string) => unknown): string[] {
  return parseFallbackProviders(readConfig('webSearch.fallbackProviders'));
}

export interface DaemonWebSearchVerbCaller {
  probe(): { readonly available: boolean };
  invoke<T = unknown>(
    methodId: string,
    input?: unknown,
    options?: { readonly decidedByProgramGate?: boolean | undefined },
  ): Promise<T>;
}

/**
 * Delegate client `web_search` calls through the adopted daemon's `web_search.query`
 * endpoint so all local TUI/Agent/WebUI surfaces share one warm daemon & cluster cache.
 * Returns null when the daemon is unreachable so the caller degrades seamlessly to local search.
 */
export function createDaemonWebSearchDelegate(verbs: DaemonWebSearchVerbCaller): RemoteWebSearchDelegate {
  return async (request) => {
    if (!verbs.probe().available) return null;
    const response = await verbs.invoke<WebSearchResponse>('web_search.query', {
      query: request.query,
      ...(request.providerId !== undefined ? { providerId: request.providerId } : {}),
      ...(request.maxResults !== undefined ? { maxResults: request.maxResults } : {}),
      ...(request.verbosity !== undefined ? { verbosity: request.verbosity } : {}),
      ...(request.region !== undefined ? { region: request.region } : {}),
      ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
      ...(request.timeRange !== undefined ? { timeRange: request.timeRange } : {}),
      ...(request.includeInstantAnswer !== undefined ? { includeInstantAnswer: request.includeInstantAnswer } : {}),
      ...(request.includeEvidence !== undefined ? { includeEvidence: request.includeEvidence } : {}),
      ...(request.evidenceTopN !== undefined ? { evidenceTopN: request.evidenceTopN } : {}),
      ...(request.evidenceExtract !== undefined ? { evidenceExtract: request.evidenceExtract } : {}),
      ...(request.fresh !== undefined ? { fresh: request.fresh } : {}),
    }, { decidedByProgramGate: true });
    return response && typeof response === 'object' && Array.isArray(response.results) ? response : null;
  };
}

export class WebSearchService {
  private readonly fetchRuntime = new FetchRuntimeService();
  private readonly cache: WebSearchCache | undefined;
  private peerLookup: WebSearchPeerLookup | undefined;
  private remoteSearch: RemoteWebSearchDelegate | undefined;
  private readonly readCachePolicy: () => WebSearchCachePolicy;
  private readonly readFallbackProviders: () => readonly string[];

  constructor(
    private readonly registry: WebSearchProviderRegistry,
    private readonly fetchDeps: FetchRuntimeDeps = {},
    options: WebSearchServiceOptions = {},
  ) {
    this.cache = options.cache;
    this.peerLookup = options.peerLookup;
    this.remoteSearch = options.remoteSearch;
    this.readCachePolicy = options.cachePolicy ?? (() => DEFAULT_WEB_SEARCH_CACHE_POLICY);
    this.readFallbackProviders = options.fallbackProviders ?? (() => []);
  }

  /** Attach or detach a cluster peer cache lookup tenant (daemon composition). */
  setPeerLookup(lookup: WebSearchPeerLookup | null): void {
    this.peerLookup = lookup ?? undefined;
  }

  /** Attach or detach a daemon search delegate so client apps share the daemon's cache. */
  setRemoteSearch(delegate: RemoteWebSearchDelegate | null): void {
    this.remoteSearch = delegate ?? undefined;
  }

  /** Expose the local cache instance for status/telemetry inspection when attached. */
  getCache(): WebSearchCache | undefined {
    return this.cache;
  }

  async getStatus(): Promise<WebSearchServiceStatus> {
    const providers = this.registry.list();
    return {
      enabled: providers.length > 0,
      providerCount: providers.length,
      providers,
      defaultProviderId: this.registry.defaultProviderId(),
      note: 'Web search uses provider-backed discovery with failover, exact/semantic caching, and normalized results before they reach the model.',
    };
  }

  /**
   * Runs one search. `signal` reaches the provider's request and every
   * evidence fetch, so a cancelled search stops its network work too.
   */
  async search(request: WebSearchRequest, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<WebSearchResponse> {
    options.signal?.throwIfAborted();
    const signal = options.signal && this.fetchDeps.signal
      ? AbortSignal.any([options.signal, this.fetchDeps.signal])
      : options.signal ?? this.fetchDeps.signal;

    // 1. Adopted-client delegation: route through the daemon so all local surfaces share one warm cache & peer pool.
    if (this.remoteSearch) {
      try {
        const delegated = await this.remoteSearch(request, signal);
        signal?.throwIfAborted();
        if (delegated) {
          recordSearchResultsAsUntrusted(delegated);
          return delegated;
        }
      } catch (err: unknown) {
        if (signal?.aborted) throw err;
        logger.debug('Daemon web search delegation unavailable; falling back to local search', {
          error: summarizeError(err),
        });
      }
    }

    const verbosity = request.verbosity ?? 'snippets';
    const fetchDeps: FetchRuntimeDeps = signal ? { ...this.fetchDeps, signal } : this.fetchDeps;
    const policy = this.readCachePolicy();
    const evidenceEnabled = request.includeEvidence || verbosity === 'evidence' || verbosity === 'full';
    const evidenceCacheTtlSeconds = policy.enabled && !request.fresh ? policy.evidenceTtlSeconds : 0;

    // 2. Local exact + semantic cache, followed by LAN cluster peer pull-through on local miss.
    let precomputedVector: EmbeddedQueryVector | null = null;
    if (this.cache && policy.enabled && !request.fresh) {
      const localLookup = await this.cache.lookup(request, policy, { signal });
      signal?.throwIfAborted();
      precomputedVector = localLookup.vector;
      let hit: WebSearchCacheHit | null = localLookup.hit;

      if (!hit && this.peerLookup && policy.shareWithPeers) {
        hit = await this.peerLookup.lookupPeer(request, policy, precomputedVector, signal);
        signal?.throwIfAborted();
        if (hit) {
          this.cache.store(request, hit.response, policy, {
            vector: precomputedVector,
            source: 'peer',
            peerNodeId: hit.peerNodeId,
            cachedAt: hit.cachedAt,
          });
        }
      }

      if (hit) {
        return this.finalizeCachedHit(hit, request, verbosity, evidenceEnabled, evidenceCacheTtlSeconds, fetchDeps, signal);
      }
    }

    // 3. Resolve ordered provider chain (single provider if explicitly pinned, else primary + fallbacks).
    const chain = this.resolveValidatedChain(request);
    const failedProviders: Array<{ readonly providerId: string; readonly reason: string }> = [];
    let chosenProvider: WebSearchProvider | undefined;
    let baseResponse: WebSearchProviderResponse | undefined;
    let lastError: unknown;

    for (let i = 0; i < chain.length; i++) {
      const candidate = chain[i]!;
      signal?.throwIfAborted();
      try {
        baseResponse = await candidate.search(request, {
          fetcher: (input) => this.fetchRuntime.execute(input, fetchDeps),
        });
        chosenProvider = candidate;
        break;
      } catch (err: unknown) {
        if (signal?.aborted) throw err;
        lastError = err;
        const reason = summarizeError(err);
        failedProviders.push({ providerId: candidate.id, reason });
        if (i < chain.length - 1) {
          logger.warn('Web search provider failed; trying next fallback provider', {
            failedProvider: candidate.id,
            nextProvider: chain[i + 1]!.id,
            reason,
          });
        }
      }
    }

    if (!chosenProvider || !baseResponse) {
      throw lastError instanceof Error ? lastError : new Error('All web search providers failed');
    }

    signal?.throwIfAborted();

    // Store normalized base response (full snippets, before narrowing verbosity) so narrower callers can reuse it.
    if (this.cache && policy.enabled) {
      const cacheableBase: WebSearchResponse = {
        providerId: chosenProvider.id,
        providerLabel: chosenProvider.label,
        query: request.query,
        verbosity: 'snippets',
        results: baseResponse.results,
        ...(baseResponse.instantAnswer ? { instantAnswer: baseResponse.instantAnswer } : {}),
        metadata: baseResponse.metadata,
      };
      this.cache.store(request, cacheableBase, policy, { vector: precomputedVector, source: 'local' });

      // Populate embedding vector asynchronously if semantic caching is eligible and we haven't embedded yet.
      const { allowSemantic } = effectiveSearchCacheWindow(request, policy);
      if (allowSemantic && !precomputedVector) {
        const normalized = normalizeSearchQuery(request.query);
        void this.cache.embedQuery(normalized).then((vec) => {
          if (vec) this.cache?.attachEmbedding(request, vec);
        }).catch(() => undefined);
      }
    }

    const evidenceRun = evidenceEnabled
      ? await this.attachEvidence(baseResponse.results, request, fetchDeps, evidenceCacheTtlSeconds)
      : undefined;
    signal?.throwIfAborted();
    const resultsWithEvidence = evidenceRun?.results ?? baseResponse.results;
    const shapedResults = resultsWithEvidence.map((result) => shapeResultForVerbosity(result, verbosity, request.includeEvidence === true));

    const metadata: Record<string, unknown> = {
      ...baseResponse.metadata,
      ...(evidenceRun ? { evidence: evidenceRun.summary } : {}),
      ...(failedProviders.length > 0 ? { fallbackFrom: failedProviders } : {}),
    };

    const response: WebSearchResponse = {
      providerId: chosenProvider.id,
      providerLabel: chosenProvider.label,
      query: request.query,
      verbosity,
      results: shapedResults,
      ...(baseResponse.instantAnswer ? { instantAnswer: baseResponse.instantAnswer } : {}),
      metadata,
    };
    // What the pages wrote is about to reach the caller: the ledger records it with its text and origin.
    recordSearchResultsAsUntrusted(response);
    return response;
  }

  private resolveValidatedChain(request: WebSearchRequest): WebSearchProvider[] {
    if (request.providerId) {
      const provider = this.registry.find(request.providerId);
      if (!provider) {
        const ids = this.registry.list().map((entry) => entry.id).join(', ');
        throw new RefusalError(refusal({
          code: 'WEB_SEARCH_PROVIDER_UNKNOWN',
          state: `no web search provider is registered as ${request.providerId}`,
          reason: `Web search provider unavailable: ${request.providerId}. Registered providers: ${ids || 'none'}.`,
          next: [ids ? `Pass providerId as one of: ${ids}, or leave it out` : 'Register a web search provider'],
          status: 400,
        }));
      }
      const descriptor = provider.descriptor?.();
      if (descriptor && !descriptor.configured) {
        const configured = this.registry.list().filter((entry) => entry.configured).map((entry) => entry.id).join(', ');
        throw new RefusalError(refusal({
          code: 'PROVIDER_NOT_CONFIGURED',
          state: `web search provider ${provider.id} has no credential`,
          reason: `Web search provider "${provider.id}" is not configured. ${descriptor.note ?? ''} Configured providers: ${configured || 'none'}.`.replace(/\s+/g, ' '),
          next: [configured ? `Pass providerId as one of: ${configured}, or leave it out` : (descriptor.note ?? `Configure ${provider.id}`)],
          status: 400,
        }));
      }
      return [provider];
    }

    const chain = this.registry.resolveChain(undefined, this.readFallbackProviders());
    if (chain.length === 0) {
      throw new RefusalError(refusal({
        code: 'WEB_SEARCH_PROVIDER_UNKNOWN',
        state: 'no web search provider is registered',
        reason: 'No web search provider is registered',
        next: ['Register a web search provider'],
        status: 400,
      }));
    }
    return chain;
  }

  private async finalizeCachedHit(
    hit: WebSearchCacheHit,
    request: WebSearchRequest,
    verbosity: WebSearchVerbosity,
    evidenceEnabled: boolean,
    evidenceCacheTtlSeconds: number,
    fetchDeps: FetchRuntimeDeps,
    signal: AbortSignal | undefined,
  ): Promise<WebSearchResponse> {
    const evidenceRun = evidenceEnabled
      ? await this.attachEvidence(hit.response.results, request, fetchDeps, evidenceCacheTtlSeconds)
      : undefined;
    signal?.throwIfAborted();
    const resultsWithEvidence = evidenceRun?.results ?? hit.response.results;
    const shapedResults = resultsWithEvidence.map((result) => shapeResultForVerbosity(result, verbosity, request.includeEvidence === true));

    const cacheMeta: Record<string, unknown> = {
      hit: true,
      match: hit.match,
      source: hit.source,
      cachedAt: hit.cachedAt,
      ageSeconds: hit.ageSeconds,
      ...(hit.similarity !== undefined ? { similarity: hit.similarity } : {}),
      ...(hit.matchedQuery !== undefined ? { matchedQuery: hit.matchedQuery } : {}),
      ...(hit.peerNodeId !== undefined ? { peerNodeId: hit.peerNodeId } : {}),
    };

    const response: WebSearchResponse = {
      providerId: hit.response.providerId,
      providerLabel: hit.response.providerLabel,
      query: request.query,
      verbosity,
      results: shapedResults,
      ...(hit.response.instantAnswer ? { instantAnswer: hit.response.instantAnswer } : {}),
      metadata: {
        ...hit.response.metadata,
        ...(evidenceRun ? { evidence: evidenceRun.summary } : {}),
        cache: cacheMeta,
      },
    };
    // Every cached or peer-shared result still enters this process's untrusted-content ledger.
    recordSearchResultsAsUntrusted(response);
    return response;
  }

  private async attachEvidence(
    results: readonly WebSearchResult[],
    request: WebSearchRequest,
    fetchDeps: FetchRuntimeDeps,
    evidenceCacheTtlSeconds: number,
  ): Promise<{ readonly results: readonly WebSearchResult[]; readonly summary: { readonly requested: number; readonly attached: number; readonly failed: number } }> {
    const evidenceTopN = Math.max(1, Math.min(10, request.evidenceTopN ?? 3));
    const extract = selectEvidenceExtract(request, request.verbosity ?? 'snippets');
    const selectedIndexes = results
      .map((result, index) => ({ result, index }))
      .filter(({ result, index }) => index < evidenceTopN && (!result.evidence || result.evidence.length === 0));
    if (selectedIndexes.length === 0) return { results, summary: { requested: 0, attached: 0, failed: 0 } };

    const fetched = await this.fetchRuntime.execute({
      urls: selectedIndexes.map(({ result }) => ({
        url: result.url,
        extract,
        max_content_length: extract === 'readable' ? 20_000 : 10_000,
      })),
      parallel: true,
      verbosity: 'standard',
      ...(evidenceCacheTtlSeconds > 0 ? { cache_ttl_seconds: evidenceCacheTtlSeconds } : {}),
      // No sanitize_mode: the owner's configured fetch.sanitizeMode (default safe-text) applies, as it does to the fetch tool.
      ...(request.blockedHosts ? { blocked_hosts: [...request.blockedHosts] } : {}),
    }, fetchDeps);

    const evidenceByUrl = new Map<string, WebSearchEvidence>();
    const failureByUrl = new Map<string, string>();
    for (const result of fetched.results ?? []) {
      if (!result.content || result.error) {
        failureByUrl.set(result.url, result.error ?? 'The page had no extractable content.');
        continue;
      }
      evidenceByUrl.set(result.url, {
        url: result.final_url ?? result.url,
        extract,
        content: result.content,
        tokensUsed: result.tokens_used ?? Math.ceil(result.content.length / 4),
        ...(result.status ? { status: result.status } : {}),
        ...(result.contentType ? { contentType: result.contentType } : {}),
        ...(result.truncated ? { truncated: true } : {}),
        metadata: {
          redirected: result.redirected ?? false,
          ...(result.from_cache ? { fromCache: true } : {}),
        },
      });
    }

    const attachedResults = results.map((result, index) => {
      if (!selectedIndexes.some((selected) => selected.index === index)) return result;
      const evidence = evidenceByUrl.get(result.url);
      if (!evidence) {
        return { ...result, evidenceError: failureByUrl.get(result.url) ?? 'The page was not fetched.' };
      }
      return {
        ...result,
        evidence: [...(result.evidence ?? []), evidence],
      };
    });
    const attached = selectedIndexes.filter(({ result }) => evidenceByUrl.has(result.url)).length;
    return {
      results: attachedResults,
      summary: { requested: selectedIndexes.length, attached, failed: selectedIndexes.length - attached },
    };
  }
}
