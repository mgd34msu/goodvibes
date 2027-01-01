import { join } from 'node:path';
import { Pace } from '@goodvibes/sandbox';
import { look } from './file-names.ts';
import { commitsAmong } from './handoff-bundle.ts';
import { sharedGitFolder } from './hardening.ts';
import { pickContainment, type VcsContainmentOptions } from './index.ts';

/**
 * Which of these commits the repository around a folder has. One without a name is there until Git clears away what
 * nobody needs. Where there is no repository there are none. Undefined when it can't be told: the folder isn't there.
 */
export async function findCommits(folder: string, commits: Iterable<string>, opts?: VcsContainmentOptions): Promise<ReadonlySet<string> | undefined> {
  if (!look(folder)) return undefined;
  const found = new Set<string>();
  const gitFolder = sharedGitFolder(folder);
  if (gitFolder === undefined) return found;
  // Git is only started for those that have no file of their own: they are packed, or gone.
  const others: string[] = [];
  const pace = new Pace();
  for (const sha of commits) {
    const file = look(join(gitFolder, 'objects', sha.slice(0, 2), sha.slice(2)));
    if (file?.isFile() && file.size > 0) found.add(sha);
    else others.push(sha);
    if (pace.isDue()) await pace.rest();
  }
  for (const sha of await commitsAmong(folder, others, pickContainment(opts))) found.add(sha);
  return found;
}
