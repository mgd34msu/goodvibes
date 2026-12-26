import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WEBSOCKET_CHUNK_CHARS,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS,
  unrefTimer,
} from '@goodvibes/contracts';
import { inEqualParts, isLongerThan, JsonReader, type LongJson } from '@goodvibes/contracts/long-json';
import { Pace } from '@goodvibes/sandbox';
import { WaitingOnDisk } from './waiting-on-disk.ts';

/** Up to 4.4.0 a service kept what waits for its clients in such folders of the temporary folder. */
const OUTBOX_DIR_PREFIX = 'gv-ws-outbox-';

function isPidAliveForCurrentUser(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    // On POSIX, after verifying the directory belongs to our UID, EPERM means the PID was
    // reused by a different user's process — our process is dead and the dir is stale.
    // On Windows (where getuid is unavailable), conservatively treat EPERM as alive.
    if (code === 'EPERM' && typeof process.getuid !== 'function') return true;
    return false;
  }
}

/**
 * Remove stale `gv-ws-outbox-<pid>-*` spill directories left behind by dead/SIGKILL'd daemon processes
 * belonging to the current UID.
 */
export function sweepStaleWebSocketOutboxes(baseTmpDir: string = tmpdir()): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(baseTmpDir);
  } catch {
    return 0;
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  for (const name of entries) {
    if (!name.startsWith(OUTBOX_DIR_PREFIX)) continue;
    const full = join(baseTmpDir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (currentUid !== undefined && st.uid !== currentUid) continue;
    const rest = name.slice(OUTBOX_DIR_PREFIX.length);
    const dash = rest.indexOf('-');
    const pidStr = dash >= 0 ? rest.slice(0, dash) : rest;
    if (!/^\d+$/.test(pidStr)) continue;
    const pid = Number(pidStr);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (isPidAliveForCurrentUser(pid)) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Best-effort cleanup
    }
  }
  return removed;
}

export function* encodeWebSocketMessage(message: string | LongJson): Generator<string> {
  if (isLongerThan(message, WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS)) {
    throw new Error(`WebSocket message exceeds the ${WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS} character limit`);
  }
  if (typeof message === 'string' && message.length <= WEBSOCKET_CHUNK_CHARS) {
    yield message;
    return;
  }
  const id = randomUUID();
  let index = 0;
  for (const { data, final } of inEqualParts(typeof message === 'string' ? [message] : message, WEBSOCKET_CHUNK_CHARS)) {
    yield JSON.stringify({ type: 'chunk', id, index, final, data });
    index += 1;
  }
}

const MAX_WEBSOCKET_CHUNK_PARTS = Math.ceil(WEBSOCKET_MAX_MESSAGE_CHARS / WEBSOCKET_CHUNK_CHARS) + 16;

/** One ordered connection owns one partial message assembler. Never share across reconnects. */
export class WebSocketMessageAssembler {
  private id: string | undefined;
  private message = new JsonReader();
  private chunks = 0;
  private chars = 0;

  reset(): void {
    this.id = undefined;
    this.message = new JsonReader();
    this.chunks = 0;
    this.chars = 0;
  }

  accept(frame: unknown): unknown | undefined {
    if (!frame || typeof frame !== 'object' || (frame as { type?: unknown }).type !== 'chunk') {
      if (this.id !== undefined) {
        this.reset();
        throw new Error('Unexpected non-chunk frame interleaved during WebSocket chunk stream');
      }
      return frame;
    }
    const chunk = frame as Record<string, unknown>;
    if (
      typeof chunk['id'] !== 'string'
      || chunk['id'].length === 0
      || !Number.isSafeInteger(chunk['index'])
      || typeof chunk['data'] !== 'string'
      || typeof chunk['final'] !== 'boolean'
      || (chunk['data'] as string).length > WEBSOCKET_CHUNK_CHARS
      || chunk['index'] !== this.chunks
      || (this.id !== undefined && chunk['id'] !== this.id)
      || (!chunk['final'] && (chunk['data'] as string).length === 0)
      || this.chunks >= MAX_WEBSOCKET_CHUNK_PARTS
    ) {
      this.reset();
      throw new Error('Invalid or out-of-order WebSocket chunk');
    }
    const data = chunk['data'] as string;
    if (this.chars + data.length > WEBSOCKET_MAX_MESSAGE_CHARS) {
      this.reset();
      throw new Error(`WebSocket message exceeds the ${WEBSOCKET_MAX_MESSAGE_CHARS} character limit`);
    }
    this.id = chunk['id'] as string;
    this.chars += data.length;
    this.chunks += 1;
    const { message } = this;
    message.add(data);
    if (!chunk['final']) return undefined;
    this.reset();
    return message.end();
  }
}

