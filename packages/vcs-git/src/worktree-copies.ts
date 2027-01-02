/**
 * Worktrees that begin as a copy of a folder: with its files as they are at that moment, also those that are in no commit. What is
 * done in one comes back into the folder as changes that aren't committed, together with what was changed there meanwhile.
 *
 * A ref of the repository holds what the folder has of each copy: at first the files it began with, and later those it had when
 * its changes came back last. Everything else in it is only there.
 */
import { closeSync, constants } from 'node:fs';
import { basename, join } from 'node:path';
import { assertSafeWorkspaceDir, makeWorkFolder, openFolder, Pace, removeTreeSync, TO_READ, writeAllSync } from '@goodvibes/sandbox';
import { whenAllEnded } from './all-settled.ts';
import { foldersOf } from './checkpoint-notes.ts';
import { createSafetyCheckpoint, type StoredFiles } from './checkpoints.ts';
import { readAndClose } from './file-handles.ts';
import { listAllGit, look, nameText, placeOf, textName } from './file-names.ts';
import { discoverRepoLayout, sharedGitFolder } from './hardening.ts';
import {
  createWorktree, execHardenedGit as git, pickContainment, removeManagedWorktree, type GitExecOptions, type GitWorktreeInfo, type KeepSafetyCheckpoints,
  type ManagedWorktreeKind, type VcsContainmentOptions,
} from './index.ts';
import { inTurn } from './index-lock-queue.ts';
import { mergeFiles } from './merging.ts';
import { entriesOf, isRepositoryDir } from './nested-repositories.ts';
import { comparable, findOthers, hashSizeOf, readAsStored, tryDisk, type OwnBytes, type Worktree } from './raw-file-blobs.ts';
import { changeFiles, restoreHiddenCheckpoint } from './restore.ts';
import { addToIndex, updateIndex } from './sparse-checkout.ts';
import { findWorkNotInStatus } from './submodules.ts';
import { findInTree, FOLDER, listDifferences, SUBMODULE, type Differences } from './tree-files.ts';

const COPIES = 'refs/goodvibes/copies';
/** A file in the Git folder of a worktree, with the folder it is a copy of. */
const COPY_OF = 'goodvibes-copy-of';
/** Somebody can save a file of the folder while the changes are put together. Then that is done again. */
const MOST_TRIES = 5;

const topOf = (folder: string): string => discoverRepoLayout(folder).worktreeRoot ?? folder;

/** The name of what a folder has of the worktree whose Git folder this is. */
export const copyRef = (gitFolder: string): string => `${COPIES}/${basename(gitFolder)}`;

/** What the folder that a worktree is a copy of has of it. Undefined for a worktree that is none. */
export async function sharedWithFolder(worktree: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const { gitDir, commonDir } = discoverRepoLayout(worktree);
  if (gitDir === undefined || commonDir === undefined || gitDir === commonDir) return undefined;
  const found = await git(worktree, ['rev-parse', '--verify', '--quiet', `${copyRef(gitDir)}^{commit}`], c);
  return found.ok ? found.stdout.trim() : undefined;
}

/** Removes what is kept for copies that were removed by something else. */
export async function deleteLeftCopyRefs(repoRoot: string, commonDir: string, c: VcsContainmentOptions): Promise<void> {
  const refs = await listAllGit(repoRoot, ['for-each-ref', '--format=%(refname)', COPIES], c, '\n');
  const left = refs.filter((ref) => ref !== '' && !look(join(commonDir, 'worktrees', ref.slice(COPIES.length + 1))));
  for (const ref of left) await git(repoRoot, ['update-ref', '-d', ref], c);
}

/** Those of these files of a worktree that the folder doesn't have like this. `shared` is what it has. */
export async function onlyInCopy(worktree: string, files: readonly string[], shared: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  if (files.length === 0) return files;
  const top = topOf(worktree);
  const tmpDir = makeWorkFolder();
  try {
    const there: Worktree = { top, tmpDir, hashSize: hashSizeOf(shared), containment: c };
    const options = { ...c, extraRwBinds: [tmpDir], exactFiles: true };
    const [now, then] = await whenAllEnded([readAsStored(there, files, options), findInTree(top, shared, files, c)]);
    const { keepsBit } = tryDisk(there);
    // A folder is a repository of its own, which is in no copy.
    return files.filter((name) => name.endsWith('/') || comparable(now.get(name), keepsBit) !== comparable(then.get(name), keepsBit));
  } finally {
    removeTreeSync(tmpDir);
  }
}

