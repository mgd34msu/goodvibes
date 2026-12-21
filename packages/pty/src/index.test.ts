import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyStreamingChunkRedaction,
  flushStreamingChunkRedaction,
  PtyManager,
  resolveIsolatedPosixLeaderSessionId,
  sanitizeTerminalOutput,
  selectBsdSessionOrphansFromRows,
} from './index.ts';
import { wrapPipeFallbackWithSetsid } from './posix-orphans.ts';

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

    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-basic-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', cols: 100, rows: 30 });
      expect(mgr.list().length).toBe(1);
      mgr.resize(info.ptyId, 140, 40);
      mgr.write(info.ptyId, 'echo GV_PTY_OK\n');
      await gotOutput;
      expect(mgr.readBuffer(info.ptyId)).toContain('GV_PTY_OK');
      await mgr.kill(info.ptyId);
      expect(mgr.list().length).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('rejects disallowed shells, relative paths, non-existent explicit shells, untrusted paths, and restricted cwds', () => {
    const mgr = new PtyManager();
    const fakeDir = mkdtempSync(join(tmpdir(), 'gv-pty-shell-'));
    try {
      const untrustedSh = join(fakeDir, 'sh');
      writeFileSync(untrustedSh, '#!/bin/sh\necho hi\n', 'utf8');
      chmodSync(untrustedSh, 0o755);

      expect(() => mgr.create({ cwd: fakeDir, shell: '/usr/bin/python3' })).toThrow(/Unsupported PTY shell/i);
      expect(() => mgr.create({ cwd: fakeDir, shell: './sh' })).toThrow(/Relative PTY shell path/i);
      expect(() => mgr.create({ cwd: fakeDir, shell: '/tmp/nonexistent-dir-999/sh' })).toThrow(/PTY shell not found/i);
      expect(() => mgr.create({ cwd: fakeDir, shell: untrustedSh })).toThrow(/untrusted PTY shell/i);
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
    expect(c1).toBe('prefix:');
    expect(c1).not.toContain(customSecret.slice(0, 10));
    expect(o1).toBe(c1.length);
    customEvents.push({ chunk: c1, offset: o1 });

    const p2 = `${customSecret.slice(34)}\nDONE_TAIL\n`;
    const c2 = applyStreamingChunkRedaction(customState, p2, 64 * 1024, [customSecret]);
    const o2 = customState.totalChars;
    // StreamingSecretScrubber holds back the partial secret across chunk 1 so chunk 2 emits the redaction cleanly
    expect(c2.length).toBeLessThan(34);
    expect(o2).toBeGreaterThan(o1);
    expect(o2 - c2.length).toBe(o1);
    customEvents.push({ chunk: c2, offset: o2 });

    // Capture reconnect snapshot right after cross-chunk redaction (buffer.length stays aligned with totalChars)
    const snapBuffer = customState.buffer;
    const snapTotalChars = customState.totalChars;
    expect(snapBuffer.length).toBe(snapTotalChars);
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

    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-pipe-'));
    try {
      const pipeInfo = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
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
          opened.push(mgr.create({ cwd, shell: '/bin/sh', forcePipe: true }).ptyId);
        }
        expect(() => mgr.create({ cwd, shell: '/bin/sh', forcePipe: true })).toThrow(/Maximum active PTY sessions \(16\)/i);
      } finally {
        await mgr.killAll();
      }
      expect(mgr.list().length).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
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

    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-vt-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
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
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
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

    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-drain-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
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
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('reaps orphaned background children on pipe-fallback normal exit and when spawned during kill() SIGTERM grace period', async () => {
    if (process.platform !== 'linux' || !Bun.which('setsid')) {
      return;
    }
    const isLiveNonZombie = (pid: number): boolean => {
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');
        const state = closeParen >= 0 ? stat.slice(closeParen + 1).trim().charAt(0) : '';
        return state !== 'Z' && state !== 'X' && state !== 'x';
      } catch {
        return false;
      }
    };

    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-pty-orphan-'));
    const trapPidFile = join(tmpDir, 'trap-child.pid');
    let normalBgPid = 0;
    let trapBgPid = 0;
    try {
      // 1. Pipe-fallback normal exit with surviving background child
      let normalBuf = '';
      let resolveNormalExited!: () => void;
      const normalExited = new Promise<void>((r) => { resolveNormalExited = r; });
      const mgr1 = new PtyManager((ev) => {
        if (ev.type === 'pty.output') {
          normalBuf += ev.chunk;
        } else if (ev.type === 'pty.exited') {
          resolveNormalExited();
        }
      });
      const info1 = mgr1.create({ cwd: tmpDir, shell: '/bin/sh', forcePipe: true });
      mgr1.write(info1.ptyId, 'sleep 60 >/dev/null 2>&1 & echo "BG_PID:$!"; exit 0\n');
      await normalExited;
      const bgMatch = /BG_PID:(\d+)/.exec(normalBuf);
      expect(bgMatch?.[1]).toBeDefined();
      normalBgPid = Number.parseInt(bgMatch![1]!, 10);
      // killAll() awaits exitingCleanups (normal-exit orphan reaper)
      await mgr1.killAll();
      expect(isLiveNonZombie(normalBgPid)).toBe(false);

      // 2. Shell traps SIGTERM, forks a background child, and exits within kill() grace period
      let readyBuf = '';
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });
      const mgr2 = new PtyManager((ev) => {
        if (ev.type === 'pty.output') {
          readyBuf += ev.chunk;
          if (readyBuf.includes('TRAP_READY')) resolveReady();
        }
      });
      const info2 = mgr2.create({ cwd: tmpDir, shell: '/bin/sh', forcePipe: true });
      mgr2.write(
        info2.ptyId,
        `trap 'sleep 60 >/dev/null 2>&1 & echo "$!" > "${trapPidFile}"; exit 0' TERM; echo TRAP_READY; sleep 60 >/dev/null 2>&1 & wait\n`,
      );
      await ready;
      await mgr2.kill(info2.ptyId);
      if (existsSync(trapPidFile)) {
        const rawPid = readFileSync(trapPidFile, 'utf8').trim();
        trapBgPid = Number.parseInt(rawPid, 10);
        expect(trapBgPid).toBeGreaterThan(1);
        expect(isLiveNonZombie(trapBgPid)).toBe(false);
      }
    } finally {
      for (const pid of [normalBgPid, trapBgPid]) {
        if (pid > 1) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('redacts cross-chunk VT line-editing secrets (\\b, standalone \\r, split CSI cursor-left, and split PEM header + \\b body)', () => {
    const ghPrefix = 'ghp' + '_';
    const ghTail = '123456789012345678901234567890123456';
    const fullGhToken = `${ghPrefix}${ghTail}`;

    // 1. Cross-chunk `\b` backspace reconstruction
    const bsState = { buffer: '', rawTail: '', totalChars: 0 };
    const bs1 = applyStreamingChunkRedaction(bsState, `${ghPrefix}${ghTail.slice(0, 20)}X`, 64 * 1024);
    const bs2 = applyStreamingChunkRedaction(bsState, `\b${ghTail.slice(20)}\n`, 64 * 1024);
    const bs3 = flushStreamingChunkRedaction(bsState, 64 * 1024);
    const bsAll = bs1 + bs2 + bs3;
    expect(bsAll).toContain('[REDACTED');
    expect(bsAll).not.toContain(fullGhToken);
    expect(bsAll).not.toContain(`${ghPrefix}${ghTail.slice(0, 20)}`);
    expect(bsState.buffer).not.toContain(fullGhToken);
    expect(sanitizeTerminalOutput(bsState.buffer)).not.toContain(fullGhToken);
    expect(bsState.totalChars).toBe(bsAll.length);

    // 2. Cross-chunk standalone `\r` overwrite reconstruction
    const crState = { buffer: '', rawTail: '', totalChars: 0 };
    const cr1 = applyStreamingChunkRedaction(crState, `xxxx${ghTail}`, 64 * 1024);
    const cr2 = applyStreamingChunkRedaction(crState, `\r${ghPrefix}\n`, 64 * 1024);
    const cr3 = flushStreamingChunkRedaction(crState, 64 * 1024);
    const crAll = cr1 + cr2 + cr3;
    expect(crAll).toContain('[REDACTED');
    expect(crAll).not.toContain(ghPrefix);
    expect(crAll).not.toContain(fullGhToken);
    expect(sanitizeTerminalOutput(crState.buffer)).not.toContain(fullGhToken);
    expect(crState.totalChars).toBe(crAll.length);

    // 3. Split CSI horizontal cursor-left (`\x1b[` + `1D`) across chunks
    const csiState = { buffer: '', rawTail: '', totalChars: 0 };
    const csi1 = applyStreamingChunkRedaction(csiState, `${ghPrefix}${ghTail.slice(0, 20)}X\x1b[`, 64 * 1024);
    const csi2 = applyStreamingChunkRedaction(csiState, `1D${ghTail.slice(20)}\n`, 64 * 1024);
    const csi3 = flushStreamingChunkRedaction(csiState, 64 * 1024);
    const csiAll = csi1 + csi2 + csi3;
    expect(csiAll).toContain('[REDACTED');
    expect(csiAll).not.toContain(fullGhToken);
    expect(csiAll).not.toContain(`${ghPrefix}${ghTail.slice(0, 20)}`);
    expect(csiState.totalChars).toBe(csiAll.length);

    // 4. Split PEM private key header across chunks followed by `\b` in PEM body must stay inside PEM swallow state
    const pemBeginA = '-----BEGIN ';
    const pemBeginB = 'PRIVATE KEY-----\n';
    const pemBodySecret = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCX';
    const pemEnd = '-----END PRIVATE KEY-----\n';
    const pemState = { buffer: '', rawTail: '', totalChars: 0 };
    const p1 = applyStreamingChunkRedaction(pemState, pemBeginA, 64 * 1024);
    const p2 = applyStreamingChunkRedaction(pemState, pemBeginB, 64 * 1024);
    const p3 = applyStreamingChunkRedaction(pemState, `${pemBodySecret}Z\bY\n`, 64 * 1024);
    const p4 = applyStreamingChunkRedaction(pemState, `${pemEnd}AFTER_PEM\n`, 64 * 1024);
    const p5 = flushStreamingChunkRedaction(pemState, 64 * 1024);
    const pemAll = p1 + p2 + p3 + p4 + p5;
    expect(pemAll).toContain('[REDACTED_PRIVATE_KEY]');
    expect(pemAll).toContain('AFTER_PEM');
    expect(pemAll).not.toContain(pemBodySecret);
    expect(pemState.totalChars).toBe(pemAll.length);

    // 5. Vault extraSecret split across `\b` across chunks
    const vaultSecret = 'vault-cross-chunk-secret-value-998877';
    const vState = { buffer: '', rawTail: '', totalChars: 0 };
    const v1 = applyStreamingChunkRedaction(vState, `tok=${vaultSecret.slice(0, 18)}Q`, 64 * 1024, [vaultSecret]);
    const v2 = applyStreamingChunkRedaction(vState, `\b${vaultSecret.slice(18)}\n`, 64 * 1024, [vaultSecret]);
    const v3 = flushStreamingChunkRedaction(vState, 64 * 1024, [vaultSecret]);
    const vAll = v1 + v2 + v3;
    expect(vAll).toContain('[REDACTED');
    expect(vAll).not.toContain(vaultSecret);
    expect(vState.totalChars).toBe(vAll.length);
  });

  test('preserves cross-line scrubber state across VT line edits and concatenated PEM private keys', () => {
    // 1. Multi-line `password = \n` followed by single-chunk and split-chunk `\b` edits on line 2
    const passSecret = 'MySecretPass123456';
    const pwSingleState = { buffer: '', rawTail: '', totalChars: 0 };
    const pwS1 = applyStreamingChunkRedaction(pwSingleState, 'password = \n', 64 * 1024);
    const pwS2 = applyStreamingChunkRedaction(pwSingleState, `${passSecret}x\b\n`, 64 * 1024);
    const pwS3 = flushStreamingChunkRedaction(pwSingleState, 64 * 1024);
    const pwSingleAll = pwS1 + pwS2 + pwS3;
    expect(pwSingleAll).toContain('[REDACTED');
    expect(pwSingleAll).not.toContain(passSecret);
    expect(pwSingleState.buffer).not.toContain(passSecret);
    expect(pwSingleState.totalChars).toBe(pwSingleAll.length);

    const pwSplitState = { buffer: '', rawTail: '', totalChars: 0 };
    const pwP1 = applyStreamingChunkRedaction(pwSplitState, 'password = \n', 64 * 1024);
    const pwP2 = applyStreamingChunkRedaction(pwSplitState, `${passSecret}x`, 64 * 1024);
    const pwP3 = applyStreamingChunkRedaction(pwSplitState, '\b\n', 64 * 1024);
    const pwP4 = flushStreamingChunkRedaction(pwSplitState, 64 * 1024);
    const pwSplitAll = pwP1 + pwP2 + pwP3 + pwP4;
    expect(pwSplitAll).toContain('[REDACTED');
    expect(pwSplitAll).not.toContain(passSecret);
    expect(pwSplitState.buffer).not.toContain(passSecret);
    expect(pwSplitState.totalChars).toBe(pwSplitAll.length);

    // 2. Multi-line exact registered vault secret with `\b` edit on line 2 (single-chunk and split-chunk)
    const multiLineSecret = 'FIRSTLINE_MARKER\nSECONDLINE_SUPER_SECRET';
    const mlState1 = { buffer: '', rawTail: '', totalChars: 0 };
    const ml1a = applyStreamingChunkRedaction(mlState1, 'FIRSTLINE_MARKER\n', 64 * 1024, [multiLineSecret]);
    const ml1b = applyStreamingChunkRedaction(mlState1, 'SECONDLINE_SUPER_SECRETx\b\n', 64 * 1024, [multiLineSecret]);
    const ml1c = flushStreamingChunkRedaction(mlState1, 64 * 1024, [multiLineSecret]);
    const mlAll1 = ml1a + ml1b + ml1c;
    expect(mlAll1).toContain('[REDACTED');
    expect(mlAll1).not.toContain('SECONDLINE_SUPER_SECRET');
    expect(mlState1.buffer).not.toContain('SECONDLINE_SUPER_SECRET');

    const mlState2 = { buffer: '', rawTail: '', totalChars: 0 };
    const ml2a = applyStreamingChunkRedaction(mlState2, 'FIRSTLINE_MARKER\n', 64 * 1024, [multiLineSecret]);
    const ml2b = applyStreamingChunkRedaction(mlState2, 'SECONDLINE_SUPER_SECRETx', 64 * 1024, [multiLineSecret]);
    const ml2c = applyStreamingChunkRedaction(mlState2, '\b\n', 64 * 1024, [multiLineSecret]);
    const ml2d = flushStreamingChunkRedaction(mlState2, 64 * 1024, [multiLineSecret]);
    const mlAll2 = ml2a + ml2b + ml2c + ml2d;
    expect(mlAll2).toContain('[REDACTED');
    expect(mlAll2).not.toContain('SECONDLINE_SUPER_SECRET');
    expect(mlState2.buffer).not.toContain('SECONDLINE_SUPER_SECRET');

    // 3. Concatenated PEM private keys (`END` before `BEGIN` on the same line) followed by `\b` edit in key 2 body
    const pemBegin = `${'-----BEGIN '}RSA PRIVATE KEY-----`;
    const pemEnd = `${'-----END '}RSA PRIVATE KEY-----`;
    const key2Body = 'MIIEowIBAAKCAQEASUPERSECRETKEY2BODYVALUE';
    const pemConcatState = { buffer: '', rawTail: '', totalChars: 0 };
    const c1 = applyStreamingChunkRedaction(pemConcatState, `${pemBegin}\nKEY1BODYLINE\n`, 64 * 1024);
    const c2 = applyStreamingChunkRedaction(pemConcatState, `${pemEnd} ${pemBegin}\n`, 64 * 1024);
    const c3 = applyStreamingChunkRedaction(pemConcatState, `${key2Body}x\b\n`, 64 * 1024);
    const c4 = applyStreamingChunkRedaction(pemConcatState, `${pemEnd}\nSAFE_AFTER_KEYS\n`, 64 * 1024);
    const c5 = flushStreamingChunkRedaction(pemConcatState, 64 * 1024);
    const concatAll = c1 + c2 + c3 + c4 + c5;
    expect(concatAll).toContain('[REDACTED_PRIVATE_KEY]');
    expect(concatAll).toContain('SAFE_AFTER_KEYS');
    expect(concatAll).not.toContain('KEY1BODYLINE');
    expect(concatAll).not.toContain(key2Body);
    expect(pemConcatState.buffer).not.toContain(key2Body);
    expect(pemConcatState.totalChars).toBe(concatAll.length);

    // 4. Multi-line quoted assignment across consecutive split-chunk VT edits
    const quotedSecretLine = 'QUOTED_LINE2_SENSITIVE_VAL';
    const qState = { buffer: '', rawTail: '', totalChars: 0 };
    const q1 = applyStreamingChunkRedaction(qState, 'password = "line1_opening\n', 64 * 1024);
    const q2 = applyStreamingChunkRedaction(qState, `${quotedSecretLine}Z`, 64 * 1024);
    const q3 = applyStreamingChunkRedaction(qState, '\b\n', 64 * 1024);
    const q4 = applyStreamingChunkRedaction(qState, 'closing"\nVISIBLE_AFTER_QUOTE\n', 64 * 1024);
    const q5 = flushStreamingChunkRedaction(qState, 64 * 1024);
    const qAll = q1 + q2 + q3 + q4 + q5;
    expect(qAll).toContain('[REDACTED');
    expect(qAll).toContain('VISIBLE_AFTER_QUOTE');
    expect(qAll).not.toContain(quotedSecretLine);
    expect(qState.buffer).not.toContain(quotedSecretLine);
    expect(qState.totalChars).toBe(qAll.length);
  });

  test('strips invisible C0/DEL/C1 controls, syncs >16KB lines and multiline quoted escapes, and simulates CSI Z/J/H/f edits', () => {
    const ghPrefix = `${'ghp'}_`;
    const ghTail36 = 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz';
    const vaultSecret = 'my-super-vault-secret-987654';

    // 1. Invisible C0, DEL, and non-introducer C1 bytes cannot split/bypass live streaming redaction
    for (const ctrl of ['\x00', '\x07', '\x0f', '\x7f', '\x85', '\x92']) {
      const ctrlState = { buffer: '', rawTail: '', totalChars: 0 };
      const out1 = applyStreamingChunkRedaction(
        ctrlState,
        `${ghPrefix}${ctrl}${ghTail36}\n${vaultSecret.slice(0, 10)}${ctrl}${vaultSecret.slice(10)}\n`,
        64 * 1024,
        [vaultSecret],
      );
      const out2 = flushStreamingChunkRedaction(ctrlState, 64 * 1024, [vaultSecret]);
      const combined = out1 + out2;
      expect(combined).not.toContain(ghTail36);
      expect(combined).not.toContain('vault-secret-987654');
      expect(ctrlState.buffer).not.toContain(ghTail36);
      expect(ctrlState.buffer).not.toContain('vault-secret-987654');
    }

    // 2. Lines > 16,384 chars ending with a PEM private key header stay synced with lineStartScrubber across split-chunk VT edits
    const pemBegin = `${'-----BEGIN '}PRIVATE KEY-----`;
    const pemEnd = `${'-----END '}PRIVATE KEY-----`;
    const pemBody1 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwLONGPEMBODY1';
    const pemBody2 = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwLONGPEMBODY2';

    // 2a. Single-chunk >16KB line followed by split-chunk \b\n edit inside PEM body
    const longSingleState = { buffer: '', rawTail: '', totalChars: 0 };
    const ls1 = applyStreamingChunkRedaction(longSingleState, `${'a'.repeat(16_400)}${pemBegin}\n`, 128 * 1024);
    const ls2 = applyStreamingChunkRedaction(longSingleState, pemBody1, 128 * 1024);
    const ls3 = applyStreamingChunkRedaction(longSingleState, 'x\b\n', 128 * 1024);
    const ls4 = applyStreamingChunkRedaction(longSingleState, `${pemBody2}\n${pemEnd}\nAFTER_LONG_PEM\n`, 128 * 1024);
    const ls5 = flushStreamingChunkRedaction(longSingleState, 128 * 1024);
    const lsAll = ls1 + ls2 + ls3 + ls4 + ls5;
    expect(lsAll).toContain('[REDACTED_PRIVATE_KEY]');
    expect(lsAll).toContain('AFTER_LONG_PEM');
    expect(lsAll).not.toContain(pemBody1);
    expect(lsAll).not.toContain(pemBody2);
    expect(longSingleState.buffer).not.toContain(pemBody1);
    expect(longSingleState.buffer).not.toContain(pemBody2);

    // 2b. Multi-chunk >16KB line with opener at the START of the line followed by split-chunk VT edit on line 2
    const longMultiQuoteState = { buffer: '', rawTail: '', totalChars: 0 };
    const lmq1 = applyStreamingChunkRedaction(longMultiQuoteState, `password = "${'a'.repeat(10_000)}`, 128 * 1024);
    const lmq2 = applyStreamingChunkRedaction(longMultiQuoteState, `${'b'.repeat(7_000)}`, 128 * 1024);
    const lmq3 = applyStreamingChunkRedaction(longMultiQuoteState, 'tail\n', 128 * 1024);
    const lmq4 = applyStreamingChunkRedaction(longMultiQuoteState, 'LONG_MULTICHUNK_QUOTED_SECRET', 128 * 1024);
    const lmq5 = applyStreamingChunkRedaction(longMultiQuoteState, 'x\b"\nAFTER_LONG_QUOTE\n', 128 * 1024);
    const lmq6 = flushStreamingChunkRedaction(longMultiQuoteState, 128 * 1024);
    const lmqAll = lmq1 + lmq2 + lmq3 + lmq4 + lmq5 + lmq6;
    expect(lmqAll).toContain('AFTER_LONG_QUOTE');
    expect(lmqAll).not.toContain('LONG_MULTICHUNK_QUOTED_SECRET');
    expect(longMultiQuoteState.buffer).not.toContain('LONG_MULTICHUNK_QUOTED_SECRET');

    // 3. Multiline quoted string ending with `\\\n` resets escaped state at newline, and >8KB tail with nested opposite-quote stays synced
    const escState = { buffer: '', rawTail: '', totalChars: 0 };
    const e1 = applyStreamingChunkRedaction(escState, 'password = "abc\\\n', 128 * 1024);
    const e2 = applyStreamingChunkRedaction(escState, '" ; token = "LINE2_AFTER_BS_SECRET', 128 * 1024);
    const e3 = applyStreamingChunkRedaction(escState, 'z\b\n', 128 * 1024);
    const e4 = applyStreamingChunkRedaction(escState, 'LINE3_STILL_IN_TOKEN_SECRET"\nDONE_BS\n', 128 * 1024);
    const e5 = flushStreamingChunkRedaction(escState, 128 * 1024);
    const escAll = e1 + e2 + e3 + e4 + e5;
    expect(escAll).toContain('DONE_BS');
    expect(escAll).not.toContain('LINE2_AFTER_BS_SECRET');
    expect(escAll).not.toContain('LINE3_STILL_IN_TOKEN_SECRET');

    // >8KB multiline double-quoted secret with nested single-quoted assignment in tail
    const nestedState = { buffer: '', rawTail: '', totalChars: 0 };
    const n1 = applyStreamingChunkRedaction(nestedState, `password = "${'p'.repeat(9000)}\n`, 128 * 1024);
    const n2 = applyStreamingChunkRedaction(nestedState, "token = 'nested_single_quote\n", 128 * 1024);
    const n3 = applyStreamingChunkRedaction(nestedState, 'OUTER_DQUOTE_SECRET_AFTER_NESTED', 128 * 1024);
    const n4 = applyStreamingChunkRedaction(nestedState, 'x\b\n', 128 * 1024);
    const n5 = applyStreamingChunkRedaction(nestedState, "STILL_DQUOTE_AFTER_SQUOTE'\"\nDONE_NESTED\n", 128 * 1024);
    const n6 = flushStreamingChunkRedaction(nestedState, 128 * 1024);
    const nestedAll = n1 + n2 + n3 + n4 + n5 + n6;
    expect(nestedAll).toContain('DONE_NESTED');
    expect(nestedAll).not.toContain('OUTER_DQUOTE_SECRET_AFTER_NESTED');
    expect(nestedAll).not.toContain('STILL_DQUOTE_AFTER_SQUOTE');

    // 4. CSI H/f (CUP/HVP), CSI Z (CBT), and CSI J (ED) cursor/erase sequences cannot bypass streaming redaction
    const cupState = { buffer: '', rawTail: '', totalChars: 0 };
    const cup1 = applyStreamingChunkRedaction(cupState, `xxxx${ghTail36}\x1b[1;1H${ghPrefix}\n`, 64 * 1024);
    const cup2 = flushStreamingChunkRedaction(cupState, 64 * 1024);
    expect(cup1 + cup2).not.toContain(ghTail36);
    expect(cupState.buffer).not.toContain(ghTail36);

    const hvpState = { buffer: '', rawTail: '', totalChars: 0 };
    const hvp1 = applyStreamingChunkRedaction(hvpState, `xxxx${ghTail36}\x1b[1;1f${ghPrefix}\n`, 64 * 1024);
    const hvp2 = flushStreamingChunkRedaction(hvpState, 64 * 1024);
    expect(hvp1 + hvp2).not.toContain(ghTail36);
    expect(hvpState.buffer).not.toContain(ghTail36);

    const cbtState = { buffer: '', rawTail: '', totalChars: 0 };
    const cbtTail32 = ghTail36.slice(4);
    const cbt1 = applyStreamingChunkRedaction(cbtState, `${ghPrefix}${ghTail36.slice(0, 4)}!!!!\x1b[1Z${cbtTail32}\n`, 64 * 1024);
    const cbt2 = flushStreamingChunkRedaction(cbtState, 64 * 1024);
    expect(cbt1 + cbt2).not.toContain(cbtTail32);
    expect(cbtState.buffer).not.toContain(cbtTail32);

    const edState = { buffer: '', rawTail: '', totalChars: 0 };
    const ed1 = applyStreamingChunkRedaction(edState, `${ghPrefix}XXXX\x1b[4D\x1b[0J${ghTail36}\n`, 64 * 1024);
    const ed2 = flushStreamingChunkRedaction(edState, 64 * 1024);
    expect(ed1 + ed2).not.toContain(ghTail36);
    expect(edState.buffer).not.toContain(ghTail36);
  });

  test('redacts secrets assembled via SCP/RCP, DECSC/DECRC, vertical cursor movement, and multi-chunk decoy deletion without vtBuffer leaks', async () => {
    const ghPrefix = `${'ghp'}_`;
    const ghHalf1 = '123456789012345678';
    const ghHalf2 = '901234567890123456';
    const fullGh = `${ghPrefix}${ghHalf1}${ghHalf2}`;

    // 1. ANSI SCP/RCP (\x1b[s / \x1b[u) single-chunk secret assembly
    const scpState = { buffer: '', rawTail: '', totalChars: 0 };
    const scpOut =
      applyStreamingChunkRedaction(scpState, `${ghPrefix}${ghHalf1}\x1b[s \x1b[u${ghHalf2}\n`, 64 * 1024)
      + flushStreamingChunkRedaction(scpState, 64 * 1024);
    expect(scpOut).toContain('[REDACTED');
    expect(scpOut).not.toContain(ghHalf2);
    expect(scpState.buffer).not.toContain(fullGh);
    expect(sanitizeTerminalOutput(`${ghPrefix}${ghHalf1}\x1b[s \x1b[u${ghHalf2}\n`)).toContain(fullGh);

    // 2. DEC DECSC/DECRC (\x1b7 / \x1b8) single-line and cross-line secret assembly
    const decState = { buffer: '', rawTail: '', totalChars: 0 };
    const decOut =
      applyStreamingChunkRedaction(decState, `${ghPrefix}${ghHalf1}\x1b7 \x1b8${ghHalf2}\n`, 64 * 1024)
      + flushStreamingChunkRedaction(decState, 64 * 1024);
    expect(decOut).toContain('[REDACTED');
    expect(decOut).not.toContain(ghHalf2);

    const decCrossState = { buffer: '', rawTail: '', totalChars: 0 };
    const decCross1 = applyStreamingChunkRedaction(decCrossState, `${ghPrefix}${ghHalf1}\x1b7\nfiller\n`, 64 * 1024);
    const decCross2 = applyStreamingChunkRedaction(decCrossState, `\x1b8${ghHalf2}\n`, 64 * 1024);
    const decCross3 = flushStreamingChunkRedaction(decCrossState, 64 * 1024);
    expect(decCross1 + decCross2 + decCross3).toContain('[REDACTED');
    expect(decCross2).not.toContain(ghHalf2);
    expect(decCrossState.buffer).not.toContain(ghHalf2);

    // 3. Vertical cursor movement (\n\x1b[1A\x1b[23G...) single-chunk and cross-chunk
    const vertSingle = { buffer: '', rawTail: '', totalChars: 0 };
    const vsOut =
      applyStreamingChunkRedaction(vertSingle, `${ghPrefix}${ghHalf1}\n\x1b[1A\x1b[23G${ghHalf2}\n`, 64 * 1024)
      + flushStreamingChunkRedaction(vertSingle, 64 * 1024);
    expect(vsOut).toContain('[REDACTED');
    expect(vsOut).not.toContain(ghHalf1);
    expect(vsOut).not.toContain(ghHalf2);

    const vertMulti = { buffer: '', rawTail: '', totalChars: 0 };
    const vm1 = applyStreamingChunkRedaction(vertMulti, `${ghPrefix}${ghHalf1}\n`, 64 * 1024);
    const vm2 = applyStreamingChunkRedaction(vertMulti, `\x1b[1A\x1b[23G${ghHalf2}\n`, 64 * 1024);
    const vm3 = flushStreamingChunkRedaction(vertMulti, 64 * 1024);
    expect(vm1 + vm2 + vm3).toContain('[REDACTED');
    expect(vm2).not.toContain(ghHalf2);
    expect(vertMulti.buffer).not.toContain(ghHalf2);

    // 4. Multi-chunk decoy deletion (passXword=SuperSecretValue123456 + \x1b[28D\x1b[1P\n) must NEVER leak in Chunk 1 or vtBuffer
    const decoySecret = 'SuperSecretValue123456';
    const decoyState = { buffer: '', rawTail: '', totalChars: 0 };
    const d1 = applyStreamingChunkRedaction(decoyState, `passXword=${decoySecret}`, 64 * 1024);
    const d2 = applyStreamingChunkRedaction(decoyState, '\x1b[28D\x1b[1P\n', 64 * 1024);
    const d3 = flushStreamingChunkRedaction(decoyState, 64 * 1024);
    expect(d1).not.toContain(decoySecret);
    expect(d2).not.toContain(decoySecret);
    expect(d1 + d2 + d3).toContain('[REDACTED');
    expect(decoyState.buffer).not.toContain(decoySecret);

    // 5. End-to-end PtyManager check: vtBuffer never returns unredacted pre-\r or VT-edited secret
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });
    const liveChunks: string[] = [];
    const mgr = new PtyManager((ev) => {
      if (ev.type === 'pty.output') liveChunks.push(ev.chunk);
      if (ev.type === 'pty.exited') resolveExited();
    });
    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-vt-redact-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
      mgr.write(
        info.ptyId,
        `printf 'passXword=${decoySecret}'; printf '\\033[28D\\033[1P\\n'; printf '${ghPrefix}${ghHalf1}\\033[s \\033[u${ghHalf2}\\n'\nexit 0\n`,
      );
      await exited;
      const allLive = liveChunks.join('');
      const snap = mgr.readBufferSnapshot(info.ptyId);
      expect(allLive).not.toContain(decoySecret);
      expect(allLive).not.toContain(ghHalf2);
      expect(snap.buffer).not.toContain(decoySecret);
      expect(snap.buffer).not.toContain(ghHalf2);
      expect(snap.vtBuffer).not.toContain(decoySecret);
      expect(snap.vtBuffer).not.toContain(ghHalf2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('redacts secrets split across 3+ chunks when vertical cursor move and secret completion arrive in separate chunks (H3)', async () => {
    const ghPrefix = `${'ghp'}_`;
    const tailPartA = '1234567890abcdef';
    const tailPartB = '1234567890abcdef1234';
    const fullTail = `${tailPartA}${tailPartB}`;

    // 1. Exact 3-chunk split: prefix+newline, then vertical move alone, then secret completion alone
    const state3: { buffer: string; rawTail: string; totalChars: number; hasRedactedVtEdit?: boolean | undefined } = {
      buffer: '',
      rawTail: '',
      totalChars: 0,
    };
    const c1 = applyStreamingChunkRedaction(state3, `${ghPrefix}\n`, 64 * 1024);
    const c2 = applyStreamingChunkRedaction(state3, '\x1b[1A\x1b[5G', 64 * 1024);
    const c3 = applyStreamingChunkRedaction(state3, `${fullTail}\n`, 64 * 1024);
    const c4 = flushStreamingChunkRedaction(state3, 64 * 1024);
    expect(c2).toBe('');
    expect(c3).toContain('[REDACTED');
    expect(c3 + c4).not.toContain(fullTail);
    expect(state3.buffer).not.toContain(fullTail);
    expect(state3.hasRedactedVtEdit).toBe(true);
    expect(c1 + c2 + c3 + c4).not.toContain(`${ghPrefix}${fullTail}`);

    // 2. 4-chunk split: secret completion itself split across two chunks after vertical move
    const state4 = { buffer: '', rawTail: '', totalChars: 0 };
    applyStreamingChunkRedaction(state4, `${ghPrefix}\n`, 64 * 1024);
    applyStreamingChunkRedaction(state4, '\x1b[1A\x1b[5G', 64 * 1024);
    const p3 = applyStreamingChunkRedaction(state4, tailPartA, 64 * 1024);
    const p4 = applyStreamingChunkRedaction(state4, `${tailPartB}\n`, 64 * 1024);
    const p5 = flushStreamingChunkRedaction(state4, 64 * 1024);
    expect(p3).not.toContain(tailPartA);
    expect(p4).toContain('[REDACTED');
    expect(p3 + p4 + p5).not.toContain(tailPartA);
    expect(p3 + p4 + p5).not.toContain(tailPartB);
    expect(state4.buffer).not.toContain(tailPartB);

    // 3. Custom extraSecrets vault value assembled via 3-chunk vertical cursor move
    const vaultPart1 = 'vault-prefix-';
    const vaultPart2 = 'secret-suffix-9876';
    const vaultSecret = `${vaultPart1}${vaultPart2}`;
    const vaultState = { buffer: '', rawTail: '', totalChars: 0 };
    applyStreamingChunkRedaction(vaultState, `${vaultPart1}\n`, 64 * 1024, [vaultSecret]);
    applyStreamingChunkRedaction(vaultState, '\x1b[1A\x1b[14G', 64 * 1024, [vaultSecret]);
    const v3 = applyStreamingChunkRedaction(vaultState, `${vaultPart2}\n`, 64 * 1024, [vaultSecret]);
    const v4 = flushStreamingChunkRedaction(vaultState, 64 * 1024, [vaultSecret]);
    expect(v3).toContain('[REDACTED');
    expect(v3 + v4).not.toContain(vaultPart2);
    expect(vaultState.buffer).not.toContain(vaultPart2);

    // 4. Benign vertical edit returns to fresh bottom line and streams subsequent normal lines cleanly
    const benignState = { buffer: '', rawTail: '', totalChars: 0 };
    applyStreamingChunkRedaction(benignState, 'hello\n', 64 * 1024);
    applyStreamingChunkRedaction(benignState, '\x1b[1A\x1b[6G', 64 * 1024);
    applyStreamingChunkRedaction(benignState, ' world\n', 64 * 1024);
    const afterBenign = applyStreamingChunkRedaction(benignState, 'normal-next-line\n', 64 * 1024);
    expect(afterBenign).toContain('normal-next-line');

    // 5. Live PtyManager check: readBufferSnapshot (buffer + vtBuffer) never leaks 3-chunk vertical secret
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });
    const liveChunks: string[] = [];
    const mgr = new PtyManager(
      (ev) => {
        if (ev.type === 'pty.output') liveChunks.push(ev.chunk);
        if (ev.type === 'pty.exited') resolveExited();
      },
      () => [vaultSecret],
    );
    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-h3-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
      mgr.write(
        info.ptyId,
        `printf '${ghPrefix}\\n'; printf '\\033[1A\\033[5G'; printf '${fullTail}\\n'; printf '${vaultPart1}\\n'; printf '\\033[1A\\033[14G'; printf '${vaultPart2}\\n'\nexit 0\n`,
      );
      await exited;
      const allLive = liveChunks.join('');
      const snap = mgr.readBufferSnapshot(info.ptyId);
      expect(allLive).not.toContain(fullTail);
      expect(allLive).not.toContain(vaultPart2);
      expect(snap.buffer).not.toContain(fullTail);
      expect(snap.buffer).not.toContain(vaultPart2);
      expect(snap.vtBuffer).not.toContain(fullTail);
      expect(snap.vtBuffer).not.toContain(vaultPart2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('POSIX/BSD session orphan resolution ignores ownSess initial capture and falls back to live ps row (M2)', () => {
    // 1. Initial spawn capture rejects ownSess, '0', and missing ownSess
    expect(resolveIsolatedPosixLeaderSessionId('S_OWN', 'S_OWN')).toBeUndefined();
    expect(resolveIsolatedPosixLeaderSessionId('0', 'S_OWN')).toBeUndefined();
    expect(resolveIsolatedPosixLeaderSessionId('S_CHILD', undefined)).toBeUndefined();
    expect(resolveIsolatedPosixLeaderSessionId('S_CHILD', 'S_OWN')).toBe('S_CHILD');

    const rows = [
      { pid: 100, ppid: 1, pgid: 100, sess: 'S_OWN' }, // GoodVibes host process
      { pid: 101, ppid: 100, pgid: 101, sess: 'S_OWN' }, // Unrelated sibling in host session
      { pid: 200, ppid: 100, pgid: 200, sess: 'S_CHILD' }, // PTY root after setsid() executed
      { pid: 201, ppid: 1, pgid: 250, sess: 'S_CHILD' }, // Reparented background orphan in child session
      { pid: 202, ppid: 201, pgid: 250, sess: 'S_CHILD' }, // Grandchild of orphan
    ];

    // 2. When initial leaderSessionId mistakenly captured ownSess, fall back to live ps row (S_CHILD)
    const fromOwnSess = selectBsdSessionOrphansFromRows(rows, 200, 100, 'S_OWN').map((p) => p.pid);
    expect(fromOwnSess).toContain(201);
    expect(fromOwnSess).toContain(202);
    expect(fromOwnSess).not.toContain(100);
    expect(fromOwnSess).not.toContain(101);
    expect(fromOwnSess).not.toContain(200);

    // 3. When initial leaderSessionId is undefined (deferred), resolve from live ps row (S_CHILD)
    const fromUndefined = selectBsdSessionOrphansFromRows(rows, 200, 100, undefined).map((p) => p.pid);
    expect(fromUndefined).toContain(201);
    expect(fromUndefined).toContain(202);
    expect(fromUndefined).not.toContain(101);

    // 4. When child never isolated its session (live ps row also reports S_OWN), never touch host siblings
    const unisolatedRows = [
      { pid: 100, ppid: 1, pgid: 100, sess: 'S_OWN' },
      { pid: 101, ppid: 100, pgid: 101, sess: 'S_OWN' },
      { pid: 200, ppid: 100, pgid: 200, sess: 'S_OWN' },
    ];
    const unisolated = selectBsdSessionOrphansFromRows(unisolatedRows, 200, 100, 'S_OWN').map((p) => p.pid);
    expect(unisolated).toEqual([]);
  });

  test('buffers split 7-bit CSI and charset sequences across chunks so vtScreen redacts cross-row secrets and EOF drops truncated tails', () => {
    const tokenHead = ['ghp', '_1234567890abcdef'].join('');
    const tokenTail = ['12345', '67890', 'abcdef', '1234'].join('');
    const state = { buffer: '', rawTail: '', totalChars: 0 };

    // Split `\x1b[1A` right after `\x1b[1` across chunk 1 -> chunk 2, and split `\x1b[21G` across chunk 2 -> chunk 3
    const out1 = applyStreamingChunkRedaction(state, `${tokenHead}\n\x1b[1`, 64 * 1024);
    const out2 = applyStreamingChunkRedaction(state, `A\x1b[21`, 64 * 1024);
    const out3 = applyStreamingChunkRedaction(state, `G${tokenTail}\n`, 64 * 1024);
    const outFlush = flushStreamingChunkRedaction(state, 64 * 1024);
    const combined = `${out1}${out2}${out3}${outFlush}`;

    expect(combined).not.toContain(tokenTail);
    expect(state.buffer).not.toContain(tokenTail);
    expect(state.buffer).not.toContain(`${tokenHead}${tokenTail}`);

    // Split 3-byte charset escape (`\x1b(` + `B`) and truncated CSI at EOF (`\x1b[38;5`)
    const charsetState = { buffer: '', rawTail: '', totalChars: 0 };
    const c1 = applyStreamingChunkRedaction(charsetState, 'hello\x1b(', 64 * 1024);
    const c2 = applyStreamingChunkRedaction(charsetState, 'B world\x1b[38;5', 64 * 1024);
    const cFlush = flushStreamingChunkRedaction(charsetState, 64 * 1024);
    const cleanText = sanitizeTerminalOutput(`${c1}${c2}${cFlush}`);
    expect(cleanText).toBe('hello world');
    expect(charsetState.buffer).not.toContain('38;5');
  });

  test('sanitizeTerminalOutput handles 8-bit C1 CSI sequences without leaking parameter/final bytes', () => {
    expect(sanitizeTerminalOutput('\x9b31mhello\x9b0m')).toBe('hello');
    expect(sanitizeTerminalOutput('abc\x9b1DX')).toBe('abX');
    expect(sanitizeTerminalOutput('row0\nrow1\x9b1A\x9b1GTOP!')).toBe('TOP!\nrow1');
    expect(sanitizeTerminalOutput('abc\x9b1')).toBe('abc');
  });

  test('preserves UTF-16 surrogate pairs across ring-buffer truncation and 16 KiB emitted chunk boundaries', async () => {
    // 1. Ring-buffer tail slicing never leaves an orphaned low surrogate at index 0
    const state = { buffer: '', rawTail: '', totalChars: 0 };
    // 9 ASCII chars + '😀' (2 UTF-16 units) + 8 ASCII chars = 19 chars; truncating to 9 chars would land on the low surrogate
    applyStreamingChunkRedaction(state, 'aaaaaaaaa😀bbbbbbbb', 9);
    flushStreamingChunkRedaction(state, 9);
    const firstCode = state.buffer.charCodeAt(0);
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true);
    expect(state.buffer).toBe('bbbbbbbb');

    // 2. emitBoundedChunks across 16 KiB boundary never splits a surrogate pair across two pty.output events
    const emittedChunks: string[] = [];
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });
    const mgr = new PtyManager((ev) => {
      if (ev.type === 'pty.output') emittedChunks.push(ev.chunk);
      if (ev.type === 'pty.exited') resolveExited();
    });
    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-utf16-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
      // Place a 4-byte UTF-8 emoji (2 UTF-16 units) right across the 16384 code-unit boundary (16383 'a's + emoji + 'z')
      const scriptPath = join(cwd, 'emit.js');
      writeFileSync(scriptPath, `process.stdout.write('a'.repeat(16383) + '😀' + 'z'.repeat(100) + '\\n');\n`, 'utf8');
      mgr.write(info.ptyId, `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}\nexit 0\n`);
      await exited;
      expect(emittedChunks.length).toBeGreaterThanOrEqual(2);
      for (const chunk of emittedChunks) {
        if (chunk.length === 0) continue;
        const head = chunk.charCodeAt(0);
        const tail = chunk.charCodeAt(chunk.length - 1);
        expect(head < 0xdc00 || head > 0xdfff).toBe(true);
        expect(tail < 0xd800 || tail > 0xdbff).toBe(true);
      }
      expect(emittedChunks.join('')).toContain('😀');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('wrapPipeFallbackWithSetsid passes -w to Linux setsid so parent waits for child exit', () => {
    if (process.platform !== 'linux') return;
    const setsidBin = Bun.which('setsid');
    if (!setsidBin) return;
    const wrapped = wrapPipeFallbackWithSetsid(['/bin/sh', '-c', 'echo hi'], false);
    expect(wrapped.isolatedSession).toBe(true);
    expect(wrapped.argv).toEqual([setsidBin, '-w', '--', '/bin/sh', '-c', 'echo hi']);

    const bwrapBypass = wrapPipeFallbackWithSetsid(['/bin/sh'], true);
    expect(bwrapBypass.isolatedSession).toBe(false);
    expect(bwrapBypass.argv).toEqual(['/bin/sh']);
  });
});
