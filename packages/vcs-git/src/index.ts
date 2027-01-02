import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type CheckpointRecord, type GoodVibesModule, isBranchName, type ModuleContext, type WorktreeLoss } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir,
  type CommitHookRun,
  folderOfGitFolder,
  isInWorkFolder,
  isV4GoodVibesWorktreePath,
  makeWorkFolder,
  openFolder,
  openOrMakeFolder,
  Pace,
  realPath,
  removeIfUnfinished,
  removeInPlace,
  removeTreeSync,
  runGitAlsoOutsideSparse,
  writeAllSync,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  discoverRepoLayout,
  GitHardeningError,
  leavesSubmodules,
  parseStrictGitPointerPath,
  readHashSize,
} from './hardening.ts';
import { compareReadable, countLines, readDiffWithin, type LineCount } from './comparisons.ts';
import { foldersOf } from './checkpoint-notes.ts';
import { isAtOrIn } from './checkpoints.ts';
import { closedNamesIn, isGitContained, missingClosedNamesIn, runGit, type GitExecResult } from './git-runner.ts';
import {
  copyIndex, findNameBytes, folderOf, isDamagedName, isDotGitSegmentAlias, joinNames, listAllGit, listChangedFiles, listGit, listNameBytes, look,
  nameText, onNames, placeOf, readGit, textName,
} from './file-names.ts';
import { readProjectRemotes, type ForgeAddresses } from './forge-repositories.ts';
import { HeldFiles } from './file-handles.ts';
import {
  findLines, HunkFinder, linesNeeded, placeAlone, readPickedHunk, WholeFile, writePatchName, writePlace, type FoundHunk, type PatchName, type PickedHunk,
} from './hunk-patch.ts';
import { inTurn } from './index-lock-queue.ts';
import { createFolderLookup, findRepositoriesBelow, isRepositoryDir } from './nested-repositories.ts';
import { keepCheckpoint, type FoldersOfChat } from './multi-repo-checkpoints.ts';
import { assertNoConflictMarks, failedCommit, failedGit } from './commit-failure-reason.ts';
import { restoreHiddenCheckpoint } from './restore.ts';
import { UserCommits, type UserCommitOptions } from './commits.ts';
import { addToIndex, keepLeftOutFiles } from './sparse-checkout.ts';
import { findUnmoved, markSubmodules } from './submodule-commits.ts';
import { describeSubmoduleWork, findWorkNotInStatus, type SubmoduleWork } from './submodules.ts';
import { whenAllEnded } from './all-settled.ts';
import { describePassedOver, describeWithoutCommit, findPassedOver, findWithoutCommit, namesFrom } from './uncommittable-entries.ts';
import { readHead } from './native-git-objects.ts';
import { inspectWorktreeLoss, type LinkedWorktree } from './worktree-loss.ts';
import { copyRef, deleteLeftCopyRefs, onlyInCopy, sharedWithFolder } from './worktree-copies.ts';
export { bringBack, copiedFolder, createWorktreeCopy, type BroughtBack, type Preferred } from './worktree-copies.ts';
export { buildHardenedGitArgs, buildHardenedGitEnv, discoverRepoLayout, GitHardeningError, leavesSubmodules };
export type { BuildHardenedGitArgsOptions } from './hardening.ts';
export { listAllGit, listChangedFiles, nameText } from './file-names.ts';
export { isGitContained } from './git-runner.ts';
export { countCommitsOnlyHere, filesHiddenFromStatus, inspectSubmodules, listMarkedFiles, type SubmoduleWork } from './submodules.ts';
export * from './checkpoints.ts';
export * from './handoff-bundle.ts';
export * from './multi-repo-checkpoints.ts';
export * from './checkpoint-folders.ts';
export { findCommits } from './commit-lookup.ts';
export { workOnlyHere, type WorkOnlyHere } from './unpushed-work.ts';
export { mergeWorktreeBranch } from './merging.ts';
export { listFilesWithGit } from './project-files.ts';
export { restoreHiddenCheckpoint } from './restore.ts';
export { findNotedPushes, isPushNoted, type NotedPush } from './pushes.ts';
export { sendLfsFiles } from './lfs-files.ts';
export { isTrustedRepository } from './sign-in.ts';
export { findRemoteRepository, findRepository, listRemotes, readProjectRemotes, serverAddress, type ForgeAddresses, type GitRemote } from './forge-repositories.ts';
export interface GitFileStatus {
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface GitStatusSummary {
  readonly branch: string;
  readonly headSha: string;
  readonly dirty: boolean;
  readonly files: readonly GitFileStatus[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  /** Why all numbers of lines are 0, when Git could not count them. */
  readonly countError?: string | undefined;
}

export type ManagedWorktreeKind = 'user' | 'subagent' | 'contract' | 'handoff';

export interface GitWorktreeInfo {
  readonly path: string;
  readonly branch: string;
  readonly headSha: string;
  readonly isMain: boolean;
  readonly markedByProduct?: boolean | undefined;
  readonly ownership?: ManagedWorktreeKind | undefined;
  readonly locked?: boolean | undefined;
  /** What was written down when it was locked. */
  readonly lockReason?: string | undefined;
}

export interface RollbackSyncResult {
  readonly checkpointId: string;
  readonly restoredCommitSha: string;
  readonly driverRolledBack: boolean;
  readonly safetyCheckpointId?: string | undefined;
  readonly safetyCheckpoint?: CheckpointRecord | undefined;
  readonly removedFiles?: readonly string[] | undefined;
  /** What the restore left alone because it is, or belongs to, another repository inside the project folder. */
  readonly leftAlone?: readonly string[] | undefined;
  /**
   * What stays although the checkpoint does not hold it, since it can have been there: it was ignored then, for
   * example. A folder stands for all that is in it.
   */
  readonly notRemoved?: readonly string[] | undefined;
  /** What was neither removed nor written over since it can't be read, so that what is saved before the restore does not hold it. */
  readonly unreadable?: readonly string[] | undefined;
}

/** Gets what is saved before a restore. It is called before any file changes, and when it throws none does. */
export type KeepSafetyCheckpoints = (checkpoints: readonly CheckpointRecord[]) => void;

/** What a person reads when a restore failed: why, and which folders are not as they were before. */
export function describeFailedRestore(
  folder: string,
  cause: string,
  notPutBack: readonly { readonly folder: string; readonly error: string; readonly checkpointId?: string | undefined }[],
): string {
  const sentence = (text: string): string => `${text.trim().replace(/\.$/, '')}.`;
  const names = notPutBack.map((left) => `"${left.folder}"${left.checkpointId ? ` (checkpoint ${left.checkpointId})` : ''}`);
  return [
    `The files in "${folder}" could not be restored.`,
    notPutBack.length === 0
      ? 'All files are as they were before.'
      : `They could not all be put back as they were either. Still to be restored from the checkpoints of this session: ${names.join(', ')}.`,
    `Reason: ${sentence(cause)}`,
    ...notPutBack.filter((left) => left.error.trim() !== cause.trim()).map((left) => `Putting back "${left.folder}": ${sentence(left.error)}`),
  ].join(' ');
}

export class SingleRepoRestoreRollbackError extends Error {
  readonly checkpointId: string;
  readonly repoPath: string;
  readonly causeMessage: string;
  readonly rolledBack: boolean;
  readonly rollbackError?: string | undefined;
  readonly safetyCheckpoint?: CheckpointRecord | undefined;

  constructor(input: {
    readonly checkpointId: string;
    readonly repoPath: string;
    readonly causeMessage: string;
    readonly rolledBack: boolean;
    readonly rollbackError?: string | undefined;
    readonly safetyCheckpoint?: CheckpointRecord | undefined;
  }) {
    super(describeFailedRestore(input.repoPath, input.causeMessage, input.rolledBack ? [] : [{
      folder: input.repoPath,
      error: input.rollbackError ?? '',
      checkpointId: input.safetyCheckpoint?.id,
    }]));
    this.name = 'SingleRepoRestoreRollbackError';
    this.checkpointId = input.checkpointId;
    this.repoPath = input.repoPath;
    this.causeMessage = input.causeMessage;
    this.rolledBack = input.rolledBack;
    if (input.rollbackError !== undefined) {
      this.rollbackError = input.rollbackError;
    }
    if (input.safetyCheckpoint !== undefined) {
      this.safetyCheckpoint = input.safetyCheckpoint;
    }
  }
}

export interface VcsContainmentOptions {
  /** Require OS-level containment (`boundary: 'required'`, `useBubblewrap: true`) for spawned `git` processes. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Prefer OS sandbox containment (`useBubblewrap: true`) even when not strictly required by policy. */
  readonly useBubblewrap?: boolean | undefined;
  /** Ends Git when what it is for is over. It has no other limit: how long it takes is up to the repository. */
  readonly signal?: AbortSignal | undefined;
}

export interface WorktreeDiffOptions extends VcsContainmentOptions {
  readonly maxDiffBytes?: number | undefined;
}

export interface WorktreeDiffResult {
  readonly diffStat: string;
  readonly unifiedDiff: string;
  readonly changedFiles: readonly string[];
  readonly truncated: boolean;
}

export interface MergeWorktreeBranchOptions extends VcsContainmentOptions {
  readonly strategy?: 'ff-only' | 'merge' | 'squash' | undefined;
  readonly commitMessage?: string | undefined;
}

export type MergeWorktreeBranchResult =
  | { readonly ok: true; readonly mergedCommit: string }
  | { readonly ok: false; readonly conflictFiles: readonly string[]; readonly error: string };

export interface WorktreeSafetyReport {
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly exists: boolean;
  readonly dirty: boolean;
  readonly dirtyFilesCount: number;
  readonly unmergedCommitsCount: number;
  /** What is only in its submodules. The two counts leave that out. */
  readonly submodules?: readonly SubmoduleWork[] | undefined;
  readonly hasUnmergedWork: boolean;
  readonly safeToDelete: boolean;
  readonly error?: string | undefined;
}

export interface RemoveManagedWorktreeOptions extends VcsContainmentOptions {
  readonly deleteBranch?: boolean | undefined;
  readonly branchName?: string | undefined;
  readonly force?: boolean | undefined;
  readonly forceDeleteBranch?: boolean | undefined;
}

export interface RemoveManagedWorktreeResult {
  readonly removedWorktreePath: string;
  readonly deletedBranch?: string | undefined;
}

export interface PruneOrphanManagedWorktreesOptions extends VcsContainmentOptions {
  readonly minAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly deleteBranches?: boolean | undefined;
}

export interface PruneOrphanManagedWorktreesResult {
  readonly removedWorktreePaths: readonly string[];
  readonly deletedBranches: readonly string[];
  readonly skippedActivePaths: readonly string[];
  readonly skippedUnmarkedPaths: readonly string[];
  readonly skippedUserWorktreePaths: readonly string[];
  readonly skippedDirtyPaths: readonly string[];
  readonly skippedTooNewPaths: readonly string[];
  readonly errors: readonly { readonly worktreePath: string; readonly error: string }[];
}

const PRODUCT_WORKTREE_MARKER_FILE = 'goodvibes-created';
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
export const CHECKPOINT_LISTING_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** How much of a diff an app gets at once. Every file is counted also when the diff is longer, and can be asked for alone. */
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
/** The files that a summary names. It says how many there are. */
const FILES_IN_SUMMARY = 1_000;
const DEFAULT_ORPHAN_WORKTREE_MIN_AGE_MS = 5 * 60 * 1000;
const MANAGED_ORPHAN_BRANCH_RE = /^gv\/(?:subagent|contract|handoff)-/;

const MAX_WORKTREE_GITFILE_BYTES = 8 * 1024;

function readRegularSmallWorktreeFile(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_WORKTREE_GITFILE_BYTES) {
      return null;
    }
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function resolveRepoCommonGitDir(repoRoot: string): string | undefined {
  try {
    const layout = discoverRepoLayout(repoRoot);
    const dir = layout.commonDir ?? layout.gitDir;
    return dir ? realPath(dir) : undefined;
  } catch {
    return undefined;
  }
}

function worktreeAdminDir(worktreePath: string, expectedCommonGitDir?: string): string | null {
  try {
    const wtSt = lstatSync(worktreePath);
    if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) return null;
    const realWorktreePath = realPath(worktreePath);

    const dotGit = join(realWorktreePath, '.git');
    const dotGitContent = readRegularSmallWorktreeFile(dotGit);
    if (dotGitContent === null) return null;
    const rawTarget = parseStrictGitPointerPath(dotGitContent, 'gitdir: ', '.git file', dotGit);

    const candidateAdminDir = resolve(realWorktreePath, rawTarget);
    const adminSt = lstatSync(candidateAdminDir);
    if (adminSt.isSymbolicLink() || !adminSt.isDirectory()) return null;

    // Genuine linked worktree admin dirs always reside under `<commonGitDir>/worktrees/<name>`.
    const worktreesDir = dirname(candidateAdminDir);
    if (basename(worktreesDir) !== 'worktrees') return null;
    const worktreesSt = lstatSync(worktreesDir);
    if (worktreesSt.isSymbolicLink() || !worktreesSt.isDirectory()) return null;

    const commonGitDir = dirname(worktreesDir);
    const commonSt = lstatSync(commonGitDir);
    if (commonSt.isSymbolicLink() || !commonSt.isDirectory()) return null;

    const realAdminDir = assertSafeWorkspaceDir(realPath(candidateAdminDir), 'worktree admin directory');
    const realWorktreesDir = realPath(worktreesDir);
    const realCommonGitDir = realPath(commonGitDir);
    if (dirname(realAdminDir) !== realWorktreesDir || dirname(realWorktreesDir) !== realCommonGitDir) {
      return null;
    }
    // A linked worktree's common `.git` directory can never live inside the linked worktree itself
    // (blocks in-worktree forged `.fake/worktrees/x/{commondir,gitdir,goodvibes-created}` markers).
    if (isPathEqualOrInside(realCommonGitDir, realWorktreePath)) {
      return null;
    }
    if (expectedCommonGitDir !== undefined) {
      const realExpectedCommon = realPath(expectedCommonGitDir);
      if (realCommonGitDir !== realExpectedCommon) {
        return null;
      }
    }

    // Verify mutual back-pointers (`commondir` -> commonGitDir and `gitdir` -> worktree/.git).
    const commonDirPath = join(realAdminDir, 'commondir');
    const commonDirContent = readRegularSmallWorktreeFile(commonDirPath);
    if (commonDirContent === null) return null;
    const commonRel = parseStrictGitPointerPath(commonDirContent, undefined, 'commondir file', commonDirPath);
    if (realPath(resolve(realAdminDir, commonRel)) !== realCommonGitDir) {
      return null;
    }

    const backGitdirPath = join(realAdminDir, 'gitdir');
    const backGitdirContent = readRegularSmallWorktreeFile(backGitdirPath);
    if (backGitdirContent === null) return null;
    const backTarget = parseStrictGitPointerPath(backGitdirContent, undefined, 'worktree gitdir back-pointer', backGitdirPath);
    if (realPath(resolve(realAdminDir, backTarget)) !== realPath(dotGit)) {
      return null;
    }

    return realAdminDir;
  } catch {
    return null;
  }
}

/** The Git folder of a linked worktree that has lost its own files or its `.git` file: the one that names it. */
function worktreeAdminDirInCommonDir(worktreePath: string, commonGitDir: string | undefined): string | null {
  if (!commonGitDir) return null;
  let realTarget: string;
  try {
    realTarget = realPath(worktreePath);
  } catch {
    realTarget = resolve(worktreePath);
  }
  const worktreesDir = join(commonGitDir, 'worktrees');
  let names: string[];
  try {
    const st = lstatSync(worktreesDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    names = readdirSync(worktreesDir);
  } catch {
    return null;
  }
  for (const name of names) {
    const adminDir = join(worktreesDir, name);
    try {
      const st = lstatSync(adminDir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const gitdirPath = join(adminDir, 'gitdir');
      const content = readRegularSmallWorktreeFile(gitdirPath);
      if (content === null) continue;
      const rawBack = parseStrictGitPointerPath(content, undefined, 'worktree gitdir back-pointer', gitdirPath);
      const resolvedGitFile = resolve(adminDir, rawBack);
      const backWorktreeDir = dirname(resolvedGitFile);
      let realBackWorktreeDir = backWorktreeDir;
      try { realBackWorktreeDir = realPath(backWorktreeDir); } catch { /* may be partially deleted */ }
      if (realBackWorktreeDir === realTarget || backWorktreeDir === realTarget) {
        return adminDir;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function inferDefaultWorktreeOwnership(branchName?: string): ManagedWorktreeKind {
  if (!branchName) return 'user';
  if (branchName.startsWith('gv/subagent-')) return 'subagent';
  if (branchName.startsWith('gv/contract-')) return 'contract';
  if (branchName.startsWith('gv/handoff-')) return 'handoff';
  return 'user';
}

function parseProductWorktreeMarker(raw: string, branchName?: string): ManagedWorktreeKind | null {
  switch (raw) {
    case 'user\n':
      return 'user';
    case 'ephemeral:subagent\n':
      return 'subagent';
    case 'ephemeral:contract\n':
      return 'contract';
    case 'ephemeral:handoff\n':
      return 'handoff';
    case 'ephemeral\n': {
      const inferred = inferDefaultWorktreeOwnership(branchName);
      return inferred === 'user' ? 'subagent' : inferred;
    }
    case '1\n':
      // Legacy v4.2.6 marker: only treat managed ephemeral branch prefixes as auto-prunable;
      // preserve user branches (e.g. feat/x) created before ownership markers existed.
      return branchName && MANAGED_ORPHAN_BRANCH_RE.test(branchName)
        ? inferDefaultWorktreeOwnership(branchName)
        : 'user';
    default:
      return null;
  }
}

/** Record durable product-ownership marker inside the worktree's git administrative directory. */
export function markProductWorktree(
  worktreePath: string,
  expectedCommonGitDir?: string,
  ownership: ManagedWorktreeKind = 'user',
): boolean {
  const adminDir = worktreeAdminDir(worktreePath, expectedCommonGitDir);
  if (!adminDir) return false;
  const markerPath = join(adminDir, PRODUCT_WORKTREE_MARKER_FILE);
  const payload = ownership === 'user' ? 'user\n' : `ephemeral:${ownership}\n`;
  try {
    const folder = openFolder(adminDir);
    try {
      const fd = folder.open(PRODUCT_WORKTREE_MARKER_FILE, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try {
        writeAllSync(fd, Buffer.from(payload));
      } finally {
        closeSync(fd);
      }
    } finally {
      folder.close();
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        const st = lstatSync(markerPath);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= 32) {
          return parseProductWorktreeMarker(readFileSync(markerPath, 'utf8')) !== null;
        }
      } catch {
        return false;
      }
    }
    return false;
  }
}

/** Return the GoodVibes worktree ownership kind (`user` vs ephemeral `subagent`/`contract`/`handoff`), or `null` if unmarked. */
export function getProductWorktreeOwnership(
  worktreePath: string,
  expectedCommonGitDir?: string,
  branchName?: string,
): ManagedWorktreeKind | null {
  const adminDir = worktreeAdminDir(worktreePath, expectedCommonGitDir);
  if (!adminDir) return null;
  try {
    const markerPath = join(adminDir, PRODUCT_WORKTREE_MARKER_FILE);
    const st = lstatSync(markerPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 32) {
      return null;
    }
    return parseProductWorktreeMarker(readFileSync(markerPath, 'utf8'), branchName);
  } catch {
    return null;
  }
}

/** True when `worktreePath` carries GoodVibes's durable worktree ownership marker. */
export function isMarkedProductWorktree(worktreePath: string, expectedCommonGitDir?: string): boolean {
  return getProductWorktreeOwnership(worktreePath, expectedCommonGitDir) !== null;
}

export interface GitExecOptions extends VcsContainmentOptions {
  readonly env?: Record<string, string | undefined> | undefined;
  readonly maxOutputBytes?: number | undefined;
  /** Gets what Git writes, as it comes. Then `stdout` stays empty, and there is no limit to it. See `listGit`. */
  readonly onOutput?: ((piece: Uint8Array) => void) | undefined;
  /** What Git reads, for commands with `--stdin`. */
  readonly input?: Uint8Array | undefined;
  /** Folders that Git writes to besides the project, such as one from `makeWorkFolder`. */
  readonly extraRwBinds?: readonly string[] | undefined;
  /** What Git reads besides the project. */
  readonly extraRoBinds?: readonly string[] | undefined;
  /** The worktree whose files Git reads or writes, when it is another one than the one Git is started in. */
  readonly filesWorktree?: string | undefined;
  /** Store and put back files as they are, without the repository's own filters. */
  readonly exactFiles?: boolean | undefined;
  /** Also files that commands can't read. For what the user does with a file of that kind. */
  readonly takesClosed?: boolean | undefined;
  /** The submodules that Git can go into, where that depends on more than its arguments. Without it, it's all where they allow any. */
  readonly submodules?: readonly string[] | undefined;
  /** Where other repositories store their commits and files, when Git is to find those as well. */
  readonly objects?: readonly string[] | undefined;
  /** Git can reach other computers by HTTPS. */
  readonly allowHttps?: boolean | undefined;
  /** With `allowHttps`, also without encryption. For the person's own network. */
  readonly allowHttp?: boolean | undefined;
  /** It can reach those over SSH that `signInTo` names. Without either of the two it can reach none. */
  readonly allowSsh?: boolean | undefined;
  /** The addresses that Git goes to. It may sign in there as the person, in a folder that they trust. */
  readonly signInTo?: readonly string[] | undefined;
  /** The hooks to run around a commit of the user. */
  readonly hookRun?: CommitHookRun | undefined;
  /** Told once Git runs. */
  readonly onStart?: ((pid: number) => void) | undefined;
}

export function pickContainment(opts?: VcsContainmentOptions): VcsContainmentOptions {
  if (!opts) return {};
  return {
    ...(opts.requireOsContainment !== undefined ? { requireOsContainment: opts.requireOsContainment } : {}),
    ...(opts.useBubblewrap !== undefined ? { useBubblewrap: opts.useBubblewrap } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

function isPathEqualOrInside(candidate: string, ancestor: string): boolean {
  const candNorm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  const ancNorm = ancestor.length > 1 ? ancestor.replace(/\/+$/, '') : ancestor;
  if (candNorm === ancNorm) return true;
  const rel = relative(ancNorm, candNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

export async function execHardenedGit(cwd: string, args: readonly string[], options?: GitExecOptions): Promise<GitExecResult> {
  const safeCwd = isInWorkFolder(cwd) ? cwd : assertSafeWorkspaceDir(cwd, 'git working directory');
  return runGitAlsoOutsideSparse(args, () => discoverRepoLayout(safeCwd).gitDir, (these) => runGit(safeCwd, these, options));
}
const git = execHardenedGit;

/** Where `cwd` lies in its repository, the way Git writes it: "" at the top, otherwise "a/b/". */
export async function folderInRepository(cwd: string, containment?: VcsContainmentOptions): Promise<string> {
  const { worktreeRoot } = discoverRepoLayout(cwd);
  if (worktreeRoot !== undefined) {
    const folder = relative(worktreeRoot, assertSafeWorkspaceDir(cwd, 'git working directory'));
    return folder && `${folder}/`;
  }
  const res = await git(cwd, ['rev-parse', '--show-prefix'], pickContainment(containment));
  if (!res.ok || res.truncated) {
    throw new Error(`git could not find the repository of this folder: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout.replace(/\r?\n$/, '');
}

/** The state of the files in `cwd`, with paths from there. Changes elsewhere in the repository are not part of it. */
export async function getGitStatus(cwd: string, containment?: VcsContainmentOptions): Promise<GitStatusSummary> {
  const c = pickContainment(containment);
  const readStatus = (...extra: string[]): Promise<string[]> =>
    // Git can be set to leave new files out. They are changes all the same.
    listAllGit(cwd, ['status', '--ignore-submodules=all', '--untracked-files=normal', '--porcelain', '-z', ...extra, '--', '.'], c)
      .catch((err: unknown) => { throw new Error(`git status failed: ${err instanceof Error ? err.message : String(err)}`); });
  // Without them the files are still told, and why the numbers are missing.
  const countAll = async (): Promise<{ readonly counts: ReadonlyMap<string, LineCount>; readonly countError?: string }> => {
    const counting = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--numstat', '-z'];
    const counts = new Map<string, LineCount>();
    try {
      const [{ result }] = await whenAllEnded([
        compareReadable(cwd, c, (options) => countLines(cwd, counting, options)),
        countLines(cwd, [...counting, '--cached'], c, counts),
      ]);
      for (const [name, { added, removed }] of result) {
        const staged = counts.get(name);
        counts.set(name, { added: added + (staged?.added ?? 0), removed: removed + (staged?.removed ?? 0) });
      }
      return { counts };
    } catch (err) {
      return { counts: new Map(), countError: err instanceof Error ? err.message : String(err) };
    }
  };
  const [branch, headSha, listed, folderText, { counts, countError }] = await Promise.all([
    readBranch(cwd, c),
    readHeadCommit(cwd, c),
    readStatus(),
    folderInRepository(cwd, c),
    countAll(),
  ]);
  const folder = textName(folderText);
  // When all of the folder is new, Git names the folder itself or one above it: list what is in it instead.
  const entries = folder && listed.some((entry) => entry.startsWith('?? ') && folder.startsWith(entry.slice(3)))
    ? await readStatus('--untracked-files=all')
    : listed;

  const hasStandIns = missingClosedNamesIn(discoverRepoLayout(cwd).worktreeRoot ?? cwd, c).length > 0;

  const files: GitFileStatus[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  const pace = new Pace();
  for (let i = 0; i < entries.length; i += 1) {
    if (pace.isDue()) await pace.rest();
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    const indexStatus = entry[0]!;
    const worktreeStatus = entry[1]!;
    const name = entry.slice(3 + folder.length);
    if (indexStatus === '?' && ((hasStandIns && !look(placeOf(cwd, name))) || removeIfUnfinished(join(cwd, nameText(name)), true))) continue;
    let oldPath: string | undefined;
    if (/[RC]/.test(indexStatus + worktreeStatus)) {
      i += 1;
      oldPath = nameText((entries[i] ?? '').slice(folder.length));
    }
    const { added: additions, removed: deletions } = counts.get(name) ?? { added: 0, removed: 0 };
    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({ path: nameText(name), ...(oldPath ? { oldPath } : {}), indexStatus, worktreeStatus, additions, deletions });
  }
  return {
    branch: branch ?? (headSha !== undefined ? 'HEAD' : 'detached'),
    headSha: headSha ?? '',
    dirty: files.length > 0,
    files,
    totalAdditions,
    totalDeletions,
    ...(countError !== undefined ? { countError } : {}),
  };
}

/**
 * Resolve the enclosing git repository root (`--show-toplevel`) for `dir`, or `null` if `dir`
 * is not inside a valid, safe git working tree.
 */
export async function resolveGitRepoRoot(
  dir: string,
  containment?: VcsContainmentOptions,
): Promise<string | null> {
  return findGitRepoRoot(dir, containment).catch(() => null);
}

/** The same, but a folder that lies in a repository that can't be used is an error that says why. */
export async function findGitRepoRoot(
  dir: string,
  containment?: VcsContainmentOptions,
): Promise<string | null> {
  if (!dir.trim() || !existsSync(dir) || !discoverRepoLayout(dir).worktreeRoot) return null;
  const safeDir = assertSafeWorkspaceDir(dir, 'git working directory');
  const res = await git(safeDir, ['rev-parse', '--show-toplevel'], {
    ...pickContainment(containment),
    maxOutputBytes: 64 * 1024,
  });
  if (!res.ok) throw new Error(res.stderr.trim() || 'Git could not open the repository');
  const rawTop = res.stdout.trim();
  return rawTop ? assertSafeWorkspaceDir(rawTop, 'git repository root') : null;
}

/**
 * The files that would be gone with a worktree. New ones count also when the user's Git is set to leave them out of
 * `git status`. A submodule is in it when it is at another commit; what is only in the submodule itself is not.
 */
const UNSAVED_FILES = ['-c', 'status.showUntrackedFiles=normal', 'status', '--ignore-submodules=dirty'] as const;

/** What keeps a worktree from being cleaned up, as part of a sentence: "it has …". */
export function describeUnsavedWork(report: WorktreeSafetyReport): string {
  if (report.error) return `unable to verify worktree is clean (${report.error})`;
  const parts = [
    ...(report.dirtyFilesCount > 0 ? [`${report.dirtyFilesCount} uncommitted ${report.dirtyFilesCount === 1 ? 'file' : 'files'}`] : []),
    ...(report.unmergedCommitsCount > 0 ? [`${report.unmergedCommitsCount} unmerged ${report.unmergedCommitsCount === 1 ? 'commit' : 'commits'}`] : []),
    ...(report.submodules ?? []).map(describeSubmoduleWork),
  ];
  return parts.join(' and ') || 'unmerged work detected';
}

/**
 * Inspect a worktree for uncommitted/untracked changes, unmerged commits on its branch/HEAD and work that is only in
 * its submodules. Fails closed (`safeToDelete: false`) whenever git state cannot be verified cleanly.
 */
export async function inspectWorktreeSafety(
  repoRoot: string,
  worktreePath: string,
  branchName?: string,
  containment?: VcsContainmentOptions,
): Promise<WorktreeSafetyReport> {
  const c = pickContainment(containment);
  const resolvedRepoRoot = (await resolveGitRepoRoot(repoRoot, c)) ?? repoRoot;
  let safeRepoRoot: string;
  try {
    safeRepoRoot = assertSafeWorkspaceDir(resolvedRepoRoot, 'repoRoot');
  } catch (err) {
    return {
      worktreePath,
      ...(branchName ? { branchName } : {}),
      exists: existsSync(worktreePath),
      dirty: true,
      dirtyFilesCount: 0,
      unmergedCommitsCount: 0,
      hasUnmergedWork: true,
      safeToDelete: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const wtExists = existsSync(worktreePath);
  let safeWorktreePath = worktreePath;
  if (wtExists) {
    try {
      safeWorktreePath = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
    } catch (err) {
      return {
        worktreePath,
        ...(branchName ? { branchName } : {}),
        exists: true,
        dirty: true,
        dirtyFilesCount: 0,
        unmergedCommitsCount: 0,
        hasUnmergedWork: true,
        safeToDelete: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let dirtyFilesCount = 0;
  let submodules: readonly SubmoduleWork[] = [];
  let effectiveBranch = branchName?.trim() || undefined;
  let targetCommitSpec: string | undefined;
  const shared = wtExists ? await sharedWithFolder(safeWorktreePath, c) : undefined;

  if (wtExists) {
    const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));
    const [unsaved, branch, wtHeadRes, notInStatus] = await Promise.all([
      (shared === undefined
        ? listChangedFiles(safeWorktreePath, UNSAVED_FILES, c)
        : listChangedFiles(safeWorktreePath, [...UNSAVED_FILES, '--untracked-files=all'], c).then((names) => onlyInCopy(safeWorktreePath, names, shared, c))
      ).catch(asError),
      readBranch(safeWorktreePath, c),
      git(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], c),
      findWorkNotInStatus(safeWorktreePath, c).catch(asError),
    ]);
    if (unsaved instanceof Error) {
      return {
        worktreePath: safeWorktreePath,
        ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
        exists: true,
        dirty: true,
        dirtyFilesCount: 0,
        unmergedCommitsCount: 0,
        hasUnmergedWork: true,
        safeToDelete: false,
        error: `git status failed: ${unsaved.message}`,
      };
    }
    dirtyFilesCount = unsaved.length;
    effectiveBranch = branch ?? effectiveBranch;
    if (!wtHeadRes.ok || !wtHeadRes.stdout.trim()) {
      return {
        worktreePath: safeWorktreePath,
        ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
        exists: true,
        dirty: dirtyFilesCount > 0,
        dirtyFilesCount,
        unmergedCommitsCount: 0,
        hasUnmergedWork: true,
        safeToDelete: false,
        error: `Unable to resolve worktree HEAD: ${(wtHeadRes.stderr || wtHeadRes.stdout).trim() || `exit ${wtHeadRes.exitCode}`}`,
      };
    }
    if (notInStatus instanceof Error) {
      return {
        worktreePath: safeWorktreePath,
        ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
        exists: true,
        dirty: dirtyFilesCount > 0,
        dirtyFilesCount,
        unmergedCommitsCount: 0,
        hasUnmergedWork: true,
        safeToDelete: false,
        error: notInStatus.message,
      };
    }
    dirtyFilesCount += notInStatus.files.length;
    submodules = notInStatus.submodules;
    targetCommitSpec = wtHeadRes.stdout.trim();
  } else if (effectiveBranch && effectiveBranch !== 'detached') {
    let safeBranch: string;
    try {
      safeBranch = assertSafeGitRef(effectiveBranch, 'branchName');
    } catch {
      return {
        worktreePath: safeWorktreePath,
        branchName: effectiveBranch,
        exists: false,
        dirty: false,
        dirtyFilesCount: 0,
        unmergedCommitsCount: 0,
        hasUnmergedWork: false,
        safeToDelete: true,
      };
    }
    const branchHeadRes = await git(safeRepoRoot, ['rev-parse', '--verify', `refs/heads/${safeBranch}^{commit}`], c);
    if (!branchHeadRes.ok || !branchHeadRes.stdout.trim()) {
      return {
        worktreePath: safeWorktreePath,
        branchName: effectiveBranch,
        exists: false,
        dirty: false,
        dirtyFilesCount: 0,
        unmergedCommitsCount: 0,
        hasUnmergedWork: false,
        safeToDelete: true,
      };
    }
    targetCommitSpec = branchHeadRes.stdout.trim();
  } else {
    return {
      worktreePath: safeWorktreePath,
      ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
      exists: false,
      dirty: false,
      dirtyFilesCount: 0,
      unmergedCommitsCount: 0,
      hasUnmergedWork: false,
      safeToDelete: true,
    };
  }

  let unmergedCommitsCount = 0;
  const repoHeadRes = await git(safeRepoRoot, ['rev-parse', '--verify', 'HEAD'], c);
  const revListArgs = ['rev-list', '--count', targetCommitSpec, '--not'];
  let safeExcludeBranch: string | undefined;
  if (effectiveBranch && effectiveBranch !== 'detached') {
    try {
      safeExcludeBranch = assertSafeGitRef(effectiveBranch, 'branchName');
    } catch {
      safeExcludeBranch = undefined;
    }
  }
  if (safeExcludeBranch) {
    // `--exclude=<short-branch>` applies to the immediately following `--branches`
    // (`git rev-list` matches `--branches` against ref names with `refs/heads/` stripped).
    revListArgs.push(`--exclude=${safeExcludeBranch}`, '--branches', '--remotes');
  } else {
    revListArgs.push('--branches', '--remotes');
  }
  if (repoHeadRes.ok && repoHeadRes.stdout.trim()) {
    revListArgs.push(repoHeadRes.stdout.trim());
  }
  if (shared !== undefined) revListArgs.push(shared);
  const revRes = await git(safeRepoRoot, revListArgs, c);
  if (!revRes.ok) {
    return {
      worktreePath: safeWorktreePath,
      ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
      exists: wtExists,
      dirty: dirtyFilesCount > 0,
      dirtyFilesCount,
      unmergedCommitsCount: 0,
      hasUnmergedWork: true,
      safeToDelete: false,
      error: `Unable to verify unmerged commits: ${(revRes.stderr || revRes.stdout).trim() || `exit ${revRes.exitCode}`}`,
    };
  }
  const parsedCount = Number.parseInt(revRes.stdout.trim(), 10);
  if (!Number.isFinite(parsedCount) || parsedCount < 0) {
    return {
      worktreePath: safeWorktreePath,
      ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
      exists: wtExists,
      dirty: dirtyFilesCount > 0,
      dirtyFilesCount,
      unmergedCommitsCount: 0,
      hasUnmergedWork: true,
      safeToDelete: false,
      error: `Invalid git rev-list output: "${revRes.stdout.trim()}"`,
    };
  }
  unmergedCommitsCount = parsedCount;

  const dirty = dirtyFilesCount > 0;
  const hasUnmergedWork = dirty || unmergedCommitsCount > 0 || submodules.length > 0;
  return {
    worktreePath: safeWorktreePath,
    ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
    exists: wtExists,
    dirty,
    dirtyFilesCount,
    unmergedCommitsCount,
    ...(submodules.length > 0 ? { submodules } : {}),
    hasUnmergedWork,
    safeToDelete: !hasUnmergedWork,
  };
}

export async function listGitBranches(cwd: string, containment?: VcsContainmentOptions): Promise<{ readonly current: string; readonly branches: readonly string[] }> {
  const c = pickContainment(containment);
  const [curRes, names] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], c),
    listAllGit(cwd, ['for-each-ref', '--format=%(refname) %(refname:short)', 'refs/heads', 'refs/remotes'], c, '\n'),
  ]);
  // The main branch of a remote is only named there, and Git's short name for that is the one of the remote.
  const branches = names.filter((name) => !/^refs\/remotes\/\S+\/HEAD /.test(name)).map((name) => nameText(name.slice(name.indexOf(' ') + 1)).trim());
  return {
    current: curRes.ok ? curRes.stdout.trim() : '',
    branches: [...new Set(branches.filter(Boolean))],
  };
}

/** A branch, a tag, or a commit, or one before them such as `main~2`. */
export function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = assertSafeGitArg(ref, label);
  const name = trimmed.replace(/[~^][~^\d]*$/, '');
  if (name !== 'HEAD' && name !== '@' && !isBranchName(name)) throw new Error(`Invalid git ${label}: "${ref}"`);
  return trimmed;
}

/** The branch of the folder, if it is on one. Git's own short name for it begins with `heads/` when a tag is named the same. */
export async function readBranch(cwd: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const askGit = async (): Promise<string | undefined> => {
    const res = await git(cwd, ['symbolic-ref', '--quiet', 'HEAD'], c);
    return res.ok ? res.stdout.trim() : undefined;
  };
  const head = readHead(cwd);
  return (head ? head.branch : await askGit())?.replace(/^refs\/heads\//, '') || undefined;
}

/** The same without asking Git: undefined also where only Git can say it. */
export const branchHere = (folder: string): string | undefined => readHead(folder)?.branch?.replace(/^refs\/heads\//, '');

/** The commit that is checked out in the folder. Undefined before the first one. */
export async function readHeadCommit(cwd: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const known = readHead(cwd)?.commit;
  if (known !== undefined) return known;
  const res = await git(cwd, ['rev-parse', 'HEAD'], c);
  return res.ok ? res.stdout.trim() : undefined;
}

const DIFF_ARGS = [
  // Whatever the person has set, every line has its mark, and a name that isn't UTF-8 comes with all of its bytes.
  '-c', 'diff.suppressBlankEmpty=false', '-c', 'core.quotePath=true',
  '--literal-pathspecs', 'diff', '--relative', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
  '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/',
] as const;
const DIFF_MODE_ARGS = { head: ['HEAD'], unstaged: [], staged: ['--cached'] } as const;

export interface GitChanges {
  readonly diff: string;
  /** Every changed file with its number of lines, when `diff` was too long and ends somewhere in between. */
  readonly counts?: ReadonlyArray<ChangedPath & { readonly added: number; readonly removed: number }>;
  /** The changed files that Git can't read, so that `diff` has nothing of them. */
  readonly unreadable?: readonly string[];
}

export interface ChangedPath {
  readonly path: string;
  /** Its name before a rename, without which it would look like a new file. */
  readonly oldPath?: string | undefined;
}

function wherePaths(cwd: string, file: string | ChangedPath | undefined): string[] {
  const { path, oldPath } = typeof file === 'object' ? file : { path: file };
  if (!path) return ['--', '.'];
  return ['--', ...[path, oldPath].flatMap((name) => (name ? [assertSafeGitPathspec(resolve(cwd), name, 'filePath', true)] : []))];
}

/** What `git diff` says, as much of it as an app gets at once. `compared` is what is compared, and where. */
async function readChanges(cwd: string, compared: readonly string[], options: GitExecOptions): Promise<GitChanges> {
  const { result, unreadable } = await compareReadable(cwd, options, async (opts): Promise<GitChanges> => {
    const isEnough = new AbortController();
    const pieces: Buffer[] = [];
    let bytes = 0;
    const res = await git(cwd, [...DIFF_ARGS, ...compared], {
      ...opts,
      signal: AbortSignal.any([isEnough.signal, ...(opts.signal ? [opts.signal] : [])]),
      onOutput: (piece) => {
        if (bytes < MAX_DIFF_BYTES) pieces.push(Buffer.from(piece.subarray(0, MAX_DIFF_BYTES - bytes)));
        bytes += piece.length;
        if (bytes > MAX_DIFF_BYTES) isEnough.abort();
      },
    });
    opts.signal?.throwIfAborted();
    const diff = Buffer.concat(pieces);
    if (bytes <= MAX_DIFF_BYTES) {
      if (!res.ok) throw new Error(`git diff failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
      return { diff: diff.toString('utf8') };
    }
    const counts = await countLines(cwd, [...DIFF_ARGS, '--numstat', '-z', ...compared], opts);
    return {
      diff: diff.subarray(0, diff.lastIndexOf('\n') + 1).toString('utf8'),
      counts: [...counts].map(([name, { added, removed, oldName }]) => ({
        path: nameText(name), ...(oldName !== undefined ? { oldPath: nameText(oldName) } : {}), added, removed,
      })),
    };
  });
  return unreadable.length > 0 ? { ...result, unreadable } : result;
}

/** For a list of paths that Git takes: all but this one, its name being one as `listGit` gives them. */
const without = (name: string): Buffer => Buffer.from(`:(top,exclude,literal)${name}`, 'latin1');

/**
 * The same for a submodule, as a pattern. With its name as it is, Git fails when a folder around it is ignored, as if it
 * had been told to add that folder.
 */
const withoutSubmodule = (name: string): Buffer => Buffer.from(`:(top,exclude,glob)${name.replace(/^[^]|[*?[\]\\]/g, '\\$&')}`, 'latin1');

/** What to compare with where there is no commit: a state without files. Its name is another one in a repository with SHA-256. */
const nameNoFiles = async (cwd: string, c: VcsContainmentOptions): Promise<string> =>
  (await readGit(cwd, ['hash-object', '-t', 'tree', '/dev/null'], c)).toString().trim();

/** What `git diff` compares with in a mode. */
async function comparedIn(mode: keyof typeof DIFF_MODE_ARGS, cwd: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  if (mode !== 'head' || (await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], c)).ok) return DIFF_MODE_ARGS[mode];
  return [await nameNoFiles(cwd, c)];
}

/** The changes in `cwd` as `getGitDiff` gives them, and also the contents of new files that Git was not told of. */
export async function getGitChanges(
  cwd: string,
  mode: 'head' | 'unstaged' | 'staged',
  file?: string | ChangedPath,
  containment?: VcsContainmentOptions,
): Promise<GitChanges> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const c = pickContainment(containment);
  const where = wherePaths(safeCwd, file);
  const against = await comparedIn(mode, safeCwd, c);
  if (mode === 'staged') return readChanges(safeCwd, [...against, ...where], c);
  let anyNew = false;
  /** Folders with a repository of their own, which end with a slash. Git would take in the repository itself. */
  const repositories: string[] = [];
  /** The versions of files in conflict, each with its content. */
  const inConflict: [name: string, content: string][] = [];
  const list = ['--literal-pathspecs', 'ls-files', '-t', '--others', '--unmerged', '--exclude-standard', '--full-name', '-z', ...where];
  await listGit(safeCwd, list, c, (entry) => {
    const [, content, name] = /^M ([^\t]*)\t([^]*)$/.exec(entry) ?? [];
    if (content !== undefined && name !== undefined) inConflict.push([name, content]);
    else if (entry.endsWith('/')) repositories.push(entry.slice(2, -1));
    else anyNew = true;
  });
  if (!anyNew) return readChanges(safeCwd, [...against, ...where], c);
  const tmpDir = makeWorkFolder();
  try {
    const index = join(tmpDir, 'index');
    const { worktreeRoot, gitDir, commonDir } = discoverRepoLayout(safeCwd);
    if (gitDir) await copyIndex(join(gitDir, 'index'), index);
    const opts: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: index }, extraRwBinds: [tmpDir] };
    // Each file by its name would take Git minutes when there are very many. By its folder, Git goes over the files it
    // knows there as well: it leaves the entries of changed ones alone, and with `--ignore-removal` those of deleted ones.
    // But it would put an empty file in the place of all versions of one in conflict, so those are not there meanwhile.
    await addToIndex(safeCwd, inConflict.map(([name, content]) => [name, content.replace(/^\d+/, '0')]), opts);
    const files = join(tmpDir, 'new-files');
    writeFileSync(files, joinNames([
      ...where.slice(1).map((path) => Buffer.from(path === '.' ? path : `:(literal)${path}`, 'utf8')),
      ...[...repositories, ...new Set(inConflict.map(([name]) => name)), ...missingClosedNamesIn(worktreeRoot ?? safeCwd, c)].map(without),
    ]));
    if (gitDir) await markSubmodules(worktreeRoot ?? safeCwd, opts, readHashSize(gitDir, commonDir));
    const added = await git(
      safeCwd,
      ['add', '--intent-to-add', '--ignore-removal', '--ignore-errors', `--pathspec-from-file=${files}`, '--pathspec-file-nul'],
      { ...opts, submodules: [] },
    );
    await addToIndex(safeCwd, inConflict, opts);
    // Git takes no file with a name like "git~1", for example.
    const notTaken = added.ok ? [] : (await listAllGit(safeCwd, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', ...where], opts))
      .filter((name) => !name.endsWith('/')).map(nameText);
    const changes = await readChanges(safeCwd, [...against, ...where], opts);
    return notTaken.length > 0 ? { ...changes, unreadable: [...changes.unreadable ?? [], ...notTaken] } : changes;
  } finally {
    removeTreeSync(tmpDir);
  }
}

/** The changes in `cwd`, or of one file there, with paths from there. Changes elsewhere in the repository are not part of it. */
export async function getGitDiff(
  cwd: string,
  file?: string | ChangedPath,
  mode: 'head' | 'unstaged' | 'staged' = 'head',
  refs?: { readonly baseRef?: string | undefined; readonly targetRef?: string | undefined } & VcsContainmentOptions,
): Promise<GitChanges> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const compared: string[] = [];
  if (refs?.baseRef && refs?.targetRef) {
    const base = assertSafeGitRef(refs.baseRef, 'baseRef');
    const target = assertSafeGitRef(refs.targetRef, 'targetRef');
    compared.push(`${base}...${target}`);
  } else if (refs?.targetRef) {
    assertSafeGitRef(refs.targetRef, 'targetRef');
    throw new Error('git diff requires baseRef when targetRef is specified');
  } else if (refs?.baseRef) {
    compared.push(assertSafeGitRef(refs.baseRef, 'baseRef'));
  } else {
    compared.push(...DIFF_MODE_ARGS[mode]);
  }
  const c = pickContainment(refs);
  try {
    return await readChanges(safeCwd, [...compared, ...wherePaths(safeCwd, file)], c);
  } catch (err) {
    // Before the first commit there is nothing to compare with, and every file is new.
    if (mode !== 'head' || refs?.baseRef || (await git(safeCwd, ['rev-parse', '--verify', '-q', 'HEAD'], c)).ok) throw err;
    return getGitChanges(safeCwd, mode, file, c);
  }
}

export async function listWorktrees(cwd: string, containment?: VcsContainmentOptions): Promise<GitWorktreeInfo[]> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const expectedCommonGitDir = resolveRepoCommonGitDir(safeCwd);
  // Where the Git folder is not in the files' own folder, as in a submodule, Git gives the Git folder as the first worktree.
  const placeOfMain = (path: string): string => {
    if (expectedCommonGitDir === undefined || path !== expectedCommonGitDir) return path;
    const { worktreeRoot, commonDir } = discoverRepoLayout(safeCwd);
    return folderOfGitFolder(path) ?? (commonDir === undefined ? worktreeRoot : undefined) ?? path;
  };
  const entries: GitWorktreeInfo[] = [];
  let current: { path?: string; head?: string; branch?: string; locked?: boolean; lockReason?: string } = {};
  const flush = (): void => {
    if (current.path !== undefined && current.path.length > 0) {
      const isMain = entries.length === 0;
      const branch = current.branch ?? 'detached';
      const ownership =
        isMain || expectedCommonGitDir === undefined
          ? null
          : getProductWorktreeOwnership(current.path, expectedCommonGitDir, branch);
      entries.push({
        path: isMain ? placeOfMain(current.path) : current.path,
        headSha: current.head ?? '',
        branch,
        isMain,
        markedByProduct: ownership !== null,
        ...(ownership !== null ? { ownership } : {}),
        ...(current.locked ? { locked: true, ...(current.lockReason ? { lockReason: current.lockReason } : {}) } : {}),
      });
    }
    current = {};
  };
  await listGit(safeCwd, ['worktree', 'list', '--porcelain', '-z'], pickContainment(containment), (entry) => {
    const record = nameText(entry);
    if (record.length === 0) flush();
    else if (record.startsWith('worktree ')) current.path = record.slice('worktree '.length);
    else if (record.startsWith('HEAD ')) current.head = record.slice('HEAD '.length);
    else if (record.startsWith('branch ')) current.branch = record.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (record === 'locked' || record.startsWith('locked ')) {
      current.locked = true;
      current.lockReason = record.slice('locked '.length).trim();
    }
  });
  flush();
  return entries;
}

function assertSafeGitArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`Invalid git ${label}: "${value}"`);
  }
  return trimmed;
}

/**
 * Where a worktree goes when no place is named: next to the repository, also when `cwd` is a folder of it. The one of a
 * submodule goes next to the project around it, where it would be a new folder to commit.
 */
async function placeBesideRepository(cwd: string, branchName: string, containment: VcsContainmentOptions): Promise<string> {
  const top = await findGitRepoRoot(cwd, containment);
  if (!top) throw new Error(`This folder is not in a Git repository: ${cwd}`);
  let outer = top;
  for (;;) {
    const around = await resolveGitRepoRoot(dirname(outer), containment);
    if (!around || around === outer) break;
    outer = around;
  }
  const name = `${outer === top ? '' : `${basename(top)}-`}${branchName.trim().replace(/\//g, '-')}`;
  return join(dirname(outer), `wt-${name}`);
}

/** For whoever wants an agent to have a worktree of its own before then. */
export const NEEDS_FIRST_COMMIT =
  'This project needs its first commit before an agent can have a copy of it. Commit the files, then try again.';

/**
 * Whether anything is committed on the branch that is checked out. Before that, a new worktree has none of the files, and
 * what is made in it can't be merged.
 */
export async function hasFirstCommit(cwd: string, containment?: VcsContainmentOptions): Promise<boolean> {
  const { exitCode } = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], pickContainment(containment));
  // Any other number says that Git could not tell.
  return exitCode !== 1;
}

