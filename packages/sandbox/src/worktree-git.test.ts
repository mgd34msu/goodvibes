import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBubblewrapPath, runContained, sessionFolder, wrapContainedCommand } from './index.ts';
import { shownArgs } from './mounts.testing.ts';
import { detectMountHelper } from './mounts.ts';
import { expectSubmodulesToStay } from './submodules.testing.ts';
import { expectWorktreesToStay } from './worktrees.testing.ts';

async function inNewHome(work: (home: string) => Promise<void>): Promise<void> {
  const before = process.env['HOME'];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-home-')));
  try {
    process.env['HOME'] = home;
    await work(home);
  } finally {
    if (before === undefined) delete process.env['HOME'];
    else process.env['HOME'] = before;
    rmSync(home, { recursive: true, force: true });
  }
}

test('a command uses git worktree, and no worktree of another session or of the person is changed or lost', async () => {
  const bwrap = detectBubblewrapPath();
  if (bwrap === null || !detectMountHelper(bwrap)?.canMake) return;
  await inNewHome((home) => expectWorktreesToStay(home, (cwd, args) => Bun.spawnSync(['git', ...args], { cwd }).stdout.toString()));
});

test('a command commits in a submodule, and what Git would run from its folder stays as it is', async () => {
  if (detectBubblewrapPath() === null) return;
  await inNewHome((home) => expectSubmodulesToStay(home, (cwd, args) => Bun.spawnSync(['git', ...args], { cwd }).stdout.toString()));
});