/** Makes a worktree with the files that are in the repository at `repoRoot` now, on a new branch at the commit that is checked out there. */
export async function createWorktreeCopy(input: {
  readonly repoRoot: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly ownership: ManagedWorktreeKind;
} & VcsContainmentOptions): Promise<GitWorktreeInfo> {
  const { repoRoot, branchName, worktreePath, ownership } = input;
  const c = pickContainment(input);
  const { checkpoint, files } = await createSafetyCheckpoint({
    ...c, cwd: repoRoot, sessionId: basename(worktreePath), turnNumber: 0, label: 'The files when an agent got a copy of them',
  });
  // Nothing may be committed in between, or its files would come back as changes.
  const worktree = await createWorktree({ ...c, repoRoot, branchName, worktreePath, ownership, ...(files.parent ? { baseRef: files.parent } : {}) });
  try {
    const { gitDir } = discoverRepoLayout(worktree.path);
    if (gitDir === undefined) throw new Error(`"${worktree.path}" is not in a Git repository.`);
    const committed = await git(worktree.path, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], c);
    const { raw, lfs, closed } = files.own;
    if (committed.stdout.trim() !== files.tree || raw || lfs.length + closed.length > 0) {
      await restoreHiddenCheckpoint({ ...c, cwd: worktree.path, checkpoint, cleanUntracked: true, skipSafetyCheckpoint: true });
      // Its exit code only says that files differ, which is what changes are.
      await git(worktree.path, ['update-index', '-q', '--refresh'], c);
    }
    await nameShared(worktree.path, copyRef(gitDir), checkpoint.commitSha, c);
    noteFolder(gitDir, repoRoot);
    return worktree;
  } catch (err) {
    await removeManagedWorktree(repoRoot, worktree.path, { ...c, signal: undefined, force: true, deleteBranch: true, branchName }).catch(() => {});
    throw err;
  }
}