/** Whether the repository at `repoRoot` ignores a folder in it. Then none of its files are in a worktree. */
export async function isIgnoredFolder(repoRoot: string, folder: string, containment?: VcsContainmentOptions): Promise<boolean> {
  return (await git(repoRoot, ['check-ignore', '-q', '--', folder], pickContainment(containment))).ok;
}

/** What a person has to do before agents can have worktrees of the project in `cwd`; undefined when it is ready. Fails when its folder is gone. */
export async function whatWorktreesNeed(cwd: string, containment?: VcsContainmentOptions): Promise<string | undefined> {
  const hasCommit = await hasFirstCommit(cwd, containment);
  if (discoverRepoLayout(cwd).gitDir === undefined) {
    return 'This project is not in a Git repository, and an agent gets a copy of what is committed there. '
      + 'Make a repository in its folder and commit the files, then try again.';
  }
  return hasCommit ? undefined : NEEDS_FIRST_COMMIT;
}

export async function createWorktree(input: {
  readonly repoRoot: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly baseRef?: string | undefined;
  readonly ownership?: ManagedWorktreeKind | undefined;
} & VcsContainmentOptions): Promise<GitWorktreeInfo> {
  const c = pickContainment(input);
  const safeRepoRoot = assertSafeWorkspaceDir(input.repoRoot, 'repoRoot');
  const branchName = assertSafeGitRef(input.branchName, 'branchName');
  const target = assertSafeWorkspaceDir(input.worktreePath, 'worktreePath');
  if (target === safeRepoRoot) {
    throw new Error('worktreePath cannot be the same directory as repoRoot');
  }
  if (target.startsWith('-')) throw new Error(`Invalid worktreePath: "${input.worktreePath}"`);
  const args = ['worktree', 'add', '-b', branchName, '--', target];
  if (input.baseRef) args.push(assertSafeGitRef(input.baseRef, 'baseRef'));
  let startsIn = safeRepoRoot;
  if (isV4GoodVibesWorktreePath(safeRepoRoot)) {
    // In the sandbox a worktree in the folder of GoodVibes is only open to a program that starts in it, and this one starts in the new one.
    const main = (await listWorktrees(safeRepoRoot, c)).find(({ isMain }) => isMain)?.path;
    const head = input.baseRef ? undefined : await git(safeRepoRoot, ['rev-parse', '--verify', 'HEAD'], c);
    if (main !== undefined && existsSync(main) && head?.ok !== false) {
      startsIn = main;
      if (head) args.push(head.stdout.trim());
    }
  }
  // The folder is there before Git runs, so that the sandbox (for Git as a whole, or for the filters of the
  // repository) can be opened for this folder alone and not for the one around it.
  const around = openOrMakeFolder(dirname(target));
  const createdEmptyTarget = !around.has(basename(target));
  try {
    if (createdEmptyTarget) around.folder(basename(target), 'make').close();
  } finally {
    around.close();
  }
  const branchRef = `refs/heads/${branchName}`;
  const branchWasThere = (await git(safeRepoRoot, ['rev-parse', '--verify', '--quiet', branchRef], c)).ok;
  try {
    const res = await git(startsIn, args, { ...c, filesWorktree: target });
    if (!res.ok) throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
  } catch (err) {
    if (createdEmptyTarget) await removeInPlace(target).catch(() => {});
    // Git makes the branch before the files, and it would be in the way of the next try.
    if (!branchWasThere) await git(safeRepoRoot, ['update-ref', '-d', branchRef], c);
    throw err;
  }
  const expectedCommonGitDir = resolveRepoCommonGitDir(safeRepoRoot);
  const effectiveOwnership = input.ownership ?? inferDefaultWorktreeOwnership(branchName);
  const markedByProduct = expectedCommonGitDir !== undefined
    ? markProductWorktree(target, expectedCommonGitDir, effectiveOwnership)
    : false;
  const head = await git(target, ['rev-parse', 'HEAD'], c);
  return {
    path: target,
    branch: branchName,
    headSha: head.stdout.trim(),
    isMain: false,
    markedByProduct,
    ...(markedByProduct ? { ownership: effectiveOwnership } : {}),
  };
}

