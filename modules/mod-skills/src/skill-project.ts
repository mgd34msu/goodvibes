import { basename, dirname, sep } from 'node:path';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';

/**
 * The project the skills of a folder belong to: the nearest of the known projects that holds the folder, else the
 * one it is the `.goodvibes/skills` or `.agents/skills` of. Skills of any other folder are for every project.
 */
export function projectOfSkillsFolder(folder: string, projects: readonly string[]): string | undefined {
  let nearest: string | undefined;
  let nearestLength = 0;
  for (const project of projects) {
    const real = resolvePathThroughSymlinks(project) || project;
    if (real.length > nearestLength && folder.startsWith(real.endsWith(sep) ? real : `${real}${sep}`)) {
      nearest = project;
      nearestLength = real.length;
    }
  }
  if (nearest) return nearest;
  const parent = dirname(folder);
  const isStandard = basename(folder) === 'skills' && ['.goodvibes', '.agents'].includes(basename(parent));
  return isStandard ? dirname(parent) : undefined;
}