function noteFolder(gitDir: string, copied: string): void {
  const folder = openFolder(gitDir);
  try {
    const fd = folder.open(COPY_OF, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try {
      writeAllSync(fd, Buffer.from(`${copied}\n`));
    } finally {
      closeSync(fd);
    }
  } finally {
    folder.close();
  }
}

/** The folder that a worktree was made a copy of, at its top. Undefined when that isn't known, or the folder is no checkout of the repository any more. */
export function copiedFolder(worktree: string): string | undefined {
  try {
    const { gitDir } = discoverRepoLayout(worktree);
    if (gitDir === undefined) return undefined;
    const folder = openFolder(gitDir);
    let copied: string | undefined;
    try {
      copied = readAndClose(folder.open(COPY_OF, TO_READ))?.toString('utf8').replace(/\n$/, '');
    } finally {
      folder.close();
    }
    return copied && sharedGitFolder(copied) === sharedGitFolder(worktree) ? discoverRepoLayout(copied).worktreeRoot : undefined;
  } catch {
    return undefined;
  }
}

async function nameShared(worktree: string, ref: string, commit: string, c: VcsContainmentOptions): Promise<void> {
  const res = await git(worktree, ['update-ref', ref, commit], c);
  if (!res.ok) throw new Error(`Git could not keep what the copy began with: ${res.stderr.trim()}`);
}

/** For a file that was changed in the folder and in the copy: which of the two counts. */
export type Preferred = 'folder' | 'copy';

export type BroughtBack =
  | {
    readonly ok: true;
    /** The files of the folder that are otherwise now. */
    readonly files: readonly string[];
    /** Repositories in the folder, such as submodules, in which something was done in the copy. They stay as they are in the folder. */
    readonly repositories: readonly string[];
    /** What is in the copy and Git ignores, folders with a slash at the end. */
    readonly ignored: readonly string[];
  }
  | {
    readonly ok: false;
    /** Changed in both, so that they don't fit together. */
    readonly conflicts: readonly string[];
    /** In the folder, where the copy has a file with the same name, and not in Git there. */
    readonly inTheWay: readonly string[];
  };

/**
 * Brings what was changed in a copy since it began, or since this was done last, into `folder`. Nothing is changed there when the two
 * don't fit together, unless `preferred` says which counts.
 */
export async function bringBack(
  input: {
    readonly folder: string;
    readonly worktreePath: string;
    readonly preferred?: Preferred | undefined;
    /** The chat that is to have the checkpoint of the folder as it was before, and what it is called there. */
    readonly sessionId: string;
    readonly label: string;
    readonly keepSafetyCheckpoints?: KeepSafetyCheckpoints | undefined;
  } & VcsContainmentOptions,
): Promise<BroughtBack> {
  const c = pickContainment(input);
  const top = topOf(assertSafeWorkspaceDir(input.folder, 'folder'));
  const from = topOf(assertSafeWorkspaceDir(input.worktreePath, 'worktreePath'));
  const gitDir = discoverRepoLayout(from).gitDir;
  if (gitDir === undefined || discoverRepoLayout(top).gitDir === gitDir) throw new Error(`"${from}" is no copy of "${top}".`);
  // One after the other, and not while something is being merged or committed there.
  return inTurn(top, async () => {
    const shared = await sharedWithFolder(from, c) ?? await lastCommonCommit(top, from, c);
    const own = await createSafetyCheckpoint({ ...c, cwd: from, sessionId: basename(gitDir), turnNumber: 0, label: 'The files of an agent when they came into the project' });
    const changed = await listDifferences(top, ['diff-tree', '-r', shared, own.files.tree], c);
    const isSubmodule = (content: string | null): boolean => content?.startsWith(SUBMODULE) === true;
    const submodules = [...changed].flatMap(([name, { head, now }]) => (isSubmodule(head) || isSubmodule(now) ? [name] : []));

    const tmpDir = makeWorkFolder();
    try {
      const there: Worktree = { top, tmpDir, hashSize: hashSizeOf(own.files.tree), containment: c };
      const made = new MadeTrees(there, shared);
      const done = async (files: readonly string[]): Promise<BroughtBack> => {
        // In a copy they are empty, unless the agent has got them there or has made files in them.
        const left = submodules.filter((name) => entriesOf(placeOf(from, name)).length > 0);
        if (left.length > 0) await nameShared(from, copyRef(gitDir), await made.commit(await made.withFilesOf(own.files.tree, shared, left)), c);
        else if (changed.size > 0) await nameShared(from, copyRef(gitDir), own.checkpoint.commitSha, c);
        // All that is to come in is there by now. What can't be told of the rest is told once the copy is to be deleted.
        const [inSubmodules, ignored] = await whenAllEnded([
          findWorkNotInStatus(from, c).then(({ submodules: work }) => work.map(({ path }) => path), () => []),
          listAllGit(from, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], c).catch(() => []),
        ]);
        const repositories = new Set([...left.map(nameText), ...inSubmodules]);
        return { ok: true, files, repositories: [...repositories].sort(), ignored: ignored.map(nameText) };
      };
      if (submodules.length === changed.size) return await done([]);
      for (let tries = 1; ; tries += 1) {
        const before = await createSafetyCheckpoint({ ...c, cwd: top, sessionId: input.sessionId, turnNumber: 0, label: input.label });
        // Of submodules, what the folder has counts.
        const merged = await putTogether(made, before.files.tree, await made.withFilesOf(own.files.tree, before.files.tree, submodules), input.preferred);
        if ('conflicts' in merged) return { ok: false, conflicts: merged.conflicts, inTheWay: [] };
        const changes = await listDifferences(top, ['diff-tree', '-r', before.files.tree, merged.tree], c);
        if (changes.size === 0) return await done([]);
        const inTheWay = findInTheWay(top, changes);
        if (inTheWay.length > 0) return { ok: false, conflicts: [], inTheWay };
        const keep = (): void => input.keepSafetyCheckpoints?.([{ ...before.checkpoint, repoPath: top }]);
        if (await write(there, changes, before.files, own.files, keep)) return await done([...changes.keys()].map(nameText).sort());
        if (tries === MOST_TRIES) throw new Error('The files of the project were changed each time that the changes of the agent were to come in. Try again when that is over.');
      }
    } finally {
      removeTreeSync(tmpDir);
    }
  }, c.signal);
}

