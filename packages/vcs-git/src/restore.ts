import { mkdirSync, rmdirSync, rmSync } from 'node:fs';
import type { CheckpointRecord } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir, Pace, removeTreeSync } from '@goodvibes/sandbox';
import { findFilesToKeep, findIgnoredNow, foldersOf, foldersOfAll, nameTogether, readCheckpoint } from './checkpoint-notes.ts';
import { createSafetyCheckpoint, storeFiles, type StoredFiles } from './checkpoints.ts';
import { compareWithCheckpoint, findOthers, hashSizeOf, putFilesBack, type OwnBytes, type Worktree } from './exact-files.ts';
import { folderOf, isSafeName, look, nameText, placeOf, textName } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import {
  createTempCheckpointIndexDir, execHardenedGit as git, pickContainment, SingleRepoRestoreRollbackError,
  type KeepSafetyCheckpoints, type RollbackSyncResult, type VcsContainmentOptions,
} from './index.ts';
import { createFolderLookup, createNestedRepositoryLookup, entriesOf, findRepositoriesBelow } from './nested-repositories.ts';
import { findInIndex, findInTree, FOLDER, SUBMODULE } from './tree-files.ts';
import { whenAllEnded } from './when-all-ended.ts';

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

function isProtectedEnvFile(relPath: string): boolean {
  const base = relPath.split('/').at(-1) ?? relPath;
  return base === '.env' || base.startsWith('.env.');
}

/** Removes the folders that a file was in and that are empty now. The folder at `top`, and `below` in it, stay. The name is one as `listGit` gives them. */
export function removeEmptyFolders(top: string, name: string, below = ''): void {
  for (let at = name.lastIndexOf('/'); at > below.length; at = name.lastIndexOf('/', at - 1)) {
    try {
      // One that has something in it stays.
      rmdirSync(placeOf(top, name.slice(0, at)));
    } catch {
      return;
    }
  }
}

/** What is to be done to the files of a project. All names begin at the top of the repository. */
interface Changes {
  /** Files, and folders that have nothing in them. */
  readonly remove: Iterable<string>;
  /** Submodules. Checkpoints hold which commit one is at, nothing of what is in its folder. */
  readonly folders: readonly string[];
  /** Each as `compareWithCheckpoint` has it. */
  readonly write: ReadonlyMap<string, string>;
  /** Of the checkpoint they are from, if it has any. */
  readonly own: OwnBytes | undefined;
}

async function changeFiles(
  worktree: Worktree,
  below: string,
  { remove, folders, write, own }: Changes,
  holdsRepositories: (folder: string) => boolean,
  onRemoved: (name: string) => void,
): Promise<void> {
  const { top } = worktree;
  const pace = new Pace();
  // Files go before any is written, so that a folder can take the place of a file, and the other way round.
  for (const name of remove) {
    const place = placeOf(top, name);
    if (look(place)?.isDirectory()) {
      try {
        rmdirSync(place);
      } catch {
        // There is something in it.
        continue;
      }
    } else {
      rmSync(place, { force: true });
    }
    onRemoved(name);
    removeEmptyFolders(top, name, below);
    if (pace.isDue()) await pace.rest();
  }

  // Others can still be in the way, such as ignored files in a folder where a file belongs.
  const known = new Map<string, boolean>([['', true]]);
  /** Whether there is a folder at this place. A file or link that is there goes. */
  const makeWayFor = (folder: string): boolean => {
    let is = known.get(folder);
    if (is === undefined) {
      is = false;
      if (makeWayFor(folderOf(folder))) {
        const st = look(placeOf(top, folder));
        if (st?.isDirectory()) is = true;
        else if (st) rmSync(placeOf(top, folder), { force: true });
      }
      known.set(folder, is);
    }
    return is;
  };
  for (const name of folders) {
    const place = placeOf(top, name);
    const st = makeWayFor(folderOf(name)) ? look(place) : undefined;
    if (st && !st.isDirectory()) rmSync(place, { force: true });
    mkdirSync(place, { recursive: true });
  }
  const files = new Map(write);
  for (const name of write.keys()) {
    if (makeWayFor(folderOf(name)) && look(placeOf(top, name))?.isDirectory()) {
      if (holdsRepositories(name)) files.delete(name);
      else removeTreeSync(placeOf(top, name));
    }
    if (pace.isDue()) await pace.rest();
  }
  // Without the user's real index, so that what is staged stays staged.
  await putFilesBack(worktree, files, own);
}

