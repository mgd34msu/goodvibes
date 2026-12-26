import { createHash } from 'node:crypto';
import { firstChars } from '@goodvibes/contracts';
import { doAtOnce, KeptInMemory, type SafeRegex } from '@goodvibes/sandbox';
import { compileSafeTriggerRegex, EventPayload } from './extract.ts';

export interface StreamWatcherConfig {
  readonly id: string;
  readonly eventType: string;
  readonly matchPattern?: string | undefined;
  readonly excludePattern?: string | undefined;
  readonly dedupTtlMs?: number | undefined;
  /** With it, the lines of one piece of the stream that go beyond this number are left out. */
  readonly maxQueue?: number | undefined;
}

export interface StreamLineEvent {
  readonly watcherId: string;
  readonly eventType: string;
  /** All of it. */
  readonly line: string;
  /** Answers show only the beginning of it. */
  readonly truncated: boolean;
  readonly at: number;
}

/** So much of a line is shown to whoever pushed it. */
const LINE_SHOWN = 8_192;

export const shownLine = (event: StreamLineEvent): StreamLineEvent => (event.truncated ? { ...event, line: firstChars(event.line, LINE_SHOWN) } : event);

export interface StreamProcessorStats {
  readonly linesSeen: number;
  readonly matched: number;
  readonly emitted: number;
  readonly deduped: number;
  readonly droppedTotal: number;
  readonly truncatedTotal: number;
  readonly queued: number;
}

const DEFAULT_DEDUP_TTL_MS = 60_000;
const MAX_DEDUP_ENTRIES = 4_096;

export class StreamLineProcessor {
  readonly id: string;
  readonly eventType: string;
  /** The pieces are read one after the other, as they came. */
  lastPiece: Promise<unknown> = Promise.resolve();
  private readonly matchRe: SafeRegex | null;
  private readonly excludeRe: SafeRegex | null;
  private readonly dedupTtlMs: number;
  private readonly maxQueue: number;
  /** The beginning of a line whose end has not come yet. */
  private carry: string[] = [];
  private readonly carried = new KeptInMemory('A line of the stream');
  /** The memory had no room for a line. The next one begins after its end. */
  private isLeavingOut = false;
  private readonly dedupSeen = new Map<string, number>();
  private readonly queue: StreamLineEvent[] = [];
  private linesSeen = 0;
  private matched = 0;
  private emitted = 0;
  private deduped = 0;
  private droppedTotal = 0;
  private truncatedTotal = 0;

  constructor(config: StreamWatcherConfig) {
    this.id = config.id;
    this.eventType = config.eventType.trim();
    this.matchRe = config.matchPattern ? compileSafeTriggerRegex(config.matchPattern, 'Stream matchPattern') : null;
    this.excludeRe = config.excludePattern ? compileSafeTriggerRegex(config.excludePattern, 'Stream excludePattern') : null;
    const rawDedupTtl = config.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.dedupTtlMs = Number.isFinite(rawDedupTtl) ? Math.max(0, rawDedupTtl) : DEFAULT_DEDUP_TTL_MS;
    this.maxQueue = Math.max(1, Math.floor(config.maxQueue ?? Number.POSITIVE_INFINITY));
  }

  private evictDedupHead(now: number): void {
    // Map preserves insertion order; entries are deleted before re-insertion so the head is oldest.
    // O(1) amortized: stop as soon as the head entry is not expired.
    while (this.dedupSeen.size > 0) {
      const first = this.dedupSeen.entries().next();
      if (first.done) break;
      const [k, ts] = first.value;
      if (now - ts >= this.dedupTtlMs) {
        this.dedupSeen.delete(k);
      } else {
        break;
      }
    }
    while (this.dedupSeen.size > MAX_DEDUP_ENTRIES) {
      const first = this.dedupSeen.keys().next();
      if (first.done) break;
      this.dedupSeen.delete(first.value);
    }
  }

  private *processCompleteLine(rawLine: string, now: number): Generator<void, void> {
    const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (clean.length === 0) return;
    this.linesSeen += 1;

    // Drop immediately if the queue is already full so we do not waste CPU or poison dedupSeen
    // for events that were never enqueued.
    if (this.queue.length >= this.maxQueue) {
      this.droppedTotal += 1;
      return;
    }

    const line = new EventPayload(clean).text;
    const truncated = line.length > LINE_SHOWN;
    if (truncated) {
      this.truncatedTotal += 1;
    }

    if (this.matchRe && !(yield* this.matchRe.testSteps(line))) return;
    if (this.excludeRe && (yield* this.excludeRe.testSteps(line))) return;
    this.matched += 1;

    if (this.dedupTtlMs > 0) {
      const dedupKey = createHash('sha256').update(line).digest('hex');
      const prevAt = this.dedupSeen.get(dedupKey);
      if (prevAt !== undefined && now - prevAt < this.dedupTtlMs) {
        this.deduped += 1;
        return;
      }
      if (prevAt !== undefined) {
        this.dedupSeen.delete(dedupKey);
      }
      // Queue capacity was verified above, so this event will be enqueued.
      this.dedupSeen.set(dedupKey, now);
      if (this.dedupSeen.size > MAX_DEDUP_ENTRIES) {
        this.evictDedupHead(now);
      }
    }

    this.queue.push({
      watcherId: this.id,
      eventType: this.eventType,
      line,
      truncated,
      at: now,
    });
  }

  /** Takes the next piece of the stream, in steps, and tells the lines that end in it. */
  *pushSteps(chunk: string, now = Date.now()): Generator<void, StreamLineEvent[]> {
    let from = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', from)) {
      const rest = chunk.slice(from, end);
      from = end + 1;
      if (this.isLeavingOut) {
        this.isLeavingOut = false;
        continue;
      }
      yield* this.processCompleteLine(this.takeCarried() + rest, now);
      yield;
    }
    const begun = chunk.slice(from);
    if (begun && !this.isLeavingOut) {
      try {
        this.carried.add(begun.length);
        this.carry.push(begun);
      } catch (err) {
        this.takeCarried();
        this.isLeavingOut = true;
        this.droppedTotal += 1;
        // The lines before it come with the next piece
        throw err;
      }
    }
    return this.flush();
  }

  push(chunk: string, now = Date.now()): StreamLineEvent[] {
    return doAtOnce(this.pushSteps(chunk, now));
  }

  private takeCarried(): string {
    const line = this.carry.join('');
    this.carry = [];
    this.carried.clear();
    return line;
  }

  flush(): StreamLineEvent[] {
    if (this.queue.length === 0) return [];
    const batch = this.queue.splice(0, this.queue.length);
    this.emitted += batch.length;
    return batch;
  }

  *finishSteps(now = Date.now()): Generator<void, StreamLineEvent[]> {
    this.isLeavingOut = false;
    yield* this.processCompleteLine(this.takeCarried(), now);
    return this.flush();
  }

  finish(now = Date.now()): StreamLineEvent[] {
    return doAtOnce(this.finishSteps(now));
  }

  stats(): StreamProcessorStats {
    return {
      linesSeen: this.linesSeen,
      matched: this.matched,
      emitted: this.emitted,
      deduped: this.deduped,
      droppedTotal: this.droppedTotal,
      truncatedTotal: this.truncatedTotal,
      queued: this.queue.length,
    };
  }
}
