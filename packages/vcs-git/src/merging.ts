/*
 * Merges a branch into the one that is open in a project, where the person or an agent can save and commit at any moment. So what
 * both sides make together is worked out beside the project first. Only then does it go there, in one step that Git refuses before
 * it begins when something is in the way. There is nothing to undo then. For that step no other Git can change anything, and with a
 * commit that came in between it is worked out again.
 */
import { closeSync, fstatSync, mkdirSync, mkdtempSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeWorkspaceDir, makeWorkFolder, Pace, removeTreeSync } from '@goodvibes/sandbox';
import { foldersOfAll } from './checkpoint-notes.ts';
import { isAtOrIn } from './checkpoints.ts';
import { comparable, hashSizeOf, readAsStored, tryDisk } from './raw-file-blobs.ts';
import { holdIndex, listAllGit, look, nameText, placeOf, readGit, textName, type HeldIndex } from './file-names.ts';
import { closedNamesIn, type GitExecResult } from './git-runner.ts';
import { discoverRepoLayout } from './hardening.ts';
import { HeldFiles } from './file-handles.ts';
import {
  assertSafeGitRef, execHardenedGit as git, pickContainment, readBranch, type GitExecOptions, type MergeWorktreeBranchOptions, type MergeWorktreeBranchResult,
  type VcsContainmentOptions,
} from './index.ts';
import { inTurn } from './index-lock-queue.ts';
import { whoHasLocked } from './commit-failure-reason.ts';
import { listDifferences, SUBMODULE, type Differences } from './tree-files.ts';

type Refused = Extract<MergeWorktreeBranchResult, { readonly ok: false }>;
const refused = (error: string, conflictFiles: readonly string[] = []): Refused => ({ ok: false, conflictFiles, error });

const saidBy = (res: GitExecResult, otherwise: string): string => (res.stderr || res.stdout).trim() || otherwise;
const textOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Names for a Git command with `-z --stdin`. */
const linesOf = (names: readonly string[]): Uint8Array => Buffer.from(names.map((name) => `${name}\0`).join(''), 'latin1');

/** What Git exits with when it doesn't know an option. */
const UNKNOWN_OPTION = 129;

const MOST_TRIES = 20;

async function readCommitter(top: string, c: VcsContainmentOptions): Promise<Record<string, string>> {
  const [name, email] = await Promise.all(['user.name', 'user.email'].map(async (key) => (await git(top, ['config', '--get', key], c)).stdout.trim()));
  const { env } = process;
  return {
    ...(name ? {} : { GIT_AUTHOR_NAME: env['GIT_AUTHOR_NAME'] || 'GoodVibes', GIT_COMMITTER_NAME: env['GIT_COMMITTER_NAME'] || 'GoodVibes' }),
    ...(email ? {} : { GIT_AUTHOR_EMAIL: env['GIT_AUTHOR_EMAIL'] || 'goodvibes@goodvibes.local', GIT_COMMITTER_EMAIL: env['GIT_COMMITTER_EMAIL'] || 'goodvibes@goodvibes.local' }),
  };
}

async function listUnmerged(top: string, options: GitExecOptions): Promise<readonly string[]> {
  const entries = await listAllGit(top, ['ls-files', '--unmerged', '-z'], options);
  return [...new Set(entries.map((entry) => nameText(entry.slice(entry.indexOf('\t') + 1))))];
}

/** Git before 2.38: it merges with an index of its own, and with a folder of its own for the files that come from both sides. */
async function mergeInFolder(top: string, ours: string, theirs: string, c: VcsContainmentOptions): Promise<{ readonly tree: string } | Refused> {
  const tmpDir = makeWorkFolder();
  try {
    const files = join(tmpDir, 'files');
    mkdirSync(files);
    const options: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'index') }, extraRwBinds: [tmpDir] };
    const bases = await git(top, ['merge-base', '--all', ours, theirs], c);
    if (!bases.ok) return refused(saidBy(bases, 'refusing to merge unrelated histories'));
    await readGit(top, ['read-tree', ours], options);
    // It reads there how files are to be merged.
    const attributes = await listAllGit(top, ['ls-files', '-z', '--', ':(glob)**/.gitattributes'], options);
    if (attributes.length > 0) await readGit(top, [`--work-tree=${files}`, 'checkout-index', '-u', '-f', '-z', '--stdin'], { ...options, input: linesOf(attributes) });
    const res = await git(top, [`--work-tree=${files}`, 'merge-recursive', ...bases.stdout.trim().split('\n'), '--', ours, theirs], options);
    if (!res.ok) return refused(saidBy(res, `Git ended with ${res.exitCode}`), await listUnmerged(top, options));
    return { tree: (await readGit(top, ['write-tree'], options)).toString().trim() };
  } finally {
    removeTreeSync(tmpDir);
  }
}

