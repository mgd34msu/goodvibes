/**
 * Asks a provider, proxy or model server for its list of models, and finds out from the answers how its address has to
 * be written and which format it speaks.
 */
import { readableErrorBody, refusal } from '@goodvibes/contracts';
import { CONNECTION_FORMATS, type ConnectionCheck, type ConnectionFormat } from '@goodvibes/contracts/connections';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  BlockedAddressError,
  isRestrictedHost,
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  readFittingText,
  requestUntilSilent,
  resolveSafeServiceDestination,
  TooLargeError,
  wasConnectionLost,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { addressProblem } from './connection-file.ts';
import { aboutEntry, type ListedAbout } from './model-inputs.ts';
import { otherWay, sendsTo, type Way } from './openai-endpoints.ts';
import { asRecord, finiteNumber, isOpenAiItself, nonEmptyString, type FetchLike } from './wire-shared.ts';

export interface ConnectionNet {
  readonly fetchImpl?: FetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** Ends the questions to the server. */
  readonly signal?: AbortSignal | undefined;
}

export interface ListedModel {
  readonly id: string;
  /** How much it can read, where the list says it. */
  readonly window?: number | undefined;
  /** What else the list says of it. */
  readonly about?: ListedAbout | undefined;
}

export interface ConnectionAddress {
  readonly address: string;
  readonly format: ConnectionFormat;
  readonly key?: string | undefined;
  /** In place of the key: what a request for this address carries. */
  readonly sign?: ((url: string) => Record<string, string>) | undefined;
}

/** The check of an address, with what its list says about the models. */
export type CheckedConnection = Omit<ConnectionCheck, 'models'> & { readonly models: readonly ListedModel[] };

// --- The address -------------------------------------------------------------------------------------

/** What an address ends with when it was copied from an example request, and the format that shows. */
const REQUEST_ENDS: ReadonlyArray<readonly [end: RegExp, format: ConnectionFormat | undefined]> = [
  [/\/models\/[^/]+:\w+$/, 'gemini'],
  [/\/messages(?:\/count_tokens)?$/, 'anthropic'],
  [/\/(?:chat\/completions|completions|responses|embeddings)$/, 'openai'],
  [/\/models$/, undefined],
];

function isNearby(hostname: string): boolean {
  return isRestrictedHost(hostname)
    || (!hostname.includes('.') && !hostname.includes(':'))
    || /\.(?:lan|home|home\.arpa|intranet)$/i.test(hostname);
}

interface TidyAddress {
  /** The address, and with https where it was typed without either and may be on a server in the own network. */
  readonly candidates: readonly string[];
  readonly hint?: ConnectionFormat | undefined;
}

