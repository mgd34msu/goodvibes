/**
 * Starts the process that reads pictures, PDFs and web pages. A broken file can keep a decoder busy for ever, and a thread that is told
 * to end goes on with such a loop: only a process can be ended.
 */
import { existsSync, readFileSync } from 'node:fs';
import { freeMemory, memoryBelow, OWN_BUN_ARGS, Pace, startExpendable } from '@goodvibes/sandbox';
import type { MediaAnswer, MediaTask, MediaTasks } from './media-worker-entry.ts';
import { isPacked } from './packed-files.ts';
import type { UnsafePage } from './page-cleaner.ts';

/** A large file takes much memory while it is read. */
const MAX_AT_ONCE = 2;
/**
 * A file is read for as long as it takes. Once others wait, though, one that has been read for so long is counted as slow,
 * and only one of those keeps its turn: the other turn is for the files that come, and lent to a slow one while there are none.
 */
const TURN_MS = 2_000;
/** A process that has nothing to do stays for so long: the next page of a PDF comes without waiting for a new one. */
const KEPT_MS = 5_000;
const BUNDLED_READER = 'root/packages/documents/src/media-worker-entry.js';
/** A web page goes there and back in pieces of this length: GoodVibes would stand still while a long one goes over at once. */
const PIECE_CHARS = 1024 * 1024;
/**
 * A page that is nothing but small elements takes a hundred times its length while it is made safe. It may have so much of
 * the free memory, and the rest is for other programs. The web app makes a page safe itself that wasn't made so here.
 */
const SHARE_FOR_PAGE = 3 / 4;
const LOOK_AT_MEMORY_EVERY_MS = 100;

/**
 * What the process runs. It reads every file in a new thread, so that nothing of one file is there for the next, and so that
 * it notices when GoodVibes is gone and ends, whatever it is doing. A thread ends by itself after its answer: Bun takes the
 * whole process down when one is ended that Bun still reads a file for.
 */
const HOST = `
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
let reader, thread;
const pieces = [];
process.on('message', (message) => {
  if (message.reader) {
    reader = typeof message.reader === 'string' ? message.reader : URL.createObjectURL(new Blob([message.reader], { type: 'text/javascript' }));
    return;
  }
  if (message.piece) {
    pieces.push(message.piece);
    return;
  }
  if (message.task) {
    if (pieces.length > 0) message.given.html = pieces.splice(0).join('');
    const own = new Worker(reader, { type: 'module' });
    thread = own;
    const answer = (data) => {
      if (thread !== own) return;
      if (!data.wants) thread = undefined;
      const html = data.result?.html ?? '';
      if (html.length > ${PIECE_CHARS}) {
        for (let at = 0; at < html.length; at += ${PIECE_CHARS}) process.send({ piece: html.slice(at, at + ${PIECE_CHARS}) });
        data.result.html = '';
      }
      process.send(data);
    };
    own.onmessage = ({ data }) => answer(data);
    own.onerror = (event) => answer({ error: event.message || 'It could not be read.' });
  }
  thread?.postMessage(message);
});
`;

/**
 * A file that brings the process down is told of at once: Linux would write down everything the process had in memory first,
 * the file too, and that takes more than a minute.
 */
const WITHOUT_CRASH_FILE = process.platform === 'win32' ? [] : ['/bin/sh', '-c', 'ulimit -c 0; exec "$@"', 'sh'];

interface Job {
  readonly start: () => void;
  /** Ends the reading; what it has read so far is lost. */
  readonly halt: () => void;
  isSlow: boolean;
  turnBeganAt: number;
  /** How long it is read before it makes room for others. Doubles with each turn as a slow one, so that every file gets to its end. */
  turnMs: number;
}

const newcomers: Job[] = [];
const slowOnes: Job[] = [];
const running = new Set<Job>();
let nextLook: ReturnType<typeof setTimeout> | undefined;

const timeLeft = (job: Job): number => job.turnBeganAt + job.turnMs - performance.now();
/** The one that has been read the longest first. */
const slowRunning = (): Job[] => [...running].filter((job) => job.isSlow);