/** What Git says to the conflicts, from a list of `how many files, the files, what kind, text`. */
function readMessages(parts: readonly string[]): string {
  const messages: string[] = [];
  for (let at = 0; /^\d+$/.test(parts[at] ?? '');) {
    at += Number(parts[at]) + 1;
    messages.push(nameText(parts[at + 1] ?? '').trim());
    at += 2;
  }
  return messages.join('\n');
}

/** The files as both commits make them together. Nothing in the project is touched. */
export async function mergeFiles(top: string, ours: string, theirs: string, c: VcsContainmentOptions): Promise<{ readonly tree: string } | Refused> {
  const pieces: Buffer[] = [];
  const res = await git(top, ['merge-tree', '--write-tree', '--name-only', '-z', ours, theirs], { ...c, onOutput: (piece) => pieces.push(Buffer.from(piece)) });
  if (res.exitCode === UNKNOWN_OPTION) return mergeInFolder(top, ours, theirs, c);
  const said = Buffer.concat(pieces).toString('latin1');
  // Where Git has no sandbox of its own, what a program says that joins two versions of a file stands before it.
  const [tree = '', ...more] = said.slice(said.search(new RegExp(`[0-9a-f]{${ours.length}}\\0`)) >>> 0).split('\0');
  if (res.ok && tree) return { tree };
  if (res.exitCode !== 1 || !tree) return refused(saidBy(res, `Git ended with ${res.exitCode}`));
  const end = more.indexOf('');
  const files = [...new Set(more.slice(0, end).map(nameText))];
  return refused(readMessages(more.slice(end + 1)) || `Both sides have changed ${files.join(', ')}`, files);
}

interface Merge {
  readonly top: string;
  readonly c: VcsContainmentOptions;
  readonly branch: string;
  /** The commit it is at. */
  readonly theirs: string;
  readonly strategy: 'ff-only' | 'merge' | 'squash';
  readonly message: string;
  readonly committer: Readonly<Record<string, string>>;
  /** The branch that is open in the project. */
  readonly open: string | undefined;
}

/** The commit that the open branch goes on to from `head`. It is stored, and nothing leads to it yet. */
async function makeCommit({ top, c, branch, theirs, strategy, message, committer, open }: Merge, head: string): Promise<{ readonly commit: string } | Refused> {
  const isPartOf = async (one: string, other: string): Promise<boolean> => {
    const res = await git(top, ['merge-base', '--is-ancestor', one, other], c);
    if (res.exitCode > 1) throw new Error(saidBy(res, `Git could not compare "${branch}" with the open branch`));
    return res.ok;
  };
  if (await isPartOf(theirs, head)) return { commit: head };
  if (strategy !== 'squash' && await isPartOf(head, theirs)) return { commit: theirs };
  if (strategy === 'ff-only') return refused(`"${branch}" can't be fast-forwarded to: the open branch has commits that it doesn't have.`);

  const merged = await mergeFiles(top, head, theirs, c);
  if ('ok' in merged) {
    // Nothing is left in the project, and Git only knows the two by their commits.
    const why = merged.error.replace(/^Auto-merging .*\n/gm, '').replace(/ +Version .+ left in tree.*$/gm, '');
    return refused(why.replaceAll(theirs, branch).replaceAll(head, open ?? 'HEAD'), merged.conflictFiles);
  }
  if (strategy === 'squash') {
    const before = await git(top, ['rev-parse', '--verify', `${head}^{tree}`], c);
    if (before.ok && before.stdout.trim() === merged.tree) return { commit: head };
  }
  const parents = strategy === 'squash' ? [head] : [head, theirs];
  const made = await git(top, ['commit-tree', merged.tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message], { ...c, env: committer });
  return made.ok ? { commit: made.stdout.trim() } : refused(saidBy(made, `The merge of "${branch}" could not be committed`));
}

/**
 * Has Git write the files beside the project first that go through a program, such as the one of Git LFS. Git asks it for one file after
 * the other, so when it fails at the last one, the others would have been changed already.
 */
