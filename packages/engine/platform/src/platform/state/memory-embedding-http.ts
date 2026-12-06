import { MEMORY_VECTOR_DIMS as DEFAULT_MEMORY_EMBEDDING_DIMS } from './embedding-dims.js';
import { WELL_KNOWN_LOCAL_ENDPOINTS } from '../providers/well-known-endpoints.js';
import { cancelResponseBody, readBoundedResponseText } from '../utils/bounded-response.js';
import { summarizeError } from '../utils/error-display.js';
import type {
  BatchMemoryEmbeddingProvider,
  MemoryEmbeddingBatchRequest,
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderState,
  MemoryEmbeddingProviderStatus,
  MemoryEmbeddingRequest,
  MemoryEmbeddingResult,
} from './memory-embeddings.js';

type EnvMap = Record<string, string | undefined>;

interface ProviderRuntimeConfig {
  readonly baseUrl: string;
  readonly baseUrlSource: string;
  readonly model: string;
  readonly modelSource: string;
  readonly apiKey?: string | undefined;
  readonly apiKeySource?: string | undefined;
  readonly endpoint: string;
  readonly authMode: 'none' | 'bearer' | 'x-goog-api-key';
  readonly requestedDimensions: number;
  readonly configured: boolean;
  readonly state: MemoryEmbeddingProviderState;
  readonly detail: string;
  readonly metadata: Record<string, unknown>;
}

interface ProviderDefinition {
  readonly id: string;
  readonly label: string;
  readonly local: boolean;
  resolveConfig(env: EnvMap, requestedDimensions: number): ProviderRuntimeConfig;
  buildRequest(config: ProviderRuntimeConfig, request: MemoryEmbeddingRequest): RequestInit & { readonly url: string };
  parseResponse(payload: unknown, request: MemoryEmbeddingRequest, config: ProviderRuntimeConfig): MemoryEmbeddingResult;
  /** The list form of the endpoint: one request body for many texts. */
  buildBatchRequest(config: ProviderRuntimeConfig, request: MemoryEmbeddingBatchRequest): RequestInit & { readonly url: string };
  /** Vectors from a list response, in the order of the texts sent. */
  parseBatchVectors(payload: unknown): readonly (readonly number[])[] | null;
}

interface CreateProviderContext {
  readonly env?: EnvMap | undefined;
  readonly fetchImpl?: EmbeddingFetchLike | undefined;
}

type EmbeddingFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Longest one embedding request may take. */
const EMBEDDING_REQUEST_TIMEOUT_MS = 30_000;
/** Attempts per request when the provider answers 429 (rate limited); other failures are not retried. */
const RATE_LIMIT_ATTEMPTS = 4;
/** Longest single wait a Retry-After may ask for; a longer one fails the request with the provider's reason. */
const RATE_LIMIT_MAX_WAIT_MS = 60_000;

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'text-embedding-3-small';
const DEFAULT_OPENAI_COMPATIBLE_BASE_URL = `${WELL_KNOWN_LOCAL_ENDPOINTS.lmStudio}/v1`;
const DEFAULT_OPENAI_COMPATIBLE_MODEL = 'nomic-embed-text';
const DEFAULT_OLLAMA_BASE_URL = WELL_KNOWN_LOCAL_ENDPOINTS.ollama;
const DEFAULT_OLLAMA_MODEL = 'embeddinggemma';
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_GEMINI_MODEL = 'gemini-embedding-001';
const DEFAULT_MISTRAL_BASE_URL = 'https://api.mistral.ai/v1';
const DEFAULT_MISTRAL_MODEL = 'mistral-embed';

export function createBuiltinMemoryEmbeddingProviders(context: CreateProviderContext = {}): MemoryEmbeddingProvider[] {
  return [
    createHttpEmbeddingProvider(createOpenAIEmbeddingDefinition(), context),
    createHttpEmbeddingProvider(createOpenAICompatibleEmbeddingDefinition(), context),
    createHttpEmbeddingProvider(createGeminiEmbeddingDefinition(), context),
    createHttpEmbeddingProvider(createMistralEmbeddingDefinition(), context),
    createHttpEmbeddingProvider(createOllamaEmbeddingDefinition(), context),
  ];
}

