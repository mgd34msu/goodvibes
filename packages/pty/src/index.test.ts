import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyStreamingChunkRedaction, PtyManager, sanitizeTerminalOutput } from './index.ts';

describe('pty', () => {
  test('spawns interactive shell, captures output events, resizes, and terminates cleanly', async () => {
    const chunks: string[] = [];
    let resolveOutput!: () => void;
    const gotOutput = new Promise<void>((r) => { resolveOutput = r; });

    const mgr = new PtyManager((ev) => {
      if (ev.type === 'pty.output') {
        chunks.push(ev.chunk);
        if (chunks.join('').includes('GV_PTY_OK')) resolveOutput();
      }
    });

    const info = mgr.create({ cwd: tmpdir(), shell: '/bin/sh', cols: 100, rows: 30 });
    expect(mgr.list().length).toBe(1);
    mgr.resize(info.ptyId, 140, 40);
    mgr.write(info.ptyId, 'echo GV_PTY_OK\n');
    await gotOutput;
    expect(mgr.readBuffer(info.ptyId)).toContain('GV_PTY_OK');
    await mgr.kill(info.ptyId);
    expect(mgr.list().length).toBe(0);
  });

  test('rejects disallowed shells, relative paths, non-existent explicit shells, untrusted paths, and restricted cwds', () => {
    const mgr = new PtyManager();
    const fakeDir = mkdtempSync(join(tmpdir(), 'gv-pty-shell-'));
    try {
      const untrustedSh = join(fakeDir, 'sh');
      writeFileSync(untrustedSh, '#!/bin/sh\necho hi\n', 'utf8');
      chmodSync(untrustedSh, 0o755);

      expect(() => mgr.create({ cwd: tmpdir(), shell: '/usr/bin/python3' })).toThrow(/Unsupported PTY shell/i);
      expect(() => mgr.create({ cwd: tmpdir(), shell: './sh' })).toThrow(/Relative PTY shell path/i);
      expect(() => mgr.create({ cwd: tmpdir(), shell: '/tmp/nonexistent-dir-999/sh' })).toThrow(/PTY shell not found/i);
      expect(() => mgr.create({ cwd: tmpdir(), shell: untrustedSh })).toThrow(/untrusted PTY shell/i);
      expect(() => mgr.create({ cwd: '/', shell: '/bin/sh' })).toThrow(/system root/i);
      expect(() => mgr.create({ cwd: '/etc', shell: '/bin/sh' })).toThrow(/system root/i);
      expect(() => mgr.create({ cwd: '/etc/ssl', shell: '/bin/sh' })).toThrow(/system root/i);
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  test('cross-chunk secret redaction preserves trailing non-secret text and keeps totalChars strictly monotonic', () => {
    const state = { buffer: '', rawTail: '', totalChars: 0 };
    const secret = 'sk-proj-1234567890abcdefghijklmnop';
    const part1 = `prompt> key=${secret.slice(0, 12)}`;
    const part2 = `${secret.slice(12)}\n$ `;

    const c1 = applyStreamingChunkRedaction(state, part1, 64 * 1024);
    const offset1 = state.totalChars;
    const c2 = applyStreamingChunkRedaction(state, part2, 64 * 1024);
    const offset2 = state.totalChars;

    expect(c1).toContain('prompt>');
    expect(c2).toContain('[REDACTED');
    expect(c2).toContain('\n$ ');
    expect(state.buffer).not.toContain(secret);
    expect(state.buffer).toContain('\n$ ');
    expect(offset1).toBe(c1.length);
    expect(offset2).toBe(c1.length + c2.length);
    expect(offset2 - c2.length).toBe(offset1);
    expect(state.totalChars).toBe(c1.length + c2.length);
  });

  test('cross-chunk redaction emits strictly monotonic offsets matching PtyStreamWriter even when staleSuffix > newSuffix', () => {
    const replayWithStreamWriterOffsetContract = (
      events: ReadonlyArray<{ readonly chunk: string; readonly offset: number }>,
      initialOffset = 0,
    ): { readonly written: string; readonly lastOffset: number } => {
      let lastWrittenOffset = initialOffset;
      let written = '';
      for (const item of events) {
        if (!item.chunk) continue;
        const startOffset = item.offset - item.chunk.length;
        if (item.offset <= lastWrittenOffset) continue;
        const sliceStart = Math.max(0, lastWrittenOffset - startOffset);
        const tail = sliceStart > 0 ? item.chunk.slice(sliceStart) : item.chunk;
        if (tail) written += tail;
        lastWrittenOffset = item.offset;
      }
      return { written, lastOffset: lastWrittenOffset };
    };

    // Case 1: Built-in API key split across chunks
    const apiSecret = `sk-proj-${'1234567890abcdefghijklmnop'}`;
    const apiState = { buffer: '', rawTail: '', totalChars: 0 };
    const apiEvents: Array<{ readonly chunk: string; readonly offset: number }> = [];
    for (const part of [`out: ${apiSecret.slice(0, 14)}`, `${apiSecret.slice(14)}\nNEXT_API\n`, 'TAIL_API\n']) {
      const prevOffset = apiState.totalChars;
      const chunk = applyStreamingChunkRedaction(apiState, part, 64 * 1024);
      expect(chunk.length).toBeGreaterThan(0);
      expect(apiState.totalChars).toBeGreaterThan(prevOffset);
      expect(apiState.totalChars - chunk.length).toBe(prevOffset);
      apiEvents.push({ chunk, offset: apiState.totalChars });
    }
    const apiReplay = replayWithStreamWriterOffsetContract(apiEvents);
    expect(apiReplay.written).toBe(apiEvents.map((e) => e.chunk).join(''));
    expect(apiReplay.written).toContain('[REDACTED');
    expect(apiReplay.written).toContain('\nNEXT_API\nTAIL_API\n');
    expect(apiState.buffer).not.toContain(apiSecret);

    // Case 2: Custom 40-char secret where staleSuffix (34 chars) > newSuffix (21 chars)
    const customSecret = 'gv-custom-40char-secret-0123456789abcdef';
    expect(customSecret.length).toBe(40);
    const customState = { buffer: '', rawTail: '', totalChars: 0 };
    const customEvents: Array<{ readonly chunk: string; readonly offset: number }> = [];

    const p1 = `prefix:${customSecret.slice(0, 34)}`;
    const c1 = applyStreamingChunkRedaction(customState, p1, 64 * 1024, [customSecret]);
    const o1 = customState.totalChars;
    expect(o1).toBe(c1.length);
    customEvents.push({ chunk: c1, offset: o1 });

    const p2 = `${customSecret.slice(34)}\nDONE_TAIL\n`;
    const c2 = applyStreamingChunkRedaction(customState, p2, 64 * 1024, [customSecret]);
    const o2 = customState.totalChars;
    // staleSuffix (34) > newSuffix (c2.length), yet offset MUST stay strictly monotonic
    expect(c2.length).toBeLessThan(34);
    expect(o2).toBeGreaterThan(o1);
    expect(o2 - c2.length).toBe(o1);
    customEvents.push({ chunk: c2, offset: o2 });

    // Capture reconnect snapshot right after cross-chunk redaction (buffer.length < totalChars)
    const snapBuffer = customState.buffer;
    const snapTotalChars = customState.totalChars;
    expect(snapBuffer.length).toBeLessThan(snapTotalChars);
    expect(snapBuffer).not.toContain(customSecret);
    expect(snapBuffer).toContain('[REDACTED');
    expect(snapBuffer).toContain('\nDONE_TAIL\n');

    const p3 = 'AFTER_TAIL\n';
    const c3 = applyStreamingChunkRedaction(customState, p3, 64 * 1024, [customSecret]);
    const o3 = customState.totalChars;
    expect(o3 - c3.length).toBe(o2);
    customEvents.push({ chunk: c3, offset: o3 });

    // Live streaming receives every single character of c1 + c2 + c3 with zero dropped/truncated chars
    const liveReplay = replayWithStreamWriterOffsetContract(customEvents);
    expect(liveReplay.written).toBe(c1 + c2 + c3);
    expect(liveReplay.written).toContain('[REDACTED');
    expect(liveReplay.written).toContain('\nDONE_TAIL\nAFTER_TAIL\n');
    expect(liveReplay.lastOffset).toBe(o3);

    // Reconnect hydration from (snapBuffer, snapTotalChars) + queued [chunk2, chunk3] deduplicates chunk2 cleanly
    const reconnectReplay = replayWithStreamWriterOffsetContract([customEvents[1]!, customEvents[2]!], snapTotalChars);
    expect(snapBuffer + reconnectReplay.written).toBe(`${snapBuffer}${p3}`);
    expect(reconnectReplay.lastOffset).toBe(o3);
  });

  test('sanitizes VT/ANSI escape injection (OSC 52, nested ESC, CSI, control chars)', () => {
    const malicious = '\x1b]52;c;c2VjcmV0\x07\x1b\x1b[31mHELLO\x1b[0m\x1bPignored\x1b\\ab\bc\rX\nNEXT';
    const clean = sanitizeTerminalOutput(malicious);
    expect(clean).not.toContain('\x1b');
    expect(clean).not.toContain('c2VjcmV0');
    expect(clean).not.toContain('ignored');
    expect(clean).toContain('XELLOac');
    expect(clean).toContain('NEXT');
  });

  test('strips cross-chunk split OSC 52 / DCS / ST sequences while preserving benign split SGR codes', () => {
    const state = { buffer: '', rawTail: '', totalChars: 0 };

    // Exact Finding #5 repro: trailing `\x1b` in chunk 1 + `]52;c;c2VjcmV0\x07world` in chunk 2
    const c1 = applyStreamingChunkRedaction(state, 'hello\x1b', 64 * 1024);
    const c2 = applyStreamingChunkRedaction(state, ']52;c;c2VjcmV0\x07world', 64 * 1024);
    expect(c1).toBe('hello');
    expect(c2).toBe('world');
    expect(c1 + c2).toBe('helloworld');
    expect(state.buffer).toBe('helloworld');
    expect(state.buffer).not.toContain('\x1b');
    expect(state.buffer).not.toContain('c2VjcmV0');

    // Multi-chunk unclosed OSC + split ST (`\x1b` at end of chunk 2 + `\\` at start of chunk 3)
    const state2 = { buffer: '', rawTail: '', totalChars: 0 };
    const s1 = applyStreamingChunkRedaction(state2, 'A\x1b]52;c;', 64 * 1024);
    const s2 = applyStreamingChunkRedaction(state2, 'c2VjcmV0\x1b', 64 * 1024);
    const s3 = applyStreamingChunkRedaction(state2, '\\B', 64 * 1024);
    expect(s1 + s2 + s3).toBe('AB');
    expect(state2.buffer).toBe('AB');

    // Split benign SGR color code (`\x1b` + `[31mred\x1b[0m`) is preserved intact
    const state3 = { buffer: '', rawTail: '', totalChars: 0 };
    const b1 = applyStreamingChunkRedaction(state3, 'hi\x1b', 64 * 1024);
    const b2 = applyStreamingChunkRedaction(state3, '[31mred\x1b[0m', 64 * 1024);
    expect(b1 + b2).toBe('hi\x1b[31mred\x1b[0m');
  });

  test('supports pipe fallback, preserves buffer after natural process exit, and enforces 16-session cap', async () => {
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });

    const mgr = new PtyManager((ev) => {
      if (ev.type === 'pty.exited') resolveExited();
    });

    const pipeInfo = mgr.create({ cwd: tmpdir(), shell: '/bin/sh', forcePipe: true });
    expect(pipeInfo.isNativePty).toBe(false);
    mgr.write(pipeInfo.ptyId, 'echo FINAL_PIPE_LINE\nexit 0\n');
    await exited;

    // Buffer remains readable AFTER `pty.exited`!
    expect(mgr.list().length).toBe(0);
    const snap = mgr.readBufferSnapshot(pipeInfo.ptyId);
    expect(snap.buffer).toContain('FINAL_PIPE_LINE');
    expect(snap.totalChars).toBeGreaterThan(0);

    // Enforce 16 active session cap
    const opened: string[] = [];
    try {
      for (let i = 0; i < 16; i += 1) {
        opened.push(mgr.create({ cwd: tmpdir(), shell: '/bin/sh', forcePipe: true }).ptyId);
      }
      expect(() => mgr.create({ cwd: tmpdir(), shell: '/bin/sh', forcePipe: true })).toThrow(/Maximum active PTY sessions \(16\)/i);
    } finally {
      await mgr.killAll();
    }
    expect(mgr.list().length).toBe(0);
  });

  test('readBufferSnapshot vtBuffer preserves CRLF and SGR colors while stripping OSC 52 and redacting secrets', async () => {
    const customSecret = 'gv-pty-snapshot-secret-918273';
    const syntheticApiKey = `sk-proj-${'1234567890abcdefghijklmnop'}`;
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });

    const mgr = new PtyManager(
      (ev) => {
        if (ev.type === 'pty.exited') resolveExited();
      },
      () => [customSecret],
    );

    const info = mgr.create({ cwd: tmpdir(), shell: '/bin/sh', forcePipe: true });
    mgr.write(
      info.ptyId,
      `printf '\\033[32mGREEN_OK\\033[0m\\r\\n\\033]52;c;c2VjcmV0X2NsaXA=\\007custom=${customSecret} api=${syntheticApiKey}\\r\\nDONE_VT\\r\\n'\nexit 0\n`,
    );
    await exited;

    const snap = mgr.readBufferSnapshot(info.ptyId);
    // vtBuffer preserves ANSI SGR color sequences and CRLF line breaks for xterm.js hydration
    expect(snap.vtBuffer).toContain('\x1b[32mGREEN_OK\x1b[0m\r\n');
    expect(snap.vtBuffer).toContain('DONE_VT\r\n');
    // vtBuffer strips dangerous OSC 52 clipboard injection and redacts both custom and pattern secrets
    expect(snap.vtBuffer).not.toContain('\x1b]52');
    expect(snap.vtBuffer).not.toContain('c2VjcmV0X2NsaXA=');
    expect(snap.vtBuffer).not.toContain(customSecret);
    expect(snap.vtBuffer).not.toContain(syntheticApiKey);
    expect(snap.vtBuffer).toContain('[REDACTED');

    // Plain sanitized buffer strips ANSI SGR escapes as well as OSC 52 and secrets
    expect(snap.buffer).toContain('GREEN_OK');
    expect(snap.buffer).not.toContain('\x1b');
    expect(snap.buffer).not.toContain('c2VjcmV0X2NsaXA=');
    expect(snap.buffer).not.toContain(customSecret);
    expect(snap.buffer).not.toContain(syntheticApiKey);
  });

  test('pipe fallback drains stdout and stderr completely before archiving and emitting pty.exited', async () => {
    const events: Array<{ type: string; chunk?: string }> = [];
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });

    const mgr = new PtyManager((ev) => {
      if (ev.type === 'pty.output') {
        events.push({ type: ev.type, chunk: ev.chunk });
      } else if (ev.type === 'pty.exited') {
        events.push({ type: ev.type });
        resolveExited();
      }
    });

    const info = mgr.create({ cwd: tmpdir(), shell: '/bin/sh', forcePipe: true });
    // Burst output to both stdout and stderr right before immediate exit
    mgr.write(
      info.ptyId,
      'i=1; while [ "$i" -le 40 ]; do echo "OUT_LINE_$i"; echo "ERR_LINE_$i" >&2; i=$((i+1)); done; echo "FINAL_SENTINEL_OUT"; echo "FINAL_SENTINEL_ERR" >&2; exit 0\n',
    );
    await exited;

    const exitIdx = events.findIndex((e) => e.type === 'pty.exited');
    expect(exitIdx).toBeGreaterThan(0);
    // Zero output events emitted after pty.exited
    expect(events.slice(exitIdx + 1)).toEqual([]);

    const snap = mgr.readBufferSnapshot(info.ptyId);
    expect(snap.buffer).toContain('OUT_LINE_1');
    expect(snap.buffer).toContain('OUT_LINE_40');
    expect(snap.buffer).toContain('ERR_LINE_1');
    expect(snap.buffer).toContain('ERR_LINE_40');
    expect(snap.buffer).toContain('FINAL_SENTINEL_OUT');
    expect(snap.buffer).toContain('FINAL_SENTINEL_ERR');
  });
});
