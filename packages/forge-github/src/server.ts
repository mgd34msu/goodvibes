import { type EnteredKey, hasLineBreak, hasToLookLike, notEncrypted, type OutsideKey, SignInNeededError, whyNotRead } from '@goodvibes/contracts';
import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';

/** Which GitHub is asked. */
export interface GitHubServer {
  /** Where its calls go. */
  readonly apiBaseUrl: string;
  /** The server that its repositories are at. Undefined for github.com. */
  readonly ownHost: string | undefined;
}

/** What was saved in GoodVibes, without what stands in the environment. */
export interface SavedKeys {
  readonly get: (key: string) => string | undefined;
  /** Also true for one that can't be read. */
  readonly isSaved: (key: string) => boolean;
  /** What is known of one that another password manager keeps. */
  readonly outside?: ((key: string) => OutsideKey | undefined) | undefined;
}

export const GITHUB_COM: GitHubServer = { apiBaseUrl: 'https://api.github.com', ownHost: undefined };

/** Where it takes one question about many things. */
export const questionAddress = ({ apiBaseUrl }: GitHubServer): string => `${apiBaseUrl.replace(/\/v3$/, '')}/graphql`;

const ADDRESS = 'GITHUB_API_BASE';

/** Takes an address as it stands in the browser, and the one for programs as well. */
export function readGitHubAddress(typed: string): GitHubServer {
  if (/[\r\n\0]/.test(typed)) throw new SignInNeededError(hasLineBreak(ADDRESS));
  if (!/^https?:/i.test(typed.trim()) || !URL.canParse(typed.trim())) throw new SignInNeededError(hasToLookLike(ADDRESS));
  const { protocol, hostname, port, pathname } = new URL(assertSafeServiceBaseUrl(typed, 'the address of GitHub'));
  const host = hostname.replace(/\.+$/, '');
  if (/^(?:(?:www|api|uploads)\.)?github\.com$/.test(host)) {
    if (protocol !== 'https:') throw new SignInNeededError(notEncrypted('GITHUB_TOKEN', host));
    return GITHUB_COM;
  }
  const atGhe = /^(?:api\.)?([^.]+\.ghe\.com)$/.exec(host)?.[1];
  if (atGhe !== undefined) return { apiBaseUrl: `https://api.${atGhe}`, ownHost: atGhe };
  const folder = pathname.replace(/(?:\/api\/v3)?\/*$/, '');
  return { apiBaseUrl: `${protocol}//${host}${port && `:${port}`}${folder}/api/v3`, ownHost: host.replace(/^\[|\]$/g, '') };
}

/** The GitHub whose address was entered, in GoodVibes or else where GoodVibes was started, and github.com without one. */
export function serverInForce(
  saved: SavedKeys | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { readonly server: GitHubServer; readonly address: EnteredKey } {
  const entered = saved?.get(ADDRESS)?.trim();
  if (!entered && saved?.isSaved(ADDRESS)) throw new SignInNeededError(whyNotRead(ADDRESS, saved.outside?.(ADDRESS)));
  const address = entered ? { value: entered, isSaved: true } : { value: env[ADDRESS]?.trim(), isSaved: false };
  return { server: address.value ? readGitHubAddress(address.value) : GITHUB_COM, address };
}
