/**
 * Bun gives a program sockets for what it says. Linux lets nobody open a socket by its name, so `echo … > /dev/stderr` or
 * `tee /dev/stderr` would fail in every script. In a terminal and behind a `|` that works, so here such a program gets pipes. On macOS
 * those names stand for what is open already.
 */
import { closeSync, constants, openSync, readSync, writeSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { Pace } from './cooperative-scheduling.ts';

/** What stands for an output in the `stdio` of a program. */
export type OutputEnd = 'pipe' | number;

/** A program and what it says. */
export interface WithOutputs<T> {
  readonly proc: T;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
}

/** The same on every kind of processor that GoodVibes runs on. */
const CLOSED_FOR_OTHERS = 0o2000000;
const SET_FLAGS = 4;
const DOES_NOT_WAIT = 0o4000;
const HAS_NO_WRITER = 0x10;

interface PipeCalls {
  readonly pipe2: (both: Int32Array, flags: number) => number;
  readonly fcntl: (fd: number, what: number, value: number) => number;
  readonly poll: (all: Int32Array, count: number, waitMs: number) => number;
}

let calls: PipeCalls | null | undefined;

function pipeCalls(): PipeCalls | null {
  if (calls !== undefined) return calls;
  calls = null;
  for (const library of process.platform === 'linux' ? LIBRARIES : []) {
    try {
      calls = dlopen(library, {
        pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
      }).symbols;
      break;
    } catch {
      // Not the library of this system.
    }
  }
  return calls;
}

interface Pipe {
  readonly read: number;
  readonly write: number;
}

function makePipe(): Pipe | undefined {
  const known = pipeCalls();
  const both = new Int32Array(2);
  if (!known || known.pipe2(both, CLOSED_FOR_OTHERS) !== 0) return undefined;
  const [read = -1, write = -1] = both;
  known.fcntl(read, SET_FLAGS, DOES_NOT_WAIT);
  return { read, write };
}

/** Whether nobody has the other end open any more. */
function hasNoWriter(fd: number): boolean {
  // The number, and below what is asked and above what is answered in 16 bits each.
  const asked = Int32Array.of(fd, 0);
  return pipeCalls()?.poll(asked, 1, 0) === 1 && ((asked[1] ?? 0) >> 16 & HAS_NO_WRITER) !== 0;
}

/** Nothing to read is there yet, or no room to write. */
const wouldWait = (err: unknown): boolean => err instanceof Error && 'code' in err && err.code === 'EAGAIN';

/** As much as a pipe holds. */
const room = new Uint8Array(64 * 1024);

/** What is there, behind these bytes. Undefined when nothing is there yet, and empty at the end. */
function readBehind(before: Uint8Array, fd: number): Uint8Array | undefined {
  let count = 0;
  try {
    count = readSync(fd, room, before.byteLength, room.byteLength - before.byteLength, null);
  } catch (err) {
    if (!wouldWait(err)) throw err;
    if (before.byteLength === 0) return undefined;
  }
  room.set(before);
  return room.slice(0, before.byteLength + count);
}

/** Writes something short into a pipe from the end where it is read. False when there is no room, and undefined when that can't be done. */
function writeInto(fd: number, bytes: Uint8Array): boolean | undefined {
  try {
    const end = openSync(`/proc/self/fd/${fd}`, constants.O_WRONLY | constants.O_NONBLOCK);
    try {
      writeSync(end, bytes);
      return true;
    } finally {
      closeSync(end);
    }
  } catch (err) {
    return wouldWait(err) ? false : undefined;
  }
}

/**
 * Puts a mark behind all that was written until now. With `ends`, nobody has the pipe open any more: it has none, and what is in there
 * is all. With `full` there is no room yet for the mark, and undefined means that there can't be one.
 */
export type MarkBehind = (mark: Uint8Array) => 'marked' | 'ends' | 'full' | undefined;
const marking = new WeakMap<ReadableStream<Uint8Array>, MarkBehind>();
export const markerFor = (stream: ReadableStream<Uint8Array>): MarkBehind | undefined => marking.get(stream);

/** For outputs that nobody has read to the end. */
const unread = new FinalizationRegistry<() => void>((giveUp) => giveUp());

/**
 * What comes out of a pipe. Only what is asked for is read, so a program that says much waits. The streams that Bun makes from
 * files read on and on as long as something comes, and nothing else gets its turn.
 */
function readFrom(fd: number): ReadableStream<Uint8Array> {
  let pace = new Pace();
  let waits = false;
  let isOver = false;
  const giveUp = (): void => {
    if (isOver) return;
    isOver = true;
    // Whoever waits goes on, and closes it then.
    if (waits) writeInto(fd, Buffer.from('\n'));
    else closeSync(fd);
  };
  /** The next piece, empty at the end. */
  const next = async (): Promise<Uint8Array> => {
    if (pace.isDue()) await pace.rest();
    if (isOver) return new Uint8Array();
    const piece = readBehind(new Uint8Array(), fd);
    if (piece) return piece;
    waits = true;
    const first = await Bun.file(fd).slice(0, 1).bytes().finally(() => {
      waits = false;
      if (isOver) closeSync(fd);
    });
    pace = new Pace();
    return isOver || first.byteLength === 0 ? new Uint8Array() : readBehind(first, fd) ?? first;
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const piece = await next();
        if (isOver) return;
        if (piece.byteLength > 0) {
          controller.enqueue(piece);
          return;
        }
      } catch (err) {
        giveUp();
        throw err;
      }
      giveUp();
      controller.close();
    },
    cancel: giveUp,
  }, { highWaterMark: 0 });
  unread.register(stream, giveUp);
  marking.set(stream, (mark) => {
    if (isOver || hasNoWriter(fd)) return 'ends';
    const isIn = writeInto(fd, mark);
    return isIn === undefined ? undefined : isIn ? 'marked' : 'full';
  });
  return stream;
}

/** Starts a program, at once. `start` gets what stands for its two outputs. */
export function startWithOutputs<T extends { readonly stdout?: unknown; readonly stderr?: unknown }>(
  start: (stdout: OutputEnd, stderr: OutputEnd) => T,
): WithOutputs<T> {
  const out = makePipe();
  const err = out && makePipe();
  if (out && err) {
    try {
      const proc = start(out.write, err.write);
      return { proc, stdout: readFrom(out.read), stderr: readFrom(err.read) };
    } catch (error) {
      closeSync(out.read);
      closeSync(err.read);
      throw error;
    } finally {
      closeSync(out.write);
      closeSync(err.write);
    }
  }
  if (out) {
    closeSync(out.read);
    closeSync(out.write);
  }
  const proc = start('pipe', 'pipe');
  const { stdout, stderr } = proc;
  if (!(stdout instanceof ReadableStream) || !(stderr instanceof ReadableStream)) throw new Error('A program was started without anybody to hear what it says.');
  return { proc, stdout, stderr };
}
