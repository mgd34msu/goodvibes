import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  createPowerModule,
  watchSleepEdge,
  type PowerChildHandle,
  type PowerPlatformSeam,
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

function createFakeWatcherChild(): {
  readonly child: PowerChildHandle;
  readonly getKillSignals: () => readonly (number | NodeJS.Signals | undefined)[];
} {
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });
  let exitedDone = false;
  const killSignals: Array<number | NodeJS.Signals | undefined> = [];

  const child: PowerChildHandle = {
    pid: 424242,
    exited,
    kill(signal) {
      killSignals.push(signal);
      if (!exitedDone) {
        exitedDone = true;
        resolveExited(0);
      }
    },
  };

  return {
    child,
    getKillSignals: () => killSignals,
  };
}

function snapshotProcessExitCounts(): Readonly<Record<'exit' | 'SIGINT' | 'SIGTERM' | 'SIGHUP', number>> {
  return {
    exit: process.listeners('exit').length,
    SIGINT: process.listeners('SIGINT').length,
    SIGTERM: process.listeners('SIGTERM').length,
    SIGHUP: process.listeners('SIGHUP').length,
  };
}

describe('mod-power R11 [P1-1] mid-start() throw rollback & setup() dispose', () => {
  test('createPowerModule().setup() rolls back config subscriptions, sleep-edge watcher child, clock-jump timer, OS inhibitor, and process exit hooks when subscribeConfig throws', async () => {
    const timerHarness = createManualTimers();
    const watcherHarness = createFakeWatcherChild();

    let inhibitCalls = 0;
    let releaseCalls = 0;
    let watcherSpawned = 0;
    let watcherStopCalled = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        inhibitCalls += 1;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            releaseCalls += 1;
          },
        };
      },
      onPrepareForSleep: (_cb, onWatcherOff) => {
        const stopWatch = watchSleepEdge({
          label: 'dbus-monitor',
          spawnWatcher: () => {
            watcherSpawned += 1;
            return watcherHarness.child;
          },
          createLineHandler: () => () => undefined,
          onWatcherOff,
          timers: timerHarness.timers,
        });
        return () => {
          watcherStopCalled += 1;
          stopWatch();
        };
      },
    };

    const subscribedKeys: string[] = [];
    const unsubscribedKeys: string[] = [];
    const baselineListeners = snapshotProcessExitCounts();
    let listenersDuringStart: Readonly<Record<'exit' | 'SIGINT' | 'SIGTERM' | 'SIGHUP', number>> | null = null;

    const readyCalls: Array<PowerManager | null> = [];
    const registeredMethods: string[] = [];

    const mod = createPowerModule(
      undefined,
      (mgr) => {
        readyCalls.push(mgr);
      },
      {
        managerOptions: {
          seam,
          enableClockJump: true,
          timers: timerHarness.timers,
          readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
          subscribeConfig: (key) => {
            if (key === 'power.mode') {
              listenersDuringStart = snapshotProcessExitCounts();
              throw new Error('bus failed');
            }
            subscribedKeys.push(key);
            return () => {
              unsubscribedKeys.push(key);
            };
          },
        },
      },
    );

    const fakeCtx = {
      registerRpc: (def: { method: string }) => {
        registeredMethods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await expect(mod.setup(fakeCtx)).rejects.toThrow('bus failed');

    // Non-vacuous proof that resources were actually acquired before the throw:
    // (subscribeConfig runs synchronously BEFORE OS inhibition per MJ-PW-1, so inhibitCalls is 0)
    expect(subscribedKeys).toEqual(['power.keepAwake']);
    expect(inhibitCalls).toBe(0);
    expect(watcherSpawned).toBe(1);
    expect(timerHarness.getSetCount()).toBeGreaterThanOrEqual(1);
    expect(listenersDuringStart).not.toBeNull();
    expect(listenersDuringStart!.exit).toBe(baselineListeners.exit + 1);
    expect(listenersDuringStart!.SIGINT).toBe(baselineListeners.SIGINT + 1);
    expect(listenersDuringStart!.SIGTERM).toBe(baselineListeners.SIGTERM + 1);
    expect(listenersDuringStart!.SIGHUP).toBe(baselineListeners.SIGHUP + 1);

    // Every single resource must have been rolled back cleanly:
    expect(unsubscribedKeys).toEqual(['power.keepAwake']);
    expect(watcherStopCalled).toBe(1);
    expect(watcherHarness.getKillSignals().length).toBeGreaterThanOrEqual(1);
    expect(timerHarness.getClearCount()).toBeGreaterThanOrEqual(1);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(releaseCalls).toBe(0);
    expect(snapshotProcessExitCounts()).toEqual(baselineListeners);
    expect(readyCalls).toEqual([]);
    expect(registeredMethods).toEqual([]);

    // Subsequent mod.dispose() succeeds cleanly without error or double-release:
    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(releaseCalls).toBe(0);
  });

  test('PowerManager.start() rolls back work + keepAwake handles, work-cap timer, and started flag on throw and supports clean retry', async () => {
    const timerHarness = createManualTimers();
    let inhibitCalls = 0;
    let releaseCalls = 0;
    let watcherStarts = 0;
    let watcherStops = 0;
    let exitHookInstalls = 0;
    let exitHookUninstalls = 0;
    let shouldFailSubscribe = true;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        inhibitCalls += 1;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            releaseCalls += 1;
          },
        };
      },
      onPrepareForSleep: () => {
        watcherStarts += 1;
        return () => {
          watcherStops += 1;
        };
      },
    };

    const unsubscribedKeys: string[] = [];

    const mgr = new PowerManager({
      seam,
      enableClockJump: true,
      timers: timerHarness.timers,
      registerProcessExitHooks: () => {
        exitHookInstalls += 1;
        return () => {
          exitHookUninstalls += 1;
        };
      },
      readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
      subscribeConfig: (key) => {
        if (shouldFailSubscribe && key === 'power.mode') {
          throw new Error('bus failed');
        }
        return () => {
          unsubscribedKeys.push(key);
        };
      },
    });

    // Seed an active work hold prior to start() so workHandle (+ workCapTimer) is acquired
    // before subscribeConfig throws (keepAwake inhibition is deferred until after subscribeConfig per MJ-PW-1)
    mgr.holdWork('turn-1', 'active agent turn');

    await expect(mgr.start()).rejects.toThrow('bus failed');

    expect(inhibitCalls).toBe(1);
    expect(releaseCalls).toBe(1);
    expect(watcherStarts).toBe(1);
    expect(watcherStops).toBe(1);
    expect(exitHookInstalls).toBe(1);
    expect(exitHookUninstalls).toBe(1);
    expect(unsubscribedKeys).toEqual(['power.keepAwake']);
    expect(timerHarness.activeIds.size).toBe(0);

    const statusAfterFail = mgr.status();
    expect(statusAfterFail.work.held).toBe(false);
    expect(statusAfterFail.keepAwake.enabled).toBe(false);
    expect(statusAfterFail.keepAwake.held).toBe(false);
    expect(statusAfterFail.sleepEdge.watching).toBe(false);
    expect(statusAfterFail.sleepEdge.osWatcherActive).toBe(false);
    expect(statusAfterFail.sleepEdge.clockJumpActive).toBe(false);

    // Because `started` was reset to false (not stuck half-started), retrying start() succeeds cleanly:
    shouldFailSubscribe = false;
    await mgr.start();

    expect(watcherStarts).toBe(2);
    expect(exitHookInstalls).toBe(2);
    const statusAfterRetry = mgr.status();
    expect(statusAfterRetry.work.held).toBe(true);
    expect(statusAfterRetry.keepAwake.enabled).toBe(true);
    expect(statusAfterRetry.keepAwake.held).toBe(true);
    expect(statusAfterRetry.sleepEdge.watching).toBe(true);

    await mgr.dispose();
    expect(releaseCalls).toBe(3);
    expect(watcherStops).toBe(2);
    expect(exitHookUninstalls).toBe(2);
    expect(timerHarness.activeIds.size).toBe(0);
  });

  test('createPowerModule().setup() disposes manager when mgr.start() rejects before clearing activeManager', async () => {
    let disposeCalls = 0;

    class FailingStartPowerManager extends PowerManager {
      override async start(): Promise<void> {
        throw new Error('custom start boom');
      }
      override async dispose(): Promise<void> {
        disposeCalls += 1;
        await super.dispose();
      }
    }

    const provided = new FailingStartPowerManager({ enableClockJump: false });
    const mod = createPowerModule(provided);
    const fakeCtx = {
      registerRpc: () => undefined,
    } as unknown as Parameters<typeof mod.setup>[0];

    await expect(mod.setup(fakeCtx)).rejects.toThrow('custom start boom');
    expect(disposeCalls).toBe(1);

    // Subsequent mod.dispose() is a clean no-op
    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(disposeCalls).toBe(1);
  });
});
