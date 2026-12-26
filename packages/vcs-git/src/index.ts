import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type CheckpointRecord, type GoodVibesModule, unrefTimer, type WorktreeLoss } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  type CommitHookRun,
  folderOfGitFolder,
  type GitFilterPlan,
  hasOsContainmentBackend,
  isV4GoodVibesWorktreePath,
  planGitFilters,
  runContained,
  runGitAlsoOutsideSparse,
  spawnContainedProcess,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  discoverRepoLayout,
  GitHardeningError,
  parseStrictGitPointerPath,
  type RepositoryFilters,
} from './hardening.ts';
import { findFilesToKeep, findLeftOut, isReadable, nameTogether, readIgnoreRules, storeNotes } from './checkpoint-notes.ts';
import { findNameBytes, isDamagedName, joinNames, listNameBytes, moveFile, onNames } from './file-names.ts';
import { findHunkBytes, HUNK_PLACE, readPatchName, writePatchName, type PatchName } from './hunk-patch.ts';
import { createNestedRepositoryLookup, findRepositoriesBelow, isRepositoryDir } from './nested-repositories.ts';
import { UserCommits, type UserCommitOptions } from './commits.ts';
import { canBeSparse, inCalls, keepLeftOutFiles, updateIndex } from './sparse-checkout.ts';
import { describeSubmoduleWork, filesHiddenFromStatus, findWorkNotInStatus, type SubmoduleWork } from './submodules.ts';
import { inspectWorktreeLoss, type LinkedWorktree } from './worktree-loss.ts';
export { buildHardenedGitArgs, buildHardenedGitEnv, discoverRepoLayout, GitHardeningError };
export type { BuildHardenedGitArgsOptions } from './hardening.ts';
export { countCommitsOnlyHere, filesHiddenFromStatus, inspectSubmodules, type SubmoduleWork } from './submodules.ts';
export * from './handoff-bundle.ts';
export * from './multi-repo-checkpoints.ts';
export * from './checkpoint-folders.ts';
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
  readonly restoredFiles?: readonly string[] | undefined;
  readonly removedFiles?: readonly string[] | undefined;
  /** What the restore left alone because it is, or belongs to, another repository inside the project folder. */
  readonly leftAlone?: readonly string[] | undefined;
  /**
   * What stays although the checkpoint does not hold it, since it can have been there: it was ignored then, for
   * example. A folder stands for all that is in it.
   */
  readonly notRemoved?: readonly string[] | undefined;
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

export interface PruneHiddenCheckpointsOptions extends VcsContainmentOptions {
  readonly maxRefsPerSession?: number | undefined;
  readonly maxTotalRefs?: number | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface PruneHiddenCheckpointsResult {
  readonly deletedRefs: readonly string[];
  readonly keptCount: number;
}

const PRODUCT_WORKTREE_MARKER_FILE = 'goodvibes-created';
const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
export const CHECKPOINT_LISTING_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const STATUS_LISTING_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DIFF_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_CHECKPOINT_MAX_REFS_PER_SESSION = 20;
const DEFAULT_CHECKPOINT_MAX_TOTAL_REFS = 200;
const DEFAULT_CHECKPOINT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_ORPHAN_WORKTREE_MIN_AGE_MS = 5 * 60 * 1000;
const MANAGED_ORPHAN_BRANCH_RE = /^gv\/(?:subagent|contract|handoff)-/;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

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
    return dir ? realpathSync(dir) : undefined;
  } catch {
    return undefined;
  }
}

function worktreeAdminDir(worktreePath: string, expectedCommonGitDir?: string): string | null {
  try {
    const wtSt = lstatSync(worktreePath);
    if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) return null;
    const realWorktreePath = realpathSync(worktreePath);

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

    const realAdminDir = assertSafeWorkspaceDir(realpathSync(candidateAdminDir), 'worktree admin directory');
    const realWorktreesDir = realpathSync(worktreesDir);
    const realCommonGitDir = realpathSync(commonGitDir);
    if (dirname(realAdminDir) !== realWorktreesDir || dirname(realWorktreesDir) !== realCommonGitDir) {
      return null;
    }
    // A linked worktree's common `.git` directory can never live inside the linked worktree itself
    // (blocks in-worktree forged `.fake/worktrees/x/{commondir,gitdir,goodvibes-created}` markers).
    if (isPathEqualOrInside(realCommonGitDir, realWorktreePath)) {
      return null;
    }
    if (expectedCommonGitDir !== undefined) {
      const realExpectedCommon = realpathSync(expectedCommonGitDir);
      if (realCommonGitDir !== realExpectedCommon) {
        return null;
      }
    }

    // Verify mutual back-pointers (`commondir` -> commonGitDir and `gitdir` -> worktree/.git).
    const commonDirPath = join(realAdminDir, 'commondir');
    const commonDirContent = readRegularSmallWorktreeFile(commonDirPath);
    if (commonDirContent === null) return null;
    const commonRel = parseStrictGitPointerPath(commonDirContent, undefined, 'commondir file', commonDirPath);
    if (realpathSync(resolve(realAdminDir, commonRel)) !== realCommonGitDir) {
      return null;
    }

    const backGitdirPath = join(realAdminDir, 'gitdir');
    const backGitdirContent = readRegularSmallWorktreeFile(backGitdirPath);
    if (backGitdirContent === null) return null;
    const backTarget = parseStrictGitPointerPath(backGitdirContent, undefined, 'worktree gitdir back-pointer', backGitdirPath);
    if (realpathSync(resolve(realAdminDir, backTarget)) !== realpathSync(dotGit)) {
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
    realTarget = realpathSync(worktreePath);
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
      try { realBackWorktreeDir = realpathSync(backWorktreeDir); } catch { /* may be partially deleted */ }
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
    writeFileSync(markerPath, payload, { mode: 0o600, flag: 'wx' });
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
  /** What Git reads, for commands with `--stdin`. */
  readonly input?: Uint8Array | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  /** Optional sandbox working directory override (used when binding `~/.goodvibes/v4/worktrees/<id>` as primary `cwd` while targeting another repo with `git -C`). */
  readonly sandboxCwd?: string | undefined;
  /** The worktree whose files Git reads or writes, when it is another one than the one Git is started in. */
  readonly filesWorktree?: string | undefined;
  /** Store and put back files as they are, without the repository's own filters. */
  readonly exactFiles?: boolean | undefined;
  /** The hooks to run around a commit of the user. */
  readonly hookRun?: CommitHookRun | undefined;
  /** Told once Git runs. */
  readonly onStart?: ((pid: number) => void) | undefined;
}

function pickContainment(opts?: VcsContainmentOptions): VcsContainmentOptions {
  if (!opts) return {};
  return {
    ...(opts.requireOsContainment !== undefined ? { requireOsContainment: opts.requireOsContainment } : {}),
    ...(opts.useBubblewrap !== undefined ? { useBubblewrap: opts.useBubblewrap } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

function isContainmentRequired(opts?: VcsContainmentOptions): boolean {
  return typeof opts?.requireOsContainment === 'function'
    ? Boolean(opts.requireOsContainment())
    : Boolean(opts?.requireOsContainment);
}

function isContainmentRequested(opts?: VcsContainmentOptions): boolean {
  return isContainmentRequired(opts) || Boolean(opts?.useBubblewrap);
}

/** Whether Git as a whole runs in the sandbox. */
export function isGitContained(opts?: VcsContainmentOptions): boolean {
  return isContainmentRequired(opts) || (Boolean(opts?.useBubblewrap) && hasOsContainmentBackend());
}

function isPathEqualOrInside(candidate: string, ancestor: string): boolean {
  const candNorm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  const ancNorm = ancestor.length > 1 ? ancestor.replace(/\/+$/, '') : ancestor;
  if (candNorm === ancNorm) return true;
  const rel = relative(ancNorm, candNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function pruneMinimalBinds(sandboxCwd: string, rawCandidates: readonly (string | undefined)[]): string[] {
  let realSandboxCwd = resolve(sandboxCwd);
  try { realSandboxCwd = realpathSync(realSandboxCwd); } catch { /* ignore */ }
  const resolved = new Set<string>();
  for (const candidate of rawCandidates) {
    if (!candidate) continue;
    try {
      if (!existsSync(candidate)) continue;
      const realCand = realpathSync(candidate);
      if (isPathEqualOrInside(realCand, realSandboxCwd)) continue;
      resolved.add(realCand);
    } catch {
      // Skip missing or unreadable candidate
    }
  }
  const sorted = [...resolved].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const kept: string[] = [];
  for (const cand of sorted) {
    if (kept.some((existing) => isPathEqualOrInside(cand, existing))) continue;
    kept.push(cand);
  }
  return kept;
}

async function readStreamBoundedGit(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  killSignal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  killSignal.addEventListener('abort', onKill, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength <= maxBytes) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
      }
    }
  } catch {
    // Stream cancelled during forced termination
  } finally {
    killSignal.removeEventListener('abort', onKill);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

/** What one run of Git is started with: safe arguments, and the filters its files have to pass through. */
export interface PreparedGit {
  readonly hardenedArgs: readonly string[];
  readonly hardenedEnv: Readonly<Record<string, string>>;
  readonly filters: GitFilterPlan;
}

/** Prepares one run of Git and clears up after it, also when `run` never comes to start it. */
export async function withPreparedGit<T>(
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: { readonly contained: boolean; readonly worktree?: string | undefined; readonly exactFiles?: boolean | undefined },
  run: (prepared: PreparedGit) => Promise<T>,
): Promise<T> {
  let repository: RepositoryFilters = { layout: { configFiles: [], submoduleConfigFiles: [] }, repoFilters: [], repoLfsPrograms: false };
  const safetyFlags = buildHardenedGitArgs(cwd, [], { onRepository: (found) => { repository = found; } });
  const filters = await planGitFilters({ cwd, safetyFlags, args, env, ...repository, ...options });
  try {
    return await run({ hardenedArgs: [...filters.flags, ...args], hardenedEnv: { ...env, ...filters.env }, filters });
  } finally {
    filters.finish();
  }
}

interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}

/**
 * For an index of our own, whatever the user has set for theirs: a file is read again as soon as anything about it has
 * changed, and the index is one file. Git loses all that is in a split one when it was written with `index.skipHash`.
 */
const OWN_INDEX_FLAGS: readonly string[] = [
  '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', '-c', 'core.splitIndex=false',
];

export async function execHardenedGit(cwd: string, args: readonly string[], options?: GitExecOptions): Promise<GitExecResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  return runGitAlsoOutsideSparse(args, () => discoverRepoLayout(safeCwd).gitDir, (these) => execGitOnce(safeCwd, these, options));
}

async function execGitOnce(safeCwd: string, args: readonly string[], options: GitExecOptions | undefined): Promise<GitExecResult> {
  const hookRun = options?.hookRun;
  options?.signal?.throwIfAborted();
  // Strip ambient GIT_INDEX_FILE from host process.env while allowing explicit per-call options.env overrides
  // (used by isolated temporary-index checkpoints), and harden the full merged environment with replaceEnv: true
  // so host GIT_DIR / GIT_CONFIG / GIT_SSH_COMMAND / SSH_ASKPASS can never leak back into the child.
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const allowGitIndex = options?.env?.['GIT_INDEX_FILE'] !== undefined
    ? (['GIT_INDEX_FILE'] as const)
    : undefined;
  const allowedGitEnvKeys: readonly string[] = allowGitIndex
    ? ['GIT_ASKPASS', 'GIT_INDEX_FILE']
    : ['GIT_ASKPASS'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, options?.env, [], allowGitIndex);
  const gitEnv = buildHardenedGitEnv(
    sanitizedEnv,
    allowGitIndex !== undefined ? { allowGitIndexFile: true } : undefined,
  );
  const flags = hookRun?.flags ?? (options?.exactFiles ? OWN_INDEX_FLAGS : []);
  return withPreparedGit(safeCwd, [...flags, ...args], gitEnv, {
    contained: isGitContained(options),
    worktree: options?.filesWorktree,
    exactFiles: options?.exactFiles,
  }, (prepared) => runPreparedGit(safeCwd, prepared, allowedGitEnvKeys, options));
}

async function runPreparedGit(
  safeCwd: string,
  { hardenedArgs, hardenedEnv, filters }: PreparedGit,
  allowedGitEnvKeys: readonly string[],
  options: GitExecOptions | undefined,
): Promise<GitExecResult> {
  const hookRun = options?.hookRun;
  const requireContainment = isContainmentRequired(options);
  const effectiveUseBubblewrap = isContainmentRequested(options);
  const signal = options?.signal;
  const maxBytes = options?.maxOutputBytes ?? 256 * 1024;

  if (effectiveUseBubblewrap) {
    const layout = discoverRepoLayout(safeCwd);
    let effectiveSandboxCwd = options?.sandboxCwd
      ? assertSafeWorkspaceDir(options.sandboxCwd, 'git sandbox working directory')
      : safeCwd;
    // When running inside a subdirectory of a `~/.goodvibes/v4/worktrees/<id>` managed worktree,
    // bind the worktree root as the primary sandbox cwd (permitted by `isV4GoodVibesWorktreePath`)
    // and execute `git -C safeCwd` so git can access `<worktreeRoot>/.git` and relative repo paths.
    if (
      !options?.sandboxCwd
      && layout.worktreeRoot
      && isV4GoodVibesWorktreePath(layout.worktreeRoot)
      && !isPathEqualOrInside(layout.worktreeRoot, effectiveSandboxCwd)
    ) {
      effectiveSandboxCwd = assertSafeWorkspaceDir(layout.worktreeRoot, 'git worktree root');
    }
    const effectiveGitArgs = effectiveSandboxCwd !== safeCwd
      ? ['-C', safeCwd, ...hardenedArgs]
      : hardenedArgs;
    const extraRwBinds = pruneMinimalBinds(effectiveSandboxCwd, [
      safeCwd,
      layout.worktreeRoot,
      layout.commonDir,
      layout.gitDir,
      ...(options?.extraRwBinds ?? []),
      ...(hookRun?.writable ?? []),
    ]);
    const extraRoBinds = pruneMinimalBinds(effectiveSandboxCwd, [...(options?.extraRoBinds ?? []), ...filters.programs, ...(hookRun?.readable ?? [])]);
    const handle = spawnContainedProcess(['git', ...effectiveGitArgs], {
      cwd: effectiveSandboxCwd,
      env: hardenedEnv,
      allowDangerousEnvKeys: allowedGitEnvKeys,
      stdin: options?.input ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      sandboxPolicy: 'contain',
      boundary: requireContainment ? 'required' : 'host-allowed',
      noOtherPrograms: !filters.active && !hookRun,
      sessionFolder: hookRun?.sessionFolder ?? filters.sessionFolder,
      ...(extraRwBinds.length > 0 ? { extraRwBinds } : {}),
      ...(extraRoBinds.length > 0 ? { extraRoBinds } : {}),
      ...(filters.closeNetwork ? { isolateNetwork: true } : {}),
    });
    options?.onStart?.(handle.pid);
    hookRun?.begun(handle.pid);
    filters.begun(handle.pid);

    const readerKillController = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      handle.kill('SIGTERM');
      killTimer = setTimeout(() => {
        handle.kill('SIGKILL');
        readerKillController.abort();
      }, 1_500);
      unrefTimer(killTimer);
    };
    try {
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
      if (options?.input) {
        // When Git ends before it has read all, it says why itself.
        for (const written of [handle.stdin?.write(options.input), handle.stdin?.end?.()]) void Promise.resolve(written).catch(() => {});
      }
      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readStreamBoundedGit(handle.stdout, maxBytes, readerKillController.signal),
        readStreamBoundedGit(handle.stderr, maxBytes, readerKillController.signal),
        handle.exited,
      ]);
      return {
        ok: exitCode === 0,
        stdout: stdoutRes.text,
        stderr: exitCode === 0 ? stderrRes.text : filters.explain(stderrRes.text),
        exitCode,
        truncated: stdoutRes.truncated || stderrRes.truncated,
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      if (killTimer) clearTimeout(killTimer);
    }
  }

  const res = await runContained(['git', ...hardenedArgs], {
    cwd: safeCwd,
    workspaceRoot: safeCwd,
    signal,
    env: hardenedEnv,
    replaceEnv: true,
    boundary: 'host-allowed',
    useBubblewrap: false,
    allowDangerousEnvKeys: allowedGitEnvKeys,
    onStart: (pid) => {
      options?.onStart?.(pid);
      hookRun?.begun(pid);
      filters.begun(pid);
    },
    ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    input: options?.input,
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.exitCode === 0 ? res.stderr : filters.explain(res.stderr),
    exitCode: res.exitCode,
    truncated: res.truncated,
  };
}
const git = execHardenedGit;

export async function createTempCheckpointIndexDir(safeCwd: string, containment?: VcsContainmentOptions): Promise<string> {
  // Prefer placing the temporary index directory inside the repo's `.git` / worktree admin dir
  // (which `git()` automatically binds RW under OS containment for normal repos, subdirectories,
  // and linked worktrees), so `GIT_INDEX_FILE` stays inside a mounted gitdir instead of host `/tmp`.
  const gitDirRes = await git(safeCwd, ['rev-parse', '--git-dir'], containment);
  if (gitDirRes.ok && !gitDirRes.truncated && gitDirRes.stdout.trim()) {
    try {
      const realCwd = realpathSync(safeCwd);
      const rawGitDir = resolve(realCwd, gitDirRes.stdout.trim());
      const realGitDir = realpathSync(rawGitDir);
      const st = lstatSync(realGitDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const dir = mkdtempSync(join(realGitDir, 'gv-git-idx-'));
        chmodSync(dir, 0o700);
        return dir;
      }
    } catch {
      // Fall back to system tmpdir below (explicitly bound via `extraRwBinds` by callers).
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'gv-git-idx-'));
  chmodSync(dir, 0o700);
  return dir;
}

function parseNumstatZ(stdout: string, statMap: Map<string, { add: number; del: number }>): void {
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0]!, 10) || 0;
    const del = Number.parseInt(parts[1]!, 10) || 0;
    let filePath = parts.slice(2).join('\t');
    if (filePath === '' && i + 2 < tokens.length) {
      // Rename/copy entry in `-z`: `ADD\tDEL\t\0OLD\0NEW\0`
      filePath = tokens[i + 2]!;
      i += 2;
    }
    if (!filePath) continue;
    const prev = statMap.get(filePath);
    if (prev) {
      prev.add += add;
      prev.del += del;
    } else {
      statMap.set(filePath, { add, del });
    }
  }
}

