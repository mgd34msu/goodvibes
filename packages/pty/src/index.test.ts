import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { PtyManager } from './index.ts';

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
});
