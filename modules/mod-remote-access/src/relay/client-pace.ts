import { ClientPace, GONE_AFTER_MS, TOLD_SOON } from '@goodvibes/kernel';
import { RELAY_PIPE_BYTES_PER_SECOND, RELAY_READ_REPORT_BYTES, relayFrameCharge } from '../relay-protocol.ts';
import { resolveSocketBackpressureLimit } from './rate-limiter.ts';

/** What may be on its way to a client at once. Enough for a fast client far away, and little to wait for behind it on a slow line. */
const MAX_UNREAD_BYTES = 1024 * 1024;
/** For a client up to 4.4.0, which tells only after a while. It is always more than such a client reads before it tells so. */
const TOLD_LATE = { first: MAX_UNREAD_BYTES, least: 2 * RELAY_READ_REPORT_BYTES, most: MAX_UNREAD_BYTES };
/** For a newer one. The least is two of the smallest pieces, so that something small doesn't wait long behind them on a very slow line. */
const TOLD_AT_ONCE = { ...TOLD_SOON, least: 8 * 1024, most: MAX_UNREAD_BYTES };
/** For a client that doesn't tell at all. */
const UNKNOWN_PIECE_BYTES = 64 * 1024;
/** Below what a relay passes on, because frames can arrive closer together than they were sent. */
const BYTES_PER_MS = (RELAY_PIPE_BYTES_PER_SECOND * 0.75) / 1000;
const AT_ONCE_MS = MAX_UNREAD_BYTES / BYTES_PER_MS;

/**
 * Keeps the service from sending to a client faster than the client reads, and faster than a relay passes on. A relay
 * closes the connection of a client for which too much waits. An older client doesn't tell what it has read.
 */
export class RelayClientPace {
  private readonly pace = new ClientPace(TOLD_LATE);
  private canReport = false;
  private tellsSoon = false;
  private hasAsked = false;
  private paidUntilMs = 0;

  /** Whether the next frame has to ask the client to tell what it reads. */
  get hasToAsk(): boolean {
    return this.canReport && !this.hasAsked;
  }

  clientCanReport(tellsSoon: boolean): void {
    if (this.canReport) return;
    this.canReport = true;
    this.tellsSoon = tellsSoon;
    if (tellsSoon) this.pace.setLimits(TOLD_AT_ONCE);
  }

  /** In how many milliseconds the client is gone if it reads nothing until then. Undefined when that can't be told. */
  get goneInMs(): number | undefined {
    const { silentMs } = this.pace;
    return this.tellsSoon && silentMs !== undefined ? GONE_AFTER_MS - silentMs : undefined;
  }

  clientHasRead(total: number): void {
    this.pace.clientHasRead(total);
  }

  /** How many bytes go into one piece of what is larger. `most` is what the relay passes on at once. */
  pieceBytes(most: number): number {
    return Math.min(most, this.canReport ? this.pace.pieceBytes : UNKNOWN_PIECE_BYTES);
  }

  sent(frameBytes: number, asked: boolean): void {
    const charge = relayFrameCharge(frameBytes);
    if (asked) this.hasAsked = true;
    this.pace.sent(frameBytes, charge, this.hasAsked);
    this.paidUntilMs = Math.max(this.paidUntilMs, performance.now()) + charge / BYTES_PER_MS;
  }

  /** How many milliseconds the next frame has to wait. `null` until the client has read more. */
  waitMs(maxRelayMessageBytes: number): number | null {
    // A client keeps only so many frames waiting, however small they are, and a relay only so much for it
    const mostCharge = Math.min(MAX_UNREAD_BYTES, resolveSocketBackpressureLimit(maxRelayMessageBytes) / 2);
    if (this.hasAsked && this.pace.isFull(mostCharge)) return null;
    return Math.max(0, this.paidUntilMs - performance.now() - AT_ONCE_MS);
  }
}
