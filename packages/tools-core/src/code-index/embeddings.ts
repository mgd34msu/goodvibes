import { redactLocalText } from '@goodvibes/redaction';
import {
  Pace,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStream,
  requestUntilSilent,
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

const UNDERSCORE = 0x5f;
const isCapital = (code: number): boolean => code >= 0x41 && code <= 0x5a;
const isSmallOrDigit = (code: number): boolean => (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);

/** FNV-1a of a part of a text in small letters, going on from the hash of what stands before it. */
function hashOn(before: number, text: string, from: number, to: number): number {
  let hash = before;
  for (let i = from; i < to; i += 1) {
    const code = text.charCodeAt(i);
    hash = Math.imul(hash ^ (isCapital(code) ? code + 0x20 : code), 0x01000193);
  }
  return hash;
}

/** Each kind of feature is hashed with its own letter before it. */
const kindOf = (letter: string): number => hashOn(0x811c9dc5, `${letter}:`, 0, 2);
const [TOKEN, PART, TRIGRAM, BIGRAM] = [kindOf('t'), kindOf('p'), kindOf('g'), kindOf('b')];

/** Makes no strings on the way: an index has the vectors of a million pieces. */
function hashedVector(text: string): number[] {
  const sums = new Float64Array(CODE_VECTOR_DIMS);
  const add = (hash: number, weight: number): void => {
    const place = (hash >>> 0) % CODE_VECTOR_DIMS;
    sums[place] = (sums[place] ?? 0) + (hash >= 0 ? weight : -weight);
  };
  const [starts, ends]: [number[], number[]] = [[], []];
  for (let at = 0; at < text.length; at += 1) {
    const from = at;
    // Where the present part of a name like `runBackup` or `run_backup` begins.
    let part = at;
    let before = 0;
    const endPart = (): void => { if (at - part > 1) add(hashOn(PART, text, part, at), 0.8); };
    let end = at;
    for (let code = text.charCodeAt(end); isCapital(code) || isSmallOrDigit(code) || code === UNDERSCORE; code = text.charCodeAt(end)) end += 1;
    if (end === from) continue;
    add(hashOn(TOKEN, text, from, end), 1.2);
    for (; at < end; at += 1) {
      const code = text.charCodeAt(at);
      if (code === UNDERSCORE) {
        endPart();
        part = at + 1;
      } else if (isCapital(code) && isSmallOrDigit(before)) {
        endPart();
        part = at;
      }
      before = code;
    }
    endPart();
    for (let i = from; i + 3 <= Math.min(end, from + 32); i += 1) add(hashOn(TRIGRAM, text, i, i + 3), 0.35);
    starts.push(from);
    ends.push(end);
  }
  for (let i = 1; i < starts.length; i += 1) {
    add(hashOn(hashOn(hashOn(BIGRAM, text, starts[i - 1]!, ends[i - 1]!), '_', 0, 1), text, starts[i]!, ends[i]!), 0.9);
  }
  return normalizeVector(sums, CODE_VECTOR_DIMS);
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
      vectors.push(hashedVector(text));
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

/** An answer that would be the same if it was asked for again. */
class EmbeddingAnswerError extends Error {}

function assertFiniteNumberVector(raw: unknown, label: string): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new EmbeddingAnswerError(`Embedding response invalid: ${label} must be a non-empty numeric array`);
  }
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new EmbeddingAnswerError(`Embedding response invalid: ${label}[${i}] is not a finite number`);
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
 * Gemini, Mistral, or Ollama) with bounded 429 retry handling. A server is given up when it is silent for a minute.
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
        {
          ...(cfg.dnsLookupFn
            ? { dnsLookupFn: cfg.dnsLookupFn }
            : !useRealTransport
              ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
              : {}),
          signal,
        },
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
        let retryable = false;
        let retryAfterMs = 0;
        try {
          const res = await requestUntilSilent(dest.url.host, (stop) => (useRealTransport
            ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { method: 'POST', headers, body, signal: stop })
            : fetcher(dest.url.toString(), { method: 'POST', headers, body, signal: stop, redirect: 'error' })), signal);
          if (res.status >= 300 && res.status < 400) {
            await res.body?.cancel().catch(() => {});
            throw new EmbeddingAnswerError(`Embedding HTTP ${res.status}: refused redirect`);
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
            throw new EmbeddingAnswerError(`Embedding HTTP ${res.status}: ${safeErr}`);
          } else {
            const parsed = await readBoundedJsonStrict(res, 16 * 1024 * 1024, 'Embedding response');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new EmbeddingAnswerError('Embedding response invalid: top-level JSON value must be an object');
            }
            const json = parsed as Record<string, unknown>;
            let rawVectors: number[][] = [];
            if (cfg.id === 'ollama') {
              if (!Array.isArray(json['embeddings'])) {
                throw new EmbeddingAnswerError('Embedding response invalid: missing Ollama embeddings array');
              }
              rawVectors = json['embeddings'].map((entry, idx) =>
                assertFiniteNumberVector(entry, `embeddings[${idx}]`),
              );
            } else if (cfg.id === 'gemini') {
              if (!Array.isArray(json['embeddings'])) {
                throw new EmbeddingAnswerError('Embedding response invalid: missing Gemini embeddings array');
              }
              rawVectors = json['embeddings'].map((entry, idx) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                  throw new EmbeddingAnswerError(`Embedding response invalid: embeddings[${idx}] must be an object`);
                }
                return assertFiniteNumberVector((entry as Record<string, unknown>)['values'], `embeddings[${idx}].values`);
              });
            } else if (Array.isArray(json['data'])) {
              const indexed = json['data'].map((entry, idx) => {
                if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                  throw new EmbeddingAnswerError(`Embedding response invalid: data[${idx}] must be an object`);
                }
                const obj = entry as Record<string, unknown>;
                const rawIndex = obj['index'];
                const order = typeof rawIndex === 'number' && Number.isFinite(rawIndex) ? rawIndex : idx;
                return { order, embedding: assertFiniteNumberVector(obj['embedding'], `data[${idx}].embedding`) };
              });
              indexed.sort((a, b) => a.order - b.order);
              rawVectors = indexed.map((item) => item.embedding);
            } else {
              throw new EmbeddingAnswerError('Embedding response invalid: missing data/embeddings array');
            }
            if (rawVectors.length !== texts.length) {
              throw new EmbeddingAnswerError(`Embedding response count mismatch: expected ${texts.length}, got ${rawVectors.length}`);
            }
            return rawVectors.map((v) => projectToDimensions(v, dims));
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          lastErr = error;
          if (error instanceof EmbeddingAnswerError || signal?.aborted) throw error;
          if (error.name === 'TimeoutError') {
            // A slow computer says nothing before it has worked out all of them, so it gets fewer at a time.
            const half = Math.ceil(texts.length / 2);
            if (half === texts.length) throw error;
            const first = await this.embedBatch(texts.slice(0, half), signal);
            return [...first, ...await this.embedBatch(texts.slice(half), signal)];
          }
          retryable = attempt + 1 < RATE_LIMIT_ATTEMPTS;
          retryAfterMs = Math.min(2_000, 100 * 2 ** attempt);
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
