import { RELAY_PIPE_BYTES_PER_SECOND, relayFrameCharge } from '../relay-protocol.ts';
import { resolveSocketBackpressureLimit } from './rate-limiter.ts';

/** What may be on its way to a client at once. Enough for a fast client far away, and little to wait for behind it on a slow line. */
const MAX_UNREAD_BYTES = 1024 * 1024;
/** Below what a relay passes on, because frames can arrive closer together than they were sent. */
const BYTES_PER_MS = (RELAY_PIPE_BYTES_PER_SECOND * 0.75) / 1000;
const AT_ONCE_MS = MAX_UNREAD_BYTES / BYTES_PER_MS;

/**
 * Keeps the service from sending to a client faster than the client reads, and faster than a relay passes on. A relay
 * closes the connection of a client for which too much waits. An older client doesn't tell what it has read.
 */
export class ClientPace {
  private sentTotal = 0;
  private readTotal = 0;
  private canReport = false;
  private hasAsked = false;
  private paidUntilMs = 0;

  /** Whether the next frame has to ask the client to tell what it reads. */
  get hasToAsk(): boolean {
    return this.canReport && !this.hasAsked;
  }

  clientCanReport(): void {
    this.canReport = true;
  }

  clientHasRead(total: number): void {
    if (total > this.readTotal && total <= this.sentTotal) this.readTotal = total;
  }

  sent(frameBytes: number, asked: boolean): void {
    const charge = relayFrameCharge(frameBytes);
    this.sentTotal += charge;
    if (asked) this.hasAsked = true;
    this.paidUntilMs = Math.max(this.paidUntilMs, performance.now()) + charge / BYTES_PER_MS;
  }

  /** How many milliseconds the next frame has to wait. `null` until the client has read more. */
  waitMs(maxRelayMessageBytes: number): number | null {
    const maxUnread = Math.min(MAX_UNREAD_BYTES, resolveSocketBackpressureLimit(maxRelayMessageBytes) / 2);
    if (this.hasAsked && this.sentTotal - this.readTotal >= maxUnread) return null;
    return Math.max(0, this.paidUntilMs - performance.now() - AT_ONCE_MS);
  }
}
