/*
 * A clone can have only a part of what its commits name (`git clone --filter=blob:none`). Git gets the rest from the server as
 * soon as it needs it. For that of GoodVibes, the person's own Git does it outside of the sandbox, see `prepareContents`. When
 * that fails, it is said what isn't there, and why.
 */
import { buildSanitizedEnv, everyGitSetting, forgetGitSettings, isTrustedFolder, lineFor, NOT_STORED, type ContentsSource } from '@goodvibes/sandbox';
import { firstChars } from '@goodvibes/contracts';
import { listAllGit, nameText } from './file-names.ts';
import { commandIn, explainWay, waysOfItsOwn, type DiscoveredRepoLayout, type PartialRepository } from './hardening.ts';
import { pickContainment, type GitExecOptions, type VcsContainmentOptions } from './index.ts';

const NEEDS_CONTENTS = new Set([
  'apply', 'archive', 'checkout', 'checkout-index', 'cherry-pick', 'commit', 'merge', 'merge-recursive', 'merge-tree', 'read-tree', 'rebase', 'reset', 'restore',
  'revert', 'stash', 'switch',
]);
const SHOWS_CONTENTS = new Set(['cat-file', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'log', 'ls-tree', 'show', 'status']);
/** Only with these it asks about something, without needing what is in it. */
const ASKS = new Set(['-e', '-t', '-s', '-l', '--long']);
/** A run that is to go without anything from a server. */
const ONLY_WHAT_IS_HERE = { GIT_NO_LAZY_FETCH: '1' };

/**
 * Whether Git may need what files or folders hold. For everything else it would ask the server about each thing that isn't here.
 * What only shows something runs often and seldom needs more than is here, so it runs again if it does.
 */
export function needsContents(args: readonly string[], { env }: GitExecOptions): boolean | 'when it says so' {
  if (env && 'GIT_NO_LAZY_FETCH' in env) return false;
  const [command, ...rest] = commandIn(args);
  if (command === 'bundle') return rest[0] === 'create';
  if (command === 'worktree') return rest[0] === 'add';
  if (/^(?:cat-file|ls-tree)$/.test(command) && rest.some((arg) => ASKS.has(arg) || arg.startsWith('--batch-check'))) return false;
  return SHOWS_CONTENTS.has(command) ? 'when it says so' : NEEDS_CONTENTS.has(command);
}

export interface HandedOn {
  readonly take: (piece: Uint8Array) => void;
  /** What comes from here on is the same from its beginning, and only what is behind it is handed on. */
  readonly startAgain: () => void;
  /** Whether it was not the same. */
  readonly hasChanged: () => boolean;
}

/** For a run that may be made again: what has been handed on can't be taken back. */
export function handOn(use: (piece: Uint8Array) => void): HandedOn {
  const [first, second] = [new Bun.CryptoHasher('sha1'), new Bun.CryptoHasher('sha1')];
  let [count, left, isAgain, isOther] = [0, 0, false, false];
  return {
    take: (piece) => {
      const known = isAgain ? piece.subarray(0, left) : piece;
      if (known.length > 0) (isAgain ? second : first).update(known);
      if (!isAgain) {
        count += piece.length;
        use(piece);
        return;
      }
      left -= known.length;
      if (known.length > 0 && left === 0) isOther = first.digest('hex') !== second.digest('hex');
      if (piece.length > known.length && !isOther) use(piece.subarray(known.length));
    },
    startAgain: () => { [isAgain, left] = [true, count]; },
    hasChanged: () => isOther || left > 0,
  };
}

/** What the person says to their own Git in the environment about servers and how to get to them. */
const ABOUT_SERVERS = /^(?:GIT_(?:SSL_|PROXY_SSL_|SSH|HTTP_)\w*|GIT_PROXY_COMMAND|SSL_CERT_(?:FILE|DIR))$/;
/** The one that fetches keeps what it has got for a moment, and does nothing else with it. */
const FETCHES = '[fetch]\n\tnegotiationAlgorithm = noop\n\tunpackLimit = 1\n\twriteCommitGraph = false\n[transfer]\n\tunpackLimit = 1\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n';

/**
 * What the person's own Git needs to fetch what is missing: their settings and sign-in, and nothing of the repository but the
 * addresses. A repository can come from anywhere, so that is only for a folder that they trust. A text says why it can't be done.
 */