const NO_SUCH_WORKTREE = (path: string): string => `There is no worktree of this repository at ${path}`;
const OPEN_HERE = (path: string): string => `The folder that is open here is in the worktree ${path}. Remove it from another folder of the project`;

/** The linked worktree at `target` of the repository, together with the other ones. `target` is a checked path. */
async function findLinkedWorktree(repoRoot: string, target: string, c: VcsContainmentOptions): Promise<LinkedWorktree | undefined> {
  const all = await listWorktrees(repoRoot, c);
  const worktree = all.find((wt) => {
    try {
      return !wt.isMain && assertSafeWorkspaceDir(wt.path, 'worktreePath') === target;
    } catch {
      return false;
    }
  });
  if (!worktree) return undefined;
  const isItsOwn = worktreeAdminDir(target, resolveRepoCommonGitDir(repoRoot)) !== null;
  return { worktree, folder: isItsOwn ? 'own' : isThere(target) ? 'foreign' : 'gone', others: all.filter((wt) => wt !== worktree) };
}

/**
 * What the removal of a linked worktree takes away, for the question before it. `branchGoesToo` is for a worktree that
 * GoodVibes made with a branch of its own.
 */
export async function inspectWorktreeRemoval(
  repoRoot: string,
  worktreePath: string,
  options?: VcsContainmentOptions & { readonly branchGoesToo?: boolean | undefined },
): Promise<WorktreeLoss> {
  const c = pickContainment(options);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const target = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
  const found = await findLinkedWorktree(safeRepoRoot, target, c);
  if (!found) throw new Error(NO_SUCH_WORKTREE(target));
  if (isPathEqualOrInside(safeRepoRoot, target)) throw new Error(OPEN_HERE(target));
  return inspectWorktreeLoss(safeRepoRoot, found, { ...c, branchGoesToo: options?.branchGoesToo });
}

