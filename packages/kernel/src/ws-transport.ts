import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WEBSOCKET_CHUNK_CHARS,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS,
} from '@goodvibes/contracts';
import { cutAnew, isLongerThan, JsonReader, type LongJson } from '@goodvibes/contracts/long-json';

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

export const lengthOf = (message: string | LongJson): number => (typeof message === 'string' ? message.length : message.leastChars);

export interface WebSocketFrame {
  readonly text: string;
  /** The message is whole with it. */
  readonly isLast: boolean;
}

/** The message as it is, or in chunks when it is longer than one. `chunkChars` is asked for each of them. */
export function* framesOf(message: string | Iterable<string>, chunkChars: () => number): Generator<WebSocketFrame> {
  if (typeof message === 'string' && message.length <= chunkChars()) {
    yield { text: message, isLast: true };
    return;
  }
  const id = randomUUID();
  let index = 0;
  for (const { data, final } of cutAnew(typeof message === 'string' ? [message] : message, chunkChars)) {
    yield { text: JSON.stringify({ type: 'chunk', id, index, final, data }), isLast: final };
    index += 1;
  }
}

export function* encodeWebSocketMessage(message: string | LongJson): Generator<string> {
  if (isLongerThan(message, WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS)) {
    throw new Error(`WebSocket message exceeds the ${WEBSOCKET_MAX_SERVICE_MESSAGE_CHARS} character limit`);
  }
  for (const { text } of framesOf(message, () => WEBSOCKET_CHUNK_CHARS)) yield text;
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
