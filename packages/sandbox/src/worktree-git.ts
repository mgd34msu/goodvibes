import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { isPathAtOrInside, isPathStrictlyInside, resolveRealOrParent } from './paths.ts';

/** A Git folder outside of the folders a command is shown. */
export interface GitFolder {
  readonly path: string;
  readonly writable: boolean;
  /** Hooks, settings and what leads to them: not even writable if the folder is. */
  readonly fixed: readonly string[];
  /** Would lead Git to other hooks and settings, so it must stay missing. */
  readonly missing: readonly string[];
  /** Folders on the way to a fixed file: they must not be moved away either. */
  readonly onTheWay: readonly string[];
}

export interface GitAccess {
  readonly folders: readonly GitFolder[];
  /**
   * The repositories the shown folders are a part of. They are shown too, but never writable: without them, Git would
   * take every other file for deleted, and the next commit would delete it.
   */
  readonly around: readonly string[];
}

const smallFile = (path: string): string | null => {
  const st = lstatSync(path);
  return st.isFile() && st.size <= 4096 ? readFileSync(path, 'utf8').trim() : null;
};

/** The folder whose files a submodule's Git folder keeps, as its settings say. */
function filesOfSubmodule(own: string): string | null {
  const core = /^\[core\][^\n]*\n((?:(?!\s*\[)[^\n]*(?:\n|$))*)/im.exec(readFileSync(join(own, 'config'), 'utf8'))?.[1] ?? '';
  const value = /^\s*worktree\s*=\s*(.*?)\s*$/im.exec(core)?.[1];
  if (!value) return null;
  return realpathSync(resolve(own, value.replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1')));
}

/**
 * The Git folder of the repository with its top here, and in it the one of the worktree if it is one. Undefined if Git
 * would go on looking further up, null if it wouldn't but can't be let in. A `.git` file says where the folder is, but
 * whatever runs beside the file can write it, so the Git folder has to name this place too.
 */
function repositoryAt(top: string): { readonly project: string; readonly own: string } | null | undefined {
  const pointer = join(top, '.git');
  try {
    lstatSync(pointer);
  } catch {
    // Nor further up than a Git folder itself, such as that of a submodule. `.git` belongs to the folder it is in.
    return basename(top) !== '.git' && ['HEAD', 'objects', 'refs'].every((name) => existsSync(join(top, name))) ? null : undefined;
  }
  try {
    const isGitFolder = (path: string): boolean =>
      statSync(join(path, 'HEAD')).isFile() && ['objects', 'refs'].every((name) => statSync(join(path, name)).isDirectory()) && !existsSync(join(path, 'commondir'));
    if (statSync(pointer).isDirectory()) {
      const own = realpathSync(pointer);
      if (!isPathAtOrInside(own, top)) return null;
      return existsSync(join(own, 'HEAD')) ? (isGitFolder(own) ? { project: own, own } : null) : undefined;
    }
    const target = /^gitdir: (.+)$/.exec(smallFile(pointer) ?? '')?.[1];
    if (!target) return null;
    const own = realpathSync(resolve(top, target));
    if (basename(dirname(own)) === 'worktrees' && existsSync(join(own, 'gitdir'))) {
      const project = dirname(dirname(own));
      const back = smallFile(join(own, 'gitdir'));
      return back && realpathSync(resolve(own, back)) === realpathSync(pointer) && isGitFolder(project) ? { project, own } : null;
    }
    return filesOfSubmodule(own) === realpathSync(top) && isGitFolder(own) ? { project: own, own } : null;
  } catch {
    return null;
  }
}

/** What Git runs or follows, or null if it can't be made sure that it stays as it is. */
function fixedParts(project: string, own: string): readonly string[] | null {
  try {
    const hooks = join(project, 'hooks');
    const config = join(project, 'config');
    const fixed = [hooks, config, ...(own === project ? [] : [join(own, 'commondir'), join(own, 'gitdir')])];
    // What is missing is made empty: a command could put its own there.
    if (!existsSync(hooks)) mkdirSync(hooks);
    const separateSettings = /^\s*worktreeconfig\b(?!\s*=\s*(?:false|no|off|0)\b)/im.test(readFileSync(config, 'utf8'));
    for (const file of new Set([join(project, 'config.worktree'), join(own, 'config.worktree')])) {
      if (separateSettings && !existsSync(file)) writeFileSync(file, '', { flag: 'wx' });
      if (existsSync(file)) fixed.push(file);
    }
    // The submodules have hooks and settings of their own in there.
    if (existsSync(join(project, 'modules'))) fixed.push(join(project, 'modules'));
    // A link could be replaced by something else.
    return fixed.some((file) => lstatSync(file).isSymbolicLink()) ? null : fixed;
  } catch {
    return null;
  }
}

/** Whether Git keeps one of these files. If it can't say, it counts as yes. */
function keepsAny(top: string, paths: readonly string[]): boolean {
  const res = runBackendSyncProbe(
    ['env', '-i', `PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, 'HOME=/', 'git', '-C', top, '--literal-pathspecs', '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', ...paths],
    { stdout: 'pipe', stderr: 'ignore' },
  );
  return res.exitCode !== 0 || res.stdout.length > 0;
}

/** What Git needs besides the folders a command is shown, so that it works in each of them. */
export function gitAccessFor(options: {
  readonly writable: readonly string[];
  readonly readOnly: readonly string[];
  /** Whether a repository with its top here may be shown around a folder in it. Without it, none is. */
  readonly mayShow?: ((top: string) => boolean) | undefined;
  /** What stays covered wherever it is. */
  readonly hidden: readonly string[];
}): GitAccess {
  const real = (paths: readonly string[]): string[] => paths.filter((path) => path && existsSync(path)).map((path) => resolveRealOrParent(path));
  const readOnlyRoots = real(options.readOnly);
  const roots = [...real(options.writable), ...readOnlyRoots];
  const isShown = (path: string): boolean => roots.some((root) => isPathAtOrInside(path, root));
  const folders = new Map<string, GitFolder>();
  const around = new Set<string>();
  for (const root of roots) {
    let top = root;
    let git = repositoryAt(top);
    while (git === undefined && options.mayShow && dirname(top) !== top) {
      top = dirname(top);
      git = repositoryAt(top);
    }
    if (!git || (top !== root && !options.mayShow?.(top))) continue;
    if (!isShown(top) && !around.has(top)) {
      // A repository that keeps something covered would give it away from its history, and take it for deleted.
      const covered = options.hidden.filter((path) => isPathStrictlyInside(path, top) && existsSync(path));
      if (covered.length > 0 && keepsAny(top, covered)) continue;
      around.add(top);
    }
    if (isShown(git.project) || folders.get(git.project)?.writable) continue;
    const mayWrite = !readOnlyRoots.some((other) => isPathAtOrInside(root, other));
    const fixed = mayWrite ? fixedParts(git.project, git.own) : null;
    folders.set(git.project, {
      path: git.project,
      writable: fixed !== null,
      fixed: fixed ?? [],
      missing: [join(git.project, 'commondir')],
      onTheWay: git.own === git.project ? [] : [dirname(git.own), git.own],
    });
  }
  return { folders: [...folders.values()], around: [...around] };
}

/** Takes away what a command has put where nothing may be: no mount can keep it from being made. */
export function removePlanted(folders: readonly GitFolder[]): void {
  for (const path of folders.flatMap((git) => (git.writable ? git.missing : []))) {
    try {
      if (lstatSync(path)) rmSync(path, { recursive: true, force: true });
    } catch {
      // It is missing, as it should be.
    }
  }
}