function beginTurn(job: Job): void {
  job.turnBeganAt = performance.now();
  if (job.isSlow) job.turnMs *= 2;
}

function putBack(job: Job): void {
  running.delete(job);
  job.halt();
  slowOnes.push(job);
}

/** Gives the turns to those who wait. */
function arrange(): void {
  clearTimeout(nextLook);
  if (running.size === MAX_AT_ONCE && newcomers.length + slowOnes.length > 0) {
    for (const job of [...running].filter((one) => !one.isSlow && timeLeft(one) <= 0)) {
      const isOnlySlowOne = slowRunning().length === 0;
      job.isSlow = true;
      if (isOnlySlowOne) beginTurn(job);
      else putBack(job);
    }
    const [, lent] = slowRunning();
    if (lent && newcomers.length > 0) putBack(lent);
  }
  for (const slow of slowOnes.length > 0 ? slowRunning() : []) if (timeLeft(slow) <= 0) putBack(slow);
  while (running.size < MAX_AT_ONCE) {
    const job = (slowRunning().length > 0 ? undefined : slowOnes.shift()) ?? newcomers.shift() ?? slowOnes.shift();
    if (!job) break;
    running.add(job);
    beginTurn(job);
    job.start();
  }
  const nextEnds = [...running].map(timeLeft).filter((ms) => ms > 0);
  if (newcomers.length + slowOnes.length > 0 && nextEnds.length > 0) nextLook = setTimeout(arrange, Math.min(...nextEnds) + 1);
}

function leave(job: Job): void {
  for (const queue of [newcomers, slowOnes]) {
    const at = queue.indexOf(job);
    if (at >= 0) queue.splice(at, 1);
  }
  if (running.delete(job)) job.halt();
  arrange();
}

/** The reader: where it lies, or its text when it is packed into this program. */
function readerProgram(): string | Uint8Array {
  // Where a compiled program has its files, on Windows as the second.
  const folder = import.meta.url.includes('/$bunfs/') ? '/$bunfs/' : import.meta.url.includes('/~BUN/') ? 'B:/~BUN/' : undefined;
  return folder && existsSync(`${folder}${BUNDLED_READER}`)
    ? readFileSync(`${folder}${BUNDLED_READER}`)
    : new URL('./media-worker-entry.ts', import.meta.url).href;
}

type Answer = Exclude<MediaAnswer, { readonly wants: string }>;
/** Hears what came of a file, or undefined when the process ended and a file it had read before may be the reason. */
type OnAnswer = (answer: Answer | undefined) => void;

class ReadingProcess {
  private static readonly idle: ReadingProcess[] = [];

  static take(): ReadingProcess {
    return ReadingProcess.idle.pop() ?? new ReadingProcess();
  }

