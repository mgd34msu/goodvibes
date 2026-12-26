/**
 * How much of an answer is still on its way. Bun takes over whatever a stream gives it, keeps it until the reader takes it,
 * and tells nobody how much that is. So a long answer is given to it in portions, the next when the last has arrived.
 */
import { readFile } from 'node:fs/promises';
import { unrefTimer } from '@goodvibes/contracts';
import type { HttpRequestContext } from './loopback-uid.ts';

/** What may be on its way at most, and can't be taken back when the reader loses its rights. */
const PORTION_BYTES = 65_536;
/** When to look again, at first and at most. */
const LOOK_AGAIN_MS = 1;
const LOOK_AGAIN_MAX_MS = 500;

const hexPort = (port: number): string => port.toString(16).toUpperCase().padStart(4, '0');

/** What the system still holds of what was written to a connection. Undefined where that can't be told, as on macOS. */
async function unsentBytes(localPort: number, remotePort: number): Promise<number | undefined> {
  const tables = await Promise.all(['/proc/net/tcp', '/proc/net/tcp6'].map((path) => readFile(path, 'latin1').catch(() => '')));
  const row = new RegExp(`: [0-9A-F]+:${hexPort(localPort)} [0-9A-F]+:${hexPort(remotePort)} [0-9A-F]{2} ([0-9A-F]+):`, 'g');
  const found = tables.flatMap((table) => [...table.matchAll(row)]);
  // Two computers may use the same port of their own.
  return found.length === 1 ? Number.parseInt(found[0]?.[1] ?? '', 16) : undefined;
}

export class AnswerPortions {
  private givenBytes = 0;
  private isLooking = false;
  private isOver = false;

  /** `goOn` is called when there is room again. */
  constructor(private readonly connection: Pick<HttpRequestContext, 'boundPort' | 'remotePort'>, private readonly goOn: () => void) {}

  hasRoom(): boolean {
    const { boundPort, remotePort } = this.connection;
    // Without a port it is read by a part of GoodVibes itself, which takes one piece after the other.
    if (remotePort === undefined || this.givenBytes < PORTION_BYTES) return true;
    if (!this.isLooking) void this.untilRead(boundPort, remotePort);
    return false;
  }

  give(bytes: number): void {
    this.givenBytes += bytes;
  }

  end(): void {
    this.isOver = true;
  }

  private async untilRead(localPort: number, remotePort: number): Promise<void> {
    this.isLooking = true;
    for (let ms = LOOK_AGAIN_MS; await unsentBytes(localPort, remotePort); ms = Math.min(2 * ms, LOOK_AGAIN_MAX_MS)) {
      await new Promise<void>((resolve) => unrefTimer(setTimeout(resolve, ms)));
      if (this.isOver) return;
    }
    this.isLooking = false;
    this.givenBytes = 0;
    if (!this.isOver) this.goOn();
  }
}