async function tryFilters(top: string, commit: string, changes: Differences, c: VcsContainmentOptions): Promise<void> {
  const written = [...changes].flatMap(([name, { now }]) => (now === null || now.startsWith(SUBMODULE) ? [] : [name]));
  if (written.length === 0) return;
  const tmpDir = makeWorkFolder();
  try {
    const options: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'index') }, extraRwBinds: [tmpDir] };
    await readGit(top, ['read-tree', commit], options);
    const attributes = await listAllGit(top, ['check-attr', '--cached', '-z', '--stdin', 'filter'], { ...options, input: linesOf(written) });
    const through = written.filter((_, i) => !['unspecified', 'unset'].includes(attributes[i * 3 + 2] ?? 'unspecified'));
    if (through.length === 0) return;
    await readGit(top, ['checkout-index', '-f', '-z', '--stdin', `--prefix=${mkdtempSync(join(tmpDir, 'files-'))}/`], { ...options, input: linesOf(through) });
  } finally {
    removeTreeSync(tmpDir);
  }
}

/** Whether a file is only the beginning of what Git would have written there. */
async function isUnfinished(held: HeldFiles, name: string, commit: string, options: GitExecOptions): Promise<boolean> {
  const fd = textName(nameText(name)) === name ? held.open(name) : undefined;
  if (fd === undefined) return false;
  try {
    const { size } = fstatSync(fd);
    let at = 0;
    let isSame = true;
    const compare = (piece: Uint8Array): void => {
      const there = Buffer.alloc(Math.min(piece.length, size - at));
      isSame &&= readSync(fd, there, 0, there.length, at) === there.length && there.equals(piece.subarray(0, there.length));
      at += there.length;
    };
    const res = await git(held.top, ['cat-file', '--filters', `${commit}:${nameText(name)}`], { ...options, onOutput: compare });
    return res.ok && isSame && at === size;
  } finally {
    closeSync(fd);
  }
}

/** What is there before Git changes the files of a merge: which of them, and which of the folders around them. */
async function lookBefore(top: string, changes: Differences): Promise<{ readonly files: ReadonlySet<string>; readonly folders: ReadonlySet<string> }> {
  const pace = new Pace();
  const areThere = async (names: Iterable<string>): Promise<ReadonlySet<string>> => {
    const there = new Set<string>();
    for (const name of names) {
      if (look(placeOf(top, name))) there.add(name);
      if (pace.isDue()) await pace.rest();
    }
    return there;
  };
  return { files: await areThere(changes.keys()), folders: await areThere(foldersOfAll(changes.keys())) };
}

/**
 * Puts the files back that Git has changed before it had to give up, for example on a full disk. Those are only files of this merge, and
 * only as far as they are still as Git has left them: what somebody has saved there since then stays. Returns those files. The index
 * has to be as it was.
 */
async function putFilesBack(
  { top, commit, changes, before, tmpDir, options }: Step, head: string, c: VcsContainmentOptions,
): Promise<readonly string[]> {
  const isSubmodule = (content: string | null): boolean => content?.startsWith(SUBMODULE) === true;
  const files = [...changes].filter(([, { head: was, now: is }]) => !isSubmodule(was) && !isSubmodule(is));
  const held = new HeldFiles(top);
  try {
    const worktree = { top, tmpDir, hashSize: hashSizeOf(head), containment: c };
    const { keepsBit } = tryDisk(worktree);
    const now = await readAsStored(worktree, files.map(([name]) => name), options);
    const [remove, write, changed]: [string[], string[], string[]] = [[], [], []];
    const pace = new Pace();
    for (const [name, { head: was, now: is }] of files) {
      if (pace.isDue()) await pace.rest();
      const there = look(placeOf(top, name));
      const own = before.files.has(name) ? was : null;
      // One that was there and isn't in Git stood in the way. Git has left it alone.
      if ((before.files.has(name) && was === null) || (!there && own === null)) continue;
      const content = comparable(now.get(name), keepsBit);
      if (there && own !== null && content === comparable(own, keepsBit)) continue;
      const isOfGit = !there || (content !== null && content === comparable(is, keepsBit)) || (is !== null && await isUnfinished(held, name, commit, options));
      (isOfGit ? (own === null ? remove : write) : changed).push(name);
    }
    for (const name of remove) {
      held.remove(name);
      held.removeEmptyAround(name, before.folders);
      if (pace.isDue()) await pace.rest();
    }
    held.close();
    if (write.length > 0) await readGit(top, ['checkout-index', '-f', '-z', '--stdin'], { ...options, input: linesOf(write) });
    return changed;
  } finally {
    held.close();
  }
}

const listed = (names: readonly string[]): string => names.map(nameText).join(', ');