function createHttpEmbeddingProvider(definition: ProviderDefinition, context: CreateProviderContext): BatchMemoryEmbeddingProvider {
  const env = context.env ?? process.env;
  const fetchImpl: EmbeddingFetchLike = context.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const resolveConfigured = (dimensions: number): ProviderRuntimeConfig => {
    const config = definition.resolveConfig(env, dimensions);
    if (!config.configured) throw new Error(config.detail);
    return config;
  };
  const resultMetadata = (config: ProviderRuntimeConfig, metadata: Record<string, unknown> | undefined): Record<string, unknown> => ({
    ...config.metadata,
    ...metadata,
    providerId: definition.id,
    providerLabel: definition.label,
  });
  return {
    capturedInputAdmission: 'per-attempt',
    id: definition.id,
    label: definition.label,
    dimensions: DEFAULT_MEMORY_EMBEDDING_DIMS,
    local: definition.local,
    model: () => definition.resolveConfig(env, DEFAULT_MEMORY_EMBEDDING_DIMS).model,
    async embed(request: MemoryEmbeddingRequest): Promise<MemoryEmbeddingResult> {
      request.signal?.throwIfAborted();
      const config = resolveConfigured(request.dimensions);
      const payload = await postEmbeddingRequest(fetchImpl, definition, definition.buildRequest(config, request), request);
      const result = definition.parseResponse(payload, request, config);
      return {
        vector: result.vector,
        dimensions: result.dimensions,
        modelId: result.modelId ?? config.model,
        metadata: resultMetadata(config, result.metadata),
      };
    },
    async embedMany(request: MemoryEmbeddingBatchRequest): Promise<MemoryEmbeddingResult[]> {
      request.signal?.throwIfAborted();
      if (request.texts.length === 0) return [];
      const config = resolveConfigured(request.dimensions);
      const payload = await postEmbeddingRequest(fetchImpl, definition, definition.buildBatchRequest(config, request), request);
      const vectors = definition.parseBatchVectors(payload);
      if (!vectors || vectors.length !== request.texts.length) {
        throw new Error(`${definition.label} response from ${config.endpoint} held ${vectors?.length ?? 0} vectors for ${request.texts.length} texts`);
      }
      const modelId = extractModelId(payload) ?? config.model;
      return vectors.map((vector) => {
        if (vector.length < request.dimensions) {
          throw new Error(`Embeddings response from ${config.endpoint} has ${vector.length} dimensions, fewer than the ${request.dimensions} the memory index stores. Use an embedding model that returns at least ${request.dimensions}.`);
        }
        return {
          vector,
          dimensions: vector.length,
          modelId,
          metadata: resultMetadata(config, { requestedDimensions: request.dimensions, responseDimensions: vector.length, batchSize: request.texts.length }),
        };
      });
    },
    async status(): Promise<MemoryEmbeddingProviderStatus> {
      const config = definition.resolveConfig(env, DEFAULT_MEMORY_EMBEDDING_DIMS);
      return {
        id: definition.id,
        label: definition.label,
        state: config.state,
        dimensions: DEFAULT_MEMORY_EMBEDDING_DIMS,
        configured: config.configured,
        deterministic: false,
        detail: config.detail,
        metadata: {
          ...config.metadata,
          local: definition.local,
          hasSyncEmbed: false,
          hasAsyncEmbed: true,
          hasBatchEmbed: true,
        },
      };
    },
  };
}

