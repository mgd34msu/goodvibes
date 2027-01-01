/** A program's own record of a conversation: a file with a line for each thing that happened, which can be looked at without the program. */
import { readSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { hasRoom, Pace } from '@goodvibes/sandbox';
import type { KnownPosition } from './external-messages.ts';

const BLOCK_BYTES = 1024 * 1024;
const LINE_BREAK = 10;

const pad = (value: number): string => String(value).padStart(2, '0');

/** The folder of a day, where records are filed by it. */
export const folderOfDay = (records: string, day: Date): string =>
  join(records, String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));

/** When something was given its id, for a program that numbers by the time. */
export function timeOfId(id: string): number | undefined {
  const [, first, second] = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(id) ?? [];
  return first && second ? Number.parseInt(first + second, 16) : undefined;
}

/** Whether a turn has come to the conversation since. `newestTurnIn` finds in the record what the program calls the newest one. */
export async function hasNewTurn(
  path: string | undefined,
  known: KnownPosition,
  newestTurnIn: (path: string) => Promise<string | undefined>,
): Promise<boolean> {
  const at = await writtenAt(path);
  if (path === undefined || at === undefined || at <= known.at) return false;
  return known.lastId === undefined || await newestTurnIn(path).catch(() => undefined) !== known.lastId;
}

/** When it was last written in; undefined when it isn't there. */
export const writtenAt = (path: string | undefined): Promise<number | undefined> =>
  path === undefined ? Promise.resolve(undefined) : stat(path).then(({ mtimeMs }) => mtimeMs, () => undefined);

/** A record that is still being written. Every whole line is read once, however often one looks. */
export class GrowingRecord {
  /** Where the first line begins that wasn't read yet. */
  private next = 0;

  /** `take` gets each line without its end. One read has to be over before the next begins. */
  async read(fd: number, take: (line: Buffer) => void): Promise<void> {
    const pace = new Pace();
    /** The line that goes on in the next block. */
    let begun: readonly Buffer[] = [];
    let isTooLong = false;
    for (let at = this.next; ;) {
      const space = Buffer.allocUnsafe(BLOCK_BYTES);
      let block = space.subarray(0, readSync(fd, space, 0, BLOCK_BYTES, at));
      if (block.length === 0) return;
      at += block.length;
      for (let end = block.indexOf(LINE_BREAK); end >= 0; end = block.indexOf(LINE_BREAK)) {
        const rest = block.subarray(0, end);
        if (!isTooLong) take(begun.length === 0 ? rest : Buffer.concat([...begun, rest]));
        begun = [];
        isTooLong = false;
        block = block.subarray(end + 1);
        this.next = at - block.length;
        if (pace.isDue()) await pace.rest();
      }
      // See `newestIn`.
      isTooLong ||= !hasRoom((begun.length + 1) * BLOCK_BYTES);
      begun = isTooLong ? [] : [...begun, block];
      if (pace.isDue()) await pace.rest();
    }
  }
}

/** What `pick` finds in the last entry that has it, read from the end of the record. One of `marks` stands in the lines worth reading. */
export async function newestIn(
  path: string,
  marks: string | readonly string[],
  pick: (entry: unknown) => string | undefined,
): Promise<string | undefined> {
  if (!path.endsWith('.jsonl')) return undefined;
  const wanted = typeof marks === 'string' ? [marks] : marks;
  const pickIn = (parts: readonly Buffer[]): string | undefined => {
    const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    if (!wanted.some((mark) => line.includes(mark))) return undefined;
    try {
      return pick(JSON.parse(line.toString('utf8')));
    } catch {
      // Being written.
      return undefined;
    }
  };
  const file = await open(path, 'r');
  const pace = new Pace();
  try {
    /** The line whose beginning is still to be read. */
    let line: readonly Buffer[] = [];
    for (let end = (await file.stat()).size; end > 0;) {
      const start = Math.max(0, end - BLOCK_BYTES);
      let block = Buffer.alloc(end - start);
      await file.read(block, 0, block.length, start);
      for (let at = block.lastIndexOf(LINE_BREAK); at >= 0; at = block.lastIndexOf(LINE_BREAK)) {
        const found = pickIn([block.subarray(at + 1), ...line]);
        if (found) return found;
        line = [];
        block = block.subarray(0, at);
      }
      // One that is too long for the memory is a picture or what a command printed, and is not looked for.
      line = hasRoom((line.length + 1) * BLOCK_BYTES) ? [block, ...line] : [];
      end = start;
      if (pace.isDue()) await pace.rest();
    }
    return pickIn(line);
  } finally {
    await file.close();
  }
}