/** For a worktree of which it isn't known what it began with. */
async function lastCommonCommit(top: string, from: string, c: VcsContainmentOptions): Promise<string> {
  const read = async (cwd: string, args: readonly string[]): Promise<string> => {
    const res = await git(cwd, args, c);
    if (!res.ok) throw new Error(`What was changed in the copy can't be told: ${res.stderr.trim() || 'it has no commit in common with the project'}`);
    return res.stdout.trim();
  };
  const [ours, theirs] = await Promise.all([top, from].map((cwd) => read(cwd, ['rev-parse', '--verify', 'HEAD'])));
  return read(from, ['merge-base', ours!, theirs!]);
}

const WHO = {
  GIT_AUTHOR_NAME: 'GoodVibes', GIT_AUTHOR_EMAIL: 'goodvibes@goodvibes.local', GIT_COMMITTER_NAME: 'GoodVibes', GIT_COMMITTER_EMAIL: 'goodvibes@goodvibes.local',
};

/** Trees and commits that are made from others, without a file in the project. `shared` is the commit before each of them. */
class MadeTrees {
  constructor(private readonly worktree: Worktree, private readonly shared: string) {}

  private async run(args: readonly string[], options: GitExecOptions = this.worktree.containment): Promise<string> {
    const res = await git(this.worktree.top, args, options);
    if (!res.ok) throw new Error(`The changes could not be put together: ${res.stderr.trim() || res.stdout.trim()}`);
    return res.stdout.trim();
  }

  /** A tree with these files as another one has them. */
  async withFilesOf(tree: string, other: string, names: readonly string[]): Promise<string> {
    if (names.length === 0) return tree;
    const { top, tmpDir, containment: c } = this.worktree;
    const index: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'sides-index') }, extraRwBinds: [tmpDir], exactFiles: true };
    const content = [...await findInTree(top, other, names, c)].filter(([, what]) => !what.startsWith(FOLDER));
    await this.run(['read-tree', tree], index);
    await updateIndex(top, ['--force-remove'], names, index);
    await addToIndex(top, content, index);
    return this.run(['write-tree'], index);
  }

  commit(tree: string): Promise<string> {
    return this.run(['commit-tree', tree, '-p', this.shared, '-m', 'Files to put together'], { ...this.worktree.containment, env: WHO });
  }

  async merge(ours: string, theirs: string): ReturnType<typeof mergeFiles> {
    return mergeFiles(this.worktree.top, await this.commit(ours), await this.commit(theirs), this.worktree.containment);
  }
}

async function putTogether(
  made: MadeTrees, ours: string, theirs: string, preferred: Preferred | undefined,
): Promise<{ readonly tree: string } | { readonly conflicts: readonly string[] }> {
  const first = await made.merge(ours, theirs);
  if (!('ok' in first)) return first;
  if (first.conflictFiles.length === 0) throw new Error(`The changes could not be put together: ${first.error}`);
  if (preferred === undefined) return { conflicts: first.conflictFiles };
  const both = first.conflictFiles.map(textName);
  const second = await (preferred === 'folder'
    ? made.merge(ours, await made.withFilesOf(theirs, ours, both))
    : made.merge(await made.withFilesOf(ours, theirs, both), theirs));
  return 'ok' in second ? { conflicts: second.conflictFiles.length > 0 ? second.conflictFiles : first.conflictFiles } : second;
}

