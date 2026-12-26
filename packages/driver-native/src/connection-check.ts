/**
 * Asks a proxy or model server for its list of models, and finds out from the answers how its address has to
 * be written and which format it speaks.
 */
import { readableErrorBody } from '@goodvibes/contracts';
import { CONNECTION_FORMATS, type ConnectionCheck, type ConnectionFormat } from '@goodvibes/contracts/connections';
import { orAborted } from '@goodvibes/driver-core';
import {
  isRestrictedHost,
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { addressProblem } from './connection-file.ts';
import { asRecord, finiteNumber, nonEmptyString, type FetchLike } from './wire-shared.ts';

/** A proxy may first have to ask every service behind it. */
const LIST_TIMEOUT_SECONDS = 20;
/** A server on this computer may first have to load the model. */
const REPLY_TIMEOUT_SECONDS = 120;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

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
}

export interface ConnectionAddress {
  readonly address: string;
  readonly format: ConnectionFormat;
  readonly key?: string | undefined;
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

type Answer =
  | { readonly kind: 'list'; readonly models: readonly ListedModel[]; readonly format: ConnectionFormat }
  | { readonly kind: 'refused' | 'missing' | 'other' }
  | { readonly kind: 'failed'; readonly status: number; readonly text: string }
  | { readonly kind: 'moved'; readonly to: URL }
  | { readonly kind: 'silent'; readonly why: string };

const ANTHROPIC_VERSION = { 'anthropic-version': '2023-06-01' };

function keyHeaders(format: ConnectionFormat, key: string | undefined): Record<string, string> {
  if (format === 'anthropic') return { ...ANTHROPIC_VERSION, ...(key ? { 'x-api-key': key } : {}) };
  if (!key) return {};
  return format === 'gemini' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` };
}

async function send(
  url: string,
  headers: Record<string, string>,
  net: ConnectionNet,
  { body, seconds = LIST_TIMEOUT_SECONDS }: { readonly body?: unknown; readonly seconds?: number } = {},
): Promise<Response> {
  net.signal?.throwIfAborted();
  const inTime = AbortSignal.timeout(seconds * 1000);
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: net.signal ? AbortSignal.any([inTime, net.signal]) : inTime,
  };
  if (net.fetchImpl && net.fetchImpl !== fetch) return net.fetchImpl(url, { ...init, redirect: 'manual' });
  const target = new URL(url);
  // Without a connection it takes a while until a lookup gives up, and it can't be ended.
  const { addresses } = await orAborted(resolveSafeServiceDestination(target.origin, 'The address', { dnsLookupFn: net.dnsLookupFn }), net.signal);
  return pinnedHttpRequestAnyAddress(target, addresses, init);
}

function whySilent(error: unknown, url: string, seconds = LIST_TIMEOUT_SECONDS): string {
  if (error instanceof NoAnswerError) return error.message;
  const { host, hostname } = new URL(url);
  const said = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === 'TimeoutError') return `${host} did not answer within ${seconds} seconds.`;
  if (/cloud metadata/i.test(said)) return `${hostname} leads to the credentials of a cloud machine and is never asked.`;
  return `${host} can't be reached: ${said}`;
}

async function readList(url: string, headers: Record<string, string>, net: ConnectionNet): Promise<Answer> {
  let status: number;
  let text: string;
  let isWhole: boolean;
  try {
    const response = await send(url, headers, net);
    status = response.status;
    const location = response.headers.get('location');
    if (status >= 300 && status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'moved', to: new URL(location, url) };
    }
    const read = await readBoundedTextStream(response, MAX_BODY_BYTES);
    text = read.text;
    isWhole = !read.truncated;
  } catch (error) {
    net.signal?.throwIfAborted();
    return { kind: 'silent', why: whySilent(error, url) };
  }
  if (status === 401 || status === 403) return { kind: 'refused' };
  if (status === 404 || status === 405 || status === 501) return { kind: 'missing' };
  if (status < 200 || status >= 300) return { kind: 'failed', status, text };
  if (!isWhole) return { kind: 'other' };
  try {
    return modelsIn(JSON.parse(text)) ?? { kind: 'other' };
  } catch {
    return { kind: 'other' };
  }
}

const WINDOW_FIELDS = ['context_length', 'context_window', 'max_model_len', 'max_context_length', 'max_input_tokens', 'inputTokenLimit'];

