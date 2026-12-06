/** Default upper bound on one buffered SSE line to fail closed before OOM. */
export const DEFAULT_MAX_SSE_LINE_CHARS = 16 * 1024 * 1024;

/**
 * Canonical SSE line-buffer, handles both LF (\n) and CRLF (\r\n) line endings.
 * Standardised on /\r?\n/ per RFC 7230 and the W3C SSE spec.
 */
export class SseLineBuffer {
  private readonly decoder = new TextDecoder();
  private readonly maxLineChars: number;
  private buffer = '';

  constructor(maxLineChars: number = DEFAULT_MAX_SSE_LINE_CHARS) {
    if (!Number.isSafeInteger(maxLineChars) || maxLineChars <= 0) {
      throw new RangeError('SseLineBuffer maxLineChars must be a positive safe integer');
    }
    this.maxLineChars = maxLineChars;
  }

  /** Feed a raw chunk and return all complete lines (without line endings). */
  feed(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const parts = this.buffer.split(/\r?\n/);
    this.buffer = parts.pop() ?? '';
    for (const line of parts) {
      if (line.length > this.maxLineChars) {
        this.buffer = '';
        throw new Error(`SSE line exceeded ${this.maxLineChars} characters`);
      }
    }
    if (this.buffer.length > this.maxLineChars) {
      this.buffer = '';
      throw new Error(`SSE line buffer exceeded ${this.maxLineChars} characters`);
    }
    return parts;
  }

  /** Return any buffered incomplete line after the stream ends. */
  flush(): string[] {
    const tail = this.decoder.decode();
    if (tail) this.buffer += tail;
    if (!this.buffer) return [];
    if (this.buffer.length > this.maxLineChars) {
      this.buffer = '';
      throw new Error(`SSE line buffer exceeded ${this.maxLineChars} characters`);
    }
    const line = this.buffer;
    this.buffer = '';
    return [line];
  }
}
