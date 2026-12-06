/**
 * skills/roots.ts
 *
 * Where skills live. Every reader of skills (the daemon's skills.* verbs, the terminal
 * apps' discovery, the TUI Skills modal, a typed /<skill>, the model's registry tool)
 * takes its directories from `resolveSkillRoots`, so a skill one of them sees is a skill
 * all of them see.
 *
 * Search order, first match of a name wins:
 *   1. `<project>/.goodvibes/skills`
 *   2. `<project>/.goodvibes/<surface>/skills`
 *   3. `~/.goodvibes/skills`
 *   4. `~/.goodvibes/<surface>/skills`
 *
 * Inside each directory a skill is either a flat `<name>.md` document or a folder
 * holding `SKILL.md` (the folder may carry the skill's supporting files).
 */

import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { projectFilesHeld } from '../utils/prompt-loader.js';

/** Where a skill was found: the project, the user's home, or a caller-supplied directory. */
export type SkillOrigin = 'project-local' | 'global' | 'custom';

/** One directory searched for skills, with the origin its skills report. */
export interface SkillRoot {
  readonly directory: string;
  readonly origin: SkillOrigin;
}

/** The directories skill roots are resolved from. Without a working directory there are no project roots; without a home directory, no global ones. */
export interface SkillRootPaths {
  readonly workingDirectory?: string | undefined;
  readonly homeDirectory?: string | undefined;
}

/**
 * The skill directories for one product surface, in search order. When the working
 * directory is the home directory, each directory is listed once, as the project's.
 */
function isWithinDir(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function resolveTempRoots(): ReadonlySet<string> {
  const roots = new Set<string>([resolve('/tmp'), resolve(tmpdir())]);
  for (const candidate of ['/tmp', tmpdir()]) {
    try {
      roots.add(realpathSync(candidate));
    } catch {
      // Ignore unresolvable temp alias.
    }
  }
  return roots;
}

/**
 * Walk ancestors from `startDir` up to the git root (or stopping before `homeDir` / temp roots)
 * looking for `.agents/skills` folders.
 *
 * - Stops BEFORE probing `homeDir` so `$HOME/.agents/skills` stays `'global'`.
 * - Never walks into temp roots (`/tmp`, `os.tmpdir()`).
 * - If `startDir` is outside `homeDir` and has no `.git` ancestor, does not walk arbitrary parent directories.
 */
function ancestorAgentSkillDirs(startDir: string, homeDir?: string): string[] {
  const found: string[] = [];
  const stopAt = homeDir ? resolve(homeDir) : undefined;
  const tempRoots = resolveTempRoots();
  const start = resolve(startDir);

  if (stopAt && start === stopAt) return found;
  if (tempRoots.has(start)) return found;

  // Check whether `start` lies inside a git repo before walking ancestors outside `$HOME`.
  let hasGitAncestor = false;
  {
    let probe = start;
    for (let depth = 0; depth < 12; depth++) {
      if (stopAt && probe === stopAt) break;
      if (tempRoots.has(probe)) break;
      if (existsSync(join(probe, '.git'))) {
        hasGitAncestor = true;
        break;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  if ((!stopAt || !isWithinDir(start, stopAt)) && !hasGitAncestor) {
    return found;
  }

  let current = start;
  for (let depth = 0; depth < 12; depth++) {
    if (stopAt && current === stopAt) break;
    if (tempRoots.has(current)) break;
    const candidate = join(current, '.agents', 'skills');
    if (existsSync(candidate)) found.push(candidate);
    if (existsSync(join(current, '.git'))) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return found;
}

export function resolveSkillRoots(paths: SkillRootPaths, surfaceRoot: string): SkillRoot[] {
  // A project's own skills are read only for a project the owner (or the decision in their place) trusted, as its
  // instruction files are (utils/prompt-loader.ts projectFilesHeld): a cloned folder's skills stay out until then.
  const projectHeld = paths.workingDirectory !== undefined && paths.homeDirectory !== undefined
    && projectFilesHeld(paths.workingDirectory, paths.homeDirectory) !== undefined;
  const owners: Array<readonly [string | undefined, SkillOrigin]> = [[projectHeld ? undefined : paths.workingDirectory, 'project-local'], [paths.homeDirectory, 'global']];
  const roots: SkillRoot[] = [];
  const seen = new Set<string>();
  for (const [owner, origin] of owners) {
    if (owner === undefined) continue;
    // An empty surface root names no surface folder; the shared folder is listed once.
    const directories = [
      join(owner, '.goodvibes', 'skills'),
      ...(surfaceRoot.trim() ? [join(owner, '.goodvibes', surfaceRoot, 'skills')] : []),
      ...(origin === 'project-local'
        ? [join(owner, '.agents', 'skills'), ...ancestorAgentSkillDirs(owner, paths.homeDirectory)]
        : [join(owner, '.agents', 'skills')]),
    ];
    for (const directory of directories.map((entry) => resolve(entry))) {
      if (seen.has(directory)) continue;
      seen.add(directory);
      roots.push({ directory, origin });
    }
  }
  return roots;
}

/** Project skills first, then by name: the order every skill list is shown in. */
export function compareSkillsByOrigin(
  left: { readonly origin?: string | undefined; readonly name: string },
  right: { readonly origin?: string | undefined; readonly name: string },
): number {
  const originRank = left.origin === right.origin ? 0 : left.origin === 'project-local' ? -1 : right.origin === 'project-local' ? 1 : 0;
  return originRank || left.name.localeCompare(right.name);
}
