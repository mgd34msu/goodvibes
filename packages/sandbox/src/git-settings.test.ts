import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitSettingsCopy } from './git-settings.ts';
import { ASIDE } from './helper-questions.ts';

const BRANCH = (name: string): string => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/main\n`;

// With Landlock, a program is told the length of the real file, and some read no more than that. Such a program writes the settings
// anew from what it has read, so what is cut off there would be lost for the person.
test('Nothing that a person sets is lost while a program with the lock of the settings reads and writes them', () => {
  const top = mkdtempSync(join(tmpdir(), 'git-settings-'));
  for (const [i, { args, now }] of [
    { args: ['mine.other', 'yes'], now: '[mine]\n\tvalue = kept\n\tother = yes\n' },
    { args: ['--unset', 'mine.value'], now: '' },
  ].entries()) {
    for (const isAskedBefore of [true, false]) {
      const folder = mkdtempSync(join(top, `repository-${i}-`));
      const copies = mkdtempSync(join(top, `copies-${i}-`));
      const file = join(folder, 'config');
      writeFileSync(file, `[mine]\n\tvalue = kept\n${BRANCH('one')}`);
      const settings = new GitSettingsCopy(copies, 0, file);
      expect(settings.prepare()).toBe(true);

      writeFileSync(`${settings.copy}.lock`, '');
      const before = readFileSync(file).length;
      expect(Bun.spawnSync(['git', 'config', '--file', file, ...args]).exitCode).toBe(0);
      expect(settings.lookAndPutRealFirst()).toBe('aside');
      const length = isAskedBefore ? before : readFileSync(file).length;
      const read = readFileSync(`${settings.folder}${ASIDE}`, 'latin1').slice(0, length);
      expect(read).toHaveLength(length);
      writeFileSync(`${settings.copy}.lock`, read + BRANCH('two'));
      renameSync(`${settings.copy}.lock`, settings.copy);

      expect(settings.lookAndPutRealFirst()).toBe('');
      expect(readFileSync(file, 'utf8')).toBe(`${now}${BRANCH('one')}${BRANCH('two')}`);
      expect(settings.finish()).toEqual([]);
    }
  }
});
