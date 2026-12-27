import { holdOfKeys, keyHoldReason, type OutsideKey } from './key-hold.ts';
import { RefusedError } from './rpc-parts.ts';
import { firstChars } from './text-piece.ts';

/**
 * What is said when GitLab, Jira, a mail server and the like can't be asked: the token or the address is missing or can't
 * be used, or the service refused. The apps show it where the list would stand, and an agent gets it as the answer of its
 * tool.
 */
const SERVICES: readonly (readonly [string, string])[] = [
  ['GITHUB_', 'GitHub'],
  ['GITLAB_', 'GitLab'],
  ['BITBUCKET_', 'Bitbucket'],
  ['AZURE_DEVOPS_', 'Azure DevOps'],
  ['FORGEJO_', 'Forgejo'],
  ['LINEAR_', 'Linear'],
  ['JIRA_', 'Jira'],
  ['CALDAV_', 'the CalDAV server'],
  ['IMAP_', 'the IMAP server'],
  ['SMTP_', 'the SMTP server'],
  ['GMAIL_', 'Gmail'],
  ['GOOGLE_CALENDAR_', 'Google Calendar'],
  ['OPENAI_', 'OpenAI'],
  ['ELEVENLABS_', 'ElevenLabs'],
  ['DEEPGRAM_', 'Deepgram'],
  ['GOOGLE_CLOUD_SPEECH_', 'Google Cloud'],
  ['GOOGLE_', 'Google'],
  ['AZURE_SPEECH_', 'Azure Speech'],
  ['GOODVIBES_PIPER_', 'Piper'],
  ['GOODVIBES_WHISPER_', 'Whisper'],
  ['MATRIX_', 'Matrix'],
  ['TEAMS_', 'Teams'],
  ['MATTERMOST_', 'Mattermost'],
  ['IRC_', 'IRC'],
  ['NTFY_', 'ntfy'],
  ['HOME_ASSISTANT_', 'Home Assistant'],
  ['HOMEASSISTANT_', 'Home Assistant'],
  ['HA_', 'Home Assistant'],
  ['OP_CONNECT_', 'the 1Password Connect server'],
  ['OTEL_EXPORTER_OTLP_', 'the program that takes the measurements'],
];

const KINDS: Readonly<Record<string, string>> = {
  TOKEN: 'token',
  PAT: 'token',
  API_TOKEN: 'token',
  ACCESS_TOKEN: 'access token',
  BOT_TOKEN: 'token',
  API_KEY: 'key',
  AUTH_HEADER: 'key',
  KEY: 'key',
  REGION: 'region',
  EMAIL: 'email address',
  WEBHOOK_SECRET: 'webhook secret',
  API_BASE: 'address',
  BASE_URL: 'address',
  API_URL: 'address',
  SERVER_URL: 'address',
  HOMESERVER_URL: 'address',
  SERVICE_URL: 'address',
  URL: 'address',
  HOST: 'address',
  USER: 'user name',
  USERNAME: 'user name',
  PASSWORD: 'password',
};

const serviceOf = (key: string): readonly [string, string] | undefined => SERVICES.find(([start]) => key.startsWith(start));

function nameOf(key: string): string {
  const [prefix, service] = serviceOf(key) ?? [];
  const kind = prefix === undefined ? undefined : KINDS[key.slice(prefix.length)];
  return kind === undefined ? key : `${kind} for ${service}`;
}

/**
 * What one write to the stored keys and passwords changes, all of it or nothing. `null` removes one, `undefined`
 * leaves it as it is.
 */
export type SecretChanges = Readonly<Record<string, string | null | undefined>>;

/** What a store of keys knows beside them: for each the server it is sent to, or the program it is given to. */
export interface KeyPlaces {
  /** Undefined for a key that was saved without it, as GoodVibes up to 4.4 did. */
  savedFor?(key: string): string | undefined;
  /** For the start: a key that was saved without it is for the place it has now. */
  noteFor?(places: Readonly<Record<string, string | undefined>>): void;
}

export const KEEPS_NO_KEYS = 'Keys and passwords cannot be saved here, as this service keeps none.';

/** A name that somebody chose, such as `site.shop.password`, stands there only once. */
function saidOf(key: string, what: string): string {
  const name = nameOf(key);
  return name === key ? `${key} ${what}.` : `The ${name} ${what} (${key}).`;
}

export const notEntered = (key: string): string => saidOf(key, 'is not entered yet');
export const hasLineBreak = (key: string): string => `The ${nameOf(key)} has a line break in it. Enter it again.`;
export const cantBeRead = (key: string): string => saidOf(key, "can't be read from where it is kept");

/** The same with what the password manager said that keeps it, or that this one has not answered yet. */
export function whyNotRead(key: string, kept: OutsideKey | undefined): string {
  const hold = holdOfKeys([kept]);
  const reason = hold && keyHoldReason(hold);
  if (reason === undefined) return cantBeRead(key);
  return hold?.why === 'awaited' ? reason : `${cantBeRead(key)} ${reason}`;
}

const EXAMPLES: Readonly<Record<string, string>> = {
  IRC_SERVER_URL: 'ircs://irc.example.com',
  TEAMS_SERVICE_URL: 'https://smba.trafficmanager.net',
  HOME_ASSISTANT_URL: 'http://homeassistant.local:8123',
  OPENAI_BASE_URL: 'https://api.openai.com/v1',
  CALDAV_URL: 'https://caldav.example.com',
  IMAP_HOST: 'imap.example.com',
  SMTP_HOST: 'smtp.example.com',
  OP_CONNECT_HOST: 'https://connect.example.com',
};

