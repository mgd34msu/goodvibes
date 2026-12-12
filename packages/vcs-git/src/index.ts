import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type CheckpointRecord, type GoodVibesModule } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';

export interface GitFileStatus {
  readonly path: string;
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
}

export interface RollbackSyncResult {
  readonly checkpointId: string;
  readonly restoredCommitSha: string;
  readonly driverRolledBack: boolean;
}

async function git(cwd: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const res = await runContained(['git', ...args], { cwd, workspaceRoot: cwd, timeoutMs: 30_000 });
  return { ok: res.exitCode === 0, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode };
}

export async function getGitStatus(cwd: string): Promise<GitStatusSummary> {
  const [branchRes, headRes, porcelainRes, numstatRes] = await Promise.all([
    git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(cwd, ['rev-parse', 'HEAD']),
    git(cwd, ['status', '--porcelain']),
    git(cwd, ['diff', '--numstat']),
  ]);
  const statMap = new Map<string, { add: number; del: number }>();
  for (const line of numstatRes.stdout.split('\n')) {
    const parts = line.split('\t');
    if (parts.length >= 3) {
      const add = Number.parseInt(parts[0]!, 10) || 0;
      const del = Number.parseInt(parts[1]!, 10) || 0;
      statMap.set(parts[2]!, { add, del });
    }
  }
  const files: GitFileStatus[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const line of porcelainRes.stdout.split('\n')) {
    if (line.length < 4) continue;
    const indexStatus = line[0] ?? ' ';
    const worktreeStatus = line[1] ?? ' ';
    const path = line.slice(3).trim();
    const counts = statMap.get(path) ?? { add: 0, del: 0 };
    totalAdditions += counts.add;
    totalDeletions += counts.del;
    files.push({ path, indexStatus, worktreeStatus, additions: counts.add, deletions: counts.del });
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
  return res.stdout;
}

export async function listWorktrees(cwd: string): Promise<GitWorktreeInfo[]> {
  const res = await git(cwd, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return [];
  const entries: GitWorktreeInfo[] = [];
  let current: { path?: string; head?: string; branch?: string } = {};
  const flush = (): void => {
    if (current.path) {
      entries.push({
        path: current.path,
        headSha: current.head ?? '',
        branch: current.branch ?? 'detached',
        isMain: entries.length === 0,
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
  const branchName = assertSafeGitArg(input.branchName, 'branchName');
  const target = resolve(input.worktreePath);
  if (target.startsWith('-')) throw new Error(`Invalid worktreePath: "${input.worktreePath}"`);
  mkdirSync(dirname(target), { recursive: true });
  const args = ['worktree', 'add', '-b', branchName, '--', target];
  if (input.baseRef) args.push(assertSafeGitArg(input.baseRef, 'baseRef'));
  const res = await git(input.repoRoot, args);
  if (!res.ok) {
    throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
  }
  const head = await git(target, ['rev-parse', 'HEAD']);
  return {
    path: target,
    branch: branchName,
    headSha: head.stdout.trim(),
    isMain: false,
  };
}

export async function removeWorktree(repoRoot: string, worktreePath: string, force = false): Promise<void> {
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push('--', resolve(worktreePath));
  const res = await git(repoRoot, args);
  if (!res.ok) {
    throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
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
  const id = `cp_${randomUUID().slice(0, 12)}`;
  const safeSession = input.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const refName = `refs/goodvibes/checkpoints/${safeSession}/${id}`;
  const headRes = await git(input.cwd, ['rev-parse', 'HEAD']);
  const parentSha = headRes.ok ? headRes.stdout.trim() : '';

  const tmpIndex = join(tmpdir(), `gv-index-${id}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  try {
    if (parentSha) {
      await runContained(['git', 'read-tree', parentSha], { cwd: input.cwd, workspaceRoot: input.cwd, env });
    }
    await runContained(['git', 'add', '-A'], { cwd: input.cwd, workspaceRoot: input.cwd, env });
    const treeRes = await runContained(['git', 'write-tree'], { cwd: input.cwd, workspaceRoot: input.cwd, env });
    if (treeRes.exitCode !== 0) {
      throw new Error(`Checkpoint write-tree failed: ${treeRes.stderr}`);
    }
    const treeSha = treeRes.stdout.trim();
    const commitArgs = ['commit-tree', treeSha, '-m', input.label ?? `GoodVibes checkpoint turn ${input.turnNumber}`];
    if (parentSha) commitArgs.push('-p', parentSha);
    const commitRes = await git(input.cwd, commitArgs);
    if (!commitRes.ok) {
      throw new Error(`Checkpoint commit-tree failed: ${commitRes.stderr}`);
    }
    const commitSha = commitRes.stdout.trim();
    const upd = await git(input.cwd, ['update-ref', refName, commitSha]);
    if (!upd.ok) {
      throw new Error(`Checkpoint update-ref failed: ${upd.stderr}`);
    }
    const statRes = parentSha ? await git(input.cwd, ['diff', '--stat', parentSha, commitSha]) : { stdout: '' };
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
    if (existsSync(tmpIndex)) {
      rmSync(tmpIndex, { force: true });
    }
  }
}

/**
 * Restore a hidden checkpoint synchronized with the driver conversation rollback.
 * Refuses to roll back filesystem state if the driver cannot roll back unless
 * `forceFilesystemOnly` is explicitly set.
 */
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

export async function restoreHiddenCheckpoint(input: {
  readonly cwd: string;
  readonly checkpoint: CheckpointRecord;
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
  readonly forceFilesystemOnly?: boolean | undefined;
  readonly cleanUntracked?: boolean | undefined;
}): Promise<RollbackSyncResult> {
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
  // Remove only files tracked in the working tree that aren't in the checkpoint, then checkout the checkpoint tree
  const checkoutRes = await git(input.cwd, ['checkout', input.checkpoint.commitSha, '--', '.']);
  if (!checkoutRes.ok) {
    throw new Error(`Checkpoint restore failed: ${checkoutRes.stderr}`);
  }
  if (input.cleanUntracked !== false) {
    // Preserve sensitive/untracked env files (.env*) while removing newly created untracked artifacts
    await git(input.cwd, ['clean', '-fd', '-e', '.env', '-e', '.env.*']);
  }
  return {
    checkpointId: input.checkpoint.id,
    restoredCommitSha: input.checkpoint.commitSha,
    driverRolledBack,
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
    if (!seg || seg === '.' || seg === '..' || seg === '.git') {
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
