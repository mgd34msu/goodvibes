import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WEBSOCKET_CHUNK_CHARS,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS,
  unrefTimer,
} from '@goodvibes/contracts';
import { inEqualParts, isLongerThan, JsonReader, type LongJson } from '@goodvibes/contracts/long-json';
import { freeSpaceIn, Pace } from '@goodvibes/sandbox';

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

/**
 * WebSocket frame chunking, ordered message reassembly, and disk-spilled backpressure outbox
 * lifted from v3 (`transport-core/src/websocket-messages.ts` + `daemon/websocket-outbox.ts`).
 */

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

interface SpillFile {
  readonly fd: number;
  readonly path: string;
  written: number;
  pending: number;
}

interface SpillRecord {
  readonly file: SpillFile;
  readonly offset: number;
  readonly length: number;
}

/** A message with very long texts waits in memory: what it is made of is mostly there already, for the other clients too. */
interface HeldMessage {
  readonly json: LongJson;
}

const SOCKET_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const SPILL_FILE_BYTES = 4 * 1024 * 1024;
/** How many characters of long messages wait in memory. More of them wait on the disk. */
const MAX_HELD_CHARS = 32 * 1024 * 1024;

function* resumeFrames(first: string, rest: Generator<string>): Generator<string> {
  yield first;
  yield* rest;
}

/**
 * Per-socket WebSocket outbox with high-water-mark backpressure, chunked >64KB frame delivery,
 * and private mode-0600 disk spillover so stalled clients never OOM the daemon.
 */
export class WebSocketOutbox {
  private readonly lifetime = new AbortController();
  private readonly records: (SpillRecord | HeldMessage)[] = [];
  private readonly files: SpillFile[] = [];
  private directory: string | undefined;
  private fileCount = 0;
  private pendingBytes = 0;
  private heldChars = 0;
  private running = false;
  private drainWakeup: (() => void) | null = null;

  /** Without `maxPendingBytes`, as much may wait on the disk as stays free there. */
  constructor(
    private readonly socket: BackpressureSocketLike,
    private readonly maxPendingBytes?: number,
    private readonly onDropped?: (count: number) => void,
    private readonly highWaterBytes = SOCKET_HIGH_WATER_BYTES,
    private readonly maxStallMs = 60_000,
  ) {}

  getPendingBytes(): number {
    return this.pendingBytes;
  }