/** What is in the folder where a new file is to come, and is not in Git: it is ignored, for example. */
function findInTheWay(top: string, changes: Differences): readonly string[] {
  const inTheWay = new Set<string>();
  /** A file can become a folder, and the other way round. Then those that were there go. */
  const addThoseThatStay = (name: string): void => {
    if (changes.get(name)?.now === null) return;
    const place = placeOf(top, name);
    const isFolder = look(place)?.isDirectory() === true;
    const entries = isFolder ? entriesOf(place) : [];
    if (isFolder && entries.length === 0) return;
    if (!isFolder || isRepositoryDir(place) || ![...changes.keys()].some((other) => other.startsWith(`${name}/`))) inTheWay.add(nameText(name));
    else for (const entry of entries) addThoseThatStay(`${name}/${entry.name}`);
  };
  for (const [name, { head, now }] of changes) {
    if (head !== null || now === null) continue;
    const around = foldersOf(name).find((folder) => look(placeOf(top, folder))?.isDirectory() === false);
    if (around !== undefined || look(placeOf(top, name))) addThoseThatStay(around ?? name);
  }
  return [...inTheWay].sort();
}

/** Files byte for byte as they are in one of the two, as `putFilesBack` takes them. */
async function contentsIn(top: string, { tree, own }: StoredFiles, names: readonly string[], c: VcsContainmentOptions): Promise<Map<string, string>> {
  const [stored, raw] = await whenAllEnded([findInTree(top, tree, names, c), findInTree(top, own.raw, names, c)]);
  const inLfs = new Set(own.lfs);
  const isFile = (content: string | undefined): content is string => content !== undefined && !content.startsWith(FOLDER);
  return new Map([...stored].flatMap(([name, content]) => {
    const asItIs = raw.get(name);
    return isFile(content) ? [[name, `${isFile(asItIs) ? asItIs : content}${inLfs.has(name) ? ' lfs' : ''}`]] : [];
  }));
}

/** False when a file is not as it was `before` any more. Nothing is changed then. `keep` is called before anything is. */
async function write(there: Worktree, changes: Differences, before: StoredFiles, copy: StoredFiles, keep: () => void): Promise<boolean> {
  const { top, containment: c } = there;
  const names = [...changes.keys()];
  const was = await contentsIn(top, before, names, c);
  const gone = names.filter((name) => changes.get(name)!.now === null);
  const inCopy = await contentsIn(top, copy, names.filter((name) => changes.get(name)!.now !== null), c);
  const storedInCopy = await findInTree(top, copy.tree, inCopy.keys(), c);
  // What both have changed is in neither of them like this, and comes the way that Git writes it.
  const [asInCopy, ofBoth] = [new Map<string, string>(), new Map<string, string>()];
  for (const [name, { now }] of changes) {
    if (now === null || now.startsWith(SUBMODULE)) continue;
    if (storedInCopy.get(name) === now) asInCopy.set(name, inCopy.get(name)!);
    else ofBoth.set(name, now);
  }
  const isSubmodule = (name: string): boolean => was.get(name)?.startsWith(SUBMODULE) === true;
  const known = new Map([...was].filter(([name]) => !isSubmodule(name)));
  const isNew = (name: string): boolean => !was.has(name);
  const pace = new Pace();
  if ((await findOthers(there, known)).size > 0) return false;
  for (const name of names) {
    if (isNew(name) && look(placeOf(top, name))?.isFile()) return false;
    if (pace.isDue()) await pace.rest();
  }

  keep();
  const change = (remove: Iterable<string>, files: ReadonlyMap<string, string>, own: OwnBytes | undefined): Promise<void> =>
    changeFiles(there, '', { remove, folders: [], write: files, own }, () => false, () => {});
  try {
    await change(gone.filter((name) => !isSubmodule(name)), asInCopy, copy.own);
    if (ofBoth.size > 0) await change([], ofBoth, undefined);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    try {
      await change(names.filter((name) => isNew(name) && look(placeOf(top, name))?.isDirectory() === false), await findOthers(there, known), before.own);
    } catch (another) {
      throw new Error(`The changes could not all be written, and not all files could be put back as they were. ${why} ${another instanceof Error ? another.message : String(another)}`);
    }
    throw new Error(`The changes could not be written, and the files are as they were. ${why}`);
  }
  return true;
}
