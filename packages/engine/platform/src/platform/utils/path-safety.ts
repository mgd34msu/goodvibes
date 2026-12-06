import { assertCapturedInputPathContext } from '../contract/input-authority.js';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { GoodVibesError } from '@goodvibes/engine/errors';
import { projectWriteRootOf } from '../workspace/project-identity.js';
import { resolveGoodVibesDaemonHome, resolveGoodVibesHome } from '../config/goodvibes-home.js';

function pathOutsideRootError(inputPath: string): GoodVibesError {
  return new GoodVibesError(`Path '${inputPath}' is outside the project root`, {
    category: 'contract',
    source: 'runtime',
    recoverable: false,
    operation: 'resolveAndValidatePath',
  });
}

/** True when `rel` (from `relative`) climbs out of its base. A name that merely starts with dots, like `..data`, stays inside. */
function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.split(sep).includes('..') || isAbsolute(rel);
}

function isInsideRoot(root: string, candidate: string): boolean {
  return !escapesRoot(relative(root, candidate));
}

/** The nearest ancestor that exists on disk. A symbolic link counts as existing even when its target does not. */
function nearestExistingPath(path: string): string {
  let current = path;
  while (!lstatExists(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

const MAX_LINK_HOPS = 40;

/**
 * Where a write to `path` would really land: the real path of its nearest
 * existing ancestor, following a dangling link to the place it points at,
 * since creating the file through that link creates it there.
 */
export function landingPath(path: string, hops = 0): string {
  const existing = nearestExistingPath(path);
  try {
    return realpathSync(existing, 'utf8');
  } catch (error) {
    if (hops >= MAX_LINK_HOPS) throw error;
    const realParent = realpathSync(dirname(existing), 'utf8');
    const target = resolve(realParent, readlinkSync(existing));
    return landingPath(target, hops + 1);
  }
}

/**
 * The canonical path where `path` would live once created: resolves its nearest
 * existing ancestor (following dangling links) and appends the non-existent tail.
 * Ensures symlinks targeting non-existent subpaths (e.g. `.goodvibes/verification`
 * or `~/.goodvibes/...` before creation) cannot bypass containment checks.
 */
export function canonicalProspectivePath(path: string, hops = 0): string {
  const existing = nearestExistingPath(path);
  const tail = relative(existing, path);
  try {
    const real = realpathSync(existing, 'utf8');
    return tail === '' ? real : resolve(real, tail);
  } catch (error) {
    if (hops >= MAX_LINK_HOPS) throw error;
    const realParent = realpathSync(dirname(existing), 'utf8');
    const target = resolve(realParent, readlinkSync(existing));
    return canonicalProspectivePath(tail === '' ? target : resolve(target, tail), hops + 1);
  }
}

/**
 * Resolves an input path against the provided folder (the program's working
 * folder) and validates it is contained within that folder's project
 * (`projectWriteRootOf`: a program opened in a subfolder of a project works
 * anywhere in the project; a product worktree is bounded by itself). Throws if
 * the resolved path escapes the project unless the owner has enabled access
 * outside it.
 */
export function resolveAndValidatePath(inputPath: string, projectRoot: string, allowOutsideProject = false): string {
  const base = realpathSync(resolve(projectRoot), 'utf8');
  const root = projectWriteRootOf(base);
  const resolved = resolve(base, inputPath);
  assertCapturedInputPathContext(resolved);
  const rel = relative(root, resolved);
  if (!allowOutsideProject && escapesRoot(rel)) {
    throw pathOutsideRootError(inputPath);
  }
  refuseProductHome(inputPath, root, resolved);
  const realExistingPath = landingPath(resolved);
  assertCapturedInputPathContext(realExistingPath);
  if (!allowOutsideProject && !isInsideRoot(root, realExistingPath)) {
    throw pathOutsideRootError(inputPath);
  }
  refuseProductHome(inputPath, root, realExistingPath);
  const prospectivePath = canonicalProspectivePath(resolved);
  assertCapturedInputPathContext(prospectivePath);
  if (!allowOutsideProject && !isInsideRoot(root, prospectivePath)) {
    throw pathOutsideRootError(inputPath);
  }
  refuseProductHome(inputPath, root, prospectivePath);
  if (existsSync(resolved)) {
    const realTargetPath = realpathSync(resolved, 'utf8');
    assertCapturedInputPathContext(realTargetPath);
    if (!allowOutsideProject && !isInsideRoot(root, realTargetPath)) {
      throw pathOutsideRootError(inputPath);
    }
    refuseProductHome(inputPath, root, realTargetPath);
  }
  return resolved;
}

/**
 * The product's own homes (the GoodVibes home of this process's tree and of the login home, the daemon home), real
 * paths. They hold its credentials, records and every project's settings: no model's tool opens a path in them from
 * outside them, the owner's own turn under YOLO included; what is in them is reached through the capabilities made for
 * it.
 */
function productHomes(): readonly string[] {
  const tree = resolveGoodVibesHome();
  return [...new Set([join(tree, '.goodvibes'), resolveGoodVibesDaemonHome(tree), join(homedir(), '.goodvibes')]
    .map((home) => {
      const resolved = resolve(home);
      try { return canonicalProspectivePath(resolved); } catch { return resolved; }
    }))];
}

/** Refuses `path` (absolute; a real path where it exists) in a product home unless `root` itself is inside that product home and `path` stays inside `root`. */
function refuseProductHome(inputPath: string, root: string, path: string): void {
  if (!productHomes().some((home) => isInsideRoot(home, path) && (!isInsideRoot(home, root) || !isInsideRoot(root, path)))) return;
  throw new GoodVibesError(`Path '${inputPath}' is in GoodVibes' own home (its settings, records and credentials), which no tool reads or changes; nothing was opened. What is kept there is reached through the product's own places and capabilities.`, {
    category: 'contract',
    source: 'runtime',
    recoverable: false,
    operation: 'resolveAndValidatePath',
  });
}

/**
 * `resolveAndValidatePath` for a path the agent is about to change. The
 * verification journal under `.goodvibes/verification` is the daemon's own record
 * of what was checked; a model that could rewrite it could forge the evidence.
 * Deleting or moving a directory that contains the journals (`.goodvibes`) would
 * destroy them just as well, so those directories are refused too.
 */
export function resolveWritablePath(inputPath: string, projectRoot: string): string {
  const resolved = resolveAndValidatePath(inputPath, projectRoot);
  const base = realpathSync(resolve(projectRoot), 'utf8');
  // The journals of the working folder and of its project (a program opened in a subfolder writes anywhere in it).
  const journalDirs = [...new Set([base, projectWriteRootOf(base)].flatMap((folder) => {
    const dir = resolve(folder, '.goodvibes', 'verification');
    try { return [dir, canonicalProspectivePath(dir)]; } catch { return [dir]; }
  }))];
  const prospective = canonicalProspectivePath(resolved);
  const candidates = [resolved, landingPath(resolved), prospective];
  for (const candidate of candidates) for (const journals of journalDirs) {
    const insideJournals = !escapesRoot(relative(journals, candidate));
    // The landing path of a path that does not exist is its nearest existing
    // parent, which would wrongly "contain" the journals: only the path itself
    // (or the real/prospective path of an existing entry, including symlinks) can.
    const containsJournals = lstatExists(resolved) && [
      resolved,
      prospective,
      ...(existsSync(resolved) ? [realpathSync(resolved, 'utf8')] : []),
    ].some((path) => !escapesRoot(relative(path, journals)));
    if (insideJournals || containsJournals) {
      throw new GoodVibesError(`Path '${inputPath}' ${insideJournals ? 'is inside' : 'contains'} .goodvibes/verification, which holds the daemon's verification journals and cannot be changed by a tool. Nothing was changed.`, {
        category: 'contract',
        source: 'runtime',
        recoverable: false,
        operation: 'resolveWritablePath',
      });
    }
  }
  return resolved;
}
