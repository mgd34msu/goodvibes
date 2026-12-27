import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PtyManager,
  sanitizeTerminalOutput,
  selectBsdSessionOrphansFromRows,
  stripDangerousTerminalEscapesStreaming,
} from './index.ts';
import { wrapPipeFallbackWithSetsid } from './posix-orphans.ts';
import { lastChars } from '@goodvibes/contracts';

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

      expect(() => mgr.create({ cwd: fakeDir, shell: '/usr/bin/python3' })).toThrow('opened with "python3"');
      expect(() => mgr.create({ cwd: fakeDir, shell: './sh' })).toThrow('whole path');
      expect(() => mgr.create({ cwd: fakeDir, shell: '/tmp/nonexistent-dir-999/sh' })).toThrow('no shell');
      expect(() => mgr.create({ cwd: fakeDir, shell: untrustedSh })).toThrow('/etc/shells');
      expect(() => mgr.create({ cwd: '/', shell: '/bin/sh' })).toThrow(/system root/i);
      expect(() => mgr.create({ cwd: '/etc', shell: '/bin/sh' })).toThrow(/system root/i);
      expect(() => mgr.create({ cwd: '/etc/ssl', shell: '/bin/sh' })).toThrow(/system root/i);
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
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
    const strip = (...chunks: string[]): string[] => {
      const state = {};
      return chunks.map((chunk) => stripDangerousTerminalEscapesStreaming(state, chunk));
    };

    // Exact Finding #5 repro: trailing `\x1b` in chunk 1 + `]52;c;c2VjcmV0\x07world` in chunk 2
    expect(strip('hello\x1b', ']52;c;c2VjcmV0\x07world')).toEqual(['hello', 'world']);

    // Multi-chunk unclosed OSC + split ST (`\x1b` at end of chunk 2 + `\\` at start of chunk 3)
    expect(strip('A\x1b]52;c;', 'c2VjcmV0\x1b', '\\B').join('')).toBe('AB');

    // Split benign SGR color code (`\x1b` + `[31mred\x1b[0m`) is preserved intact
    expect(strip('hi\x1b', '[31mred\x1b[0m').join('')).toBe('hi\x1b[31mred\x1b[0m');

    // A CSI and a charset sequence split in the middle go out whole; one cut off at the end is dropped
    expect(strip('top\n\x1b[1', 'A\x1b[21', 'Gx')).toEqual(['top\n', '\x1b[1A', '\x1b[21Gx']);
    expect(sanitizeTerminalOutput(strip('hello\x1b(', 'B world\x1b[38;5').join(''))).toBe('hello world');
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
      expect(mgr.list()).toMatchObject([{ ptyId: pipeInfo.ptyId, number: 1, running: false, exitCode: 0 }]);
      const snap = mgr.readBufferSnapshot(pipeInfo.ptyId);
      expect(snap.buffer).toContain('FINAL_PIPE_LINE');
      expect(snap.totalChars).toBeGreaterThan(0);

      // Somebody with fewer rights can't use up the computer's terminals. The user can have as many as there are.
      const own = { cwd, shell: '/bin/sh', forcePipe: true };
      const withFewerRights = { principalId: 'device:1', allowedWorkspaceRoots: [cwd] };
      try {
        for (let i = 0; i < 4; i += 1) mgr.create(own, withFewerRights);
        expect(() => mgr.create(own, withFewerRights)).toThrow('4 terminals');
        for (let i = 0; i < 20; i += 1) mgr.create(own);
        // Until it is closed, the one that has ended is there too.
        expect(mgr.list().map(({ number }) => number)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
        await mgr.kill(pipeInfo.ptyId);
        expect(mgr.create(own).number).toBe(1);
      } finally {
        await mgr.killAll();
      }
      expect(mgr.list().length).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('readBufferSnapshot vtBuffer preserves CRLF and SGR colors and shows a password as it is while stripping OSC 52', async () => {
    const storedPassword = 'gv-pty-snapshot-secret-918273';
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });

    const mgr = new PtyManager(
      (ev) => {
        if (ev.type === 'pty.exited') resolveExited();
      },
      () => [storedPassword],
    );

    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-vt-'));
    try {
      const info = mgr.create({ cwd, shell: '/bin/sh', forcePipe: true });
      mgr.write(
        info.ptyId,
        `printf '\\033[32mGREEN_OK\\033[0m\\r\\n\\033]52;c;c2VjcmV0X2NsaXA=\\007password=${storedPassword}\\r\\nDONE_VT\\r\\n'\nexit 0\n`,
      );
      await exited;

      const snap = mgr.readBufferSnapshot(info.ptyId);
      // vtBuffer preserves ANSI SGR color sequences and CRLF line breaks for xterm.js hydration
      expect(snap.vtBuffer).toContain('\x1b[32mGREEN_OK\x1b[0m\r\n');
      expect(snap.vtBuffer).toContain('DONE_VT\r\n');
      // vtBuffer strips dangerous OSC 52 clipboard injection
      expect(snap.vtBuffer).not.toContain('\x1b]52');
      expect(snap.vtBuffer).not.toContain('c2VjcmV0X2NsaXA=');
      expect(snap.vtBuffer).toContain(`password=${storedPassword}\r\n`);

      // Plain sanitized buffer strips ANSI SGR escapes as well as OSC 52
      expect(snap.buffer).toContain('GREEN_OK');
      expect(snap.buffer).not.toContain('\x1b');
      expect(snap.buffer).not.toContain('c2VjcmV0X2NsaXA=');
      expect(snap.buffer).toContain(`password=${storedPassword}`);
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
    // Not the user's own terminal, where some of it goes on.
    const withFewerRights = { principalId: 'device:1', allowedWorkspaceRoots: [tmpDir] };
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
      const info1 = mgr1.create({ cwd: tmpDir, shell: '/bin/sh', forcePipe: true }, withFewerRights);
      mgr1.write(info1.ptyId, 'sleep 60 >/dev/null 2>&1 & echo "BG_PID:$!"; exit 0\n', withFewerRights);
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
      const info2 = mgr2.create({ cwd: tmpDir, shell: '/bin/sh', forcePipe: true }, withFewerRights);
      mgr2.write(
        info2.ptyId,
        `trap 'sleep 60 >/dev/null 2>&1 & echo "$!" > "${trapPidFile}"; exit 0' TERM; echo TRAP_READY; sleep 60 >/dev/null 2>&1 & wait\n`,
        withFewerRights,
      );
      await ready;
      await mgr2.kill(info2.ptyId, withFewerRights);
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

  test("when the user closes their terminal, what runs in front ends, and what was started with nohup or disowned goes on", async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gv-pty-hangup-'));
    let text = '';
    let look = (): void => {};
    const manager = new PtyManager((event) => {
      if (event.type !== 'pty.output') return;
      text += event.chunk;
      look();
    });
    const numberOf = (name: string): Promise<number> => new Promise((resolve) => {
      look = () => {
        const found = new RegExp(`${name}=(\\d+);`).exec(text);
        if (found) resolve(Number(found[1]));
      };
      look();
    });
    const started: number[] = [];
    try {
      const { ptyId } = manager.create({ cwd, shell: '/bin/bash' });
      manager.write(ptyId, [
        `nohup sh -c 'echo kept=$$";" >&3; exec sleep 600' 3>&1 >/dev/null 2>&1 &`,
        'sleep 600 & disown; echo disowned=$!";"',
        `sh -c 'trap "echo > ended; exit" HUP; echo front=$$";"; sleep 600'`,
        '',
      ].join('\n'));
      const [kept, disowned, front] = [await numberOf('kept'), await numberOf('disowned'), await numberOf('front')];
      started.push(kept, disowned);
      expect(front).toBeGreaterThan(1);
      await manager.kill(ptyId);
      await manager.killAll();
      expect(existsSync(join(cwd, 'ended'))).toBe(true);
      expect(process.kill(kept, 0)).toBe(true);
      expect(process.kill(disowned, 0)).toBe(true);
    } finally {
      for (const pid of started) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* It has ended. */ }
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('sanitizeTerminalOutput shows what line edits and cursor moves leave on the screen', () => {
    expect(sanitizeTerminalOutput('left\x1b[s \x1b[uright')).toBe('leftright');
    expect(sanitizeTerminalOutput('left\x1b7\nfiller\n\x1b8right')).toBe('leftright\nfiller\n');
    expect(sanitizeTerminalOutput('left\n\x1b[1A\x1b[5Gright\n')).toBe('leftright\n');
    expect(sanitizeTerminalOutput('paXss=1\x1b[5D\x1b[1P')).toBe('pass=1');
    expect(sanitizeTerminalOutput('xxxxtail\x1b[1;1Hhead')).toBe('headtail');
    expect(sanitizeTerminalOutput('headXXXX\x1b[4D\x1b[0Jtail')).toBe('headtail');
  });

  test('what a terminal leaves behind is found by its session, and nothing of the session of GoodVibes', () => {
    const rows = [
      { pid: 100, ppid: 1, pgid: 100, sid: 90 }, // GoodVibes
      { pid: 101, ppid: 100, pgid: 101, sid: 90 }, // another program in its session
      { pid: 200, ppid: 100, pgid: 200, sid: 200 }, // the shell
      { pid: 201, ppid: 1, pgid: 250, sid: 200 }, // its job in the background, given to another parent
      { pid: 202, ppid: 201, pgid: 250, sid: 200 },
    ];
    expect(selectBsdSessionOrphansFromRows(rows, 200, 100).map((p) => p.pid).sort()).toEqual([201, 202]);
    // The shell has ended.
    expect(selectBsdSessionOrphansFromRows(rows.filter(({ pid }) => pid !== 200), 200, 100).map((p) => p.pid).sort()).toEqual([201, 202]);

    // The shell never got a session of its own.
    const unisolatedRows = [
      { pid: 100, ppid: 1, pgid: 100, sid: 90 },
      { pid: 101, ppid: 100, pgid: 101, sid: 90 },
      { pid: 200, ppid: 100, pgid: 200, sid: 90 },
    ];
    expect(selectBsdSessionOrphansFromRows(unisolatedRows, 200, 100)).toEqual([]);
  });

  test('sanitizeTerminalOutput handles 8-bit C1 CSI sequences without leaking parameter/final bytes', () => {
    expect(sanitizeTerminalOutput('\x9b31mhello\x9b0m')).toBe('hello');
    expect(sanitizeTerminalOutput('abc\x9b1DX')).toBe('abX');
    expect(sanitizeTerminalOutput('row0\nrow1\x9b1A\x9b1GTOP!')).toBe('TOP!\nrow1');
    expect(sanitizeTerminalOutput('abc\x9b1')).toBe('abc');
  });

  test('preserves UTF-16 surrogate pairs across ring-buffer truncation and 16 KiB emitted chunk boundaries', async () => {
    // 1. Ring-buffer tail slicing never leaves an orphaned low surrogate at index 0
    // 9 ASCII chars + '😀' (2 UTF-16 units) + 8 ASCII chars = 19 chars; truncating to 9 chars would land on the low surrogate
    expect(lastChars('aaaaaaaaa😀bbbbbbbb', 9)).toBe('bbbbbbbb');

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
