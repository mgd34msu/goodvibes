import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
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

export async function getGitDiff(cwd: string, filePath?: string): Promise<string> {
  const args = ['diff', 'HEAD'];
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
export async function restoreHiddenCheckpoint(input: {
  readonly cwd: string;
  readonly checkpoint: CheckpointRecord;
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
  readonly forceFilesystemOnly?: boolean | undefined;
}): Promise<RollbackSyncResult> {
  let driverRolledBack = false;
  if (input.rollbackDriver) {
    driverRolledBack = await input.rollbackDriver();
    if (!driverRolledBack && !input.forceFilesystemOnly) {
      throw new Error('Driver refused conversation rollback; pass forceFilesystemOnly to revert files alone.');
    }
  }
  const checkoutRes = await git(input.cwd, ['checkout', input.checkpoint.commitSha, '--', '.']);
  if (!checkoutRes.ok) {
    throw new Error(`Checkpoint restore failed: ${checkoutRes.stderr}`);
  }
  await git(input.cwd, ['clean', '-fd']);
  return {
    checkpointId: input.checkpoint.id,
    restoredCommitSha: input.checkpoint.commitSha,
    driverRolledBack,
  };
}

export function createVcsGitModule(): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'vcs-git',
      name: 'Git & Worktrees',
      version: '4.0.0-alpha.1',
      kind: 'vcs',
      description: 'Git status, unified diffs, per-thread worktrees, and hidden-ref checkpoints',
      capabilities: ['git.status', 'git.diff', 'git.worktree', 'git.checkpoint'],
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
        method: 'git.diff',
        riskClass: 'read',
        description: 'Return unified git diff against HEAD',
        inputSchema: z.object({ cwd: z.string().min(1), filePath: z.string().optional() }),
        handler: async (input) => ({ diff: await getGitDiff(input.cwd, input.filePath) }),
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
        inputSchema: z.object({ cwd: z.string().min(1), sessionId: z.string().min(1), turnNumber: z.number().int().nonnegative() }),
        handler: async (input) => {
          const cp = await createHiddenCheckpoint(input);
          ctx.publishEvent({ type: 'checkpoint.created', checkpoint: cp }, input.sessionId);
          return cp;
        },
      });
    },
  });
}
