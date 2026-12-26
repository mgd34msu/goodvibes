/**
 * Starts the process that reads pictures and PDFs. A broken file can keep a decoder busy for ever, and a thread that is told
 * to end goes on with such a loop: only a process can be ended.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { MediaAnswer, MediaTask, MediaTasks } from './media-worker-entry.ts';
import { isPacked } from './packed-files.ts';

/** A large file takes much memory while it is read. */
const MAX_AT_ONCE = 2;
/**
 * A file is read for as long as it takes. Once others wait, though, one that has been read for so long is counted as slow,
 * and only one of those is read at a time: the other turn stays for the files that come.
 */
const TURN_MS = 2_000;
/** A process that has nothing to do stays for so long: the next page of a PDF comes without waiting for a new one. */
const KEPT_MS = 5_000;
const BUNDLED_READER = 'root/packages/documents/src/media-worker-entry.js';

/**
 * What the process runs. It reads every file in a new thread, so that nothing of one file is there for the next, and so that
 * it notices when GoodVibes is gone and ends, whatever it is doing.
 */
const HOST = `
process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));
let reader, thread;
process.on('message', (message) => {
  if (message.reader) {
    reader = typeof message.reader === 'string' ? message.reader : URL.createObjectURL(new Blob([message.reader], { type: 'text/javascript' }));
    return;
  }
  if (message.task) {
    const own = new Worker(reader, { type: 'module' });
    thread = own;
    const answer = (data) => {
      if (thread !== own) return;
      if (data.wants) return process.send(data);
      thread = undefined;
      // Bun can come down when a thread is ended. By then the answer has to be on its way as a whole.
      process.send(data, undefined, undefined, () => own.terminate());
    };
    own.onmessage = ({ data }) => answer(data);
    own.onerror = (event) => answer({ error: event.message || 'It could not be read.' });
  }
  thread?.postMessage(message);
});
`;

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
const slowRunning = (): Job | undefined => [...running].find((job) => job.isSlow);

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
      const isOnlySlowOne = !slowRunning();
      job.isSlow = true;
      if (isOnlySlowOne) beginTurn(job);
      else putBack(job);
    }
  }
  const slow = slowRunning();
  if (slow && slowOnes.length > 0 && timeLeft(slow) <= 0) putBack(slow);
  while (running.size < MAX_AT_ONCE) {
    const job = (slowRunning() ? undefined : slowOnes.shift()) ?? newcomers.shift();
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

class ReadingProcess {
  private static readonly idle: ReadingProcess[] = [];

  static take(): ReadingProcess {
    return ReadingProcess.idle.pop() ?? new ReadingProcess();
  }

  private readonly process: Bun.Subprocess;
  private onAnswer: ((answer: Answer) => void) | undefined;
  private ending: ReturnType<typeof setTimeout> | undefined;

  private constructor() {
    this.process = Bun.spawn([process.execPath, '-e', HOST], {
      // It gets nothing of what GoodVibes knows, only the file. A compiled program is a Bun as well when it is told so.
      env: { BUN_BE_BUN: '1' },
      cwd: '/',
      // Ctrl+C in a terminal is for GoodVibes alone.
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      serialization: 'advanced',
      ipc: (answer: MediaAnswer) => {
        if ('wants' in answer) {
          if (isPacked(answer.wants)) this.process.send({ path: answer.wants, file: readFileSync(answer.wants) });
        } else this.tell(answer);
      },
      onExit: (_process, exitCode, signal) => {
        const at = ReadingProcess.idle.indexOf(this);
        if (at >= 0) ReadingProcess.idle.splice(at, 1);
        clearTimeout(this.ending);
        this.tell({ error: `It could not be read: the program that reads it ended with ${signal ?? exitCode}.` });
      },
    });
    this.process.send({ reader: readerProgram() });
  }

  read(task: MediaTask, given: MediaTasks[MediaTask]['given'], onAnswer: (answer: Answer) => void): void {
    clearTimeout(this.ending);
    this.process.ref();
    this.onAnswer = onAnswer;
    this.process.send({ task, given });
  }

  private tell(answer: Answer): void {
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
  const job: Job = {
    start: () => {
      try {
        reader = ReadingProcess.take();
        reader.read(task, given, (answer) => {
          reader = undefined;
          if ('result' in answer) resolve(answer.result as MediaTasks[K]['result']);
          else reject(new Error(answer.error));
        });
      } catch (err) {
        reject(err);
      }
    },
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
