import { describe, expect, test } from 'bun:test';
import { ClaudeAuthFlowManager } from './index.ts';

describe('Claude Code sign-in and the end of GoodVibes', () => {
  test('ClaudeAuthFlowManager.dispose() racing with startLogin() never spawns a leaked auth subprocess', async () => {
    let spawnCount = 0;
    let releaseFirstExit!: (code: number) => void;
    let firstKillCalled!: () => void;
    const waitFirstKill = new Promise<void>((r) => {
      firstKillCalled = r;
    });

    const manager = new ClaudeAuthFlowManager({
      binaryPath: '/usr/bin/claude',
      spawnImpl: () => {
        spawnCount += 1;
        const exited = new Promise<number>((r) => {
          if (spawnCount === 1) releaseFirstExit = r;
          else r(0);
        });
        return {
          stdin: { write: () => {} },
          stdout: new ReadableStream<Uint8Array>({ start() {} }),
          stderr: new ReadableStream<Uint8Array>({ start() {} }),
          exited,
          kill: () => {
            if (spawnCount === 1) firstKillCalled();
          },
        };
      },
    });

    // Flow 1 starts cleanly
    const flow1 = await manager.startLogin({ profileId: 'p1', remote: true });
    expect(spawnCount).toBe(1);

    // Second startLogin for same profile waits inside withProfileLock on cancel(flow1)
    const racingStart = manager.startLogin({ profileId: 'p1', remote: true });
    await waitFirstKill;

    // Trigger dispose() while flow1 teardown is still pending
    const disposePromise = manager.dispose();
    releaseFirstExit(0);

    await expect(racingStart).rejects.toThrow(/disposed/i);
    await disposePromise;

    // Must never have spawned a second auth subprocess after dispose
    expect(spawnCount).toBe(1);
    await expect(manager.startLogin({ profileId: 'p1', remote: true })).rejects.toThrow(/disposed/i);
    await expect(manager.submitCode(flow1.flowId, '123456')).rejects.toThrow(/disposed/i);
  });
});
