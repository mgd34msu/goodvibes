import { redactLocalText } from '@goodvibes/redaction';
import {
  Pace,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStream,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { CODE_VECTOR_DIMS, normalizeVector } from './sqlite-vec-loader.ts';
import { firstChars, foldSearchText, unrefTimer } from '@goodvibes/contracts';

/**
 * Shared 384-dim embedding provider registry with deterministic hashed fallback and HTTP batch
 * providers (OpenAI, OpenAI-compatible/LM Studio, Gemini, Mistral, Ollama),
 * lifted from `main@0793f5bee:platform/state/memory-embeddings.ts`.
 */

export const EMBEDDING_REQUEST_TIMEOUT_MS = 30_000;
const RATE_LIMIT_ATTEMPTS = 4;

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimensions: number;
  /** True for real semantic neural embedding models; false for deterministic lexical hash fallback. */
  readonly semanticRetrievalAvailable: boolean;
  embedBatch(texts: readonly string[], signal?: AbortSignal): Promise<readonly (readonly number[])[]>;
}

export function embeddingSpaceKey(provider: Pick<EmbeddingProvider, 'id' | 'model' | 'dimensions'>): string {
  return `${provider.id}:${provider.model}:${provider.dimensions}`;
}

function fnv1a32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function addHashedFeature(vec: number[], feature: string, weight: number): void {
  const h = fnv1a32(feature);
  const idx = h % vec.length;
  const sign = (h & 0x8000_0000) === 0 ? 1 : -1;
  vec[idx] = (vec[idx] ?? 0) + sign * weight;
}

/**
 * Deterministic 384-dim hashed embedding provider (tokens `1.2`, sub-parts `0.8`, bigrams `0.9`,
 * character trigrams `0.35`). Sets `semanticRetrievalAvailable: false` so callers honestly label hits `'lexical'`.
 */
export const HASHED_EMBEDDING_PROVIDER: EmbeddingProvider = {
  id: 'hashed',
  model: 'fnv1a-384',
  dimensions: CODE_VECTOR_DIMS,
  semanticRetrievalAvailable: false,
  async embedBatch(texts) {
    const pace = new Pace();
    const vectors: Array<readonly number[]> = [];
    for (const text of texts) {
      if (pace.isDue()) await pace.rest();
      const vec = new Array<number>(CODE_VECTOR_DIMS).fill(0);
      const rawTokens = text.split(/[^A-Za-z0-9_]+/).filter((t) => t.length > 0);
      const normTokens: string[] = [];
      for (const tok of rawTokens) {
        const lower = tok.toLowerCase();
        normTokens.push(lower);
        addHashedFeature(vec, `t:${lower}`, 1.2);
        // CamelCase / snake_case sub-parts
        const parts = tok
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .toLowerCase()
          .split('_')
          .filter((p) => p.length > 1);
        for (const part of parts) {
          addHashedFeature(vec, `p:${part}`, 0.8);
        }
        // Character trigrams
        if (lower.length >= 3) {
          const capped = lower.slice(0, 32);
          for (let i = 0; i <= capped.length - 3; i += 1) {
            addHashedFeature(vec, `g:${capped.slice(i, i + 3)}`, 0.35);
          }
        }
      }
      for (let i = 0; i < normTokens.length - 1; i += 1) {
        addHashedFeature(vec, `b:${normTokens[i]}_${normTokens[i + 1]}`, 0.9);
      }
      vectors.push(normalizeVector(vec, CODE_VECTOR_DIMS));
    }
    return vectors;
  },
};

/** The words of a text without capitals and accents, those within a name like `runBackupScript` included. */
function wordsIn(text: string): ReadonlySet<string> {
  const words = foldSearchText(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).split(/[^\p{L}\p{N}]+/u);
  return new Set(words.filter((word) => word.length >= 3));
}

/**
 * The vectors of the built-in provider are so short that texts with nothing in common come close to each other by
 * chance. This tells whether a text it found really holds a word like one of the query ("tomatos" and "tomatoes").
 */
export function holdsWordLike(query: string): (text: string) => boolean {
  const piecesOf = (word: string): ReadonlySet<string> => new Set(Array.from({ length: word.length - 2 }, (_, i) => word.slice(i, i + 3)));
  const wanted = [...wordsIn(query)].map((word) => ({ word, pieces: piecesOf(word) }));
  const wantedWith = new Map<string, Array<(typeof wanted)[number]>>();
  for (const entry of wanted) {
    for (const piece of entry.pieces) wantedWith.set(piece, [...(wantedWith.get(piece) ?? []), entry]);
  }
  return (text) => {
    for (const word of wordsIn(text)) {
      const pieces = piecesOf(word);
      const shared = new Map<(typeof wanted)[number], number>();
      for (const piece of pieces) {
        for (const entry of wantedWith.get(piece) ?? []) shared.set(entry, (shared.get(entry) ?? 0) + 1);
      }
      for (const [entry, count] of shared) {
        const isPart = count === Math.min(entry.pieces.size, pieces.size) && Math.min(entry.word.length, word.length) >= 4;
        if (word === entry.word || isPart || 4 * count >= entry.pieces.size + pieces.size) return true;
      }
    }
    return false;
  };
}

