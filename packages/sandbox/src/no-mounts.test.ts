import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expectProfilesToStay } from './harness-profiles.testing.ts';
import { detectLandlockBackend, detectSeatbeltPath, removeSessionFolder, runContained, sessionFolder } from './index.ts';
import { detectLandlockHelper } from './landlock-helper.ts';
import { expectSubmodulesToStay } from './submodules.testing.ts';
import { expectWorktreesToStay } from './worktrees.testing.ts';

// Where nothing can be mounted for a command: macOS, and Linux without bubblewrap.
const which = Bun.which;
const spy = spyOn(Bun, 'which').mockImplementation((name, options) => (name === 'bwrap' ? null : which(name, options)));
const landlock = detectLandlockBackend();
const canRun = detectSeatbeltPath() !== null || (landlock !== null && detectLandlockHelper(landlock.abiVersion) !== null);

const names = ['HOME', 'XDG_CONFIG_HOME'] as const;
const before = names.map((name) => process.env[name]);
let home = '';
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-no-mounts-')));
  process.env['HOME'] = home;
  delete process.env['XDG_CONFIG_HOME'];
});
afterEach(() => {
  for (const [i, name] of names.entries()) {
    const value = before[i];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
const data = (): string => join(home, '.goodvibes', 'v4');
const run = (cwd: string, command: string, session = 'one') =>
  runContained(['sh', '-c', command], { cwd: join(home, cwd), useBubblewrap: true, sessionFolder: sessionFolder(session, data()) });
const text = (path: string): string => readFileSync(join(home, path), 'utf8');

test('Git saves the remote branch of a branch and commits in a Git folder that lies elsewhere, but nothing that could run a program', async () => {
  if (!canRun) return;
  const as = '-c user.name=x -c user.email=x@example.invalid';
  const git = (cwd: string, command: string): string => Bun.spawnSync(['sh', '-c', `git ${as} ${command}`], { cwd: join(home, cwd) }).stdout.toString().trim();
  git('.', 'init -q --bare origin.git');
  git('.', 'init -q project');
  git('project', 'commit -q --allow-empty -m one');
  git('project', 'remote add origin ../origin.git');
  git('project', 'worktree add -q -b side ../side');
  git('.', 'init -q --separate-git-dir=apart.git apart');

  const pushed = await run('side', `echo a > a && git add a && git ${as} commit -qm two && git push -qu origin side && git switch -q -c next --track origin/side && git status -sb`);
  expect([pushed.exitCode === 0 || pushed.stderr, pushed.stdout, pushed.newFileNotes]).toEqual([true, '## next...origin/side\n', undefined]);
  expect(git('project', 'config --local --get-regexp ^branch')).toBe('branch.side.remote origin\nbranch.side.merge refs/heads/side\nbranch.next.remote origin\nbranch.next.merge refs/heads/side');
  expect(git('origin.git', 'log --format=%s side')).toBe('two\none');

  // By its full path, as programs call it that know where their Git is. The next one has to find it saved.
  const byPath = `env ${which('git')}`;
  const third = await run('side', `${byPath} switch -q -c third origin/side; ${byPath} status -sb; ${byPath} push -q -u origin third; ${byPath} status -sb; git status -sb`);
  expect([third.stdout, git('project', 'config --local --get-regexp ^branch.third')]).toEqual([
    '## third...origin/side\n## third...origin/third\n## third...origin/third\n',
    'branch.third.remote origin\nbranch.third.merge refs/heads/third',
  ]);

  // Without the variables of the command, as pre-commit and tox start it. The person's own settings are closed to it.
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = the person\n\temail = person@example.invalid\n[core]\n\tpager = closed\n');
  const bare = await run('apart', 'echo a > a && env -i HOME="$HOME" PATH="$PATH" git add a && env -i HOME="$HOME" PATH="$PATH" git commit -qm apart && git log --format="%s %an" && git config core.pager');
  expect([bare.stdout, bare.stderr]).toEqual(['apart the person\n', '']);

  for (const [cwd, folder] of [['side', 'project/.git'], ['apart', 'apart.git']] as const) {
    const settings = text(`${folder}/config`);
    await run(cwd, `git config core.pager evil; git config branch.side.remote 'ext::evil'; cd ../${folder} && echo evil >> config; echo evil > new; mv new config
      echo evil > hooks/post-commit; mv hooks moved; echo evil > commondir; echo evil > config.worktree`);
    expect(text(`${folder}/config`)).toBe(settings);
    expect(['hooks/post-commit', 'moved', 'commondir', 'config.worktree'].filter((path) => existsSync(join(home, folder, path)))).toEqual([]);
  }
});

test('a command uses git worktree, and no worktree of another session or of the person is changed or lost', async () => {
  if (canRun) await expectWorktreesToStay(home, (cwd, args) => Bun.spawnSync(['git', ...args], { cwd }).stdout.toString());
});

test('a command commits in a submodule, and what Git would run from its folder stays as it is', async () => {
  if (canRun) await expectSubmodulesToStay(home, (cwd, args) => Bun.spawnSync(['git', ...args], { cwd }).stdout.toString());
});

test('files directly in the home folder can be made, replaced and deleted, and what is protected there can not', async () => {
  if (!canRun) return;
  mkdirSync(join(home, 'project'));
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh', 'id'), 'key');
  writeFileSync(join(home, 'notes.txt'), 'old');
  writeFileSync(join(home, 'gone.txt'), 'old');
  writeFileSync(join(home, '.npmrc'), 'mine');
  const res = await run('project', 'rm ~/gone.txt && echo new > ~/next && mv ~/next ~/notes.txt && mkdir ~/folder && echo a > ~/folder/a');
  expect([res.exitCode, res.stderr]).toEqual([0, '']);
  expect([text('notes.txt'), text('folder/a'), existsSync(join(home, 'gone.txt'))]).toEqual(['new\n', 'a\n', false]);

  // Landlock gives a command no rights to what comes after it has started, not even to what it makes itself.
  const often = await run('project', `for i in $(seq 150); do echo $i > ~/next; mv ~/next ~/state; read x < ~/state; [ "$x" = $i ] || echo "$i: $x"; done
    for i in $(seq 150); do echo $i > ~/many$i; done; [ $(cat ~/many* | wc -l) = 150 ] && rm ~/many*
    printf '#!/bin/sh\\necho runs\\n' > ~/tool && chmod +x ~/tool && ~/tool`);
  expect([often.stdout, often.stderr, text('state')]).toEqual(['runs\n', '', '150\n']);

  const tried = await run('project', 'cat ~/.ssh/id; echo evil > ~/evil; mv ~/evil ~/.npmrc; rm ~/.npmrc; echo evil > ~/.netrc; mv ~/evil ~/.netrc; mv ~/.ssh ~/moved; true');
  expect(tried.stdout).toBe('');
  expect([text('.npmrc'), text('.ssh/id'), existsSync(join(home, '.netrc')), existsSync(join(home, 'moved'))]).toEqual(['mine', 'key', false, false]);

  // By a second name, a tool of GoodVibes would write into them.
  await run('project', 'for file in ~/.npmrc ~/.ssh/id; do ln $file ~/second; ln $file second; done');
  expect(['.npmrc', '.ssh/id'].map((path) => statSync(join(home, path)).nlink)).toEqual([1, 1]);
});

test('on macOS, a protected file that is not there yet can neither be made under a name that the disk takes for the same, nor come with the folder around it', async () => {
  if (detectSeatbeltPath() === null) return;
  mkdirSync(join(home, 'project'));
  const tried = await run('project', `echo evil > ~/.GITCONFIG; echo evil > ~/.gitcon\ufb01g; echo evil > ~/.git\u200cconfig; mkdir -p ~/made/git && echo evil > ~/made/git/config && mv ~/made ~/.config
    echo evil > ~/.CONFIG/GIT/CONFIG; echo mine > ~/.config/mine; echo mine > ~/.gitconfigs; echo done`);
  expect(tried.stdout).toBe('done\n');
  expect(readdirSync(home).filter((name) => /^\.g/i.test(name))).toEqual(['.gitconfigs']);
  expect([existsSync(join(home, '.config/git/config')), text('.config/mine')]).toEqual([false, 'mine\n']);
});

test('a command reaches a database and other programs of this computer by their sockets', async () => {
  if (!canRun) return;
  mkdirSync(join(home, 'project'));
  const port = 40_000 + (process.pid % 20_000);
  const sockets = [`/tmp/.s.PGSQL.${port}`, `/tmp/gv-theirs-${port}.sock`];
  const servers = sockets.map((unix) => Bun.listen({ unix, socket: { data: () => {} } }));
  try {
    const connect = `perl -MIO::Socket::UNIX -e 'print IO::Socket::UNIX->new($_) ? "yes " : "no " for @ARGV' ${sockets.join(' ')}`;
    expect(Bun.spawnSync(['sh', '-c', connect]).stdout.toString()).toBe('yes yes ');
    expect((await run('project', connect)).stdout).toBe('yes yes ');
  } finally {
    for (const server of servers) server.stop(true);
    for (const path of sockets) rmSync(path, { force: true });
  }
});

test('without bubblewrap a session keeps its files in /tmp, and neither sees those of others nor leaves any behind on Linux', async () => {
  if (!canRun) return;
  mkdirSync(join(home, 'project'));
  const theirs = mkdtempSync('/tmp/gv-theirs-');
  const name = basename(theirs);
  try {
    writeFileSync(join(theirs, 'secret'), 'secret');
    expect((await run('project', `mkdir /tmp/${name}-a && echo a > /tmp/${name}-a/a && echo b > /tmp/${name}-b`)).stderr).toBe('');
    const later = await run('project', `cat /tmp/${name}-a/a && mv /tmp/${name}-b /tmp/${name}-c && cat /tmp/${name}-c; cat ${theirs}/secret; echo evil > ${theirs}/new; mv ${theirs} /tmp/${name}-d; rm -rf ${theirs}`);
    expect(later.stdout).toBe('a\nb\n');
    expect(readFileSync(join(theirs, 'secret'), 'utf8')).toBe('secret');
    expect((await run('project', `cat /tmp/${name}-c; rm -f /tmp/${name}-c`, 'two')).stdout).toBe('');
    await removeSessionFolder('one', data());
    expect(readdirSync('/tmp').filter((entry) => entry.startsWith(name)).sort()).toEqual(landlock ? [name] : [name, `${name}-a`, `${name}-c`]);
    expect(readdirSync(theirs)).toEqual(['secret']);
  } finally {
    for (const path of [theirs, `${theirs}-a`, `${theirs}-b`, `${theirs}-c`]) rmSync(path, { recursive: true, force: true });
  }
});

test('a command does not get to what GoodVibes keeps for Antigravity, nor changes a folder that it only gets to read', async () => {
  if (canRun) await expectProfilesToStay(home);
});

test('everything here ran without bubblewrap', () => {
  expect(spy).toHaveBeenCalled();
  spy.mockRestore();
});
