import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFolder, putWholeIn } from './held-folder.ts';

const isMac = process.platform === 'darwin';

test('a file that takes the place of another one is open to the same people and keeps its attributes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-held-'));
  const run = (...argv: string[]): string => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(argv, { cwd: dir });
    if (exitCode !== 0) throw new Error(`${argv.join(' ')}: ${stderr}`);
    return stdout.toString();
  };
  try {
    writeFileSync(join(dir, 'a.txt'), 'before');
    const about: string[][] = [];
    if (isMac) {
      run('/bin/chmod', '+a', 'nobody allow read', 'a.txt');
      run('/usr/bin/xattr', '-w', 'com.example.note', 'kept', 'a.txt');
      about.push(['/usr/bin/xattr', '-p', 'com.example.note', 'a.txt'], ['/usr/bin/stat', '-f', '%B', 'a.txt']);
    } else {
      if (Bun.which('setfacl')) {
        run('setfacl', '-m', 'u:65534:r', 'a.txt');
        about.push(['getfacl', '-n', 'a.txt']);
      }
      if (Bun.which('setfattr')) {
        run('setfattr', '-n', 'user.note', '-v', 'kept', 'a.txt');
        about.push(['getfattr', '-n', 'user.note', 'a.txt']);
      }
    }
    chmodSync(join(dir, 'a.txt'), 0o4640);
    const facts = (): string[] => about.map((argv) => run(...argv));
    // Without the time and the size, which are other ones now
    const listed = (): string[] => (isMac ? run('/bin/ls', '-le', 'a.txt').split('\n').slice(1) : []);
    const [had, wasListed] = [facts(), listed()];
    if (isMac) expect(wasListed.join()).toContain('nobody allow read');

    const folder = openFolder(dir);
    try {
      await putWholeIn(folder, 'a.txt', Buffer.from('after'), 0o644, () => {});
    } finally {
      folder.close();
    }

    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('after');
    expect(statSync(join(dir, 'a.txt')).mode & 0o7777).toBe(0o640);
    expect(facts()).toEqual(had);
    expect(listed()).toEqual(wasListed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