/** Where `cwd` lies in its repository, the way Git writes it: "" at the top, otherwise "a/b/". */
export async function folderInRepository(cwd: string, containment?: VcsContainmentOptions): Promise<string> {
  const res = await git(cwd, ['rev-parse', '--show-prefix'], pickContainment(containment));
  if (!res.ok || res.truncated) {
    throw new Error(`git could not find the repository of this folder: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout.replace(/\r?\n$/, '');
}

/** The state of the files in `cwd`, with paths from there. Changes elsewhere in the repository are not part of it. */
export async function getGitStatus(cwd: string, containment?: VcsContainmentOptions): Promise<GitStatusSummary> {
  const c = pickContainment(containment);
  const readStatus = async (...extra: string[]): Promise<string[]> => {
    const res = await git(
      cwd,
      ['-c', 'core.quotepath=false', 'status', '--ignore-submodules=all', '--porcelain', '-z', ...extra, '--', '.'],
      { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES },
    );
    if (res.truncated) {
      throw new Error('git status output exceeded maximum buffer limit and was truncated.');
    }
    if (!res.ok) {
      throw new Error(`git status failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return res.stdout.split('\0');
  };
  const [branchRes, headRes, listed, folder, unstagedNumstatRes, stagedNumstatRes] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], c),
    git(cwd, ['rev-parse', 'HEAD'], c),
    readStatus(),
    folderInRepository(cwd, c),
    git(cwd, ['-c', 'core.quotepath=false', 'diff', '--relative', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--numstat', '-z'], { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES }),
    git(cwd, ['-c', 'core.quotepath=false', 'diff', '--relative', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--cached', '--numstat', '-z'], { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES }),
  ]);
  // When all of the folder is new, Git names the folder itself or one above it: list what is in it instead.
  const entries = folder && listed.some((entry) => entry.startsWith('?? ') && folder.startsWith(entry.slice(3)))
    ? await readStatus('--untracked-files=all')
    : listed;
  const statMap = new Map<string, { add: number; del: number }>();
  if (unstagedNumstatRes.ok && !unstagedNumstatRes.truncated) parseNumstatZ(unstagedNumstatRes.stdout, statMap);
  if (stagedNumstatRes.ok && !stagedNumstatRes.truncated) parseNumstatZ(stagedNumstatRes.stdout, statMap);

  const files: GitFileStatus[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    const path = entry.slice(3 + folder.length);
    let oldPath: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      const next = entries[i + 1];
      if (next !== undefined) {
        oldPath = next.slice(folder.length);
        i += 1;
      }
    }
    const counts = statMap.get(path) ?? { add: 0, del: 0 };
    totalAdditions += counts.add;
    totalDeletions += counts.del;
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      indexStatus,
      worktreeStatus,
      additions: counts.add,
      deletions: counts.del,
    });
  }
  // Before the first commit only the name of the branch is there.
  const branchName = branchRes.ok ? branchRes : await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], c);
  return {
    branch: branchName.ok ? branchName.stdout.trim() : 'detached',
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    dirty: files.length > 0,
    files,
    totalAdditions,
    totalDeletions,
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
const UNSAVED_FILES = ['-c', 'status.showUntrackedFiles=normal', '-c', 'core.quotepath=false', 'status', '--ignore-submodules=dirty', '--porcelain', '-z'] as const;

/** The files in what `git status --porcelain -z` says. After a rename it is the new name. */
export function porcelainZPaths(stdout: string): string[] {
  const paths: string[] = [];
  const entries = stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    paths.push(entry.slice(3));
    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      i += 1;
    }
  }
  return paths;
}

export const countPorcelainZEntries = (stdout: string): number => porcelainZPaths(stdout).length;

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

  if (wtExists) {
    const [statusRes, symBranchRes, wtHeadRes, notInStatus] = await Promise.all([
      git(safeWorktreePath, UNSAVED_FILES, { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES }),
      git(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], c),
      git(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], c),
      findWorkNotInStatus(safeWorktreePath, c).catch((err: unknown) => err instanceof Error ? err : new Error(String(err))),
    ]);
    if (!statusRes.ok || statusRes.truncated) {
      return {
        worktreePath: safeWorktreePath,
        ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
        exists: true,
        dirty: true,
        dirtyFilesCount: 0,
        unmergedCommitsCount: 0,
        hasUnmergedWork: true,
        safeToDelete: false,
        error: statusRes.truncated
          ? 'git status output exceeded maximum buffer limit'
          : `git status failed: ${(statusRes.stderr || statusRes.stdout).trim() || `exit ${statusRes.exitCode}`}`,
      };
    }
    dirtyFilesCount = countPorcelainZEntries(statusRes.stdout);
    if (symBranchRes.ok && symBranchRes.stdout.trim()) {
      effectiveBranch = symBranchRes.stdout.trim();
    }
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
  const [curRes, listRes] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], c),
    git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], {
      ...c,
      maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES,
    }),
  ]);
  if (listRes.truncated) {
    throw new Error('Failed to list git branches: output exceeded limit and was truncated');
  }
  const current = curRes.ok ? curRes.stdout.trim() : '';
  const branches = listRes.ok
    ? [...new Set(listRes.stdout.split('\n').map((s) => s.trim()).filter((s) => Boolean(s) && !s.endsWith('/HEAD')))]
    : [];
  return { current, branches };
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^-]{1,200}$/;

function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = assertSafeGitArg(ref, label);
  if (!SAFE_GIT_REF_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('@{')) {
    throw new Error(`Invalid git ${label}: "${ref}"`);
  }
  return trimmed;
}

const DIFF_ARGS = [
  '--literal-pathspecs', 'diff', '--relative', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all',
  '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/',
] as const;
const DIFF_MODE_ARGS = { head: ['HEAD'], unstaged: [], staged: ['--cached'] } as const;

export interface GitChanges {
  readonly diff: string;
  /** Every changed file with its number of lines, when `diff` was too long and ends somewhere in between. */
  readonly counts?: ReadonlyArray<{ readonly path: string; readonly added: number; readonly removed: number }>;
}

