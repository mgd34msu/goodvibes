import { createHash } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import type { SafeRegex } from '@goodvibes/sandbox';
import {
  compileSafeTriggerRegex,
  looksLikeJsonPayload,
  MAX_TRIGGER_PAYLOAD_CHARS,
  redactPayloadForExtraction,
} from './extract.ts';

export interface StreamWatcherConfig {
  readonly id: string;
  readonly eventType: string;
  readonly matchPattern?: string | undefined;
  readonly excludePattern?: string | undefined;
  readonly dedupTtlMs?: number | undefined;
  readonly maxQueue?: number | undefined;
  readonly maxLineChars?: number | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export interface StreamLineEvent {
  readonly watcherId: string;
  readonly eventType: string;
  readonly line: string;
  readonly truncated: boolean;
  readonly at: number;
}

export interface StreamProcessorStats {
  readonly linesSeen: number;
  readonly matched: number;
  readonly emitted: number;
  readonly deduped: number;
  readonly droppedTotal: number;
  readonly truncatedTotal: number;
  readonly queued: number;
}

const DEFAULT_MAX_LINE_CHARS = 8_192;
const DEFAULT_MAX_QUEUE = 256;
const DEFAULT_DEDUP_TTL_MS = 60_000;
const MAX_DEDUP_ENTRIES = 4_096;

export class StreamLineProcessor {
  readonly id: string;
  readonly eventType: string;
  private readonly matchRe: SafeRegex | null;
  private readonly excludeRe: SafeRegex | null;
  private readonly dedupTtlMs: number;
  private readonly maxQueue: number;
  private readonly maxLineChars: number;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private carry = '';
  private discardingOversizedLine = false;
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
    this.getExtraSecrets = config.getExtraSecrets;
    this.eventType = redactLocalText(config.eventType.trim(), config.getExtraSecrets?.());
    this.matchRe = config.matchPattern ? compileSafeTriggerRegex(config.matchPattern, 'Stream matchPattern') : null;
    this.excludeRe = config.excludePattern ? compileSafeTriggerRegex(config.excludePattern, 'Stream excludePattern') : null;
    const rawDedupTtl = config.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.dedupTtlMs = Number.isFinite(rawDedupTtl) ? Math.max(0, rawDedupTtl) : DEFAULT_DEDUP_TTL_MS;
    const rawMaxQueue = config.maxQueue ?? DEFAULT_MAX_QUEUE;
    this.maxQueue = Number.isFinite(rawMaxQueue) ? Math.max(1, Math.min(Math.floor(rawMaxQueue), 10_000)) : DEFAULT_MAX_QUEUE;
    const rawMaxLine = config.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
    this.maxLineChars = Number.isFinite(rawMaxLine) ? Math.max(64, Math.min(Math.floor(rawMaxLine), 65_536)) : DEFAULT_MAX_LINE_CHARS;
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

  private processCompleteLine(rawLine: string, now: number, forceTruncated = false): void {
    const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (clean.length === 0) return;
    this.linesSeen += 1;

    // Drop immediately if the queue is already full so we do not waste CPU or poison dedupSeen
    // for events that were never enqueued.
    if (this.queue.length >= this.maxQueue) {
      this.droppedTotal += 1;
      return;
    }

    let truncated = forceTruncated || clean.length > MAX_TRIGGER_PAYLOAD_CHARS;
    let line = redactPayloadForExtraction(clean, this.getExtraSecrets?.());
    if (line.length > this.maxLineChars) {
      line = line.slice(0, this.maxLineChars);
      truncated = true;
    }
    if (truncated) {
      this.truncatedTotal += 1;
    }

    if (this.matchRe && !this.matchRe.test(line)) return;
    if (this.excludeRe && this.excludeRe.test(line)) return;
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

  push(chunk: string, now = Date.now()): StreamLineEvent[] {
    if (!chunk) return [];
    let incoming = chunk;
    if (this.discardingOversizedLine) {
      const nlIdx = incoming.indexOf('\n');
      if (nlIdx === -1) {
        return this.flush();
      }
      this.discardingOversizedLine = false;
      incoming = incoming.slice(nlIdx + 1);
      if (!incoming) return this.flush();
    }
    const combined = this.carry + incoming;
    const parts = combined.split('\n');
    this.carry = parts.pop() ?? '';
    // Process completed lines BEFORE flushing an oversized trailing carry to preserve strict line order
    for (const part of parts) {
      this.processCompleteLine(part, now);
    }
    if (this.carry.length > this.maxLineChars * 2) {
      if (looksLikeJsonPayload(this.carry)) {
        this.processCompleteLine('[OVERSIZED_JSON_REDACTED]', now, true);
      } else {
        const redactedCarry = redactPayloadForExtraction(this.carry, this.getExtraSecrets?.());
        this.processCompleteLine(redactedCarry.slice(0, this.maxLineChars), now, true);
      }
      this.carry = '';
      this.discardingOversizedLine = true;
    }
    return this.flush();
  }

  flush(): StreamLineEvent[] {
    if (this.queue.length === 0) return [];
    const batch = this.queue.splice(0, this.queue.length);
    this.emitted += batch.length;
    return batch;
  }

  finish(now = Date.now()): StreamLineEvent[] {
    this.discardingOversizedLine = false;
    if (this.carry.length > 0) {
      const remaining = this.carry;
      this.carry = '';
      this.processCompleteLine(remaining, now);
    }
    return this.flush();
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
