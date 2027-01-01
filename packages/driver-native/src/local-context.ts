/**
 * How much of a chat a model takes in at once on a server of this computer or of the network at home. That is not what the model could take: the
 * server sets it aside when it loads the model, and often much less. Only Ollama lets each request say how much it is to be.
 */
import { isAtHome, type DnsLookupFn } from '@goodvibes/sandbox';
import { ollamaUrl } from './ollama-api.ts';
import { ProviderHttpError } from './retry.ts';
import { asRecord, fetchProviderOnce, type FetchLike, type NativeProviderEndpoint } from './wire-shared.ts';

/** What Ollama is asked for when it would set less aside. A chat with files and tools needs about that much. */
const OLLAMA_TOKENS = 32_768;
/** With less than this, hardly more than one long file fits beside the instructions and the tools. */
const LITTLE = 16_000;

const ANSWERS_WITHIN_MS = 5_000;
/** So long Ollama may take to load a model from the disk. */
const LOADS_WITHIN_MS = 120_000;

export interface LocalContext {
  readonly tokens: number;
  /** Goes with each request, as the server takes it from there. */
  readonly isSent?: boolean | undefined;
  /** What the user is to know about it. */
  readonly note?: string | undefined;
}

interface Asking {
  readonly fetchImpl: FetchLike;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal: AbortSignal | undefined;
}

const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined);

/** `undefined` when the server does not answer, or can't yet, and nothing in it when it doesn't know the question. */
async function ask(endpoint: NativeProviderEndpoint, url: string, body: Readonly<Record<string, unknown>> | undefined, { fetchImpl, dnsLookupFn, signal }: Asking, withinMs = ANSWERS_WITHIN_MS): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchProviderOnce(fetchImpl, url, {
      method: body ? 'POST' : 'GET',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(withinMs)]),
    }, { label: 'Local model server', resolvedAddresses: endpoint.resolvedAddresses, dnsLookupFn });
    return asRecord(await response.json()) ?? {};
  } catch (err) {
    signal?.throwIfAborted();
    return err instanceof ProviderHttpError && err.statusCode < 500 && err.statusCode !== 429 ? {} : undefined;
  }
}

const words = (tokens: number): string => tokens.toLocaleString('en-US');

/** How much Ollama sets aside for a model that is loaded without a word about it, by the address of the server. */
const USUAL_OF_OLLAMA = new Map<string, number>();
/** Models whose size it doesn't show once they are loaded: an older Ollama, or one that is set to free the memory at once. */
const NOT_SHOWN = new Set<string>();

async function runningInOllama(endpoint: NativeProviderEndpoint, model: string, asking: Asking): Promise<number | undefined> {
  const said = await ask(endpoint, ollamaUrl(endpoint.baseUrl, 'ps'), undefined, asking);
  const names = [model, `${model}:latest`];
  const running = (Array.isArray(said?.['models']) ? said['models'] : []).map(asRecord).find((one) => names.includes(String(one?.['name'])) || names.includes(String(one?.['model'])));
  return count(running?.['context_length']);
}

async function contextInOllama(endpoint: NativeProviderEndpoint, model: string, wanted: number | undefined, asking: Asking): Promise<LocalContext | undefined> {
  const about = await ask(endpoint, ollamaUrl(endpoint.baseUrl, 'show'), { model }, asking);
  const info = asRecord(about?.['model_info']);
  if (!info) return undefined;
  const most = count(info[`${String(info['general.architecture'])}.context_length`]) ?? Infinity;
  if (wanted !== undefined) return { tokens: Math.min(wanted, most), isSent: true };
  // It only passes the request on, and nothing is loaded here.
  if (about?.['remote_host'] || about?.['remote_model']) return most === Infinity ? undefined : { tokens: most };
  // The model was made with a size of its own.
  const own = count(Number(/^num_ctx\s+(\d+)\s*$/m.exec(String(about?.['parameters'] ?? ''))?.[1]));
  if (own !== undefined) return { tokens: Math.min(own, most), isSent: true };
  let usual = USUAL_OF_OLLAMA.get(endpoint.baseUrl);
  if (usual === undefined) {
    const key = `${endpoint.baseUrl} ${model}`;
    if (!NOT_SHOWN.has(key)) {
      usual = await runningInOllama(endpoint, model, asking);
      if (usual === undefined) {
        // Only a loaded model shows it. It is about to be used anyway, and Ollama frees it again when it is set to.
        await ask(endpoint, ollamaUrl(endpoint.baseUrl, 'generate'), { model, stream: false }, asking, LOADS_WITHIN_MS);
        usual = await runningInOllama(endpoint, model, asking);
      }
    }
    if (usual === undefined) {
      NOT_SHOWN.add(key);
      return { tokens: Math.min(OLLAMA_TOKENS, most), isSent: true };
    }
    // A model that takes less itself says nothing about the others.
    if (usual < most) USUAL_OF_OLLAMA.set(endpoint.baseUrl, usual);
  }
  if (usual >= OLLAMA_TOKENS || usual >= most) return { tokens: Math.min(usual, most), isSent: true };
  const tokens = Math.min(OLLAMA_TOKENS, most);
  return {
    tokens,
    isSent: true,
    note: `Ollama sets a context of ${words(usual)} tokens aside by itself, which is too little for an agent. GoodVibes has it use ${words(tokens)} for ${model}, which takes more memory. `
      + 'You can choose another size in the settings.',
  };
}