/** Removes the worktree that a person was shown with `inspectWorktreeRemoval`, unless something else would be lost by now. */
async function removeConfirmedWorktree(repoRoot: string, worktreePath: string, state: string, c: VcsContainmentOptions): Promise<void> {
  const loss = await inspectWorktreeRemoval(repoRoot, worktreePath, c);
  if (loss.state !== state) throw new Error('The worktree has changed since you were asked. Nothing was removed. Look at what is in it now.');
  await removeWorktree(repoRoot, worktreePath, true, { ...c, evenLocked: true });
}

/**
 * Removes a linked worktree. Without `force` only when nothing is lost with it. `evenLocked` is for a person who was
 * told that it is locked.
 */
export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  force = false,
  options?: VcsContainmentOptions & { readonly evenLocked?: boolean | undefined },
): Promise<void> {
  const c = pickContainment(options);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const target = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
  if (isPathEqualOrInside(safeRepoRoot, target)) throw new Error(OPEN_HERE(target));
  const found = await findLinkedWorktree(safeRepoRoot, target, c);
  if (!found) throw new Error(NO_SUCH_WORKTREE(target));
  if (!force) {
    const { lost } = await inspectWorktreeLoss(safeRepoRoot, found, c);
    if (lost.length > 0) throw new Error(`The worktree ${target} was not removed, because this is only there: ${lost.join('; ')}`);
  }
  if (found.worktree.locked && !options?.evenLocked) {
    throw new Error(`The worktree ${target} was not removed, because it is locked${found.worktree.lockReason ? `: ${found.worktree.lockReason}` : ''}`);
  }
  // In the sandbox Git can't delete the folder without write access to the one around it, so that happens here. Nor does it
  // remove a worktree when something else is in its place by now.
  const adminDir = worktreeAdminDirInCommonDir(target, resolveRepoCommonGitDir(safeRepoRoot));
  if (adminDir === null) throw new Error(`The worktree ${target} was not removed, because what Git keeps about it was not found`);
  if (found.folder === 'own') await removeInPlace(target);
  // `git worktree prune` would also take every other worktree whose folder is away at the moment, on a disk that is not there.
  await removeInPlace(adminDir);
  await git(safeRepoRoot, ['update-ref', '-d', copyRef(adminDir)], c);
}