export function contentsFor(folder: string, { commonDir, worktreeRoot }: DiscoveredRepoLayout, { servers, hasSha256 }: PartialRepository): ContentsSource | string {
  if (![commonDir, worktreeRoot].some((path) => path !== undefined && isTrustedFolder(path))) {
    return 'GoodVibes gets them from the server only in a folder that you trust.';
  }
  const remotes = [...new Set(servers.flatMap(({ section, subsection }) => (section === 'remote' && subsection !== undefined ? [subsection] : [])))];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ABOUT_SERVERS.test(name)));
  return {
    remotes,
    config: [
      `[core]\n\trepositoryformatversion = ${hasSha256 ? '1' : '0'}\n\tbare = true\n\thooksPath = /dev/null\n`, hasSha256 ? '[extensions]\n\tobjectFormat = sha256\n' : '', FETCHES,
      ...remotes.map((_name, i) => `[remote "${i + 1}"]\n\tpromisor = true\n\tpartialCloneFilter = blob:none\n`),
      ...servers.map(({ section, subsection, key, value }) => {
        const of = section === 'remote' && subsection !== undefined ? remotes.indexOf(subsection) + 1 : subsection;
        return lineFor([section, ...(of === undefined ? [] : [of]), key].join('.'), value);
      }),
    ].join(''),
    settings: everyGitSetting(folder).map(({ key, value }) => lineFor(key, value)).join(''),
    env: buildSanitizedEnv(process.env, env, Object.keys(env), Object.keys(env)),
  };
}

/** These say nothing to anybody. */
const ALWAYS_SAID = /^(?:Please make sure you have the correct access rights|and the repository exists\.)/;

const inOneLine = (lines: readonly string[]): string => {
  const said = lines.map((line) => line.trim().replace(/^(?:fatal|error|remote): /, '').replace(/\/\/[^/\s@]+@/g, '//')).filter((line) => line && !ALWAYS_SAID.test(line));
  return firstChars([...new Set(said)].slice(0, 4).map((line) => line.replace(/[.\s]+$/, '')).join('; '), 600).replace(/[.\s]*$/, '.');
};

/** Why something could not be fetched: `said` by the Git that was to fetch it, if that has failed, and `stderr` by the one that needed it. */
export function whyNotFetched(said: string | undefined, stderr: string, folder: string, { ways }: PartialRepository): string {
  if (said === undefined) {
    const lines = stderr.split('\n').filter((line) => line.startsWith(NOT_STORED));
    return lines.length > 0
      ? `They came from the server but could not be stored: ${inOneLine(lines.map((line) => line.slice(NOT_STORED.length)))}`
      : 'This Git doesn\'t ask GoodVibes for them. Git 2.29 and later does.';
  }
  const text = inOneLine(said.split('\n'));
  const signIn = /terminal prompts disabled|could not read (?:Username|Password)/.test(said) ? ' Your Git has no sign-in for it that works without asking.' : '';
  const [own] = waysOfItsOwn(folder, ways);
  forgetGitSettings();
  return `GoodVibes could not get them from the server: ${text}${signIn}${own ? ` The repository has settings of its own for that: ${explainWay(own)}.` : ''}`;
}