export interface HttpEmbeddingProviderConfig {
  readonly id: 'openai' | 'openai-compatible' | 'gemini' | 'mistral' | 'ollama';
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string | undefined;
  readonly dimensions?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}

function assertFiniteNumberVector(raw: unknown, label: string): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Embedding response invalid: ${label} must be a non-empty numeric array`);
  }
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(`Embedding response invalid: ${label}[${i}] is not a finite number`);
    }
    out[i] = v;
  }
  return out;
}

function projectToDimensions(vec: readonly number[], dims: number): number[] {
  if (!Number.isInteger(dims) || dims < 1) {
    throw new RangeError(`Invalid target embedding dimensions: ${String(dims)}`);
  }
  if (vec.length === dims) return normalizeVector(vec, dims);
  const out = new Array<number>(dims).fill(0);
  for (let i = 0; i < vec.length; i += 1) {
    out[i % dims] = (out[i % dims] ?? 0) + vec[i]!;
  }
  return normalizeVector(out, dims);
}

/**
 * Create an SSRF-hardened HTTP batch embedding provider (OpenAI, OpenAI-compatible/LM Studio,
 * Gemini, Mistral, or Ollama) with 30s timeout and bounded 429 retry handling.
 */
export function createHttpEmbeddingProvider(cfg: HttpEmbeddingProviderConfig): EmbeddingProvider {
  const dims = cfg.dimensions ?? CODE_VECTOR_DIMS;
  if (!Number.isInteger(dims) || dims < 1 || dims > 16_384) {
    throw new RangeError(`Invalid embedding dimensions: ${String(cfg.dimensions)} (expected integer 1..16384)`);
  }
  const fetcher = cfg.fetchImpl ?? fetch;
  const cleanBase = cfg.baseUrl.replace(/\/+$/, '');

  return {
    id: cfg.id,
    model: cfg.model,
    dimensions: dims,
    semanticRetrievalAvailable: true,
    async embedBatch(texts, signal) {
      if (texts.length === 0) return [];
      const endpoint =
        cfg.id === 'ollama'
          ? `${cleanBase}/api/embed`
          : cfg.id === 'gemini'
            ? `${cleanBase}/v1beta/models/${encodeURIComponent(cfg.model)}:batchEmbedContents`
            : `${cleanBase}/embeddings`;

      const useRealTransport = fetcher === fetch;
      const dest = await resolveSafeServiceDestination(
        endpoint,
        'embedding provider URL',
        cfg.dnsLookupFn
          ? { dnsLookupFn: cfg.dnsLookupFn }
          : !useRealTransport
            ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
            : undefined,
      );

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) {
        if (cfg.id === 'gemini') headers['x-goog-api-key'] = cfg.apiKey;
        else headers['Authorization'] = `Bearer ${cfg.apiKey}`;
      }

      const body =
        cfg.id === 'ollama'
          ? JSON.stringify({ model: cfg.model, input: texts })
          : cfg.id === 'gemini'
            ? JSON.stringify({
                requests: texts.map((t) => ({
                  model: `models/${cfg.model}`,
                  content: { parts: [{ text: t }] },
                  outputDimensionality: dims,
                })),
              })
            : JSON.stringify({
                model: cfg.model,
                input: texts,
                ...(cfg.id === 'openai' ? { dimensions: dims } : {}),
              });

      let lastErr: Error | undefined;
      for (let attempt = 0; attempt < RATE_LIMIT_ATTEMPTS; attempt += 1) {
        if (signal?.aborted) {
          throw new Error('Embedding request aborted');
        }
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('Embedding request timed out')), EMBEDDING_REQUEST_TIMEOUT_MS);
        if (typeof timer.unref === 'function') timer.unref();
        const onOuterAbort = (): void => ac.abort(signal?.reason);
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        let retryable = false;
        let retryAfterMs = 0;
        try {
          const res = useRealTransport
            ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'POST', headers, body, signal: ac.signal })
            : await fetcher(dest.url.toString(), { method: 'POST', headers, body, signal: ac.signal, redirect: 'error' });
          if (res.status >= 300 && res.status < 400) {
            await res.body?.cancel().catch(() => {});
            throw new Error(`Embedding HTTP ${res.status}: refused redirect`);
          }
          if ((res.status === 429 || res.status >= 500) && attempt + 1 < RATE_LIMIT_ATTEMPTS) {
            await res.body?.cancel().catch(() => {});
            retryable = true;
            const ra = Number(res.headers.get('retry-after'));
            retryAfterMs = Number.isFinite(ra) && ra > 0 ? Math.min(5_000, ra * 1_000) : Math.min(2_000, 100 * 2 ** attempt);
            lastErr = new Error(`Embedding provider transient HTTP ${res.status}`);
          } else if (!res.ok) {
            const errBody = await readBoundedTextStream(res, 4096).catch(async () => {
              await res.body?.cancel().catch(() => {});
              return { text: '', truncated: false };
            });
            const safeErr = firstChars(redactLocalText(errBody.text, cfg.apiKey ? [cfg.apiKey] : undefined), 240);
            throw new Error(`Embedding HTTP ${res.status}: ${safeErr}`);
          } else {
            const parsed = await readBoundedJsonStrict(res, 16 * 1024 * 1024, 'Embedding response');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('Embedding response invalid: top-level JSON value must be an object');
            }
            const json = parsed as Record<string, unknown>;
            let rawVectors: number[][] = [];
            if (cfg.id === 'ollama') {
              if (!Array.isArray(json['embeddings'])) {
                throw new Error('Embedding response invalid: missing Ollama embeddings array');
              }
              rawVectors = json['embeddings'].map((entry, idx) =>
                assertFiniteNumberVector(entry, `embeddings[${idx}]`),
              );
            } else if (cfg.id === 'gemini') {
              if (!Array.isArray(json['embeddings'])) {
                throw new Error('Embedding response invalid: missing Gemini embeddings array');
              }
              rawVectors = json['embeddings'].map((entry, idx) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                  throw new Error(`Embedding response invalid: embeddings[${idx}] must be an object`);
                }
                return assertFiniteNumberVector((entry as Record<string, unknown>)['values'], `embeddings[${idx}].values`);
              });
            } else if (Array.isArray(json['data'])) {
              const indexed = json['data'].map((entry, idx) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                  throw new Error(`Embedding response invalid: data[${idx}] must be an object`);
                }
                const obj = entry as Record<string, unknown>;
                const rawIndex = obj['index'];
                const order = typeof rawIndex === 'number' && Number.isFinite(rawIndex) ? rawIndex : idx;
                return { order, embedding: assertFiniteNumberVector(obj['embedding'], `data[${idx}].embedding`) };
              });
              indexed.sort((a, b) => a.order - b.order);
              rawVectors = indexed.map((item) => item.embedding);
            } else {
              throw new Error('Embedding response invalid: missing data/embeddings array');
            }
            if (rawVectors.length !== texts.length) {
              throw new Error(`Embedding response count mismatch: expected ${texts.length}, got ${rawVectors.length}`);
            }
            return rawVectors.map((v) => projectToDimensions(v, dims));
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          lastErr = error;
          // Do not retry deterministic HTTP 4xx or response-shape errors
          if (
            error.message.startsWith('Embedding HTTP ')
            || error.message.startsWith('Embedding response count mismatch')
            || error.message.startsWith('Embedding response invalid:')
            || signal?.aborted
          ) {
            throw error;
          }
          retryable = attempt + 1 < RATE_LIMIT_ATTEMPTS;
          retryAfterMs = Math.min(2_000, 100 * 2 ** attempt);
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onOuterAbort);
        }
        if (retryable && retryAfterMs > 0) {
          if (signal?.aborted) throw new Error('Embedding request aborted');
          await new Promise<void>((resolveWait) => {
            const onWaitAbort = (): void => {
              clearTimeout(wt);
              resolveWait();
            };
            const wt = setTimeout(() => {
              signal?.removeEventListener('abort', onWaitAbort);
              resolveWait();
            }, retryAfterMs);
            unrefTimer(wt);
            signal?.addEventListener('abort', onWaitAbort, { once: true });
          });
          if (signal?.aborted) throw new Error('Embedding request aborted');
        }
      }
      throw lastErr ?? new Error('Embedding batch request failed');
    },
  };
}

export class EmbeddingProviderRegistry {
  private readonly providers = new Map<string, EmbeddingProvider>();
  private activeId: string;

  constructor(defaultProvider: EmbeddingProvider = HASHED_EMBEDDING_PROVIDER) {
    this.providers.set(defaultProvider.id, defaultProvider);
    this.activeId = defaultProvider.id;
  }

  register(provider: EmbeddingProvider, makeActive = false): void {
    this.providers.set(provider.id, provider);
    if (makeActive) this.activeId = provider.id;
  }

  setActive(id: string): void {
    if (!this.providers.has(id)) throw new Error(`Unknown embedding provider "${id}"`);
    this.activeId = id;
  }

  getActive(): EmbeddingProvider {
    return this.providers.get(this.activeId) ?? HASHED_EMBEDDING_PROVIDER;
  }

  list(): EmbeddingProvider[] {
    return [...this.providers.values()];
  }
}