/** The models of a list in any of the formats; also of a bare list, as some servers send it. */
function modelsIn(body: unknown): Answer | undefined {
  const root = asRecord(body);
  const entries = [body, root?.['data'], root?.['models']].find((list): list is unknown[] => Array.isArray(list))
    // A server without a model may send `null` for the list.
    ?? (root?.['object'] === 'list' ? [] : undefined);
  if (!entries) return undefined;
  const records = entries.map((entry) => (typeof entry === 'string' ? { id: entry } : asRecord(entry)))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
  const isGemini = records.some((entry) => Array.isArray(entry['supportedGenerationMethods']) || nonEmptyString(entry['name'])?.startsWith('models/'));
  const isAnthropic = !root?.['object'] && records.some((entry) => entry['type'] === 'model' && entry['object'] === undefined);
  const models = new Map<string, ListedModel>();
  for (const entry of records) {
    const methods = entry['supportedGenerationMethods'];
    if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
    const named = nonEmptyString(entry['id']) ?? nonEmptyString(entry['name']) ?? nonEmptyString(entry['model']);
    const id = (isGemini ? named?.replace(/^models\//, '') : named)?.trim();
    if (!id || models.has(id)) continue;
    const window = WINDOW_FIELDS.map((field) => finiteNumber(entry[field])).find((tokens) => tokens !== undefined && tokens > 0);
    models.set(id, { id, window });
  }
  return { kind: 'list', format: isGemini ? 'gemini' : isAnthropic ? 'anthropic' : 'openai', models: [...models.values()] };
}

/** Asks with the key as the format sends it, and when that is refused as most proxies take it. */
async function readListAs({ address, format, key }: ConnectionAddress, net: ConnectionNet): Promise<Answer> {
  const url = listUrl(address, format);
  const answer = await readList(url, keyHeaders(format, key), net);
  if (answer.kind !== 'refused' || format === 'openai' || !key) return answer;
  const second = await readList(url, { ...(format === 'anthropic' ? ANTHROPIC_VERSION : {}), authorization: `Bearer ${key}` }, net);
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

function problemIn(answer: Answer | undefined, address: string, key: string | undefined): string {
  const { host } = new URL(address);
  switch (answer?.kind) {
    case 'silent': return answer.why;
    case 'refused': return key ? `${host} refused the key.` : `${host} asks for a key.`;
    case 'failed': {
      const said = readableErrorBody(answer.text);
      return `${host} answered with HTTP ${answer.status}${said ? `: ${said}` : '.'}`;
    }
    case 'moved': return `${host} sends on to ${answer.to.origin}${answer.to.pathname}.`;
    case 'list': return `The list of models of ${host} is empty.`;
    case 'other': return `${host} answers, but not with a list of models.`;
    default: return `${host} has no list of its models.`;
  }
}

/** Why the list of a connection could not be read, in a sentence. */
export class ConnectionListError extends Error {
  constructor(message: string, /** It answers and simply has no list. */ readonly hasNoList: boolean) {
    super(message);
    this.name = 'ConnectionListError';
  }
}

/** The models of a connection that is set up; throws when they can't be read. */
export async function readConnectionModels(connection: ConnectionAddress, net: ConnectionNet): Promise<readonly ListedModel[]> {
  const { address, format, key } = connection;
  const answers: Answer[] = [];
  for (const at of [address, withVersion(address, format)]) {
    if (at === undefined) continue;
    const answer = await readListAs({ address: at, format, key }, net);
    if (answer.kind === 'list' && answer.models.length > 0) return answer.models;
    answers.push(answer);
    if (['silent', 'refused', 'list'].includes(answer.kind)) break;
  }
  const answer = tellingAnswer(answers);
  throw new ConnectionListError(problemIn(answer, address, key), answer !== undefined && ['missing', 'other', 'list'].includes(answer.kind));
}

export interface ConnectionQuestion {
  readonly address: string;
  readonly format?: ConnectionFormat | undefined;
  /** The key, or what finds the one for an address that is written out in full. */
  readonly key?: string | ((address: string) => Promise<string | undefined>) | undefined;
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
  const choiceAt = async (at: string): Promise<FormatChoice> => ({ format, hint, key: typeof key === 'function' ? await key(at) : key });
  const first = await checkBase(written, await choiceAt(written), net);
  if (!first.isWrongScheme || !secure) return first.found;
  const second = await checkBase(secure, await choiceAt(secure), net);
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
        return { found: { ...settle(base, format ?? hint ?? 'openai'), models: [], problem: answer.why }, isWrongScheme: true };
      }
      if (answer.kind === 'moved' && !isMoved && isSameServer(answer.to, url)) {
        const { origin } = answer.to;
        return checkBase(`${origin}${pathOf(base)}`, choice, net, true);
      }
      if (answer.kind === 'refused') break;
    }
  }
  const telling = tellingAnswer([...answers.values()]);
  return {
    found: { ...await findRoutes(base, choice, net), models: [], problem: problemIn(telling, base, key), needsKey: telling?.kind === 'refused' },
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

/**
 * Where an address without a list takes messages. An empty message is refused by every server that knows
 * the way, and costs nothing.
 */
async function findRoutes(
  base: string,
  { format, hint, key }: FormatChoice,
  net: ConnectionNet,
): Promise<{ readonly address: string; readonly format: ConnectionFormat }> {
  const wanted = format ?? hint;
  const routes: ReadonlyArray<readonly [address: string, format: ConnectionFormat, path: string]> = [
    ...[withVersion(base, 'openai'), base].flatMap((at) => (at ? [[at, 'openai', '/chat/completions'] as const] : [])),
    [base, 'anthropic', /\/v1$/i.test(base) ? '/messages' : '/v1/messages'],
  ];
  for (const [address, spoken, path] of routes) {
    if (wanted && spoken !== wanted) continue;
    try {
      const response = await send(`${address}${path}`, keyHeaders(spoken, key), net, { body: {} });
      await response.body?.cancel().catch(() => {});
      if (![404, 405, 501].includes(response.status)) return { address, format: spoken };
    } catch {
      break;
    }
  }
  return settle(base, wanted ?? 'openai');
}

function messageUrl(address: string, format: ConnectionFormat, model: string): string {
  if (format === 'gemini') return `${address}/models/${encodeURIComponent(model)}:generateContent`;
  return format === 'anthropic' ? `${/\/v1$/i.test(address) ? address : `${address}/v1`}/messages` : `${address}/chat/completions`;
}

/** Why the key of a connection is no good, though the list of models came. Many proxies give that to anyone. */
export async function keyProblem({ address, format, key }: ConnectionAddress, model: string, net: ConnectionNet): Promise<string | undefined> {
  for (const headers of [keyHeaders(format, key), ...(format === 'anthropic' && key ? [{ ...ANTHROPIC_VERSION, authorization: `Bearer ${key}` }] : [])]) {
    try {
      // An empty message costs nothing.
      const response = await send(messageUrl(address, format, model), headers, net, { body: {} });
      await response.body?.cancel().catch(() => {});
      if (response.status !== 401) return undefined;
    } catch {
      return undefined;
    }
  }
  return problemIn({ kind: 'refused' }, address, key);
}

/** What an answer without a reply in it says. Some proxies send their errors as if all had gone well. */
function noReplyIn(text: string, address: string): string | undefined {
  try {
    const answer = asRecord(JSON.parse(text));
    if (answer && [answer['choices'], answer['content'], answer['candidates']].some(Array.isArray)) return undefined;
  } catch { /* A page, or nothing at all. */ }
  const said = readableErrorBody(text);
  return `${new URL(address).host} answers, but not with a reply${said ? `: ${said}` : '.'}`;
}

/** Sends a model a short message and says what came of it. Nothing when it answered. */
export async function askConnection({ address, format, key }: ConnectionAddress, model: string, net: ConnectionNet): Promise<string | undefined> {
  const message = { role: 'user', content: 'Answer with "ok".' };
  const url = messageUrl(address, format, model);
  const body = format === 'gemini'
    ? { contents: [{ role: 'user', parts: [{ text: message.content }] }] }
    : { model, ...(format === 'anthropic' ? { max_tokens: 16 } : {}), messages: [message] };
  try {
    let response = await send(url, keyHeaders(format, key), net, { body, seconds: REPLY_TIMEOUT_SECONDS });
    if (format === 'anthropic' && key && (response.status === 401 || response.status === 403)) {
      await response.body?.cancel().catch(() => {});
      response = await send(url, { ...ANTHROPIC_VERSION, authorization: `Bearer ${key}` }, net, { body, seconds: REPLY_TIMEOUT_SECONDS });
    }
    if (response.ok && /event-stream/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const { text } = await readBoundedTextStream(response, MAX_BODY_BYTES);
    if (response.ok) return noReplyIn(text, address);
    if (response.status === 401 || response.status === 403) return problemIn({ kind: 'refused' }, address, key);
    return problemIn({ kind: 'failed', status: response.status, text }, address, key);
  } catch (error) {
    return whySilent(error, url, REPLY_TIMEOUT_SECONDS);
  }
}
