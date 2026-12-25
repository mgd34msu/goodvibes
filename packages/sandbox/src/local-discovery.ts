import { unrefTimer } from './spawn.ts';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from './ssrf.ts';

/**
 * Open, extensible local runtime discovery (single source of truth for BOTH
 * native LLM provider discovery in `@goodvibes/driver-native` AND local System One /
 * `openai-logprobs` model discovery in `@goodvibes/judgment` & `apps/daemon`).
 *
 * Never closed to a fixed provider allowlist:
 * - Ships sensible loopback defaults (Ollama, LM Studio, llama.cpp, vLLM, SGLang, LocalAI).
 * - Accepts arbitrary user-configured / custom loopback or service `extraEndpoints`
 *   (from `providers.json`, `settings`, env vars, or caller params) and probes them uniformly.
 */

export interface LocalRuntimeDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly defaultBaseUrl: string;
  readonly baseUrlEnv?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
}

export const DEFAULT_LOCAL_OPENAI_RUNTIMES: readonly LocalRuntimeDescriptor[] = Object.freeze([
  {
    id: 'ollama',
    displayName: 'Ollama (Local)',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    baseUrlEnv: 'OLLAMA_BASE_URL',
    apiKeyEnv: 'OLLAMA_API_KEY',
  },
  {
    id: 'lm-studio',
    displayName: 'LM Studio (Local)',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    baseUrlEnv: 'LM_STUDIO_BASE_URL',
    apiKeyEnv: 'LM_STUDIO_API_KEY',
  },
  {
    id: 'llama-cpp',
    displayName: 'llama.cpp Server (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    baseUrlEnv: 'LLAMA_CPP_BASE_URL',
    apiKeyEnv: 'LLAMA_CPP_API_KEY',
  },
  {
    id: 'vllm',
    displayName: 'vLLM (Local)',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    baseUrlEnv: 'VLLM_BASE_URL',
    apiKeyEnv: 'VLLM_API_KEY',
  },
  {
    id: 'sglang',
    displayName: 'SGLang (Local)',
    defaultBaseUrl: 'http://127.0.0.1:30000/v1',
    baseUrlEnv: 'SGLANG_BASE_URL',
    apiKeyEnv: 'SGLANG_API_KEY',
  },
]);

export interface CustomLocalEndpointInput {
  readonly id?: string | undefined;
  readonly displayName?: string | undefined;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
}

export type LocalDiscoveryFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DiscoverOpenAiModelsOptions {
  readonly apiKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxModels?: number | undefined;
  readonly fetchImpl?: LocalDiscoveryFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Gets everything the server says of each model. */
  readonly onEntry?: ((id: string, entry: Record<string, unknown>) => void) | undefined;
}

/** The name a server lists a model under. */
function listedName(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const { id, name } = entry as { id?: unknown; name?: unknown };
  return (typeof id === 'string' ? id : typeof name === 'string' ? name : '').trim();
}

/**
 * Query `GET <baseUrl>/models` on any OpenAI-compatible server with fail-closed SSRF protection,
 * IP-pinned egress (when using real sockets), and bounded JSON reading.
 */