/**
 * Send one embedding request and return its JSON. A 429 is the provider asking
 * for time, not a failure: the request is sent again after its Retry-After (or
 * 1, 2, 4 s without one), up to RATE_LIMIT_ATTEMPTS attempts, and the caller's
 * signal ends the wait. `beforeAttempt` runs immediately before every attempt.
 * Redirects are never followed (an Authorization or API-key header would go
 * with them), and every attempt is bounded by EMBEDDING_REQUEST_TIMEOUT_MS even
 * when the caller also supplies an AbortSignal.
 */
async function postEmbeddingRequest(
  fetchImpl: EmbeddingFetchLike,
  definition: ProviderDefinition,
  built: RequestInit & { readonly url: string },
  request: { readonly signal?: AbortSignal | undefined; readonly beforeAttempt?: (() => void | Promise<void>) | undefined },
): Promise<unknown> {
  const { url, ...init } = built;
  for (let attempt = 1; ; attempt++) {
    const check = request.beforeAttempt?.();
    if (check !== undefined) await check;
    request.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(EMBEDDING_REQUEST_TIMEOUT_MS);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal, redirect: 'error' });
    } catch (error) {
      // Our own deadline, not the caller's: name the provider and the limit instead of a bare abort.
      if (timeout.aborted && !request.signal?.aborted) {
        throw new Error(`Embedding provider ${definition.id} did not answer within ${EMBEDDING_REQUEST_TIMEOUT_MS / 1_000} s (${url}); nothing was embedded. Check that the provider is reachable, then retry.`, { cause: error });
      }
      throw error;
    }
    if (response.status === 429 && attempt < RATE_LIMIT_ATTEMPTS) {
      const waitMs = retryAfterMs(response.headers.get('retry-after')) ?? 1_000 * 2 ** (attempt - 1);
      if (waitMs <= RATE_LIMIT_MAX_WAIT_MS) {
        await response.body?.cancel().catch(() => {});
        await waitFor(waitMs, request.signal);
        continue;
      }
    }
    try {
      return await readJsonResponse(response, url, definition.id);
    } catch (error) {
      if (timeout.aborted && !request.signal?.aborted) {
        throw new Error(`Embedding provider ${definition.id} did not answer within ${EMBEDDING_REQUEST_TIMEOUT_MS / 1_000} s (${url}); nothing was embedded. Check that the provider is reachable, then retry.`, { cause: error });
      }
      throw error;
    }
  }
}

/** Retry-After as delay-seconds or an HTTP date; undefined when absent or unreadable. */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function waitFor(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** `data: [{ index, embedding }]` (OpenAI shape), in `index` order. */
function parseIndexedDataVectors(payload: unknown): number[][] | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as Record<string, unknown>).data;
  if (!Array.isArray(data)) return null;
  const entries = data.map((entry, position) => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    return { index: typeof record.index === 'number' ? record.index : position, vector: findNumericArray(record.embedding) };
  });
  if (entries.some(entry => entry.vector === null)) return null;
  return entries.sort((a, b) => a.index - b.index).map(entry => entry.vector!);
}

/** `embeddings: [[...], ...]` (Ollama) or `embeddings: [{ values }]` (Gemini batch). */
function parseEmbeddingsListVectors(payload: unknown): number[][] | null {
  if (!payload || typeof payload !== 'object') return null;
  const list = (payload as Record<string, unknown>).embeddings;
  if (!Array.isArray(list)) return null;
  const vectors = list.map(entry => findNumericArray(entry) ?? (entry && typeof entry === 'object' ? findNumericArray((entry as Record<string, unknown>).values) : null));
  return vectors.every((vector): vector is number[] => vector !== null) ? vectors : null;
}