  /** Called by the host WebSocket `drain` callback when socket send buffers free up. */
  notifyDrain(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.drainWakeup) {
      const wake = this.drainWakeup;
      this.drainWakeup = null;
      wake();
    } else if (!this.running && this.records.length > 0) {
      void this.drain();
    }
  }

  send(message: string | LongJson): void {
    if (this.lifetime.signal.aborted) {
      this.onDropped?.(1);
      return;
    }
    if (!this.running && this.records.length === 0 && this.getSocketBuffered() <= this.highWaterBytes) {
      this.sendNow(message);
      return;
    }
    if (typeof message !== 'string' && this.heldChars + message.leastChars <= MAX_HELD_CHARS) {
      this.records.push({ json: message });
      this.heldChars += message.leastChars;
      if (!this.running) void this.drain();
      return;
    }
    const bytes = Buffer.from(typeof message === 'string' ? message : [...message].join(''), 'utf8');
    if (!this.hasRoomFor(bytes.length)) {
      this.onDropped?.(this.records.length + 1);
      this.abandon(1013, 'WebSocket consumer too slow');
      return;
    }
    try {
      this.enqueue(bytes);
    } catch {
      this.onDropped?.(this.records.length + 1);
      this.abandon(1011, 'WebSocket outbox spill failed');
      return;
    }
    if (!this.running) void this.drain();
  }

  private hasRoomFor(bytes: number): boolean {
    const pending = this.pendingBytes + bytes;
    if (this.maxPendingBytes !== undefined) return pending <= this.maxPendingBytes;
    // Without a file yet, and with little in it, the disk isn't asked for every event.
    return pending <= SPILL_FILE_BYTES || pending <= (freeSpaceIn(this.directory ?? tmpdir()) ?? Infinity);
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
      this.abandon(1011, 'WebSocket delivery failed');
    }
  }

  private enqueue(bytes: Buffer): void {
    if (this.directory === undefined) {
      this.directory = mkdtempSync(join(tmpdir(), `gv-ws-outbox-${process.pid}-`));
      try { chmodSync(this.directory, 0o700); } catch { /* ignore */ }
    }
    let file = this.files[this.files.length - 1];
    if (file !== undefined && file.pending === 0) file.written = 0;
    if (file === undefined || file.written >= SPILL_FILE_BYTES) {
      const path = join(this.directory, `outbox-${this.fileCount++}`);
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
      file = { fd: openSync(path, flags, 0o600), path, written: 0, pending: 0 };
      this.files.push(file);
    }
    const offset = file.written;
    let written = 0;
    while (written < bytes.length) {
      const n = writeSync(file.fd, bytes, written, bytes.length - written, offset + written);
      if (n <= 0) {
        throw new Error(`Short write to WebSocket outbox spill file "${file.path}": wrote ${written}/${bytes.length} bytes`);
      }
      written += n;
    }
    file.written += bytes.length;
    file.pending += 1;
    this.records.push({ file, offset, length: bytes.length });
    this.pendingBytes += bytes.length;
  }

  private release(file: SpillFile): void {
    file.pending -= 1;
    if (file.pending > 0 || file === this.files[this.files.length - 1]) return;
    const idx = this.files.indexOf(file);
    if (idx >= 0) this.files.splice(idx, 1);
    try { closeSync(file.fd); } catch { /* ignore */ }
    try { rmSync(file.path, { force: true }); } catch { /* ignore */ }
  }

  private readBack({ file, offset, length }: SpillRecord): string {
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(file.fd, bytes, read, bytes.length - read, offset + read);
      if (!n) throw new Error('Incomplete WebSocket outbox spill read');
      read += n;
    }
    this.release(file);
    return bytes.toString('utf8');
  }

  private async drain(first?: Iterable<string>, pace = new Pace()): Promise<void> {
    this.running = true;
    try {
      let frames = first;
      let pendingByteLength = 0;
      while (!this.lifetime.signal.aborted) {
        if (frames === undefined) {
          const rec = this.records.shift();
          if (!rec) break;
          if ('json' in rec) {
            this.heldChars -= rec.json.leastChars;
            frames = encodeWebSocketMessage(rec.json);
          } else {
            pendingByteLength = rec.length;
            frames = encodeWebSocketMessage(this.readBack(rec));
          }
        }
        for (const frame of frames) {
          if (pace.isDue()) await pace.rest();
          this.lifetime.signal.throwIfAborted();
          if (this.socket.readyState !== undefined && this.socket.readyState !== 1) {
            throw new Error('WebSocket is no longer open');
          }
          if (this.getSocketBuffered() > this.highWaterBytes) {
            const stallStartedAt = Date.now();
            let pollDelayMs = 10;
            while (this.getSocketBuffered() > this.highWaterBytes) {
              if (this.socket.readyState !== undefined && this.socket.readyState !== 1) {
                throw new Error('WebSocket closed while draining');
              }
              const elapsed = Date.now() - stallStartedAt;
              if (elapsed >= this.maxStallMs) {
                throw new Error(`WebSocket consumer stalled for ${elapsed}ms while draining`);
              }
              const waitMs = Math.min(pollDelayMs, Math.max(1, this.maxStallMs - elapsed));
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
          if (this.socket.send(frame) === 0) {
            throw new Error('WebSocket dropped an outgoing frame');
          }
        }
        if (pendingByteLength > 0) {
          this.pendingBytes = Math.max(0, this.pendingBytes - pendingByteLength);
          pendingByteLength = 0;
        }
        frames = undefined;
      }
    } catch {
      if (!this.lifetime.signal.aborted) {
        this.onDropped?.(this.records.length + 1);
        this.lifetime.abort();
        this.records.length = 0;
        this.pendingBytes = 0;
        this.socket.close?.(1011, 'WebSocket delivery failed');
      }
    } finally {
      this.running = false;
      this.cleanup();
    }
  }

  private abandon(code: number, reason: string): void {
    this.lifetime.abort();
    this.records.length = 0;
    this.pendingBytes = 0;
    if (!this.running) this.cleanup();
    this.socket.close?.(code, reason);
  }

  close(): void {
    if (this.records.length > 0) this.onDropped?.(this.records.length);
    this.lifetime.abort();
    this.records.length = 0;
    this.pendingBytes = 0;
    if (!this.running) this.cleanup();
  }

  private cleanup(): void {
    for (const file of this.files.splice(0)) {
      try { closeSync(file.fd); } catch { /* ignore */ }
    }
    if (this.directory !== undefined) {
      try { rmSync(this.directory, { recursive: true, force: true }); } catch { /* ignore */ }
      this.directory = undefined;
    }
  }
}