  private readonly process: Bun.Subprocess;
  /** What has come of a long page. */
  private readonly pieces: string[] = [];
  private files = 0;
  private onAnswer: OnAnswer | undefined;
  private ending: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.process = startExpendable(() => Bun.spawn([...WITHOUT_CRASH_FILE, process.execPath, ...OWN_BUN_ARGS, '-e', HOST], {
      // It gets nothing of what GoodVibes knows, only the file. A compiled program is a Bun as well when it is told so.
      env: { BUN_BE_BUN: '1' },
      cwd: '/',
      // Ctrl+C in a terminal is for GoodVibes alone.
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      serialization: 'advanced',
      ipc: (answer: MediaAnswer | { readonly piece: string }) => {
        if ('piece' in answer) this.pieces.push(answer.piece);
        else if ('wants' in answer) {
          if (isPacked(answer.wants)) this.process.send({ path: answer.wants, file: readFileSync(answer.wants) });
        } else this.tell(this.pieces.length > 0 ? { result: { html: this.pieces.splice(0).join('') } } : answer);
      },
      onExit: (_process, exitCode, signal) => {
        const at = ReadingProcess.idle.indexOf(this);
        if (at >= 0) ReadingProcess.idle.splice(at, 1);
        clearTimeout(this.ending);
        this.tell(this.files > 1 ? undefined : { error: `It could not be read: the program that reads it ended with ${signal ?? exitCode}.` });
      },
    }));
    this.process.send({ reader: readerProgram() });
  }

  read(task: MediaTask, given: MediaTasks[MediaTask]['given'], onAnswer: OnAnswer): void {
    clearTimeout(this.ending);
    this.process.ref();
    this.files += 1;
    this.onAnswer = onAnswer;
    if (task === 'page') void this.keepToFreeMemory(onAnswer);
    if ('html' in given && given.html.length > PIECE_CHARS) {
      void this.readLong(given, onAnswer);
      return;
    }
    try {
      this.process.send({ task, given });
    } catch (err) {
      // It has just ended, and `onExit` tells of it in a moment.
      if (this.files === 1) throw err;
    }
  }

  /** Ends the reading of a page before it takes the memory that other programs need. */
  private async keepToFreeMemory(onAnswer: OnAnswer): Promise<void> {
    const { pid } = this.process;
    const free = freeMemory();
    const used = (): Promise<number> => memoryBelow(pid).catch(() => 0);
    const before = await used();
    while (this.onAnswer === onAnswer) {
      const taken = await used() - before;
      // What another page takes meanwhile isn't free for this one any more.
      if (taken > Math.min(free, freeMemory() + taken) * SHARE_FOR_PAGE && this.onAnswer === onAnswer) {
        this.end();
        onAnswer({ error: 'There is not enough free memory to make it safe.' });
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, LOOK_AT_MEMORY_EVERY_MS).unref());
    }
  }

  private async readLong({ html, ...page }: UnsafePage, onAnswer: OnAnswer): Promise<void> {
    const pace = new Pace();
    try {
      for (let at = 0; at < html.length; at += PIECE_CHARS) {
        // Nobody waits for it any more, or the process has ended.
        if (this.onAnswer !== onAnswer) return;
        this.process.send({ piece: html.slice(at, at + PIECE_CHARS) });
        if (pace.isDue()) await pace.rest();
      }
      this.process.send({ task: 'page', given: page });
    } catch {
      // It has just ended, and `onExit` tells of it in a moment.
    }
  }

  private tell(answer: Answer | undefined): void {
    const { onAnswer } = this;
    if (!onAnswer) return;
    this.onAnswer = undefined;
    if (this.process.exitCode === null && this.process.signalCode === null) {
      // It is no reason for GoodVibes to go on running.
      this.process.unref();
      this.ending = setTimeout(() => this.end(), KEPT_MS);
      this.ending.unref();
      ReadingProcess.idle.push(this);
    }
    onAnswer(answer);
  }

  end(): void {
    this.onAnswer = undefined;
    const at = ReadingProcess.idle.indexOf(this);
    if (at >= 0) ReadingProcess.idle.splice(at, 1);
    this.process.kill('SIGKILL');
  }
}

/** Fails as soon as `signal` says stop. */
export async function inMediaWorker<K extends MediaTask>(task: K, given: MediaTasks[K]['given'], signal?: AbortSignal): Promise<MediaTasks[K]['result']> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<MediaTasks[K]['result']>();
  let reader: ReadingProcess | undefined;
  const readIn = (chosen: () => ReadingProcess): void => {
    try {
      reader = chosen();
      reader.read(task, given, (answer) => {
        reader = undefined;
        if (!answer) readIn(() => new ReadingProcess());
        else if ('result' in answer) resolve(answer.result as MediaTasks[K]['result']);
        else reject(new Error(answer.error));
      });
    } catch (err) {
      reject(err);
    }
  };
  const job: Job = {
    start: () => readIn(() => ReadingProcess.take()),
    halt: () => {
      reader?.end();
      reader = undefined;
    },
    isSlow: false,
    turnBeganAt: 0,
    turnMs: TURN_MS,
  };
  const onAbort = (): void => reject(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    newcomers.push(job);
    arrange();
    return await promise;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    leave(job);
  }
}
