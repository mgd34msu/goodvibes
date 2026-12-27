import {
  addressNotSaved, canBeForBoth, cantBeRead, givenForOther, hasLineBreak, hasToLookLike, notEntered, serverNotKnown, SignInNeededError,
  type SecretChanges,
} from './saved-keys.ts';
import { isAtServerOf } from './server-address.ts';

/** Reads what is entered under a name. */
type ReadKey = (name: string) => string | undefined;

export interface Destination {
  /** The name under which the address is entered. */
  readonly address: string;
  /** All names under which it can stand, that of a form of the app included, when there are others. The first that has one counts. */
  readonly names?: readonly string[] | undefined;
  /** Where the calls go without one. */
  readonly usual?: string | undefined;
  /** Up to 4.4 the key went there whatever stood under `address`. */
  readonly wentToUsual?: true | undefined;
  /** The address is only read where GoodVibes is started. What is saved under its name, if anything, is for other calls. */
  readonly isVariable?: true | undefined;
  /** Some of these calls go to `usual` whatever is entered. */
  readonly alsoToUsual?: true | undefined;
  /** It begins with ircs://, or is only the name of a computer, and not an address with https:// or http://. */
  readonly kind?: 'irc' | 'host' | undefined;
}

/** By the name of a key, all that it is sent to. */
export type KeyDestinations = ReadonlyMap<string, readonly Destination[]>;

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
  // For speech.
  ['OPENAI_API_KEY', { address: 'OPENAI_BASE_URL', usual: 'https://api.openai.com/v1' }],
  ['CALDAV_PASSWORD', { address: 'CALDAV_URL' }],
  ['IMAP_PASSWORD', { address: 'IMAP_HOST', kind: 'host' }],
  ['SMTP_PASSWORD', { address: 'SMTP_HOST', kind: 'host' }],
  ['OP_CONNECT_TOKEN', { address: 'OP_CONNECT_HOST' }],
]);

/** What else is asked with one of these: with that of OpenAI its models, which don't go by the address that is saved for speech. */
const ALSO_SENT_TO: KeyDestinations = new Map<string, readonly Destination[]>([
  ['OPENAI_API_KEY', [{ address: 'OPENAI_BASE_URL', usual: 'https://api.openai.com/v1', isVariable: true }]],
]);

/** `more` are the keys that only a part of GoodVibes knows of, such as those of the providers. */
export const keysForServers = (more: KeyDestinations = new Map()): readonly string[] => [...new Set([...SENT_TO.keys(), ...more.keys()])];

const destinationsOf = (key: string, more: KeyDestinations | undefined): readonly Destination[] =>
  [SENT_TO.get(key) ?? [], ALSO_SENT_TO.get(key) ?? [], more?.get(key) ?? []].flat();

/** Noted with a key when it can't be told which server it is for. */
const NOT_KNOWN = '';

/** The servers in the note of a key. There are several when what is asked with it goes to more than one. */
export const serversIn = (note: string): readonly string[] => note.split('\n').filter(Boolean);

/** The note for a key of these servers. Undefined when it goes to none, and `''` when it isn't known to which. */
export function noteOf(servers: readonly (string | undefined)[]): string | undefined {
  const all = servers.filter((server) => server !== undefined);
  return all.length === 0 ? undefined : [...new Set(all)].filter(Boolean).join('\n');
}

/** Whether a saved key with this note may go to `address`. One that has none was saved for whatever is in force. */
export const isKeyFor = (address: string, note: string | undefined): boolean =>
  note === undefined || serversIn(note).some((server) => isAtServerOf(address, server));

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
export function serverIn(address: string, { kind }: Pick<Destination, 'kind'> = {}): string {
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

/** The server that a key goes to with the address that `read` finds. Undefined without one. */
function serverWith(to: Destination, read: ReadKey): string | undefined {
  const address = addressIn(to, read) ?? to.usual;
  return address ? serverIn(address, to) : undefined;
}

/** The address that is saved, as far as these calls go by one that is. */
const savedAddress = (to: Destination, saved: ReadKey): string | undefined => (to.isVariable ? undefined : addressIn(to, saved));

/** All servers that a key goes to by now. */
function serversInForce(all: readonly Destination[], saved: ReadKey, env: ReadKey): string | undefined {
  return noteOf(all.flatMap((to) => [
    serverWith(to, savedAddress(to, saved) === undefined ? env : saved),
    to.alsoToUsual && to.usual ? serverIn(to.usual, to) : undefined,
  ]));
}

/**
 * The servers of a key that was saved without a note of it, by a version up to 4.4. That one refused to send a token to
 * an address out of the environment, so with such a one it isn't known what it is for. The keys of the providers went there.
 */
function serversOfOlderKey(all: readonly Destination[], saved: ReadKey, env: ReadKey): string | undefined {
  return noteOf(all.map((to) => {
    if (to.isVariable) return serversInForce([to], saved, env);
    if (to.wentToUsual) return serverWith(to, () => undefined);
    return !addressIn(to, saved) && addressIn(to, env) ? NOT_KNOWN : serverWith(to, saved);
  }));
}

/** For which servers each key is that was saved without a note of it. */
export const placesOfOlderKeys = (saved: ReadKey, env: ReadKey, more?: KeyDestinations): Readonly<Record<string, string | undefined>> =>
  Object.fromEntries(keysForServers(more).map((key) => [key, serversOfOlderKey(destinationsOf(key, more), saved, env)]));

/**
 * The note of a key after a write that changed what is saved from `before` to `after`: a new key is for the servers in
 * force from now on, and one that stays for those it had.
 */
export function noteAfter(
  key: string,
  { isNew, note, before, after, env, more }: {
    readonly isNew: boolean;
    readonly note: string | undefined;
    readonly before: ReadKey;
    readonly after: ReadKey;
    readonly env: ReadKey;
    readonly more?: KeyDestinations | undefined;
  },
): string | undefined {
  const all = destinationsOf(key, more);
  if (isNew) return note ?? serversInForce(all, after, env);
  const kept = note ?? serversOfOlderKey(all, before, env);
  const isSavedNow = all.some((to) => {
    const address = savedAddress(to, after);
    return address !== undefined && address !== savedAddress(to, before);
  });
  return kept || (isSavedNow ? serversInForce(all, after, env) : kept);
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
  const goesTo = to && serverWith(to, () => address.value);
  if (to === undefined || goesTo === undefined || !token.value?.trim()) return undefined;
  const isForMore = ALSO_SENT_TO.has(key);
  const refusal = (isFor: string): string | undefined => {
    if (to.kind === 'host' ? serverIn(isFor, to) === goesTo : isKeyFor(goesTo, isFor)) return undefined;
    const servers = serversIn(isFor).join(' and ');
    return isForMore ? canBeForBoth(key, servers, goesTo, token.isSaved) : givenForOther(key, servers, goesTo, token.isSaved);
  };
  if (!token.isSaved) {
    // OpenAI itself may have it, whatever address stands beside it.
    if (isForMore && isAtServerOf(goesTo, to.usual)) return undefined;
    const readEnv = (name: string): string | undefined => env[name];
    // Alone in the environment, it is for the address that is saved.
    const isFor = addressIn(to, readEnv) || to.wentToUsual ? serverWith(to, readEnv) : undefined;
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
