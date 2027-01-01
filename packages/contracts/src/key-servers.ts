import type { OutsideKey } from './key-availability.ts';
import { hasLineBreak, hasToLookLike, notEntered, SignInNeededError, whyNotRead, type SecretChanges } from './service-credentials.ts';

/** Reads what is entered under a name. */
type ReadKey = (name: string) => string | undefined;

interface Destination {
  /** The name under which the address is entered. */
  readonly address: string;
  /** All names under which it can stand, that of a form of the app included, when there are others. */
  readonly names?: readonly string[] | undefined;
  /** Where the calls go without one. */
  readonly usual?: string | undefined;
  /** It begins with ircs://, or is only the name of a computer, and not an address with https:// or http://. */
  readonly kind?: 'irc' | 'host' | undefined;
}

/** What the token for Home Assistant and its address can be called, the first that is there counts. */
export const HOME_ASSISTANT_TOKENS = [
  'HOME_ASSISTANT_TOKEN', 'HOMEASSISTANT_TOKEN', 'HA_TOKEN', 'HOME_ASSISTANT_ACCESS_TOKEN', 'HOMEASSISTANT_ACCESS_TOKEN', 'HA_ACCESS_TOKEN',
] as const;
export const HOME_ASSISTANT_ADDRESSES = ['HOME_ASSISTANT_URL', 'HOMEASSISTANT_URL', 'HA_URL'] as const;

/** Where the keys go to whose address can be entered. */
const SENT_TO: ReadonlyMap<string, Destination> = new Map<string, Destination>([
  ['GITHUB_TOKEN', { address: 'GITHUB_API_BASE', usual: 'https://api.github.com' }],
  ['GITLAB_TOKEN', { address: 'GITLAB_API_BASE', usual: 'https://gitlab.com' }],
  ['FORGEJO_TOKEN', { address: 'FORGEJO_API_BASE' }],
  ['BITBUCKET_TOKEN', { address: 'BITBUCKET_API_BASE', usual: 'https://bitbucket.org' }],
  ['AZURE_DEVOPS_PAT', { address: 'AZURE_DEVOPS_API_BASE', usual: 'https://dev.azure.com' }],
  ['LINEAR_API_KEY', { address: 'LINEAR_API_URL', usual: 'https://api.linear.app/graphql' }],
  ['JIRA_API_TOKEN', { address: 'JIRA_BASE_URL' }],
  ['TEAMS_BOT_TOKEN', { address: 'TEAMS_SERVICE_URL', names: ['TEAMS_SERVICE_URL', 'channels.target.origin:teams'] }],
  ['IRC_PASSWORD', { address: 'IRC_SERVER_URL', names: ['IRC_SERVER_URL', 'channels.target.origin:irc'], kind: 'irc' }],
  ['NTFY_ACCESS_TOKEN', { address: 'NTFY_SERVER_URL' }],
  ['HOME_ASSISTANT_TOKEN', { address: 'HOME_ASSISTANT_URL', names: ['homeassistant.address', ...HOME_ASSISTANT_ADDRESSES] }],
  // For speech.
  ['OPENAI_API_KEY', { address: 'OPENAI_BASE_URL' }],
  ['CALDAV_PASSWORD', { address: 'CALDAV_URL' }],
  ['IMAP_PASSWORD', { address: 'IMAP_HOST', kind: 'host' }],
  ['SMTP_PASSWORD', { address: 'SMTP_HOST', kind: 'host' }],
  ['OP_CONNECT_TOKEN', { address: 'OP_CONNECT_HOST' }],
]);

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
  for (const to of SENT_TO.values()) {
    for (const name of namesOf(to)) {
      const typed = savedAs(changes[name] ?? undefined);
      if (typed && !canBeAddress(typed, to)) throw new SignInNeededError(hasToLookLike(to.address));
    }
  }
}

/** What is entered: in GoodVibes, or else where it was started. */
export interface EnteredKeys {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads what is saved in GoodVibes. */
  readonly saved: ReadKey | undefined;
  /** Also true for one that is saved and can't be read. */
  readonly isSaved: ((name: string) => boolean) | undefined;
  /** Knows why another password manager did not give one. */
  readonly outsideKey?: ((name: string) => OutsideKey | undefined) | undefined;
}

export interface EnteredKey {
  readonly value: string | undefined;
  readonly isSaved: boolean;
}

/** What is entered under a name. What is saved comes first, also when it can't be read. */
export function readEntered(name: string, { env, saved, isSaved, outsideKey }: EnteredKeys): EnteredKey {
  const own = saved?.(name);
  const isOwn = Boolean(own?.trim());
  if (!isOwn && isSaved?.(name)) throw new SignInNeededError(whyNotRead(name, outsideKey?.(name)));
  const value = isOwn ? own : env[name];
  if (value !== undefined && LINE_BREAK_RE.test(value)) throw new SignInNeededError(hasLineBreak(name));
  return { value, isSaved: isOwn };
}

/** A key as it can be sent. Refuses one that is missing, or is still a reference to where it is kept. */
export function usableKey(entered: string | undefined, name: string, outsideKey?: EnteredKeys['outsideKey']): string {
  if (entered !== undefined && LINE_BREAK_RE.test(entered)) throw new SignInNeededError(hasLineBreak(name));
  const value = entered?.trim();
  if (!value) throw new SignInNeededError(notEntered(name));
  if (REFERENCE_RE.test(value)) throw new SignInNeededError(whyNotRead(name, outsideKey?.(name)));
  return value;
}

/** The token that is in force for a service and the address it goes to, wherever each of the two is entered. */
export function signInFor(tokenKey: string, entered: EnteredKeys): { readonly token: string; readonly isSaved: boolean; readonly address: string } {
  const { address: addressKey = '', usual, kind } = SENT_TO.get(tokenKey) ?? {};
  const token = readEntered(tokenKey, entered);
  const address = readEntered(addressKey, entered).value?.trim() || usual;
  if (address === undefined) throw new SignInNeededError(notEntered(addressKey));
  const usable = usableKey(token.value, tokenKey, entered.outsideKey);
  if (!canBeAddress(address, { kind })) throw new SignInNeededError(hasToLookLike(addressKey));
  return { token: usable, isSaved: token.isSaved, address };
}
