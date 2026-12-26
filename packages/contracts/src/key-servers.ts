import {
  addressNotSaved, cantBeRead, givenForOther, hasLineBreak, hasToLookLike, notEntered, serverNotKnown, SignInNeededError, type SecretChanges,
} from './saved-keys.ts';
import { isAtServerOf } from './server-address.ts';

/** Reads what is entered under a name. */
type ReadKey = (name: string) => string | undefined;

interface Destination {
  /** The name under which the address is entered. */
  readonly address: string;
  /** Where the calls go without one. */
  readonly usual?: string | undefined;
  /** Up to 4.4 the key went there whatever stood under `address`. */
  readonly wentToUsual?: true | undefined;
}

const GITHUB: Destination = { address: 'GITHUB_API_BASE', usual: 'https://api.github.com', wentToUsual: true };

/** The keys that go to a server whose address can be entered. */
const SENT_TO: ReadonlyMap<string, Destination> = new Map([
  ['GITHUB_TOKEN', GITHUB],
  ['GH_TOKEN', GITHUB],
  ['GITLAB_TOKEN', { address: 'GITLAB_API_BASE', usual: 'https://gitlab.com' }],
  ['FORGEJO_TOKEN', { address: 'FORGEJO_API_BASE' }],
  ['BITBUCKET_TOKEN', { address: 'BITBUCKET_API_BASE', usual: 'https://bitbucket.org' }],
  ['AZURE_DEVOPS_PAT', { address: 'AZURE_DEVOPS_API_BASE', usual: 'https://dev.azure.com' }],
  ['LINEAR_API_KEY', { address: 'LINEAR_API_URL', usual: 'https://api.linear.app/graphql' }],
  ['JIRA_API_TOKEN', { address: 'JIRA_BASE_URL' }],
]);

export const KEYS_FOR_SERVERS: readonly string[] = [...SENT_TO.keys()];

/** Noted with a key when it can't be told which server it is for. */
const NOT_KNOWN = '';

const LINE_BREAK_RE = /[\r\n\0]/;
/** Such as `op://…`, which stands for a key that is kept elsewhere. */
const REFERENCE_RE = /(?:^|[\s=,;:'"])(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;

const canBeAddress = (text: string): boolean => (/^https?:/i.test(text) ? URL.canParse(text) : REFERENCE_RE.test(text));

/** For what is about to be saved: refuses what can't be the address of a server, so that the one before stays in force. */
export function assertAddresses(changes: SecretChanges): void {
  for (const { address } of SENT_TO.values()) {
    const typed = changes[address]?.trim();
    if (typed && !canBeAddress(typed)) throw new SignInNeededError(hasToLookLike(address));
  }
}

/** `https://github.com` for `https://api.github.com/`. A reference to a password manager stays as it is. */
function serverIn(address: string): string {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  if (!/^https?:/i.test(url) || !URL.canParse(url)) return address;
  const { protocol, host } = new URL(url);
  const name = host.replace(/\.(?=:|$)/, '');
  return `${protocol}//${name.replace(/^(?:api|www)\.(?=(?:github\.com|gitlab\.com|bitbucket\.org|linear\.app|[^.]+\.ghe\.com)$)/, '')}`;
}

/** The server that a key goes to with the address that `read` finds. Undefined without one, and for every other key. */
function serverOfKey(key: string, read: ReadKey): string | undefined {
  const to = SENT_TO.get(key);
  const address = to && (read(to.address)?.trim() || to.usual);
  return address ? serverIn(address) : undefined;
}

/**
 * The server of a key that was saved without a note of it, by a version up to 4.4. That one refused to send a saved key
 * to an address out of the environment, so with such a one it isn't known what the key is for.
 */
function serverOfOlderKey(key: string, saved: ReadKey, env: ReadKey): string | undefined {
  const to = SENT_TO.get(key);
  if (to === undefined) return undefined;
  if (to.wentToUsual) return serverOfKey(key, () => undefined);
  return !saved(to.address)?.trim() && env(to.address)?.trim() ? NOT_KNOWN : serverOfKey(key, saved);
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
  const inForce = (): string | undefined => serverOfKey(key, (name) => after(name)?.trim() || env(name));
  if (isNew) return note ?? inForce();
  const kept = note ?? serverOfOlderKey(key, before, env);
  const address = SENT_TO.get(key)?.address;
  const isSavedNow = address !== undefined && Boolean(after(address)?.trim()) && after(address) !== before(address);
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
  if (!token.isSaved) {
    // Alone in the environment, it is for the address that is saved.
    const isFor = env[to.address]?.trim() || to.wentToUsual ? serverOfKey(key, (name) => env[name]) : undefined;
    return isFor === undefined || isAtServerOf(goesTo, isFor) ? undefined : givenForOther(key, isFor, goesTo, false);
  }
  const isFor = savedFor?.(key);
  if (isFor) return isAtServerOf(goesTo, isFor) ? undefined : givenForOther(key, isFor, goesTo, true);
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
  const { address: addressKey = '', usual } = SENT_TO.get(tokenKey) ?? {};
  const token = readEntered(tokenKey, entered);
  const address = readEntered(addressKey, entered);
  const inForce = address.value?.trim() || usual;
  if (inForce === undefined) throw new SignInNeededError(notEntered(addressKey));
  const usable = usableKey(token.value, tokenKey);
  if (!canBeAddress(inForce)) throw new SignInNeededError(hasToLookLike(addressKey));
  const problem = whyNotSent(tokenKey, token, address, entered);
  if (problem !== undefined) throw new SignInNeededError(problem);
  return { token: usable, isSaved: token.isSaved, address: inForce };
}