/** Why Git has not changed the files, in plain words where they show it. `changed` are those that somebody has changed. */
async function explain({ top, changes, before }: Step, said: string, changed: readonly string[], { branch, c }: Merge): Promise<string> {
  if (/^error: Untracked working tree file /m.test(said)) {
    const notInGit = new Set(await listAllGit(top, ['ls-files', '--others', '--exclude-standard', '-z'], c));
    const inTheWay = [...changes].flatMap(([name, { head: was }]) => (was === null && before.files.has(name) && notInGit.has(name) ? [name] : []));
    if (inTheWay.length > 0) return `These files are in the way, because "${branch}" has them too and they are not in Git here: ${listed(inTheWay)}. Move or delete them, then merge again.`;
  }
  if (changed.length === 0) return said;
  return /^error: Entry .*(?:not uptodate|would be overwritten)/m.test(said)
    ? `These files have changes that are not committed, and "${branch}" changes them too: ${listed(changed)}. Commit or stash the changes, then merge again.`
    : `${said}\nThese files are neither as before nor as in "${branch}", and were left as they are: ${listed(changed)}`;
}

/** What it takes to bring the project from one commit to the next. */
interface Step {
  readonly top: string;
  readonly commit: string;
  readonly changes: Differences;
  readonly before: Awaited<ReturnType<typeof lookBefore>>;
  /** For this step alone. */
  readonly tmpDir: string;
  /** For a Git that changes files of the project. */
  readonly options: GitExecOptions;
}

/** With the index held. Returns why it was not done, or `isLocked` when somebody else has the branch. */
async function takeOver(merge: Merge, head: string, step: Step, index: HeldIndex): Promise<string | { readonly isLocked: true } | undefined> {
  const { top, c, branch, theirs, strategy, message, committer } = merge;
  const { commit } = step;
  // Also when the merge is stopped.
  const toUndo: VcsContainmentOptions = { ...c, signal: undefined };
  const putBack = (): Promise<readonly string[]> => putFilesBack({ ...step, options: { ...step.options, signal: undefined } }, head, toUndo);
  const go = (from: string, to: string, options: VcsContainmentOptions): Promise<GitExecResult> =>
    git(top, ['-c', 'core.splitIndex=false', 'read-tree', '-m', '-u', from, to], { ...step.options, ...options, env: { GIT_INDEX_FILE: index.path } });

  const notPutBack = (said: string, err: unknown): string => `${said}\nGit had already changed some files, and not all of them could be put back: ${textOf(err)}`;
  let files: GitExecResult;
  try {
    files = await go(head, commit, c);
    if (/ not uptodate\b/.test(files.stderr)) {
      // For some only the time can be another one.
      await git(top, ['-c', 'core.splitIndex=false', 'update-index', '-q', '--refresh'], { ...step.options, env: { GIT_INDEX_FILE: index.path } });
      files = await go(head, commit, c);
    }
  } catch (err) {
    await putBack().catch((another: unknown) => { throw new Error(notPutBack(textOf(err), another)); });
    throw err;
  }
  if (!files.ok) {
    const said = saidBy(files, `The merge of "${branch}" failed`);
    let changed: readonly string[];
    try {
      changed = await putBack();
    } catch (err) {
      return notPutBack(said, err);
    }
    return explain(step, said, changed, merge);
  }

  await index.put();
  // As Git notes it itself.
  const note = commit === theirs ? `merge ${branch}: Fast-forward` : strategy === 'squash' ? `commit: ${message.split('\n')[0]!}` : `merge ${branch}: Merge made by the 'ort' strategy.`;
  const moved = await git(top, ['update-ref', '-m', note, '--stdin'], {
    ...toUndo, env: committer, input: Buffer.from(`update ORIG_HEAD ${head}\nupdate HEAD ${commit} ${head}\n`),
  });
  if (moved.ok) return undefined;
  const back = await go(commit, head, toUndo);
  if (back.ok) {
    await index.put();
    if (/\.lock\b/.test(moved.stderr)) return { isLocked: true };
  }
  return back.ok ? moved.stderr.trim() : `${moved.stderr.trim()}\nWhat "${branch}" changes is staged now, and could not be taken back: ${back.stderr.trim()}`;
}

/** So often a Git waits for another one that packs the branches, too: for a second. */
const waitABit = (): Promise<void> => new Promise((done) => setTimeout(done, 1000 / MOST_TRIES));

