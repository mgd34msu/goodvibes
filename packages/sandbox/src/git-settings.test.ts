import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitSettingsCopy } from './git-settings.ts';
import { NOT_EMPTY, SettingsWrite } from './git-settings-file.ts';
import { openFolder } from './folder-handle.ts';
import { ASIDE } from './mount-helper.ts';
import { StandInFolders } from './new-file-staging.ts';
import { listStandInRoots } from './paths.ts';

const BRANCH = (name: string): string => `[branch "${name}"]\n\tremote = origin\n\tmerge = refs/heads/main\n`;

// Git stops at settings that are cut off somewhere, and at a lock that nobody takes away any more. So that would close the
// repository to the person until they repair it by hand.
test('Settings that were half written when GoodVibes was killed are whole after its next start, and nobody is locked out of them', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'git-settings-')));
  const root = listStandInRoots(home)[0] ?? '';
  mkdirSync(root, { recursive: true });
  const many = Array.from({ length: 300 }, (_, i) => BRANCH(`feature-${i}`)).join('');
  const [short, long] = [`[mine]\n\tvalue = kept\n${many}`, `[mine]\n\tvalue = kept\n${BRANCH('one')}${many}`];
  const changed = `${long}[mine]\n\tother = yes\n`;
  for (const [i, { before, now, half, then }] of [
    { before: short, now: long, half: long.slice(0, 4096) + short.slice(4096), then: long },
    { before: long, now: short, half: short.slice(0, 4096) + long.slice(4096), then: short },
    { before: long, now: short, half: short.padEnd(long.length, '\n'), then: short },
    // The person has set something since.
    { before: short, now: long, half: changed, then: changed },
  ].entries()) {
    const repository = join(home, String(i));
    const [file, hooks] = [join(repository, 'config'), join(repository, 'hooks')];
    mkdirSync(hooks, { recursive: true });
    writeFileSync(file, before);
    const folder = openFolder(repository);
    const write = new SettingsWrite(folder, file, root);
    write.prepare(Buffer.from(now), Buffer.from(before));
    // As if a new file could not take the place of the old one.
    for (const name of readdirSync(hooks)) unlinkSync(join(hooks, name));
    write.put(folder);
    expect(readFileSync(file, 'utf8')).toBe(now);
    folder.close();
    writeFileSync(file, half);
    writeFileSync(`${file}.lock`, NOT_EMPTY);
    // A process that is no longer running was writing it.
    const [note = '', ...others] = readdirSync(root);
    expect(others).toEqual([]);
    renameSync(join(root, note), join(root, note.replace(/^\d+-\w+/, '1-1')));

    StandInFolders.finishAbandoned(home);
    expect(readFileSync(file, 'utf8')).toBe(then);
    expect(readdirSync(repository).sort()).toEqual(['config', 'hooks']);
    expect(readdirSync(root)).toEqual([]);
  }
});

// With Landlock, a program is told the length of the real file, and some read no more than that. Such a program writes the settings
// anew from what it has read, so what is cut off there would be lost for the person.
test('Nothing that a person sets is lost while a program with the lock of the settings reads and writes them', () => {
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'git-settings-')));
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
