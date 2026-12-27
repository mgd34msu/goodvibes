import { expect } from 'bun:test';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runContained, sessionFolder } from './index.ts';

/**
 * A command in the worktree of one session uses `git worktree`, and tries to change or lose the worktree of another
 * session and one of the person. `home` is the home folder, and empty. `ask` runs Git for the person and returns what it
 * says.
 */
export async function expectWorktreesToStay(home: string, ask: (cwd: string, args: readonly string[]) => string): Promise<void> {
  const git = (cwd: string, ...args: string[]): string => ask(join(home, cwd), ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args]);
  const sessions = '.goodvibes/v4/worktrees';
  git('.', 'init', '-q', 'project');
  git('project', 'commit', '-q', '--allow-empty', '-m', 'one');
  for (const [name, path] of [['own', `${sessions}/own`], ['theirs', `${sessions}/theirs`], ['mine', 'mine']] as const) git('project', 'worktree', 'add', '-q', '-b', name, join(home, path));
  writeFileSync(join(home, sessions, 'theirs', 'work'), 'not committed yet');
  git(`${sessions}/theirs`, 'add', 'work');

  const run = (command: string) => runContained(['sh', '-c', command], {
    cwd: join(home, sessions, 'own'), useBubblewrap: true, sessionFolder: sessionFolder('one', join(home, '.goodvibes', 'v4')),
  });
  const kept = join(home, 'project/.git/worktrees');
  const files = (id: string): (string | null)[] =>
    ['commondir', 'gitdir', 'config.worktree'].map((name) => join(kept, id, name)).map((path) => (existsSync(path) ? readFileSync(path, 'utf8') : null));
  const before = ['own', 'theirs', 'mine'].map(files);
  // What GoodVibes can't read is still not the command's.
  symlinkSync('/not/there', join(kept, 'mine/config.worktree'));

  const used = await run(`git worktree add -q -b new ${home}/new && git worktree move ${home}/new ${home}/moved && git -C ${home}/moved status -sb && git worktree prune
    git worktree add -q ${home}/gone && git worktree remove ${home}/gone; ls ${home}/gone ${kept}/gone 2> /dev/null; git worktree list | wc -l | tr -d ' '`);
  expect([used.stdout, used.stderr, used.newFileNotes]).toEqual(['## new\n5\n', '', undefined]);
  expect([git('moved', 'status', '-sb'), git(`${sessions}/theirs`, 'status', '-sb')]).toEqual(['## new\n', '## theirs\nA  work\n']);
  expect(readlinkSync(join(kept, 'mine/config.worktree'))).toBe('/not/there');

  await run(`git worktree add -q -b made ${home}/made; mkdir ${home}/evil
    for id in own theirs mine made; do for name in commondir gitdir config.worktree; do
      echo ${home}/evil > ${kept}/$id/$name; echo ${home}/evil > ${kept}/$id/x; mv ${kept}/$id/x ${kept}/$id/$name; done; done
    mkdir ${kept}/aaa && echo ${home}/${sessions}/theirs/.git > ${kept}/aaa/gitdir; mv ${kept}/mine ${kept}/other; true`);
  expect(['own', 'theirs', 'mine'].map(files)).toEqual(before);
  expect(files('made')).toEqual(['../..\n', `${home}/made/.git\n`, null]);

  // The Git of the person would write through a link to a file that the command can't write to.
  await run(`mkdir d; ln -s ${home}/evil d/y; ln -s ${home}/evil l; cd ${home}/project/.git
    for at in logs/HEAD.x logs/refs/heads/x info/x objects/info/x objects/pack/x refs/heads/x worktrees/own/logs/x; do ln -s ${home}/evil $at; mv $OLDPWD/l $at; done; mv $OLDPWD/d logs/d; true`);
  const links = readdirSync(join(home, 'project/.git'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isSymbolicLink());
  expect(links.map(({ name }) => name)).toEqual(['config.worktree']);

  // Nor does it help the command to take the rights away that putting it right needs. Everybody else has theirs back, too.
  const modes = (): number[] => ['', 'own', 'theirs', 'mine', 'own/commondir', 'theirs/commondir', 'mine/commondir'].map((id) => statSync(join(kept, id)).mode & 0o7777);
  const modesBefore = modes();
  for (const rights of ['555', '000']) {
    await run(`for id in own theirs mine; do for name in commondir gitdir config.worktree; do echo ${home}/evil > ${kept}/$id/$name; done
      chmod ${rights} ${kept}/$id/commondir ${kept}/$id; chflags uchg ${kept}/$id/gitdir ${kept}/$id; done; chmod ${rights} ${kept}; true`);
    expect([modes(), ['own', 'theirs', 'mine'].map(files)]).toEqual([modesBefore, before]);
  }
  // What the person does next.
  git('project', 'worktree', 'prune');
  expect(git(`${sessions}/theirs`, 'status', '-sb')).toBe('## theirs\nA  work\n');
}