/** Takes the project from `head` on to a commit that follows it. Returns why that was not done, with no text when there is another commit by now. */
async function goOn(merge: Merge, head: string, commit: string): Promise<string | undefined> {
  const { top, c, branch, open } = merge;
  const { gitDir } = discoverRepoLayout(top);
  if (gitDir === undefined) throw new Error(`"${top}" is not in a Git repository.`);
  const changes = await listDifferences(top, ['diff-tree', '-r', head, commit], c);
  await tryFilters(top, commit, changes, c);
  const closed = closedNamesIn(top);
  const takesClosed = closed.length > 0 && [...changes.keys()].some((name) => isAtOrIn(name, closed));
  const tmpDir = makeWorkFolder();
  let how: string | { readonly isLocked: true } | undefined;
  try {
    how = await inTurn(top, async (): Promise<typeof how> => {
      let index: HeldIndex | undefined;
      try {
        for (let tries = 1; !index && tries <= MOST_TRIES; tries += 1) {
          if (tries > 1) await waitABit();
          index = await holdIndex(gitDir, tmpDir);
        }
        if (!index) return { isLocked: true };
        // From here on nobody else can commit or check out anything.
        if (await readBranch(top, c) !== open) return `Another branch has been checked out while "${branch}" was being merged, so it was not merged.`;
        if (await readHead(top, c) !== head) return '';
        const step: Step = { top, commit, changes, before: await lookBefore(top, changes), tmpDir, options: { ...c, takesClosed, extraRwBinds: [tmpDir] } };
        return await takeOver(merge, head, step, index);
      } finally {
        index?.letGo();
      }
    }, c.signal);
  } finally {
    removeTreeSync(tmpDir);
  }
  return typeof how === 'object' ? whoHasLocked(top) ?? 'Another Git is changing something in this repository. Try again when it has ended.' : how;
}

async function readHead(top: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const res = await git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], c);
  return res.ok ? res.stdout.trim() : undefined;
}

/**
 * Merges the branch of a worktree into the one that is open in `repoRoot`, which has to be without changes. What is saved or
 * committed there while this runs stays, and with a conflict nothing is changed.
 */
export async function mergeWorktreeBranch(repoRoot: string, branchName: string, opts?: MergeWorktreeBranchOptions): Promise<MergeWorktreeBranchResult> {
  const c = pickContainment(opts);
  const root = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const branch = assertSafeGitRef(branchName, 'branchName');
  const strategy = opts?.strategy ?? 'merge';
  if (strategy !== 'ff-only' && strategy !== 'merge' && strategy !== 'squash') throw new Error(`Invalid merge strategy: "${String(strategy)}"`);

  let head = await readHead(root, c);
  if (head === undefined) return refused('Repository has no valid HEAD commit: there is nothing to merge into yet.');
  if ((await git(root, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c)).ok) {
    // The error says enough when they can't be listed.
    return refused('Refused to merge into repository with an in-progress merge (MERGE_HEAD present).', await listUnmerged(root, c).catch(() => []));
  }
  // What another merge has done by halves would count as changes.
  const status = await inTurn(root, () => git(root, ['status', '--ignore-submodules=all', '--porcelain', '--untracked-files=no', '-z'], c), c.signal);
  if (!status.ok) return refused(`Failed to verify clean repository state before merge: ${status.stderr.trim()}`);
  if (status.stdout.length > 0) return refused('Refused to merge into dirty repository root: commit, stash, or discard staged/unstaged changes first.');

  // By its short name, Git would take a tag that is named the same.
  const asBranch = await git(root, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], c);
  const found = asBranch.ok ? asBranch : await git(root, ['rev-parse', '--verify', `${branch}^{commit}`], c);
  if (!found.ok) return refused(`Branch "${branch}" not found: ${saidBy(found, 'there is no such commit')}`);

  const open = await readBranch(root, c);
  const usual = strategy === 'squash'
    ? `Squash merge branch '${branch}'`
    : `Merge ${asBranch.ok ? 'branch' : 'commit'} '${branch}'${open === undefined || open === 'main' || open === 'master' ? '' : ` into ${open}`}`;
  const merge: Merge = {
    top: discoverRepoLayout(root).worktreeRoot ?? root, c, branch, theirs: found.stdout.trim(), strategy,
    message: opts?.commitMessage?.trim() || usual,
    committer: await readCommitter(root, c), open,
  };
  for (let tries = 1; ; tries += 1) {
    const made = await makeCommit(merge, head);
    if ('ok' in made) return made;
    if (made.commit === head) return { ok: true, mergedCommit: head };
    let why: string | undefined;
    try {
      why = await goOn(merge, head, made.commit);
    } catch (err) {
      if (c.signal?.aborted) throw err;
      return refused(textOf(err));
    }
    if (why === undefined) return { ok: true, mergedCommit: made.commit };
    c.signal?.throwIfAborted();
    if (why !== '') return refused(why);
    // There is a new commit by now, which has to be in it. A program can make one after the other without an end.
    if (tries === MOST_TRIES) return refused(`"${branch}" was not merged: the open branch was given a new commit each of the ${MOST_TRIES} times that it was tried. Merge it once that has ended.`);
    head = await readHead(root, c) ?? head;
  }
}
