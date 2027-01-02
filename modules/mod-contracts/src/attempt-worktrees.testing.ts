import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import { createWorktree, diffWorktree, execHardenedGit, mergeWorktreeBranch, removeManagedWorktree } from '@goodvibes/vcs-git';
import { ContractEngine, type ContractEngineOptions, type ContractWorktreeProvisioner, type WorkContractRecord } from './index.ts';

export async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const res = await runContained(['git', '-C', cwd, ...args], {
    cwd,
    timeoutMs: 10_000,
    env: {
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

export function write(folder: string, files: Readonly<Record<string, string | Buffer>>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
}

/** A repository on `main` with these files in its first commit. */
export async function makeProject(folder: string, files: Readonly<Record<string, string>>): Promise<string> {
  mkdirSync(folder, { recursive: true });
  await git(folder, 'init', '-b', 'main');
  // A merge commits for the person, whom Git has to know.
  await git(folder, 'config', 'user.name', 'Test Author');
  await git(folder, 'config', 'user.email', 'test@example.test');
  write(folder, files);
  await git(folder, 'add', '-A');
  await git(folder, 'commit', '-m', 'one');
  return folder;
}

interface Attempt {
  readonly id: string;
  readonly sessionId: string;
  readonly worktree: string;
  readonly branch: string;
}

export interface ContractsInProject {
  readonly db: Database;
  /** The folder around the project, and nothing else in it. */
  readonly home: string;
  readonly project: string;
  readonly engine: ContractEngine;
  /** The worktrees that were removed. */
  readonly removed: readonly string[];
  readonly contract: (about?: Partial<Parameters<ContractEngine['createContract']>[0]>) => WorkContractRecord;
  /** An attempt in a worktree of its own, in which its agent has written these files. */
  readonly attempt: (contract: WorkContractRecord, files?: Readonly<Record<string, string>>) => Promise<Attempt>;
  /** The agent of the attempt says this at its end. */
  readonly ends: (attempt: Attempt, says?: string, status?: 'completed' | 'failed' | 'cancelled') => ReturnType<ContractEngine['onPostTurn']>;
  readonly end: () => void;
}

/** Contracts in a project with real worktrees, which have what the daemon gives them. */
export async function contractsInProject(
  files: Readonly<Record<string, string>> = { 'a.txt': 'one\n' },
  options: ContractEngineOptions & { readonly provisioner?: Partial<ContractWorktreeProvisioner> } = {},
): Promise<ContractsInProject> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-contracts-')));
  const project = await makeProject(join(home, 'project'), files);
  const db = new Database(':memory:');
  const removed: string[] = [];
  const provisioner: ContractWorktreeProvisioner = {
    createWorktree: async ({ attemptId, contractId }) => {
      const { path, branch } = await createWorktree({
        repoRoot: project, branchName: `gv/contract-${contractId}-${attemptId}`, worktreePath: join(home, 'worktrees', attemptId), ownership: 'contract',
      });
      return { worktreePath: path, branchName: branch };
    },
    diffWorktree: async ({ worktreePath }) => {
      const { diffStat, unifiedDiff, changedFiles } = await diffWorktree(project, worktreePath);
      return { diffStat, unifiedDiff, touchedPaths: changedFiles };
    },
    mergeWorktree: async ({ branchName, expectedHeadSha }) => {
      const at = await execHardenedGit(project, ['rev-parse', '--verify', `${branchName}^{commit}`]);
      if (at.stdout.trim() !== expectedHeadSha) return { ok: false, error: 'The branch is at another commit.' };
      const merged = await mergeWorktreeBranch(project, branchName, { strategy: 'merge', commitMessage: 'Take it' });
      return merged.ok
        ? { ok: true, mergeCommitSha: merged.mergedCommit }
        : { ok: false, conflicted: merged.conflictFiles.length > 0, conflictFiles: merged.conflictFiles, error: merged.error };
    },
    removeWorktree: async ({ worktreePath, branchName, force }) => {
      await removeManagedWorktree(project, worktreePath, { deleteBranch: true, branchName, force, forceDeleteBranch: true });
      removed.push(worktreePath);
    },
    ...options.provisioner,
  };
  const engine = new ContractEngine(db, { resolveProjectPath: () => project, worktreeProvisioner: provisioner, ...options });
  let count = 0;
  return {
    db,
    home,
    project,
    engine,
    removed,
    contract: (about) => engine.createContract({ projectId: 'proj', title: 'Payments', goal: 'Build the checkout', ...about }),
    attempt: async (contract, written = {}) => {
      count += 1;
      const sessionId = `session-${count}`;
      const added = engine.addAttempt({ contractId: contract.id, label: `Attempt ${count}`, driverId: 'native', sessionId, summary: 'At work' });
      const { worktreePath: worktree, branchName: branch } = await provisioner.createWorktree({
        projectId: 'proj', projectPath: project, contractId: contract.id, attemptId: added.id, label: added.label,
      });
      engine.updateAttempt(added.id, { worktreePath: worktree, branchName: branch });
      write(worktree, written);
      return { id: added.id, sessionId, worktree, branch };
    },
    ends: ({ sessionId }, says = 'Done.', status = 'completed') => engine.onPostTurn({ sessionId, status, content: says }),
    end: () => {
      engine.dispose();
      db.close();
      if (existsSync(home)) rmSync(home, { recursive: true, force: true });
    },
  };
}
