import { redactLocalText } from '@goodvibes/redaction';
import {
  Pace,
  readBoundedJsonStrict,
  readBoundedTextStream,
  requestFromService,
  resolveSafeServiceDestination,
  SILENCE_MS,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { CODE_VECTOR_DIMS, normalizeVector } from './sqlite-vec-loader.ts';
import { firstChars, foldSearchText, unrefTimer } from '@goodvibes/contracts';

/**
 * Shared 384-dim embedding provider registry with deterministic hashed fallback and HTTP batch
 * providers (OpenAI, OpenAI-compatible/LM Studio, Gemini, Mistral, Ollama),
 * lifted from `main@0793f5bee:platform/state/memory-embeddings.ts`.
 */

/** So often a request is made that fails without a reason that would hold the next time too. */
const TRIES = 4;
/** Who waits for the answer to a search waits no longer than this for a provider that wants a break. */
export const SHORT_BREAK_MS = 5_000;
/** When a provider doesn't say how long, the breaks double up to this. */
const LONGEST_OWN_BREAK_MS = 60_000;
/** A longer break goes by the clock, also when the computer sleeps meanwhile. */
const LOOKED_AT_CLOCK_MS = 30_000;
/** A provider that is this quick can take twice as many texts before it counts as silent. */
const QUICK_MS = SILENCE_MS / 4;

/** The provider was asked too often, or has too much to do. */
export interface EmbeddingBreak {
  readonly until: number;
  /** In a sentence without its full stop. */
  readonly why: string;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimensions: number;
  /** True for real semantic neural embedding models; false for deterministic lexical hash fallback. */
  readonly semanticRetrievalAvailable: boolean;
  /**
   * `onBreak` is for work that has time: when the provider wants a break, it waits as long as that says, however often. It
   * is told of each break, and without one when that is over. Without it, a long break is an error.
   */
  embedBatch(texts: readonly string[], signal?: AbortSignal, onBreak?: (pause: EmbeddingBreak | undefined) => void): Promise<readonly (readonly number[])[]>;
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

/** An answer that would be the same if it was asked for again. `mayBeTooMuch`: for fewer texts it could be another one. */
class EmbeddingAnswerError extends Error {
  constructor(message: string, readonly mayBeTooMuch = false) {
    super(message);
  }
}

/** The provider takes no more for now. `waitMs`: how long, when it says so. */
class EmbeddingBreakError extends Error {
  constructor(message: string, readonly waitMs: number | undefined) {
    super(message);
  }
}

/** What an answer says that is no vector: the sentence for people, when there is one. */
function messageIn(said: string): string {
  try {
    const parsed: unknown = JSON.parse(said);
    if (!parsed || typeof parsed !== 'object') return said;
    const { error, message } = parsed as { readonly error?: unknown; readonly message?: unknown };
    const inError: unknown = error && typeof error === 'object' ? (error as { readonly message?: unknown }).message : error;
    return [inError, message].find((one): one is string => typeof one === 'string' && one !== '') ?? said;
  } catch {
    return said;
  }
}

/** How long a provider says to wait: in its headers, or as Gemini and OpenAI do in what they say. */
function breakIn(headers: Headers, said: string): number | undefined {
  const inMs = Number(headers.get('retry-after-ms'));
  if (inMs > 0) return inMs;
  const after = headers.get('retry-after')?.trim() ?? '';
  const inHeader = /^\d{1,9}(?:\.\d+)?$/.test(after) ? Number(after) * 1_000 : Date.parse(after) - Date.now();
  if (inHeader > 0) return inHeader;
  const delay = Number(/"retryDelay"\s*:\s*"(\d{1,9}(?:\.\d+)?)s"/.exec(said)?.[1]);
  if (delay > 0) return delay * 1_000;
  const [, hours = 0, minutes = 0, count = 0, unit] = /\b(?:try again|retry) in (?:(\d{1,4})h)?(?:(\d{1,6})m(?!s))?(?:(\d{1,9}(?:\.\d+)?)(ms|s)\b)?/i.exec(said) ?? [];
  const inWords = (Number(hours) * 60 + Number(minutes)) * 60_000 + Number(count) * (unit?.toLowerCase() === 'ms' ? 1 : 1_000);
  return inWords > 0 ? inWords : undefined;
}

/** A provider that isn't paid says 429 too. That doesn't pass by itself. */
const UNPAID = /insufficient_quota|billing|out of credits|credit balance|payment required/i;

/** With the day when that is not today. */
function clockText(time: number): string {
  const at = new Date(time);
  return at.toDateString() === new Date().toDateString() ? at.toLocaleTimeString([], { timeStyle: 'medium' }) : at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export const breakText = ({ until, why }: EmbeddingBreak): string => `The embedding provider takes no more until ${clockText(until)}: ${why}.`;

/** Fails when it is stopped. */
async function waitUntil(until: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  for (let left = until - Date.now(); left > 0; left = until - Date.now()) {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, Math.min(left, LOOKED_AT_CLOCK_MS));
    unrefTimer(timer);
    const stop = (): void => resolve();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
    signal?.throwIfAborted();
  }
}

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

/** The vectors in an answer, in the order of the texts. */
function vectorsIn(id: HttpEmbeddingProviderConfig['id'], answer: unknown, count: number): readonly number[][] {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
    throw new EmbeddingAnswerError('Embedding response invalid: top-level JSON value must be an object');
  }
  const json = answer as Record<string, unknown>;
  let rawVectors: number[][] = [];
  if (id === 'ollama') {
    if (!Array.isArray(json['embeddings'])) {
      throw new EmbeddingAnswerError('Embedding response invalid: missing Ollama embeddings array');
    }
    rawVectors = json['embeddings'].map((entry, idx) =>
      assertFiniteNumberVector(entry, `embeddings[${idx}]`),
    );
  } else if (id === 'gemini') {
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
  if (rawVectors.length !== count) {
    throw new EmbeddingAnswerError(`Embedding response count mismatch: expected ${count}, got ${rawVectors.length}`);
  }
  return rawVectors;
}

/**
 * Create an SSRF-hardened HTTP batch embedding provider (OpenAI, OpenAI-compatible/LM Studio,
 * Gemini, Mistral, or Ollama). A request may take as long as something still comes.
 */
export function createHttpEmbeddingProvider(cfg: HttpEmbeddingProviderConfig): EmbeddingProvider {
  const dims = cfg.dimensions ?? CODE_VECTOR_DIMS;
  if (!Number.isInteger(dims) || dims < 1 || dims > 16_384) {
    throw new RangeError(`Invalid embedding dimensions: ${String(cfg.dimensions)} (expected integer 1..16384)`);
  }
  const fetcher = cfg.fetchImpl ?? fetch;
  const cleanBase = cfg.baseUrl.replace(/\/+$/, '');

  /** A provider on a slow computer says nothing for a long time while it makes the vectors of many texts. */
  let mostInTime = Infinity;

  const embedBatch: EmbeddingProvider['embedBatch'] = async (texts, signal, onBreak) => {
    if (texts.length === 0) return [];
    const inPieces = async (size: number): Promise<readonly (readonly number[])[]> => {
      const vectors: (readonly number[])[] = [];
      for (let from = 0; from < texts.length; from += size) vectors.push(...await embedBatch(texts.slice(from, from + size), signal, onBreak));
      return vectors;
    };
    if (texts.length > mostInTime) return inPieces(mostInTime);
    const endpoint =
      cfg.id === 'ollama'
        ? `${cleanBase}/api/embed`
        : cfg.id === 'gemini'
          ? `${cleanBase}/v1beta/models/${encodeURIComponent(cfg.model)}:batchEmbedContents`
          : `${cleanBase}/embeddings`;

    const resolveAddress = (): ReturnType<typeof resolveSafeServiceDestination> => resolveSafeServiceDestination(endpoint, 'embedding provider URL', {
      ...(cfg.dnsLookupFn
        ? { dnsLookupFn: cfg.dnsLookupFn }
        : fetcher !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal,
    });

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

    const ask = async ({ url, addresses }: Awaited<ReturnType<typeof resolveAddress>>): Promise<readonly number[][]> => {
      const res = await requestFromService(`The provider ${cfg.id}`, url, { method: 'POST', headers, body, addresses, fetchImpl: fetcher, stop: signal });
      const { status } = res;
      if (status >= 300 && status < 400) {
        await res.body?.cancel().catch(() => {});
        throw new EmbeddingAnswerError(`Embedding HTTP ${status}: refused redirect`);
      }
      if (res.ok) return vectorsIn(cfg.id, await readBoundedJsonStrict(res, 16 * 1024 * 1024, 'Embedding response'), texts.length);
      const { text } = await readBoundedTextStream(res, 16 * 1024).catch(async () => {
        await res.body?.cancel().catch(() => {});
        return { text: '' };
      });
      const said = redactLocalText(messageIn(text), cfg.apiKey ? [cfg.apiKey] : undefined).replace(/\s+/g, ' ').trim();
      const why = said ? `Embedding HTTP ${status}: ${firstChars(said, 240).replace(/\.$/, '')}` : `Embedding HTTP ${status}`;
      const waitMs = breakIn(res.headers, text);
      const isUnpaid = status === 429 && waitMs === undefined && UNPAID.test(text);
      // 503 and 529: it has too much to do.
      if (!isUnpaid && ([429, 503, 529].includes(status) || (status >= 500 && waitMs !== undefined))) throw new EmbeddingBreakError(why, waitMs);
      if (status >= 500 || status === 408) throw new Error(why);
      throw new EmbeddingAnswerError(why, status === 400 || status === 413 || status === 422);
    };

    let address = await resolveAddress();
    let [failures, breaks] = [0, 0];
    for (;;) {
      const askedAt = Date.now();
      try {
        const vectors = (await ask(address)).map((vector) => projectToDimensions(vector, dims));
        if (texts.length >= mostInTime && Date.now() - askedAt < QUICK_MS) mostInTime *= 2;
        return vectors;
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof EmbeddingBreakError) {
          breaks += 1;
          const waitMs = err.waitMs ?? Math.min(LONGEST_OWN_BREAK_MS, (onBreak ? 500 : 50) * 2 ** breaks);
          const until = Date.now() + waitMs;
          if (!onBreak && waitMs > SHORT_BREAK_MS) throw new Error(`${err.message}. It takes no more until ${clockText(until)}`);
          if (!onBreak && breaks === TRIES) throw err;
          onBreak?.({ until, why: err.message });
          try {
            await waitUntil(until, signal);
          } finally {
            onBreak?.(undefined);
          }
          address = await resolveAddress();
          continue;
        }
        const isSilent = err instanceof Error && err.name === 'TimeoutError';
        const half = Math.ceil(texts.length / 2);
        if (isSilent) mostInTime = Math.min(mostInTime, half);
        if (texts.length > 1 && (isSilent || (err instanceof EmbeddingAnswerError && err.mayBeTooMuch))) return inPieces(half);
        failures += 1;
        if (isSilent || err instanceof EmbeddingAnswerError || failures === TRIES) throw err;
        await waitUntil(Date.now() + 50 * 2 ** failures, signal);
      }
    }
  };
  return { id: cfg.id, model: cfg.model, dimensions: dims, semanticRetrievalAvailable: true, embedBatch };
}

export class EmbeddingProviderRegistry {
  private readonly providers = new Map<string, EmbeddingProvider>();
  private activeId: string;
  private use = new AbortController();

  constructor(defaultProvider: EmbeddingProvider = HASHED_EMBEDDING_PROVIDER) {
    this.providers.set(defaultProvider.id, defaultProvider);
    this.activeId = defaultProvider.id;
  }

  register(provider: EmbeddingProvider, makeActive = false): void {
    const former = this.getActive();
    this.providers.set(provider.id, provider);
    if (makeActive) this.activeId = provider.id;
    this.endUseOf(former);
  }

  setActive(id: string): void {
    if (!this.providers.has(id)) throw new Error(`Unknown embedding provider "${id}"`);
    const former = this.getActive();
    this.activeId = id;
    this.endUseOf(former);
  }

  getActive(): EmbeddingProvider {
    return this.providers.get(this.activeId) ?? HASHED_EMBEDDING_PROVIDER;
  }

  /** Aborted when another provider takes the place of the active one, or the same with another key or address. */
  get inUse(): AbortSignal {
    return this.use.signal;
  }

  private endUseOf(former: EmbeddingProvider): void {
    if (this.getActive() === former) return;
    this.use.abort();
    this.use = new AbortController();
  }

  list(): EmbeddingProvider[] {
    return [...this.providers.values()];
  }
}
