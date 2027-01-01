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
 * Whether the newest turn has put something aside with `store(...)` in a script of Codex' own. It is there for later scripts,
 * and in no file: a thread that is opened again no longer has it. Codex tells of these scripts nowhere else.
 */
export async function hasStoredValues(path: string): Promise<boolean> {
  return await newestIn(path, ['"custom_tool_call"', '"task_started"'], (line) => {
    const { type, name, input } = record(record(line)?.['payload']) ?? {};
    if (type === 'task_started') return 'begun';
    return type === 'custom_tool_call' && name === 'exec' && typeof input === 'string' && /\bstore\s*\(/.test(input) ? 'stored' : undefined;
  }) === 'stored';
}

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
