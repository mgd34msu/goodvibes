import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBubblewrapPath, detectSeatbeltPath } from '@goodvibes/sandbox';
import { createBundleCapabilityGuard } from './bundles.ts';
import { defaultHostExec } from './confinement.ts';
import { removePluginFolders } from './plugin-folders.ts';

const before = process.env['HOME'];
let home = '';
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-plugin-home-')));
  process.env['HOME'] = home;
  mkdirSync(join(home, 'project'));
  writeFileSync(join(home, 'notes.txt'), 'mine');
});
afterEach(() => {
  if (before === undefined) delete process.env['HOME'];
  else process.env['HOME'] = before;
  rmSync(home, { recursive: true, force: true });
});

test('what a plugin writes to its home folder is there the next time, goes only with that plugin, and nothing else of the person is reached', async () => {
  if (detectBubblewrapPath() === null && detectSeatbeltPath() === null) return;
  const dataDir = join(home, '.goodvibes', 'v4');
  const run = (id: string, command: string) =>
    defaultHostExec(
      {
        ecosystemDir: join(dataDir, 'ecosystem'),
        getEffectiveWorkspaceRoot: () => join(home, 'project'),
        isOsContainmentRequired: () => true,
        callbacks: {},
      },
      id,
      createBundleCapabilityGuard(id, { runtime: ['shell.exec', 'filesystem.write'], tools: [], hooks: [], configDomains: [], channels: [] }),
      'sh',
      ['-c', command],
    );
  const made = await run('one', 'mkdir -p ~/.local/share/one && echo -n state > ~/.local/share/one/db && echo -n out > ~/project/out');
  expect([made.exitCode, made.stderr]).toEqual([0, '']);
  expect(readFileSync(join(home, 'project', 'out'), 'utf8')).toBe('out');
  await run('two', 'echo -n other > ~/state');

  expect((await run('one', 'cat ~/.local/share/one/db')).stdout).toBe('state');
  for (const path of ['notes.txt', 'new.txt', '.goodvibes/v4/plugin-homes/plugin-two/state', '.goodvibes/v4/x']) {
    // The home folder of a test lies in `/tmp`, of which the command has its own, so writing may give no error here.
    expect([path, (await run('one', `cat ${home}/${path}; echo evil > ${home}/${path}`)).stdout]).toEqual([path, '']);
  }
  expect(readdirSync(home).sort()).toEqual(['.goodvibes', 'notes.txt', 'project']);
  expect(readdirSync(dataDir).sort()).toEqual(['plugin-homes', 'session-tmp']);
  expect(readFileSync(join(home, 'notes.txt'), 'utf8')).toBe('mine');

  await removePluginFolders(dataDir, 'plugin', 'one');
  expect(readdirSync(join(dataDir, 'plugin-homes'))).toEqual(['plugin-two']);
  expect((await run('two', 'cat ~/state')).stdout).toBe('other');
  expect((await run('one', 'cat ~/.local/share/one/db')).stdout).toBe('');
  expect(existsSync(join(home, 'project', 'out'))).toBe(true);
});