export function tidyAddress(typed: string): TidyAddress {
  const address = typed.trim().replace(/^[<"'`]+|[>"'`]+$/g, '');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
  let url: URL;
  try {
    url = new URL(hasScheme ? address : `http://${address}`);
  } catch {
    return { candidates: [address] };
  }
  let path = url.pathname.replace(/\/+$/, '');
  let hint: ConnectionFormat | undefined;
  for (const [end, format] of REQUEST_ENDS) {
    if (!end.test(path)) continue;
    path = path.replace(end, '');
    hint = format;
    url.search = '';
    url.hash = '';
    break;
  }
  url.pathname = path;
  const named = `${url.hostname}${path}/`.toLowerCase();
  if (/\/openai\//.test(named)) hint ??= 'openai';
  else if (/^generativelanguage\.|\/v1beta\//.test(named)) hint ??= 'gemini';
  else if (/(?:^|\.)anthropic\.|\/anthropic\//.test(named)) hint ??= 'anthropic';

  const written = url.toString().replace(/\/$/, '');
  const secure = written.replace(/^http:/, 'https:');
  return { candidates: hasScheme ? [written] : isNearby(url.hostname) ? [written, secure] : [secure], hint };
}

function pathOf(address: string): string {
  return new URL(address).pathname.replace(/\/+$/, '');
}

function isVersioned(address: string): boolean {
  return /\/v\d\w*(?:\/|$)/i.test(pathOf(address));
}

const VERSION_PATHS: Readonly<Record<ConnectionFormat, string | undefined>> = { openai: '/v1', gemini: '/v1beta', anthropic: undefined };

/** The address with the version its format wants, where it has none. */
function withVersion(address: string, format: ConnectionFormat): string | undefined {
  const version = VERSION_PATHS[format];
  return version === undefined || isVersioned(address) ? undefined : `${address}${version}`;
}

function listUrl(address: string, format: ConnectionFormat): string {
  if (format === 'gemini') return `${address}/models?pageSize=1000`;
  if (format === 'anthropic') return `${/\/v1$/i.test(address) ? address : `${address}/v1`}/models?limit=1000`;
  return `${address}/models`;
}

// --- One request --------------------------------------------------------------------------------------

/** `next` is what the address of the next part ends with, where the list comes in several. */
type ListAnswer = { readonly kind: 'list'; readonly models: readonly ListedModel[]; readonly format: ConnectionFormat; readonly next?: string | undefined };

type Answer =
  | ListAnswer
  | { readonly kind: 'missing' | 'other' }
  | { readonly kind: 'refused' | 'failed'; readonly status: number; readonly text: string }
  | { readonly kind: 'moved'; readonly to: URL }
  /** `isThere`: something took the request there. */
  | { readonly kind: 'silent'; readonly why: string; readonly isThere: boolean };

const ANTHROPIC_VERSION = { 'anthropic-version': '2023-06-01' };

function keyHeaders(format: ConnectionFormat, key: string | undefined): Record<string, string> {
  if (format === 'anthropic') return { ...ANTHROPIC_VERSION, ...(key ? { 'x-api-key': key } : {}) };
  if (!key) return {};
  return format === 'gemini' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` };
}

/** Ends when nothing comes any more, or with `net.signal`. */
async function send(url: string, headers: Record<string, string>, net: ConnectionNet, body?: unknown): Promise<Response> {
  return requestUntilSilent(new URL(url).host, (signal) => sendPatiently(url, headers, { ...net, signal }, body), net.signal);
}

/** Waits for the answer for as long as the server is there. */
async function sendPatiently(url: string, headers: Record<string, string>, net: ConnectionNet, body?: unknown): Promise<Response> {
  const { fetchImpl = fetch, dnsLookupFn, signal } = net;
  signal?.throwIfAborted();
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  };
  const target = new URL(url);
  const { addresses } = await resolveSafeServiceDestination(target.origin, 'the address', {
    dnsLookupFn,
    allowUnresolvedDns: fetchImpl !== fetch && !dnsLookupFn,
    signal,
  });
  return fetchImpl === fetch
    ? pinnedHttpRequestAnyAddress(target, addresses, { ...init, isOpenEnded: true })
    : fetchImpl(url, { ...init, redirect: 'manual' });
}

/** Why no answer came from there, in a sentence. */
export function whySilent(error: unknown, url: string): string {
  if (error instanceof NoAnswerError || error instanceof TooLargeError || error instanceof BlockedAddressError) return error.message;
  const { host } = new URL(url);
  const said = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === 'TimeoutError') return `${said}.`;
  return `${host} can't be reached: ${said}`;
}

async function readList(url: string, headers: Record<string, string>, net: ConnectionNet): Promise<Answer> {
  let status: number;
  let text: string;
  let isThere = false;
  try {
    const response = await send(url, headers, net);
    isThere = true;
    status = response.status;
    const location = response.headers.get('location');
    if (status >= 300 && status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'moved', to: new URL(location, url) };
    }
    text = await readFittingText(response, `The list of models of ${new URL(url).host}`);
  } catch (error) {
    net.signal?.throwIfAborted();
    return { kind: 'silent', why: whySilent(error, url), isThere: isThere || (error instanceof Error && error.name === 'TimeoutError') || wasConnectionLost(error) };
  }
  if (status === 401 || status === 403) return { kind: 'refused', status, text };
  if (status === 404 || status === 405 || status === 501) return { kind: 'missing' };
  if (status < 200 || status >= 300) return { kind: 'failed', status, text };
  try {
    return modelsIn(JSON.parse(text)) ?? { kind: 'other' };
  } catch {
    return { kind: 'other' };
  }
}

/** The list with all its parts. */
async function readWholeList(url: string, headersFor: (url: string) => Record<string, string>, net: ConnectionNet): Promise<Answer> {
  const first = await readList(url, headersFor(url), net);
  if (first.kind !== 'list') return first;
  const models = new Map(first.models.map((model) => [model.id, model]));
  for (let { next } = first; next !== undefined;) {
    const partUrl = `${url}${url.includes('?') ? '&' : '?'}${next}`;
    const part = await readList(partUrl, headersFor(partUrl), net);
    if (part.kind !== 'list') return part;
    const before = models.size;
    for (const model of part.models) models.set(model.id, model);
    // One that brings nothing new would come for ever.
    next = models.size > before ? part.next : undefined;
  }
  return { ...first, models: [...models.values()] };
}

const WINDOW_FIELDS = ['context_length', 'context_window', 'max_model_len', 'max_context_length', 'max_input_tokens', 'inputTokenLimit'];

const recordsIn = (list: unknown): Record<string, unknown>[] => (Array.isArray(list) ? list : [])
  .map((entry: unknown) => (typeof entry === 'string' ? { id: entry } : asRecord(entry)))
  .filter((entry): entry is Record<string, unknown> => entry !== null);

const nameOf = (entry: Record<string, unknown>): string | undefined =>
  (nonEmptyString(entry['id']) ?? nonEmptyString(entry['name']) ?? nonEmptyString(entry['model']))?.trim();

/** The models of a list in any of the formats; also of a bare list, as some servers send it. */
function modelsIn(body: unknown): ListAnswer | undefined {
  const root = asRecord(body);
  const lists = [body, root?.['data'], root?.['models']].filter((list) => Array.isArray(list));
  // A server without a model may send `null` for the list.
  if (lists.length === 0 && root?.['object'] !== 'list') return undefined;
  const records = recordsIn(lists[0]);
  const isGemini = records.some((entry) => Array.isArray(entry['supportedGenerationMethods']) || nonEmptyString(entry['name'])?.startsWith('models/'));
  const isAnthropic = !root?.['object'] && records.some((entry) => entry['type'] === 'model' && entry['object'] === undefined);
  // llama.cpp says in one of its two lists what the other leaves out.
  const abouts = new Map(lists.flatMap(recordsIn).reverse().flatMap((entry) => {
    const about = aboutEntry(entry);
    return about ? [[nameOf(entry), about] as const] : [];
  }));
  const models = new Map<string, ListedModel>();
  for (const entry of records) {
    const methods = entry['supportedGenerationMethods'];
    if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
    const named = nameOf(entry);
    const id = isGemini ? named?.replace(/^models\//, '') : named;
    if (!id || models.has(id)) continue;
    const window = WINDOW_FIELDS.map((field) => finiteNumber(entry[field])).find((tokens) => tokens !== undefined && tokens > 0);
    models.set(id, { id, window, about: abouts.get(named) });
  }
  const pageToken = nonEmptyString(root?.['nextPageToken']);
  const lastId = root?.['has_more'] === true ? nonEmptyString(root['last_id']) : undefined;
  return {
    kind: 'list',
    format: isGemini ? 'gemini' : isAnthropic ? 'anthropic' : 'openai',
    models: [...models.values()],
    next: isGemini && pageToken ? `pageToken=${encodeURIComponent(pageToken)}` : isAnthropic && lastId ? `after_id=${encodeURIComponent(lastId)}` : undefined,
  };
}

/** Asks with the key as the format sends it, and when that is refused as most proxies take it. */
async function readListAs({ address, format, key, sign }: ConnectionAddress, net: ConnectionNet): Promise<Answer> {
  const url = listUrl(address, format);
  const answer = await readWholeList(url, sign ?? (() => keyHeaders(format, key)), net);
  if (answer.kind !== 'refused' || format === 'openai' || !key) return answer;
  const second = await readWholeList(url, () => ({ ...(format === 'anthropic' ? ANTHROPIC_VERSION : {}), authorization: `Bearer ${key}` }), net);
  // Messages in the Gemini format are sent with its own header alone.
  return format === 'gemini' && second.kind === 'list' ? answer : second;
}

// --- What came out --------------------------------------------------------------------------------------

/** The answer that says most about why there is no list. */
function tellingAnswer(answers: readonly Answer[]): Answer | undefined {
  return (['silent', 'refused', 'failed', 'list', 'moved', 'other', 'missing'] as const)
    .map((kind) => answers.find((answer) => answer.kind === kind))
    .find((answer) => answer !== undefined);
}

function problemIn(answer: Answer | undefined, address: string, key: string | undefined, isSigned = false): string {
  const { host } = new URL(address);
  switch (answer?.kind) {
    case 'silent': return answer.why;
    case 'refused':
    case 'failed': {
      if (answer.kind === 'refused' && !key && !isSigned) return `${host} asks for a key.`;
      const said = readableErrorBody(answer.text);
      return refusal(host, answer.status, said && redactKnownValues(said, key ? [key] : [])).message.replace(/(?<![.!?…])$/, '.');
    }
    case 'moved': return `${host} sends on to ${answer.to.origin}${answer.to.pathname}.`;
    case 'list': return `The list of models of ${host} is empty.`;
    case 'other': return `${host} answers, but not with a list of models.`;
    default: return `${host} has no list of its models.`;
  }
}

/** What a proxy or Cloudflare says for a server that is off, and some servers themselves while they start. */
const isOffStatus = (status: number): boolean => [502, 503, 504, 521, 522, 523, 530].includes(status);

const isOffBehind = (answer: Answer | undefined): boolean => answer?.kind === 'failed' && isOffStatus(answer.status);

/** Why the list of a connection could not be read, in a sentence. */
export class ConnectionListError extends Error {
  constructor(
    message: string,
    /** It answers and has nothing at the place of the list. */
    readonly hasNoList: boolean,
    /** There is a server, but what it has for models did not come. */
    readonly isKeptBack: boolean,
    /** Something answered there that isn't only standing in for a server that is off. */
    readonly isAnswered: boolean,
  ) {
    super(message);
    this.name = 'ConnectionListError';
  }
}

/** The models of a provider or connection that is set up; throws when they can't be read. */
export async function readConnectionModels(connection: ConnectionAddress, net: ConnectionNet): Promise<readonly ListedModel[]> {
  const { address, format, key, sign } = connection;
  const answers: Answer[] = [];
  for (const at of [address, withVersion(address, format)]) {
    if (at === undefined) continue;
    const answer = await readListAs({ address: at, format, key, sign }, net);
    if (answer.kind === 'list' && answer.models.length > 0) return answer.models;
    answers.push(answer);
    if (['silent', 'refused', 'list'].includes(answer.kind)) break;
  }
  const answer = tellingAnswer(answers);
  const isKeptBack = answer?.kind === 'silent' ? answer.isThere : answer !== undefined && !['missing', 'other', 'list'].includes(answer.kind);
  const isAnswered = answer?.kind === 'silent' ? answer.isThere : !isOffBehind(answer);
  throw new ConnectionListError(problemIn(answer, address, key, sign !== undefined), answer?.kind === 'missing', isKeptBack, isAnswered);
}

export interface ConnectionQuestion {
  readonly address: string;
  readonly format?: ConnectionFormat | undefined;
  readonly key?: string | undefined;
}

/** `tidyAddress` of something that may be asked. Throws when it isn't an address at all. */
function usableAddress(typed: string): TidyAddress & { readonly candidates: readonly [string, string?] } {
  const { candidates: [written = '', secure], hint } = tidyAddress(typed);
  const problem = addressProblem(written);
  if (problem) throw new Error(problem);
  return { candidates: secure === undefined ? [written] : [written, secure], hint };
}

/** How a typed address is kept until its server has been asked. Throws when it isn't an address at all. */
export function uncheckedAddress({ address, format }: Pick<ConnectionQuestion, 'address' | 'format'>): Pick<ConnectionAddress, 'address' | 'format'> {
  const { candidates: [written], hint } = usableAddress(address);
  return settle(written, format ?? hint ?? 'openai');
}

/** Reads the list of an address as it was typed. Throws when it isn't an address at all, or when `net.signal` ends it. */
export async function checkConnection({ address, format, key }: ConnectionQuestion, net: ConnectionNet): Promise<CheckedConnection> {
  const { candidates: [written, secure], hint } = usableAddress(address);
  const choice = { format, hint, key };
  const first = await checkBase(written, choice, net);
  if (!first.isWrongScheme || !secure) return first.found;
  const second = await checkBase(secure, choice, net);
  return second.isWrongScheme ? first.found : second.found;
}

interface FormatChoice {
  readonly format?: ConnectionFormat | undefined;
  readonly hint?: ConnectionFormat | undefined;
  readonly key?: string | undefined;
}

async function checkBase(
  base: string,
  choice: FormatChoice,
  net: ConnectionNet,
  isMoved = false,
): Promise<{ readonly found: CheckedConnection; readonly isWrongScheme?: boolean }> {
  const { format, hint, key } = choice;
  const answers = new Map<string, Answer>();
  for (const tried of format ? [format] : new Set([...(hint ? [hint] : []), ...CONNECTION_FORMATS])) {
    for (const at of [withVersion(base, tried), base]) {
      if (at === undefined) continue;
      const url = listUrl(at, tried).replace(/\?.*$/, '');
      const before = answers.get(url);
      // Another key header changes nothing where there is no list.
      if (before && (before.kind !== 'refused' || !key)) continue;
      const answer = await readListAs({ address: at, format: tried, key }, net);
      if (answer.kind === 'list') {
        const problem = answer.models.length === 0 ? { problem: problemIn(answer, at, key) } : {};
        // Where the key was refused before, only this format sends it as the server takes it.
        const isSpoken = tried === hint || before !== undefined;
        return { found: { address: at, format: format ?? (isSpoken ? tried : answer.format), models: answer.models, ...problem } };
      }
      answers.set(url, answer);
      if (answer.kind === 'silent') {
        return { found: { ...settle(base, format ?? hint ?? 'openai'), models: [], problem: answer.why, isUnanswered: true }, isWrongScheme: true };
      }
      if (answer.kind === 'moved' && !isMoved && isSameServer(answer.to, url)) {
        const { origin } = answer.to;
        return checkBase(`${origin}${pathOf(base)}`, choice, net, true);
      }
      if (answer.kind === 'refused') break;
    }
  }
  const telling = tellingAnswer([...answers.values()]);
  const { isOff, ...place } = await findRoutes(base, choice, net);
  return {
    found: {
      ...place,
      models: [],
      problem: problemIn(telling, base, key),
      needsKey: telling?.kind === 'refused',
      ...(isOff && isOffBehind(telling) ? { isUnanswered: true } : {}),
    },
    // What a server that speaks https answers to http.
    isWrongScheme: telling?.kind === 'failed' && telling.status === 400,
  };
}

/** From http to https, or to another port, at the same name. */
function isSameServer(to: URL, from: string): boolean {
  const asked = new URL(from);
  return to.hostname === asked.hostname && to.origin !== asked.origin && addressProblem(to.origin) === undefined;
}

/** How an address is kept when its server says nothing about it. */
function settle(base: string, format: ConnectionFormat): { readonly address: string; readonly format: ConnectionFormat } {
  return { address: pathOf(base) ? base : withVersion(base, format) ?? base, format };
}

const isNoRoute = (status: number): boolean => [404, 405, 501].includes(status);

/**
 * Where an address without a list takes messages. An empty message is refused by every server that knows
 * the way, and costs nothing. `isOff`: the server itself didn't take it, as far as that was asked: in the Gemini format
 * a message needs the name of a model.
 */
async function findRoutes(
  base: string,
  { format, hint, key }: FormatChoice,
  net: ConnectionNet,
): Promise<{ readonly address: string; readonly format: ConnectionFormat; readonly isOff: boolean }> {
  const wanted = format ?? hint;
  const routes: ReadonlyArray<readonly [address: string, format: ConnectionFormat, path: string]> = [
    ...[withVersion(base, 'openai'), base].flatMap((at) => (at ? [[at, 'openai', '/chat/completions'] as const] : [])),
    [base, 'anthropic', /\/v1$/i.test(base) ? '/messages' : '/v1/messages'],
  ];
  for (const [address, spoken, path] of routes) {
    if (wanted && spoken !== wanted) continue;
    try {
      const response = await send(`${address}${path}`, keyHeaders(spoken, key), net, {});
      await response.body?.cancel().catch(() => {});
      if (!isNoRoute(response.status)) return { address, format: spoken, isOff: isOffStatus(response.status) };
    } catch {
      return { ...settle(base, wanted ?? 'openai'), isOff: true };
    }
  }
  return { ...settle(base, wanted ?? 'openai'), isOff: wanted === 'gemini' };
}

const wayAt = (address: string): Way => (isOpenAiItself(address) ? 'responses' : 'chat');

function messageUrl(address: string, format: ConnectionFormat, model: string, way: Way = wayAt(address)): string {
  if (format === 'gemini') return `${address}/models/${encodeURIComponent(model)}:generateContent`;
  if (format === 'anthropic') return `${/\/v1$/i.test(address) ? address : `${address}/v1`}/messages`;
  return `${address}${way === 'chat' ? '/chat/completions' : '/responses'}`;
}

/**
 * Why a model of the list can't be used. Many proxies give the list to anyone, whatever the key, and it may be in another
 * place than the one for messages.
 */
export async function listedProblem({ address, format, key }: ConnectionAddress, model: string, net: ConnectionNet): Promise<string | undefined> {
  let text = '';
  for (const headers of [keyHeaders(format, key), ...(format === 'anthropic' && key ? [{ ...ANTHROPIC_VERSION, authorization: `Bearer ${key}` }] : [])]) {
    try {
      // An empty message costs nothing.
      const response = await send(messageUrl(address, format, model), headers, net, {});
      if (response.status !== 401) {
        await response.body?.cancel().catch(() => {});
        // Nothing takes messages there, or the empty one alone is not found.
        return isNoRoute(response.status) ? await askConnection({ address, format, key }, model, net) : undefined;
      }
      text = await readFittingText(response, `The answer of ${new URL(address).host}`);
    } catch {
      return undefined;
    }
  }
  return problemIn({ kind: 'refused', status: 401, text }, address, key);
}

/** What an answer without a reply in it says. Some proxies send their errors as if all had gone well. */
function noReplyIn(text: string, address: string): string | undefined {
  try {
    const answer = asRecord(JSON.parse(text));
    if (answer && [answer['choices'], answer['output'], answer['content'], answer['candidates']].some(Array.isArray)) return undefined;
  } catch { /* A page, or nothing at all. */ }
  const said = readableErrorBody(text);
  return `${new URL(address).host} answers, but not with a reply${said ? `: ${said}` : '.'}`;
}

/**
 * Sends a model a short message and says what came of it. Nothing when it answered. A server on this computer may first have
 * to load the model and gives no sign of life then, so it is waited for until `net.signal`.
 */
export async function askConnection({ address, format, key }: ConnectionAddress, model: string, net: ConnectionNet, way: Way = wayAt(address), isOnlyWay = false): Promise<string | undefined> {
  const message = { role: 'user', content: 'Answer with "ok".' };
  const url = messageUrl(address, format, model, way);
  const body = format === 'gemini'
    ? { contents: [{ role: 'user', parts: [{ text: message.content }] }] }
    : format === 'openai' && way === 'responses'
      ? { model, input: [message], store: false }
      : { model, ...(format === 'anthropic' ? { max_tokens: 16 } : {}), messages: [message] };
  try {
    let response = await sendPatiently(url, keyHeaders(format, key), net, body);
    if (format === 'anthropic' && key && (response.status === 401 || response.status === 403)) {
      await response.body?.cancel().catch(() => {});
      response = await sendPatiently(url, { ...ANTHROPIC_VERSION, authorization: `Bearer ${key}` }, net, body);
    }
    if (response.ok && /event-stream/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const { status } = response;
    const text = await readFittingText(response, `The answer of ${new URL(address).host}`);
    if (response.ok) return noReplyIn(text, address);
    if (format === 'openai' && !isOnlyWay && sendsTo(otherWay(way), status, text)) {
      const problem = await askConnection({ address, format, key }, model, net, otherWay(way), true);
      if (problem === undefined) return undefined;
    }
    return problemIn({ kind: status === 401 || status === 403 ? 'refused' : 'failed', status, text }, address, key);
  } catch (error) {
    return whySilent(error, url);
  }
}