export interface RestoreInput extends VcsContainmentOptions {
  readonly cwd: string;
  readonly checkpoint: CheckpointRecord;
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
  readonly cleanUntracked?: boolean | undefined;
  readonly skipSafetyCheckpoint?: boolean | undefined;
  readonly keepSafetyCheckpoints?: KeepSafetyCheckpoints | undefined;
  /** How the files are now, when the caller has made the safety checkpoint. If they can't all be restored they get back to that. */
  readonly now?: StoredFiles | undefined;
}

/**
 * Restore a hidden checkpoint synchronized with the driver conversation rollback.
 * Takes a pre-restore safety checkpoint (reversible rewind), and then removes and writes the files that differ
 * between the two. Any others are not looked at, so that the size of the project counts as little as it can.
 * The user's real `.git/index` is NEVER clobbered.
 */
export async function restoreHiddenCheckpoint(input: RestoreInput): Promise<RollbackSyncResult> {
  const c = pickContainment(input);
  const cwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  if (!COMMIT_SHA_RE.test(input.checkpoint.commitSha)) {
    throw new Error(`Invalid checkpoint commitSha: "${input.checkpoint.commitSha}"`);
  }

  // 1. Validate repository, checkpoint commit and subdirectory prefix BEFORE anything is changed.
  const [commit, prefix] = await whenAllEnded([
    git(cwd, ['rev-parse', '--verify', `${input.checkpoint.commitSha}^{commit}`], c),
    git(cwd, ['rev-parse', '--show-prefix'], c),
  ]);
  if (!commit.ok) {
    throw new Error(`Checkpoint commit "${input.checkpoint.commitSha}" not found: ${commit.stderr || commit.stdout}`);
  }
  if (!prefix.ok) {
    throw new Error(`Checkpoint restore failed to inspect repository prefix: ${prefix.stderr || prefix.stdout}`);
  }
  // Names are as `listGit` gives them, and from the top of the repository. Only what is below the open folder goes back.
  const top = discoverRepoLayout(cwd).worktreeRoot ?? cwd;
  const below = textName(prefix.stdout.replace(/\/?\r?\n$/, ''));
  const target = await readCheckpoint(top, commit.stdout.trim(), c);

  // 2. Capture pre-restore safety checkpoint FIRST so every rewind is reversible ("restore-the-restore")
  //    and a file restore that fails partway can be undone.
  const toStore = { ...c, cwd, beforeRestoring: target.commit };
  const saved = input.skipSafetyCheckpoint
    ? undefined
    : await createSafetyCheckpoint({
        ...toStore,
        sessionId: input.checkpoint.sessionId,
        turnNumber: 0,
        label: `Pre-restore safety checkpoint before ${input.checkpoint.id}`,
      });
  const safetyCheckpoint = saved ? { ...saved.checkpoint, repoPath: cwd } : undefined;
  if (safetyCheckpoint) input.keepSafetyCheckpoints?.([safetyCheckpoint]);
  const now = saved?.files ?? input.now ?? await storeFiles(toStore);

  const tmpDir = createTempCheckpointIndexDir(cwd);
  try {
    // 3. Find out what is to be done.
    const worktree: Worktree = { top, tmpDir, hashSize: hashSizeOf(target.commit), containment: c };
    const differences = await compareWithCheckpoint(worktree, { commit: target.commit, own: target.notes?.own }, now, below);

    // Repositories and linked worktrees inside the project are not part of it: checkpoints do not hold their
    // contents, so a rewind neither deletes nor writes anything in them. The exception is a file the project itself
    // has committed there (a repository made inside a tracked folder), which checkpoints do hold.
    const nested = createNestedRepositoryLookup(top);
    const leftAlone = new Set<string>();
    const holdsRepositories = (folder: string): boolean => {
      const own = nested.at(folder);
      const found = own !== undefined ? [own] : findRepositoriesBelow(top, folder);
      for (const repository of found) leftAlone.add(repository);
      return found.length > 0;
    };
    const isBelow = (name: string): boolean => below === '' || name.startsWith(`${below}/`);
    const pace = new Pace();
    for (const name of now.repositories.keys()) {
      if (isBelow(name)) holdsRepositories(name);
      if (pace.isDue()) await pace.rest();
    }

    // Files and folders that can't be read are not in what was saved. So they stay, also where a file of the checkpoint belongs.
    const unreadable = new Set<string>();
    for (const name of now.notHeld) {
      if (!isBelow(name)) continue;
      if (look(placeOf(top, name))?.isDirectory() && entriesOf(placeOf(top, name)).length > 0) holdsRepositories(name);
      else unreadable.add(name);
    }
    const aroundUnreadable = new Set(foldersOfAll(unreadable));
    const isBlocked = (name: string): boolean =>
      unreadable.size > 0 && (unreadable.has(name) || aroundUnreadable.has(name) || foldersOf(name).some((folder) => unreadable.has(folder)));

    const mustBeTracked = (name: string): boolean => input.cleanUntracked === false || isProtectedEnvFile(name);
    const onlyNow: string[] = [];
    const inNested = new Set<string>();
    for (const [name, { head, now: is }] of differences) {
      if (head !== null && !isSafeName(name)) throw new Error(`Checkpoint restore refused unsafe target path: "${nameText(name)}"`);
      if (head === null && (is!.startsWith(SUBMODULE) || !isSafeName(name))) continue;
      const repository = nested.around(name);
      if (repository !== undefined) inNested.add(name).add(repository);
      if (head === null) onlyNow.push(name);
      if (pace.isDue()) await pace.rest();
    }
    const [ignored, tracked] = await whenAllEnded([
      findIgnoredNow(top, onlyNow, c),
      findInIndex(top, onlyNow.filter((name) => mustBeTracked(name) || inNested.has(name)), c),
    ]);
    const committed = await findInTree(top, now.parent, [...inNested, ...ignored], c);
    const isCommitted = (name: string): boolean => committed.get(name)?.startsWith(FOLDER) === false;
    const belongsToNested = (name: string): boolean => {
      const repository = inNested.has(name) ? nested.around(name) : undefined;
      if (repository === undefined || (isCommitted(name) && (differences.get(name)!.head !== null || tracked.has(name)))) return false;
      leftAlone.add(committed.get(repository)?.startsWith(FOLDER) ? name : repository);
      return true;
    };

    // What is there now and not in the checkpoint: files made since then, and files it could not hold.
    const isTrackedButIgnored = new Set(now.ignoredFiles);
    const inTheWay = new Set(now.inTheWay);
    const isFolder = createFolderLookup(top);
    const added = onlyNow.filter((name) => {
      if (inTheWay.has(name) || (mustBeTracked(name) && !tracked.has(name))) return false;
      // An ignored file is left alone, also when it is staged.
      if (belongsToNested(name) || (ignored.has(name) && !(isCommitted(name) && isTrackedButIgnored.has(name)))) return false;
      return isFolder(folderOf(name)) && look(placeOf(top, name))?.isDirectory() === false;
    });
    const toKeep = await findFilesToKeep({ top, checkpoint: target, files: added, tmpDir }, c);
    const kept = added.filter((name) => toKeep.has(name));
    const foldersThen = [...await findInTree(top, target.commit, foldersOfAll(kept), c)].flatMap(([folder, content]) => (content.startsWith(FOLDER) ? [folder] : []));

    const folders: string[] = [];
    const write = new Map<string, string>();
    /** What is there now, as far as it can be put back should something go wrong. */
    const wasFile = new Set<string>();
    const wasFolder = new Set<string>();
    for (const [name, { head, now: is }] of differences) {
      if (pace.isDue()) await pace.rest();
      const st = isFolder(folderOf(name)) ? look(placeOf(top, name)) : undefined;
      if (st) (st.isDirectory() ? wasFolder : wasFile).add(name);
      if (head === null || belongsToNested(name) || isBlocked(name)) continue;
      if (!head.startsWith(SUBMODULE)) write.set(name, head);
      else if (!is?.startsWith(SUBMODULE)) folders.push(name);
    }

    // 4. Change the files. If that fails partway through, they are put back as they were just before, so that they are
    //    never left half-restored.
    const removedFiles: string[] = [];
    try {
      await changeFiles(
        worktree,
        below,
        { remove: added.filter((name) => !toKeep.has(name)), folders, write, own: target.notes?.own },
        holdsRepositories,
        (name) => removedFiles.push(name),
      );
    } catch (restoreErr) {
      if (!safetyCheckpoint && !input.now) throw restoreErr;
      const failed = {
        checkpointId: input.checkpoint.id,
        repoPath: cwd,
        causeMessage: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
        safetyCheckpoint,
      };
      try {
        const before = new Map([...differences].flatMap(([name, { now: is }]) => (wasFile.has(name) && is !== null && !is.startsWith(SUBMODULE) ? [[name, is] as const] : [])));
        await changeFiles(
          worktree,
          below,
          {
            remove: [...write.keys(), ...folders].filter((name) => !wasFile.has(name) && look(placeOf(top, name))),
            folders: [...wasFolder],
            write: await findOthers(worktree, before),
            own: now.own,
          },
          holdsRepositories,
          () => {},
        );
      } catch (rbErr) {
        throw new SingleRepoRestoreRollbackError({ ...failed, rolledBack: false, rollbackError: rbErr instanceof Error ? rbErr.message : String(rbErr) });
      }
      throw new SingleRepoRestoreRollbackError({ ...failed, rolledBack: true });
    }

    // 5. Ask the driver to rewind its own conversation ONLY AFTER the files are back. A driver that
    //    cannot (`false` or an error) keeps the restore: the caller then starts it again with the
    //    conversation kept up to the checkpoint.
    const driverRolledBack = input.rollbackDriver ? await input.rollbackDriver().catch(() => false) : false;

    /** As the open folder has it. */
    const forCaller = (name: string): string => nameText(below ? name.slice(below.length + 1) : name);
    // One that stood in the way of a file of the checkpoint is gone. What is saved before a restore holds it.
    const notRemoved = nameTogether(
      kept.filter((name) => look(placeOf(top, name))?.isDirectory() === false),
      new Set([...foldersThen, ...foldersOfAll(removedFiles)]),
    );
    return {
      checkpointId: input.checkpoint.id,
      restoredCommitSha: input.checkpoint.commitSha,
      driverRolledBack,
      ...(safetyCheckpoint ? { safetyCheckpointId: safetyCheckpoint.id, safetyCheckpoint } : {}),
      ...(leftAlone.size > 0 ? { leftAlone: [...leftAlone].map(forCaller).sort() } : {}),
      ...(notRemoved.length > 0 ? { notRemoved: notRemoved.map(forCaller) } : {}),
      ...(unreadable.size > 0 ? { unreadable: [...unreadable].map(forCaller).sort() } : {}),
      removedFiles: removedFiles.map(forCaller),
    };
  } finally {
    removeTreeSync(tmpDir);
  }
}
