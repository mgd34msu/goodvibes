import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBubblewrapPath, runContained } from './index.ts';

test('a command commits as the person would in that folder, and sees nothing private of their Git settings', async () => {
  if (detectBubblewrapPath() === null) return;
  const names = ['HOME', 'XDG_CONFIG_HOME', 'GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME', 'GIT_CONFIG_GLOBAL'];
  const before = names.map((name) => [name, process.env[name]] as const);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-identity-')));
  try {
    for (const name of names) delete process.env[name];
    process.env['HOME'] = home;
    writeFileSync(join(home, '.gitconfig'), [
      '[user]', 'name = Me', 'email = me@example.invalid',
      '[url "https://private@example.invalid/"]', 'insteadOf = x:',
      '[filter "lfs"]', 'process = git-lfs filter-process', '[filter "other"]', 'clean = private-program',
      '[includeIf "gitdir:~/work/"]', 'path = work.inc',
      '[includeIf "gitdir:~/elsewhere/"]', 'path = elsewhere.inc',
    ].join('\n'));
    writeFileSync(join(home, 'work.inc'), '[user]\nemail = me@work.invalid\n[core]\nsshCommand = private\n');
    writeFileSync(join(home, 'elsewhere.inc'), '[user]\nemail = private@elsewhere.invalid\n');
    for (const project of ['own', 'work/a']) {
      mkdirSync(join(home, project), { recursive: true });
      Bun.spawnSync(['git', 'init', '-q'], { cwd: join(home, project) });
    }
    const run = async (cwd: string, command: string): Promise<string> =>
      (await runContained(['sh', '-c', command], { cwd: join(home, cwd), useBubblewrap: true })).stdout;
    const commit = 'git commit -q --allow-empty -m x && git log -1 --format="%an %ae"';

    expect(await run('own', commit)).toBe('Me me@example.invalid\n');
    expect(await run('work/a', commit)).toBe('Me me@work.invalid\n');
    expect(await run('work', `cd a && ${commit}`)).toBe('Me me@work.invalid\n');
    expect(await run('.', `cd own && ${commit}`)).toBe('Me me@example.invalid\n');
    expect(await run('own', 'git config --global user.name Later && git commit -q --allow-empty -m x && git log -1 --format=%an')).toBe('Later\n');
    const seen = await run('own', 'git config --list; cat "$(dirname "$GIT_CONFIG_SYSTEM")"/*');
    expect(seen).not.toContain('private');
    // Without it, a command would store large files in Git itself.
    expect(seen).toContain('filter.lfs.process=git-lfs filter-process\n');
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});
