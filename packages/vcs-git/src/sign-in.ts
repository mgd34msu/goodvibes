/**
 * How GoodVibes' own Git and the filters of the person get to a server as the person does in a terminal: with their settings and
 * sign-in, and with nothing that the repository says about that. A repository can come from anywhere, so that is only for a folder
 * that they trust.
 */
import { firstChars } from '@goodvibes/contracts';
import {
  buildSanitizedEnv, everyGitSetting, forgetGitSettings, isTrustedFolder, lineFor, sshAgentFor, type AsPerson, type GitFilterPlan, type SignInSource,
} from '@goodvibes/sandbox';
import { explainWay, waysOfItsOwn, type DiscoveredRepoLayout, type RepositoryFilters, type WayToServer } from './hardening.ts';

/** What the person says to their own Git in the environment about servers, how to get to them, and where their settings are. */
const FOR_GIT = /^(?:GIT_(?:SSL_|PROXY_SSL_|SSH|HTTP_)\w*|GIT_PROXY_COMMAND|SSL_CERT_(?:FILE|DIR)|GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM))$/;

const isTrusted = ({ commonDir, worktreeRoot }: DiscoveredRepoLayout): boolean => [commonDir, worktreeRoot].some((path) => path !== undefined && isTrustedFolder(path));

/** Undefined in a folder that they don't trust. */
export function personFor(folder: string, layout: DiscoveredRepoLayout): AsPerson | undefined {
  if (!isTrusted(layout)) return undefined;
  const settings = everyGitSetting(folder);
  const about = Object.fromEntries(Object.entries(process.env).filter(([name]) => FOR_GIT.test(name)));
  const env = { ...buildSanitizedEnv(process.env, about, [], Object.keys(about)), ...sshAgentFor('host') };
  const all = buildSanitizedEnv(process.env, undefined, Object.keys(process.env));
  const askPass = settings.findLast(({ key }) => key === 'core.askpass')?.value;
  return {
    settings: settings.map(({ key, value }) => lineFor(key, value)).join(''),
    env,
    secrets: Object.fromEntries(Object.entries(all).filter(([name]) => !(name in env))),
    ...(askPass ? { askPass: Buffer.from(askPass, 'latin1').toString() } : {}),
  };
}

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

/** These say nothing to anybody. */
const ALWAYS_SAID = /^(?:Please make sure you have the correct access rights|and the repository exists\.)/;

export const inOneLine = (lines: readonly string[]): string => {
  const said = lines.map((line) => line.trim().replace(/^(?:fatal|error|remote): /, '').replace(/\/\/[^/\s@]+@/g, '//')).filter((line) => line && !ALWAYS_SAID.test(line));
  return firstChars([...new Set(said)].slice(0, 4).map((line) => line.replace(/[.\s]+$/, '')).join('; '), 600).replace(/[.\s]*$/, '.');
};

const NOT_SIGNED_IN = /^fatal: (?:Authentication failed|could not read (?:Username|Password)) /m;
/** Without a sign-in, Git asks for one, and nobody is there. */
const NOBODY_ANSWERS = /terminal prompts disabled|could not read (?:Username|Password)/;

const ONLY_WHERE_TRUSTED = 'GoodVibes signs in to a server only in a folder that you trust.';
const refused = (server: string): string =>
  `${server} refused the sign-in that this computer's Git has for it. Renew it in a terminal, for GitHub with "gh auth login", and try it again.`;
/** `said` by the person's Git when it looked for one. */
function noSignIn(server: string, said = ''): string {
  const lines = said.split('\n').filter((line) => line.trim() && !NOBODY_ANSWERS.test(line));
  return `This computer's Git has no sign-in for ${server} that works without asking${lines.length > 0 ? `: ${inOneLine(lines)}` : '.'} Set one up in a terminal and try it again: `
    + 'for GitHub with "gh auth login", and for any other server with "git config --global credential.helper <program>", where the program is one that keeps passwords, and one push of your own, for which Git asks you.';
}

/** What to say in place of Git's own words when the sign-in has failed. Otherwise those are given back. `signIn` is undefined where there was to be none. */
export function explainSignIn(folder: string, stderr: string, signIn: GitFilterPlan['signIn'], ways: readonly WayToServer[]): string {
  if (/ returned error: 30[1278]$/m.test(stderr)) {
    return 'The server sends Git on to another address, and GoodVibes only goes to the one that the remote has. If the repository has moved, give the remote its new address: git remote set-url <remote> <address>';
  }
  if (!NOT_SIGNED_IN.test(stderr)) return stderr;
  const failure = signIn?.failure();
  const own = waysOfItsOwn(folder, ways).find(({ about }) => about === 'signIn');
  forgetGitSettings();
  const why = !signIn ? ONLY_WHERE_TRUSTED : !failure ? undefined : failure.isRefused ? refused(failure.server) : noSignIn(failure.server, failure.said);
  if (why === undefined) return stderr;
  // The server may say more about it.
  const lines = stderr.split('\n').filter((line) => /^remote: ./.test(line));
  return [...lines, `${why}${own ? ` The repository has settings of its own for that: ${explainWay(own)}.` : ''}`].join('\n');
}

/** The same behind Git's words for a filter of the person, as the one of Git LFS, that has failed for want of a sign-in. */
export function explainFilters(folder: string, stderr: string, { layout, ways }: Pick<RepositoryFilters, 'layout' | 'ways'>): string {
  if (!/^fatal: .+: (?:clean|smudge) filter .+ failed$| goes through the filter "/m.test(stderr) || !/authenti|authoriz|credential|sign.?in/i.test(stderr)) return stderr;
  const [own] = waysOfItsOwn(folder, ways);
  const server = /\bcredentials for (https?:\/\/[^/\s]+)/.exec(stderr)?.[1];
  const why = own ? `The filter doesn't get what the repository says about servers: ${explainWay(own)}.`
    : !isTrusted(layout) ? ONLY_WHERE_TRUSTED
    : server ? noSignIn(server)
    : /too many authentication attempts/.test(stderr) ? refused('The server')
    : undefined;
  return why === undefined ? stderr : `${stderr.trimEnd()}\n${why}`;
}