/** For what was typed instead of an address. */
export const hasToLookLike = (addressKey: string): string =>
  `The ${nameOf(addressKey)} has to look like ${EXAMPLES[addressKey] ?? `https://${(serviceOf(addressKey)?.[1] ?? 'server').toLowerCase().replaceAll(' ', '')}.example.com`}.`;

/** Nobody has said yet that the saved token is for this address: whatever else runs on the computer could have set it. */
export const addressNotSaved = (tokenKey: string, addressKey: string): string =>
  `The ${nameOf(tokenKey)} is saved in GoodVibes, but the address is only set where GoodVibes was started (${addressKey}). Save it in GoodVibes too.`;

const SIGN_IN_PARTS: Readonly<Record<string, string>> = {
  username: 'user name',
  password: 'password',
  accessToken: 'access token',
  refreshToken: 'refresh token',
  clientId: 'client ID',
  clientSecret: 'client secret',
};
const signInPart = (part: string): string => SIGN_IN_PARTS[part] ?? part;

/** `parts` are kept in a password manager, and the sign-in of a mailbox or calendar only says where. `kept` is what is known of these. */
export function partsNotRead(whose: string, parts: readonly string[], kept: readonly (OutsideKey | undefined)[] = []): string {
  const hold = holdOfKeys(kept);
  const reason = hold && keyHoldReason(hold);
  return `What ${whose} signs in with can't be read from the password manager: ${parts.map(signInPart).join(', ')}.${reason === undefined ? '' : ` ${reason}`}`;
}

export const partHasLineBreak = (part: string): string => `The ${signInPart(part)} has a line break in it. Enter it again.`;

/** What was entered is `env:…`, `secret://…` and the like. */
export const onlySaysWhere = (part: string, canBeInOnePassword: boolean): string =>
  `This only says where the ${signInPart(part)} is kept. Enter the ${signInPart(part)} itself${canBeInOnePassword ? ', or its place in 1Password (op://…)' : ''}.`;

/** The address was changed or taken away without entering a token for the server that is asked now. */
export const givenForOther = (tokenKey: string, isFor: string, goesTo: string, isSaved: boolean): string =>
  `The ${nameOf(tokenKey)} was ${isSaved ? 'saved' : 'set where GoodVibes was started'} for ${isFor} and is not sent to ${goesTo}: enter the one for ${goesTo}.`;

/** For a key that stays with its own service whatever address was entered, as another server can take the same one. */
export const canBeForBoth = (tokenKey: string, isFor: string, goesTo: string, isSaved: boolean): string =>
  `The ${nameOf(tokenKey)} was ${isSaved ? 'saved' : 'set where GoodVibes was started'} for ${isFor} and is not sent to ${goesTo}. If ${goesTo} takes the same one, enter it once more.`;

export const serverNotKnown = (tokenKey: string, goesTo: string): string =>
  `It is not known which server the ${nameOf(tokenKey)} is for, so it is not sent to ${goesTo}: enter it again.`;

export const notEncrypted = (tokenKey: string, host: string): string =>
  `The ${nameOf(tokenKey)} is not sent to ${host} without encryption. Use an address with https://.`;

/** `what` is the part of the address that was typed: the workspace, the repository and so on. */
export const cantBe = (typed: string, what: string, service: string): string =>
  `"${firstChars(typed, 120)}" can't be the ${what} at ${service}.`;

const REFUSALS: Readonly<Record<number, string>> = {
  401: 'does not accept the token',
  403: 'does not let this token do that',
  404: 'finds nothing there, or the token may not see it',
  429: 'got too many requests, so try again later',
};

/** What is entered for the service is missing or can't be used. The apps offer the fields for it. */
export class SignInNeededError extends RefusedError {
  constructor(message: string) {
    super('SIGN_IN_NEEDED', message);
  }
}

/** With another token these may be answered. */
const NEEDS_SIGN_IN: ReadonlySet<number> = new Set([401, 403, 404]);

export class ServiceRefusedError extends RefusedError {
  /** `said` is the reason that the service gave. */
  constructor(service: string, readonly status: number, said?: string) {
    const refusal = said === undefined
      ? REFUSALS[status] ?? (status >= 500 ? 'has a fault' : 'refused this')
      : `refused this: ${said.replace(/\.$/, '')}`;
    super(NEEDS_SIGN_IN.has(status) ? 'SIGN_IN_NEEDED' : 'SERVICE_REFUSED', `${service} ${refusal} (HTTP ${status}).`);
  }
}

export const inMinutes = (waitMs: number): string => {
  const minutes = Math.max(1, Math.ceil(waitMs / 60_000));
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
};

export const askedTooOften = (service: string): string => `${service} was asked too often`;

/** A service answers again only later. */
export class AskedTooOftenError extends RefusedError {
  /**
   * `why` has no full stop. `waitMs` is how long the service said to wait, if it did. With `isForToken` it would answer
   * more often if there were a token.
   */
  constructor(readonly why: string, readonly waitMs: number | undefined, readonly isForToken = false) {
    super(isForToken ? 'SIGN_IN_NEEDED' : 'SERVICE_REFUSED', `${why}. ${waitMs === undefined ? 'Try again later.' : `It answers again in ${inMinutes(waitMs)}.`}`);
  }
}

/** A branch that is asked for is only on this computer so far, or no longer there. */
export class BranchNotThereError extends RefusedError {
  constructor(readonly service: string, readonly branch: string, wasThere = false) {
    super('BRANCH_NOT_THERE', `${service} doesn't have ${branch} ${wasThere ? 'any more' : 'yet'}.`);
  }
}

/** It is not there, or the token may not read it. */
export const isNotReadable = (err: unknown): boolean =>
  err instanceof ServiceRefusedError && (err.status === 403 || err.status === 404);

export const serviceMoved = (service: string, status: number): string =>
  `${service} leads on to another address (HTTP ${status}). Enter the one it really has.`;
