import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitHomeReplacement, finishHomeReplacement, prepareHomeReplacement } from './index.ts';

test('a replacement of the data that is cut off anywhere leaves the old data, or the new after the next start, never a mix', () => {
  const root = mkdtempSync(join(tmpdir(), 'gv-replace-'));
  const write = (dir: string, files: Record<string, string>): void => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
  };
  const read = (dir: string): Record<string, string> => Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path.slice(dir.length + 1), readFileSync(path, 'utf8')]),
  );
  const old = { 'goodvibes.db': 'old', 'goodvibes.db-wal': 'old log', 'secrets.key.meta': 'old', 'skills/mine': 'mine', 'keys.json': 'old' };
  const fresh = { 'goodvibes.db': 'new', 'secrets.key': 'new', 'skills/theirs': 'theirs', 'keys.json': 'new' };
  const after = { ...fresh, 'skills/mine': 'mine' };
  const remove = ['secrets.key.meta'];
  try {
    const home = join(root, 'whole');
    write(home, old);
    write(prepareHomeReplacement(home), fresh);
    commitHomeReplacement(home, remove);
    expect(read(home)).toEqual(after);
    expect(readdirSync(home).filter((name) => name.startsWith('.'))).toEqual([]);

    // Something in the way: refused before anything is touched.
    const blocked = join(root, 'blocked');
    write(blocked, old);
    rmSync(join(blocked, 'keys.json'));
    symlinkSync(join(home, 'keys.json'), join(blocked, 'keys.json'));
    write(prepareHomeReplacement(blocked), fresh);
    expect(() => commitHomeReplacement(blocked, remove)).toThrow(/is a link and in the way/);
    finishHomeReplacement(blocked);
    expect(read(blocked)).toEqual({ 'goodvibes.db': 'old', 'goodvibes.db-wal': 'old log', 'secrets.key.meta': 'old', 'skills/mine': 'mine' });

    // Cut off after the deciding step, with none, one, ... of the files in their places.
    for (let moved = 0; moved <= Object.keys(fresh).length; moved += 1) {
      const cut = join(root, `cut-${moved}`);
      write(cut, old);
      const files = prepareHomeReplacement(cut);
      write(files, fresh);
      write(join(files, '..'), { 'plan.json': JSON.stringify({ version: 1, remove }) });
      renameSync(join(cut, '.import-preparing'), join(cut, '.import-ready'));
      for (const name of Object.keys(fresh).slice(0, moved)) {
        if (name.endsWith('.db')) rmSync(join(cut, `${name}-wal`));
        renameSync(join(cut, '.import-ready/files', name), join(cut, name));
      }
      finishHomeReplacement(cut);
      expect(read(cut)).toEqual(after);
      expect(existsSync(join(cut, '.import-ready'))).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
