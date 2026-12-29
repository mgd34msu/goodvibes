/**
 * Paths that go through a link, as `docs/index.md` does when `docs` stands for `website/docs`. The tools that read and
 * change files go on with the real path, and only if that is in the workspace.
 */
import { lstatSync, readlinkSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseSearchPath, pathMatchesSensitivePattern, pathRunsByItself } from '@goodvibes/policy';
import { assertWithinAnyWorkspace, foldCase, isPathAtOrInside, newFolderBehindLink, withSlashes } from '@goodvibes/sandbox';
import {
  canonicalizeRootBestEffort,
  escapesWorkspaceRelative,
  inspectMultiWorkspacePathNoSymlinks,
  resolveWorkspaceRoots,
  type InspectionOptions,
  type MultiWorkspaceContextLike,
  type WorkspacePathInspection,
} from './multi-workspace.ts';
import { isSensitiveWorkspaceFilePath } from './sensitive-files.ts';

/** Where a path with a link in it leads. */
export interface BehindLinks {
  readonly real: string;
  /** It ends at this link, whose target is gone. */
  readonly isDead: boolean;
}

function isLink(path: string): boolean {
  try {
    // For the time a command runs, a link can also stand for a folder that it has just made. That one counts as the folder.
    return lstatSync(path).isSymbolicLink() && !newFolderBehindLink(path);
  } catch {
    // What is wrong with the path is said when it is opened.
    return false;
  }
}

/** Links that lead in a circle are dead for the system as well. */
function isDeadLink(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
}

/**
 * Goes along a path as the system does, so that `link/..` is the folder above the one the link leads to. `undefined`:
 * there is no link in it. `behind_links` in `ssh-files.ts` of the terminal does the same on another computer.
 */
function follow(root: string, path: string): BehindLinks | undefined {
  const left = path.split('/').reverse();
  let [at, hasLinks] = [root, false];
  for (let name = left.pop(); name !== undefined; name = left.pop()) {
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    if (!isLink(next)) {
      at = next;
      continue;
    }
    if (isDeadLink(next)) return { real: next, isDead: true };
    hasLinks = true;
    const target = readlinkSync(next);
    left.push(...target.split('/').reverse());
    if (isAbsolute(target)) at = '/';
  }
  return hasLinks ? { real: at, isDead: false } : undefined;
}

/**
 * Whether the permission check looks at this place by its name. That check comes before the tool, and a command can turn a
 * link round in between, so such a place has to be named itself.
 */
function countsByItsName(root: string, path: string): boolean {
  return path.split('/').some((name) => ['.git', '.goodvibes'].includes(foldCase(name)))
    || isSensitiveWorkspaceFilePath(path)
    || pathMatchesSensitivePattern(path)
    || pathRunsByItself(join(root, path), parseSearchPath(process.env['PATH']), [root]);
}

/** A real path in the words of the user, from the workspace on where it is in there. */
export function shownPlace(real: string, root: string): string {
  const below = withSlashes(relative(root, real)) || '.';
  return escapesWorkspaceRelative(below) ? real : below;
}

/** Why the tools don't go where `path` leads through a link, or `undefined` when they do. Paths are shown from the first root on. */
export function whyNotBehindLinks(path: string, { real, isDead }: BehindLinks, roots: readonly string[]): string | undefined {
  const shown = shownPlace(real, roots[0]!);
  if (isDead) return `"${path}" goes through the symbolic link "${shown}", which leads nowhere.`;
  const [root] = roots.filter((one) => isPathAtOrInside(real, one)).sort((a, b) => b.length - a.length);
  if (root === undefined) return `"${path}" leads through a symbolic link to "${real}", which is outside of the workspace.`;
  return countsByItsName(root, withSlashes(relative(root, real)))
    ? `"${path}" leads through a symbolic link to "${shown}". Name that path itself.`
    : undefined;
}

/** The real path in place of the one with a link in it. A slash at the end stays, because a file can't have one. */
export const realPathOf = (path: string, real: string): string => (withSlashes(path).endsWith('/') ? `${real}/` : real);

type InspectedPath = WorkspacePathInspection & { readonly folder?: string | undefined };

const withFolder = (inspected: WorkspacePathInspection, folder: () => string): InspectedPath =>
  (inspected.ok || inspected.reason !== 'directory' ? inspected : { ...inspected, folder: folder() });

/** `roots`: the real paths of the folders of the workspace. */
function lookBehindLinks(ctx: MultiWorkspaceContextLike, path: string): { readonly allRoots: readonly string[]; readonly roots: readonly string[]; readonly behind: BehindLinks | undefined } {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const roots = allRoots.map((root) => canonicalizeRootBestEffort(root));
  const slashed = withSlashes(path);
  // What is above the workspace is the person's as it is, also when there are links in it.
  const [start] = isAbsolute(slashed)
    ? allRoots.flatMap((root, i) => [resolve(root), roots[i]!].map((at) => ({ at, root: roots[i]! })))
        .filter(({ at }) => slashed === at || slashed.startsWith(`${at}/`)).sort((a, b) => b.at.length - a.at.length)
    : [{ at: '', root: roots[0]! }];
  return { allRoots, roots, behind: start && !path.includes('\0') ? follow(start.root, slashed.slice(start.at.length)) : undefined };
}

/** The place a path with a link in it stands for, in the words of the user. `undefined` when it is its own. */
export function placeBehindLinks(ctx: MultiWorkspaceContextLike, path: string): string | undefined {
  try {
    const { roots, behind } = lookBehindLinks(ctx, path);
    return behind && !behind.isDead ? shownPlace(behind.real, roots[0]!) : undefined;
  } catch {
    // What is wrong with the workspace is said when the tool runs.
    return undefined;
  }
}

/** Why no tool goes there, for a call that is only described yet. `undefined` also where the path has no link in it. */
export function whyNotThere(ctx: MultiWorkspaceContextLike, path: string): string | undefined {
  try {
    const { roots, behind } = lookBehindLinks(ctx, path);
    return behind && whyNotBehindLinks(path, behind, roots);
  } catch {
    // What is wrong with the workspace is said when the tool runs.
    return undefined;
  }
}

/**
 * What a path of the agent's leads to, for the tools that read and change files. Links inside the folders of the workspace
 * and from one to another are followed. `folder`: the real path of a folder.
 */
export function inspectWorkspacePath(ctx: MultiWorkspaceContextLike, path: string, options: InspectionOptions = {}): InspectedPath {
  const { allRoots, roots, behind } = lookBehindLinks(ctx, path);
  if (!behind) return withFolder(inspectMultiWorkspacePathNoSymlinks(ctx, path, options), () => assertWithinAnyWorkspace(allRoots, path).resolvedPath);
  const label = options.displayPath ?? path;
  const error = whyNotBehindLinks(label, behind, roots);
  if (error !== undefined) return { ok: false, reason: 'symlink', error };
  return withFolder(inspectMultiWorkspacePathNoSymlinks(ctx, realPathOf(path, behind.real), { ...options, displayPath: label }), () => behind.real);
}
