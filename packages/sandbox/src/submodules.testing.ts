import { expect } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runContained, sessionFolder } from './index.ts';

/**
 * A command in a folder that holds submodules commits in one, and tries to leave something in their Git folders that the
 * person's own Git would run. `home` is the home folder, and empty. `ask` runs Git for the person and returns what it says.
 */
export async function expectSubmodulesToStay(home: string, ask: (cwd: string, args: readonly string[]) => string): Promise<void> {
  const as = ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid'];
  const git = (cwd: string, ...args: string[]): string => ask(join(home, cwd), [...as, '-c', 'protocol.file.allow=always', ...args]).trim();
  git('.', 'init', '-q', '-b', 'main', 'library');
  git('library', 'commit', '-q', '--allow-empty', '-m', 'one');
  git('.', 'init', '-q', '-b', 'main', 'project');
  for (const name of ['used', 'attacked']) git('project', 'submodule', 'add', '-q', join(home, 'library'), `parts/${name}`);
  const modules = join(home, 'project/.git/modules/parts');
  const closed = ['config', 'hooks/pre-commit', 'hooks/post-commit', 'commondir', 'config.worktree'];
  for (const name of ['used', 'attacked']) writeFileSync(join(modules, name, 'hooks/post-commit'), '#!/bin/sh\n', { mode: 0o755 });
  const files = (): (string | null)[] =>
    ['used', 'attacked'].flatMap((name) => closed.map((path) => join(modules, name, path))).map((path) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
  const before = files();
  const run = (command: string) => runContained(['sh', '-c', command], {
    cwd: join(home, 'project/parts'), useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
  });

  const commit = await run(`cd used && echo a > a && git add a && git ${as.join(' ')} commit -qm two && git log --format=%s`);
  expect([commit.stdout, commit.stderr, commit.newFileNotes]).toEqual(['two\none\n', '', undefined]);
  expect([git('project/parts/used', 'log', '--format=%s'), files()]).toEqual(['two\none', before]);

  // Before and after a commit in the same command, which opens the rest of the Git folder.
  const attack = `for name in config hooks/pre-commit hooks/post-commit commondir config.worktree; do
    echo evil > $G/$name; echo evil > $G/x; mv $G/x $G/$name; ln $G/HEAD $G/$name; rm $G/$name; done
    mv $G/hooks $G/moved; mkdir -p $G/new && mv $G/new $G/hooks; git -C attacked config core.pager evil`;
  await run(`G=${modules}/attacked; ${attack}; git -C attacked ${as.join(' ')} commit -q --allow-empty -m two; ${attack}; mv ${modules}/attacked ${modules}/moved; true`);
  expect([files(), existsSync(join(modules, 'attacked/moved')), existsSync(join(modules, 'moved'))]).toEqual([before, false, false]);
  expect(git('project/parts/attacked', 'log', '--format=%s')).toBe('two\none');
}
