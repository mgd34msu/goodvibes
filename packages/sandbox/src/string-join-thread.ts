/** Puts texts of any size together without holding up the thread that wants them: copying 100 MB takes a tenth of a second. */
import { existsSync } from 'node:fs';
import type { Joined, ToJoin } from './join-worker-entry.ts';
import { KeptThread } from './persistent-thread.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/sandbox/src/join-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./join-worker-entry.ts', import.meta.url);
}

/** That is put together in a few milliseconds. */
const AT_ONCE_CHARS = 4 * 1024 * 1024;
const BLOCK_CHARS = 1024 * 1024;
/** Such texts are rare, and the thread has the pieces of the last one until it ends. */
const IDLE_MS = 1_000;

const thread = new KeptThread<ToJoin, Joined>(workerFile, IDLE_MS);
/** One text after the other. */
let last: Promise<unknown> = Promise.resolve();

export function joinText(pieces: readonly string[]): Promise<string> {
  const chars = pieces.reduce((sum, { length }) => sum + length, 0);
  if (chars <= AT_ONCE_CHARS) return Promise.resolve(pieces.join(''));
  const joined = last.then(() => inThread(pieces, chars)).catch(() => pieces.join(''));
  last = joined;
  return joined;
}

async function inThread(pieces: readonly string[], chars: number): Promise<string> {
  let block: string[] = [];
  let blockChars = 0;
  for (const piece of pieces) {
    block.push(piece);
    blockChars += piece.length;
    if (blockChars < BLOCK_CHARS) continue;
    await thread.ask(block.join(''));
    block = [];
    blockChars = 0;
  }
  await thread.ask(block.join(''));
  const whole = await thread.ask(null);
  // The thread can have ended and begun anew in between.
  if (whole?.length !== chars) throw new Error('Not all pieces came back');
  return whole;
}