/** The changes in `cwd` as `getGitDiff` gives them, and also the contents of new files that Git was not told of. */
export async function getGitChanges(
  cwd: string,
  mode: 'head' | 'unstaged' | 'staged',
  filePath?: string,
  containment?: VcsContainmentOptions,
): Promise<GitChanges> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const c = pickContainment(containment);
  const where = ['--', filePath ? assertSafeGitPathspec(resolve(safeCwd), filePath, 'filePath', true) : '.'];
  const isFirst = mode === 'head' && !(await git(safeCwd, ['rev-parse', '--verify', '-q', 'HEAD'], c)).ok;
  const against = isFirst ? [(await git(safeCwd, ['hash-object', '-t', 'tree', '/dev/null'], c)).stdout.trim()] : DIFF_MODE_ARGS[mode];
  const tmpDir = await createTempCheckpointIndexDir(safeCwd, c);
  try {
    const index = join(tmpDir, 'index');
    let opts: GitExecOptions = c;
    if (mode !== 'staged') {
      // A folder with a repository of its own ends with a slash.
      const names = (await listNameBytes(safeCwd, ['ls-files', '--others', '--exclude-standard', ...where], c)).filter((name) => name.at(-1) !== 0x2f);
      if (names.length > 0) {
        opts = { ...c, env: { GIT_INDEX_FILE: index }, extraRwBinds: [tmpDir] };
        const { gitDir } = discoverRepoLayout(safeCwd);
        if (gitDir && existsSync(join(gitDir, 'index'))) copyFileSync(join(gitDir, 'index'), index);
        const list = join(tmpDir, 'new-files');
        writeFileSync(list, joinNames(names));
        await git(safeCwd, ['--literal-pathspecs', 'add', '--intent-to-add', '--ignore-errors', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], opts);
      }
    }
    const res = await git(safeCwd, [...DIFF_ARGS, ...against, ...where], { ...opts, maxOutputBytes: DIFF_MAX_OUTPUT_BYTES });
    if (!res.truncated) {
      if (!res.ok) throw new Error(`git diff failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
      return { diff: res.stdout };
    }
    const counted = await git(safeCwd, [...DIFF_ARGS, '--numstat', '-z', ...against, ...where], { ...opts, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES });
    const counts = new Map<string, { add: number; del: number }>();
    parseNumstatZ(counted.stdout, counts);
    return { diff: res.stdout, counts: [...counts].map(([path, { add, del }]) => ({ path, added: add, removed: del })) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The changes in `cwd` while there is no commit yet to compare with: every file is new, also one that Git was not told of. */
async function diffBeforeFirstCommit(cwd: string, pathArgs: readonly string[], c: VcsContainmentOptions): ReturnType<typeof git> {
  const nothing = await git(cwd, ['hash-object', '-t', 'tree', '/dev/null'], c);
  if (!nothing.ok) return nothing;
  const tmpDir = await createTempCheckpointIndexDir(cwd, c);
  try {
    const indexOpts: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'index') }, extraRwBinds: [tmpDir] };
    const { gitDir } = discoverRepoLayout(cwd);
    if (gitDir && existsSync(join(gitDir, 'index'))) copyFileSync(join(gitDir, 'index'), join(tmpDir, 'index'));
    await git(cwd, ['add', '--intent-to-add', '--ignore-errors', '--', '.'], indexOpts);
    return await git(cwd, [...DIFF_ARGS, nothing.stdout.trim(), ...pathArgs], { ...indexOpts, maxOutputBytes: DIFF_MAX_OUTPUT_BYTES });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** The changes in `cwd`, with paths from there. Changes elsewhere in the repository are not part of it. */
export async function getGitDiff(
  cwd: string,
  filePath?: string,
  mode: 'head' | 'unstaged' | 'staged' = 'head',
  refs?: { readonly baseRef?: string | undefined; readonly targetRef?: string | undefined } & VcsContainmentOptions,
): Promise<string> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const args: string[] = [...DIFF_ARGS];
  if (refs?.baseRef && refs?.targetRef) {
    const base = assertSafeGitRef(refs.baseRef, 'baseRef');
    const target = assertSafeGitRef(refs.targetRef, 'targetRef');
    args.push(`${base}...${target}`);
  } else if (refs?.targetRef) {
    assertSafeGitRef(refs.targetRef, 'targetRef');
    throw new Error('git diff requires baseRef when targetRef is specified');
  } else if (refs?.baseRef) {
    args.push(assertSafeGitRef(refs.baseRef, 'baseRef'));
  } else {
    args.push(...DIFF_MODE_ARGS[mode]);
  }
  const pathArgs = filePath !== undefined && filePath !== ''
    ? ['--', assertSafeGitPathspec(resolve(safeCwd), filePath, 'filePath', true)]
    : [];
  const c = pickContainment(refs);
  let res = await git(safeCwd, [...args, ...pathArgs], { ...c, maxOutputBytes: DIFF_MAX_OUTPUT_BYTES });
  if (!res.ok && mode === 'head' && !refs?.baseRef && !(await git(safeCwd, ['rev-parse', '--verify', '-q', 'HEAD'], c)).ok) {
    res = await diffBeforeFirstCommit(safeCwd, pathArgs, c);
  }
  if (!res.ok) {
    throw new Error(`git diff failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.truncated ? `${res.stdout}\n... [git diff truncated at ${DIFF_MAX_OUTPUT_BYTES} bytes]\n` : res.stdout;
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
  const res = await git(safeCwd, ['worktree', 'list', '--porcelain', '-z'], {
    ...pickContainment(containment),
    maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES,
  });
  if (res.truncated) {
    throw new Error('Failed to list git worktrees: output exceeded limit and was truncated');
  }
  if (!res.ok) return [];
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
  for (const record of res.stdout.split('\0')) {
    if (record.length === 0) {
      flush();
      continue;
    }
    if (record.startsWith('worktree ')) current.path = record.slice('worktree '.length);
    else if (record.startsWith('HEAD ')) current.head = record.slice('HEAD '.length);
    else if (record.startsWith('branch ')) current.branch = record.slice('branch '.length).replace(/^refs\/heads\//, '');
    else if (record === 'locked' || record.startsWith('locked ')) {
      current.locked = true;
      current.lockReason = record.slice('locked '.length).trim();
    }
  }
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
  const top = await resolveGitRepoRoot(cwd, containment);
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
  mkdirSync(dirname(target), { recursive: true });
  const args = ['worktree', 'add', '-b', branchName, '--', target];
  if (input.baseRef) args.push(assertSafeGitRef(input.baseRef, 'baseRef'));
  // The folder is there before Git runs, so that the sandbox (for Git as a whole, or for the filters of the
  // repository) can be opened for this folder alone and not for the one around it.
  const createdEmptyTarget = !existsSync(target);
  if (createdEmptyTarget) mkdirSync(target);
  const addOpts: GitExecOptions = {
    ...c,
    filesWorktree: target,
    ...(!isContainmentRequested(c) ? {} : isV4GoodVibesWorktreePath(target) ? { sandboxCwd: target } : { extraRwBinds: [target] }),
  };
  const branchRef = `refs/heads/${branchName}`;
  const branchWasThere = (await git(safeRepoRoot, ['rev-parse', '--verify', '--quiet', branchRef], c)).ok;
  try {
    const res = await git(safeRepoRoot, args, addOpts);
    if (!res.ok) throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
  } catch (err) {
    if (createdEmptyTarget) {
      try { rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
    }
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
  // In the sandbox Git cannot delete the folder without write access to the one around it, so that happens here. It
  // doesn't remove a worktree at all when something else is in its place by now.
  if (isContainmentRequested(c) || found.folder !== 'own') {
    const adminDir = worktreeAdminDirInCommonDir(target, resolveRepoCommonGitDir(safeRepoRoot));
    if (adminDir === null) throw new Error(`The worktree ${target} was not removed, because what Git keeps about it was not found`);
    if (found.folder === 'own') rmSync(target, { recursive: true, force: true });
    // `git worktree prune` would also take every other worktree whose folder is away at the moment, on a disk that is not there.
    rmSync(adminDir, { recursive: true, force: true });
    return;
  }
  // Without `--force` Git keeps every worktree that has submodules, also when nothing is only in them. A second one is for a locked worktree.
  const res = await git(
    safeRepoRoot,
    ['worktree', 'remove', '--force', ...(options?.evenLocked ? ['--force'] : []), '--', target],
    { ...c, filesWorktree: target },
  );
  if (!res.ok) {
    throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
  }
}

function truncateUtf8ToByteBudget(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = buf[end - 1]!;
    const expectedLen =
      (lead & 0x80) === 0 ? 1
      : (lead & 0xe0) === 0xc0 ? 2
      : (lead & 0xf0) === 0xe0 ? 3
      : (lead & 0xf8) === 0xf0 ? 4
      : 1;
    if (end - 1 + expectedLen > maxBytes) {
      end -= 1;
    }
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * Compute a bounded diff summary and unified diff for a worktree relative to its merge-base
 * with `repoRoot`, including tracked changes and an untracked-file summary.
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

  let baseRef = EMPTY_TREE_SHA;
  if (repoHeadRes.ok && wtHeadRes.ok) {
    const repoHead = repoHeadRes.stdout.trim();
    const wtHead = wtHeadRes.stdout.trim();
    const mbRes = await git(safeWorktreePath, ['merge-base', repoHead, wtHead], c);
    baseRef = mbRes.ok && mbRes.stdout.trim() ? mbRes.stdout.trim() : wtHead;
  } else if (wtHeadRes.ok) {
    baseRef = wtHeadRes.stdout.trim();
  }

  // Of a submodule, the diff shows that it is at another commit. That is all a merge takes along.
  const diff = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short'];
  const [statRes, diffRes, namesRes, untrackedRes] = await Promise.all([
    git(safeWorktreePath, [...diff, '--stat', baseRef], c),
    git(safeWorktreePath, [...diff, '--src-prefix=a/', '--dst-prefix=b/', baseRef], { ...c, maxOutputBytes: maxDiffBytes + 1 }),
    git(safeWorktreePath, [...diff, '--name-only', '-z', baseRef], { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES }),
    git(safeWorktreePath, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES }),
  ]);

  if (!statRes.ok) {
    throw new Error(`diffWorktree stat failed: ${statRes.stderr.trim() || statRes.stdout.trim()}`);
  }
  if (!diffRes.ok) {
    throw new Error(`diffWorktree diff failed: ${diffRes.stderr.trim() || diffRes.stdout.trim()}`);
  }
  if (!namesRes.ok || namesRes.truncated) {
    throw new Error(`diffWorktree name-only failed${namesRes.truncated ? ' (output truncated)' : ''}: ${namesRes.stderr.trim() || namesRes.stdout.trim()}`);
  }
  if (!untrackedRes.ok || untrackedRes.truncated) {
    throw new Error(`diffWorktree untracked scan failed${untrackedRes.truncated ? ' (output truncated)' : ''}: ${untrackedRes.stderr.trim() || untrackedRes.stdout.trim()}`);
  }

  const trackedFiles = namesRes.stdout.split('\0').filter(Boolean);
  const untrackedFiles = untrackedRes.stdout.split('\0').filter(Boolean);
  const changedFiles = [...new Set([...trackedFiles, ...untrackedFiles])];

  let diffStat = statRes.stdout.trimEnd();
  if (untrackedFiles.length > 0) {
    const untrackedStatBlock = `Untracked files (${untrackedFiles.length}):\n${untrackedFiles.map((f) => `  ${f}`).join('\n')}`;
    diffStat = diffStat ? `${diffStat}\n${untrackedStatBlock}` : untrackedStatBlock;
  }

  let rawUnified = diffRes.stdout;
  if (!diffRes.truncated && untrackedFiles.length > 0) {
    const untrackedDiffBlock = `# Untracked files (${untrackedFiles.length}):\n${untrackedFiles.map((f) => `#   ${f}`).join('\n')}\n`;
    if (rawUnified) {
      rawUnified = rawUnified.endsWith('\n') ? `${rawUnified}${untrackedDiffBlock}` : `${rawUnified}\n${untrackedDiffBlock}`;
    } else {
      rawUnified = untrackedDiffBlock;
    }
  }

  const bounded = truncateUtf8ToByteBudget(rawUnified, maxDiffBytes);
  return {
    diffStat,
    unifiedDiff: bounded.text,
    changedFiles,
    truncated: diffRes.truncated || bounded.truncated,
  };
}

async function resolveFallbackCommitIdentityEnv(cwd: string, containment?: VcsContainmentOptions): Promise<Record<string, string> | undefined> {
  const c = pickContainment(containment);
  const [nameRes, emailRes] = await Promise.all([
    git(cwd, ['config', '--get', 'user.name'], c),
    git(cwd, ['config', '--get', 'user.email'], c),
  ]);
  const env: Record<string, string> = {};
  if (!nameRes.ok || !nameRes.stdout.trim()) {
    env['GIT_AUTHOR_NAME'] = process.env['GIT_AUTHOR_NAME'] || 'GoodVibes';
    env['GIT_COMMITTER_NAME'] = process.env['GIT_COMMITTER_NAME'] || 'GoodVibes';
  }
  if (!emailRes.ok || !emailRes.stdout.trim()) {
    env['GIT_AUTHOR_EMAIL'] = process.env['GIT_AUTHOR_EMAIL'] || 'goodvibes@goodvibes.local';
    env['GIT_COMMITTER_EMAIL'] = process.env['GIT_COMMITTER_EMAIL'] || 'goodvibes@goodvibes.local';
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

async function collectUnmergedConflictFiles(cwd: string, containment?: VcsContainmentOptions): Promise<readonly string[]> {
  const res = await git(cwd, ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--name-only', '--diff-filter=U', '-z'], pickContainment(containment));
  if (!res.ok) return [];
  return [...new Set(res.stdout.split('\0').filter(Boolean))];
}

async function removeSquashMsgIfPresent(cwd: string, containment?: VcsContainmentOptions): Promise<void> {
  const squashMsgPathRes = await git(cwd, ['rev-parse', '--git-path', 'SQUASH_MSG'], pickContainment(containment));
  if (squashMsgPathRes.ok && squashMsgPathRes.stdout.trim()) {
    try { rmSync(resolve(cwd, squashMsgPathRes.stdout.trim()), { force: true }); } catch { /* ignore */ }
  }
}

async function cleanupFailedMergeState(cwd: string, headBefore: string, repoWasVerifiedClean: boolean, containment?: VcsContainmentOptions): Promise<void> {
  const c = pickContainment(containment);
  await removeSquashMsgIfPresent(cwd, c);
  const mergeHeadRes = await git(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c);
  if (mergeHeadRes.ok) {
    const abortRes = await git(cwd, ['merge', '--abort'], c);
    if (abortRes.ok) {
      const remaining = await collectUnmergedConflictFiles(cwd, c);
      if (remaining.length === 0) return;
    }
  }
  // Never run destructive resets over a repository whose working tree/index was not verified clean before merge!
  if (!repoWasVerifiedClean) {
    return;
  }
  const [headNowRes, unstagedClean, stagedClean, remainingBeforeReset] = await Promise.all([
    git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], c),
    git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--quiet'], c),
    git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--cached', '--quiet'], c),
    collectUnmergedConflictFiles(cwd, c),
  ]);
  const stillHasMergeHeadBefore = (await git(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c)).ok;
  if (
    !stillHasMergeHeadBefore
    && remainingBeforeReset.length === 0
    && unstagedClean.ok
    && stagedClean.ok
    && headNowRes.ok
    && headNowRes.stdout.trim() === headBefore
  ) {
    return;
  }
  const resetMergeRes = await git(cwd, ['reset', '--merge', headBefore], c);
  const stillHasMergeHead = (await git(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c)).ok;
  const remaining = await collectUnmergedConflictFiles(cwd, c);
  if (!resetMergeRes.ok || stillHasMergeHead || remaining.length > 0) {
    await git(cwd, ['reset', '--hard', headBefore], c);
  }
  await removeSquashMsgIfPresent(cwd, c);
}

/**
 * Gets ready to undo a merge should it fail. When a filter of the repository fails halfway, Git cannot put the files
 * back that go through it, so in a repository with filters of its own they are kept as they are first.
 */
async function prepareMergeCleanup(repoRoot: string, headBefore: string, c: VcsContainmentOptions): Promise<() => Promise<void>> {
  const withFilters: string[] = [];
  buildHardenedGitArgs(repoRoot, [], {
    onRepository: ({ layout, repoFilters }) => {
      if (repoFilters.length > 0 && layout.worktreeRoot) withFilters.push(layout.worktreeRoot);
    },
  });
  const top = withFilters[0];
  let before: CheckpointRecord | undefined;
  if (top !== undefined) {
    before = await createHiddenCheckpoint({ ...c, cwd: top, sessionId: 'merge', turnNumber: 0 }).catch(() => undefined);
    if (before?.refName) await git(repoRoot, ['update-ref', '-d', before.refName], c);
  }
  return async () => {
    await cleanupFailedMergeState(repoRoot, headBefore, true, c);
    if (top === undefined || !before) return;
    const left = await git(repoRoot, ['status', '--ignore-submodules=all', '--porcelain', '--untracked-files=no', '-z'], c);
    if (left.ok && !left.stdout) return;
    await restoreHiddenCheckpoint({
      ...c, cwd: top, checkpoint: before, cleanUntracked: false, skipSafetyCheckpoint: true,
    });
  };
}

/**
 * Safely merge a worktree branch into `repoRoot`. Requires a clean tracked working tree/index
 * in `repoRoot` so uncommitted or staged user work can never be wiped by merge cleanup or
 * accidentally folded into a squash commit.
 */
export async function mergeWorktreeBranch(
  repoRoot: string,
  branchName: string,
  opts?: MergeWorktreeBranchOptions,
): Promise<MergeWorktreeBranchResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const safeBranch = assertSafeGitRef(branchName, 'branchName');
  const strategy = opts?.strategy ?? 'merge';
  if (strategy !== 'ff-only' && strategy !== 'merge' && strategy !== 'squash') {
    throw new Error(`Invalid merge strategy: "${String(strategy)}"`);
  }

  const headBeforeRes = await git(safeRepoRoot, ['rev-parse', '--verify', 'HEAD'], c);
  if (!headBeforeRes.ok || !headBeforeRes.stdout.trim()) {
    return {
      ok: false,
      conflictFiles: [],
      error: `Repository has no valid HEAD commit: ${headBeforeRes.stderr.trim() || headBeforeRes.stdout.trim()}`,
    };
  }
  const headBefore = headBeforeRes.stdout.trim();

  // Fail closed if repoRoot already has an in-progress merge or uncommitted/staged tracked changes.
  const existingMergeHead = await git(safeRepoRoot, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c);
  if (existingMergeHead.ok) {
    return {
      ok: false,
      conflictFiles: await collectUnmergedConflictFiles(safeRepoRoot, c),
      error: 'Refused to merge into repository with an in-progress merge (MERGE_HEAD present).',
    };
  }
  const dirtyStatusRes = await git(
    safeRepoRoot,
    ['-c', 'core.quotepath=false', 'status', '--ignore-submodules=all', '--porcelain', '--untracked-files=no', '-z'],
    { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES },
  );
  if (!dirtyStatusRes.ok || dirtyStatusRes.truncated) {
    return {
      ok: false,
      conflictFiles: [],
      error: `Failed to verify clean repository state before merge${dirtyStatusRes.truncated ? ' (status output truncated)' : ''}: ${dirtyStatusRes.stderr.trim() || dirtyStatusRes.stdout.trim()}`,
    };
  }
  if (dirtyStatusRes.stdout.length > 0) {
    return {
      ok: false,
      conflictFiles: [],
      error: 'Refused to merge into dirty repository root: commit, stash, or discard staged/unstaged changes first.',
    };
  }

  const branchCheckRes = await git(safeRepoRoot, ['rev-parse', '--verify', `${safeBranch}^{commit}`], c);
  if (!branchCheckRes.ok) {
    return {
      ok: false,
      conflictFiles: [],
      error: `Branch "${safeBranch}" not found: ${branchCheckRes.stderr.trim() || branchCheckRes.stdout.trim()}`,
    };
  }

  const currentBranchRes = await git(safeRepoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], c);
  const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout.trim() : '';
  const branchMergeOptOverride: string[] =
    currentBranch.length > 0 && !/[=\0\r\n]/.test(currentBranch)
      ? ['-c', `branch.${currentBranch}.mergeOptions=`]
      : [];

  const identityEnv = await resolveFallbackCommitIdentityEnv(safeRepoRoot, c);
  const execOpts: GitExecOptions = { ...c, ...(identityEnv ? { env: identityEnv } : {}) };
  const cleanup = await prepareMergeCleanup(safeRepoRoot, headBefore, c);

  if (strategy === 'ff-only') {
    const res = await git(safeRepoRoot, [...branchMergeOptOverride, 'merge', '--no-gpg-sign', '--ff-only', safeBranch], execOpts);
    if (res.ok) {
      const headAfter = await git(safeRepoRoot, ['rev-parse', 'HEAD'], c);
      return { ok: true, mergedCommit: headAfter.stdout.trim() };
    }
    const conflictFiles = await collectUnmergedConflictFiles(safeRepoRoot, c);
    await cleanup();
    return {
      ok: false,
      conflictFiles,
      error: (res.stderr || res.stdout).trim() || `Fast-forward merge of "${safeBranch}" failed`,
    };
  }

  if (strategy === 'merge') {
    const customMsg = opts?.commitMessage?.trim();
    const mergeArgs = customMsg
      ? [...branchMergeOptOverride, '-c', 'merge.ff=true', 'merge', '--no-gpg-sign', '--commit', '--no-squash', '-m', customMsg, safeBranch]
      : [...branchMergeOptOverride, '-c', 'merge.ff=true', 'merge', '--no-gpg-sign', '--commit', '--no-squash', '--no-edit', safeBranch];
    const res = await git(safeRepoRoot, mergeArgs, execOpts);
    if (res.ok) {
      const lingeringMergeHead = await git(safeRepoRoot, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], c);
      if (lingeringMergeHead.ok) {
        await cleanup();
        return {
          ok: false,
          conflictFiles: [],
          error: `Merge of "${safeBranch}" did not finalize cleanly (MERGE_HEAD still present)`,
        };
      }
      const headAfter = await git(safeRepoRoot, ['rev-parse', 'HEAD'], c);
      return { ok: true, mergedCommit: headAfter.stdout.trim() };
    }
    const conflictFiles = await collectUnmergedConflictFiles(safeRepoRoot, c);
    await cleanup();
    return {
      ok: false,
      conflictFiles,
      error: (res.stderr || res.stdout).trim() || `Merge of "${safeBranch}" failed`,
    };
  }

  // strategy === 'squash'
  const squashRes = await git(safeRepoRoot, [...branchMergeOptOverride, '-c', 'merge.ff=true', 'merge', '--no-gpg-sign', '--squash', safeBranch], execOpts);
  if (!squashRes.ok) {
    const conflictFiles = await collectUnmergedConflictFiles(safeRepoRoot, c);
    await cleanup();
    return {
      ok: false,
      conflictFiles,
      error: (squashRes.stderr || squashRes.stdout).trim() || `Squash merge of "${safeBranch}" failed`,
    };
  }

  const stagedQuiet = await git(safeRepoRoot, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--cached', '--quiet'], c);
  if (stagedQuiet.ok) {
    await removeSquashMsgIfPresent(safeRepoRoot, c);
    return { ok: true, mergedCommit: headBefore };
  }

  const commitMsg = opts?.commitMessage?.trim() || `Squash merge branch '${safeBranch}'`;
  const commitRes = await git(safeRepoRoot, ['commit', '--no-gpg-sign', '-m', commitMsg], execOpts);
  if (!commitRes.ok) {
    await cleanup();
    return {
      ok: false,
      conflictFiles: [],
      error: (commitRes.stderr || commitRes.stdout).trim() || `Squash commit for "${safeBranch}" failed`,
    };
  }
  const headAfter = await git(safeRepoRoot, ['rev-parse', 'HEAD'], c);
  return { ok: true, mergedCommit: headAfter.stdout.trim() };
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
const WORKTREE_ACTIVITY_MAX_DEPTH = 6;
const WORKTREE_ACTIVITY_MAX_ENTRIES = 2_000;

function getManagedWorktreeActivityMs(worktreePath: string, expectedCommonGitDir?: string): number {
  let latestMs = 0;
  const recordMtime = (p: string): void => {
    try {
      const st = lstatSync(p);
      if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
    } catch {
      // ignore missing path
    }
  };

  recordMtime(worktreePath);
  const adminDir = worktreeAdminDir(worktreePath, expectedCommonGitDir);
  if (adminDir) {
    recordMtime(adminDir);
    recordMtime(join(adminDir, PRODUCT_WORKTREE_MARKER_FILE));
    recordMtime(join(adminDir, 'index'));
    recordMtime(join(adminDir, 'HEAD'));
    recordMtime(join(adminDir, 'ORIG_HEAD'));
    recordMtime(join(adminDir, 'FETCH_HEAD'));
    recordMtime(join(adminDir, 'logs', 'HEAD'));
  }

  // Bounded walk of worktree files/subdirectories so edits inside nested dirs prevent premature pruning.
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > WORKTREE_ACTIVITY_MAX_DEPTH || visited >= WORKTREE_ACTIVITY_MAX_ENTRIES) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (visited >= WORKTREE_ACTIVITY_MAX_ENTRIES) return;
      if (WORKTREE_ACTIVITY_SKIP_DIRS.has(name)) continue;
      visited += 1;
      const full = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
      if (!st.isSymbolicLink() && st.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(worktreePath, 0);
  return latestMs;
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

    if (minAgeMs > 0) {
      const activityMs = getManagedWorktreeActivityMs(wtPath, expectedCommonGitDir);
      if (activityMs > 0 && nowMs - activityMs < minAgeMs) { skippedTooNewPaths.push(wtPath); continue; }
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

/**
 * Prune expired and excess hidden checkpoint refs (`refs/goodvibes/checkpoints/*`),
 * retaining the newest `maxRefsPerSession` per session and `maxTotalRefs` overall
 * within `maxAgeMs`.
 */
export async function pruneHiddenCheckpoints(
  repoRoot: string,
  opts?: PruneHiddenCheckpointsOptions,
): Promise<PruneHiddenCheckpointsResult> {
  const c = pickContainment(opts);
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const maxRefsPerSession = opts?.maxRefsPerSession ?? DEFAULT_CHECKPOINT_MAX_REFS_PER_SESSION;
  const maxTotalRefs = opts?.maxTotalRefs ?? DEFAULT_CHECKPOINT_MAX_TOTAL_REFS;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_CHECKPOINT_MAX_AGE_MS;
  const nowMs = opts?.nowMs ?? Date.now();

  if (!Number.isInteger(maxRefsPerSession) || maxRefsPerSession < 0) {
    throw new Error(`Invalid maxRefsPerSession: ${String(maxRefsPerSession)}`);
  }
  if (!Number.isInteger(maxTotalRefs) || maxTotalRefs < 0) {
    throw new Error(`Invalid maxTotalRefs: ${String(maxTotalRefs)}`);
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error(`Invalid maxAgeMs: ${String(maxAgeMs)}`);
  }
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid nowMs: ${String(nowMs)}`);
  }

  const prefix = 'refs/goodvibes/checkpoints/';
  const listRes = await git(safeRepoRoot, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%09%(committerdate:unix)%09%(objectname)',
    'refs/goodvibes/checkpoints',
  ], { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
  if (!listRes.ok) {
    throw new Error(`Failed to list hidden checkpoints: ${listRes.stderr.trim() || listRes.stdout.trim()}`);
  }
  if (listRes.truncated) {
    throw new Error('Failed to prune hidden checkpoints: checkpoint ref listing exceeded output limit and was truncated.');
  }

  interface CheckpointRefEntry {
    readonly refName: string;
    readonly sessionKey: string;
    readonly committerMs: number;
    readonly objectSha: string;
  }

  const entries: CheckpointRefEntry[] = [];
  for (const rawLine of listRes.stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const refName = parts[0] ?? '';
    const unixSecStr = parts[1] ?? '';
    const objectSha = parts[2] ?? '';
    if (!refName.startsWith(prefix) || /[\0\r\n\s]/.test(refName)) continue;

    const suffix = refName.slice(prefix.length);
    const slashIdx = suffix.indexOf('/');
    const sessionKey = slashIdx > 0 ? suffix.slice(0, slashIdx) : '__default__';
    const parsedSec = Number.parseInt(unixSecStr, 10);
    const committerMs = Number.isFinite(parsedSec) ? parsedSec * 1000 : 0;
    entries.push({ refName, sessionKey, committerMs, objectSha });
  }

  entries.sort((a, b) => (b.committerMs - a.committerMs) || b.refName.localeCompare(a.refName));

  const toDelete: CheckpointRefEntry[] = [];
  const keptPerSession = new Map<string, number>();
  let keptCount = 0;

  for (const entry of entries) {
    const isExpired = nowMs - entry.committerMs > maxAgeMs;
    const sessionCount = keptPerSession.get(entry.sessionKey) ?? 0;
    if (isExpired || sessionCount >= maxRefsPerSession || keptCount >= maxTotalRefs) {
      toDelete.push(entry);
    } else {
      keptPerSession.set(entry.sessionKey, sessionCount + 1);
      keptCount += 1;
    }
  }

  const deletedRefs: string[] = [];
  for (const entry of toDelete) {
    const args = entry.objectSha
      ? ['update-ref', '-d', entry.refName, entry.objectSha]
      : ['update-ref', '-d', entry.refName];
    const delRes = await git(safeRepoRoot, args, c);
    if (!delRes.ok) {
      throw new Error(`Failed to delete checkpoint ref "${entry.refName}": ${delRes.stderr.trim() || delRes.stdout.trim()}`);
    }
    deletedRefs.push(entry.refName);
  }

  return { deletedRefs, keptCount };
}

function isProtectedEnvFile(relPath: string): boolean {
  const base = relPath.split('/').at(-1) ?? relPath;
  return base === '.env' || base.startsWith('.env.');
}

function removeEmptyParentDirs(workspaceRoot: string, relFilePath: string): void {
  const absRoot = resolve(workspaceRoot);
  let cur = dirname(resolve(absRoot, relFilePath));
  while (cur !== absRoot) {
    const rel = relative(absRoot, cur);
    const relLower = rel.toLowerCase();
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel) || relLower === '.git' || relLower.startsWith('.git/')) break;
    try {
      const entries = readdirSync(cur);
      if (entries.length > 0) break;
      rmdirSync(cur);
    } catch {
      break;
    }
    cur = dirname(cur);
  }
}

function sanitizeCheckpointSessionSegment(sessionId: string): string {
  let seg = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  seg = seg.replace(/\.{2,}/g, '_');
  seg = seg.replace(/^\.+|\.+$/g, '_');
  if (/\.lock$/i.test(seg)) {
    seg = `${seg.slice(0, -5)}_lock`;
  }
  if (!seg || seg === '.' || seg === '..') {
    seg = 'session';
  }
  if (seg.length > 128) {
    seg = seg.slice(0, 128).replace(/\.+$/g, '_');
    if (/\.lock$/i.test(seg)) {
      seg = `${seg.slice(0, -5)}_lock`;
    }
  }
  return seg;
}

// HFS+ ignorable codepoints stripped during path comparison (CVE-2014-9390 / Git `is_hfs_dotgit`)
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

function isDotGitSegmentAlias(segment: string): boolean {
  const withoutHfsIgnorables = segment.replace(HFS_IGNORABLE_RE, '');
  // Strip NTFS alternate data stream suffix (`:stream`) and trailing dots/spaces (`is_ntfs_dotgit`)
  const ntfsStreamBase = withoutHfsIgnorables.split(':', 1)[0] ?? withoutHfsIgnorables;
  const normalized = ntfsStreamBase.replace(/[. ]+$/, '').toLowerCase();
  return normalized === '.git' || /^git~\d+$/.test(normalized);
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

function hasSafeRealAncestors(absRoot: string, relCheck: string | Buffer): boolean {
  const name = typeof relCheck === 'string' ? Buffer.from(relCheck, 'utf8') : relCheck;
  for (let at = name.indexOf('/'); at >= 0; at = name.indexOf('/', at + 1)) {
    try {
      const ancStat = lstatSync(Buffer.concat([Buffer.from(`${absRoot}/`), name.subarray(0, at)]));
      if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Repositories inside the project that the project itself does not track, as paths from the repository's top. */
export async function listUntrackedRepositories(cwd: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  const res = await git(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/'], {
    ...c,
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  });
  if (!res.ok || res.truncated) return [];
  return res.stdout.split('\0').filter((path) => path.endsWith('/')).map((path) => path.replace(/\/+$/, ''));
}

/** Files of the last commit below `cwd`, as paths from there. Empty before the first commit. */
async function listCommittedFiles(cwd: string, c: VcsContainmentOptions): Promise<ReadonlySet<string>> {
  const head = await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], c);
  if (!head.ok) return new Set();
  const res = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], {
    ...c,
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  });
  if (!res.ok || res.truncated) {
    throw new Error(`Checkpoint restore failed to list committed files: ${res.truncated ? 'too many files' : res.stderr || res.stdout}`);
  }
  return new Set(res.stdout.split('\0').filter(Boolean));
}

/** Files below `cwd` that Git tracks although they are ignored: committed ones, and ones staged with `git add -f`. */
export async function listIgnoredTrackedFiles(cwd: string, options: GitExecOptions): Promise<readonly string[]> {
  const res = await git(cwd, ['ls-files', '--cached', '--ignored', '--exclude-standard', '--stage', '-z'], {
    ...options,
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  });
  if (!res.ok || res.truncated) {
    throw new Error(`Checkpoint failed to list ignored files: ${res.truncated ? 'too many files' : res.stderr || res.stdout}`);
  }
  const files = res.stdout.split('\0').filter((entry) => entry && !entry.startsWith('160000 '));
  return [...new Set(files.map((entry) => entry.slice(entry.indexOf('\t') + 1)))];
}

/**
 * What a restore of `commit` clears away or writes over that the index of a checkpoint (in `options`) does not hold: ignored
 * files in a folder that has taken the place of a file, or in the place of a file or folder themselves.
 */
async function listIgnoredFilesInTheWay(cwd: string, commit: string, options: GitExecOptions): Promise<readonly string[]> {
  const list = async (args: readonly string[]): Promise<readonly string[]> => {
    const res = await git(cwd, args, { ...options, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
    if (!res.ok || res.truncated) {
      throw new Error(`Checkpoint failed to list the files to restore: ${res.truncated ? 'too many files' : res.stderr || res.stdout}`);
    }
    return res.stdout.split('\0').filter(Boolean);
  };
  const [stored, target] = await Promise.all([list(['ls-files', '--cached', '-z']), list(['ls-tree', '-r', '-z', commit])]);
  const isStored = new Set(stored);
  const inTheWay = new Set<string>();
  const filesIn = (folder: string): readonly string[] =>
    readdirSync(join(cwd, folder), { withFileTypes: true }).flatMap((entry) => {
      const path = `${folder}/${entry.name}`;
      return entry.isDirectory() ? filesIn(path) : [path];
    });
  const known = new Map<string, 'folder' | 'file' | 'nothing'>();
  const whatIsAt = (path: string): 'folder' | 'file' | 'nothing' => {
    let what = known.get(path);
    if (what === undefined) {
      const st = look(join(cwd, path));
      what = st ? (st.isDirectory() ? 'folder' : 'file') : 'nothing';
      known.set(path, what);
    }
    return what;
  };
  for (const entry of target) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (isStored.has(path) || !isSafeRepoRelativePath(cwd, path)) continue;
    let at = '';
    for (const part of path.split('/')) {
      at = at ? `${at}/${part}` : part;
      if (whatIsAt(at) !== 'folder') break;
    }
    if (whatIsAt(at) === 'file') {
      inTheWay.add(at);
    } else if (whatIsAt(at) === 'folder' && !entry.startsWith('160000 ')) {
      // The folder of a submodule, and one with repositories in it, stay as they are.
      if (!isRepositoryDir(join(cwd, at)) && findRepositoriesBelow(cwd, at).length === 0) for (const file of filesIn(at)) inTheWay.add(file);
    }
  }
  return [...inTheWay].filter((path) => !isStored.has(path));
}

/** What is at a path itself, a link included. */
function look(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** What paths in the folder `cwd` begin with at the top of its repository: nothing, or the folder with a slash. */
function prefixOf(cwd: string): string {
  const { worktreeRoot } = discoverRepoLayout(cwd);
  const folder = worktreeRoot === undefined ? '' : relative(realpathSync(worktreeRoot), realpathSync(cwd));
  return folder && `${folder}/`;
}

/** Files of `commit` that are not there now and that the ignore rules of now pass over, as paths from the top of the repository. */
async function listIgnoredFilesNotThere(top: string, commit: string, tmpDir: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  const options: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'next-index') }, extraRwBinds: [tmpDir], exactFiles: true };
  const res = await git(top, ['read-tree', commit], options);
  if (!res.ok) throw new Error(`Checkpoint read-tree failed: ${res.stderr || res.stdout}`);
  return (await listIgnoredTrackedFiles(top, options)).filter((path) => !look(join(top, path)));
}

/** `git add -A` passes over ignored files, also those that are staged. This adds them, as they are now, to the index in `options`. */
export async function addIgnoredFiles(cwd: string, ignored: readonly string[], tmpDir: string, options: GitExecOptions): Promise<void> {
  if (ignored.length === 0) return;
  const stored = new Set(await listIgnoredTrackedFiles(cwd, options));
  const nested = createNestedRepositoryLookup(cwd);
  const isThere = (path: string): boolean => {
    try {
      return !lstatSync(join(cwd, path)).isDirectory() && hasSafeRealAncestors(cwd, path) && nested.around(path) === undefined;
    } catch {
      return false;
    }
  };
  const list = join(tmpDir, 'ignored-files');
  let files = [...new Set(ignored)].filter((path) => !stored.has(path) && isThere(path));
  while (files.length > 0) {
    writeFileSync(list, files.join('\0'));
    const res = await git(cwd, ['--literal-pathspecs', 'add', '--force', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], options);
    if (res.ok) return;
    // Git refuses them all when one was deleted just now.
    const left = files.filter(isThere);
    if (left.length === files.length) throw new Error(`Checkpoint add failed: ${res.stderr || res.stdout}`);
    files = left;
  }
}

/**
 * The index of the last checkpoint stays in the Git folder of the worktree, so that the next one reads only the files
 * that have changed since. The user's own can't serve for that: files in there can be marked so that Git keeps quiet
 * about them, or have gone through a filter. With the sandbox and without, other filters apply.
 */
function lastCheckpointIndex(cwd: string, c: VcsContainmentOptions): string | undefined {
  const { gitDir } = discoverRepoLayout(cwd);
  return gitDir === undefined || canBeSparse(cwd) ? undefined : join(gitDir, isGitContained(c) ? 'gv-checkpoint-index' : 'gv-checkpoint-index-uncontained');
}

/** Fills the index of a checkpoint with the files of the last commit. */
async function beginCheckpointIndex(cwd: string, commit: string, last: string | undefined, index: string, options: GitExecOptions): Promise<void> {
  let isThere = false;
  try {
    if (last !== undefined) {
      // Git never writes into an index but puts a new one in its place. As a link it also keeps its time, by which Git
      // tells whether a file can have changed after it was read.
      linkSync(last, index);
      isThere = lstatSync(index).isFile();
    }
  } catch {
    // This is the first checkpoint, or the disk has no links.
  }
  if (isThere && (await git(cwd, ['read-tree', '--reset', commit], options)).ok) return;
  rmSync(index, { force: true });
  const res = await git(cwd, ['read-tree', commit], options);
  if (!res.ok) throw new Error(`Checkpoint read-tree failed: ${res.stderr || res.stdout}`);
}

/**
 * Create a hidden-ref checkpoint (`refs/goodvibes/checkpoints/<session>/<id>`)
 * using a temporary git index so user branch history and staged index are never polluted.
 */
export async function createHiddenCheckpoint(input: {
  readonly cwd: string;
  readonly sessionId: string;
  readonly turnNumber: number;
  readonly turnId?: string | undefined;
  readonly label?: string | undefined;
  /** The commit that is restored next. Ignored files that it would clear away or write over are saved as well. */
  readonly beforeRestoring?: string | undefined;
} & VcsContainmentOptions): Promise<CheckpointRecord> {
  const c = pickContainment(input);
  const safeCwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  const id = `cp_${randomUUID().slice(0, 12)}`;
  const safeSession = sanitizeCheckpointSessionSegment(input.sessionId);
  const refName = `refs/goodvibes/checkpoints/${safeSession}/${id}`;
  const headRes = await git(safeCwd, ['rev-parse', 'HEAD'], c);
  const parentSha = headRes.ok ? headRes.stdout.trim() : '';

  const tmpDir = await createTempCheckpointIndexDir(safeCwd, c);
  const tmpIndex = join(tmpDir, 'index');
  const indexEnv = { GIT_INDEX_FILE: tmpIndex };
  const indexExecOpts: GitExecOptions = { ...c, env: indexEnv, extraRwBinds: [tmpDir], exactFiles: true };
  const commitIdentityEnv: Record<string, string> = {
    GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] || 'GoodVibes Checkpoint',
    GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] || 'checkpoint@goodvibes.local',
    GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] || 'GoodVibes Checkpoint',
    GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] || 'checkpoint@goodvibes.local',
  };
  try {
    const last = lastCheckpointIndex(safeCwd, c);
    const top = discoverRepoLayout(safeCwd).worktreeRoot ?? safeCwd;
    const [ignoredFiles, rules] = await Promise.all([
      listIgnoredTrackedFiles(safeCwd, c),
      readIgnoreRules(top, c),
      parentSha ? beginCheckpointIndex(safeCwd, parentSha, last, tmpIndex, indexExecOpts) : undefined,
    ]);
    await keepLeftOutFiles(safeCwd, c, indexExecOpts, true);
    // Without `--ignore-errors` Git refuses the whole project over one file that can't be read.
    const addRes = await git(safeCwd, ['add', '-A', '--ignore-errors'], { ...indexExecOpts, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
    const leftOut = findLeftOut(top, addRes);
    if (!leftOut) throw new Error(`Checkpoint add failed: ${addRes.stderr || addRes.stdout}`);
    for (const names of inCalls(leftOut.map((path) => [path]))) {
      // Nor does it hold what they were like in the last commit.
      const removed = await git(top, ['--literal-pathspecs', 'rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--', ...names], indexExecOpts);
      if (!removed.ok) throw new Error(`Checkpoint rm failed: ${removed.stderr || removed.stdout}`);
    }
    const [inTheWay, notThere] = input.beforeRestoring
      ? await Promise.all([
          listIgnoredFilesInTheWay(safeCwd, input.beforeRestoring, indexExecOpts),
          listIgnoredFilesNotThere(top, input.beforeRestoring, tmpDir, c),
        ])
      : [[], []];
    const unreadable = ignoredFiles.filter((path) => !isReadable(join(safeCwd, path)));
    await addIgnoredFiles(safeCwd, [...ignoredFiles, ...inTheWay].filter((path) => !unreadable.includes(path)), tmpDir, indexExecOpts);
    const notes = await storeNotes(top, {
      ...rules,
      notHeld: [...leftOut.filter((path) => existsSync(join(top, path))), ...unreadable.map((path) => prefixOf(safeCwd) + path)],
      notThere,
    }, c);
    const treeRes = await git(safeCwd, ['write-tree'], indexExecOpts);
    if (!treeRes.ok) {
      throw new Error(`Checkpoint write-tree failed: ${treeRes.stderr || treeRes.stdout}`);
    }
    try {
      if (last !== undefined) renameSync(tmpIndex, last);
    } catch {
      // The next checkpoint reads all files again.
    }
    const treeSha = treeRes.stdout.trim();
    const commitArgs = ['commit-tree', treeSha, '-m', input.label ?? `GoodVibes checkpoint turn ${input.turnNumber}`];
    if (parentSha) commitArgs.push('-p', parentSha);
    commitArgs.push('-p', notes);
    const commitRes = await git(safeCwd, commitArgs, { ...c, env: commitIdentityEnv });
    if (!commitRes.ok) {
      throw new Error(`Checkpoint commit-tree failed: ${commitRes.stderr || commitRes.stdout}`);
    }
    const commitSha = commitRes.stdout.trim();
    const upd = await git(safeCwd, ['update-ref', refName, commitSha], c);
    if (!upd.ok) {
      throw new Error(`Checkpoint update-ref failed: ${upd.stderr || upd.stdout}`);
    }
    const statRes = parentSha
      ? await git(safeCwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--submodule=short', '--stat', parentSha, commitSha, '--', '.'], c)
      : { stdout: '' };
    const filesChanged = statRes.stdout.split('\n').filter((l) => l.includes('|')).length;
    return {
      id,
      sessionId: input.sessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      refName,
      commitSha,
      label: input.label ?? `Turn ${input.turnNumber} (${filesChanged} files changed)`,
      createdAt: Date.now(),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Restore a hidden checkpoint synchronized with the driver conversation rollback.
 * Takes a pre-restore safety checkpoint (reversible rewind), restores the target tree
 * through an isolated temporary index so the user's real `.git/index` is NEVER clobbered,
 * and removes both tracked/staged and untracked files added after the checkpoint.
 */
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

export async function restoreHiddenCheckpoint(input: {
  readonly cwd: string;
  readonly checkpoint: CheckpointRecord;
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
  readonly cleanUntracked?: boolean | undefined;
  readonly skipSafetyCheckpoint?: boolean | undefined;
  readonly keepSafetyCheckpoints?: KeepSafetyCheckpoints | undefined;
} & VcsContainmentOptions): Promise<RollbackSyncResult> {
  const c = pickContainment(input);
  const safeCwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  if (!COMMIT_SHA_RE.test(input.checkpoint.commitSha)) {
    throw new Error(`Invalid checkpoint commitSha: "${input.checkpoint.commitSha}"`);
  }

  // 1. Validate repository, checkpoint commit, subdirectory prefix, and untruncated file listings
  //    BEFORE invoking irreversible driver rollback or mutating the working tree.
  const [commitVerifyRes, prefixRes] = await Promise.all([
    git(safeCwd, ['rev-parse', '--verify', `${input.checkpoint.commitSha}^{commit}`], c),
    git(safeCwd, ['rev-parse', '--show-prefix'], c),
  ]);
  if (!commitVerifyRes.ok) {
    throw new Error(`Checkpoint commit "${input.checkpoint.commitSha}" not found: ${commitVerifyRes.stderr || commitVerifyRes.stdout}`);
  }
  if (!prefixRes.ok) {
    throw new Error(`Checkpoint restore failed to inspect repository prefix: ${prefixRes.stderr || prefixRes.stdout}`);
  }
  const repoPrefix = prefixRes.stdout.replace(/\r?\n$/, '');
  const absRoot = resolve(safeCwd);

  const targetTreeRes = await git(
    safeCwd,
    ['-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', input.checkpoint.commitSha],
    { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES },
  );
  if (!targetTreeRes.ok) {
    throw new Error(`Checkpoint restore failed: ${targetTreeRes.stderr || targetTreeRes.stdout}`);
  }
  if (targetTreeRes.truncated) {
    throw new Error('Checkpoint restore aborted: target tree file listing exceeded output limit and was truncated.');
  }
  const targetFiles: string[] = [];
  const targetGitlinkSet = new Set<string>();
  const targetContent = new Map<string, string>();
  for (const rawEntry of targetTreeRes.stdout.split('\0')) {
    if (!rawEntry) continue;
    const tabIdx = rawEntry.indexOf('\t');
    if (tabIdx <= 0) {
      throw new Error(`Checkpoint restore failed to parse ls-tree entry: "${rawEntry}"`);
    }
    const meta = rawEntry.slice(0, tabIdx);
    const relTarget = rawEntry.slice(tabIdx + 1);
    if (!relTarget) continue;
    if (!isSafeRepoRelativePath(absRoot, relTarget)) {
      throw new Error(`Checkpoint restore refused unsafe target path: "${relTarget}"`);
    }
    const [mode, objType, sha] = meta.split(' ');
    targetFiles.push(relTarget);
    targetContent.set(relTarget, `${mode} ${sha}`);
    if (mode === '160000' || objType === 'commit') {
      targetGitlinkSet.add(relTarget);
    }
  }
  const targetFileSet = new Set(targetFiles);

  const trackedRes = await git(
    safeCwd,
    ['-c', 'core.quotepath=false', 'ls-files', '-v', '--stage', '-z'],
    { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES },
  );
  if (!trackedRes.ok) {
    throw new Error(`Checkpoint restore ls-files failed: ${trackedRes.stderr || trackedRes.stdout}`);
  }
  if (trackedRes.truncated) {
    throw new Error('Checkpoint restore aborted: tracked file listing exceeded output limit and was truncated.');
  }
  const trackedBefore: string[] = [];
  const trackedGitlinkSet = new Set<string>();
  for (const rawEntry of trackedRes.stdout.split('\0')) {
    if (!rawEntry) continue;
    const tabIdx = rawEntry.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rawEntry.slice(0, tabIdx);
    const relPath = rawEntry.slice(tabIdx + 1);
    if (!relPath) continue;
    const [, mode] = meta.split(' ');
    trackedBefore.push(relPath);
    if (mode === '160000') {
      trackedGitlinkSet.add(relPath);
    }
  }
  // Files that a sparse checkout leaves out stay out. One that was changed there when it was saved comes back.
  const staysOut = canBeSparse(safeCwd)
    ? [...filesHiddenFromStatus(safeCwd, trackedRes.stdout).leftOut].flatMap(([path, content]) => (targetContent.get(path) === content ? [path] : []))
    : [];

  let untrackedBefore: string[] = [];
  if (input.cleanUntracked !== false) {
    const untrackedRes = await git(
      safeCwd,
      ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES },
    );
    if (!untrackedRes.ok) {
      throw new Error(`Checkpoint restore untracked scan failed: ${untrackedRes.stderr || untrackedRes.stdout}`);
    }
    if (untrackedRes.truncated) {
      throw new Error('Checkpoint restore aborted: untracked file listing exceeded output limit and was truncated.');
    }
    // Preserve sensitive untracked .env / .env.* files
    untrackedBefore = untrackedRes.stdout.split('\0').filter((p) => Boolean(p) && !isProtectedEnvFile(p));
  }

  const beforeFiles = [...new Set([...trackedBefore, ...untrackedBefore])];

  // Repositories and linked worktrees inside the project are not part of it: checkpoints do not hold their
  // contents, so a rewind neither deletes nor writes anything in them. The exception is a file the project itself
  // has committed there (a repository made inside a tracked folder), which checkpoints do hold.
  const nested = createNestedRepositoryLookup(absRoot);
  const leftAlone = new Set<string>();
  const ignoredFiles = await listIgnoredTrackedFiles(safeCwd, c);
  const committed = ignoredFiles.length > 0 || [...beforeFiles, ...targetFiles].some((path) => nested.around(path) !== undefined)
    ? await listCommittedFiles(safeCwd, c)
    : new Set<string>();
  // An ignored file is left alone, also when it is staged.
  const ignoredStaged = new Set(ignoredFiles.filter((path) => !committed.has(path)));
  const shared = new Set([...committed].map((path) => nested.around(path)));
  const belongsToNested = (relPath: string): boolean => {
    const repository = nested.around(relPath);
    if (repository === undefined || committed.has(relPath)) return false;
    leftAlone.add(shared.has(repository) ? relPath : repository);
    return true;
  };
  const holdsRepositories = (relDir: string): boolean => {
    const own = nested.at(relDir);
    const found = own !== undefined ? [own] : findRepositoriesBelow(absRoot, relDir);
    for (const repository of found) leftAlone.add(repository);
    return found.length > 0;
  };

  // Prepare and validate the isolated temporary index BEFORE driver rollback so any git object error
  // aborts cleanly without desynchronizing conversation history.
  const tmpDir = await createTempCheckpointIndexDir(safeCwd, c);
  const tmpIndex = join(tmpDir, 'index');
  const indexEnv = { GIT_INDEX_FILE: tmpIndex };
  const indexExecOpts: GitExecOptions = { ...c, env: indexEnv, extraRwBinds: [tmpDir], exactFiles: true };
  let hasTargetSubtree = true;
  try {
    if (repoPrefix) {
      const prefixNoSlash = repoPrefix.replace(/\/+$/, '');
      const subTreeCheck = await git(safeCwd, ['cat-file', '-t', `${input.checkpoint.commitSha}:${prefixNoSlash}`], c);
      if (subTreeCheck.ok && subTreeCheck.stdout.trim() === 'tree') {
        const readTreeRes = await git(
          safeCwd,
          ['read-tree', `--prefix=${repoPrefix}`, `${input.checkpoint.commitSha}:${prefixNoSlash}`],
          indexExecOpts,
        );
        if (!readTreeRes.ok) {
          throw new Error(`Checkpoint restore read-tree failed: ${readTreeRes.stderr || readTreeRes.stdout}`);
        }
      } else {
        hasTargetSubtree = false;
      }
    } else {
      const readTreeRes = await git(safeCwd, ['read-tree', input.checkpoint.commitSha], indexExecOpts);
      if (!readTreeRes.ok) {
        throw new Error(`Checkpoint restore read-tree failed: ${readTreeRes.stderr || readTreeRes.stdout}`);
      }
    }

    // 2. Capture pre-restore safety checkpoint FIRST so every rewind is reversible ("restore-the-restore")
    //    and a file restore that fails partway can be undone.
    const safetyCheckpoint = input.skipSafetyCheckpoint
      ? undefined
      : {
          ...(await createHiddenCheckpoint({
            ...c,
            cwd: safeCwd,
            sessionId: input.checkpoint.sessionId,
            turnNumber: 0,
            label: `Pre-restore safety checkpoint before ${input.checkpoint.id}`,
            beforeRestoring: input.checkpoint.commitSha,
          })),
          repoPath: safeCwd,
        };
    if (safetyCheckpoint) input.keepSafetyCheckpoints?.([safetyCheckpoint]);

    // From that checkpoint Git knows which files are as they were already, and doesn't write them again below.
    const last = hasTargetSubtree ? lastCheckpointIndex(safeCwd, c) : undefined;
    if (last !== undefined) {
      rmSync(tmpIndex, { force: true });
      await beginCheckpointIndex(safeCwd, input.checkpoint.commitSha, last, tmpIndex, indexExecOpts);
    }

    // What is there now and not in the checkpoint: files made since then, and files it could not hold.
    const added: string[] = [];
    for (const relPath of beforeFiles) {
      if (trackedGitlinkSet.has(relPath)) holdsRepositories(relPath);
      if (targetFileSet.has(relPath) || ignoredStaged.has(relPath)) continue;
      const relCheck = isSafeRepoRelativePath(absRoot, relPath);
      if (!relCheck || belongsToNested(relCheck)) continue;
      if (!hasSafeRealAncestors(absRoot, relCheck)) continue;
      const leafStat = look(resolve(absRoot, relCheck));
      if (!leafStat) continue;
      if (!leafStat.isDirectory()) {
        added.push(relCheck);
      } else if (!trackedGitlinkSet.has(relPath)) {
        // Git lists a repository or worktree inside the project as one entry (`name/`). A folder that has taken the place of
        // a tracked file can hold ignored files; the others in it are listed on their own.
        holdsRepositories(relCheck);
      }
      // The folder of a submodule stays as well: a checkpoint holds which commit it is at, nothing of what is in there.
    }
    const toKeep = await findFilesToKeep({
      ...c,
      top: discoverRepoLayout(safeCwd).worktreeRoot ?? safeCwd,
      commit: input.checkpoint.commitSha,
      files: added.map((path) => repoPrefix + path),
      repositories: [...targetGitlinkSet].map((path) => repoPrefix + path),
      contents: new Set([...targetContent.values()].map((content) => content.split(' ')[1]!)),
      tmpDir,
    });

    // 3-5. Mutate the working tree atomically: if deleting post-checkpoint files, clearing
    //      collisions, or checking out target files throws partway through, immediately restore
    //      the pre-restore safety checkpoint taken above so files are never left half-restored.
    const removedFiles: string[] = [];
    const notPutBack = new Set<string>();
    try {
      // 3. Remove post-checkpoint files NOT in targetFiles BEFORE checkout-index so directory-vs-file
      //    replacements never fail mid-checkout with EISDIR/ENOTDIR.
      for (const relPath of added) {
        if (toKeep.has(repoPrefix + relPath)) continue;
        rmSync(resolve(absRoot, relPath), { force: true });
        removedFiles.push(relPath);
        removeEmptyParentDirs(safeCwd, relPath);
      }

      // 4. Clear any remaining file-vs-directory collisions on target paths (e.g. gitignored files inside a
      //    directory where target expects a regular file, or a file/symlink where target expects a directory).
      for (const relTarget of targetFiles) {
        const relCheck = isSafeRepoRelativePath(absRoot, relTarget);
        if (!relCheck) continue;
        if (belongsToNested(relCheck)) {
          notPutBack.add(relTarget);
          continue;
        }
        const parts = relCheck.split('/').filter(Boolean);
        let cur = absRoot;
        for (let i = 0; i < parts.length - 1; i += 1) {
          cur = join(cur, parts[i]!);
          try {
            const ancStat = lstatSync(cur);
            if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
              rmSync(cur, { force: true });
              break;
            }
          } catch {
            break;
          }
        }
        const fullTarget = resolve(absRoot, relCheck);
        const isGitlink = targetGitlinkSet.has(relTarget);
        try {
          const targetStat = lstatSync(fullTarget);
          if (isGitlink) {
            // Preserve initialized submodule working trees; only clear non-directory/symlink collisions.
            if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
              rmSync(fullTarget, { force: true });
            }
          } else if (!targetStat.isSymbolicLink() && targetStat.isDirectory()) {
            if (holdsRepositories(relCheck)) notPutBack.add(relTarget);
            else rmSync(fullTarget, { recursive: true, force: true });
          }
        } catch {
          // Target path does not exist yet
        }
      }
      // `checkout-index -f` would clear a folder out of a file's way, so these files leave the temporary index.
      await updateIndex(safeCwd, ['--force-remove', '--'], [...notPutBack].map((path) => [path]), indexExecOpts);
      await updateIndex(safeCwd, ['--skip-worktree', '--'], staysOut.flatMap((path) => (notPutBack.has(path) ? [] : [[path]])), indexExecOpts);

      // 5. Checkout target tree into working directory using the isolated temporary GIT_INDEX_FILE
      //    so the user's real `.git/index` (staged hunks/files) is NEVER clobbered and subdirectory
      //    restores NEVER touch files outside `safeCwd`.
      if (hasTargetSubtree && targetFiles.length > notPutBack.size) {
        const checkoutIdxRes = await git(safeCwd, ['checkout-index', '-a', '-f'], indexExecOpts);
        if (!checkoutIdxRes.ok) {
          throw new Error(`Git could not write them: ${checkoutIdxRes.stderr || checkoutIdxRes.stdout}`);
        }
      }
    } catch (restoreErr) {
      if (!safetyCheckpoint) {
        throw restoreErr;
      }
      const causeMessage = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      try {
        await restoreHiddenCheckpoint({
          ...c,
          cwd: safeCwd,
          checkpoint: safetyCheckpoint,
          cleanUntracked: input.cleanUntracked,
          skipSafetyCheckpoint: true,
        });
      } catch (rbErr) {
        const rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr);
        throw new SingleRepoRestoreRollbackError({
          checkpointId: input.checkpoint.id,
          repoPath: safeCwd,
          causeMessage,
          rolledBack: false,
          rollbackError,
          safetyCheckpoint,
        });
      }
      throw new SingleRepoRestoreRollbackError({
        checkpointId: input.checkpoint.id,
        repoPath: safeCwd,
        causeMessage,
        rolledBack: true,
        safetyCheckpoint,
      });
    }

    // 6. Ask the driver to rewind its own conversation ONLY AFTER the files are back. A driver that
    //    cannot (`false` or an error) keeps the restore: the caller then starts it again with the
    //    conversation kept up to the checkpoint.
    const driverRolledBack = input.rollbackDriver ? await input.rollbackDriver().catch(() => false) : false;

    // One that stood in the way of a file of the checkpoint is gone. What is saved before a restore holds it.
    const notRemoved = nameTogether(
      added.filter((path) => toKeep.has(repoPrefix + path) && look(resolve(absRoot, path))?.isDirectory() === false),
      [...targetFiles, ...removedFiles],
    );
    return {
      checkpointId: input.checkpoint.id,
      restoredCommitSha: input.checkpoint.commitSha,
      driverRolledBack,
      ...(safetyCheckpoint ? { safetyCheckpointId: safetyCheckpoint.id, safetyCheckpoint } : {}),
      ...(leftAlone.size > 0 ? { leftAlone: [...leftAlone].sort() } : {}),
      ...(notRemoved.length > 0 ? { notRemoved } : {}),
      restoredFiles: notPutBack.size > 0 ? targetFiles.filter((path) => !notPutBack.has(path)) : targetFiles,
      removedFiles,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function stageFiles(cwd: string, paths: readonly string[], containment?: VcsContainmentOptions): Promise<void> {
  if (paths.length === 0) throw new Error('stageFiles requires at least one path');
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const safePaths = paths.map((p) => assertSafeGitPathspec(absRoot, p, 'git path', true));
  const c = pickContainment(containment);
  const res = await onNames(safeCwd, await findNameBytes(safeCwd, safePaths, c), c, (where, opts) =>
    git(safeCwd, ['--literal-pathspecs', 'add', ...where], opts));
  if (!res.ok) throw new Error(`git add failed: ${res.stderr}`);
}

export async function unstageFiles(cwd: string, paths: readonly string[], containment?: VcsContainmentOptions): Promise<void> {
  if (paths.length === 0) throw new Error('unstageFiles requires at least one path');
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const absRoot = resolve(safeCwd);
  const safePaths = paths.map((p) => assertSafeGitPathspec(absRoot, p, 'git path', true));
  const c = pickContainment(containment);
  await unstageNames(safeCwd, await findNameBytes(safeCwd, safePaths, c), c);
}

async function unstageNames(cwd: string, names: readonly Buffer[], c: VcsContainmentOptions): Promise<void> {
  const res = await onNames(cwd, names, c, (where, opts) => git(cwd, ['--literal-pathspecs', 'reset', ...where], opts));
  if (!res.ok) throw new Error(`git reset failed: ${res.stderr}`);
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
    if (!res.ok) throw new Error(`git commit failed: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
  if ((await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) {
    await must(['read-tree', 'HEAD'], indexOpts);
    await must(['rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--', '.'], indexOpts);
  }
  const anyStaged = await must(['ls-files', '--cached', '-z', '--', '.'], { ...c, maxOutputBytes: STATUS_LISTING_MAX_OUTPUT_BYTES });
  if (anyStaged) {
    const tree = await must(['write-tree', `--prefix=${folder}`], c);
    await must(['read-tree', `--prefix=${folder}`, tree], indexOpts);
  }
  await keepLeftOutFiles(cwd, c, indexOpts, false);
}

/** Commit what is staged in `cwd`. What is staged elsewhere in the repository stays staged. Hooks run only with a `hookRun`. */
export async function commitStaged(
  cwd: string,
  message: string,
  options?: VcsContainmentOptions & {
    readonly hookRun?: CommitHookRun | undefined;
    /** The date of the commit, as Git takes it. */
    readonly date?: string | undefined;
    /** Told once Git runs. `meant` is the tree that is committed when only a part of what is staged is. */
    readonly onStart?: ((pid: number, meant: string | undefined) => void) | undefined;
  },
): Promise<{ readonly sha: string; readonly summary: string }> {
  const c = pickContainment(options);
  const { hookRun, onStart } = options ?? {};
  const dates: Record<string, string> = options?.date === undefined ? {} : { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date };
  const cleanMsg = message.trim();
  if (!cleanMsg) throw new Error('Commit message cannot be empty');
  const args = ['commit', '--no-gpg-sign', '-m', cleanMsg];
  const folder = await folderInRepository(cwd, c);
  let res: Awaited<ReturnType<typeof git>>;
  if (await isMoreStagedThanFolder(cwd, folder, c)) {
    const tmpDir = await createTempCheckpointIndexDir(cwd, c);
    try {
      const indexEnv = { GIT_INDEX_FILE: join(tmpDir, 'index') };
      const indexOpts: GitExecOptions = { ...c, env: indexEnv, extraRwBinds: [tmpDir] };
      await readStagedFolder(cwd, folder, c, indexOpts);
      const tree = hookRun ? await git(cwd, ['write-tree'], indexOpts) : undefined;
      const meant = tree?.ok ? tree.stdout.trim() : undefined;
      res = await git(cwd, args, { ...indexOpts, env: { ...indexEnv, ...dates }, hookRun, onStart: (pid) => onStart?.(pid, meant) });
      if (res.ok && meant) await unstageHookChanges(cwd, meant, 'HEAD', c);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    res = await git(cwd, args, { ...c, env: dates, hookRun, onStart: (pid) => onStart?.(pid, undefined) });
  }
  if (!res.ok) throw new Error(`git commit failed: ${res.stderr || res.stdout}`);
  const head = await git(cwd, ['rev-parse', 'HEAD'], c);
  if (!head.ok) throw new Error(`git rev-parse HEAD failed: ${head.stderr || head.stdout}`);
  return { sha: head.stdout.trim(), summary: res.stdout.trim().split('\n')[0] ?? 'Committed' };
}

/**
 * When only a part of what is staged is committed, what a hook has staged is only in the temporary index. In the other
 * one it would now show as taken back.
 */
export async function unstageHookChanges(cwd: string, meant: string, commit: string, c: VcsContainmentOptions): Promise<void> {
  const top = discoverRepoLayout(cwd).worktreeRoot;
  if (!top) return;
  const changed = await listNameBytes(top, ['diff-tree', '-r', '--name-only', meant, commit], c);
  if (changed.length === 0) return;
  await unstageNames(top, changed, c).catch((err: unknown) => {
    throw new Error(`The commit is made, but files that a hook has changed still show as staged: ${err instanceof Error ? err.message : String(err)}`);
  });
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
  const [name, oldName] = await findNameBytes(safeCwd, [safePath, oldPath], c) as [Buffer, Buffer];
  const fileOf = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from(`${absRoot}/`), bytes]);
  const checkOut = (source: readonly string[], bytes: Buffer): ReturnType<typeof git> => onNames(safeCwd, [bytes], c, (where, opts) =>
    git(safeCwd, ['--literal-pathspecs', 'checkout', ...source, ...where], opts));
  const { gitDir } = discoverRepoLayout(safeCwd);
  const kept = gitDir !== undefined ? join(gitDir, `gv-revert-${randomUUID()}`) : undefined;
  if (oldPath !== safePath) {
    await revertRename({ cwd: safeCwd, absRoot, path: safePath, oldPath, name, file: fileOf(name), oldFile: fileOf(oldName), kept, c, bringBack: async () => {
      const res = await checkOut(['HEAD'], oldName);
      // After two renames the name in between is only staged.
      return res.ok ? res : await checkOut([], oldName);
    } });
    return;
  }
  // Git clears a folder out of the way of a file it brings back, with any repository in it.
  if (isRepositoryDir(join(absRoot, safePath)) || findRepositoriesBelow(absRoot, safePath).length > 0) {
    const kind = await git(safeCwd, ['cat-file', '-t', `HEAD:./${safePath}`], c);
    if (kind.stdout.trim() !== 'tree') {
      throw new Error(`Revert failed: "${safePath}" is now a folder with a repository in it. Move that folder away first.`);
    }
  }
  // Git deletes the file before it writes the old one. When a filter then fails, the file would be gone for good.
  const file = fileOf(name);
  let isKept = false;
  try {
    if (kept !== undefined && lstatSync(file).isFile()) {
      linkSync(file, kept);
      isKept = true;
    }
  } catch {
    // The file is not there, or the Git folder lies on another disk.
  }
  try {
    const res = await checkOut(['HEAD'], name);
    if (!res.ok) {
      if (kept !== undefined && isKept && !isThere(file)) {
        renameSync(kept, file);
        isKept = false;
      }
      throw new Error(describeRevertError(safePath, res.stderr));
    }
  } finally {
    if (kept !== undefined && isKept) rmSync(kept, { force: true });
  }
}

function describeRevertError(path: string, stderr: string): string {
  if (/invalid reference: HEAD/.test(stderr)) return 'Revert failed: there is no commit yet to go back to.';
  if (/did not match any file/.test(stderr)) return `"${path}" is new, so Git has no copy to go back to. Delete the file yourself if you don't want it.`;
  return `Revert failed: ${stderr}`;
}

/** Puts a renamed file back under its old name. The new file is kept aside until that is done. */
async function revertRename(input: {
  readonly cwd: string;
  readonly absRoot: string;
  readonly path: string;
  readonly oldPath: string;
  readonly name: Buffer;
  readonly file: Buffer;
  readonly oldFile: Buffer;
  readonly kept: string | undefined;
  readonly c: VcsContainmentOptions;
  readonly bringBack: () => ReturnType<typeof git>;
}): Promise<void> {
  const { cwd, absRoot, path, oldPath, name, file, oldFile, kept, c, bringBack } = input;
  if (kept === undefined) throw new Error(`Not a git repository: "${cwd}"`);
  const wasThere = isThere(file);
  if (wasThere) {
    if (!hasSafeRealAncestors(absRoot, name)) throw new Error(`Invalid filePath: "${path}"`);
    if (lstatSync(file).isDirectory()) throw new Error(`Revert failed: "${path}" is a folder now.`);
    moveFile(file, kept);
    // The old name can be that of the folder the file was moved into.
    removeEmptyParentDirs(absRoot, path);
  }
  try {
    if (isThere(oldFile)) {
      throw new Error(`Revert failed: there is something new at "${oldPath}". Move it away first, so that the file can go back there.`);
    }
    const res = await bringBack();
    if (!res.ok) throw new Error(describeRevertError(oldPath, res.stderr));
    await unstageNames(cwd, [name], c);
  } catch (err) {
    if (wasThere) {
      try {
        mkdirSync(file.subarray(0, file.lastIndexOf('/')), { recursive: true });
        moveFile(kept, file);
      } catch {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n"${path}" is kept as ${kept}.`);
      }
    }
    throw err;
  }
  rmSync(kept, { force: true });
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

async function applyValidatedSingleHunk(
  cwd: string,
  patch: string,
  applyArgs: readonly string[],
  actionLabel: string,
  shownIn: readonly (keyof typeof DIFF_MODE_ARGS)[],
  containment?: VcsContainmentOptions,
): Promise<void> {
  const c = pickContainment(containment);
  // A header with a Windows line end means that all of the patch was turned into such lines. Otherwise they are the file's own.
  const normalized = /^[^\n]*\r\n/.test(patch) ? patch.replace(/\r\n/g, '\n') : patch;
  if (!normalized.trim() || normalized.length > 512 * 1024) {
    throw new Error('Invalid hunk patch size');
  }
  const rawLines = normalized.split('\n');
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  // Strip optional leading `diff --git ...` / `index ...` metadata ONLY if produced by plain `git diff`, never extended mode/rename/binary headers
  let idx = 0;
  if (rawLines[idx]?.startsWith('diff --git ')) idx += 1;
  if (rawLines[idx]?.startsWith('index ')) idx += 1;

  const oldName = readPatchName(rawLines[idx] ?? '', '--- a/');
  const newName = readPatchName(rawLines[idx + 1] ?? '', '+++ b/');
  const place = HUNK_PLACE.exec(rawLines[idx + 2] ?? '')?.[0];
  if (oldName === undefined || newName === undefined) {
    throw new Error('Hunk patch must begin with valid --- / +++ single-file headers');
  }
  const oldPath = oldName && assertSafeRelativePatchPath(oldName);
  const newPath = newName && assertSafeRelativePatchPath(newName);
  // A renamed file is there under its new name only, so that is where a change in it goes.
  const path = newPath ?? oldPath;
  if (path === null) {
    throw new Error('Hunk patch cannot have /dev/null for both old and new paths');
  }
  if (!place) {
    throw new Error('Hunk patch must contain a valid @@ unified hunk header');
  }
  const bodyLines = rawLines.slice(idx + 3);
  if (bodyLines.length === 0) {
    throw new Error('Hunk patch body cannot be empty');
  }
  for (const line of bodyLines) {
    const ch = line[0];
    if (ch !== ' ' && ch !== '+' && ch !== '-' && line !== '\\ No newline at end of file') {
      throw new Error('Hunk patch contains invalid or multi-hunk/header line');
    }
  }

  const name = (newName ?? oldName)!;
  const canonicalOldLine = oldPath !== null ? `--- ${writePatchName('a/', name)}` : '--- /dev/null';
  const canonicalNewLine = newPath !== null ? `+++ ${writePatchName('b/', name)}` : '+++ /dev/null';
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const gitDirRes = await git(safeCwd, ['rev-parse', '--git-dir'], c);
  if (!gitDirRes.ok || gitDirRes.truncated) {
    throw new Error(`Not a git repository: ${gitDirRes.stderr}`);
  }
  const rawGitDir = resolve(safeCwd, gitDirRes.stdout.trim());
  const gitDir = realpathSync(rawGitDir);
  const gitDirSt = lstatSync(gitDir);
  if (gitDirSt.isSymbolicLink() || !gitDirSt.isDirectory()) {
    throw new Error(`Invalid git directory: "${gitDir}"`);
  }
  if (oldPath === null && !applyArgs.includes('--cached')
    && !(await listNameBytes(safeCwd, ['ls-files', '--cached', ...(isDamagedName(path) ? [] : ['--', path])], c)).some((known) => known.equals(name.bytes))) {
    throw new Error(`${actionLabel} failed: "${path}" is a new file that Git has no copy of. Delete it yourself if you do not want it.`);
  }
  const patchPath = join(gitDir, `gv-hunk-${randomUUID()}.patch`);
  let body: Buffer = Buffer.from(bodyLines.join('\n'), 'utf8');
  writeFileSync(patchPath, '', { mode: 0o600, flag: 'wx' });
  try {
    if (bodyLines.some((line) => line.includes('\ufffd'))) {
      // Text in another encoding than UTF-8 comes back damaged, so the bytes are taken from Git once more.
      let found: Buffer | undefined;
      for (const mode of shownIn) {
        const paths = oldPath !== null && oldPath !== path ? [oldPath, path] : [path];
        const where = paths.some(isDamagedName) ? [] : ['--', ...paths];
        const shown = await git(safeCwd, [...DIFF_ARGS, `--output=${patchPath}`, ...DIFF_MODE_ARGS[mode], ...where], { ...c, extraRwBinds: [gitDir] });
        found = shown.ok ? findHunkBytes(readFileSync(patchPath), place, bodyLines) : undefined;
        if (found) break;
      }
      if (!found) throw new Error(`${actionLabel} failed: this change is not there any more. Refresh and pick it again.`);
      body = found;
    }
    writeFileSync(patchPath, Buffer.concat([
      Buffer.from(`${canonicalOldLine}\n${canonicalNewLine}\n${place}\n`, 'utf8'), body, Buffer.from('\n'),
    ]));
    const res = await git(safeCwd, ['apply', ...applyArgs, '--whitespace=nowarn', '--', patchPath], { ...c, extraRwBinds: [gitDir] });
    if (!res.ok) throw new Error(`${actionLabel} failed: ${res.stderr || res.stdout}`);
  } finally {
    try { rmSync(patchPath, { force: true }); } catch { /* ignore */ }
  }
}

export async function revertHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--reverse'], 'Hunk revert', ['unstaged', 'head'], containment);
}

export async function stageHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--cached'], 'Hunk stage', ['unstaged', 'head'], containment);
}

export async function unstageHunkChanges(cwd: string, patch: string, containment?: VcsContainmentOptions): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--cached', '--reverse'], 'Hunk unstage', ['staged', 'head'], containment);
}

/**
 * Default number of conversation turns rolled back by `git.checkpoint.restore`
 * when the caller does not specify `rollbackTurns`. Host wrappers (such as
 * `apps/daemon/src/server.ts`) should resolve the exact turn count (or fall back
 * to this constant) and forward it in `input.rollbackTurns` so live driver
 * rollback and SQLite transcript rewind always match.
 */
export const DEFAULT_CHECKPOINT_ROLLBACK_TURNS = 1;

/**
 * Create the core `vcs-git` module.
 *
 * Event publication contract:
 * `createVcsGitModule` is the single canonical publisher of `checkpoint.created`
 * events via `ctx.publishEvent(...)` for both `git.checkpoint.create` and
 * `git.checkpoint.restore` (when a pre-restore safety checkpoint is minted).
 * Host RPC wrappers (such as `apps/daemon/src/server.ts`) must NOT commit a
 * duplicate `checkpoint.created` event to `EventSink`.
 */
export function createVcsGitModule(options?: {
  readonly rollbackDriverForSession?: ((sessionId: string, turns: number) => Promise<boolean>) | undefined;
} & UserCommitOptions & VcsContainmentOptions): GoodVibesModule {
  const containment = pickContainment(options);
  const commits = new UserCommits(containment, options ?? {});
  return defineModule({
    dispose: () => commits.dispose(),
    manifest: {
      id: 'vcs-git',
      name: 'Git & Worktrees',
      version: '4.4.0',
      kind: 'vcs',
      description: 'Git status, unified diffs, per-thread worktrees, and hidden-ref checkpoints',
      capabilities: [
        'git.status',
        'git.branches',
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
    setup(ctx) {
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
        method: 'git.diff',
        riskClass: 'read',
        description: 'Return unified git diff (head, unstaged, staged, or baseRef...targetRef)',
        inputSchema: z.object({
          cwd: z.string().min(1),
          filePath: z.string().optional(),
          mode: z.enum(['head', 'unstaged', 'staged']).optional(),
          baseRef: z.string().min(1).optional(),
          targetRef: z.string().min(1).optional(),
          /** Also the contents of new files that Git was not told of, and the number of lines of every file when the text is cut. */
          newFiles: z.boolean().optional(),
        }),
        handler: async (input) => (input.newFiles && !input.baseRef && !input.targetRef
          ? getGitChanges(input.cwd, input.mode ?? 'head', input.filePath, containment)
          : {
              diff: await getGitDiff(input.cwd, input.filePath, input.mode, {
                ...containment,
                baseRef: input.baseRef,
                targetRef: input.targetRef,
              }),
            }),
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
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'git.worktree.inspect',
        riskClass: 'read',
        description: 'Tell what would be lost with a git worktree: files, commits and work in its submodules',
        inputSchema: z.object({ repoRoot: z.string().min(1), worktreePath: z.string().min(1) }),
        handler: async (input) => inspectWorktreeRemoval(input.repoRoot, input.worktreePath, containment),
      });
      ctx.registerRpc({
        method: 'git.checkpoint.create',
        riskClass: 'write',
        description: 'Create a hidden-ref checkpoint without polluting branch history',
        inputSchema: z.object({ cwd: z.string().min(1), sessionId: z.string().min(1), turnNumber: z.number().int().nonnegative(), label: z.string().optional() }),
        handler: async (input) => {
          const cp = await createHiddenCheckpoint({ ...containment, ...input });
          // Single canonical `checkpoint.created` commit via module context (`EventSink`).
          ctx.publishEvent({ type: 'checkpoint.created', checkpoint: cp }, input.sessionId);
          return cp;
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
        handler: async (input) => {
          const effectiveRollbackTurns = input.rollbackTurns ?? DEFAULT_CHECKPOINT_ROLLBACK_TURNS;
          // `forceFilesystemOnly` asks for the files alone: the conversation is left as it is.
          return restoreHiddenCheckpoint({
            ...containment,
            cwd: input.cwd,
            checkpoint: input.checkpoint,
            keepSafetyCheckpoints: (checkpoints) => {
              for (const checkpoint of checkpoints) ctx.publishEvent({ type: 'checkpoint.created', checkpoint }, input.checkpoint.sessionId);
            },
            ...(input.forceFilesystemOnly !== true && options?.rollbackDriverForSession
              ? {
                  rollbackDriver: () => options.rollbackDriverForSession!(input.checkpoint.sessionId, effectiveRollbackTurns),
                }
              : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'git.stage',
        riskClass: 'write',
        description: 'Stage workspace files for commit',
        inputSchema: z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
        handler: async (input) => { await stageFiles(input.cwd, input.paths, containment); return { ok: true }; },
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
        description: 'Which hooks run around a commit in this folder, and which of them runs at the moment. With commitId also how that commit ended',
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
        description: 'Put a tracked file back as it is in the last commit. After a rename also give oldPath: the file comes back under that name and filePath goes',
        inputSchema: z.object({ cwd: z.string().min(1), filePath: z.string().min(1), oldPath: z.string().min(1).optional() }),
        handler: async (input) => { await revertFileChanges(input.cwd, input.filePath, { ...containment, oldPath: input.oldPath }); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.revertHunk',
        riskClass: 'write',
        description: 'Revert a single unified diff hunk in the working tree via git apply --reverse',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await revertHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.stageHunk',
        riskClass: 'write',
        description: 'Stage a single unified diff hunk into the git index via git apply --cached',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await stageHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.unstageHunk',
        riskClass: 'write',
        description: 'Unstage a single unified diff hunk from the git index via git apply --cached --reverse',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await unstageHunkChanges(input.cwd, input.patch, containment); return { ok: true }; },
      });
    },
  });
}
