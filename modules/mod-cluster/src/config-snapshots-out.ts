/**
 * All settings of this machine on their way to the others, when they are more than go at once. Each piece goes when the
 * machine at the other end has one before it, so they may have any length and everything else gets past them.
 */
import { SNAPSHOT_FIRST_CHUNKS, type ConfigSnapshotChunk, type CutConfigSnapshot } from './config-replication.ts';
import { MAX_DATAGRAM_SKEW_MS } from './protocol-envelope.ts';

/** How many are under way at a time follows the line: with many on a slow one, everything else would wait for them. */
const MAX_UNDER_WAY = 16;
const FAST_CHUNK_MS = 500;
const SLOW_CHUNK_MS = 4_000;

/** What the machine at the other end says of a snapshot of more pieces than go at once. */
export interface ConfigSnapshotNext {
  readonly transferId: string;
  /** It has all pieces before this one. */
  readonly at: number;
  /** It doesn't take the rest. */
  readonly isRefused?: true | undefined;
}

export function isConfigSnapshotNext(value: unknown): value is ConfigSnapshotNext {
  if (!value || typeof value !== 'object') return false;
  const { transferId, at, isRefused } = value as Record<string, unknown>;
  return typeof transferId === 'string' && Number.isSafeInteger(at) && Number(at) >= 0
    && (isRefused === undefined || isRefused === true);
}

interface OnTheWay {
  readonly snapshot: CutConfigSnapshot;
  /** The group's key when it began. The other machine takes no pieces for an earlier one than it has. */
  readonly keyGeneration: number;
  /** The other machine has all pieces before this one. */
  arrived: number;
  /** All pieces before this one have gone. */
  sent: number;
  maxUnderWay: number;
  /** A piece of which it is measured how long it takes until the other machine has it. */
  measured: { readonly index: number; readonly sentAt: number } | undefined;
  heardAt: number;
  isGoing: boolean;
  /** The settings have changed since, so they go once more after this. */
  hasNewer: boolean;
}

export interface ConfigSnapshotsOutPort {
  now(): number;
  keyGeneration(): number;
  /** Returns whether it has gone. */
  send(chunk: ConfigSnapshotChunk, nodeId: string): boolean;
  /** Sends the settings as they are now. */
  sendCurrent(nodeId: string): void;
}

export class ConfigSnapshotsOut {
  private readonly onTheWay = new Map<string, OnTheWay>();

  constructor(private readonly port: ConfigSnapshotsOutPort) {}

  /** Those it is on its way to. */
  get machines(): readonly string[] {
    return [...this.onTheWay.keys()];
  }

  /** Lets the settings go once more after those that are on their way to that machine. Returns whether some are. */
  goBehind(nodeId: string): boolean {
    const before = this.onTheWay.get(nodeId);
    if (before?.keyGeneration !== this.port.keyGeneration()) return false;
    before.hasNewer = true;
    return true;
  }

  begin(nodeId: string, snapshot: CutConfigSnapshot): void {
    const long: OnTheWay = {
      snapshot, keyGeneration: this.port.keyGeneration(), arrived: 0, sent: 0, maxUnderWay: SNAPSHOT_FIRST_CHUNKS,
      measured: undefined, heardAt: this.port.now(), isGoing: false, hasNewer: false,
    };
    this.onTheWay.set(nodeId, long);
    this.go(nodeId, long);
  }

  /** The machine at the other end says how much it has. */
  hear(nodeId: string, { transferId, at, isRefused }: ConfigSnapshotNext): void {
    const long = this.onTheWay.get(nodeId);
    if (long?.snapshot.transferId !== transferId) return;
    const isOver = isRefused === true || at >= long.snapshot.totalChunks;
    const isForEarlierKey = long.keyGeneration !== this.port.keyGeneration();
    if (isOver || isForEarlierKey) {
      this.onTheWay.delete(nodeId);
      if (long.hasNewer || !isOver) this.port.sendCurrent(nodeId);
      return;
    }
    const now = this.port.now();
    if (long.measured && at > long.measured.index) {
      const took = now - long.measured.sentAt;
      if (took > SLOW_CHUNK_MS) long.maxUnderWay = Math.max(long.maxUnderWay / 2, 1);
      else if (took < FAST_CHUNK_MS) long.maxUnderWay = Math.min(long.maxUnderWay * 2, MAX_UNDER_WAY);
      long.measured = undefined;
    }
    long.heardAt = now;
    // It has more when the link was lost in the middle of the same settings, and less when it has dropped them since.
    long.sent = at < long.arrived ? at : Math.max(long.sent, at);
    long.arrived = at;
    this.go(nodeId, long);
  }

  /** Something came from that machine. What it has not answered for longer than a piece can be on its way goes again. */
  repeat(nodeId: string): void {
    const long = this.onTheWay.get(nodeId);
    if (!long || this.port.now() - long.heardAt <= MAX_DATAGRAM_SKEW_MS) return;
    long.heardAt = this.port.now();
    long.measured = undefined;
    long.sent = long.arrived;
    this.go(nodeId, long);
  }

  /** What is on its way there need not arrive any more; without a name, on its way to any machine. */
  forget(nodeId?: string): void {
    if (nodeId === undefined) this.onTheWay.clear();
    else this.onTheWay.delete(nodeId);
  }

  private go(nodeId: string, long: OnTheWay): void {
    // The answer can come before the call that sends a piece is over.
    if (long.isGoing) return;
    long.isGoing = true;
    try {
      while (
        this.onTheWay.get(nodeId) === long
        && long.sent < Math.min(long.arrived + long.maxUnderWay, long.snapshot.totalChunks)
      ) {
        const index = long.sent;
        long.sent += 1;
        long.measured ??= { index, sentAt: this.port.now() };
        if (!this.port.send(long.snapshot.chunk(index), nodeId)) this.onTheWay.delete(nodeId);
      }
    } catch (err) {
      this.onTheWay.delete(nodeId);
      throw err;
    } finally {
      long.isGoing = false;
    }
  }
}
