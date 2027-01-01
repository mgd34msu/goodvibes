/**
 * Long messages between linked machines. One goes in parts, each when the machine at the other end has the one before, so
 * it may have any length, others get past it, and after a lost link it goes on where it stopped. A machine says in its
 * heartbeat that it takes parts; one with 4.4.0 takes a message only as a whole and only up to a size.
 */
import { createHash, randomUUID } from 'node:crypto';
import { freeMemory } from '@goodvibes/sandbox';
import type { FrameSender, MeshExecutionFrame, sendMeshExecutionFrame } from './job-lease.ts';
import { pack, unpack } from './text-framing.ts';
import { MAX_DATAGRAM_SKEW_MS } from './protocol-envelope.ts';

/** What is shorter goes as a whole. */
export const SHORT_FRAME_CHARS = 12 * 1024;
/** The size of a part follows the line: with one that takes seconds, the machine at the other end says seldom that it is there. */
const FIRST_PART_CHARS = 64 * 1024;
const MIN_PART_CHARS = 8 * 1024;
const MAX_PART_CHARS = 512 * 1024;
const FAST_PART_MS = 500;
const SLOW_PART_MS = 4_000;
const MAX_KEPT_ENDS = 500;

/** A part of a long message: what `pack` made of it from `at` on, of `length` altogether. One without text asks what is missing there. */
export interface FramePartFrame {
  readonly kind: 'mesh.frame.part';
  /** The same for the same message, however often it goes. */
  readonly id: string;
  readonly frameKind: string;
  readonly jobId?: string | undefined;
  readonly fencingEpoch?: number | undefined;
  readonly at: number;
  readonly length: number;
  readonly text: string;
}

/** The machine at the other end has the message up to `at` and waits for what follows. */
export interface FrameNextFrame {
  readonly kind: 'mesh.frame.next';
  readonly id: string;
  readonly at: number;
  /** It has too little free memory for all of it. */
  readonly isTooMuch?: true | undefined;
}

/** That machine does not take the message, in words that follow its name. */
export class FrameRefusedError extends Error {}

export interface LongFrameOptions {
  /** The same name for the same message, which is only on its way once. */
  readonly name?: string | undefined;
  /** The job it belongs to. What follows for the same job waits until it has arrived. */
  readonly jobId?: string | undefined;
  readonly fencingEpoch?: number | undefined;
  /** Whoever sends it does so again after a lost link. */
  readonly isKept?: true | undefined;
  /** It has time until the machine says that it takes parts. */
  readonly hasTime?: true | undefined;
  /** Called when it turns out later that the machine does not take it. */
  readonly onRefused?: ((err: FrameRefusedError) => void) | undefined;
  /** Called when the machine has a long one, or one of any length was given to the line for an earlier version. */
  readonly onArrived?: (() => void) | undefined;
  /** Called for each piece of one that goes as a whole. */
  readonly onPiece?: (() => void) | undefined;
}

interface OnTheWay extends LongFrameOptions {
  readonly nodeId: string;
  readonly frameKind: string;
  /** The message, as `pack` has made it. */
  readonly text: string;
  readonly behind: Array<{ readonly frame: MeshExecutionFrame; readonly options: LongFrameOptions }>;
  partChars: number;
  hasBegun: boolean;
  sentAt: number;
  sentChars: number;
}

interface Arriving {
  readonly senderId: string;
  readonly jobId: string | undefined;
  readonly text: string;
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);
const jsonBytes = (frame: MeshExecutionFrame): number => Buffer.byteLength(JSON.stringify(frame), 'utf8');

export class LongFrames {
  private readonly takeParts = new Map<string, boolean>();
  /** By the id that goes with the parts. */
  private readonly outgoing = new Map<string, OnTheWay>();
  private readonly incoming = new Map<string, Arriving>();
  /** The last ones that arrived, so that none is taken twice when the machine that sent it has not heard that. */
  private readonly ended = new Set<string>();

  constructor(
    private readonly sendWhole: typeof sendMeshExecutionFrame,
    private readonly maxWholeBytes: number,
    private readonly nowFn: () => number,
  ) {}

  /** Whether that machine takes a message of any length; undefined until it has said so. */
  takesParts(nodeId: string): boolean | undefined {
    return this.takeParts.get(nodeId);
  }

  isOnTheWay(name: string): boolean {
    return [...this.outgoing.values()].some((long) => long.name === name);
  }