function createOpenAIEmbeddingDefinition(): ProviderDefinition {
  return {
    id: 'openai',
    label: 'OpenAI Embeddings',
    local: false,
    resolveConfig(env, requestedDimensions) {
      const baseUrl = pickEnv(env, ['OPENAI_BASE_URL', 'OPENAI_API_BASE'], DEFAULT_OPENAI_BASE_URL);
      const model = pickEnv(env, ['OPENAI_EMBEDDING_MODEL'], DEFAULT_OPENAI_MODEL);
      const apiKey = pickEnv(env, ['OPENAI_API_KEY', 'OPENAI_KEY'], '');
      const configured = Boolean(apiKey.value);
      const state: MemoryEmbeddingProviderState = configured ? 'healthy' : 'degraded';
      return {
        baseUrl: baseUrl.value,
        baseUrlSource: baseUrl.source,
        model: model.value,
        modelSource: model.source,
        apiKey: apiKey.value || undefined,
        apiKeySource: apiKey.source || undefined,
        endpoint: joinUrl(baseUrl.value, 'embeddings'),
        authMode: 'bearer',
        requestedDimensions,
        configured,
        state,
        detail: configured
          ? `POST ${joinUrl(baseUrl.value, 'embeddings')} with model ${model.value}`
          : `Set OPENAI_API_KEY to enable the OpenAI embeddings provider (${joinUrl(baseUrl.value, 'embeddings')}).`,
        metadata: {
          providerKind: 'openai',
          baseUrl: baseUrl.value,
          baseUrlSource: baseUrl.source,
          model: model.value,
          modelSource: model.source,
          apiKeyConfigured: Boolean(apiKey.value),
          apiKeySource: apiKey.source || null,
          authMode: 'bearer',
          endpoint: joinUrl(baseUrl.value, 'embeddings'),
          supportsDimensionsParam: true,
          requestedDimensions,
        },
      };
    },
    buildRequest(config, request) {
      return {
        url: config.endpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${config.apiKey ?? ''}`,
        },
        body: JSON.stringify({
          model: config.model,
          input: request.text,
          dimensions: request.dimensions,
          encoding_format: 'float',
        }),
      };
    },
    buildBatchRequest(config, request) {
      return {
        url: config.endpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${config.apiKey ?? ''}`,
        },
        body: JSON.stringify({ model: config.model, input: request.texts, dimensions: request.dimensions, encoding_format: 'float' }),
      };
    },
    parseBatchVectors: parseIndexedDataVectors,
    parseResponse(payload, request, config) {
      const vector = extractEmbeddingVector(payload);
      if (!vector) {
        throw new Error(`OpenAI embeddings response from ${config.endpoint} did not include a vector`);
      }
      assertResponseLength(vector, request, config.endpoint);
      return {
        vector,
        dimensions: vector.length || request.dimensions,
        modelId: extractModelId(payload) ?? config.model,
        metadata: {
          providerKind: 'openai',
          endpoint: config.endpoint,
          model: config.model,
          requestedDimensions: request.dimensions,
          responseDimensions: vector.length,
        },
      };
    },
  };
}