export interface BackpressureSocketLike {
  send(data: string): unknown;
  close?(code?: number, reason?: string): void;
  getBufferedAmount?(): number;
  readonly bufferedAmount?: number | undefined;
  readonly readyState?: number | undefined;
}

export interface WebSocketOutboxOptions {
  /** Where messages wait that are too many for the memory. Without a folder they only wait there. */
  readonly folder?: string | undefined;
  readonly onDropped?: ((count: number) => void) | undefined;
  /** So many characters wait in memory at most. */
  readonly mostInMemory?: number | undefined;
  /** With more than that in the socket, messages wait. */
  readonly highWaterBytes?: number | undefined;
  /** How long the client may read nothing at all. */
  readonly maxStallMs?: number | undefined;
  /** Called when `hasRoom` may be true again. */
  readonly onRoom?: (() => void) | undefined;
}

/** With less than that in the socket, the client has nearly caught up. The system holds some megabytes as well. */
const ROOM_BYTES = 65_536;

/** Messages that wait on the disk, one behind the other. */
interface OnDisk {
  onDisk: number;
}

export const lengthOf = (message: string | LongJson): number => (typeof message === 'string' ? message.length : message.leastChars);

function* resumeFrames(first: string, rest: Generator<string>): Generator<string> {
  yield first;
  yield* rest;
}

/**
 * Sends the messages of one client, long ones in pieces. What it has not read yet waits, a few megabytes in memory and the
 * rest on the disk. Where neither has room left, the client is let go.
 */
export class WebSocketOutbox {
  private readonly lifetime = new AbortController();
  private readonly waiting: (string | LongJson | OnDisk)[] = [];
  private readonly disk: WaitingOnDisk | undefined;
  private readonly onDropped: ((count: number) => void) | undefined;
  private readonly mostInMemory: number;
  private readonly highWaterBytes: number;
  private readonly maxStallMs: number;
  private readonly onRoom: (() => void) | undefined;
  private waitingCount = 0;
  private charsInMemory = 0;
  private running = false;
  private drainWakeup: (() => void) | null = null;

  constructor(
    private readonly socket: BackpressureSocketLike,
    { folder, onDropped, mostInMemory = 32 * 1024 * 1024, highWaterBytes = 4 * 1024 * 1024, maxStallMs = 60_000, onRoom }: WebSocketOutboxOptions = {},
  ) {
    this.disk = folder === undefined ? undefined : new WaitingOnDisk(folder);
    this.onDropped = onDropped;
    this.mostInMemory = mostInMemory;
    this.highWaterBytes = highWaterBytes;
    this.maxStallMs = maxStallMs;
    this.onRoom = onRoom;
  }

  /** Whether nearly all of what was sent has left GoodVibes. What the client can get later waits for that, outside. */
  hasRoom(): boolean {
    return !this.running && this.waitingCount === 0 && this.getSocketBuffered() < ROOM_BYTES;
  }

