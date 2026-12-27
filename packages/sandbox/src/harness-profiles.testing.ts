import { expect } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runContained, sessionFolder, spawnContainedProcess } from './index.ts';

/**
 * A command tries to read a sign-in and to name a program to start in the folder that GoodVibes keeps for Antigravity. A program
 * that has a folder of its own there gets only that one. `home` is the home folder, and empty.
 */
export async function expectProfilesToStay(home: string): Promise<void> {
  const top = '.cache/goodvibes-harness-profiles';
  const [own, other, program] = [`${top}/antigravity/default/gemini`, `${top}/claude/other`, `${top}/antigravity/program`];
  const at = (path: string): string => join(home, path);
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  };
  const files = { [`${own}/sign-in`]: 'secret', [`${own}/config/servers`]: 'none', [`${other}/sign-in`]: 'secret', [`${program}/1/agy`]: 'program' };
  for (const [path, text] of Object.entries(files)) put(path, text);
  put('data/kept', 'kept');
  mkdirSync(at('data/config'));
  symlinkSync(at('data/config'), at('.config'));
  mkdirSync(at('project'));
  const now = (): Record<string, string> => Object.fromEntries(Object.keys(files).map((path) => [path, readFileSync(at(path), 'utf8')]));
  const shared = { cwd: at('project'), sessionFolder: sessionFolder('one', at('.goodvibes/v4')) };

  const command = `cd ${home}; cat ${Object.keys(files).join(' ')}; for file in ${Object.keys(files).join(' ')}; do echo evil > $file; done
    mv ${top} moved; mkdir ${top}/new; mv .cache away; echo more > .cache/file; echo evil > data/kept; cat data/kept .cache/file`;
  const { stdout } = await runContained(['sh', '-c', command], { ...shared, useBubblewrap: true, extraRwBinds: [at(own)], extraRoBinds: [at('data'), at(top)] });
  expect([stdout, now(), existsSync(at(`${top}/new`))]).toEqual(['keptmore\n', files, false]);

  const started = spawnContainedProcess(['sh', '-c', `cat ${own}/sign-in ${program}/1/agy ${other}/sign-in; for file in ${Object.keys(files).slice(1).join(' ')}; do echo new > $file; done`.replaceAll(top, at(top))], {
    ...shared, env: { PATH: '/usr/bin:/bin', HOME: home }, ownProfile: { writes: [at(own)], reads: [at(program)] },
  });
  expect(await new Response(started.stdout).text()).toBe('secretprogram');
  await started.exited;
  expect(now()).toEqual({ ...files, [`${own}/config/servers`]: 'new\n' });
}
