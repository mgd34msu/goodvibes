import { readdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { Pace, removeUnfinishedFiles, WrittenFolders } from '@goodvibes/sandbox';
import { draftsLeftBehind } from './unsent-drafts.ts';

/** Where the terminal app, the commands and the threads of the service write, none of which note anything. */
const WRITTEN_BY_OTHERS = [
  'archives', 'cache', join('cache', 'provider-models'), 'compaction-snapshots', 'ecosystem', join('ecosystem', 'installed'), 'saved-blocks',
  'unsent-images', 'unsent-mails', 'cli-history', join('runtime', 'programs'), join('runtime', 'windows'),
] as const;
/** With a folder in it for each file. */
const OPENED_FILES = 'opened-files';

/** Notes where the service writes from now on. The name is one of those that no backup holds. */
export const noteWrittenFolders = (dataDir: string): WrittenFolders => new WrittenFolders(join(dataDir, 'owner.folders'));

/** Deletes the files, in projects as well, that were being written when a service or another program was ended by force. */
export async function clearUnfinishedWrites(dataDir: string, written: WrittenFolders): Promise<void> {
  const pace = new Pace();
  const clear = async (folder: string, whose: 'own' | 'project'): Promise<void> => {
    try {
      removeUnfinishedFiles(folder, whose);
    } catch {
      // Nobody has written there yet.
    }
    if (pace.isDue()) await pace.rest();
  };
  for (const name of WRITTEN_BY_OTHERS) await clear(join(dataDir, name), 'own');
  const opened = join(dataDir, OPENED_FILES);
  let names: readonly string[] = [];
  try {
    names = readdirSync(opened);
  } catch {
    // The same.
  }
  // The files themselves have the names that others gave them
  for (const name of names) await clear(join(opened, name), 'project');
  for (const folder of draftsLeftBehind(dataDir)) {
    await clear(folder, 'own');
    try {
      // The app ended before the first text in it was whole.
      rmdirSync(folder);
    } catch {
      // It holds a text.
    }
  }
  await written.clear();
}