  /** Called by the host WebSocket `drain` callback when socket send buffers free up. */
  notifyDrain(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.drainWakeup) {
      const wake = this.drainWakeup;
      this.drainWakeup = null;
      wake();
    } else if (!this.running && this.waitingCount > 0) {
      void this.drain();
    } else {
      this.onRoom?.();
    }
  }

  send(message: string | LongJson): void {
    if (this.lifetime.signal.aborted) {
      this.onDropped?.(1);
      return;
    }
    if (!this.running && this.waitingCount === 0 && this.getSocketBuffered() <= this.highWaterBytes) {
      this.sendNow(message);
      return;
    }
    if (!this.wait(message)) {
      this.onDropped?.(this.waitingCount + 1);
      this.end(1013, 'WebSocket consumer too slow');
      return;
    }
    if (!this.running) void this.drain();
  }

  /** Puts a message behind the others. False when there is no room for it. */
  private wait(message: string | LongJson): boolean {
    const chars = this.charsInMemory + lengthOf(message);
    // What a long message is made of is mostly in memory already, for the other clients too.
    if (chars > (typeof message === 'string' ? this.mostInMemory / 8 : this.mostInMemory)) {
      if (this.disk?.add(typeof message === 'string' ? message : [...message].join(''))) {
        const last = this.waiting.at(-1);
        if (typeof last === 'object' && 'onDisk' in last) last.onDisk += 1;
        else this.waiting.push({ onDisk: 1 });
        this.waitingCount += 1;
        return true;
      }
      if (chars > this.mostInMemory) return false;
    }
    this.waiting.push(message);
    this.waitingCount += 1;
    this.charsInMemory = chars;
    return true;
  }

  private next(): string | LongJson | undefined {
    const [first] = this.waiting;
    if (first === undefined) return undefined;
    this.waitingCount -= 1;
    if (typeof first === 'object' && 'onDisk' in first) {
      first.onDisk -= 1;
      if (first.onDisk === 0) this.waiting.shift();
      return this.disk!.next();
    }
    this.waiting.shift();
    this.charsInMemory -= lengthOf(first);
    return first;
  }

  private getSocketBuffered(): number {
    return this.socket.getBufferedAmount?.() ?? this.socket.bufferedAmount ?? 0;
  }

  private sendNow(message: string | LongJson): void {
    const frames = encodeWebSocketMessage(message);
    let pace: Pace | undefined;
    try {
      for (let index = 0; ; index += 1) {
        const next = frames.next();
        if (next.done) return;
        if (index > 0) {
          pace ??= new Pace();
          if (pace.isDue() || this.getSocketBuffered() > this.highWaterBytes) {
            void this.drain(resumeFrames(next.value, frames), pace);
            return;
          }
        }
        if (this.socket.send(next.value) === 0) {
          throw new Error('WebSocket dropped an outgoing frame');
        }
      }
    } catch {
      this.onDropped?.(1);
      this.end(1011, 'WebSocket delivery failed');
    }
  }

  private async drain(first?: Iterable<string>, pace = new Pace()): Promise<void> {
    this.running = true;
    try {
      let frames = first;
      while (!this.lifetime.signal.aborted) {
        if (frames === undefined) {
          const message = this.next();
          if (message === undefined) break;
          frames = encodeWebSocketMessage(message);
        }
        for (const frame of frames) {
          if (pace.isDue()) await pace.rest();
          this.lifetime.signal.throwIfAborted();
          if (this.socket.readyState !== undefined && this.socket.readyState !== 1) {
            throw new Error('WebSocket is no longer open');
          }
          await this.untilRead();
          if (this.socket.send(frame) === 0) {
            throw new Error('WebSocket dropped an outgoing frame');
          }
        }
        frames = undefined;
      }
    } catch {
      if (!this.lifetime.signal.aborted) {
        this.onDropped?.(this.waitingCount + 1);
        this.end(1011, 'WebSocket delivery failed');
      }
    } finally {
      this.running = false;
      if (this.waitingCount === 0) this.disk?.clear();
      if (!this.lifetime.signal.aborted) this.onRoom?.();
    }
  }

  /** Waits until the client has read enough of what the socket holds. */
  private async untilRead(): Promise<void> {
    let left = Infinity;
    let readAt = 0;
    let pollDelayMs = 10;
    for (let buffered = this.getSocketBuffered(); buffered > this.highWaterBytes; buffered = this.getSocketBuffered()) {
      if (this.socket.readyState !== undefined && this.socket.readyState !== 1) {
        throw new Error('WebSocket closed while draining');
      }
      if (buffered < left) {
        left = buffered;
        readAt = Date.now();
      }
      const silentMs = Date.now() - readAt;
      if (silentMs >= this.maxStallMs) {
        throw new Error(`WebSocket consumer read nothing for ${silentMs}ms while draining`);
      }
      const waitMs = Math.min(pollDelayMs, Math.max(1, this.maxStallMs - silentMs));
      pollDelayMs = Math.min(250, pollDelayMs * 2);
      await new Promise<void>((resolveWait, rejectWait) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          this.drainWakeup = null;
          this.lifetime.signal.removeEventListener('abort', onAbort);
          resolveWait();
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(t);
          this.drainWakeup = null;
          rejectWait(this.lifetime.signal.reason ?? new Error('aborted'));
        };
        this.drainWakeup = done;
        const t = setTimeout(done, waitMs);
        unrefTimer(t);
        this.lifetime.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  private end(code: number, reason: string): void {
    this.forget();
    this.socket.close?.(code, reason);
  }

  close(): void {
    if (this.waitingCount > 0) this.onDropped?.(this.waitingCount);
    this.forget();
  }

  private forget(): void {
    this.lifetime.abort();
    this.waiting.length = 0;
    this.waitingCount = 0;
    this.charsInMemory = 0;
    this.disk?.clear();
  }
}
