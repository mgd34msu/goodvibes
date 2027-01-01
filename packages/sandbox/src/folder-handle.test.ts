import { expect, test } from 'bun:test';
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFolder, putWholeIn, writeWholeIn } from './folder-handle.ts';

const isMac = process.platform === 'darwin';

const runnerIn = (dir: string) => (...argv: string[]): string => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(argv, { cwd: dir });
  if (exitCode !== 0) throw new Error(`${argv.join(' ')}: ${stderr}`);
  return stdout.toString();
};

test('a new file is open to the same people as one that any other program makes there', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gv-held-')));
  const run = runnerIn(dir);
  const umask = process.umask();
  const folder = openFolder(dir);
  try {
    // Without the name, the size and the times.
    const rightsOf = (name: string): string => (isMac
      ? run('/bin/ls', '-lne', name).replace(/^(\S+).*/, '$1')
      : `${(statSync(join(dir, name)).mode & 0o7777).toString(8)} ${Bun.which('getfacl') ? run('getfacl', '-cn', name) : ''}`);
    const compare = async (about: string, mask: number): Promise<string> => {
      process.umask(mask);
      run('touch', `${about}-theirs`);
      await putWholeIn(folder, `${about}-changed`, Buffer.from('new'), () => {});
      writeWholeIn(folder, `${about}-made`, Buffer.from('new'));
      const theirs = rightsOf(`${about}-theirs`);
      expect([rightsOf(`${about}-changed`), rightsOf(`${about}-made`)]).toEqual([theirs, theirs]);
      return theirs;
    };
    await compare('closed', 0o077);
    expect(statSync(join(dir, 'closed-made')).mode & 0o777).toBe(0o600);
    await compare('shared', 0o002);
    expect(statSync(join(dir, 'shared-made')).mode & 0o777).toBe(0o664);
    // What the folder gives on counts more than the umask.
    if (isMac) run('/bin/chmod', '+a', 'nobody allow read,file_inherit', '.');
    else if (Bun.which('setfacl')) run('setfacl', '-d', '-m', 'g:65534:rw', '.');
    else return;
    // macOS shows the number of that user.
    expect(await compare('listed', 0o077)).toContain(isMac ? 'inherited allow read' : 'group:65534:rw');
  } finally {
    process.umask(umask);
    folder.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a folder that is deeper than any path is long goes whole, and nothing goes that a link in it leads to', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gv-held-')));
  const mine = join(dir, 'mine');
  mkdirSync(join(mine, 'folder'), { recursive: true });
  writeFileSync(join(mine, 'folder', 'file'), 'mine');
  const top = openFolder(dir);
  const makeDeep = (name: string): void => {
    let folder = top.folder(name, 'make');
    for (let level = 0; level < 300; level += 1) {
      folder.makeLink('link', Buffer.from(mine));
      closeSync(folder.open('file', constants.O_WRONLY | constants.O_CREAT));
      const next = folder.folder('a-folder-with-a-name', 'make');
      folder.close();
      folder = next;
    }
    folder.close();
    // As Go does with its packages.
    top.chmod(name, 0o500);
  };
  try {
    for (const name of ['all', 'now']) {
      makeDeep(name);
      if (name === 'all') await top.removeAll(name);
      else top.removeNow(name);
      expect(top.names()).toEqual(['mine']);
      expect(readFileSync(join(mine, 'folder', 'file'), 'utf8')).toBe('mine');
    }
  } finally {
    top.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that takes the place of another one is open to the same people and keeps its attributes', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gv-held-')));
  const run = runnerIn(dir);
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
      await putWholeIn(folder, 'a.txt', Buffer.from('after'), () => {});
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