type Said = Record<string, unknown> | undefined;

const askLmStudio = (endpoint: NativeProviderEndpoint, model: string, asking: Asking): Promise<Said> =>
  ask(endpoint, `${new URL(endpoint.baseUrl).origin}/api/v0/models/${model.split('/').map(encodeURIComponent).join('/')}`, undefined, asking);

/** llama.cpp, and what is built on it. One with several models needs the name. */
const askLlamaCpp = (endpoint: NativeProviderEndpoint, model: string, asking: Asking): Promise<Said> =>
  ask(endpoint, `${new URL(endpoint.baseUrl).origin}/props?model=${encodeURIComponent(model)}`, undefined, asking);

type Server = 'ollama' | 'lm-studio' | 'llama-cpp';

/** What stands at the address of a connection; `undefined` for a server that knows none of the questions. */
const SERVERS = new Map<string, Server | undefined>();

async function serverAt(endpoint: NativeProviderEndpoint, model: string, asking: Asking): Promise<Server | undefined> {
  const { baseUrl } = endpoint;
  if (SERVERS.has(baseUrl)) return SERVERS.get(baseUrl);
  const said = await Promise.all([
    ask(endpoint, ollamaUrl(baseUrl, 'show'), { model }, asking), askLmStudio(endpoint, model, asking), askLlamaCpp(endpoint, model, asking),
  ]);
  const [ollama, lmStudio, llamaCpp] = said;
  const server = asRecord(ollama?.['model_info']) ? 'ollama'
    : count(lmStudio?.['max_context_length']) !== undefined ? 'lm-studio'
      : asRecord(llamaCpp?.['default_generation_settings']) ? 'llama-cpp' : undefined;
  if (server || said.every((answer) => answer !== undefined)) SERVERS.set(baseUrl, server);
  return server;
}

/** Whether its server can be asked: one of this computer, or one the user has added that stands in the network at home. */
export const isOwnServer = ({ localOnly, isConnection, kind, baseUrl, resolvedAddresses = [] }: NativeProviderEndpoint): boolean =>
  localOnly === true || (isConnection === true && kind === 'custom' && isAtHome({ url: new URL(baseUrl), addresses: resolvedAddresses }));

/** How a model runs on such a server, or `undefined` when the server doesn't say. `wanted` is the size the user has set for it. */
export async function localContextOf(
  endpoint: NativeProviderEndpoint,
  providerId: string,
  model: string,
  wanted: number | undefined,
  asking: Asking,
): Promise<LocalContext | undefined> {
  const server = endpoint.kind === 'ollama' || providerId === 'ollama' ? 'ollama'
    : providerId === 'lm-studio' ? 'lm-studio'
      : endpoint.localOnly ? 'llama-cpp' : await serverAt(endpoint, model, asking);
  if (server === 'ollama') return contextInOllama(endpoint, model, wanted, asking);
  if (server === undefined || wanted !== undefined) return undefined;
  const isLmStudio = server === 'lm-studio';
  const said = await (isLmStudio ? askLmStudio : askLlamaCpp)(endpoint, model, asking);
  // Another server may have taken its place.
  if (said && Object.keys(said).length === 0) SERVERS.delete(endpoint.baseUrl);
  const tokens = count(isLmStudio ? said?.['loaded_context_length'] : asRecord(said?.['default_generation_settings'])?.['n_ctx']);
  if (tokens === undefined) return undefined;
  return {
    tokens,
    ...(tokens < LITTLE ? {
      note: `${model} runs with a context of ${words(tokens)} tokens, which is little for an agent: a long file or a long chat doesn't fit. ${isLmStudio
        ? 'You can load it with a longer context in LM Studio.'
        : `Its server gives it more when you start it with a longer context, such as \`-c ${OLLAMA_TOKENS}\`.`}`,
    } : {}),
  };
}

/** The sizes of the models on local servers, as the last message found them. */
export class LocalContexts {
  private readonly known = new Map<string, LocalContext>();
  private readonly told = new Set<string>();

  found(model: string, context: LocalContext): void {
    this.known.set(model, context);
  }

  /** What the user is to be told of a model, once for each size. */
  newsOf(model: string): string[] {
    const { note, tokens } = this.known.get(model) ?? {};
    const key = `${model} ${tokens}`;
    if (note === undefined || this.told.has(key)) return [];
    this.told.add(key);
    return [note];
  }
}