const NOT_HERE = /could not fetch [0-9a-f]{40}|unable to read sha1 file of |unable to read (?:tree )?\(?[0-9a-f]{40}|could not read [0-9a-f]{40}|bad (?:\w+ )?object|invalid object|unable to find [0-9a-f]{40}/i;
export const lacksContents = (said: string): boolean => NOT_HERE.test(said);
const JOINING = new Set(['cherry-pick', 'merge', 'merge-tree', 'rebase', 'revert']);
/** So many are named. It says how many more there are. */
const NAMED = 5;

/** Lists what Git says in the same repository, and nothing when it can't. */
type Ask = (args: readonly string[], input?: string) => Promise<readonly string[]>;

const commitAt = async (name: string, ask: Ask): Promise<string | undefined> => (await ask(['rev-parse', '--verify', '-q', `${name}^{commit}`]))[0];

async function nameOf(word: string, commit: string, ask: Ask): Promise<string> {
  if (word.startsWith('refs/goodvibes/')) return 'the project as it is now';
  if (!/^[0-9a-f]{7,}$/.test(word)) return word;
  const find = async (...which: string[]): Promise<string | undefined> => (await ask(['for-each-ref', '--count=1', '--format=%(refname:short)', ...which]))[0];
  return await find(`--points-at=${commit}`, 'refs/heads', 'refs/remotes', 'refs/tags')
    // What a merge has made stands nowhere yet.
    ?? (await find(`--contains=${commit}`) === undefined ? 'the project as it would be then' : `commit ${commit.slice(0, 10)}`);
}

/** The commits that a run is about, each with the words for it. `here` is the one it joins them with, if it does that. */
async function commitsOf(args: readonly string[], here: string | undefined, ask: Ask): Promise<ReadonlyMap<string, string>> {
  const [command, ...rest] = commandIn(args);
  const end = rest.indexOf('--');
  // `worktree add` has its commit at the end, behind the folder, and before that the name of a branch that is new.
  const words = (command === 'worktree' ? rest.toReversed() : rest.slice(0, end < 0 ? undefined : end)).filter((word) => !word.startsWith('-'));
  const commits = new Map<string, string>();
  for (const word of words.flatMap((one) => one.split(/\.{2,3}/)).filter(Boolean)) {
    const commit = await commitAt(word, ask);
    if (commit !== undefined && commit !== here && !commits.has(commit)) commits.set(commit, await nameOf(word, commit, ask));
  }
  if (here !== undefined) {
    for (const [commit, name] of [...commits]) {
      const [base] = await ask(['merge-base', here, commit]);
      if (base !== undefined && base !== here && !commits.has(base)) commits.set(base, `the last commit that the branch here and ${name} have in common`);
    }
  } else if (commits.size === 0) {
    const head = await commitAt('HEAD', ask);
    if (head !== undefined) commits.set(head, 'HEAD');
  }
  return commits;
}

/** The files of a commit, each with the name of its contents. */
const filesOf = async (commit: string, ask: Ask): Promise<ReadonlyArray<{ readonly sha: string; readonly name: string }>> =>
  (await ask(['ls-tree', '-r', '-z', commit])).flatMap((line) => {
    const [, sha, name] = /^\d+ blob ([0-9a-f]+)\t([^]+)$/.exec(line) ?? [];
    return sha !== undefined && name !== undefined ? [{ sha, name: nameText(name) }] : [];
  });

/**
 * What to say instead of Git's own words when a run failed for something that isn't here, with the reason why it could not be fetched.
 * Undefined when it failed for something else.
 */
export async function explainMissing(cwd: string, args: readonly string[], stderr: string, why: () => string, c: VcsContainmentOptions): Promise<string | undefined> {
  if (!lacksContents(stderr) || c.signal?.aborted) return undefined;
  const ask: Ask = ([command = '', ...rest], input) =>
    listAllGit(cwd, [command, ...rest], {
      ...pickContainment(c), env: ONLY_WHAT_IS_HERE, input: input === undefined ? undefined : new TextEncoder().encode(input),
    }, command === 'ls-tree' ? '\0' : '\n').catch(() => []);
  const here = JOINING.has(commandIn(args)[0]) ? await commitAt('HEAD', ask) : undefined;
  // What is the same on both sides, nobody needs to look into.
  const same = new Set(here === undefined ? [] : (await filesOf(here, ask)).map(({ sha }) => sha));
  const parts = new Set<string>();
  for (const [commit, name] of await commitsOf(args, here, ask)) {
    const files = await filesOf(commit, ask);
    if (files.length === 0) parts.add(`the list of files of ${name}`);
    const other = files.filter(({ sha }) => !same.has(sha));
    const found = other.length === 0 ? [] : await ask(['cat-file', '--batch-check'], other.map(({ sha }) => `${sha}\n`).join(''));
    const gone = new Set(found.flatMap((line) => /^([0-9a-f]+) missing$/.exec(line)?.[1] ?? []));
    const missing = other.filter(({ sha }) => gone.has(sha));
    const more = missing.length - NAMED;
    if (missing.length > 0) parts.add(`${missing.slice(0, NAMED).map((file) => `"${file.name}"`).join(', ')}${more > 0 ? ` and ${more} more ${more === 1 ? 'file' : 'files'}` : ''} of ${name}`);
  }
  return `This clone has only a part of the contents (git clone --filter), and some that are needed here are missing${parts.size > 0 ? `: ${[...parts].join('; ')}` : ''}. `
    + `${why()} To get all of them, run this in the project, and then try again: git fetch --refetch --no-filter`;
}
