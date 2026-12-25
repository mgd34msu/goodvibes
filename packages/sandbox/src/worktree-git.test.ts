import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBubblewrapPath, runContained, wrapContainedCommand } from './index.ts';

test('Git works in a worktree without a way to the hooks and settings of the project or to another project', async () => {
  if (detectBubblewrapPath() === null) return;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gv-worktree-')));
  const git = (cwd: string, ...args: string[]): string =>
    Bun.spawnSync(['git', '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args], { cwd }).stdout.toString().trim();
  try {
    for (const name of ['project', 'other']) {
      mkdirSync(join(root, name));
      git(join(root, name), 'init', '-q');
      git(join(root, name), 'commit', '-q', '--allow-empty', '-m', 'one');
      git(join(root, name), 'worktree', 'add', '-q', '-b', 'side', join(root, `${name}-side`));
    }
    const cwd = join(root, 'project-side');
    const project = join(root, 'project', '.git');
    const run = (command: string) => runContained(['sh', '-c', command], { cwd, useBubblewrap: true });

    const commit = await run('echo b > b && git add b && git -c user.name=x -c user.email=x@example.invalid commit -qm two && git log --format=%s');
    expect(commit.stdout).toBe('two\none\n');
    expect(git(join(root, 'project'), 'log', '--format=%s', 'side')).toBe('two\none');

    const settings = readFileSync(join(project, 'config'), 'utf8');
    await run(`git config core.pager evil; echo evil >> ${project}/config; echo evil > ${project}/hooks/post-commit; rm -rf ${project}/hooks; mv ${project}/worktrees ${project}/moved`);
    expect(readFileSync(join(project, 'config'), 'utf8')).toBe(settings);
    expect([existsSync(join(project, 'hooks', 'post-commit')), existsSync(join(project, 'hooks')), existsSync(join(project, 'moved'))]).toEqual([false, true, false]);

    // The command can write this file itself.
    writeFileSync(join(cwd, '.git'), readFileSync(join(root, 'other-side', '.git')));
    expect(wrapContainedCommand(['true'], { cwd, useBubblewrap: true }).cmd.filter((arg) => arg.startsWith(join(root, 'other')))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