  send(group: FrameSender, frame: MeshExecutionFrame, nodeId: string, options: LongFrameOptions = {}): void {
    if (options.name !== undefined && this.isOnTheWay(options.name)) return;
    const before = options.jobId === undefined ? undefined
      : [...this.outgoing.values()].find((long) => long.nodeId === nodeId && long.jobId === options.jobId);
    if (before) {
      before.behind.push({ frame, options });
      return;
    }
    const text = pack(frame);
    const takesParts = this.takeParts.get(nodeId);
    const isWhole = text.length <= SHORT_FRAME_CHARS || takesParts === false
      || (takesParts === undefined && !options.hasTime && jsonBytes(frame) <= this.maxWholeBytes);
    if (isWhole) {
      this.sendAsWhole(group, frame, nodeId, options);
      return;
    }
    // What arrived of it before a restart here only fits when the message is the same to the letter.
    const id = options.name === undefined ? randomUUID()
      : `${options.name} ${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
    const long: OnTheWay = {
      ...options, nodeId, frameKind: frame.kind, text, behind: [], partChars: FIRST_PART_CHARS, hasBegun: false, sentAt: 0, sentChars: 0,
    };
    this.outgoing.set(id, long);
    try {
      this.begin(group, id, long);
    } catch (err) {
      this.outgoing.delete(id);
      throw err;
    }
  }

  /** That machine is linked and says what it takes. */
  hear(group: FrameSender, nodeId: string, takesParts: boolean): void {
    if (this.takeParts.get(nodeId) === takesParts) return;
    this.takeParts.set(nodeId, takesParts);
    for (const [id, long] of [...this.outgoing]) if (long.nodeId === nodeId) this.tryAgain(group, id, long);
  }

  /** Asks that machine again about a part that nothing was said of for longer than one can be on its way. */
  repeat(group: FrameSender, nodeId: string): void {
    const now = this.nowFn();
    for (const [id, long] of [...this.outgoing]) {
      if (long.nodeId === nodeId && long.hasBegun && now - long.sentAt > MAX_DATAGRAM_SKEW_MS) this.tryAgain(group, id, long);
    }
  }

  /** The link to that machine is lost. */
  lost(nodeId: string): void {
    this.takeParts.delete(nodeId);
    for (const [id, long] of this.outgoing) if (long.nodeId === nodeId && long.isKept) this.outgoing.delete(id);
  }

  /** What goes to other machines for this job, or of it only what has this name, need not arrive any more. */
  forget(jobId: string, name?: string): void {
    for (const [id, long] of this.outgoing) if (long.jobId === jobId && (name ?? long.name) === long.name) this.outgoing.delete(id);
  }

  /** The job is over, so nobody waits for what is on its way for it. */
  forgetJob(jobId: string): void {
    this.forget(jobId);
    for (const [key, arriving] of this.incoming) if (arriving.jobId === jobId) this.incoming.delete(key);
  }

  /** The other machine asks for the part from `at` on, or has all of it. Returns the job it belongs to. */
  next(group: FrameSender, senderId: string, ask: FrameNextFrame): string | undefined {
    const long = this.outgoing.get(ask.id);
    if (long?.nodeId !== senderId || !Number.isSafeInteger(ask.at) || ask.at < 0) return undefined;
    if (ask.isTooMuch) {
      this.outgoing.delete(ask.id);
      long.onRefused?.(new FrameRefusedError(`has too little free memory for ${megabytes(long.text.length)} MB at once`));
    } else if (ask.at >= long.text.length) {
      this.outgoing.delete(ask.id);
      long.onArrived?.();
      this.sendBehind(group, long);
    } else {
      const took = this.nowFn() - long.sentAt;
      if (took > SLOW_PART_MS) long.partChars = Math.max(long.partChars / 2, MIN_PART_CHARS);
      else if (took < FAST_PART_MS && long.sentChars > 0) long.partChars = Math.min(long.partChars * 2, MAX_PART_CHARS);
      try {
        this.sendPart(group, ask.id, long, ask.at, long.partChars);
      } catch {
        // The link was lost. It goes on when the machine can be reached again.
      }
    }
    return long.jobId;
  }

  /** Takes a part, and gives the whole message to `take` before the other machine hears that it has arrived. */
  receive(group: FrameSender, senderId: string, part: FramePartFrame, take: (frame: MeshExecutionFrame) => void): void {
    const { id, at, length, jobId } = part;
    if (typeof id !== 'string' || typeof part.text !== 'string' || !Number.isSafeInteger(at) || !Number.isSafeInteger(length) || length < 1) return;
    const key = `${senderId}\0${id}`;
    if (this.ended.has(key)) {
      this.answer(group, senderId, { kind: 'mesh.frame.next', id, at: length });
      return;
    }
    if (2 * length > freeMemory() / 2) {
      this.incoming.delete(key);
      this.answer(group, senderId, { kind: 'mesh.frame.next', id, at, isTooMuch: true });
      return;
    }
    let text = this.incoming.get(key)?.text ?? '';
    if (at === text.length) text += part.text;
    // It came twice, and what follows it is asked for already. The first part begins the asking again.
    else if (at !== 0) return;
    if (text.length < length) {
      // Of a job only one is on its way at a time, so what came of another one is not finished any more.
      if (jobId !== undefined && !this.incoming.has(key)) {
        for (const [other, arriving] of this.incoming) if (arriving.senderId === senderId && arriving.jobId === jobId) this.incoming.delete(other);
      }
      this.incoming.set(key, { senderId, jobId, text });
    } else {
      this.incoming.delete(key);
      const frame = unpack(text) as MeshExecutionFrame;
      if (frame.kind === part.frameKind) take(frame);
      this.ended.add(key);
      for (const oldest of this.ended) {
        if (this.ended.size <= MAX_KEPT_ENDS) break;
        this.ended.delete(oldest);
      }
    }
    this.answer(group, senderId, { kind: 'mesh.frame.next', id, at: text.length });
  }

  private begin(group: FrameSender, id: string, long: OnTheWay): void {
    const takesParts = this.takeParts.get(long.nodeId);
    // It goes when that machine has said what it takes.
    if (takesParts === undefined) return;
    if (takesParts) {
      if (!long.hasBegun) {
        long.hasBegun = true;
        this.sendPart(group, id, long, 0, long.partChars);
        return;
      }
      // The last part was too long for the time the link held.
      long.partChars = Math.max(long.partChars / 2, MIN_PART_CHARS);
      this.sendPart(group, id, long, 0, 0);
      return;
    }
    // It has gone back to an earlier version.
    this.outgoing.delete(id);
    try {
      this.sendAsWhole(group, unpack(long.text) as MeshExecutionFrame, long.nodeId, long);
    } catch (err) {
      if (!(err instanceof FrameRefusedError)) throw err;
      long.onRefused?.(err);
      return;
    }
    this.sendBehind(group, long);
  }

  private tryAgain(group: FrameSender, id: string, long: OnTheWay): void {
    try {
      this.begin(group, id, long);
    } catch {
      // The link was lost again.
    }
  }

  private sendPart(group: FrameSender, id: string, long: OnTheWay, at: number, chars: number): void {
    long.sentAt = this.nowFn();
    long.sentChars = chars;
    this.sendWhole(group, {
      kind: 'mesh.frame.part',
      id,
      frameKind: long.frameKind,
      ...(long.jobId !== undefined ? { jobId: long.jobId } : {}),
      ...(long.fencingEpoch !== undefined ? { fencingEpoch: long.fencingEpoch } : {}),
      at,
      length: long.text.length,
      text: long.text.slice(at, at + chars),
    }, long.nodeId);
  }

  private sendAsWhole(group: FrameSender, frame: MeshExecutionFrame, nodeId: string, { onPiece, onArrived }: LongFrameOptions): void {
    const bytes = jsonBytes(frame);
    if (bytes > this.maxWholeBytes) {
      throw new FrameRefusedError(`runs an earlier version of GoodVibes, which takes at most ${this.maxWholeBytes / (1024 * 1024)} MB at once, and this has ${megabytes(bytes)} MB. Update GoodVibes there`);
    }
    this.sendWhole(group, frame, nodeId, { onPiece });
    // Nothing more is heard of it from a machine with an earlier version.
    if (this.takeParts.get(nodeId) === false) onArrived?.();
  }

  private sendBehind(group: FrameSender, long: OnTheWay): void {
    for (const { frame, options } of long.behind) {
      try {
        this.send(group, frame, long.nodeId, options);
      } catch (err) {
        if (err instanceof FrameRefusedError) options.onRefused?.(err);
      }
    }
  }

  private answer(group: FrameSender, nodeId: string, next: FrameNextFrame): void {
    try {
      this.sendWhole(group, next, nodeId);
    } catch {
      // The link was lost, and the other machine asks again when it is back.
    }
  }
}