/**
 * The changes of a worktree since its branch left that of `repoRoot`, and the names of its new files. The summary and
 * the diff have a size that can be stored and judged. Both say what is not in them; `changedFiles` has every file.
 */
export async function diffWorktree(
  repoRoot: string,
  worktreePath: string,
  opts?: WorktreeDiffOptions,
): Promise<WorktreeDiffResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const safeWorktreePath = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
  const maxDiffBytes = opts?.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  if (!Number.isInteger(maxDiffBytes) || maxDiffBytes <= 0) {
    throw new Error(`Invalid maxDiffBytes: ${String(maxDiffBytes)}`);
  }

  const [repoHeadRes, wtHeadRes] = await Promise.all([
    git(safeRepoRoot, ['rev-parse', '--verify', 'HEAD'], c),
    git(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], c),
  ]);

  let baseRef = '';
  if (repoHeadRes.ok && wtHeadRes.ok) {
    const shared = await git(safeWorktreePath, ['merge-base', repoHeadRes.stdout.trim(), wtHeadRes.stdout.trim()], c);
    // When there is none, Git ends with 1 and says nothing. The sandbox ends with 1 as well when it fails.
    const problem = shared.ok ? '' : shared.stderr.trim();
    if (problem || shared.exitCode > 1) throw new Error(problem || `git ended with ${shared.exitCode}`);
    baseRef = shared.stdout.trim();
  }
  // Without a commit that both have, everything in the worktree is new.
  baseRef ||= await nameNoFiles(safeWorktreePath, c);

  // Of a submodule, the diff shows that it is at another commit. That is all a merge takes along.
  const diff = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short'];
  const [stat, changes, tracked, untracked] = await Promise.all([
    // The last line counts all of them, also those that are not listed.
    readGit(safeWorktreePath, [...diff, '--stat', `--stat-count=${FILES_IN_SUMMARY}`, baseRef], c),
    readDiffWithin(safeWorktreePath, [...diff, '--src-prefix=a/', '--dst-prefix=b/', baseRef], c, maxDiffBytes),
    listAllGit(safeWorktreePath, [...diff, '--name-only', '-z', baseRef], c),
    listAllGit(safeWorktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], c),
  ]);

  const untrackedFiles = untracked.map(nameText);
  const listUntracked = (mark: string, count: number): string => untrackedFiles.length === 0 ? '' : [
    `${mark}Untracked files (${untrackedFiles.length}):`,
    ...untrackedFiles.slice(0, count).map((file) => `${mark}  ${file}`),
    ...(untrackedFiles.length > count ? [`${mark}  … and ${(untrackedFiles.length - count).toLocaleString('en-US')} more`] : []),
  ].join('\n');

  const free = maxDiffBytes - Buffer.byteLength(changes.text);
  const untrackedInDiff = [FILES_IN_SUMMARY, 10, 0].map((count) => listUntracked('# ', count))
    .find((text) => Buffer.byteLength(text) < free) ?? '';
  return {
    diffStat: [stat.toString('utf8').trimEnd(), listUntracked('', FILES_IN_SUMMARY)].filter(Boolean).join('\n'),
    unifiedDiff: untrackedInDiff ? `${changes.text}${untrackedInDiff}\n` : changes.text,
    changedFiles: [...new Set([...tracked.map(nameText), ...untrackedFiles])],
    truncated: changes.isCut,
  };
}

/**
 * Remove a GoodVibes-managed worktree after verifying the durable `goodvibes-created`
 * ownership marker so user-owned directories are never removed accidentally.
 * Optionally deletes the worktree's managed branch after removal.
 */
export async function removeManagedWorktree(
  repoRoot: string,
  worktreePath: string,
  opts?: RemoveManagedWorktreeOptions,
): Promise<RemoveManagedWorktreeResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const safeWorktreePath = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
  if (isPathEqualOrInside(safeRepoRoot, safeWorktreePath)) throw new Error(OPEN_HERE(safeWorktreePath));
  const expectedCommonGitDir = resolveRepoCommonGitDir(safeRepoRoot);
  if (expectedCommonGitDir === undefined || !isMarkedProductWorktree(safeWorktreePath, expectedCommonGitDir)) {
    throw new Error(
      `GoodVibes did not make the worktree "${safeWorktreePath}", so it is only removed when you confirm it in the list of worktrees`,
    );
  }

  const matched = (await findLinkedWorktree(safeRepoRoot, safeWorktreePath, c))?.worktree;
  if (!matched) throw new Error(NO_SUCH_WORKTREE(safeWorktreePath));

  let branchToDelete: string | undefined;
  if (opts?.deleteBranch) {
    if (opts.branchName !== undefined) {
      const requestedBranch = assertSafeGitRef(opts.branchName, 'branchName');
      if (!matched.branch || matched.branch === 'detached' || requestedBranch !== matched.branch) {
        throw new Error(
          `Refused to delete branch "${requestedBranch}": worktree "${safeWorktreePath}" is checked out on "${matched.branch || 'detached'}"`,
        );
      }
      branchToDelete = requestedBranch;
    } else if (matched.branch && matched.branch !== 'detached') {
      branchToDelete = assertSafeGitRef(matched.branch, 'branchName');
    }
  }

  await removeWorktree(safeRepoRoot, safeWorktreePath, opts?.force ?? false, c);

  if (opts?.deleteBranch && branchToDelete) {
    const branchDeleteFlag = (opts.force || opts.forceDeleteBranch) ? '-D' : '-d';
    const delRes = await git(safeRepoRoot, ['branch', branchDeleteFlag, branchToDelete], c);
    if (!delRes.ok) {
      throw new Error(
        `Removed worktree "${safeWorktreePath}", but failed to delete branch "${branchToDelete}": ${delRes.stderr.trim() || delRes.stdout.trim()}`,
      );
    }
    return { removedWorktreePath: safeWorktreePath, deletedBranch: branchToDelete };
  }

  return { removedWorktreePath: safeWorktreePath };
}

function normalizeWorktreePathForComparison(rawPath: string): string {
  try {
    return assertSafeWorkspaceDir(rawPath, 'worktreePath');
  } catch {
    return resolve(rawPath);
  }
}

const WORKTREE_ACTIVITY_SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'dist-types', 'target']);