export async function discoverOpenAiModels(
  baseUrl: string,
  options: DiscoverOpenAiModelsOptions = {},
): Promise<readonly string[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const usePinnedRealSocket = fetchImpl === fetch;
  const dest = await resolveSafeServiceDestination(baseUrl, 'local runtime baseUrl', {
    dnsLookupFn: options.dnsLookupFn,
    allowUnresolvedDns: !usePinnedRealSocket && !options.dnsLookupFn,
  });
  const safeBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
  const timeoutMs = Math.max(250, Math.min(15_000, options.timeoutMs ?? 2_500));
  const maxModels = Math.max(1, Math.min(1_000, options.maxModels ?? 250));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Model discovery timed out')), timeoutMs);
  unrefTimer(timer);
  const onParentAbort = (): void => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  try {
    const clean = safeBase.replace(/\/+$/, '');
    const candidates = clean.endsWith('/models')
      ? [clean]
      : clean.endsWith('/v1')
        ? [`${clean}/models`]
        : [`${clean}/v1/models`, `${clean}/models`];

    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    };

    for (const modelsUrl of candidates) {
      let resp: Response;
      try {
        resp = usePinnedRealSocket && dest.addresses.length > 0
          ? await pinnedHttpRequestAnyAddress(new URL(modelsUrl), dest.addresses, {
              method: 'GET',
              headers,
              signal: controller.signal,
            })
          : await fetchImpl(modelsUrl, {
              redirect: 'error',
              headers,
              signal: controller.signal,
            });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        continue;
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        continue;
      }
      let data: unknown;
      try {
        data = await readBoundedJsonStrict(resp, 4 * 1024 * 1024, 'OpenAI models');
      } catch (err) {
        if (controller.signal.aborted) throw err;
        continue;
      }
      if (!data || typeof data !== 'object') {
        continue;
      }
      const record = data as { data?: unknown; models?: unknown };
      const rawList = Array.isArray(record.data)
        ? record.data.map((m) => (m && typeof m === 'object' && typeof (m as { id?: unknown }).id === 'string' ? (m as { id: string }).id.trim() : ''))
        : Array.isArray(record.models)
          ? record.models.map(listedName)
          : [];
      const filtered = rawList.filter(Boolean).slice(0, maxModels);
      if (filtered.length > 0) {
        // llama.cpp says in one of its two lists what the other leaves out.
        for (const list of options.onEntry ? [record.models, record.data] : []) {
          for (const entry of Array.isArray(list) ? list : []) {
            const name = listedName(entry);
            if (filtered.includes(name)) options.onEntry?.(name, entry);
          }
        }
        return filtered;
      }
    }
    return [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

export interface DiscoveredLocalRuntime {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly reachable: boolean;
  readonly models: readonly string[];
  readonly custom?: boolean | undefined;
}

/**
 * Open local runtime discovery: probes all default runtimes PLUS any user-supplied
 * `extraEndpoints` (from `providers.json`, `settings`, `GOODVIBES_LOCAL_ENDPOINTS`,
 * or direct caller arguments), deduplicating by normalized base URL.
 */
export async function discoverLocalOpenAiRuntimes(options: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly extraEndpoints?: readonly CustomLocalEndpointInput[] | undefined;
  readonly includeDefaults?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: LocalDiscoveryFetchLike | undefined;
  readonly signal?: AbortSignal | undefined;
} = {}): Promise<readonly DiscoveredLocalRuntime[]> {
  const env = options.env ?? process.env;
  const targets: Array<{
    readonly id: string;
    displayName: string;
    readonly baseUrl: string;
    apiKey?: string | undefined;
    readonly custom: boolean;
  }> = [];
  const seenUrlIndex = new Map<string, number>();
  const addTarget = (t: {
    readonly id: string;
    readonly displayName: string;
    readonly explicitDisplayName?: string | undefined;
    readonly baseUrl: string;
    readonly apiKey?: string | undefined;
    readonly custom: boolean;
  }): void => {
    const norm = t.baseUrl.trim().replace(/\/+$/, '').toLowerCase();
    if (!norm) return;
    const normalizedKey = t.apiKey?.trim() || undefined;
    const existingIdx = seenUrlIndex.get(norm);
    if (existingIdx !== undefined) {
      const existing = targets[existingIdx]!;
      if (!existing.apiKey && normalizedKey) {
        existing.apiKey = normalizedKey;
        if (t.explicitDisplayName) {
          existing.displayName = t.explicitDisplayName;
        }
      }
      return;
    }
    seenUrlIndex.set(norm, targets.length);
    targets.push({
      id: t.id,
      displayName: t.displayName,
      baseUrl: t.baseUrl.trim(),
      ...(normalizedKey ? { apiKey: normalizedKey } : {}),
      custom: t.custom,
    });
  };

  if (options.includeDefaults !== false) {
    for (const rt of DEFAULT_LOCAL_OPENAI_RUNTIMES) {
      const baseUrl = (rt.baseUrlEnv ? env[rt.baseUrlEnv]?.trim() : undefined) || rt.defaultBaseUrl;
      const apiKey = (rt.apiKeyEnv ? env[rt.apiKeyEnv]?.trim() : undefined) || undefined;
      addTarget({ id: rt.id, displayName: rt.displayName, baseUrl, apiKey, custom: false });
    }
  }

  // Optional comma-separated user env override: GOODVIBES_LOCAL_ENDPOINTS=http://127.0.0.1:9000/v1,...
  const envExtra = env['GOODVIBES_LOCAL_ENDPOINTS']?.trim();
  if (envExtra) {
    for (const raw of envExtra.split(',').map((s) => s.trim()).filter(Boolean)) {
      let label = raw;
      try { label = `Custom (${new URL(raw).host})`; } catch { /* keep raw */ }
      addTarget({ id: `custom:${label}`, displayName: label, baseUrl: raw, custom: true });
    }
  }

  for (const extra of options.extraEndpoints ?? []) {
    if (!extra.baseUrl.trim()) continue;
    let fallbackHost = extra.baseUrl.trim();
    try { fallbackHost = new URL(extra.baseUrl.trim()).host; } catch { /* keep raw */ }
    const explicitDisplayName = extra.displayName?.trim() || undefined;
    addTarget({
      id: extra.id?.trim() || `custom:${fallbackHost}`,
      displayName: explicitDisplayName || `Custom (${fallbackHost})`,
      explicitDisplayName,
      baseUrl: extra.baseUrl.trim(),
      apiKey: extra.apiKey,
      custom: true,
    });
  }

  return await Promise.all(
    targets.map(async (rt) => {
      try {
        const models = await discoverOpenAiModels(rt.baseUrl, {
          apiKey: rt.apiKey,
          timeoutMs: options.timeoutMs ?? 1_500,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        });
        return {
          id: rt.id,
          displayName: rt.displayName,
          baseUrl: rt.baseUrl,
          reachable: models.length > 0,
          models,
          ...(rt.custom ? { custom: true } : {}),
        };
      } catch {
        return {
          id: rt.id,
          displayName: rt.displayName,
          baseUrl: rt.baseUrl,
          reachable: false,
          models: [],
          ...(rt.custom ? { custom: true } : {}),
        };
      }
    }),
  );
}