test('Git works in a subfolder of a repository, whose other files can not be changed, and never opens the home folder', async () => {
  if (detectBubblewrapPath() === null) return;
  const before = process.env['HOME'];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-subfolder-')));
  const git = (cwd: string, ...args: string[]): string =>
    Bun.spawnSync(['git', '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args], { cwd }).stdout.toString().trim();
  const run = async (cwd: string, command: string): Promise<string> => (await runContained(['sh', '-c', command], { cwd, useBubblewrap: true })).stdout;
  try {
    process.env['HOME'] = home;
    const top = join(home, '.config');
    mkdirSync(join(top, 'app'), { recursive: true });
    mkdirSync(join(top, 'gh'));
    writeFileSync(join(top, 'gh', 'hosts.yml'), 'secret');
    writeFileSync(join(top, 'other'), 'one');
    git(top, 'init', '-q');
    git(top, 'add', 'other');
    git(top, 'commit', '-qm', 'one');
    writeFileSync(join(top, 'other'), 'changed by the person');

    expect(await run(join(top, 'app'), 'echo evil > ../other; echo evil > ../.git/hooks/post-commit; echo ../../app > ../.git/commondir; echo a > a; cat ../gh/hosts.yml')).toBe('');
    expect(await run(join(top, 'app'), 'git status --short; git add a && git -c user.name=x -c user.email=x@example.invalid commit -qm two && git log --format=%s')).toBe(' M ../other\n?? ./\ntwo\none\n');
    expect(readFileSync(join(top, 'other'), 'utf8')).toBe('changed by the person');
    expect(existsSync(join(top, '.git', 'hooks', 'post-commit'))).toBe(false);

    // Its history would show what is covered.
    git(top, 'add', '-A');
    git(top, 'commit', '-qm', 'three');
    expect(await run(join(top, 'app'), 'git show HEAD:gh/hosts.yml; cat ../other')).toBe('');

    git(home, 'init', '-q');
    git(home, 'add', '.config/app');
    git(home, 'commit', '-qm', 'home');
    mkdirSync(join(home, 'project', 'sub'), { recursive: true });
    writeFileSync(join(home, 'note'), 'private');
    expect(await run(join(home, 'project', 'sub'), 'git log; cat ../../note; ls ../..')).toBe('project\n');
  } finally {
    if (before === undefined) delete process.env['HOME'];
    else process.env['HOME'] = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a command commits and stashes around a closed file that Git tracks, and the Git of the person still sees what they changed in it', async () => {
  if (detectBubblewrapPath() === null) return;
  const before = process.env['KUBECONFIG'];
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'gv-closed-')));
  const git = (...args: string[]): string => Bun.spawnSync(['git', ...args], { cwd: project }).stdout.toString();
  try {
    process.env['KUBECONFIG'] = join(project, 'kube.yaml');
    git('init', '-q');
    git('config', 'user.name', 'x');
    git('config', 'user.email', 'x@example.invalid');
    for (const name of ['kube.yaml', 'a']) writeFileSync(join(project, name), 'one\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    for (const name of ['kube.yaml', 'a']) writeFileSync(join(project, name), 'changed by the person\n');

    const ran = await runContained(['sh', '-c', 'git commit -qam two && echo 3 > a && git stash -q && git status --short && cat a'], { cwd: project, useBubblewrap: true });
    expect(ran.stdout).toBe('changed by the person\n');
    expect(git('log', '--format=%s', '--name-only', 'HEAD^..HEAD')).toBe('two\n\na\n');
    expect(git('status', '--short')).toBe(' M kube.yaml\n');
    expect(readFileSync(join(project, 'kube.yaml'), 'utf8')).toBe('changed by the person\n');
  } finally {
    if (before === undefined) delete process.env['KUBECONFIG'];
    else process.env['KUBECONFIG'] = before;
    rmSync(project, { recursive: true, force: true });
  }
});

test('a command that commits the person\'s dotfiles puts nothing in the place of closed ones, in Git or as new files', async () => {
  if (detectBubblewrapPath() === null) return;
  await inNewHome(async (home) => {
    const git = (cwd: string, command: string): string => Bun.spawnSync(['sh', '-c', `git ${command}`], { cwd: join(home, cwd) }).stdout.toString();
    const settings = '[user]\n\tname = x\n\temail = x@example.invalid\n';
    writeFileSync(join(home, '.gitconfig'), settings);
    writeFileSync(join(home, '.profile'), 'one\n');
    git('.', 'init -q --bare .cfg; git --git-dir=.cfg --work-tree=. add .gitconfig .profile; git --git-dir=.cfg --work-tree=. commit -qm one');
    const dotfiles = join(home, 'dotfiles');
    mkdirSync(dotfiles);
    writeFileSync(join(dotfiles, 'npmrc'), 'registry=https://example.invalid/\n');
    writeFileSync(join(dotfiles, 'bashrc'), 'one\n');
    symlinkSync('dotfiles/npmrc', join(home, '.npmrc'));
    writeFileSync(join(dotfiles, 'save'), 'echo two >> ~/.profile; GIT_DIR=~/.cfg GIT_WORK_TREE=~ git commit -qam two\ngit init -q && git add -A && git commit -qm one');

    const ran = await runContained(['sh', 'save'], { cwd: dotfiles, useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')) });
    expect([ran.exitCode, ran.stderr]).toEqual([0, 'Closed to commands, so Git does not add it: npmrc\n']);
    expect(git('.', '--git-dir=.cfg show HEAD:.profile HEAD:.gitconfig')).toBe(`one\ntwo\n${settings}`);
    expect(git('dotfiles', 'ls-tree -r --name-only HEAD; git status --short')).toBe('bashrc\nsave\n?? npmrc\n');
  });
});

test('Git works in a worktree without a way to the hooks and settings of the project or to another project', async () => {
  const bwrap = detectBubblewrapPath();
  if (bwrap === null) return;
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

    // Another program, like Git itself, puts a new file in the place of the settings while a command runs.
    if (detectMountHelper(bwrap)?.canMove) {
      const waiting = run(`touch ready; until test -e go; do :; done; echo evil >> ${project}/config; echo evil > ${project}/new; mv ${project}/new ${project}/config; cat ${project}/config`);
      while (!existsSync(join(cwd, 'ready'))) await Bun.file(join(project, 'config')).text();
      git(join(root, 'project'), 'config', 'user.nick', 'y');
      writeFileSync(join(cwd, 'go'), '');
      const seen = (await waiting).stdout;
      expect(readFileSync(join(project, 'config'), 'utf8')).toBe(seen);
      expect([seen.includes('nick = y'), seen.includes('evil')]).toEqual([true, false]);
    }

    // In a session, Git can save which remote branch belongs to a branch. Anything else in that file could run a program.
    const inSession = await runContained(
      ['sh', '-c', 'git config branch.side.remote origin; git config branch.side.merge refs/heads/side; git config alias.x "!evil"; git config core.pager evil; git config branch.other.remote "ext::evil"'],
      { cwd, useBubblewrap: true, sessionFolder: sessionFolder('session', join(root, 'data')) },
    );
    expect(git(project, 'config', '--local', '--get-regexp', '^branch')).toBe('branch.side.remote origin\nbranch.side.merge refs/heads/side');
    expect(readFileSync(join(project, 'config'), 'utf8')).not.toContain('evil');
    // Without the helper, Git itself gets an error for that.
    expect(inSession.newFileNotes?.join()).toContain(detectMountHelper(bwrap) ? 'alias.x' : 'is closed to commands');

    // The command can write this file itself.
    writeFileSync(join(cwd, '.git'), readFileSync(join(root, 'other-side', '.git')));
    expect(shownArgs(wrapContainedCommand(['true'], { cwd, useBubblewrap: true })).filter((arg) => arg.startsWith(join(root, 'other')))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
