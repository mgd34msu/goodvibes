export interface PendingPtyChunk {
  readonly chunk: string;
  readonly offset?: number | undefined;
}

export interface PtyWriteTarget {
  reset(): void;
  write(data: string): void;
}

/**
 * Pure, testable PTY buffer hydration & offset deduplication engine used by `XtermTerminal`.
 * - Writes the hydrated `buffer` snapshot after `reset()`.
 * - For queued chunks WITH `offset`, deduplicates any prefix already covered by `totalChars` / `lastWrittenOffset`.
 * - For queued chunks WITHOUT `offset`, preserves and writes them instead of dropping them.
 */
export class PtyStreamWriter {
  private lastWrittenOffset = 0;

  constructor(private readonly target: PtyWriteTarget) {}

  getLastWrittenOffset(): number {
    return this.lastWrittenOffset;
  }

  writeChunk(item: PendingPtyChunk): void {
    if (!item.chunk) return;
    if (item.offset !== undefined) {
      const startOffset = item.offset - item.chunk.length;
      if (item.offset <= this.lastWrittenOffset) return;
      const sliceStart = Math.max(0, this.lastWrittenOffset - startOffset);
      const tail = sliceStart > 0 ? item.chunk.slice(sliceStart) : item.chunk;
      if (tail) this.target.write(tail);
      this.lastWrittenOffset = item.offset;
    } else {
      this.target.write(item.chunk);
    }
  }

  hydrate(
    buffer: string,
    totalChars: number | undefined,
    pendingChunks: readonly PendingPtyChunk[],
  ): void {
    this.lastWrittenOffset = typeof totalChars === 'number' ? totalChars : buffer.length;
    this.target.reset();
    if (buffer) {
      this.target.write(buffer);
    }
    for (const item of pendingChunks) {
      this.writeChunk(item);
    }
  }
}