/** Whether anything in a worktree has changed after `sinceMs`, however many files it has. */
async function hasWorktreeChangedSince(worktreePath: string, sinceMs: number, expectedCommonGitDir?: string): Promise<boolean> {
  const adminDir = worktreeAdminDir(worktreePath, expectedCommonGitDir);
  const inGit = adminDir === null ? [] : ['', PRODUCT_WORKTREE_MARKER_FILE, 'index', 'HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'logs/HEAD'];
  if (inGit.some((name) => (look(join(adminDir!, name))?.mtimeMs ?? 0) > sinceMs)) return true;
  const pace = new Pace();
  const paths = [worktreePath];
  for (let path = paths.pop(); path !== undefined; path = paths.pop()) {
    if (pace.isDue()) await pace.rest();
    const found = look(path);
    if (!found) continue;
    if (found.mtimeMs > sinceMs) return true;
    if (!found.isDirectory()) continue;
    try {
      for (const name of readdirSync(path)) if (!WORKTREE_ACTIVITY_SKIP_DIRS.has(name)) paths.push(join(path, name));
    } catch {
      // What can't be opened did not change
    }
  }
  return false;
}

/**
 * Scan linked worktrees of `repoRoot` and remove orphaned GoodVibes-managed worktrees:
 * - Strictly verifies the durable `goodvibes-created` marker so user worktrees are NEVER touched.
 * - Spares any worktree present in `activeWorktreePaths` or younger than `minAgeMs` (default 5 min; 0 for immediate cleanup).
 * - Optionally deletes managed branches matching `gv/subagent-*`, `gv/contract-*`, or `gv/handoff-*` when `deleteBranches` is true.
 */
export async function pruneOrphanManagedWorktrees(
  repoRoot: string,
  activeWorktreePaths: ReadonlySet<string>,
  opts?: PruneOrphanManagedWorktreesOptions,
): Promise<PruneOrphanManagedWorktreesResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const minAgeMs = opts?.minAgeMs ?? DEFAULT_ORPHAN_WORKTREE_MIN_AGE_MS;
  const nowMs = opts?.nowMs ?? Date.now();
  const deleteBranches = opts?.deleteBranches === true;

  if (!Number.isFinite(minAgeMs) || minAgeMs < 0) {
    throw new Error(`Invalid minAgeMs: ${String(minAgeMs)}`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid nowMs: ${String(nowMs)}`);
  }

  const normalizedActive = new Set<string>();
  for (const activePath of activeWorktreePaths) {
    if (activePath.trim()) {
      normalizedActive.add(normalizeWorktreePathForComparison(activePath));
    }
  }

  const expectedCommonGitDir = resolveRepoCommonGitDir(safeRepoRoot);
  const worktrees = await listWorktrees(safeRepoRoot, c);
  const removedWorktreePaths: string[] = [];
  const deletedBranches: string[] = [];
  const skippedActivePaths: string[] = [];
  const skippedUnmarkedPaths: string[] = [];
  const skippedUserWorktreePaths: string[] = [];
  const skippedDirtyPaths: string[] = [];
  const skippedTooNewPaths: string[] = [];
  const errors: Array<{ readonly worktreePath: string; readonly error: string }> = [];

  for (const wt of worktrees) {
    if (wt.isMain) continue;
    const wtPath = normalizeWorktreePathForComparison(wt.path);
    if (wtPath === safeRepoRoot) continue;

    const ownership = expectedCommonGitDir === undefined
      ? null
      : getProductWorktreeOwnership(wtPath, expectedCommonGitDir, wt.branch);
    if (ownership === null) {
      skippedUnmarkedPaths.push(wtPath);
      continue;
    }

    // NEVER auto-prune user-created worktrees (created via WebUI Add / CLI /worktrees create / git.worktree.create).
    if (ownership === 'user') {
      skippedUserWorktreePaths.push(wtPath);
      continue;
    }

    // A session of a project that is a folder of its repository works in that folder of the worktree, not at the top.
    if (wt.locked === true || [...normalizedActive].some((active) => active === wtPath || active.startsWith(`${wtPath}/`))) {
      skippedActivePaths.push(wtPath);
      continue;
    }

    if (minAgeMs > 0 && await hasWorktreeChangedSince(wtPath, nowMs - minAgeMs, expectedCommonGitDir)) {
      skippedTooNewPaths.push(wtPath);
      continue;
    }

    // Fail-closed safety guard: NEVER delete ANY worktree with uncommitted/untracked changes
    // OR unmerged commits on its branch.
    if (existsSync(wtPath)) {
      const safety = await inspectWorktreeSafety(safeRepoRoot, wtPath, wt.branch !== 'detached' ? wt.branch : undefined, c);
      if (!safety.safeToDelete) {
        skippedDirtyPaths.push(wtPath);
        continue;
      }
    }

    const canDeleteBranch = deleteBranches
      && Boolean(wt.branch)
      && wt.branch !== 'detached'
      && MANAGED_ORPHAN_BRANCH_RE.test(wt.branch);

    try {
      const res = await removeManagedWorktree(safeRepoRoot, wtPath, {
        ...c,
        force: false,
        ...(canDeleteBranch ? { deleteBranch: true, branchName: wt.branch, forceDeleteBranch: true } : {}),
      });
      removedWorktreePaths.push(res.removedWorktreePath);
      if (res.deletedBranch) {
        deletedBranches.push(res.deletedBranch);
      }
    } catch (err) {
      errors.push({
        worktreePath: wtPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (expectedCommonGitDir !== undefined) await deleteLeftCopyRefs(safeRepoRoot, expectedCommonGitDir, c);

  return {
    removedWorktreePaths,
    deletedBranches,
    skippedActivePaths,
    skippedUnmarkedPaths,
    skippedUserWorktreePaths,
    skippedDirtyPaths,
    skippedTooNewPaths,
    errors,
  };
}

function isSafeRepoRelativePath(absRoot: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return null;
  const full = resolve(absRoot, relPath);
  const relCheck = relative(absRoot, full);
  if (
    !relCheck
    || relCheck === '.'
    || relCheck === '..'
    || relCheck.startsWith('../')
    || isAbsolute(relCheck)
    || relCheck.split('/').some((seg) => isDotGitSegmentAlias(seg))
  ) {
    return null;
  }
  return relCheck;
}

/**
 * The path of a file or folder in `absRoot`. Its name can be anything Git allows, also `-x`, `:(top)` or `a\b`: commands
 * take it with `--literal-pathspecs` and after `--`, so that it is never an option or a pattern.
 */
function assertSafeGitPathspec(absRoot: string, rawPath: string, label: string, allowDot = false): string {
  if (allowDot && rawPath === '.') {
    return '.';
  }
  const relCheck = isSafeRepoRelativePath(absRoot, rawPath);
  if (relCheck === null) {
    throw new Error(`Invalid ${label}: "${rawPath}"`);
  }
  return relCheck;
}

/** Repositories inside the project that the project itself does not track, as `listGit` gives names, from the top of the repository. */
export async function listUntrackedRepositories(cwd: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  const found: string[] = [];
  await listGit(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/'], c, (name) => {
    if (name.endsWith('/')) found.push(name.replace(/\/+$/, ''));
  });
  return found;
}

/** Says what Git could not take in of what was asked for, if there is any. It is an error when that is all of it. */
export async function stageFiles(
  cwd: string,
  paths: readonly string[],
  containment?: VcsContainmentOptions,
  { isForCommit = false }: { /** All of the folder is staged to be committed at once. */ readonly isForCommit?: boolean | undefined } = {},
): Promise<string | undefined> {
  if (paths.length === 0) throw new Error('stageFiles requires at least one path');
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const safePaths = paths.map((p) => assertSafeGitPathspec(absRoot, p, 'git path', true));
  const c = pickContainment(containment);
  return inTurn(safeCwd, async () => {
    if (isForCommit) await assertNoConflictMarks(safeCwd, c);
    return stagePaths(safeCwd, absRoot, safePaths, c);
  }, c.signal);
}

async function stagePaths(safeCwd: string, absRoot: string, safePaths: readonly string[], c: VcsContainmentOptions): Promise<string | undefined> {
  const names = await findNameBytes(safeCwd, safePaths, c);
  const { open, closed } = await findClosedFiles(safeCwd, names, c);
  const notes: string[] = [];
  if (open.names.length > 0) {
    const hasFolder = open.names.some((name) => look(Buffer.concat([Buffer.from(`${safeCwd}/`), name]))?.isDirectory());
    // Git goes only into submodules that are among what it is given.
    const { unmoved, others } = hasFolder ? await findUnmoved(safeCwd) : { unmoved: [], others: [] };
    const leftOut = [...unmoved.map(withoutSubmodule), ...open.without.map(without)];
    const add = (some: readonly Buffer[], excluded: readonly Buffer[]): Promise<GitExecResult> => (excluded.length === 0
      ? onNames(some, c, (where, opts) => git(safeCwd, ['--literal-pathspecs', 'add', ...where], { ...opts, submodules: others }))
      : git(safeCwd, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          ...c,
          submodules: others,
          input: joinNames([...some.map((name) => (name.toString() === '.' ? name : Buffer.concat([Buffer.from(':(literal)'), name]))), ...excluded]),
        }));
    let res: GitExecResult | undefined = await add(open.names, leftOut);
    const top = discoverRepoLayout(safeCwd).worktreeRoot ?? absRoot;
    const asked = namesFromTop(top, safeCwd, open.names);
    const unborn = res.exitCode !== 128 ? [] : (await findWithoutCommit(safeCwd, c))
      .filter((name) => asked.has('') || [...asked.keys()].some((one) => isAtOrIn(name, [one]) || isAtOrIn(one, [name])));
    if (unborn.length > 0) {
      notes.push(describeWithoutCommit(namesFrom(safeCwd, unborn)));
      const rest = [...asked].flatMap(([name, bytes]) => (isAtOrIn(name, unborn) ? [] : [bytes]));
      res = rest.length === 0 ? undefined : await add(rest, [...leftOut, ...unborn.map(without)]);
    }
    if (res?.ok === false) throw failedGit(safeCwd, 'git add', res);
    const passedOver = await findPassedOver(top, [...asked.keys()].filter((name) => !isAtOrIn(name, unborn)), c);
    if (passedOver.length > 0) notes.push(describePassedOver(namesFrom(safeCwd, passedOver)));
    if (closed.length === 0 && [...asked.keys()].every((name) => isAtOrIn(name, [...unborn, ...passedOver]))) throw new Error(notes.join(' '));
  }
  if (closed.length > 0) {
    const input = joinNames(closed.map((name) => Buffer.from(`:(top,literal)${name}`, 'latin1')));
    const res = await git(safeCwd, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { ...c, submodules: [], takesClosed: true, input });
    if (!res.ok) throw failedGit(safeCwd, 'git add', res);
  }
  return notes.length > 0 ? notes.join(' ') : undefined;
}

/** Names in `cwd` with those they have from the top of the repository, as `listGit` gives them. */
function namesFromTop(top: string, cwd: string, names: readonly Buffer[]): ReadonlyMap<string, Buffer> {
  const below = textName(relative(top, cwd));
  return new Map(names.map((name) => [name.toString() === '.' ? below : join(below, name.toString('latin1')), name]));
}

interface FilesToStage {
  /** What Git adds as an agent's command would, and the places in there that it leaves out. */
  readonly open: { readonly names: readonly Buffer[]; readonly without: readonly string[] };
  /** Files that commands can't read, from the top of the repository. */
  readonly closed: readonly string[];
}

/** Files that commands can't read are staged as well when the user says so. They are only looked for when there are any. */
async function findClosedFiles(cwd: string, names: readonly Buffer[], c: VcsContainmentOptions): Promise<FilesToStage> {
  const { worktreeRoot } = discoverRepoLayout(cwd);
  const places = worktreeRoot === undefined ? [] : closedNamesIn(worktreeRoot);
  const missing = worktreeRoot === undefined ? [] : missingClosedNamesIn(worktreeRoot, c);
  if (worktreeRoot === undefined || places.length + missing.length === 0) return { open: { names, without: [] }, closed: [] };
  const asked = namesFromTop(worktreeRoot, cwd, names);
  const inClosed = [...asked.keys()].filter((name) => isAtOrIn(name, places));
  const inAsked = places.filter((place) => asked.has('') || isAtOrIn(place, [...asked.keys()]));
  const open = { names: [...asked].flatMap(([name, bytes]) => (inClosed.includes(name) ? [] : [bytes])), without: inAsked };
  if (isGitContained(c)) {
    if (open.names.length > 0) return { open: { names: open.names, without: [...inAsked, ...missing] }, closed: [] };
    throw new Error(`${inClosed.map((name) => `"${nameText(name)}"`).join(', ')} can't be staged: Git runs only in the sandbox here, and such files are closed in there.`);
  }
  const wanted = [...inClosed, ...inAsked];
  const around = places.filter((place) => wanted.some((name) => isAtOrIn(name, [place])));
  if (around.length === 0) return { open, closed: [] };
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--full-name', '--', ...around.map((place) => `:(top,literal)${nameText(place)}`)];
  const found = (await listAllGit(cwd, args, c)).filter((name) => isAtOrIn(name, wanted));
  // Git says itself what is wrong with the others, such as that they are ignored.
  const others = inClosed.filter((name) => !found.some((one) => isAtOrIn(one, [name])));
  return { open, closed: [...new Set([...found, ...others])] };
}

export async function unstageFiles(cwd: string, paths: readonly string[], containment?: VcsContainmentOptions): Promise<void> {
  if (paths.length === 0) throw new Error('unstageFiles requires at least one path');
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const safePaths = paths.map((p) => assertSafeGitPathspec(absRoot, p, 'git path', true));
  const c = pickContainment(containment);
  await inTurn(safeCwd, async () => unstageNames(safeCwd, await findNameBytes(safeCwd, safePaths, c), c), c.signal);
}

async function unstageNames(cwd: string, names: readonly Buffer[], c: VcsContainmentOptions): Promise<void> {
  const res = await onNames(names, c, (where, opts) => git(cwd, ['--literal-pathspecs', 'reset', ...where], opts));
  if (!res.ok) throw failedGit(cwd, 'git reset', res);
}

/**
 * Whether something outside `folder` is staged that a commit made in `folder` has to leave out.
 * A merge, cherry-pick or revert under way can only be committed as a whole.
 */
async function isMoreStagedThanFolder(cwd: string, folder: string, c: VcsContainmentOptions): Promise<boolean> {
  if (!folder) return false;
  const outside = await git(cwd, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--', ':(top)', `:(top,exclude,literal)${folder.slice(0, -1)}`], c);
  if (outside.exitCode !== 1) return false;
  for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    if ((await git(cwd, ['rev-parse', '--verify', '--quiet', ref], c)).ok) return false;
  }
  return true;
}

/** Fill the temporary index at `indexOpts` with the last commit, and with what is staged in `folder` in place of that folder. */
async function readStagedFolder(cwd: string, folder: string, c: VcsContainmentOptions, indexOpts: GitExecOptions): Promise<void> {
  const must = async (args: readonly string[], opts: GitExecOptions): Promise<string> => {
    const res = await git(cwd, args, opts);
    if (!res.ok) throw await failedCommit(cwd, res, c);
    return res.stdout.trim();
  };
  if ((await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) {
    await must(['read-tree', 'HEAD'], indexOpts);
    await must(['rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--', '.'], indexOpts);
  }
  if (await must(['ls-files', '--cached', '-z', '--', '.'], c)) {
    const tree = await must(['write-tree', `--prefix=${folder}`], c);
    await must(['read-tree', `--prefix=${folder}`, tree], indexOpts);
  }
  await keepLeftOutFiles(cwd, c, indexOpts, false);
}

type CommitStagedOptions = VcsContainmentOptions & {
  readonly hookRun?: CommitHookRun | undefined;
  /** The date of the commit, as Git takes it. */
  readonly date?: string | undefined;
  /** Told once Git runs. `meant` is the tree that is committed when only a part of what is staged is. */
  readonly onStart?: ((pid: number, meant: string | undefined) => void) | undefined;
  /** Ends the waiting for other work at the index. A commit that has begun goes on. */
  readonly waits?: AbortSignal | undefined;
  /** Called right before Git starts. When it throws, nothing is committed. */
  readonly onBegin?: (() => void) | undefined;
  /** Ends the waiting for other work at the index after the commit. */
  readonly ending?: AbortSignal | undefined;
};

/** `leftTree` is the tree that `unstageHookChanges` still has to be called with, when `ending` came before that. */
type StagedCommit = { readonly sha: string; readonly summary: string; readonly leftTree?: string };

/** Commit what is staged in `cwd`. What is staged elsewhere in the repository stays staged. Hooks run only with a `hookRun`. */
export async function commitStaged(cwd: string, message: string, options?: CommitStagedOptions): Promise<StagedCommit> {
  const { hookRun, waits = options?.signal } = options ?? {};
  return inTurn(cwd, async (letGo) => {
    // Git has let go of the index before the first hook runs, and a hook can take its time.
    const looking = hookRun && setInterval(() => {
      if (!hookRun.running() && hookRun.ended().length === 0) return;
      clearInterval(looking);
      letGo();
    }, LOOK_FOR_HOOK_MS);
    try {
      return await commitInTurn(cwd, message, options, letGo);
    } finally {
      clearInterval(looking);
    }
  }, waits);
}

const LOOK_FOR_HOOK_MS = 50;

async function commitInTurn(
  cwd: string,
  message: string,
  options: CommitStagedOptions | undefined,
  letGo: () => void,
): Promise<StagedCommit> {
  const c = pickContainment(options);
  const { hookRun, onStart, onBegin, ending } = options ?? {};
  const dates: Record<string, string> = options?.date === undefined ? {} : { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date };
  const cleanMsg = message.trim();
  if (!cleanMsg) throw new Error('Commit message cannot be empty');
  const args = ['commit', '--no-gpg-sign', '-m', cleanMsg];
  const folder = await folderInRepository(cwd, c);
  let res: Awaited<ReturnType<typeof git>>;
  let leftTree: string | undefined;
  if (await isMoreStagedThanFolder(cwd, folder, c)) {
    const tmpDir = hookRun?.indexFolder ?? makeWorkFolder();
    try {
      const indexEnv = { GIT_INDEX_FILE: join(tmpDir, 'index') };
      const indexOpts: GitExecOptions = { ...c, env: indexEnv, extraRwBinds: [tmpDir] };
      await readStagedFolder(cwd, folder, c, indexOpts);
      const tree = hookRun ? await git(cwd, ['write-tree'], indexOpts) : undefined;
      const meant = tree?.ok ? tree.stdout.trim() : undefined;
      onBegin?.();
      res = await git(cwd, args, { ...indexOpts, env: { ...indexEnv, ...dates }, submodules: [], hookRun, onStart: (pid) => onStart?.(pid, meant) });
      if (res.ok && meant) {
        letGo();
        if (!await unstageHookChanges(cwd, meant, 'HEAD', c, ending)) leftTree = meant;
      }
    } finally {
      if (!hookRun) removeTreeSync(tmpDir);
    }
  } else {
    onBegin?.();
    res = await git(cwd, args, { ...c, env: dates, submodules: [], hookRun, onStart: (pid) => onStart?.(pid, undefined) });
  }
  if (!res.ok) throw await failedCommit(cwd, res, c);
  const head = await git(cwd, ['rev-parse', 'HEAD'], c);
  if (!head.ok) throw new Error(`git rev-parse HEAD failed: ${head.stderr || head.stdout}`);
  return { sha: head.stdout.trim(), summary: res.stdout.trim().split('\n')[0] ?? 'Committed', ...(leftTree === undefined ? {} : { leftTree }) };
}

/**
 * When only a part of what is staged is committed, what a hook has staged is only in the temporary index. In the other
 * one it would now show as taken back. What the user has staged anew since stays staged. `ending` ends the waiting for other work
 * there: then this returns false, with nothing done.
 */
export async function unstageHookChanges(cwd: string, meant: string, commit: string, c: VcsContainmentOptions, ending?: AbortSignal | undefined): Promise<boolean> {
  const top = discoverRepoLayout(cwd).worktreeRoot;
  if (!top) return true;
  const changed = await listNameBytes(top, ['diff-tree', '-r', '--name-only', meant, commit], c);
  if (changed.length === 0) return true;
  let hasBegun = false;
  try {
    await inTurn(top, async () => {
      hasBegun = true;
      const anew = new Set((await listNameBytes(top, ['diff-index', '--cached', '--name-only', meant], c)).map((name) => name.toString('latin1')));
      const left = changed.filter((name) => !anew.has(name.toString('latin1')));
      if (left.length > 0) await unstageNames(top, left, c);
    }, ending);
    return true;
  } catch (err) {
    if (!hasBegun && ending?.aborted) return false;
    throw new Error(`The commit is made, but files that a hook has changed still show as staged: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Whether `file` is there, also as a link that leads nowhere. */
function isThere(file: string | Buffer): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts a file back as it is in the last commit. After a rename, `oldPath` is its name there: the file comes back under
 * that name and the new one goes.
 */
export async function revertFileChanges(
  cwd: string,
  filePath: string,
  options?: VcsContainmentOptions & { readonly oldPath?: string | undefined },
): Promise<void> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const c = pickContainment(options);
  const safePath = assertSafeGitPathspec(absRoot, filePath, 'filePath', false);
  const oldPath = options?.oldPath !== undefined ? assertSafeGitPathspec(absRoot, options.oldPath, 'oldPath', false) : safePath;
  await inTurn(safeCwd, () => revertInTurn(safeCwd, absRoot, safePath, oldPath, c), c.signal);
}

async function revertInTurn(safeCwd: string, absRoot: string, safePath: string, oldPath: string, c: VcsContainmentOptions): Promise<void> {
  const [name, oldName] = await findNameBytes(safeCwd, [safePath, oldPath], c) as [Buffer, Buffer];
  // Told to leave the submodules, Git doesn't go into one that is named here either.
  const checkOut = (source: readonly string[], bytes: Buffer): ReturnType<typeof git> => onNames([bytes], c, (where, opts) =>
    git(safeCwd, ['--literal-pathspecs', 'checkout', ...source, ...where], { ...opts, submodules: [] }));
  const { gitDir } = discoverRepoLayout(safeCwd);
  if (gitDir === undefined) throw new Error(`Not a git repository: "${safeCwd}"`);
  if (oldPath !== safePath) {
    await revertRename({ cwd: safeCwd, absRoot, path: safePath, oldPath, name, oldName, gitDir, c, bringBack: async () => {
      const res = await checkOut(['HEAD'], oldName);
      // After two renames the name in between is only staged.
      return res.ok ? res : await checkOut([], oldName);
    } });
    return;
  }
  // Git clears a folder out of the way of a file it brings back, with any repository in it.
  const own = name.toString('latin1');
  if (isRepositoryDir(placeOf(absRoot, own)) || findRepositoriesBelow(absRoot, own).length > 0) {
    const kind = await git(safeCwd, ['cat-file', '-t', `HEAD:./${safePath}`], c);
    if (kind.stdout.trim() !== 'tree') {
      throw new Error(`Revert failed: "${safePath}" is now a folder with a repository in it. Move that folder away first.`);
    }
  }
  // Git deletes the file before it writes the old one. When a filter then fails, the file would be gone for good.
  const kept = putAsideName();
  const files = new HeldFiles(absRoot);
  const aside = openFolder(gitDir);
  try {
    // It can't have a second name there when the Git folder lies on another disk.
    const isKept = files.alsoAs(own, aside, kept);
    files.close();
    try {
      const res = await checkOut(['HEAD'], name);
      if (!res.ok) {
        if (isKept && !isThere(placeOf(absRoot, own))) await files.moveIn(own, aside, kept);
        throw failedRevert(safeCwd, safePath, res);
      }
    } finally {
      if (aside.has(kept)) aside.remove(kept);
    }
  } finally {
    files.close();
    aside.close();
  }
}

/** Deletes a file that came after the last commit, from the folder and from what is staged. */
export async function deleteNewFile(cwd: string, filePath: string, containment?: VcsContainmentOptions): Promise<void> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const c = pickContainment(containment);
  const path = assertSafeGitPathspec(absRoot, filePath, 'filePath', false);
  await inTurn(safeCwd, async () => {
    const [name] = await findNameBytes(safeCwd, [path], c) as [Buffer];
    const where = isDamagedName(path) ? [] : [path];
    const isAmong = async (listing: readonly [string, ...string[]]): Promise<boolean> =>
      (await listNameBytes(safeCwd, listing, c)).some((known) => known.equals(name));
    // An agent can have committed it since the person was asked.
    if (await hasFirstCommit(safeCwd, c) && await isAmong(['ls-tree', '-r', '--name-only', '--', 'HEAD', ...where])) {
      throw new Error(`"${path}" is in the last commit by now, so it was not deleted.`);
    }
    const own = name.toString('latin1');
    const file = placeOf(absRoot, own);
    if (isThere(file) && lstatSync(file).isDirectory()) throw new Error(`"${path}" is a folder, so it was not deleted.`);
    const isStaged = await isAmong(['ls-files', '--cached', '--', ...where]);
    // One that Git ignores is no change, and nobody is shown it as one.
    if (!isStaged && !await isAmong(['ls-files', '--others', '--exclude-standard', '--', ...where])) {
      throw new Error(`"${path}" is not among the changes, so it was not deleted.`);
    }
    if (isStaged) await unstageNames(safeCwd, [name], c);
    const files = new HeldFiles(absRoot);
    try {
      files.remove(own);
      files.removeEmptyAround(own, new Set());
    } finally {
      files.close();
    }
  }, c.signal);
}

/** `clearLeftovers` knows it. */
const putAsideName = (): string => `gv-revert-${randomUUID()}`;

function failedRevert(cwd: string, path: string, res: GitExecResult): Error {
  if (/invalid reference: HEAD/.test(res.stderr)) return new Error('Revert failed: there is no commit yet to go back to.');
  if (/did not match any file/.test(res.stderr)) return new Error(`"${path}" is new, so Git has no copy to go back to. Delete the file yourself if you don't want it.`);
  return failedGit(cwd, 'Revert', res);
}

/** Puts a renamed file back under its old name. The new file is kept aside until that is done. */
async function revertRename(input: {
  readonly cwd: string;
  readonly absRoot: string;
  readonly path: string;
  readonly oldPath: string;
  readonly name: Buffer;
  readonly oldName: Buffer;
  readonly gitDir: string;
  readonly c: VcsContainmentOptions;
  readonly bringBack: () => ReturnType<typeof git>;
}): Promise<void> {
  const { cwd, absRoot, path, oldPath, name, oldName, gitDir, c, bringBack } = input;
  const [own, old] = [name.toString('latin1'), oldName.toString('latin1')];
  const file = placeOf(absRoot, own);
  const kept = putAsideName();
  const files = new HeldFiles(absRoot);
  const aside = openFolder(gitDir);
  try {
    const wasThere = isThere(file);
    if (wasThere) {
      if (!createFolderLookup(absRoot)(folderOf(own))) throw new Error(`Invalid filePath: "${path}"`);
      if (lstatSync(file).isDirectory()) throw new Error(`Revert failed: "${path}" is a folder now.`);
      await files.moveOut(own, aside, kept);
      // The old name can be that of the folder the file was moved into.
      files.removeEmptyAround(own, new Set(foldersOf(old)));
      files.close();
    }
    try {
      if (isThere(placeOf(absRoot, old))) {
        throw new Error(`Revert failed: there is something new at "${oldPath}". Move it away first, so that the file can go back there.`);
      }
      const res = await bringBack();
      if (!res.ok) throw failedRevert(cwd, oldPath, res);
      await unstageNames(cwd, [name], c);
    } catch (err) {
      if (wasThere) {
        try {
          await files.moveIn(own, aside, kept);
        } catch {
          throw new Error(`${err instanceof Error ? err.message : String(err)}\n"${path}" is kept as ${join(gitDir, kept)}.`);
        }
      }
      throw err;
    }
    if (wasThere) aside.remove(kept);
  } finally {
    files.close();
    aside.close();
  }
}

function assertSafeRelativePatchPath({ path, exact }: PatchName): string {
  // Without a mark where the name ends, `git apply` could take a tab, a space at the end or a quote for something else.
  const isUnclear = !exact && (/[\x00-\x1f\x7f"\\]/.test(path) || path !== path.trim());
  if (isUnclear || path.includes('\0')) {
    throw new Error(`Unsafe hunk patch target path: "${path}"`);
  }
  for (const seg of path.split('/')) {
    if (!seg || seg === '.' || seg === '..' || isDotGitSegmentAlias(seg)) {
      throw new Error(`Unsafe hunk patch target path: "${path}"`);
    }
  }
  return path;
}

interface HunkAction {
  readonly label: string;
  readonly applyArgs: readonly string[];
  /** The comparisons with what is changed by it, and which of their versions is the same wherever the change can have been picked. */
  readonly modes: readonly (keyof typeof DIFF_MODE_ARGS)[];
  readonly by: 'oldStart' | 'newStart';
}

/** The text of a file as Git compares it: the staged one, or the one in the folder. Without lines when there is none. */
async function readWholeFile(cwd: string, name: PatchName, isStaged: boolean, c: VcsContainmentOptions): Promise<Buffer> {
  const compared = [...(isStaged ? ['--cached'] : []), '--text', await nameNoFiles(cwd, c), ...(isDamagedName(name.path) ? [] : ['--', name.path])];
  const { result: file } = await compareReadable(cwd, c, async (opts) => {
    const reading = new WholeFile(name);
    const res = await git(cwd, [...DIFF_ARGS, ...compared], { ...opts, onOutput: (piece) => reading.take(piece) });
    if (!res.ok) throw failedGit(cwd, 'Reading the file', res);
    return reading;
  });
  return file.end();
}

/**
 * Where a change is made that is not among the changes any more as it was picked, because somebody went on writing beside it since.
 * What counts then is the file that it is made in. Its lines have to stand there where it was picked, or at only one place.
 * `elsewhere` is where the same change is found now.
 */
async function findBeside(
  { shown, isCut, place }: PickedHunk,
  elsewhere: readonly FoundHunk[],
  { isBack, isStaged, readFile }: { readonly isBack: boolean; readonly isStaged: boolean; readonly readFile: (isStaged: boolean) => Promise<Buffer> },
): Promise<FoundHunk | undefined> {
  // Lines were added or removed in front of it, and what it was made from is the same as before.
  const moved = isBack ? elsewhere.find((one) => one.place.oldStart === place.oldStart) : undefined;
  if (moved) return moved;
  const only = elsewhere.length === 1 ? elsewhere[0] : undefined;
  // What was cut off or damaged on its way can't be looked for.
  if (isCut || shown.includes('\ufffd')) return only;
  const file = await readFile(isStaged);
  const lines = await linesNeeded(shown, isBack);
  const start = isBack ? place.newStart : place.oldStart;
  const at = lines.length > 0 ? await findLines(file, lines, start) : file.length === 0 ? start : undefined;
  if (at !== undefined) return { place: isBack ? { ...place, newStart: at } : { ...place, oldStart: at }, pieces: [Buffer.from(`${shown}\n`, 'utf8')] };
  if (!only || isBack) return lines.length > 0 ? undefined : only;
  // The lines it was made from stand in the staged file more than once. In the folder it is made already, and there it can be the only one.
  const made = await linesNeeded(shown, true);
  return made.length === 0 || await findLines(await readFile(false), made, 0) === only.place.newStart ? only : undefined;
}

/** Each one is looked for in what the one before it has left. */
async function applyValidatedSingleHunk(cwd: string, patch: string, action: HunkAction, containment?: VcsContainmentOptions): Promise<void> {
  const c = pickContainment(containment);
  await inTurn(assertSafeWorkspaceDir(cwd, 'git working directory'), () => applyInTurn(cwd, patch, action, c), c.signal);
}

async function applyInTurn(cwd: string, patch: string, { label: actionLabel, applyArgs, modes, by }: HunkAction, c: VcsContainmentOptions): Promise<void> {
  const picked = await readPickedHunk(patch);
  const { oldName, newName, place, shown, isCut } = picked;
  const oldPath = oldName && assertSafeRelativePatchPath(oldName);
  const newPath = newName && assertSafeRelativePatchPath(newName);
  // A renamed file is there under its new name only, so that is where a change in it goes.
  const path = newPath ?? oldPath;
  if (path === null) {
    throw new Error('Hunk patch cannot have /dev/null for both old and new paths');
  }

  const name = (newName ?? oldName)!;
  const canonicalOldLine = oldPath !== null ? `--- ${writePatchName('a/', name)}` : '--- /dev/null';
  const canonicalNewLine = newPath !== null ? `+++ ${writePatchName('b/', name)}` : '+++ /dev/null';
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  if (!discoverRepoLayout(safeCwd).gitDir) throw new Error(`Not a git repository: "${safeCwd}"`);
  if (oldPath === null && !applyArgs.includes('--cached')
    && !(await listNameBytes(safeCwd, ['ls-files', '--cached', ...(isDamagedName(path) ? [] : ['--', path])], c)).some((known) => known.equals(name.bytes))) {
    throw new Error(`${actionLabel} failed: "${path}" is a new file that Git has no copy of. Delete it yourself if you do not want it.`);
  }
  let found: FoundHunk | undefined;
  // Text in another encoding than UTF-8 comes back damaged, and a very long change without its end. And from the lines alone Git can't
  // tell where a change goes when they are in the file more than once. So it is looked up once more; a whole file has only one place.
  if (isCut || shown.includes('\ufffd') || (oldPath !== null && newPath !== null)) {
    const paths = oldPath !== null && oldPath !== path ? [oldPath, path] : [path];
    const where = paths.some(isDamagedName) ? [] : ['--', ...paths];
    /** When lines were added or removed in front of it since, it is at another place now. */
    const elsewhere = new Map<number, FoundHunk>();
    for (const mode of modes) {
      const compared = await comparedIn(mode, safeCwd, c);
      const { result: finder } = await compareReadable(safeCwd, c, async (opts) => {
        const looking = new HunkFinder(picked, by);
        const res = await git(safeCwd, [...DIFF_ARGS, ...compared, ...where], { ...opts, onOutput: (piece) => looking.take(piece) });
        if (!res.ok) throw failedGit(safeCwd, actionLabel, res);
        return looking;
      });
      found = finder.end();
      if (found) break;
      for (const one of finder.elsewhere) elsewhere.set(one.place[by], one);
    }
    found ??= await findBeside(picked, [...elsewhere.values()], {
      isBack: applyArgs.includes('--reverse'),
      readFile: (isStaged) => readWholeFile(safeCwd, name, isStaged, c),
      isStaged: applyArgs.includes('--cached'),
    });
    if (!found) throw new Error(`${actionLabel} failed: this change is not there any more. Refresh and pick it again.`);
  }
  const tmpDir = makeWorkFolder();
  try {
    const patchPath = join(tmpDir, 'patch');
    const at = writePlace(found ? placeAlone(found.place, applyArgs.includes('--reverse')) : place);
    const file = await open(patchPath, 'wx');
    try {
      await file.writeFile(`${canonicalOldLine}\n${canonicalNewLine}\n${at}\n`);
      for (const piece of found?.pieces ?? [`${shown}\n`]) await file.writeFile(piece);
    } finally {
      await file.close();
    }
    // The person can have set that no lines around a change are shown. Git then takes it only when told to go by the numbers.
    const how = [...applyArgs, ...(found ? ['--unidiff-zero'] : []), '--whitespace=nowarn'];
    const res = await git(safeCwd, ['apply', ...how, '--', patchPath], { ...c, extraRoBinds: [tmpDir] });
    if (!res.ok) throw failedGit(safeCwd, actionLabel, res);
  } finally {
    removeTreeSync(tmpDir);
  }
}

export async function revertHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, { label: 'Hunk revert', applyArgs: ['--reverse'], modes: ['unstaged', 'head'], by: 'newStart' }, containment);
}

export async function stageHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, { label: 'Hunk stage', applyArgs: ['--cached'], modes: ['unstaged'], by: 'newStart' }, containment);
}

export async function unstageHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, { label: 'Hunk unstage', applyArgs: ['--cached', '--reverse'], modes: ['staged'], by: 'oldStart' }, containment);
}

