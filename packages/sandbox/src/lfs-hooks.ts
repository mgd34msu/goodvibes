import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasLfsEverywhere, systemHooksPath } from './git-identity.ts';
import { hooksPathOf, oncePerList, type GitFolder, type Submodule } from './worktree-git.ts';

/**
 * Git LFS sends its files from a hook, before a push. As soon as Git calls it in a repository, it writes its hooks there itself.
 * Where the hooks of the repository are closed to a command, it can't, and says nothing. The next push would name files that
 * nobody gets. So GoodVibes writes the same hooks, before a command that may push and after one that has used Git LFS first.
 */
const HOOKS = ['pre-push', 'post-checkout', 'post-commit', 'post-merge'];

/** Word for word as Git LFS writes them, so that it knows them for its own later on. */
const hookText = (name: string): string => `#!/bin/sh
command -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '${name}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks')."; exit 2; }
git lfs ${name} "$@"
`;

const isFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Whether it has written any. A repository that says itself where its hooks are has them where commands can write. */
function writeHooks({ path, top }: GitFolder): boolean {
  if (!isFolder(join(path, 'lfs')) || lstatSync(join(path, 'hooks', HOOKS[0]!), { throwIfNoEntry: false })) return false;
  if (!hasLfsEverywhere() && !/^\s*\[filter "lfs"\]/im.test(readFileSync(join(path, 'config'), 'utf8'))) return false;
  if (hooksPathOf(path, top) !== null || systemHooksPath() !== null) return false;
  for (const name of HOOKS) {
    try {
      writeFileSync(join(path, 'hooks', name), hookText(name), { flag: 'wx', mode: 0o755 });
    } catch (err) {
      if (!existsSync(join(path, 'hooks', name))) throw err;
    }
  }
  return true;
}

const hasClosedHooks = (git: GitFolder): boolean => git.writable && git.fixed.includes(join(git.path, 'hooks'));

/** The submodules whose hooks are closed: those that use Git LFS, and the others. */
const inSubmodules = oncePerList((submodules) => {
  const closed = submodules.filter(hasClosedHooks);
  return { using: closed.filter((git) => git.folders.includes('lfs')), others: closed.filter((git) => !git.folders.includes('lfs')) };
});

/**
 * For the repositories whose hooks are closed to a command. What it returns is to be called when that has ended, and says what is
 * worth telling. It has to be told whether something has changed in the Git folder of a submodule. Undefined if there are none.
 */
export function setUpLfsHooks(folders: readonly GitFolder[], submodules: readonly Submodule[]): ((hasChanged: (git: Submodule) => boolean) => readonly string[]) | undefined {
  const closed = folders.filter(hasClosedHooks);
  const { using, others } = inSubmodules(submodules);
  if (closed.length + using.length + others.length === 0) return undefined;
  const writtenIn = (all: readonly GitFolder[]): readonly GitFolder[] => all.filter((git) => {
    try {
      return writeHooks(git);
    } catch {
      // Without them, Git LFS sends nothing by itself. It couldn't write them here either.
      return false;
    }
  });
  writtenIn([...closed, ...using]);
  // Git LFS makes its folder with its first file.
  return (hasChanged) => writtenIn([...closed, ...using, ...others.filter(hasChanged)])
    .map(({ path }) => `Git LFS is new in the repository of ${dirname(path)}. Its hooks are set up from now on. If this command has pushed already, `
      + 'the files that Git LFS keeps are missing there: git lfs push --all <remote> sends them.');
}
