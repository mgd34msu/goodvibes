import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expectProfilesToStay } from './harness-profiles.testing.ts';
import { detectBubblewrapPath, runContained } from './index.ts';

test('programs of the home folder run and can not be changed, and no secret beside them is seen', async () => {
  if (detectBubblewrapPath() === null) return;
  const before = { HOME: process.env['HOME'], PATH: process.env['PATH'] };
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-programs-')));
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
    chmodSync(join(home, path), 0o755);
  };
  try {
    put('.tool/bin/one', '#!/bin/sh\necho one\n');
    put('.nvm/versions/node/v1/bin/two', '#!/bin/sh\necho two\n');
    put('.local/share/three/versions/3', '#!/bin/sh\necho three\n');
    mkdirSync(join(home, '.local/bin'));
    symlinkSync(join(home, '.local/share/three/versions/3'), join(home, '.local/bin/three'));
    put('.local/share/mise/installs/node/1/bin/four', '#!/bin/sh\necho four\n');
    for (const secret of [
      '.tool/config.yml', '.nvm/versions/node/v1/etc/npmrc', '.local/share/three/auth.json', '.local/share/keyrings/k',
      '.local/share/mise/installs/node/1/etc/npmrc', '.npmrc', '.cargo/credentials.toml', '.ssh/id', 'notes.txt',
    ]) put(secret, 'private');
    symlinkSync('1', join(home, '.local/share/mise/installs/node/latest'));
    mkdirSync(join(home, 'project'));
    process.env['HOME'] = home;
    process.env['PATH'] = [
      '.tool/bin', '.nvm/versions/node/v1/bin', '.local/bin', '.local/share/mise/installs/node/latest/bin', '.cargo/bin', '.ssh', '',
    ].map((folder) => join(home, folder)).concat('/usr/bin', '/bin').join(':');
    const run = (command: string) => runContained(['sh', '-c', command], { cwd: join(home, 'project'), useBubblewrap: true });

    expect((await run('one; two; three; four')).stdout).toBe('one\ntwo\nthree\nfour\n');
    expect((await run(`grep -rl private ${home}; true`)).stdout).toBe('');
    expect((await run('echo evil > ../.tool/bin/one; echo evil > ../.local/bin/five; one; five')).stdout).toBe('one\n');
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test('a command does not get to what GoodVibes keeps for Antigravity, nor changes a folder that it only gets to read', async () => {
  if (detectBubblewrapPath() === null) return;
  const before = process.env['HOME'];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gv-profiles-')));
  try {
    process.env['HOME'] = home;
    await expectProfilesToStay(home);
  } finally {
    if (before === undefined) delete process.env['HOME'];
    else process.env['HOME'] = before;
    rmSync(home, { recursive: true, force: true });
  }
});