function createOpenAICompatibleEmbeddingDefinition(): ProviderDefinition {
  return {
    id: 'openai-compatible',
    label: 'OpenAI-Compatible / LM Studio Embeddings',
    local: true,
    resolveConfig(env, requestedDimensions) {
      const baseUrl = pickEnv(
        env,
        ['LM_STUDIO_BASE_URL', 'OPENAI_COMPATIBLE_BASE_URL', 'OPENAI_COMPAT_BASE_URL'],
        DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
      );
      const model = pickEnv(
        env,
        ['LM_STUDIO_EMBEDDING_MODEL', 'OPENAI_COMPATIBLE_EMBEDDING_MODEL', 'OPENAI_COMPAT_EMBEDDING_MODEL'],
        DEFAULT_OPENAI_COMPATIBLE_MODEL,
      );
      const apiKey = pickEnv(
        env,
        ['LM_STUDIO_API_KEY', 'OPENAI_COMPATIBLE_API_KEY', 'OPENAI_COMPAT_API_KEY'],
        '',
      );
      const endpoint = joinUrl(baseUrl.value, 'embeddings');
      // The built-in endpoint and model are a valid setup, so the provider is
      // always configured; the detail says when nothing was chosen.
      const onDefaults = baseUrl.source === 'default' && model.source === 'default';
      return {
        baseUrl: baseUrl.value,
        baseUrlSource: baseUrl.source,
        model: model.value,
        modelSource: model.source,
        apiKey: apiKey.value || undefined,
        apiKeySource: apiKey.source || undefined,
        endpoint,
        authMode: 'bearer',
        requestedDimensions,
        configured: true,
        state: 'healthy',
        detail: onDefaults
          ? `POST ${endpoint} with model ${model.value} (built-in default endpoint, not contacted until the first embed; set LM_STUDIO_BASE_URL / OPENAI_COMPATIBLE_EMBEDDING_MODEL to change it)`
          : `POST ${endpoint} with model ${model.value}`,
        metadata: {
          providerKind: 'openai-compatible',
          baseUrl: baseUrl.value,
          baseUrlSource: baseUrl.source,
          model: model.value,
          modelSource: model.source,
          apiKeyConfigured: Boolean(apiKey.value),
          apiKeySource: apiKey.source || null,
          authMode: apiKey.value ? 'bearer' : 'none',
          endpoint,
          supportsDimensionsParam: false,
          requestedDimensions,
        },
      };
    },
    buildRequest(config, request) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (config.apiKey) {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }
      return {
        url: config.endpoint,
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          input: request.text,
          encoding_format: 'float',
        }),
      };
    },
    buildBatchRequest(config, request) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
      return {
        url: config.endpoint,
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config.model, input: request.texts, encoding_format: 'float' }),
      };
    },
    parseBatchVectors: parseIndexedDataVectors,
    parseResponse(payload, request, config) {
      const vector = extractEmbeddingVector(payload);
      if (!vector) {
        throw new Error(`OpenAI-compatible embeddings response from ${config.endpoint} did not include a vector`);
      }
      assertResponseLength(vector, request, config.endpoint);
      return {
        vector,
        dimensions: vector.length || request.dimensions,
        modelId: extractModelId(payload) ?? config.model,
        metadata: {
          providerKind: 'openai-compatible',
          endpoint: config.endpoint,
          model: config.model,
          requestedDimensions: request.dimensions,
          responseDimensions: vector.length,
        },
      };
    },
  };
}

