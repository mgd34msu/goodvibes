import { describe, expect, test } from 'bun:test';
import { PtyStreamWriter, stripTerminalDeviceQueries, type PtyWriteTarget } from './pty-hydration.ts';

class RecordingTerminal implements PtyWriteTarget {
  public resets = 0;
  public chunks: string[] = [];

  reset(): void {
    this.resets += 1;
    this.chunks = [];
  }

  write(data: string): void {
    this.chunks.push(data);
  }

  output(): string {
    return this.chunks.join('');
  }
}

describe('PtyStreamWriter hydration, offset deduplication, and reconnect recovery', () => {
  test('hydrates snapshot, deduplicates fully and partially overlapping chunks, and preserves offset-less chunks', () => {
    const term = new RecordingTerminal();
    const writer = new PtyStreamWriter(term);

    writer.hydrate('hello world', 11, [
      // Fully covered by snapshot (end offset 11 <= 11) -> skipped
      { chunk: 'world', offset: 11 },
      // Partially overlaps snapshot (starts at 9, ends at 14 -> only '!\n' after offset 11 is written)
      { chunk: 'ld!\n', offset: 13 },
      // Strictly newer offset chunk -> written in full
      { chunk: 'next line\n', offset: 23 },
      // Chunk WITHOUT offset -> MUST be preserved, never silently dropped
      { chunk: '[unindexed stderr]\n' },
    ]);

    expect(term.resets).toBe(1);
    expect(writer.getLastWrittenOffset()).toBe(23);
    expect(term.output()).toBe('hello world!\nnext line\n[unindexed stderr]\n');
  });

  test('re-hydrates cleanly after WebSocket disconnect/reconnect without duplicating live tail', () => {
    const term = new RecordingTerminal();
    const writer = new PtyStreamWriter(term);

    writer.hydrate('boot\n', 5, []);
    writer.writeChunk({ chunk: 'step 1\n', offset: 12 });
    expect(term.output()).toBe('boot\nstep 1\n');

    // Simulate reconnect: server accumulated "step 2\n" while disconnected and sends full snapshot
    writer.hydrate('boot\nstep 1\nstep 2\n', 19, [
      { chunk: 'step 2\n', offset: 19 },
      { chunk: 'step 3\n', offset: 26 },
    ]);

    expect(term.resets).toBe(2);
    expect(writer.getLastWrittenOffset()).toBe(26);
    expect(term.output()).toBe('boot\nstep 1\nstep 2\nstep 3\n');
  });

  test('preserves full contiguous tail across monotonic cross-chunk redaction offsets even when redacted buffer shrinks', () => {
    const term = new RecordingTerminal();
    const writer = new PtyStreamWriter(term);

    // Chunk 1 emits 41 chars (7-char prefix + 34-char partial secret) -> offset 41
    const c1 = 'prefix:gv-custom-40char-secret-0123456789';
    writer.writeChunk({ chunk: c1, offset: c1.length });
    // Chunk 2 rewrites 34-char staleSuffix into 21-char newSuffix with monotonic offset 41 + 21 = 62
    const c2 = '[REDACTED]\nDONE_TAIL\n';
    writer.writeChunk({ chunk: c2, offset: c1.length + c2.length });
    // Chunk 3 continues monotonically at 62 + 11 = 73
    const c3 = 'AFTER_TAIL\n';
    writer.writeChunk({ chunk: c3, offset: c1.length + c2.length + c3.length });

    expect(writer.getLastWrittenOffset()).toBe(c1.length + c2.length + c3.length);
    expect(term.output()).toBe(c1 + c2 + c3);

    // Reconnect snapshot after chunk 2 has shorter redacted buffer (28 chars) but monotonic totalChars (62)
    const redactedSnapshot = 'prefix:[REDACTED]\nDONE_TAIL\n';
    writer.hydrate(redactedSnapshot, c1.length + c2.length, [
      { chunk: c2, offset: c1.length + c2.length },
      { chunk: c3, offset: c1.length + c2.length + c3.length },
    ]);
    expect(writer.getLastWrittenOffset()).toBe(c1.length + c2.length + c3.length);
    expect(term.output()).toBe(`${redactedSnapshot}${c3}`);
  });

  test('stripTerminalDeviceQueries handles pathological unterminated 8-bit C1 OSC/DCS sequences in linear time', () => {
    // Valid 7-bit and 8-bit device queries are stripped cleanly
    expect(stripTerminalDeviceQueries('a\u009d4;0;?\u009cb\u0090$qm\u009cc')).toBe('abc');
    expect(stripTerminalDeviceQueries('x\u001b]10;?\u0007y\u001bP+q6b62\u001b\\z')).toBe('xyz');

    // Pathological repeated unterminated 8-bit C1 OSC and DCS prefixes must NOT trigger quadratic backtracking
    const badOsc = '\u009d4;'.repeat(40_000);
    const badDcs = '\u0090$q'.repeat(40_000);
    const t0 = performance.now();
    expect(stripTerminalDeviceQueries(badOsc)).toBe(badOsc);
    expect(stripTerminalDeviceQueries(badDcs)).toBe(badDcs);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
  });
});
