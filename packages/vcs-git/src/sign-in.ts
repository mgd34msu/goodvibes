/**
 * How GoodVibes' own Git and the filters of the person get to a server as the person does in a terminal: with their settings and
 * sign-in, and with nothing that the repository says about that. A repository can come from anywhere, so that is only for a folder
 * that they trust.
 */
import {
  everyGitSetting, forgetGitSettings, isTrustedFolder, noSignIn, ONLY_WHERE_TRUSTED, personIn, readServerAddress, refusedSignIn, type AsPerson, type GitFilterPlan, type SignInSource,
} from '@goodvibes/sandbox';
import { discoverRepoLayout, explainWay, waysOfItsOwn, type DiscoveredRepoLayout, type RepositoryFilters, type WayToServer } from './hardening.ts';

const isTrusted = ({ commonDir, worktreeRoot }: DiscoveredRepoLayout): boolean => [commonDir, worktreeRoot].some((path) => path !== undefined && isTrustedFolder(path));

/** Whether the person trusts the repository that this folder is in. */
export const isTrustedRepository = (folder: string): boolean => isTrusted(discoverRepoLayout(folder));

/** Undefined in a folder that they don't trust. */
export const personFor = (folder: string, layout: DiscoveredRepoLayout): AsPerson | undefined => (isTrusted(layout) ? personIn(folder) : undefined);

/** `https://<name>`, as Git asks for a sign-in. */
const serverIn = (address: string): string[] => {
  const [, protocol = 'http', name] = /^(?:(https?):\/\/)?(?:[^@/?#]*@)?([^@/?#]+)/.exec(address) ?? [];
  return name === undefined ? [] : [`${protocol}://${name}`];
};

/** For a run that reaches these addresses. A proxy that the person has set can ask for a sign-in as well. */
export function signInFor(folder: string, layout: DiscoveredRepoLayout, addresses: readonly string[]): SignInSource | undefined {
  const person = personFor(folder, layout);
  if (!person) return undefined;
  const proxies = [
    ...everyGitSetting(folder).flatMap(({ key, value }) => (value && /^(?:http|remote)\.(?:[^]*\.)?proxy$/.test(key) ? [Buffer.from(value, 'latin1').toString()] : [])),
    ...['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'].flatMap((name) => process.env[name] ?? []),
  ];
  return { ...person, servers: [...new Set([...addresses, ...proxies].flatMap(serverIn))] };
}

export const isOverSsh = (address: string): boolean => readServerAddress(address)?.protocol === 'ssh';

/** What Git says when SSH got nowhere, without the lines that help nobody. `reasons` stand in place of what SSH said about the same. */
export function explainSsh(stderr: string, reasons: readonly string[]): string {
  const lines = stderr.split(/\r?\n/);
  if (reasons.length > 0) return [...lines.filter((line) => /^remote: ./.test(line)), ...reasons].join('\n');
  return lines.filter((line) => !/^(?:Please make sure you have the correct access rights|and the repository exists\.)$/.test(line)).join('\n').trim();
}

const NOT_SIGNED_IN = /^fatal: (?:Authentication failed|could not read (?:Username|Password)) /m;

/** What to say in place of Git's own words when the sign-in has failed. Otherwise those are given back. `signIn` is undefined where there was to be none. */
export function explainSignIn(folder: string, stderr: string, signIn: GitFilterPlan['signIn'], ways: readonly WayToServer[]): string {
  if (/ returned error: 30[1278]$/m.test(stderr)) {
    return 'The server sends Git on to another address, and GoodVibes only goes to the one that the remote has. If the repository has moved, give the remote its new address: git remote set-url <remote> <address>';
  }
  if (!NOT_SIGNED_IN.test(stderr)) return stderr;
  const failure = signIn?.failure();
  const own = waysOfItsOwn(folder, ways).find(({ about }) => about === 'signIn');
  forgetGitSettings();
  const why = !signIn ? ONLY_WHERE_TRUSTED : !failure ? undefined : failure.isRefused ? refusedSignIn(failure.server) : noSignIn(failure.server, failure.said);
  if (why === undefined) return stderr;
  // The server may say more about it.
  const lines = stderr.split('\n').filter((line) => /^remote: ./.test(line));
  return [...lines, `${why}${own ? ` The repository has settings of its own for that: ${explainWay(own)}.` : ''}`].join('\n');
}

/**
 * The same behind Git's words for a filter of the person, as the one of Git LFS, that has failed for want of a sign-in. `reasons` are
 * those for which GoodVibes could not reach a server for it.
 */
export function explainFilters(folder: string, said: string, { layout, ways }: Pick<RepositoryFilters, 'layout' | 'ways'>, reasons: readonly string[] = []): string {
  const stderr = [said, ...reasons.filter((reason) => !said.includes(reason))].join('\n');
  if (!/^fatal: .+: (?:clean|smudge) filter .+ failed$| goes through the filter "/m.test(stderr) || !/authenti|authoriz|credential|sign.?in/i.test(stderr)) return stderr;
  const [own] = waysOfItsOwn(folder, ways);
  const server = /\bcredentials for (https?:\/\/[^/\s]+)/.exec(stderr)?.[1];
  const why = own ? `The filter doesn't get what the repository says about servers: ${explainWay(own)}.`
    : !isTrusted(layout) ? ONLY_WHERE_TRUSTED
    : server ? noSignIn(server)
    : /too many authentication attempts/.test(stderr) ? refusedSignIn('The server')
    : undefined;
  return why === undefined ? stderr : `${stderr.trimEnd()}\n${why}`;
}