function createGeminiEmbeddingDefinition(): ProviderDefinition {
  return {
    id: 'gemini',
    label: 'Gemini Embeddings',
    local: false,
    resolveConfig(env, requestedDimensions) {
      const baseUrl = pickEnv(env, ['GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'], DEFAULT_GEMINI_BASE_URL);
      const model = pickEnv(env, ['GEMINI_EMBEDDING_MODEL'], DEFAULT_GEMINI_MODEL);
      const apiKey = pickEnv(env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], '');
      const endpoint = joinUrl(baseUrl.value, `models/${encodeURIComponent(model.value)}:embedContent`);
      const configured = Boolean(apiKey.value);
      const state: MemoryEmbeddingProviderState = configured ? 'healthy' : 'degraded';
      return {
        baseUrl: baseUrl.value,
        baseUrlSource: baseUrl.source,
        model: model.value,
        modelSource: model.source,
        apiKey: apiKey.value || undefined,
        apiKeySource: apiKey.source || undefined,
        endpoint,
        authMode: 'x-goog-api-key',
        requestedDimensions,
        configured,
        state,
        detail: configured
          ? `POST ${endpoint} with model ${model.value}`
          : `Set GEMINI_API_KEY to enable Gemini embeddings (${endpoint}).`,
        metadata: {
          providerKind: 'gemini',
          baseUrl: baseUrl.value,
          baseUrlSource: baseUrl.source,
          model: model.value,
          modelSource: model.source,
          apiKeyConfigured: Boolean(apiKey.value),
          apiKeySource: apiKey.source || null,
          authMode: 'x-goog-api-key',
          endpoint,
          supportsDimensionsParam: true,
          requestedDimensions,
        },
      };
    },
    buildRequest(config, request) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (config.apiKey) {
        headers['x-goog-api-key'] = config.apiKey;
      }
      return {
        url: config.endpoint,
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: `models/${config.model}`,
          content: {
            parts: [{ text: request.text }],
          },
          taskType: request.usage === 'query'
            ? 'RETRIEVAL_QUERY'
            : request.usage === 'record'
              ? 'RETRIEVAL_DOCUMENT'
              : undefined,
          outputDimensionality: request.dimensions,
        }),
      };
    },
    buildBatchRequest(config, request) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (config.apiKey) headers['x-goog-api-key'] = config.apiKey;
      const taskType = request.usage === 'query' ? 'RETRIEVAL_QUERY' : request.usage === 'record' ? 'RETRIEVAL_DOCUMENT' : undefined;
      return {
        // The list form of embedContent is batchEmbedContents on the same model.
        url: config.endpoint.replace(/:embedContent$/, ':batchEmbedContents'),
        method: 'POST',
        headers,
        body: JSON.stringify({
          requests: request.texts.map(text => ({
            model: `models/${config.model}`,
            content: { parts: [{ text }] },
            taskType,
            outputDimensionality: request.dimensions,
          })),
        }),
      };
    },
    parseBatchVectors: parseEmbeddingsListVectors,
    parseResponse(payload, request, config) {
      const vector = extractEmbeddingVector(payload);
      if (!vector) {
        throw new Error(`Gemini embeddings response from ${config.endpoint} did not include a vector`);
      }
      assertResponseLength(vector, request, config.endpoint);
      return {
        vector,
        dimensions: vector.length || request.dimensions,
        modelId: extractModelId(payload) ?? config.model,
        metadata: {
          providerKind: 'gemini',
          endpoint: config.endpoint,
          model: config.model,
          requestedDimensions: request.dimensions,
          responseDimensions: vector.length,
        },
      };
    },
  };
}

function createMistralEmbeddingDefinition(): ProviderDefinition {
  return {
    id: 'mistral',
    label: 'Mistral Embeddings',
    local: false,
    resolveConfig(env, requestedDimensions) {
      const baseUrl = pickEnv(env, ['MISTRAL_BASE_URL'], DEFAULT_MISTRAL_BASE_URL);
      const model = pickEnv(env, ['MISTRAL_EMBEDDING_MODEL'], DEFAULT_MISTRAL_MODEL);
      const apiKey = pickEnv(env, ['MISTRAL_API_KEY'], '');
      const endpoint = joinUrl(baseUrl.value, 'embeddings');
      const configured = Boolean(apiKey.value);
      const state: MemoryEmbeddingProviderState = configured ? 'healthy' : 'degraded';
      return {
        baseUrl: baseUrl.value,
        baseUrlSource: baseUrl.source,
        model: model.value,
        modelSource: model.source,
        apiKey: apiKey.value || undefined,
        apiKeySource: apiKey.source || undefined,
        endpoint,
        authMode: 'bearer',
        requestedDimensions,
        configured,
        state,
        detail: configured
          ? `POST ${endpoint} with model ${model.value}`
          : `Set MISTRAL_API_KEY to enable Mistral embeddings (${endpoint}).`,
        metadata: {
          providerKind: 'mistral',
          baseUrl: baseUrl.value,
          baseUrlSource: baseUrl.source,
          model: model.value,
          modelSource: model.source,
          apiKeyConfigured: Boolean(apiKey.value),
          apiKeySource: apiKey.source || null,
          authMode: 'bearer',
          endpoint,
          supportsDimensionsParam: false,
          requestedDimensions,
        },
      };
    },
    buildRequest(config, request) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${config.apiKey ?? ''}`,
      };
      return {
        url: config.endpoint,
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          input: request.text,
          encoding_format: 'float',
        }),
      };
    },
    buildBatchRequest(config, request) {
      return {
        url: config.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${config.apiKey ?? ''}` },
        body: JSON.stringify({ model: config.model, input: request.texts, encoding_format: 'float' }),
      };
    },
    parseBatchVectors: parseIndexedDataVectors,
    parseResponse(payload, request, config) {
      const vector = extractEmbeddingVector(payload);
      if (!vector) {
        throw new Error(`Mistral embeddings response from ${config.endpoint} did not include a vector`);
      }
      assertResponseLength(vector, request, config.endpoint);
      return {
        vector,
        dimensions: vector.length || request.dimensions,
        modelId: extractModelId(payload) ?? config.model,
        metadata: {
          providerKind: 'mistral',
          endpoint: config.endpoint,
          model: config.model,
          requestedDimensions: request.dimensions,
          responseDimensions: vector.length,
        },
      };
    },
  };
}

