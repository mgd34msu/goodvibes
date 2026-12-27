/*
 * A clone can have only a part of what its commits name (`git clone --filter=blob:none`). Git gets the rest from the server as
 * soon as it needs it. That of GoodVibes connects to no server by itself, so it says what isn't there.
 */
import { listAllGit, nameText } from './file-names.ts';
import { commandIn } from './hardening.ts';
import { pickContainment, type VcsContainmentOptions } from './index.ts';

const NOT_HERE = /could not fetch [0-9a-f]{40}|unable to read (?:tree )?\(?[0-9a-f]{40}|could not read [0-9a-f]{40}|bad (?:\w+ )?object|invalid object|unable to find [0-9a-f]{40}/i;
/** What is asked here itself. */
const ASKED = new Set(['cat-file', 'for-each-ref', 'ls-tree', 'merge-base', 'rev-parse']);
const JOINING = new Set(['cherry-pick', 'merge', 'merge-tree', 'rebase', 'revert']);
/** So many are named. It says how many more there are. */
const NAMED = 5;

/** Lists what Git says in the same repository, and nothing when it can't. */
type Ask = (args: readonly string[], input?: string) => Promise<readonly string[]>;

const commitAt = async (name: string, ask: Ask): Promise<string | undefined> => (await ask(['rev-parse', '--verify', '-q', `${name}^{commit}`]))[0];

async function nameOf(word: string, commit: string, ask: Ask): Promise<string> {
  if (word.startsWith('refs/goodvibes/')) return 'the project as it is now';
  if (!/^[0-9a-f]{7,}$/.test(word)) return word;
  const [branch] = await ask(['for-each-ref', '--count=1', '--format=%(refname:short)', `--points-at=${commit}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
  return branch ?? `commit ${commit.slice(0, 10)}`;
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

/** What to say instead of Git's own words when a run failed for something that isn't here. Undefined when it failed for another reason. */
export async function explainMissing(cwd: string, args: readonly string[], stderr: string, c: VcsContainmentOptions): Promise<string | undefined> {
  if (ASKED.has(commandIn(args)[0]) || !NOT_HERE.test(stderr)) return undefined;
  const ask: Ask = ([command = '', ...rest], input) =>
    listAllGit(cwd, [command, ...rest], { ...pickContainment(c), input: input === undefined ? undefined : new TextEncoder().encode(input) }, command === 'ls-tree' ? '\0' : '\n').catch(() => []);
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
    + 'Git gets such contents from the server when it needs them, but GoodVibes\' own Git doesn\'t connect to it. To get all of them, run this in the project, and then try again: git fetch --refetch --no-filter';
}
