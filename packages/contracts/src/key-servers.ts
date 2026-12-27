import {
  addressNotSaved, canBeForBoth, cantBeRead, givenForOther, hasLineBreak, hasToLookLike, notEntered, serverNotKnown, SignInNeededError,
  type SecretChanges,
} from './saved-keys.ts';
import { isAtServerOf } from './server-address.ts';

/** Reads what is entered under a name. */
type ReadKey = (name: string) => string | undefined;

interface Destination {
  /** The name under which the address is entered. */
  readonly address: string;
  /** All names under which it can stand, that of a form of the app included, when there are others. The first that has one counts. */
  readonly names?: readonly string[] | undefined;
  /** Where the calls go without one. */
  readonly usual?: string | undefined;
  /** Up to 4.4 the key went there whatever stood under `address`. */
  readonly wentToUsual?: true | undefined;
  /** What is asked there with the key doesn't go by `address`, so the key may go there whatever else it is for. */
  readonly staysWithUsual?: true | undefined;
  /** It begins with ircs://, or is only the name of a computer, and not an address with https:// or http://. */
  readonly kind?: 'irc' | 'host' | undefined;
}

const GITHUB: Destination = { address: 'GITHUB_API_BASE', usual: 'https://api.github.com', wentToUsual: true };
/** What the token for Home Assistant and its address can be called, the first that is there counts. */
export const HOME_ASSISTANT_TOKENS = [
  'HOME_ASSISTANT_TOKEN', 'HOMEASSISTANT_TOKEN', 'HA_TOKEN', 'HOME_ASSISTANT_ACCESS_TOKEN', 'HOMEASSISTANT_ACCESS_TOKEN', 'HA_ACCESS_TOKEN',
] as const;
export const HOME_ASSISTANT_ADDRESSES = ['HOME_ASSISTANT_URL', 'HOMEASSISTANT_URL', 'HA_URL'] as const;
/** The address from the form counts before one that was entered by name. */
const HOME_ASSISTANT: Destination = { address: 'HOME_ASSISTANT_URL', names: ['homeassistant.address', ...HOME_ASSISTANT_ADDRESSES] };

/** The keys that go to a server whose address can be entered. */
const SENT_TO: ReadonlyMap<string, Destination> = new Map<string, Destination>([
  ['GITHUB_TOKEN', GITHUB],
  ['GH_TOKEN', GITHUB],
  ['GITLAB_TOKEN', { address: 'GITLAB_API_BASE', usual: 'https://gitlab.com' }],
  ['FORGEJO_TOKEN', { address: 'FORGEJO_API_BASE' }],
  ['BITBUCKET_TOKEN', { address: 'BITBUCKET_API_BASE', usual: 'https://bitbucket.org' }],
  ['AZURE_DEVOPS_PAT', { address: 'AZURE_DEVOPS_API_BASE', usual: 'https://dev.azure.com' }],
  ['LINEAR_API_KEY', { address: 'LINEAR_API_URL', usual: 'https://api.linear.app/graphql' }],
  ['JIRA_API_TOKEN', { address: 'JIRA_BASE_URL' }],
  ['MATRIX_ACCESS_TOKEN', { address: 'MATRIX_HOMESERVER_URL', names: ['MATRIX_HOMESERVER_URL', 'channels.target.origin:matrix'] }],
  ['TEAMS_BOT_TOKEN', { address: 'TEAMS_SERVICE_URL', names: ['TEAMS_SERVICE_URL', 'channels.target.origin:teams'], usual: 'https://smba.trafficmanager.net' }],
  ['MATTERMOST_TOKEN', { address: 'MATTERMOST_SERVER_URL', names: ['MATTERMOST_SERVER_URL', 'channels.target.origin:mattermost'] }],
  ['IRC_PASSWORD', { address: 'IRC_SERVER_URL', names: ['IRC_SERVER_URL', 'channels.target.origin:irc'], kind: 'irc' }],
  ['NTFY_ACCESS_TOKEN', { address: 'NTFY_SERVER_URL' }],
  ...HOME_ASSISTANT_TOKENS.map((key) => [key, HOME_ASSISTANT] as const),
  // The address that is saved is for speech alone, the models don't go by it.
  ['OPENAI_API_KEY', { address: 'OPENAI_BASE_URL', usual: 'https://api.openai.com/v1', staysWithUsual: true }],
  ['CALDAV_PASSWORD', { address: 'CALDAV_URL' }],
  ['IMAP_PASSWORD', { address: 'IMAP_HOST', kind: 'host' }],
  ['SMTP_PASSWORD', { address: 'SMTP_HOST', kind: 'host' }],
  ['OP_CONNECT_TOKEN', { address: 'OP_CONNECT_HOST' }],
]);

export const KEYS_FOR_SERVERS: readonly string[] = [...SENT_TO.keys()];

/** Noted with a key when it can't be told which server it is for. */
const NOT_KNOWN = '';

