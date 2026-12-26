/** Threads for what a code index would hold everything else up with. */
import { existsSync } from 'node:fs';
import { KeptThread } from '@goodvibes/sandbox';
import type { ChangeAnswer, ChangeForThread } from './index-change-worker-entry.ts';
import type { SearchForThread } from './index-search-worker-entry.ts';
import type { IndexAnswer, IndexQuestion } from './index-search.ts';

const workerFile = (name: string) => (): string | URL => {
  const bundled = `/$bunfs/root/packages/tools-core/src/code-index/${name}.js`;
  return import.meta.url.includes('/$bunfs/') && existsSync(bundled) ? bundled : new URL(`./${name}.ts`, import.meta.url);
};

/** After this long without a question a thread and its memory are given back. */
const IDLE_MS = 60_000;
const searches = new KeptThread<SearchForThread, IndexAnswer>(workerFile('index-search-worker-entry'), IDLE_MS);
/** Another one, so that no search waits for the disk. */
const changes = new KeptThread<ChangeForThread, ChangeAnswer>(workerFile('index-change-worker-entry'), IDLE_MS);

/** Fails when the thread fails. */
export const askIndexInThread = (dbPath: string, question: IndexQuestion): Promise<IndexAnswer> => searches.ask({ dbPath, question });

/** Changes come one after the other, also those of several indexes. Fails with the message of SQLite when one couldn't be made. */
export async function changeInThread(change: ChangeForThread): Promise<boolean> {
  const { isDone, problem } = await changes.ask(change);
  if (problem !== undefined) throw new Error(problem);
  return isDone;
}
