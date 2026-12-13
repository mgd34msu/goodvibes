import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  SleepEdgeCoordinator,
  createPowerModule,
  type PowerPlatformSeam,
  type PowerSleepEdgeHooks,
  type PowerTimerApi,
} from './index.ts';

function createManualTimers(): {
  readonly timers: PowerTimerApi;
  readonly activeIds: Set<number>;
  readonly getSetCount: () => number;
  readonly getClearCount: () => number;
} {
  let nextId = 1;
  let setCount = 0;
  let clearCount = 0;
  const activeIds = new Set<number>();

  const setTimer = ((_cb: (...args: readonly unknown[]) => void, _ms?: number) => {
    const id = nextId++;
    setCount += 1;
    activeIds.add(id);
    const handle = {
      id,
      unref() {
        return handle;
      },
    };
    return handle as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const clearTimer = ((handle?: ReturnType<typeof setTimeout>) => {
    if (!handle || typeof handle !== 'object') return;
    const id = (handle as unknown as { readonly id?: number }).id;
    if (typeof id === 'number' && activeIds.delete(id)) {
      clearCount += 1;
    }
  }) as unknown as typeof clearTimeout;

  return {
    timers: { setTimeout: setTimer, clearTimeout: clearTimer },
    activeIds,
    getSetCount: () => setCount,
    getClearCount: () => clearCount,
  };
}

describe('mod-power R14 P1 regressions', () => {
  test('[P1-1a] createPowerModule().dispose() disposes activeManager, clears activeManager, and releases OS inhibitors & timers even when unsubSleepEdge() throws', async () => {
    const timerHarness = createManualTimers();
    let workReleases = 0;
    let keepAwakeReleases = 0;
    let watcherStops = 0;
    let exitHookUninstalls = 0;
    let unsubSleepCalls = 0;
    let managerDisposeFinishedBeforeReject = false;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        const isWork = options.who === 'GoodVibes work';
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            if (isWork) workReleases += 1;
            else keepAwakeReleases += 1;
          },
        };
      },
      onPrepareForSleep: () => () => {
        watcherStops += 1;
      },
    };

    class ThrowingSleepUnsubManager extends PowerManager {
      override onSleepEdge(hooks: PowerSleepEdgeHooks): () => void {
        const realUnsub = super.onSleepEdge(hooks);
        return () => {
          unsubSleepCalls += 1;
          realUnsub();
          throw new Error('unsubSleepEdge exploded');
        };
      }

      override async dispose(): Promise<void> {
        await super.dispose();
        managerDisposeFinishedBeforeReject = true;
      }
    }

    const mgr = new ThrowingSleepUnsubManager({
      seam,
      enableClockJump: true,
      timers: timerHarness.timers,
      registerProcessExitHooks: () => () => {
        exitHookUninstalls += 1;
      },
    });

    const readyCalls: Array<PowerManager | null> = [];
    const mod = createPowerModule(
      mgr,
      (readyMgr) => {
        readyCalls.push(readyMgr);
      },
      {
        onBeforeSleep: () => undefined,
        onWake: () => undefined,
      },
    );

    let statusHandler: ((input?: unknown) => Promise<unknown>) | null = null;
    const fakeCtx = {
      registerRpc: (def: { method: string; handler: (input?: unknown) => Promise<unknown> }) => {
        if (def.method === 'power.status') {
          statusHandler = def.handler;
        }
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await mod.setup(fakeCtx);
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'active turn' });
    await mgr.acquireKeepAwake({ reason: 'remote session', ttlMs: 60_000 });

    // Non-vacuous proof that resources and timers are live before dispose():
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().keepAwake.held).toBe(true);
    expect(timerHarness.activeIds.size).toBeGreaterThanOrEqual(3);
    expect(readyCalls).toEqual([mgr]);

    await expect(Promise.resolve(mod.dispose?.())).rejects.toThrow('unsubSleepEdge exploded');

    // Teardown MUST have completed BEFORE dispose() rejected:
    expect(managerDisposeFinishedBeforeReject).toBe(true);
    expect(unsubSleepCalls).toBe(1);
    expect(readyCalls).toEqual([mgr, null]);
    expect(workReleases).toBe(1);
    expect(keepAwakeReleases).toBe(1);
    expect(watcherStops).toBe(1);
    expect(exitHookUninstalls).toBe(1);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(mgr.status().active).toBe(false);
    expect(mgr.status().sleepEdge.watching).toBe(false);

    // activeManager MUST be cleared so registered RPC handlers reject cleanly:
    expect(statusHandler).not.toBeNull();
    await expect(statusHandler!()).rejects.toThrow('mod-power is not active');

    // Subsequent dispose() is idempotent and does not re-call the throwing unsub or double-release:
    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(unsubSleepCalls).toBe(1);
    expect(workReleases).toBe(1);
    expect(keepAwakeReleases).toBe(1);
  });

  test('[P1-1b] createPowerModule().dispose() disposes activeManager, clears activeManager, and releases OS inhibitors & timers even when onManagerReady(null) throws', async () => {
    const timerHarness = createManualTimers();
    let workReleases = 0;
    let keepAwakeReleases = 0;
    let watcherStops = 0;
    let exitHookUninstalls = 0;
    let configUnsubCount = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        const isWork = options.who === 'GoodVibes work';
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            if (isWork) workReleases += 1;
            else keepAwakeReleases += 1;
          },
        };
      },
      onPrepareForSleep: () => () => {
        watcherStops += 1;
      },
    };

    let capturedMgr: PowerManager | null = null;
    let nullReadyCalls = 0;

    const mod = createPowerModule(
      undefined,
      (readyMgr) => {
        if (readyMgr === null) {
          nullReadyCalls += 1;
          throw new Error('onManagerReady(null) exploded');
        }
        capturedMgr = readyMgr;
      },
      {
        managerOptions: {
          seam,
          enableClockJump: true,
          timers: timerHarness.timers,
          registerProcessExitHooks: () => () => {
            exitHookUninstalls += 1;
          },
          subscribeConfig: () => () => {
            configUnsubCount += 1;
          },
        },
        onBeforeSleep: () => undefined,
        onWake: () => undefined,
      },
    );

    let statusHandler: ((input?: unknown) => Promise<unknown>) | null = null;
    const fakeCtx = {
      registerRpc: (def: { method: string; handler: (input?: unknown) => Promise<unknown> }) => {
        if (def.method === 'power.status') {
          statusHandler = def.handler;
        }
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await mod.setup(fakeCtx);
    expect(capturedMgr).not.toBeNull();
    const mgr = capturedMgr!;

    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'build task' });
    await mgr.acquireKeepAwake({ reason: 'manual hold', ttlMs: 60_000 });
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().keepAwake.held).toBe(true);
    expect(timerHarness.activeIds.size).toBeGreaterThanOrEqual(3);

    await expect(Promise.resolve(mod.dispose?.())).rejects.toThrow('onManagerReady(null) exploded');

    expect(nullReadyCalls).toBe(1);
    expect(workReleases).toBe(1);
    expect(keepAwakeReleases).toBe(1);
    expect(watcherStops).toBe(1);
    expect(exitHookUninstalls).toBe(1);
    expect(configUnsubCount).toBeGreaterThan(0);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(mgr.status().active).toBe(false);
    expect(mgr.status().sleepEdge.watching).toBe(false);
    expect(mgr.listKeepAwakeLeases()).toEqual([]);

    expect(statusHandler).not.toBeNull();
    await expect(statusHandler!()).rejects.toThrow('mod-power is not active');
  });

  test('[P1-2a] SleepEdgeCoordinator.stop() still stops clockDetector and clears watcher state when OS unsubscribe and onStatusChange throw', () => {
    const timerHarness = createManualTimers();
    let osUnsubCalls = 0;
    let statusChangeCalls = 0;

    const coord = new SleepEdgeCoordinator({
      seam: {
        onPrepareForSleep: () => () => {
          osUnsubCalls += 1;
          throw new Error('os watcher unsubscribe exploded');
        },
      },
      enableClockJump: true,
      timers: timerHarness.timers,
      onStatusChange: () => {
        statusChangeCalls += 1;
        if (statusChangeCalls > 1) {
          throw new Error('onStatusChange exploded on stop');
        }
      },
    });

    coord.start();
    expect(coord.getStatus().watching).toBe(true);
    expect(coord.getStatus().osWatcherActive).toBe(true);
    expect(coord.getStatus().clockJumpActive).toBe(true);
    expect(timerHarness.activeIds.size).toBe(1);

    // stop() must not throw and must unconditionally tear down clockDetector + clear state:
    expect(() => coord.stop()).not.toThrow();

    expect(osUnsubCalls).toBe(1);
    expect(statusChangeCalls).toBe(2);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(coord.getStatus().watching).toBe(false);
    expect(coord.getStatus().osWatcherActive).toBe(false);
    expect(coord.getStatus().clockJumpActive).toBe(false);

    // Repeated stop() is a safe no-op:
    expect(() => coord.stop()).not.toThrow();
    expect(osUnsubCalls).toBe(1);
    expect(statusChangeCalls).toBe(2);
  });

  test('[P1-2b] PowerManager.stop() still stops clockDetector, clears workCapTimer, disposes leaseStore, and releases workHandle + keepAwakeHandle even when exit hooks, OS watcher unsub, config unsubs, onStateChanged, and sync handle.release() throw', async () => {
    const timerHarness = createManualTimers();
    let workReleaseCalls = 0;
    let keepAwakeReleaseCalls = 0;
    let exitHookCalls = 0;
    let osUnsubCalls = 0;
    let configUnsubCalls = 0;
    let stateChangesDuringStop = false;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        const isWork = options.who === 'GoodVibes work';
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: () => {
            if (isWork) {
              workReleaseCalls += 1;
              // Synchronous throw in workHandle.release() must NOT block keepAwakeHandle.release():
              throw new Error('sync work release failed');
            }
            keepAwakeReleaseCalls += 1;
            return Promise.resolve();
          },
        };
      },
      onPrepareForSleep: () => () => {
        osUnsubCalls += 1;
        throw new Error('seam.onPrepareForSleep unsub failed');
      },
    };

    const mgr = new PowerManager({
      seam,
      enableClockJump: true,
      timers: timerHarness.timers,
      registerProcessExitHooks: () => () => {
        exitHookCalls += 1;
        throw new Error('unregisterExitHooks failed');
      },
      subscribeConfig: () => () => {
        configUnsubCalls += 1;
        throw new Error('config unsubscribe failed');
      },
      onStateChanged: () => {
        if (stateChangesDuringStop) {
          throw new Error('onStateChanged failed during stop');
        }
      },
    });

    await mgr.start();
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'long run' });
    await mgr.acquireKeepAwake({ leaseId: 'lease-1', reason: 'stay awake', ttlMs: 120_000 });

    // Non-vacuous proof that all resources and all 3 timers (clockDetector, workCapTimer, leaseStore) are active:
    const before = mgr.status();
    expect(before.active).toBe(true);
    expect(before.work.held).toBe(true);
    expect(before.keepAwake.held).toBe(true);
    expect(before.sleepEdge.watching).toBe(true);
    expect(before.sleepEdge.osWatcherActive).toBe(true);
    expect(before.sleepEdge.clockJumpActive).toBe(true);
    expect(mgr.listKeepAwakeLeases()).toHaveLength(1);
    expect(timerHarness.activeIds.size).toBe(3);

    stateChangesDuringStop = true;

    // Concurrent stop() calls must both resolve cleanly (never caching a rejected stopPromise):
    const [r1, r2] = await Promise.all([mgr.stop(), mgr.stop()]);
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();

    // Every single teardown step MUST have executed despite all throws:
    expect(exitHookCalls).toBe(1);
    expect(osUnsubCalls).toBe(1);
    expect(configUnsubCalls).toBeGreaterThan(0);
    expect(workReleaseCalls).toBe(1);
    expect(keepAwakeReleaseCalls).toBe(1);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(mgr.listKeepAwakeLeases()).toEqual([]);

    const after = mgr.status();
    expect(after.active).toBe(false);
    expect(after.work.held).toBe(false);
    expect(after.keepAwake.held).toBe(false);
    expect(after.workSignals.totalActive).toBe(0);
    expect(after.sleepEdge.watching).toBe(false);
    expect(after.sleepEdge.osWatcherActive).toBe(false);
    expect(after.sleepEdge.clockJumpActive).toBe(false);

    // Subsequent stop() / dispose() resolves cleanly without re-running throwing hooks:
    await expect(mgr.dispose()).resolves.toBeUndefined();
    expect(exitHookCalls).toBe(1);
    expect(osUnsubCalls).toBe(1);
    expect(workReleaseCalls).toBe(1);
    expect(keepAwakeReleaseCalls).toBe(1);
  });
});
