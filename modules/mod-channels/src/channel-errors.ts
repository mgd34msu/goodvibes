/** Why a channel's service did not take a message, or gave none, in a plain sentence and with the service's own words. */
import { firstChars } from '@goodvibes/contracts';
import { sentUnreadable, whyNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import {
  jsonOfNeededAnswer, NoAnswerError, readBoundedTextStream, readFittingText, UnreadableAnswerError, wasNeverSent, type ResolvedDestination,
} from '@goodvibes/sandbox';

export type Reason = 'token' | 'address' | 'forbidden' | 'tooMany' | 'tooLong' | 'fault';

export interface Refusal {
  readonly text: string;
  readonly reason?: Reason | undefined;
  /** How long the service wants to be left alone, when it says so. */
  readonly waitMs?: number | undefined;
  /** Something in front of the service answered, which had no answer from the service itself. */
  readonly isEndUnknown?: boolean | undefined;
}

const BODY_BYTES = 16 * 1024;
const WORDS_CHARS = 200;

/** The JSON a service answered with. Why it can't be read is a sentence for the Channels screen. */
export const jsonFrom = async (service: string, resp: Response): Promise<unknown> =>
  jsonOfNeededAnswer(await readFittingText(resp, `The answer of ${service}`), service);

export const KIND_NAMES: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  whatsapp: 'WhatsApp',
  ntfy: 'ntfy',
  homeassistant: 'Home Assistant',
  matrix: 'Matrix',
  teams: 'Microsoft Teams',
  mattermost: 'Mattermost',
  irc: 'IRC',
  webhook: 'Webhook',
};

/** What answers for a channel, where its service has no name of its own. */
const ANSWERING: Readonly<Record<string, string>> = { teams: 'Teams', irc: 'The IRC server', webhook: 'The webhook' };

export const serviceName = (kind: string): string => ANSWERING[kind] ?? KIND_NAMES[kind] ?? 'The webhook';

export const noneSaved = (what: string, name: string): string => `No ${what} is saved (${name}).`;

const SENTENCES: Readonly<Record<Reason, string>> = {
  token: 'did not accept the token',
  address: 'does not know the address of this channel',
  forbidden: 'does not let this channel write there',
  tooMany: 'got too many requests',
  tooLong: 'did not take the message because it is too long',
  fault: 'has a fault',
};

/** The same when GoodVibes wants to read what is written there. */
export const LISTEN_SENTENCES: typeof SENTENCES = {
  ...SENTENCES,
  forbidden: 'does not let GoodVibes read there',
};

/** What Slack answers when the same request may work a moment later. */
export const SLACK_FOR_NOW = /^(?:rate_?limited|internal_error|fatal_error|service_unavailable|request_timeout)$/;

/** What the services call it, for those that answer with one status whatever it was. */
const SAID: readonly (readonly [RegExp, Reason])[] = [
  [/too[ _]long|too[ _]large|too[ _]big|fewer in length|characters long|longer than/i, 'tooLong'],
  [/rate[ _]?limit|too many/i, 'tooMany'],
  [/invalid_auth|not_authed|token_(?:revoked|expired)|account_inactive|access token/i, 'token'],
  [/not_in_channel|missing_scope|restricted_action|is_archived/i, 'forbidden'],
  [/not[ _]found|unknown (?:channel|webhook)|no_service/i, 'address'],
];

const STATUSES: Readonly<Record<number, Reason>> = {
  401: 'token',
  403: 'forbidden',
  404: 'address',
  410: 'address',
  413: 'tooLong',
  429: 'tooMany',
};

/** Bad gateway and gateway timeout. */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 504]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Discord says what was wrong only deep inside its answer. */
function innerMessage(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.map(innerMessage).find(Boolean);
  if (!isRecord(value)) return undefined;
  return typeof value['message'] === 'string' ? value['message'] : Object.values(value).map(innerMessage).find(Boolean);
}

function wordsOf(answer: unknown): string | undefined {
  if (!isRecord(answer)) return undefined;
  const { error } = answer;
  const details = isRecord(error) && isRecord(error['error_data']) ? error['error_data']['details'] : undefined;
  return [innerMessage(answer['errors']), details, answer['description'], isRecord(error) ? error['message'] : error, answer['message']]
    .find((each): each is string => typeof each === 'string' && each.trim() !== '');
}

function secondsToWait(resp: Response, answer: unknown): number | undefined {
  const header = Number(resp.headers.get('retry-after') ?? Number.NaN);
  if (header > 0) return header;
  if (!isRecord(answer)) return undefined;
  const { parameters, retry_after: seconds, retry_after_ms: ms } = answer;
  const asked = isRecord(parameters) ? parameters['retry_after'] : seconds ?? (typeof ms === 'number' ? ms / 1000 : undefined);
  return typeof asked === 'number' && asked > 0 ? asked : undefined;
}

type Sentences = Readonly<Record<Reason, string>>;

