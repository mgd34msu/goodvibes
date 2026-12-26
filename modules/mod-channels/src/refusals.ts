/** Why a channel's service did not take a message, or gave none, in a plain sentence and with the service's own words. */
import { firstChars } from '@goodvibes/contracts';
import { readBoundedTextStream, wasConnectionLost } from '@goodvibes/sandbox';

type Reason = 'token' | 'address' | 'forbidden' | 'tooMany' | 'tooLong' | 'fault';

export interface Refusal {
  readonly text: string;
  /** How long the service wants to be left alone, when it says so. */
  readonly waitMs?: number | undefined;
}

const BODY_BYTES = 16 * 1024;
const WORDS_CHARS = 200;

const SERVICES: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  discord: 'Discord',
  whatsapp: 'WhatsApp',
  ntfy: 'ntfy',
  homeassistant: 'Home Assistant',
  matrix: 'Matrix',
  teams: 'Teams',
  mattermost: 'Mattermost',
  irc: 'The IRC server',
};

export const serviceName = (kind: string): string => SERVICES[kind] ?? 'The webhook';

const SENTENCES: Readonly<Record<Reason, string>> = {
  token: 'did not accept the token',
  address: 'does not know the address of this channel',
  forbidden: 'does not let this channel write there',
  tooMany: 'got too many requests',
  tooLong: 'did not take the message because it is too long',
  fault: 'has a fault',
};

/** What the services call it, for those that answer with one status whatever it was. */
const SAID: readonly (readonly [RegExp, Reason])[] = [
  [/too[ _]long|too[ _]large|fewer in length|characters long|longer than/i, 'tooLong'],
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

function sentence(service: string, reason: Reason | undefined, words: string | undefined, status?: number, wait?: number): string {
  const seconds = wait === undefined ? undefined : Math.ceil(wait);
  const next = seconds === undefined ? '' : ` and takes the next one in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const said = firstChars(words?.replace(/\s+/g, ' ').trim() ?? '', WORDS_CHARS);
  return `${service} ${reason ? SENTENCES[reason] : 'refused it'}${next}${status === undefined ? '' : ` (HTTP ${status})`}${said ? `: ${said}` : ''}`;
}

const reasonIn = (words: string | undefined): Reason | undefined => (words ? SAID.find(([pattern]) => pattern.test(words))?.[1] : undefined);

/** What the answer of a service that refused something says. `meaning` is for a status that means something else there. */
export async function refusalOf(service: string, resp: Response, meaning: Readonly<Record<number, Reason>> = {}): Promise<Refusal> {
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
  return { text: sentence(service, reason, words, resp.status, wait), ...(wait === undefined ? {} : { waitMs: wait * 1000 }) };
}

/** What a service said that answers "OK" and then takes nothing. */
export const refusalSaid = (service: string, words: string | undefined): string => sentence(service, reasonIn(words), words);

/** A message is not sent on to another address, which could be anyone's. */
export const movedText = (service: string, status: number): string =>
  `${service} sends on to another address (HTTP ${status}), so the address of this channel has to be changed`;

const UNREACHABLE: readonly (readonly [RegExp, string])[] = [
  [/ENOTFOUND|EAI_|getaddrinfo|DNS resolution/i, 'its address was not found'],
  [/ECONNREFUSED|ConnectionRefused|FailedToOpenSocket|Unable to connect/i, 'nothing answers at its address'],
  [/EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL/i, 'there is no connection to it'],
  [/CERT_|SELF_SIGNED|UNABLE_TO_|ERR_TLS_|certificate/i, 'its certificate is not valid'],
];

/** The error when no answer came, or the message of any other error as it is. */
export function unreachableText(service: string, err: unknown, isSending = true): string {
  if (!(err instanceof Error)) return String(err);
  const maybe = isSending ? ', so the message may have arrived' : '';
  if (err.name === 'TimeoutError') return `${service} did not answer in time${maybe}`;
  if (wasConnectionLost(err)) return `${service} ended the connection before it answered${maybe}`;
  const why = UNREACHABLE.find(([pattern]) => pattern.test(`${'code' in err ? String(err.code) : ''} ${err.message}`))?.[1];
  return why ? `${service} could not be reached: ${why}` : err.message;
}
