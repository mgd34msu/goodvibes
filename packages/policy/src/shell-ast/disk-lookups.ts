/** What came out of looks at the disk, so that what was worked out from it can be used again for as long as nothing there has changed. */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { Memory, remembered, remembering } from './judgment-cache.ts';

const looks = new Map<string, (at: string) => unknown>();

/** A look at the disk that is remembered under `question`. It must depend on nothing but `at` and what stands on the disk. */
export function lookAtDisk<T>(question: string, look: (at: string) => T): (at: string) => T {
  looks.set(question, look);
  return (at) => remembered(question, at, () => look(at));
}

export const isThere = lookAtDisk('is there', (path) => existsSync(path));

export type OnDisk = ReadonlyArray<readonly [question: string, at: string, answer: string]>;

const LONGEST_KEPT = 64;

function asShortText(answer: unknown): string {
  const text = JSON.stringify(answer) ?? '';
  return text.length > LONGEST_KEPT ? createHash('sha256').update(text).digest('hex') : text;
}

/** Everything that was looked at on the disk so far. */
export const foundOnDisk = (memory: Memory): OnDisk =>
  [...looks.keys()].flatMap((question) => [...memory.get(question) ?? []].map(([at, answer]) => [question, at, asShortText(answer)] as const));

/** The same as long as it is all that was looked at. */
export const allFoundOnDisk = (memory: Memory): OnDisk | undefined => (memory.hasLookedPast ? undefined : foundOnDisk(memory));

/** Whether all of it is still the same. */
export const isStillOnDisk = (found: OnDisk): boolean =>
  remembering(() => found.every(([question, at, answer]) =>
    asShortText(remembered(question, at, () => looks.get(question)?.(at))) === answer), new Memory());