/**
 * Create the core `vcs-git` module.
 *
 * It alone publishes `checkpoint.created` for what `git.checkpoint.create` makes. Its `git.checkpoint.restore` puts only
 * the files back: the daemon registers a handler of its own for that, which takes the chat back with them.
 */
export function createVcsGitModule(options?: {
  readonly forgeAddresses?: (() => ForgeAddresses) | undefined;
  /** The number of the next checkpoint of a chat. An app can only count those that are still there. */
  readonly nextCheckpointNumber?: ((sessionId: string) => number) | undefined;
  /** The folders that go into a checkpoint of a chat. Without it, a checkpoint is of the folder in the call alone. */
  readonly foldersOfChat?: ((sessionId: string) => FoldersOfChat | undefined) | undefined;
  readonly onWorktreeRemoved?: (() => void) | undefined;
  /** The names of the chats that are at work in a folder, for the question before it is removed. */
  readonly chatsAtWorkIn?: ((folder: string) => readonly string[]) | undefined;
} & UserCommitOptions & VcsContainmentOptions): GoodVibesModule {
  const containment = pickContainment(options);
  const commits = new UserCommits(containment, options ?? {});
  return defineModule({
    dispose: () => commits.dispose(),
    manifest: {
      id: 'vcs-git',
      name: 'Git & Worktrees',
      version: '4.7.1',
      kind: 'vcs',
      description: 'Git status, unified diffs, per-thread worktrees, and hidden-ref checkpoints',
      capabilities: [
        'git.status',
        'git.branches',
        'git.remotes',
        'git.diff',
        'git.stage',
        'git.unstage',
        'git.commit',
        'git.commit.state',
        'git.commit.stop',
        'git.revertFile',
        'git.revertHunk',
        'git.stageHunk',
        'git.unstageHunk',
        'git.worktree.list',
        'git.worktree.create',
        'git.worktree.inspect',
        'git.worktree.remove',
        'git.checkpoint.create',
        'git.checkpoint.restore',
      ],
    },
    setup(given) {
      const ctx: ModuleContext = {
        ...given,
        registerRpc: (rpc) => given.registerRpc(rpc.riskClass === 'read' ? rpc : {
          ...rpc,
          handler: async (input, call) => {
            try {
              return await rpc.handler(input, call);
            } finally {
              given.listChanged?.('git');
            }
          },
        }),
      };
      ctx.registerRpc({
        method: 'git.status',
        riskClass: 'read',
        description: 'Inspect git branch and working tree status',
        inputSchema: z.object({ cwd: z.string().min(1) }),
        handler: async (input) => getGitStatus(input.cwd, containment),
      });
      ctx.registerRpc({
        method: 'git.branches',
        riskClass: 'read',
        description: 'List local and remote git branches and current HEAD ref',
        inputSchema: z.object({ cwd: z.string().min(1) }),
        handler: async (input) => listGitBranches(input.cwd, containment),
      });
      ctx.registerRpc({
        method: 'git.remotes',
        riskClass: 'read',
        description: 'List the repositories that the remotes of a folder lead to at GitHub, GitLab, Forgejo, Gitea, Bitbucket and Azure DevOps, named as the calls of that forge take them. First the one that the current branch follows, else origin',
        inputSchema: z.object({ cwd: z.string().min(1) }),
        handler: async (input) => readProjectRemotes(input.cwd, options?.forgeAddresses?.(), containment),
      });
      ctx.registerRpc({
        method: 'git.diff',
        riskClass: 'read',
        description: 'Return unified git diff (head, unstaged, staged, or baseRef...targetRef). When it is too long and cut, `counts` has every file; ask for one alone with filePath',
        inputSchema: z.object({
          cwd: z.string().min(1),
          filePath: z.string().optional(),
          /** With filePath, where a renamed file was before. */
          oldPath: z.string().min(1).optional(),
          mode: z.enum(['head', 'unstaged', 'staged']).optional(),
          baseRef: z.string().min(1).optional(),
          targetRef: z.string().min(1).optional(),
          /** Also the contents of new files that Git was not told of. */
          newFiles: z.boolean().optional(),
        }),
        handler: async (input) => {
          const file = input.filePath ? { path: input.filePath, oldPath: input.oldPath } : undefined;
          return input.newFiles && !input.baseRef && !input.targetRef
            ? getGitChanges(input.cwd, input.mode ?? 'head', file, containment)
            : getGitDiff(input.cwd, file, input.mode, { ...containment, baseRef: input.baseRef, targetRef: input.targetRef });
        },
      });
      ctx.registerRpc({
        method: 'git.worktree.list',
        riskClass: 'read',
        description: 'List active git worktrees',
        inputSchema: z.object({ cwd: z.string().min(1) }),
        handler: async (input) => ({ worktrees: await listWorktrees(input.cwd, containment) }),
      });
      ctx.registerRpc({
        method: 'git.worktree.create',
        riskClass: 'write',
        description: 'Create an isolated per-thread git worktree',
        inputSchema: z.object({
          repoRoot: z.string().min(1),
          branchName: z.string().min(1),
          worktreePath: z.string().min(1).optional(),
          baseRef: z.string().optional(),
        }),
        handler: async (input) => createWorktree({
          ...containment,
          ...input,
          worktreePath: input.worktreePath ?? await placeBesideRepository(input.repoRoot, input.branchName, containment),
          ownership: 'user',
        }),
      });
      ctx.registerRpc({
        method: 'git.worktree.remove',
        riskClass: 'write',
        description: 'Remove a git worktree that nothing is lost with, or the one that a person confirmed as `git.worktree.inspect` described it',
        inputSchema: z.object({
          repoRoot: z.string().min(1),
          worktreePath: z.string().min(1),
          force: z.boolean().optional(),
          /** The `state` that `git.worktree.inspect` gave with what the person saw and confirmed. */
          confirmed: z.string().min(1).optional(),
        }),
        handler: async (input) => {
          if (input.confirmed !== undefined) await removeConfirmedWorktree(input.repoRoot, input.worktreePath, input.confirmed, containment);
          else await removeManagedWorktree(input.repoRoot, input.worktreePath, { ...containment, force: input.force ?? false });
          options?.onWorktreeRemoved?.();
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'git.worktree.inspect',
        riskClass: 'read',
        description: 'Tell what would be lost with a git worktree: files, commits and work in its submodules',
        inputSchema: z.object({ repoRoot: z.string().min(1), worktreePath: z.string().min(1) }),
        handler: async (input) => {
          const loss = await inspectWorktreeRemoval(input.repoRoot, input.worktreePath, containment);
          const atWork = options?.chatsAtWorkIn?.(input.worktreePath) ?? [];
          return { ...loss, notes: [...atWork.map((chat) => `The chat "${chat}" is at work in it.`), ...loss.notes] };
        },
      });
      ctx.registerRpc({
        method: 'git.checkpoint.create',
        riskClass: 'write',
        description: 'Keep a hidden-ref checkpoint of all folders of a chat until the chat is deleted, without polluting branch history',
        inputSchema: z.object({ cwd: z.string().min(1), sessionId: z.string().min(1), turnNumber: z.number().int().nonnegative(), label: z.string().optional() }),
        handler: async (input) => {
          const turnNumber = options?.nextCheckpointNumber?.(input.sessionId) ?? input.turnNumber;
          const { asked, checkpoints, notHeld } = await keepCheckpoint({ ...containment, ...input, turnNumber, folders: options?.foldersOfChat?.(input.sessionId) });
          // Single canonical `checkpoint.created` commits via module context (`EventSink`).
          for (const checkpoint of checkpoints) ctx.publishEvent({ type: 'checkpoint.created', checkpoint }, input.sessionId);
          return {
            ...asked,
            ...(checkpoints.length > 1 ? { folders: checkpoints.flatMap(({ repoPath }) => repoPath ?? []) } : {}),
            ...(notHeld.length > 0 ? { notHeld } : {}),
          };
        },
      });
      ctx.registerRpc({
        method: 'git.checkpoint.restore',
        riskClass: 'admin',
        description: 'Restore a hidden-ref checkpoint',
        inputSchema: z.object({
          cwd: z.string().min(1),
          checkpoint: z.object({
            id: z.string().min(1),
            sessionId: z.string().min(1),
            refName: z.string().min(1),
            commitSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
            label: z.string(),
            createdAt: z.number().int(),
          }),
          forceFilesystemOnly: z.boolean().optional(),
          rollbackTurns: z.number().int().positive().max(100).optional(),
        }),
        handler: async (input) => restoreHiddenCheckpoint({
          ...containment,
          cwd: input.cwd,
          checkpoint: input.checkpoint,
          keepSafetyCheckpoints: (checkpoints) => {
            for (const checkpoint of checkpoints) ctx.publishEvent({ type: 'checkpoint.created', checkpoint }, input.checkpoint.sessionId);
          },
        }),
      });
      ctx.registerRpc({
        method: 'git.stage',
        riskClass: 'write',
        description: 'Stage workspace files for commit. With isForCommit, nothing is staged while a file in conflict still has conflict marks in it',
        inputSchema: z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1), isForCommit: z.boolean().optional() }),
        handler: async (input) => {
          const leftOut = await stageFiles(input.cwd, input.paths, containment, input);
          return { ok: true, ...(leftOut !== undefined ? { leftOut } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'git.unstage',
        riskClass: 'write',
        description: 'Unstage workspace files',
        inputSchema: z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
        handler: async (input) => { await unstageFiles(input.cwd, input.paths, containment); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.commit',
        riskClass: 'write',
        description: 'Create a git commit from staged changes. In a folder the user trusts, Git hooks run around it; it answers once they have ended',
        inputSchema: z.object({ cwd: z.string().min(1), message: z.string().trim().min(1), commitId: z.string().min(1).optional() }),
        handler: async (input) => commits.commit(input.cwd, input.message, input.commitId),
      });
      ctx.registerRpc({
        method: 'git.commit.state',
        riskClass: 'read',
        description: 'Which hooks run around a commit in this folder, which of them runs at the moment, and whether Git would sign it in a terminal, which GoodVibes does not. With commitId also how that commit ended',
        inputSchema: z.object({ cwd: z.string().min(1), commitId: z.string().min(1).optional() }),
        handler: async (input) => commits.state(input.cwd, input.commitId),
      });
      ctx.registerRpc({
        method: 'git.commit.stop',
        riskClass: 'write',
        description: 'Stop the hook that a commit in this folder waits for, so that nothing is committed. The hook may put things in order first; with force it ends at once',
        inputSchema: z.object({ cwd: z.string().min(1), force: z.boolean().optional() }),
        handler: async (input) => ({ stopped: commits.stop(input.cwd, input.force ?? false) }),
      });
      ctx.registerRpc({
        method: 'git.revertFile',
        riskClass: 'write',
        description: 'Put a tracked file back as it is in the last commit. After a rename also give oldPath: the file comes back under that name and filePath goes. '
          + 'With isNew, for a file that came after the last commit, it is deleted from the folder and from what is staged',
        inputSchema: z.object({ cwd: z.string().min(1), filePath: z.string().min(1), oldPath: z.string().min(1).optional(), isNew: z.boolean().optional() }),
        handler: async ({ cwd, filePath, oldPath, isNew }) => {
          if (isNew) await deleteNewFile(cwd, filePath, containment);
          else await revertFileChanges(cwd, filePath, { ...containment, oldPath });
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'git.revertHunk',
        riskClass: 'write',
        description: 'Revert a single unified diff hunk in the working tree via git apply --reverse. Of a very long one its first lines are enough',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await revertHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.stageHunk',
        riskClass: 'write',
        description: 'Stage a single unified diff hunk into the git index via git apply --cached. Of a very long one its first lines are enough',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await stageHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.unstageHunk',
        riskClass: 'write',
        description: 'Unstage a single unified diff hunk from the git index via git apply --cached --reverse. Of a very long one its first lines are enough',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await unstageHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
    },
  });
}