const LINE_BREAK_RE = /[\r\n\0]/;
/** Such as `op://…`, which stands for a key that is kept elsewhere. */
const REFERENCE_RE = /(?:^|[\s=,;:'"])(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;

function canBeAddress(text: string, { kind }: Pick<Destination, 'kind'>): boolean {
  if (kind === 'host') return REFERENCE_RE.test(text) ? !/^(?:https?|imaps?|smtps?):/i.test(text) : /^[^\s/]+$/.test(text);
  const scheme = /^(https?|ircs?):/i.exec(text)?.[1]?.toLowerCase();
  if (scheme === undefined) return REFERENCE_RE.test(text);
  return (kind === 'irc' ? scheme === 'ircs' : scheme.startsWith('http')) && URL.canParse(text.replace(/^ircs/i, 'https'));
}

/** What is saved as an address. The form for Home Assistant saves with it when that was. */
function savedAs(text: string | undefined): string | undefined {
  const saved = text?.trim();
  if (!saved?.startsWith('{')) return saved || undefined;
  try {
    const { url } = JSON.parse(saved) as { readonly url?: unknown };
    return (typeof url === 'string' && url.trim()) || undefined;
  } catch {
    return saved;
  }
}

const namesOf = ({ address, names = [address] }: Destination): readonly string[] => names;

/** Every name under which the address of a server is entered. An address that is a key by itself, as that of a webhook, isn't among them. */
const ADDRESSES: ReadonlyMap<string, Pick<Destination, 'kind'>> = new Map<string, Pick<Destination, 'kind'>>([
  ...[...SENT_TO.values()].flatMap((to) => namesOf(to).map((name) => [name, to] as const)),
  ...['SEARXNG_URL', 'GOODVIBES_WHISPER_URL', 'GOODVIBES_PIPER_URL'].map((name) => [name, {}] as const),
]);

/** The address of a server in what is saved under a name for one, as it was entered. Undefined for everything else, such as `op://…`. */
export function savedServerAddress(name: string, value: string): string | undefined {
  const to = ADDRESSES.get(name);
  const address = to && savedAs(value);
  if (!to || !address || !canBeAddress(address, to)) return undefined;
  return to.kind === 'host' || /^(?:https?|ircs):/i.test(address) ? address : undefined;
}

/** For what is about to be saved: refuses what can't be the address of a server, so that the one before stays in force. */
export function assertAddresses(changes: SecretChanges): void {
  for (const to of new Set(SENT_TO.values())) {
    for (const name of namesOf(to)) {
      const typed = savedAs(changes[name] ?? undefined);
      if (typed && !canBeAddress(typed, to)) throw new SignInNeededError(hasToLookLike(to.address));
    }
  }
}

/** `https://github.com` for `https://api.github.com/`. A reference to a password manager stays as it is. */
function serverIn(address: string, { kind }: Pick<Destination, 'kind'>): string {
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
  if (kind === 'host') return hasScheme ? address : address.toLowerCase().replace(/(?<!:):\d+$/, '');
  const url = hasScheme ? address : `${kind === 'irc' ? 'ircs' : 'https'}://${address}`;
  if (kind === 'irc') return url;
  if (!/^https?:/i.test(url) || !URL.canParse(url)) return address;
  const { protocol, host } = new URL(url);
  const name = host.replace(/\.(?=:|$)/, '');
  return `${protocol}//${name.replace(/^(?:api|www)\.(?=(?:github\.com|gitlab\.com|bitbucket\.org|linear\.app|[^.]+\.ghe\.com)$)/, '')}`;
}

function addressIn(to: Destination, read: ReadKey): string | undefined {
  for (const name of namesOf(to)) {
    const address = savedAs(read(name));
    if (address) return address;
  }
  return undefined;
}

/** The server that a key goes to with the address that `read` finds. Undefined without one, and for every other key. */
function serverOfKey(key: string, read: ReadKey): string | undefined {
  const to = SENT_TO.get(key);
  const address = to && (addressIn(to, read) ?? to.usual);
  return address ? serverIn(address, to) : undefined;
}

/**
 * The server of a key that was saved without a note of it, by a version up to 4.4. That one refused to send a saved key
 * to an address out of the environment, so with such a one it isn't known what the key is for.
 */
function serverOfOlderKey(key: string, saved: ReadKey, env: ReadKey): string | undefined {
  const to = SENT_TO.get(key);
  if (to === undefined) return undefined;
  if (to.wentToUsual) return serverOfKey(key, () => undefined);
  return !addressIn(to, saved) && addressIn(to, env) ? NOT_KNOWN : serverOfKey(key, saved);
}

/** For which server each key is that was saved without a note of it. */
export const placesOfOlderKeys = (saved: ReadKey, env: ReadKey): Readonly<Record<string, string | undefined>> =>
  Object.fromEntries(KEYS_FOR_SERVERS.map((key) => [key, serverOfOlderKey(key, saved, env)]));

/**
 * The note of a key after a write that changed what is saved from `before` to `after`: a new key is for the server in
 * force from now on, and one that stays for the server it had.
 */
export function noteAfter(
  key: string,
  { isNew, note, before, after, env }: { readonly isNew: boolean; readonly note: string | undefined; readonly before: ReadKey; readonly after: ReadKey; readonly env: ReadKey },
): string | undefined {
  const to = SENT_TO.get(key);
  const saved = to && addressIn(to, after);
  const inForce = (): string | undefined => (to && saved !== undefined ? serverIn(saved, to) : serverOfKey(key, env));
  if (isNew) return note ?? inForce();
  const kept = note ?? serverOfOlderKey(key, before, env);
  const isSavedNow = to !== undefined && saved !== undefined && saved !== addressIn(to, before);
  return kept || (isSavedNow ? inForce() : kept);
}

/** What is entered: in GoodVibes, or else where it was started. */
export interface EnteredKeys {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads what is saved in GoodVibes. */
  readonly saved: ReadKey | undefined;
  /** Also true for one that is saved and can't be read. */
  readonly isSaved: ((name: string) => boolean) | undefined;
  /** The server that a saved key was saved for. Undefined where that isn't noted. */
  readonly savedFor: ReadKey | undefined;
}

export interface EnteredKey {
  readonly value: string | undefined;
  readonly isSaved: boolean;
}

/** Why `token` isn't sent to the address in force, wherever each of the two comes from. */
export function whyNotSent(key: string, token: EnteredKey, address: EnteredKey, { env, savedFor }: Pick<EnteredKeys, 'env' | 'savedFor'>): string | undefined {
  const to = SENT_TO.get(key);
  const goesTo = serverOfKey(key, () => address.value);
  if (to === undefined || goesTo === undefined || !token.value?.trim()) return undefined;
  if (to.staysWithUsual && isAtServerOf(goesTo, to.usual)) return undefined;
  const refusal = (isFor: string): string | undefined => {
    if (to.kind === 'host' ? serverIn(isFor, to) === goesTo : isAtServerOf(goesTo, isFor)) return undefined;
    return to.staysWithUsual ? canBeForBoth(key, isFor, goesTo, token.isSaved) : givenForOther(key, isFor, goesTo, token.isSaved);
  };
  if (!token.isSaved) {
    const readEnv = (name: string): string | undefined => env[name];
    // Alone in the environment, it is for the address that is saved.
    const isFor = addressIn(to, readEnv) || to.wentToUsual ? serverOfKey(key, readEnv) : undefined;
    return isFor === undefined ? undefined : refusal(isFor);
  }
  const isFor = savedFor?.(key);
  if (isFor) return refusal(isFor);
  if (!address.isSaved && address.value?.trim()) return addressNotSaved(key, to.address);
  return isFor === NOT_KNOWN ? serverNotKnown(key, goesTo) : undefined;
}

/** What is entered under a name. What is saved comes first, also when it can't be read. */
export function readEntered(name: string, { env, saved, isSaved }: Omit<EnteredKeys, 'savedFor'>): EnteredKey {
  const own = saved?.(name);
  const isOwn = Boolean(own?.trim());
  if (!isOwn && isSaved?.(name)) throw new SignInNeededError(cantBeRead(name));
  const value = isOwn ? own : env[name];
  if (value !== undefined && LINE_BREAK_RE.test(value)) throw new SignInNeededError(hasLineBreak(name));
  return { value, isSaved: isOwn };
}

/** A key as it can be sent. Refuses one that is missing, or is still a reference to where it is kept. */
export function usableKey(entered: string | undefined, name: string): string {
  if (entered !== undefined && LINE_BREAK_RE.test(entered)) throw new SignInNeededError(hasLineBreak(name));
  const value = entered?.trim();
  if (!value) throw new SignInNeededError(notEntered(name));
  if (REFERENCE_RE.test(value)) throw new SignInNeededError(cantBeRead(name));
  return value;
}

/** The token that is in force for a service and the address it goes to. Refuses when the two don't belong together. */
export function signInFor(tokenKey: string, entered: EnteredKeys): { readonly token: string; readonly isSaved: boolean; readonly address: string } {
  const { address: addressKey = '', usual, kind } = SENT_TO.get(tokenKey) ?? {};
  const token = readEntered(tokenKey, entered);
  const address = readEntered(addressKey, entered);
  const inForce = address.value?.trim() || usual;
  if (inForce === undefined) throw new SignInNeededError(notEntered(addressKey));
  const usable = usableKey(token.value, tokenKey);
  if (!canBeAddress(inForce, { kind })) throw new SignInNeededError(hasToLookLike(addressKey));
  const problem = whyNotSent(tokenKey, token, address, entered);
  if (problem !== undefined) throw new SignInNeededError(problem);
  return { token: usable, isSaved: token.isSaved, address: inForce };
}
