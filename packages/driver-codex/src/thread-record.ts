/** Codex' own record of a thread: a file with a line for each thing that happened, which can be looked at without a Codex. */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { folderOfDay, newestIn, timeOfId } from '@goodvibes/driver-core';
import { record, words } from './fields.ts';

const DAY_MS = 86_400_000;

/** The model of the newest turn, which only the record names. */
export const lastModelIn = (path: string): Promise<string | undefined> => newestIn(path, '"turn_context"', (line) => {
  const entry = record(line);
  return entry?.['type'] === 'turn_context' ? words(record(entry['payload'])?.['model']) : undefined;
});

/** The turn that was written about last. */
export const newestTurnIn = (path: string): Promise<string | undefined> =>
  newestIn(path, '"turn_id"', (line) => words(record(record(line)?.['payload'])?.['turn_id']));

/**
 * Codex files a record by the day it began, and begins another one each time a thread goes back: the newest one counts. When
 * the thread began stands in its id.
 */
export async function recordOf(codexHome: string, threadId: string): Promise<string | undefined> {
  const beganAt = timeOfId(threadId);
  if (beganAt === undefined) return undefined;
  const today = new Date();
  // Written in another time zone, it can be under the day after or the day before.
  for (let ago = -1; ; ago += 1) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ago);
    if (day.getTime() <= beganAt - 2 * DAY_MS) return undefined;
    const folder = folderOfDay(join(codexHome, 'sessions'), day);
    const name = (await readdir(folder).catch(() => [])).filter((entry) => entry.includes(threadId)).sort().at(-1);
    if (name) return join(folder, name);
  }
}