function createOllamaEmbeddingDefinition(): ProviderDefinition {
  return {
    id: 'ollama',
    label: 'Ollama Embeddings',
    local: true,
    resolveConfig(env, requestedDimensions) {
      const baseUrl = pickEnv(env, ['OLLAMA_BASE_URL', 'OLLAMA_HOST'], DEFAULT_OLLAMA_BASE_URL);
      const model = pickEnv(env, ['OLLAMA_EMBEDDING_MODEL'], DEFAULT_OLLAMA_MODEL);
      const endpoint = joinUrl(baseUrl.value, 'api/embed');
      // The built-in endpoint and model are a valid setup, so the provider is
      // always configured; the detail says when nothing was chosen.
      const onDefaults = baseUrl.source === 'default' && model.source === 'default';
      return {
        baseUrl: baseUrl.value,
        baseUrlSource: baseUrl.source,
        model: model.value,
        modelSource: model.source,
        endpoint,
        authMode: 'none',
        requestedDimensions,
        configured: true,
        state: 'healthy',
        detail: onDefaults
          ? `POST ${endpoint} with model ${model.value} (built-in default endpoint, not contacted until the first embed; set OLLAMA_BASE_URL / OLLAMA_EMBEDDING_MODEL to change it)`
          : `POST ${endpoint} with model ${model.value}`,
        metadata: {
          providerKind: 'ollama',
          baseUrl: baseUrl.value,
          baseUrlSource: baseUrl.source,
          model: model.value,
          modelSource: model.source,
          authMode: 'none',
          endpoint,
          supportsDimensionsParam: false,
          requestedDimensions,
        },
      };
    },
    buildRequest(config, request) {
      return {
        url: config.endpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          input: request.text,
        }),
      };
    },
    buildBatchRequest(config, request) {
      return {
        url: config.endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ model: config.model, input: request.texts }),
      };
    },
    parseBatchVectors: parseEmbeddingsListVectors,
    parseResponse(payload, request, config) {
      const vector = extractEmbeddingVector(payload);
      if (!vector) {
        throw new Error(`Ollama embeddings response from ${config.endpoint} did not include a vector`);
      }
      assertResponseLength(vector, request, config.endpoint);
      return {
        vector,
        dimensions: vector.length || request.dimensions,
        modelId: extractModelId(payload) ?? config.model,
        metadata: {
          providerKind: 'ollama',
          endpoint: config.endpoint,
          model: config.model,
          requestedDimensions: request.dimensions,
          responseDimensions: vector.length,
        },
      };
    },
  };
}

function pickEnv(env: EnvMap, keys: readonly string[], fallback: string): { readonly value: string; readonly source: string } {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return { value, source: key };
  }
  return { value: fallback, source: 'default' };
}

/**
 * A response shorter than the requested size cannot be used: padding it with
 * zeros would index vectors that mean something else. A longer one is cut to
 * the requested size, which is sound only for models trained for truncation;
 * the registry doctor says so for providers that ignore the size parameter.
 */
function assertResponseLength(vector: readonly number[], request: MemoryEmbeddingRequest, endpoint: string): void {
  if (vector.length < request.dimensions) {
    throw new Error(`Embeddings response from ${endpoint} has ${vector.length} dimensions, fewer than the ${request.dimensions} the memory index stores. Use an embedding model that returns at least ${request.dimensions}.`);
  }
}

