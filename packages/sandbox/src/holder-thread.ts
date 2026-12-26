/** Asks in threads who holds a connection, and which browsers are running. */
import { existsSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { rememberBrowsersWith } from './browser-profiles.ts';
import { currentMarking } from './connection-holder.ts';
import type { AskedConnection, BrowserQuestion, HolderAnswer, HolderQuestion } from './holder-worker-entry.ts';
import { KeptThread } from './kept-thread.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/sandbox/src/holder-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./holder-worker-entry.ts', import.meta.url);
}

/** The first thread stays, because opening a page waits for its answer. The others are given back after this long without a question. */
const IDLE_MS = 60_000;
/** One thread goes through this many processes in less time than it takes to start another. */
const PROCESSES_PER_THREAD = 500;
const threads = Array.from(
  { length: Math.min(4, availableParallelism()) },
  (_, index) => new KeptThread<HolderQuestion, HolderAnswer>(workerFile, index === 0 ? undefined : IDLE_MS),
);
/** How many of them the number of processes at the last look asks for. */
let parts = 1;

interface Asked {
  readonly connection: AskedConnection;
  readonly answer: (isUsers: boolean) => void;
}

/** Asked while the threads are at work. They look for all of them at once afterwards. */
let waiting: Asked[] = [];
let isLooking = false;

/** Sockets found not to be held by the user alone. An open page that isn't signed in asks every few seconds over the same one. */
const refused = new Set<string>();
const MOST_REFUSED = 64;

async function areUsers(connections: readonly AskedConnection[]): Promise<boolean[]> {
  const answers = await Promise.all(threads.slice(0, parts).map((thread, at) => (
    thread.ask({ marking: currentMarking(), connections, part: { at, of: parts }, refused })
  )));
  parts = Math.max(1, Math.min(threads.length, Math.ceil(answers[0]!.processes / PROCESSES_PER_THREAD)));
  return connections.map((_, index) => {
    const found = answers.map((answer) => answer.found[index]!);
    const { sockets } = found[0]!;
    // Closed in the meantime.
    if (found.some((one) => one.sockets !== sockets)) return false;
    if (found.some(({ holder }) => holder === 'users') && !found.some(({ holder }) => holder === 'others')) return true;
    if (refused.size >= MOST_REFUSED) refused.clear();
    if (sockets) refused.add(sockets);
    return false;
  });
}

async function answerWaiting(): Promise<void> {
  if (isLooking) return;
  isLooking = true;
  while (waiting.length > 0) {
    const asked = waiting;
    waiting = [];
    // What has no answer because a thread failed is not known to be the user's.
    const answers = await areUsers(asked.map(({ connection }) => connection)).catch((): boolean[] => []);
    asked.forEach(({ answer }, index) => answer(answers[index] === true));
  }
  isLooking = false;
}

/**
 * Whether only programs of the user hold the other end of a connection from this computer: not the service, nothing it has started,
 * nothing that came in over SSH, and nothing of another account. When that can't be found out, the answer is no.
 */
export function isUsersConnection(connection: AskedConnection): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  waiting.push({ connection, answer: resolve });
  void answerWaiting();
  return promise;
}

/** A thread of its own, so that no page waits for it. */
const browserThread = new KeptThread<BrowserQuestion, string[]>(workerFile, IDLE_MS);
let isLookingForBrowsers = false;

/** Finds the browsers of the user that are running, and closes their folders to commands wherever these are. */
export async function closeRunningBrowsers(terminals: readonly number[]): Promise<void> {
  if (isLookingForBrowsers) return;
  isLookingForBrowsers = true;
  try {
    rememberBrowsersWith(await browserThread.ask({ marking: currentMarking(), terminals }), process.env['HOME']?.trim() || homedir());
  } catch {
    // It is looked for them again with the next page.
  } finally {
    isLookingForBrowsers = false;
  }
}

/** Starts the threads that `isUsersConnection` needs with as many processes as there are now, so that the first page needn't wait. */
export async function getReadyToFindHolders(): Promise<void> {
  try {
    await areUsers([]);
    if (parts > 1) await areUsers([]);
  } catch {
    // The page asks again and says how to sign in when there is no answer.
  }
}
