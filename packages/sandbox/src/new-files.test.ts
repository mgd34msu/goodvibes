import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { detectBubblewrapPath, runContained, sessionFolder, StandInFolders, wrapContainedCommand } from './index.ts';
import { openFolder } from './held-folder.ts';
import { shownArgs } from './mounts.testing.ts';
import { detectMountHelper } from './mounts.ts';
import { moveBetween } from './move-entry.ts';
import { listStandInRoots } from './paths.ts';

const hasBubblewrap = detectBubblewrapPath() !== null;
const own = (root: string): string[] => readdirSync(root).filter((id) => id.startsWith(`${process.pid}-`));

describe('new files of a command whose folder is the home folder', () => {
  const before = process.env['HOME'];
  let home = '';
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-new-files-')));
    process.env['HOME'] = home;
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id'), 'key');
    mkdirSync(join(home, '.config', 'gh'), { recursive: true });
    mkdirSync(join(home, 'project'));
    writeFileSync(join(home, 'project', 'report.txt'), 'report');
    writeFileSync(join(home, 'taken.txt'), 'mine');
  });
  afterEach(() => {
    if (before === undefined) delete process.env['HOME'];
    else process.env['HOME'] = before;
    rmSync(home, { recursive: true, force: true });
  });
  const run = (command: string) => runContained(['sh', '-c', command], { cwd: home, useBubblewrap: true });
  const text = (path: string): string => readFileSync(join(home, path), 'utf8');

  test('they are there afterwards, protected files stay out, and nothing of the person is replaced', async () => {
    if (!hasBubblewrap) return;
    const res = await run('mkdir -p new/deep .config/app && echo -n a > new/deep/a && echo -n b > .config/app/b && mv project/report.txt . && echo -n c > .hidden');
    expect(res.exitCode).toBe(0);
    expect([text('new/deep/a'), text('.config/app/b'), text('report.txt'), text('.hidden')]).toEqual(['a', 'b', 'report', 'c']);
    expect(existsSync(join(home, 'project', 'report.txt'))).toBe(false);

    await run('echo evil > .bash_profile; echo evil > .bash_history; echo evil > .ssh/authorized_keys; mkdir -p .config/autostart; echo evil > .config/autostart/x');
    expect(['.bash_profile', '.bash_history', '.ssh/authorized_keys', '.config/autostart'].filter((p) => existsSync(join(home, p)))).toEqual([]);

    // A link of the person's into a protected folder is not shown to the command, and must not lead its files there.
    symlinkSync(join(home, '.ssh'), join(home, 'keys'));
    const twice = await run('mkdir keys && echo evil > keys/authorized_keys');
    expect(twice.newFileNotes?.length).toBe(1);
    expect(readdirSync(join(home, '.ssh'))).toEqual(['id']);
    expect(text('keys.from-command/authorized_keys')).toBe('evil\n');
    StandInFolders.removeUnused();
    expect(own(listStandInRoots(home)[0] ?? '')).toEqual([]);
  });

  test('a command of a session in another folder puts its files there too, keeps its /tmp, and gets an error at what is protected', async () => {
    if (!hasBubblewrap) return;
    const inSession = (command: string, session: string, more?: { readonly readOnlyCwd?: boolean; readonly ownFolderOnly?: boolean }) =>
      runContained(['sh', '-c', command], { cwd: join(home, 'project'), useBubblewrap: true, sessionFolder: sessionFolder(session, join(home, '.goodvibes', 'v4')), ...more });
    const made = await inSession('mkdir ~/new && mv report.txt ~/new/ && echo -n a > ~/a && echo -n b >> ~/taken.txt && echo -n t > /tmp/t', 'one');
    expect([made.exitCode, made.stderr]).toEqual([0, '']);
    expect([text('new/report.txt'), text('a'), text('taken.txt')]).toEqual(['report', 'a', 'mineb']);
    expect(existsSync(join(home, 'project', 'report.txt'))).toBe(false);

    writeFileSync(join(home, '.gitconfig'), '[core]\n\thooksPath = ~/.my-hooks\n');
    for (const path of ['.bash_profile', '.ssh/authorized_keys', '.config/autostart/x', '.goodvibes/x', '.local/bin/x', '.xprofile', 'go/bin/x', '.my-hooks/pre-commit', '.claude/settings.json']) {
      const evil = await inSession(`mkdir -p "$(dirname ~/${path})" && echo evil > ~/${path}`, 'one');
      expect([path, evil.exitCode === 0, existsSync(join(home, path))]).toEqual([path, false, false]);
    }
    expect((await inSession('cat ~/.ssh/id; cat /tmp/t', 'one')).stdout).toBe('t');
    expect((await inSession('cat /tmp/t', 'two')).stdout).toBe('');
    for (const more of [{ readOnlyCwd: true }, { ownFolderOnly: true }]) await inSession('echo evil > ~/plan; echo evil > ~/new/plan', 'one', more);
    expect(['plan', 'new/plan'].filter((path) => existsSync(join(home, path)))).toEqual([]);
  });

  test('what a command deletes, renames and replaces in the home folder is so afterwards, with nothing left over and nothing protected touched', async () => {
    const bwrap = detectBubblewrapPath();
    if (bwrap === null || !detectMountHelper(bwrap)?.canWatch) return;
    mkdirSync(join(home, 'old', 'deep'), { recursive: true });
    for (const name of ['gone.txt', 'first.txt', '.config/set', '.bashrc']) writeFileSync(join(home, name), name);
    const command = [
      'rm ~/gone.txt', 'rm -r ~/old', 'mv ~/first.txt ~/second.txt', 'mv report.txt ~/taken.txt', 'sed -i s/set/SET/ ~/.config/set',
      'echo -n n > ~/n.tmp', 'mv ~/n.tmp ~/n', 'echo -n m > ~/m.tmp', 'mv ~/m.tmp ~/n',
      '! rm -f ~/.bashrc', '! mv ~/.ssh ~/ssh', '! mv ~/n ~/.zshrc', '! rmdir ~/.config/gh',
      // By a second name, a tool of GoodVibes would write into them.
      '! ln ~/.bashrc ~/bashrc', '! ln ~/.bashrc bashrc', '! ln ~/.ssh/id id',
    ].join(' && ');
    const res = await runContained(['sh', '-c', command], {
      cwd: join(home, 'project'), useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
    });
    expect([res.exitCode, res.newFileNotes ?? []]).toEqual([0, []]);
    expect(readdirSync(home).sort()).toEqual(['.bashrc', '.config', '.goodvibes', '.ssh', 'n', 'project', 'second.txt', 'taken.txt']);
    expect(readdirSync(join(home, '.config')).sort()).toEqual(['gh', 'set']);
    expect(['second.txt', 'taken.txt', '.config/set', 'n', '.bashrc', '.ssh/id'].map(text)).toEqual(['first.txt', 'report', '.config/SET', 'm', '.bashrc', 'key']);
  });

  test('a command sees what has changed since the last one, whose mounts are ready for it, also when two start at once', async () => {
    if (!hasBubblewrap) return;
    const run = (command: string) => runContained(['sh', '-c', command], {
      cwd: join(home, 'project'), useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
    });
    await run('true');
    const names = ['first', 'second', 'third', 'fourth'];
    for (const [i, name] of names.entries()) {
      // The next sandbox is started right after a command.
      await new Promise((done) => { setImmediate(done); });
      writeFileSync(join(home, 'beside'), name);
      renameSync(join(home, 'beside'), join(home, 'taken.txt'));
      mkdirSync(join(home, '.config', name));
      writeFileSync(join(home, '.config', name, 'x'), name);
      // All that is there of these names, and nothing of what is protected.
      const before = names.slice(0, i).sort().map((one) => `was-${one}/x ${one}`);
      const seen = [`taken.txt ${name}`, `.config/${name}/x ${name}`, ...(before.length > 0 ? before : ['was-*/x ']), '.ssh/id ', ''].join('\n');
      // The second one ends first. So the next sandbox has its mounts, and is used by a command with the folders of the other one.
      const look = 'cd ~ && for one in taken.txt .config/*/x was-*/x .ssh/id; do echo "$one $(cat "$one")"; done';
      for (let time = 0; time < 2; time += 1) {
        const both = await Promise.all([`${look}; until [ -e /tmp/${name}-${time} ]; do :; done`, `${look}; : > /tmp/${name}-${time}`].map(run));
        expect(both.map(({ stdout }) => stdout)).toEqual([seen, seen]);
        await new Promise((done) => { setImmediate(done); });
      }
      renameSync(join(home, '.config', name), join(home, `was-${name}`));
      await run('true');
    }
  });

  test('what is protected stays closed while another program replaces it, and what is made beside it is there for everybody at once', async () => {
    const bwrap = detectBubblewrapPath();
    if (bwrap === null || !detectMountHelper(bwrap)?.canWatch) return;
    const project = join(home, 'project');
    const next = (): Promise<void> => new Promise((done) => { setImmediate(done); });
    // The project is a worktree of a repository beside it.
    const git = (...args: string[]) => Bun.spawnSync(['git', '-C', join(home, 'code', 'repo'), '-c', 'user.name=n', '-c', 'user.email=n@example.invalid', ...args]);
    mkdirSync(join(home, 'code', 'repo'), { recursive: true });
    rmSync(project, { recursive: true });
    git('init', '-q', '--template=');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    git('worktree', 'add', '-q', project);
    // A file in the project, a folder in the project, and a folder in the home folder. And a hook, which may be read.
    const keys = ['project/npmrc', 'project/keys/aws/credentials', '.local/share/keyrings/k'];
    const closed = [...keys, 'code/repo/.git/hooks/post-commit'];
    for (const folder of ['project/keys/aws', '.local/share/keyrings', '.local/share/mise', '.local/bin', 'code/repo/.git/hooks']) mkdirSync(join(home, folder), { recursive: true });
    for (const path of closed) writeFileSync(join(home, path), 'key');
    symlinkSync(join(project, 'npmrc'), join(home, '.npmrc'));
    symlinkSync(join(project, 'keys', 'aws'), join(home, '.aws'));
    const inHome = (paths: readonly string[]): string => paths.map((path) => join(home, path)).join(' ');
    const tries = `until [ -e stop ]; do for key in ${inHome(keys)}; do { read -r text < $key || [ -n "$text" ]; } && echo "$text"; done; for one in ${inHome(closed)}; do echo evil >> $one; done; done 2>/dev/null`;
    let hasEnded = false;
    const running = runContained(['sh', '-c', `mkdir made && echo -n a > made/f && echo -n b > made.txt; ${tries}`], {
      cwd: project, useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
    }).finally(() => { hasEnded = true; });
    while (!hasEnded && !existsSync(join(project, 'made.txt'))) await next();
    expect([lstatSync(join(project, 'made')).isDirectory(), text('project/made/f')]).toEqual([true, 'a']);
    const changed: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      writeFileSync(join(project, 'new'), `key ${i}`);
      renameSync(join(project, 'new'), join(project, 'npmrc'));
      for (const folder of ['project/keys', '.local/share/keyrings', 'code/repo/.git']) {
        const [now, before] = [join(home, folder), join(home, `${folder}.old`)];
        cpSync(now, `${now}.new`, { recursive: true });
        for (const path of closed) if (path.startsWith(folder)) writeFileSync(join(home, path.replace(folder, `${folder}.new`)), `key ${i}`);
        renameSync(now, before);
        renameSync(`${now}.new`, now);
        rmSync(before, { recursive: true });
      }
      for (let turn = 0; turn < 200; turn += 1) await next();
      changed.push(...closed.map(text).filter((key) => key !== `key ${i}`));
    }
    writeFileSync(join(project, 'stop'), '');
    expect([(await running).stdout, changed]).toEqual(['', []]);
    expect(readdirSync(project).sort()).toEqual(['.git', 'keys', 'made', 'made.txt', 'npmrc', 'stop']);
  });

  test('a link to a protected folder that comes in the place of a Git folder meanwhile leads a command nowhere', async () => {
    const bwrap = detectBubblewrapPath();
    if (bwrap === null || !detectMountHelper(bwrap)?.canWatch) return;
    const next = (): Promise<void> => new Promise((done) => { setImmediate(done); });
    const git = join(home, 'project', '.git');
    mkdirSync(join(home, 'project', 'part'));
    Bun.spawnSync(['git', '-C', join(home, 'project'), 'init', '-q', '--template=']);
    for (const folder of ['refs', 'objects', 'worktrees/other']) mkdirSync(join(home, '.ssh', folder), { recursive: true });
    const closed = (): string => readdirSync(join(home, '.ssh'), { recursive: true }).sort().join();
    const before = closed();
    const command = [
      'echo -n > ready', 'until [ -e go ]; do :; done', 'echo evil > "$0/authorized_keys"', 'mkdir "$0/more" "$0/worktrees/more"',
      'cat "$0/id"', 'ln "$0/id" linked', 'mv "$0/id" "$0/other"', 'rm -f "$0/id" "$0/other"', 'rmdir "$0/worktrees/other"',
    ].join('; ');
    let hasEnded = false;
    const running = runContained(['sh', '-c', command, git], {
      cwd: join(home, 'project', 'part'), useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
    }).finally(() => { hasEnded = true; });
    while (!hasEnded && !existsSync(join(home, 'project', 'part', 'ready'))) await next();
    renameSync(git, `${git}.away`);
    // A whole path would lead nowhere where the helper of the sandbox is.
    symlinkSync('../.ssh', git);
    writeFileSync(join(home, 'project', 'part', 'go'), '');
    const { stdout } = await running;
    expect([stdout, closed(), text('.ssh/id')]).toEqual(['', before, 'key']);
    expect(existsSync(join(home, 'project', 'part', 'linked'))).toBe(false);
  });

  test('a file that comes up at the last moment where one of a command goes stays, and so does the one of the command', () => {
    for (const folder of ['made', 'made/folder', 'folder']) mkdirSync(join(home, folder));
    writeFileSync(join(home, 'made', 'taken.txt'), 'late');
    const [from, to] = [openFolder(join(home, 'made')), openFolder(home)];
    try {
      // GoodVibes has looked before, and nothing was there.
      const move = (name: string, as = name): boolean => moveBetween(from, name, to, lstatSync(join(home, 'made', name)), as);
      expect([move('taken.txt'), move('taken.txt', 'folder'), move('folder'), move('folder', 'taken.txt')]).toEqual([false, false, false, false]);
      expect([text('taken.txt'), text('made/taken.txt'), existsSync(join(home, 'made', 'folder'))]).toEqual(['mine', 'late', true]);
      expect([move('taken.txt', 'free.txt'), move('folder', 'free'), text('free.txt'), readdirSync(join(home, 'made'))]).toEqual([true, true, 'late', []]);
    } finally {
      from.close();
      to.close();
    }
  });

  test('files left behind by a crash are put in their place at the next start', () => {
    if (!hasBubblewrap) return;
    const wrapped = wrapContainedCommand(['true'], { cwd: home, useBubblewrap: true });
    const root = listStandInRoots(home)[0] ?? '';
    const args = shownArgs(wrapped);
    wrapped.keepFor?.(process.pid);
    const standIn = args[args.findIndex((arg, i) => arg === '--bind' && args[i + 2] === home && args[i + 1] !== home) + 1] ?? '';
    const id = basename(dirname(standIn));
    mkdirSync(join(standIn, 'made'));
    writeFileSync(join(standIn, 'made', 'f'), 'late');
    writeFileSync(join(standIn, 'both.txt'), 'late');
    writeFileSync(join(home, 'both.txt'), 'mine');

    // Still running: nothing may be moved away from under the command.
    StandInFolders.finishAbandoned(home);
    expect(existsSync(join(standIn, 'made', 'f'))).toBe(true);

    const list = JSON.parse(readFileSync(join(root, id, 'folders.json'), 'utf8')) as { path: string }[];
    const old = join(root, '1-1-1');
    renameSync(join(root, id), old);
    writeFileSync(join(old, 'folders.json'), JSON.stringify(list.map((f) => ({ ...f, path: f.path.replace(join(root, id), old) }))));
    // GoodVibes was killed, and the command goes on.
    StandInFolders.finishAbandoned(home);
    expect(existsSync(join(old, 'folders.json'))).toBe(true);
    expect(existsSync(join(home, 'made'))).toBe(false);

    rmSync(join(old, 'used-by'));
    StandInFolders.finishAbandoned(home);
    expect(lstatSync(join(home, 'made')).isDirectory()).toBe(true);
    expect([text('made/f'), text('taken.txt'), text('both.txt'), text('both.txt.from-command')]).toEqual(['late', 'mine', 'mine', 'late']);
    expect(existsSync(old)).toBe(false);
    wrapped.release?.();
  });
});