function sentence(sentences: Sentences, service: string, reason: Reason | undefined, words: string | undefined, status?: number, wait?: number): string {
  const seconds = wait === undefined ? undefined : Math.ceil(wait);
  const next = seconds === undefined ? '' : ` and takes the next one in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const said = firstChars(words?.replace(/\s+/g, ' ').trim() ?? '', WORDS_CHARS);
  return `${service} ${reason ? sentences[reason] : 'refused it'}${next}${status === undefined ? '' : ` (HTTP ${status})`}${said ? `: ${said}` : ''}`;
}

const reasonIn = (words: string | undefined): Reason | undefined => (words ? SAID.find(([pattern]) => pattern.test(words))?.[1] : undefined);

/**
 * What the answer of a service that refused something says. `meaning` is for a status that means something else there,
 * `sentences` for something else than a message.
 */
export async function refusalOf(service: string, resp: Response, meaning: Readonly<Record<number, Reason>> = {}, sentences = SENTENCES): Promise<Refusal> {
  // Without its words the status still says most of it.
  const { text } = await readBoundedTextStream(resp, BODY_BYTES).catch(() => ({ text: '' }));
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    // A page made for a browser says nothing in a sentence.
    answer = text.trimStart().startsWith('<') ? undefined : { message: text };
  }
  const words = wordsOf(answer);
  const reason = meaning[resp.status] ?? reasonIn(words) ?? STATUSES[resp.status] ?? (resp.status >= 500 ? 'fault' : undefined);
  const wait = reason === 'tooMany' ? secondsToWait(resp, answer) : undefined;
  return {
    text: sentence(sentences, service, reason, words, resp.status, wait),
    reason,
    waitMs: wait === undefined ? undefined : wait * 1000,
    isEndUnknown: GATEWAY_STATUSES.has(resp.status),
  };
}

/** What a service said that answers "OK" and then takes nothing. */
export function refusalSaid(service: string, words: string | undefined, sentences = SENTENCES): Refusal {
  const reason = reasonIn(words);
  return { text: sentence(sentences, service, reason, words), reason };
}

/** A message is not sent on to another address, which could be anyone's. */
export const movedText = (service: string, status: number): string =>
  `${service} sends on to another address (HTTP ${status}), so the address of this channel has to be changed`;

const OWN_WORDS = [
  ...[SENTENCES, ANSWERING, KIND_NAMES].flatMap((texts) => Object.values(texts)),
  movedText('', 0),
  'refused it and takes the next one in seconds',
  'could not be reached',
  // Without a code it says that the request failed.
  ...['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETDOWN', 'CERT_HAS_EXPIRED', 'Malformed_HTTP_Response', '']
    .map((code) => whyNoAnswer(code, { origin: '', hostname: '', protocol: 'https:' }, false)),
  whyNoAnswer('', { origin: '', hostname: '', protocol: '' }, true),
  sentUnreadable('', 'only a part of it came'),
  // Mattermost speaks of them like this when they are switched off.
  'incoming webhooks have been disabled',
].join(' ').toLowerCase();

/** Whether these sentences have it in them. As a part of an address, it says nothing then. */
export const isOwnWord = (part: string): boolean => /^[a-z]+$/i.test(part) && OWN_WORDS.includes(part.toLowerCase());

export interface NoAnswer {
  readonly text: string;
  /** The request was on its way, so the service may have done what it asked for. */
  readonly isEndUnknown: boolean;
}

/** It was stopped while the name of the service was still looked up. */
class StoppedBeforeError extends Error {}

/** Waits for the address a message goes to. When `stop` ends that, nothing of the message has gone out. */
export async function lookedUp(address: Promise<ResolvedDestination>, stop: AbortSignal | undefined): Promise<ResolvedDestination> {
  try {
    return await address;
  } catch (err) {
    throw stop?.aborted ? new StoppedBeforeError('It was stopped.', { cause: err }) : err;
  }
}

/** What an error says when it means that no answer came, or none that can be read; none for any other error. */
export function noAnswerOf(service: string, err: unknown): NoAnswer | undefined {
  if (err instanceof StoppedBeforeError) return { text: err.message, isEndUnknown: false };
  if (wasNeverSent(err)) return { text: `${service} could not be reached. ${err instanceof Error ? err.message : ''}`, isEndUnknown: false };
  if (err instanceof NoAnswerError) return { text: err.message, isEndUnknown: true };
  if (err instanceof UnreadableAnswerError) return { text: err.what, isEndUnknown: true };
  return err instanceof Error && err.name === 'TimeoutError' ? { text: `${err.message}.`, isEndUnknown: true } : undefined;
}

/** The service can't do it now, and may do it a moment later. */
export class NotNowError extends Error {}

/** The service does not take the token. It is not asked again before another one is saved. */
export class TokenRefusedError extends Error {}

/** Why a service gave GoodVibes nothing to listen to. */
export const listenRefused = ({ text, reason }: Refusal): Error => (reason === 'tooMany' || reason === 'fault' ? new NotNowError(text) : new Error(text));

/** Whether the same may work a moment later. A service that refuses something goes on refusing it. */
export const mayPass = (service: string, err: unknown): boolean => err instanceof NotNowError || noAnswerOf(service, err) !== undefined;

/** What `noAnswerOf` says, or the message of any other error as it is. */
export const errorText = (service: string, err: unknown): string => noAnswerOf(service, err)?.text ?? (err instanceof Error ? err.message : String(err));

/** What a service says of itself ends as it likes, and has to end as a sentence before another one. */
export const asSentence = (text: string): string => (/[.!?…]\s*$/.test(text) ? text.trim() : `${text.trim()}.`);

/** A socket that ended before it could be used. */
export const notOpenedText = (service: string, why = ''): string => asSentence(`The connection to ${service} could not be opened${why.trim() ? `: ${why}` : ''}`);
