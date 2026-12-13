import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type CheckpointRecord, type GoodVibesModule } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir, runContained } from '@goodvibes/sandbox';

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

export interface GitWorktreeInfo {
  readonly path: string;
  readonly branch: string;
  readonly headSha: string;
  readonly isMain: boolean;
  readonly markedByProduct?: boolean | undefined;
}

export interface RollbackSyncResult {
  readonly checkpointId: string;
  readonly restoredCommitSha: string;
  readonly driverRolledBack: boolean;
  readonly safetyCheckpointId?: string | undefined;
  readonly safetyCheckpoint?: CheckpointRecord | undefined;
  readonly restoredFiles?: readonly string[] | undefined;
  readonly removedFiles?: readonly string[] | undefined;
}

const PRODUCT_WORKTREE_MARKER_FILE = 'goodvibes-created';

function worktreeAdminDir(worktreePath: string): string | null {
  try {
    const dotGit = join(worktreePath, '.git');
    if (!lstatSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    return match?.[1] ? resolve(worktreePath, match[1].trim()) : null;
  } catch {
    return null;
  }
}

/** Record durable product-ownership marker inside the worktree's git administrative directory. */
export function markProductWorktree(worktreePath: string): boolean {
  const adminDir = worktreeAdminDir(worktreePath);
  if (!adminDir) return false;
  try {
    writeFileSync(join(adminDir, PRODUCT_WORKTREE_MARKER_FILE), '1\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** True when `worktreePath` carries GoodVibes's durable worktree ownership marker. */
export function isMarkedProductWorktree(worktreePath: string): boolean {
  const adminDir = worktreeAdminDir(worktreePath);
  if (!adminDir) return false;
  try {
    return lstatSync(join(adminDir, PRODUCT_WORKTREE_MARKER_FILE)).isFile();
  } catch {
    return false;
  }
}

async function git(
  cwd: string,
  args: readonly string[],
  env?: Record<string, string | undefined>,
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const res = await runContained(['git', ...args], {
    cwd: safeCwd,
    workspaceRoot: safeCwd,
    timeoutMs: 30_000,
    ...(env ? { env } : {}),
  });
  return { ok: res.exitCode === 0, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode };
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

export async function getGitStatus(cwd: string): Promise<GitStatusSummary> {
  const [branchRes, headRes, porcelainRes, unstagedNumstatRes, stagedNumstatRes] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(cwd, ['rev-parse', 'HEAD']),
    git(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-z']),
    git(cwd, ['-c', 'core.quotepath=false', 'diff', '--numstat', '-z']),
    git(cwd, ['-c', 'core.quotepath=false', 'diff', '--cached', '--numstat', '-z']),
  ]);
  const statMap = new Map<string, { add: number; del: number }>();
  if (unstagedNumstatRes.ok) parseNumstatZ(unstagedNumstatRes.stdout, statMap);
  if (stagedNumstatRes.ok) parseNumstatZ(stagedNumstatRes.stdout, statMap);

  const files: GitFileStatus[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  const entries = porcelainRes.stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    const path = entry.slice(3);
    let oldPath: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      const next = entries[i + 1];
      if (next !== undefined) {
        oldPath = next;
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
  return {
    branch: branchRes.ok ? branchRes.stdout.trim() : 'detached',
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    dirty: files.length > 0,
    files,
    totalAdditions,
    totalDeletions,
  };
}

export async function listGitBranches(cwd: string): Promise<{ readonly current: string; readonly branches: readonly string[] }> {
  const [curRes, listRes] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes']),
  ]);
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

export async function getGitDiff(
  cwd: string,
  filePath?: string,
  mode: 'head' | 'unstaged' | 'staged' = 'head',
  refs?: { readonly baseRef?: string | undefined; readonly targetRef?: string | undefined },
): Promise<string> {
  const args = ['diff', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
  if (refs?.baseRef && refs?.targetRef) {
    const base = assertSafeGitRef(refs.baseRef, 'baseRef');
    const target = assertSafeGitRef(refs.targetRef, 'targetRef');
    args.push(`${base}...${target}`);
  } else if (refs?.baseRef) {
    args.push(assertSafeGitRef(refs.baseRef, 'baseRef'));
  } else if (mode === 'staged') {
    args.push('--cached');
  } else if (mode === 'head') {
    args.push('HEAD');
  }
  if (filePath) args.push('--', filePath);
  const res = await git(cwd, args);
  if (!res.ok) {
    throw new Error(`git diff failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

export async function listWorktrees(cwd: string): Promise<GitWorktreeInfo[]> {
  const res = await git(cwd, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return [];
  const entries: GitWorktreeInfo[] = [];
  let current: { path?: string; head?: string; branch?: string } = {};
  const flush = (): void => {
    if (current.path) {
      const isMain = entries.length === 0;
      entries.push({
        path: current.path,
        headSha: current.head ?? '',
        branch: current.branch ?? 'detached',
        isMain,
        markedByProduct: isMain ? false : isMarkedProductWorktree(current.path),
      });
    }
    current = {};
  };
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length).trim();
    else if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim();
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

export async function createWorktree(input: {
  readonly repoRoot: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly baseRef?: string | undefined;
}): Promise<GitWorktreeInfo> {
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
  const res = await git(safeRepoRoot, args);
  if (!res.ok) {
    throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
  }
  const markedByProduct = markProductWorktree(target);
  const head = await git(target, ['rev-parse', 'HEAD']);
  return {
    path: target,
    branch: branchName,
    headSha: head.stdout.trim(),
    isMain: false,
    markedByProduct,
  };
}

export async function removeWorktree(repoRoot: string, worktreePath: string, force = false): Promise<void> {
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const target = assertSafeWorkspaceDir(worktreePath, 'worktreePath');
  if (target === safeRepoRoot) {
    throw new Error('Refused to remove main repository root as a worktree');
  }
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push('--', target);
  const res = await git(safeRepoRoot, args);
  if (!res.ok) {
    throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
  }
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
}): Promise<CheckpointRecord> {
  const safeCwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  const id = `cp_${randomUUID().slice(0, 12)}`;
  const safeSession = input.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const refName = `refs/goodvibes/checkpoints/${safeSession}/${id}`;
  const headRes = await git(safeCwd, ['rev-parse', 'HEAD']);
  const parentSha = headRes.ok ? headRes.stdout.trim() : '';

  const tmpDir = mkdtempSync(join(tmpdir(), 'gv-git-idx-'));
  chmodSync(tmpDir, 0o700);
  const tmpIndex = join(tmpDir, 'index');
  const indexEnv = { GIT_INDEX_FILE: tmpIndex };
  const commitIdentityEnv: Record<string, string> = {
    GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] || 'GoodVibes Checkpoint',
    GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] || 'checkpoint@goodvibes.local',
    GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] || 'GoodVibes Checkpoint',
    GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] || 'checkpoint@goodvibes.local',
  };
  try {
    if (parentSha) {
      const readTreeRes = await runContained(['git', 'read-tree', parentSha], { cwd: safeCwd, workspaceRoot: safeCwd, env: indexEnv });
      if (readTreeRes.exitCode !== 0) {
        throw new Error(`Checkpoint read-tree failed: ${readTreeRes.stderr || readTreeRes.stdout}`);
      }
    }
    const addRes = await runContained(['git', 'add', '-A'], { cwd: safeCwd, workspaceRoot: safeCwd, env: indexEnv });
    if (addRes.exitCode !== 0) {
      throw new Error(`Checkpoint add failed: ${addRes.stderr || addRes.stdout}`);
    }
    const treeRes = await runContained(['git', 'write-tree'], { cwd: safeCwd, workspaceRoot: safeCwd, env: indexEnv });
    if (treeRes.exitCode !== 0) {
      throw new Error(`Checkpoint write-tree failed: ${treeRes.stderr || treeRes.stdout}`);
    }
    const treeSha = treeRes.stdout.trim();
    const commitArgs = ['commit-tree', treeSha, '-m', input.label ?? `GoodVibes checkpoint turn ${input.turnNumber}`];
    if (parentSha) commitArgs.push('-p', parentSha);
    const commitRes = await git(safeCwd, commitArgs, commitIdentityEnv);
    if (!commitRes.ok) {
      throw new Error(`Checkpoint commit-tree failed: ${commitRes.stderr || commitRes.stdout}`);
    }
    const commitSha = commitRes.stdout.trim();
    const upd = await git(safeCwd, ['update-ref', refName, commitSha]);
    if (!upd.ok) {
      throw new Error(`Checkpoint update-ref failed: ${upd.stderr || upd.stdout}`);
    }
    const statRes = parentSha ? await git(safeCwd, ['diff', '--stat', parentSha, commitSha]) : { stdout: '' };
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
  readonly forceFilesystemOnly?: boolean | undefined;
  readonly cleanUntracked?: boolean | undefined;
  readonly skipSafetyCheckpoint?: boolean | undefined;
}): Promise<RollbackSyncResult> {
  const safeCwd = assertSafeWorkspaceDir(input.cwd, 'git working directory');
  if (!COMMIT_SHA_RE.test(input.checkpoint.commitSha)) {
    throw new Error(`Invalid checkpoint commitSha: "${input.checkpoint.commitSha}"`);
  }
  let driverRolledBack = false;
  if (input.rollbackDriver) {
    driverRolledBack = await input.rollbackDriver();
    if (!driverRolledBack && !input.forceFilesystemOnly) {
      throw new Error('Driver refused conversation rollback; pass forceFilesystemOnly to revert files alone.');
    }
  }

  // 1. Capture pre-restore safety checkpoint so every rewind is reversible ("restore-the-restore")
  const safetyCheckpoint = input.skipSafetyCheckpoint
    ? undefined
    : await createHiddenCheckpoint({
        cwd: safeCwd,
        sessionId: input.checkpoint.sessionId,
        turnNumber: 0,
        label: `Pre-restore safety checkpoint before ${input.checkpoint.id}`,
      });

  // 2. Enumerate target files and current worktree files (tracked + staged + optionally untracked)
  const targetTreeRes = await git(safeCwd, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', '-z', input.checkpoint.commitSha]);
  if (!targetTreeRes.ok) {
    throw new Error(`Checkpoint restore failed: ${targetTreeRes.stderr || targetTreeRes.stdout}`);
  }
  const targetFiles = targetTreeRes.stdout.split('\0').filter(Boolean);
  const targetFileSet = new Set(targetFiles);

  const trackedRes = await git(safeCwd, ['-c', 'core.quotepath=false', 'ls-files', '-z']);
  if (!trackedRes.ok) {
    throw new Error(`Checkpoint restore ls-files failed: ${trackedRes.stderr || trackedRes.stdout}`);
  }
  const trackedBefore = trackedRes.stdout.split('\0').filter(Boolean);

  let untrackedBefore: string[] = [];
  if (input.cleanUntracked !== false) {
    const untrackedRes = await git(safeCwd, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z']);
    if (!untrackedRes.ok) {
      throw new Error(`Checkpoint restore untracked scan failed: ${untrackedRes.stderr || untrackedRes.stdout}`);
    }
    // Preserve sensitive untracked .env / .env.* files
    untrackedBefore = untrackedRes.stdout.split('\0').filter((p) => Boolean(p) && !isProtectedEnvFile(p));
  }

  const beforeFiles = [...new Set([...trackedBefore, ...untrackedBefore])];

  // 3. Checkout target tree into working directory using an isolated temporary GIT_INDEX_FILE
  //    so the user's real `.git/index` (staged hunks/files) is NEVER clobbered!
  const tmpDir = mkdtempSync(join(tmpdir(), 'gv-git-idx-'));
  chmodSync(tmpDir, 0o700);
  const tmpIndex = join(tmpDir, 'index');
  const indexEnv = { GIT_INDEX_FILE: tmpIndex };
  try {
    const readTreeRes = await runContained(['git', 'read-tree', input.checkpoint.commitSha], {
      cwd: safeCwd,
      workspaceRoot: safeCwd,
      env: indexEnv,
    });
    if (readTreeRes.exitCode !== 0) {
      throw new Error(`Checkpoint restore read-tree failed: ${readTreeRes.stderr || readTreeRes.stdout}`);
    }
    const checkoutIdxRes = await runContained(['git', 'checkout-index', '-a', '-f'], {
      cwd: safeCwd,
      workspaceRoot: safeCwd,
      env: indexEnv,
    });
    if (checkoutIdxRes.exitCode !== 0) {
      throw new Error(`Checkpoint restore checkout-index failed: ${checkoutIdxRes.stderr || checkoutIdxRes.stdout}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. Remove every file added after the checkpoint (tracked, staged, or untracked) that isn't in targetFiles
  const absRoot = resolve(safeCwd);
  const removedFiles: string[] = [];
  for (const relPath of beforeFiles) {
    if (targetFileSet.has(relPath)) continue;
    const full = resolve(absRoot, relPath);
    const relCheck = relative(absRoot, full);
    const relCheckLower = relCheck.toLowerCase();
    if (!relCheck || relCheck === '..' || relCheck.startsWith('../') || isAbsolute(relCheck) || relCheckLower === '.git' || relCheckLower.startsWith('.git/')) {
      continue;
    }
    // Walk intermediate ancestor segments with lstatSync: never follow an intermediate symlink directory!
    const parts = relCheck.split('/').filter(Boolean);
    let cur = absRoot;
    let blockedByAncestor = false;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = join(cur, parts[i]!);
      try {
        const ancStat = lstatSync(cur);
        if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
          blockedByAncestor = true;
          break;
        }
      } catch {
        blockedByAncestor = true;
        break;
      }
    }
    if (blockedByAncestor) continue;

    let leafStat: ReturnType<typeof lstatSync> | undefined;
    try {
      leafStat = lstatSync(full);
    } catch {
      leafStat = undefined;
    }
    if (leafStat) {
      rmSync(full, { recursive: leafStat.isDirectory(), force: true });
      removedFiles.push(relPath);
      removeEmptyParentDirs(safeCwd, relPath);
    }
  }

  return {
    checkpointId: input.checkpoint.id,
    restoredCommitSha: input.checkpoint.commitSha,
    driverRolledBack,
    ...(safetyCheckpoint ? { safetyCheckpointId: safetyCheckpoint.id, safetyCheckpoint } : {}),
    restoredFiles: targetFiles,
    removedFiles,
  };
}

export async function stageFiles(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) throw new Error('stageFiles requires at least one path');
  for (const p of paths) {
    if (!p || p.startsWith('-') || p.includes('\0')) throw new Error(`Invalid git path: "${p}"`);
  }
  const res = await git(cwd, ['add', '--', ...paths]);
  if (!res.ok) throw new Error(`git add failed: ${res.stderr}`);
}

export async function unstageFiles(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) throw new Error('unstageFiles requires at least one path');
  for (const p of paths) {
    if (!p || p.startsWith('-') || p.includes('\0')) throw new Error(`Invalid git path: "${p}"`);
  }
  const res = await git(cwd, ['reset', 'HEAD', '--', ...paths]);
  if (!res.ok) throw new Error(`git reset failed: ${res.stderr}`);
}

export async function commitStaged(cwd: string, message: string): Promise<{ readonly sha: string; readonly summary: string }> {
  const cleanMsg = message.trim();
  if (!cleanMsg) throw new Error('Commit message cannot be empty');
  const res = await git(cwd, ['commit', '-m', cleanMsg]);
  if (!res.ok) throw new Error(`git commit failed: ${res.stderr || res.stdout}`);
  const head = await git(cwd, ['rev-parse', 'HEAD']);
  return { sha: head.stdout.trim(), summary: res.stdout.trim().split('\n')[0] ?? 'Committed' };
}

export async function revertFileChanges(cwd: string, filePath: string): Promise<void> {
  if (!filePath || filePath.startsWith('-') || filePath.includes('\0')) {
    throw new Error(`Invalid filePath: "${filePath}"`);
  }
  const res = await git(cwd, ['checkout', 'HEAD', '--', filePath]);
  if (!res.ok) throw new Error(`Revert failed: ${res.stderr}`);
}

function assertSafeRelativePatchPath(rawPath: string): string {
  const clean = rawPath.trim();
  if (
    !clean
    || clean.startsWith('/')
    || clean.includes('"')
    || clean.includes('\\')
    || clean.includes('\0')
    || clean.includes('\r')
    || clean.includes('\n')
  ) {
    throw new Error(`Unsafe hunk patch target path: "${clean}"`);
  }
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new Error(`Unsafe hunk patch target path: "${clean}"`);
    }
  }
  return clean;
}

async function applyValidatedSingleHunk(cwd: string, patch: string, applyArgs: readonly string[], actionLabel: string): Promise<void> {
  const normalized = patch.replace(/\r\n/g, '\n');
  if (!normalized.trim() || normalized.length > 512 * 1024) {
    throw new Error('Invalid hunk patch size');
  }
  const rawLines = normalized.split('\n');
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  // Strip optional leading `diff --git ...` / `index ...` metadata ONLY if produced by plain `git diff`, never extended mode/rename/binary headers
  let idx = 0;
  if (rawLines[idx]?.startsWith('diff --git ')) idx += 1;
  if (rawLines[idx]?.startsWith('index ')) idx += 1;

  const oldLine = rawLines[idx] ?? '';
  const newLine = rawLines[idx + 1] ?? '';
  const hunkLine = rawLines[idx + 2] ?? '';
  const oldMatch = /^--- (?:a\/(.+)|(\/dev\/null))$/.exec(oldLine);
  const newMatch = /^\+\+\+ (?:b\/(.+)|(\/dev\/null))$/.exec(newLine);
  if (!oldMatch || !newMatch) {
    throw new Error('Hunk patch must begin with valid --- / +++ single-file headers');
  }
  const oldPath = oldMatch[1] ? assertSafeRelativePatchPath(oldMatch[1]) : null;
  const newPath = newMatch[1] ? assertSafeRelativePatchPath(newMatch[1]) : null;
  if (!oldPath && !newPath) {
    throw new Error('Hunk patch cannot have /dev/null for both old and new paths');
  }
  if (oldPath && newPath && oldPath !== newPath) {
    throw new Error('Hunk patch old and new paths must match');
  }
  if (!/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(hunkLine)) {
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

  const canonicalPatch = `${[oldLine, newLine, hunkLine, ...bodyLines].join('\n')}\n`;
  const gitDirRes = await git(cwd, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok) throw new Error(`Not a git repository: ${gitDirRes.stderr}`);
  const gitDir = resolve(cwd, gitDirRes.stdout.trim());
  const patchPath = join(gitDir, `gv-hunk-${randomUUID()}.patch`);
  writeFileSync(patchPath, canonicalPatch, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    const res = await git(cwd, ['apply', ...applyArgs, '--whitespace=nowarn', '--', patchPath]);
    if (!res.ok) throw new Error(`${actionLabel} failed: ${res.stderr || res.stdout}`);
  } finally {
    try { rmSync(patchPath, { force: true }); } catch { /* ignore */ }
  }
}

export async function revertHunkChanges(cwd: string, patch: string): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--reverse'], 'Hunk revert');
}

export async function stageHunkChanges(cwd: string, patch: string): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--cached'], 'Hunk stage');
}

export async function unstageHunkChanges(cwd: string, patch: string): Promise<void> {
  await applyValidatedSingleHunk(cwd, patch, ['--cached', '--reverse'], 'Hunk unstage');
}

export function createVcsGitModule(options?: {
  readonly rollbackDriverForSession?: ((sessionId: string, turns: number) => Promise<boolean>) | undefined;
}): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'vcs-git',
      name: 'Git & Worktrees',
      version: '4.0.0-alpha.1',
      kind: 'vcs',
      description: 'Git status, unified diffs, per-thread worktrees, and hidden-ref checkpoints',
      capabilities: [
        'git.status',
        'git.branches',
        'git.diff',
        'git.stage',
        'git.unstage',
        'git.commit',
        'git.revertFile',
        'git.revertHunk',
        'git.stageHunk',
        'git.unstageHunk',
        'git.worktree.list',
        'git.worktree.create',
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
        handler: async (input) => getGitStatus(input.cwd),
      });
      ctx.registerRpc({
        method: 'git.branches',
        riskClass: 'read',
        description: 'List local and remote git branches and current HEAD ref',
        inputSchema: z.object({ cwd: z.string().min(1) }),
        handler: async (input) => listGitBranches(input.cwd),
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
        }),
        handler: async (input) => ({
          diff: await getGitDiff(input.cwd, input.filePath, input.mode, {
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
        handler: async (input) => ({ worktrees: await listWorktrees(input.cwd) }),
      });
      ctx.registerRpc({
        method: 'git.worktree.create',
        riskClass: 'write',
        description: 'Create an isolated per-thread git worktree',
        inputSchema: z.object({
          repoRoot: z.string().min(1),
          branchName: z.string().min(1),
          worktreePath: z.string().min(1),
          baseRef: z.string().optional(),
        }),
        handler: async (input) => createWorktree(input),
      });
      ctx.registerRpc({
        method: 'git.worktree.remove',
        riskClass: 'write',
        description: 'Remove a git worktree',
        inputSchema: z.object({ repoRoot: z.string().min(1), worktreePath: z.string().min(1), force: z.boolean().optional() }),
        handler: async (input) => {
          await removeWorktree(input.repoRoot, input.worktreePath, input.force ?? false);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'git.checkpoint.create',
        riskClass: 'write',
        description: 'Create a hidden-ref checkpoint without polluting branch history',
        inputSchema: z.object({ cwd: z.string().min(1), sessionId: z.string().min(1), turnNumber: z.number().int().nonnegative(), label: z.string().optional() }),
        handler: async (input) => {
          const cp = await createHiddenCheckpoint(input);
          ctx.publishEvent({ type: 'checkpoint.created', checkpoint: cp }, input.sessionId);
          return cp;
        },
      });
      ctx.registerRpc({
        method: 'git.checkpoint.restore',
        riskClass: 'write',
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
          cwd: input.cwd,
          checkpoint: input.checkpoint,
          ...(options?.rollbackDriverForSession
            ? {
                rollbackDriver: () => options.rollbackDriverForSession!(input.checkpoint.sessionId, input.rollbackTurns ?? 1),
              }
            : {}),
          forceFilesystemOnly: input.forceFilesystemOnly ?? !options?.rollbackDriverForSession,
        }),
      });
      ctx.registerRpc({
        method: 'git.stage',
        riskClass: 'write',
        description: 'Stage workspace files for commit',
        inputSchema: z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
        handler: async (input) => { await stageFiles(input.cwd, input.paths); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.unstage',
        riskClass: 'write',
        description: 'Unstage workspace files',
        inputSchema: z.object({ cwd: z.string().min(1), paths: z.array(z.string().min(1)).min(1) }),
        handler: async (input) => { await unstageFiles(input.cwd, input.paths); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.commit',
        riskClass: 'write',
        description: 'Create a git commit from staged changes',
        inputSchema: z.object({ cwd: z.string().min(1), message: z.string().trim().min(1) }),
        handler: async (input) => commitStaged(input.cwd, input.message),
      });
      ctx.registerRpc({
        method: 'git.revertFile',
        riskClass: 'write',
        description: 'Revert unstaged changes to a tracked file back to HEAD',
        inputSchema: z.object({ cwd: z.string().min(1), filePath: z.string().min(1) }),
        handler: async (input) => { await revertFileChanges(input.cwd, input.filePath); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.revertHunk',
        riskClass: 'write',
        description: 'Revert a single unified diff hunk in the working tree via git apply --reverse',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await revertHunkChanges(input.cwd, input.patch); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.stageHunk',
        riskClass: 'write',
        description: 'Stage a single unified diff hunk into the git index via git apply --cached',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await stageHunkChanges(input.cwd, input.patch); return { ok: true }; },
      });
      ctx.registerRpc({
        method: 'git.unstageHunk',
        riskClass: 'write',
        description: 'Unstage a single unified diff hunk from the git index via git apply --cached --reverse',
        inputSchema: z.object({ cwd: z.string().min(1), patch: z.string().min(1) }),
        handler: async (input) => { await unstageHunkChanges(input.cwd, input.patch); return { ok: true }; },
      });
    },
  });
}
