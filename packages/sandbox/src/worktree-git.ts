import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isPathAtOrInside, resolveRealOrParent } from './paths.ts';

/** The Git folder of the project a worktree belongs to. */
export interface WorktreeGitFolder {
  readonly path: string;
  readonly writable: boolean;
  /** Hooks, settings and what leads to them: not even writable if the folder is. */
  readonly fixed: readonly string[];
  /** Folders on the way to a fixed file: they must not be moved away either. */
  readonly onTheWay: readonly string[];
}

const smallFile = (path: string): string | null => {
  const st = lstatSync(path);
  return st.isFile() && st.size <= 4096 ? readFileSync(path, 'utf8').trim() : null;
};

/**
 * The Git folder of the project and in it the one of the worktree. The `.git` file of the worktree says where they are,
 * but whatever runs in the worktree can write this file, so the project has to name the worktree too.
 */
function gitFoldersOf(worktree: string): { readonly project: string; readonly own: string } | null {
  try {
    const pointer = join(worktree, '.git');
    const target = /^gitdir: (.+)$/.exec(smallFile(pointer) ?? '')?.[1];
    if (!target) return null;
    const own = realpathSync(resolve(worktree, target));
    const project = dirname(dirname(own));
    const back = smallFile(join(own, 'gitdir'));
    if (!back || basename(dirname(own)) !== 'worktrees' || realpathSync(resolve(own, back)) !== realpathSync(pointer)) return null;
    const isGitFolder = statSync(join(project, 'HEAD')).isFile() && ['objects', 'refs'].every((name) => statSync(join(project, name)).isDirectory());
    return isGitFolder ? { project, own } : null;
  } catch {
    return null;
  }
}

/** What Git runs or follows, or null if it can't be made sure that it stays as it is. */
function fixedParts(project: string, own: string): readonly string[] | null {
  try {
    const hooks = join(project, 'hooks');
    const config = join(project, 'config');
    const fixed = [hooks, config, join(own, 'commondir'), join(own, 'gitdir')];
    // What is missing is made empty: a command could put its own there.
    if (!existsSync(hooks)) mkdirSync(hooks);
    const separateSettings = /^\s*worktreeconfig\b(?!\s*=\s*(?:false|no|off|0)\b)/im.test(readFileSync(config, 'utf8'));
    for (const file of [join(project, 'config.worktree'), join(own, 'config.worktree')]) {
      if (separateSettings && !existsSync(file)) writeFileSync(file, '', { flag: 'wx' });
      if (existsSync(file)) fixed.push(file);
    }
    // A link could be replaced by something else.
    return fixed.some((file) => lstatSync(file).isSymbolicLink()) ? null : fixed;
  } catch {
    return null;
  }
}

/** The Git folders that the worktrees among these folders need and that are not in one of the folders themselves. */
export function gitFoldersForWorktrees(writable: readonly string[], readOnly: readonly string[]): readonly WorktreeGitFolder[] {
  const real = (paths: readonly string[]): string[] => paths.filter((path) => path && existsSync(path)).map((path) => resolveRealOrParent(path));
  const readOnlyRoots = real(readOnly);
  const roots = [...real(writable), ...readOnlyRoots];
  const found = new Map<string, WorktreeGitFolder>();
  for (const root of roots) {
    const git = gitFoldersOf(root);
    if (!git || roots.some((other) => isPathAtOrInside(git.project, other)) || found.get(git.project)?.writable) continue;
    const mayWrite = !readOnlyRoots.some((other) => isPathAtOrInside(root, other));
    const fixed = mayWrite ? fixedParts(git.project, git.own) : null;
    found.set(git.project, {
      path: git.project,
      writable: fixed !== null,
      fixed: fixed ?? [],
      onTheWay: [dirname(git.own), git.own],
    });
  }
  return [...found.values()];
}
