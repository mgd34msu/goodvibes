import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  createPowerModule,
  type PowerInhibitStatus,
  type PowerPlatformSeam,
  type PowerSleepEdgeEvent,
  type PowerTimerApi,
} from './index.ts';

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolveFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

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

describe('mod-power R12 P1 regressions', () => {
  test('[P1-1] throwing seam.inhibit() for work slot degrades to null without skipping keepAwake release or emitState()', async () => {
    let workInhibitAttempts = 0;
    let keepAwakeInhibitAttempts = 0;
    let keepAwakeReleases = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        if (options.who === 'GoodVibes work') {
          workInhibitAttempts += 1;
          throw new Error('D-Bus work inhibitor failed');
        }
        keepAwakeInhibitAttempts += 1;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            keepAwakeReleases += 1;
          },
        };
      },
      onPrepareForSleep: () => () => undefined,
    };

    const stateSnapshots: PowerInhibitStatus[] = [];
    const mgr = new PowerManager({
      seam,
      enableClockJump: false,
      onStateChanged: (snapshot) => {
        stateSnapshots.push(snapshot);
      },
    });

    await mgr.start();

    // Acquire keep-awake first so keepAwakeHandle is held.
    await mgr.setKeepAwake(true);
    expect(keepAwakeInhibitAttempts).toBe(1);
    expect(keepAwakeReleases).toBe(0);
    expect(mgr.status().keepAwake.held).toBe(true);

    // Activate work demand; work slot's seam.inhibit() throws and degrades to null.
    mgr.holdWork('turn-1', 'active agent turn');
    await mgr.flush();
    expect(workInhibitAttempts).toBeGreaterThanOrEqual(1);
    expect(mgr.status().work.held).toBe(false);
    expect(mgr.status().keepAwake.held).toBe(true);

    const workAttemptsBeforeDisable = workInhibitAttempts;
    const snapshotsBeforeDisable = stateSnapshots.length;

    // Disabling keep-awake triggers reconcileAll() while work demand is STILL active:
    // work seam.inhibit() throws again, yet keepAwakeHandle MUST still be released and emitState() MUST still fire.
    await mgr.setKeepAwake(false);

    expect(workInhibitAttempts).toBeGreaterThan(workAttemptsBeforeDisable);
    expect(keepAwakeReleases).toBe(1);
    expect(mgr.status().keepAwake.enabled).toBe(false);
    expect(mgr.status().keepAwake.held).toBe(false);
    expect(mgr.status().work.held).toBe(false);
    expect(stateSnapshots.length).toBeGreaterThan(snapshotsBeforeDisable);
    expect(stateSnapshots[stateSnapshots.length - 1]?.keepAwake.held).toBe(false);

    await mgr.dispose();
  });

  test('[P1-1 sibling] throwing seam.inhibit() for keepAwake slot degrades to null while preserving work hold and calling emitState()', async () => {
    let workReleases = 0;
    let keepAwakeAttempts = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        if (options.who === 'GoodVibes keep-awake') {
          keepAwakeAttempts += 1;
          throw new Error('D-Bus keep-awake inhibitor failed');
        }
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            workReleases += 1;
          },
        };
      },
      onPrepareForSleep: () => () => undefined,
    };

    const stateSnapshots: PowerInhibitStatus[] = [];
    const mgr = new PowerManager({
      seam,
      enableClockJump: false,
      onStateChanged: (snapshot) => {
        stateSnapshots.push(snapshot);
      },
    });

    await mgr.start();
    mgr.holdWork('turn-1', 'active agent turn');
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);

    const snapshotsBefore = stateSnapshots.length;
    await mgr.setKeepAwake(true);

    expect(keepAwakeAttempts).toBe(1);
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().keepAwake.enabled).toBe(true);
    expect(mgr.status().keepAwake.held).toBe(false);
    expect(stateSnapshots.length).toBeGreaterThan(snapshotsBefore);
    expect(stateSnapshots[stateSnapshots.length - 1]?.keepAwake.enabled).toBe(true);
    expect(stateSnapshots[stateSnapshots.length - 1]?.keepAwake.held).toBe(false);

    await mgr.dispose();
    expect(workReleases).toBe(1);
  });

  test('[P1-2a] createPowerModule().setup() rolls back sleep-edge hook, notifies onManagerReady(null), disposes manager, and clears activeManager when ctx.registerRpc throws on 2nd call', async () => {
    const timerHarness = createManualTimers();
    let inhibitCalls = 0;
    let releaseCalls = 0;
    let watcherStarts = 0;
    let watcherStops = 0;
    let exitHookInstalls = 0;
    let exitHookUninstalls = 0;
    let emitPrepareForSleep: ((goingToSleep: boolean) => void) | null = null;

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
      onPrepareForSleep: (cb) => {
        watcherStarts += 1;
        emitPrepareForSleep = cb;
        return () => {
          watcherStops += 1;
          emitPrepareForSleep = null;
        };
      },
    };

    const subscribedKeys: string[] = [];
    const unsubscribedKeys: string[] = [];
    const readyCalls: Array<PowerManager | null> = [];
    const sleepEvents: PowerSleepEdgeEvent[] = [];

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
          registerProcessExitHooks: () => {
            exitHookInstalls += 1;
            return () => {
              exitHookUninstalls += 1;
            };
          },
          readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
          subscribeConfig: (key) => {
            subscribedKeys.push(key);
            return () => {
              unsubscribedKeys.push(key);
            };
          },
        },
        onBeforeSleep: (ev) => {
          sleepEvents.push(ev);
        },
        onWake: (ev) => {
          sleepEvents.push(ev);
        },
      },
    );

    let registerCount = 0;
    let firstHandler: ((input?: unknown) => Promise<unknown>) | null = null;
    const fakeCtx = {
      registerRpc: (def: { method: string; handler: (input?: unknown) => Promise<unknown> }) => {
        registerCount += 1;
        if (registerCount === 1) {
          firstHandler = def.handler;
          return;
        }
        throw new Error(`rpc collision on ${def.method}`);
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await expect(mod.setup(fakeCtx)).rejects.toThrow('rpc collision on power.keepAwake.acquire');

    // Non-vacuous proof that resources were acquired before registerRpc threw:
    expect(inhibitCalls).toBe(1);
    expect(watcherStarts).toBe(1);
    expect(exitHookInstalls).toBe(1);
    expect(timerHarness.getSetCount()).toBeGreaterThanOrEqual(1);
    expect(subscribedKeys.length).toBeGreaterThan(0);

    // Every acquired resource and notification must have been rolled back:
    expect(releaseCalls).toBe(1);
    expect(watcherStops).toBe(1);
    expect(exitHookUninstalls).toBe(1);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(unsubscribedKeys).toEqual(subscribedKeys);
    expect(emitPrepareForSleep).toBeNull();
    expect(sleepEvents).toEqual([]);
    expect(readyCalls.length).toBe(2);
    expect(readyCalls[0]).toBeInstanceOf(PowerManager);
    expect(readyCalls[1]).toBeNull();

    // activeManager must be null so even the 1st registered RPC handler rejects cleanly:
    expect(firstHandler).not.toBeNull();
    await expect(firstHandler!()).rejects.toThrow('mod-power is not active');

    // Subsequent dispose() is a clean no-op without double-releasing:
    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(releaseCalls).toBe(1);
  });

  test('[P1-2b] createPowerModule().setup() rolls back sleep-edge hook, disposes manager, and clears activeManager when onManagerReady throws', async () => {
    const timerHarness = createManualTimers();
    let inhibitCalls = 0;
    let releaseCalls = 0;
    let watcherStarts = 0;
    let watcherStops = 0;
    let exitHookInstalls = 0;
    let exitHookUninstalls = 0;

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

    const subscribedKeys: string[] = [];
    const unsubscribedKeys: string[] = [];
    const readyCalls: Array<PowerManager | null> = [];
    const registeredMethods: string[] = [];

    const mod = createPowerModule(
      undefined,
      (mgr) => {
        readyCalls.push(mgr);
        if (mgr !== null) {
          throw new Error('onManagerReady failed');
        }
      },
      {
        managerOptions: {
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
            subscribedKeys.push(key);
            return () => {
              unsubscribedKeys.push(key);
            };
          },
        },
        onWake: () => undefined,
      },
    );

    const fakeCtx = {
      registerRpc: (def: { method: string }) => {
        registeredMethods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await expect(mod.setup(fakeCtx)).rejects.toThrow('onManagerReady failed');

    expect(inhibitCalls).toBe(1);
    expect(releaseCalls).toBe(1);
    expect(watcherStarts).toBe(1);
    expect(watcherStops).toBe(1);
    expect(exitHookInstalls).toBe(1);
    expect(exitHookUninstalls).toBe(1);
    expect(timerHarness.activeIds.size).toBe(0);
    expect(unsubscribedKeys).toEqual(subscribedKeys);
    expect(registeredMethods).toEqual([]);
    // onManagerReady threw before succeeding, so rollback must not re-invoke it with null:
    expect(readyCalls.length).toBe(1);
    expect(readyCalls[0]).toBeInstanceOf(PowerManager);

    // Subsequent dispose() succeeds cleanly with no double-release:
    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(releaseCalls).toBe(1);
  });

  test('[P1-2c] createPowerModule().setup() disposes manager when onSleepEdge throws', async () => {
    let disposeCalls = 0;

    class ThrowingSleepEdgeManager extends PowerManager {
      override onSleepEdge(): () => void {
        throw new Error('onSleepEdge exploded');
      }
      override async dispose(): Promise<void> {
        disposeCalls += 1;
        await super.dispose();
      }
    }

    const provided = new ThrowingSleepEdgeManager({ enableClockJump: false });
    const readyCalls: Array<PowerManager | null> = [];
    const registeredMethods: string[] = [];
    const mod = createPowerModule(
      provided,
      (mgr) => {
        readyCalls.push(mgr);
      },
      {
        onWake: () => undefined,
      },
    );

    const fakeCtx = {
      registerRpc: (def: { method: string }) => {
        registeredMethods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    await expect(mod.setup(fakeCtx)).rejects.toThrow('onSleepEdge exploded');
    expect(disposeCalls).toBe(1);
    expect(readyCalls).toEqual([]);
    expect(registeredMethods).toEqual([]);

    await expect(Promise.resolve(mod.dispose?.())).resolves.toBeUndefined();
    expect(disposeCalls).toBe(1);
  });

  test('[P1-3a] concurrent setup(ctx1) suspended in isAvailable() + setup(ctx2) without intervening dispose() cleans up mgr1 with zero leaked resources', async () => {
    const firstIsAvailableGate = createDeferred();
    const timerHarness = createManualTimers();

    let isAvailableCalls = 0;
    let activeInhibitors = 0;
    let totalInhibits = 0;
    let totalReleases = 0;
    let activeWatchers = 0;
    let activeExitHooks = 0;
    let activeConfigSubs = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => {
        isAvailableCalls += 1;
        if (isAvailableCalls === 1) {
          await firstIsAvailableGate.promise;
        }
        return true;
      },
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        totalInhibits += 1;
        activeInhibitors += 1;
        let released = false;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            if (!released) {
              released = true;
              activeInhibitors -= 1;
              totalReleases += 1;
            }
          },
        };
      },
      onPrepareForSleep: () => {
        activeWatchers += 1;
        let stopped = false;
        return () => {
          if (!stopped) {
            stopped = true;
            activeWatchers -= 1;
          }
        };
      },
    };

    const readyCalls: Array<PowerManager | null> = [];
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
          registerProcessExitHooks: () => {
            activeExitHooks += 1;
            let removed = false;
            return () => {
              if (!removed) {
                removed = true;
                activeExitHooks -= 1;
              }
            };
          },
          readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
          subscribeConfig: () => {
            activeConfigSubs += 1;
            let unsubbed = false;
            return () => {
              if (!unsubbed) {
                unsubbed = true;
                activeConfigSubs -= 1;
              }
            };
          },
        },
        onWake: () => undefined,
      },
    );

    const ctx1Methods: string[] = [];
    const ctx2Methods: string[] = [];

    const setup1 = mod.setup({
      registerRpc: (def: { method: string }) => {
        ctx1Methods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0]);
    await flushMicrotasks();

    // Start setup2 WITHOUT calling dispose() while setup1 is still suspended in isAvailable()
    const setup2 = mod.setup({
      registerRpc: (def: { method: string }) => {
        ctx2Methods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0]);
    await setup2;

    // Now unblock setup1's isAvailable() gate
    firstIsAvailableGate.resolve();
    await setup1;

    // Only mgr2 is live; mgr1 must have leaked zero inhibitors, watchers, exit hooks, timers, or RPCs:
    expect(ctx1Methods).toEqual([]);
    expect(ctx2Methods.length).toBe(9);
    expect(totalInhibits).toBe(1);
    expect(activeInhibitors).toBe(1);
    expect(activeWatchers).toBe(1);
    expect(activeExitHooks).toBe(1);
    expect(readyCalls.length).toBe(2);
    expect(readyCalls[0]).toBeNull();
    expect(readyCalls[1]).toBeInstanceOf(PowerManager);

    // Final dispose tears down mgr2 completely to zero active resources:
    await mod.dispose!();
    expect(activeInhibitors).toBe(0);
    expect(totalReleases).toBe(1);
    expect(activeWatchers).toBe(0);
    expect(activeExitHooks).toBe(0);
    expect(activeConfigSubs).toBe(0);
    expect(timerHarness.activeIds.size).toBe(0);
  });

  test('[P1-3b] sequential setup(ctx1) -> setup(ctx2) without intervening dispose() cleanly disposes mgr1 before installing mgr2', async () => {
    const timerHarness = createManualTimers();

    let activeInhibitors = 0;
    let totalInhibits = 0;
    let totalReleases = 0;
    let activeWatchers = 0;
    let activeExitHooks = 0;
    let activeConfigSubs = 0;
    const watcherCallbacks: Array<(goingToSleep: boolean) => void> = [];

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        totalInhibits += 1;
        activeInhibitors += 1;
        let released = false;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            if (!released) {
              released = true;
              activeInhibitors -= 1;
              totalReleases += 1;
            }
          },
        };
      },
      onPrepareForSleep: (cb) => {
        activeWatchers += 1;
        watcherCallbacks.push(cb);
        let stopped = false;
        return () => {
          if (!stopped) {
            stopped = true;
            activeWatchers -= 1;
          }
        };
      },
    };

    const readyCalls: Array<PowerManager | null> = [];
    const wakeEvents: PowerSleepEdgeEvent[] = [];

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
          registerProcessExitHooks: () => {
            activeExitHooks += 1;
            let removed = false;
            return () => {
              if (!removed) {
                removed = true;
                activeExitHooks -= 1;
              }
            };
          },
          readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
          subscribeConfig: () => {
            activeConfigSubs += 1;
            let unsubbed = false;
            return () => {
              if (!unsubbed) {
                unsubbed = true;
                activeConfigSubs -= 1;
              }
            };
          },
        },
        onWake: (ev) => {
          wakeEvents.push(ev);
        },
      },
    );

    const noopCtx = {
      registerRpc: () => undefined,
    } as unknown as Parameters<typeof mod.setup>[0];

    await mod.setup(noopCtx);
    const subsAfterFirst = activeConfigSubs;
    const timersAfterFirst = timerHarness.activeIds.size;
    expect(totalInhibits).toBe(1);
    expect(activeInhibitors).toBe(1);
    expect(activeWatchers).toBe(1);
    expect(activeExitHooks).toBe(1);
    expect(subsAfterFirst).toBeGreaterThan(0);
    expect(timersAfterFirst).toBeGreaterThanOrEqual(1);

    // Sequential re-setup WITHOUT intervening dispose():
    await mod.setup(noopCtx);

    // mgr1 must have been fully disposed before mgr2 was installed:
    expect(totalInhibits).toBe(2);
    expect(totalReleases).toBe(1);
    expect(activeInhibitors).toBe(1);
    expect(activeWatchers).toBe(1);
    expect(activeExitHooks).toBe(1);
    expect(activeConfigSubs).toBe(subsAfterFirst);
    expect(timerHarness.activeIds.size).toBe(timersAfterFirst);
    expect(readyCalls.length).toBe(3);
    expect(readyCalls[0]).toBeInstanceOf(PowerManager);
    expect(readyCalls[1]).toBeNull();
    expect(readyCalls[2]).toBeInstanceOf(PowerManager);
    expect(readyCalls[2]).not.toBe(readyCalls[0]);

    // Triggering stale mgr1 watcher callback must NOT deliver wake events to mod's onWake hook:
    watcherCallbacks[0]?.(false);
    await flushMicrotasks();
    expect(wakeEvents).toEqual([]);

    // Triggering live mgr2 watcher callback delivers exactly one wake event:
    watcherCallbacks[1]?.(false);
    await flushMicrotasks();
    expect(wakeEvents.length).toBe(1);

    // Final dispose tears down mgr2 completely:
    await mod.dispose!();
    expect(totalReleases).toBe(2);
    expect(activeInhibitors).toBe(0);
    expect(activeWatchers).toBe(0);
    expect(activeExitHooks).toBe(0);
    expect(activeConfigSubs).toBe(0);
    expect(timerHarness.activeIds.size).toBe(0);
  });
});