function joinUrl(baseUrl: string, suffix: string): string {
  // A host written without a scheme (OLLAMA_HOST=127.0.0.1:11434) is plain http.
  const trimmed = baseUrl.trim();
  const rawBase = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47 /* '/' */) baseEnd -= 1;
  const base = baseEnd === rawBase.length ? rawBase : rawBase.slice(0, baseEnd);
  const tail = suffix.trim().replace(/^\/+/, '');
  return `${base}/${tail}`;
}

async function readJsonResponse(response: Response, endpoint: string, providerId: string): Promise<unknown> {
  if (!response.ok) {
    const text = await readBoundedResponseText(response, 64 * 1024, `${providerId} embeddings`).catch(async () => {
      await cancelResponseBody(response);
      return '';
    });
    const excerpt = text.slice(0, 500).trim();
    throw new Error(`${providerId} embeddings request to ${endpoint} failed with ${response.status} ${response.statusText}${excerpt ? `: ${excerpt}` : ''}`);
  }
  const text = await readBoundedResponseText(response, 16 * 1024 * 1024, `${providerId} embeddings`);

  if (!text.trim()) {
    throw new Error(`${providerId} embeddings request to ${endpoint} returned an empty response`);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${providerId} embeddings request to ${endpoint} returned invalid JSON: ${summarizeError(error)}`);
  }
}

function extractEmbeddingVector(payload: unknown): number[] | null {
  if (Array.isArray(payload)) {
    const direct = findNumericArray(payload);
    if (direct) return direct;
    for (const entry of payload) {
      const embedded = extractEmbeddingVector(entry);
      if (embedded) return embedded;
    }
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;

  const direct = findNumericArray(record.embedding);
  if (direct) return direct;
  if (record.embedding && typeof record.embedding === 'object') {
    const nestedEmbedding = extractEmbeddingVector(record.embedding);
    if (nestedEmbedding) return nestedEmbedding;
  }

  const values = findNumericArray(record.values);
  if (values) return values;
  if (record.values && typeof record.values === 'object') {
    const nestedValues = extractEmbeddingVector(record.values);
    if (nestedValues) return nestedValues;
  }

  const vector = findNumericArray(record.vector);
  if (vector) return vector;
  if (record.vector && typeof record.vector === 'object') {
    const nestedVector = extractEmbeddingVector(record.vector);
    if (nestedVector) return nestedVector;
  }

  const data = record.data;
  if (Array.isArray(data)) {
    for (const entry of data) {
      const embedded = extractEmbeddingVector(entry);
      if (embedded) return embedded;
    }
  }

  const embeddings = record.embeddings;
  if (Array.isArray(embeddings)) {
    for (const entry of embeddings) {
      const embedded = extractEmbeddingVector(entry);
      if (embedded) return embedded;
    }
  }
  if (record.embeddings && typeof record.embeddings === 'object') {
    const nestedEmbeddings = extractEmbeddingVector(record.embeddings);
    if (nestedEmbeddings) return nestedEmbeddings;
  }

  const nested = record.result ?? record.embeddingResult ?? record.output;
  if (nested && typeof nested === 'object') {
    const embedded = extractEmbeddingVector(nested);
    if (embedded) return embedded;
  }

  return null;
}

function findNumericArray(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (value.every((item) => typeof item === 'number')) {
    return value.map((item) => Number(item));
  }
  if (value.every((item) => typeof item === 'string' && item.trim().length > 0 && Number.isFinite(Number(item)))) {
    return value.map((item) => Number(item));
  }
  return null;
}

function extractModelId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.model === 'string' && record.model.trim()) return record.model;
  if (typeof record.modelId === 'string' && record.modelId.trim()) return record.modelId;
  if (typeof record.model_name === 'string' && record.model_name.trim()) return record.model_name;
  return undefined;
}
