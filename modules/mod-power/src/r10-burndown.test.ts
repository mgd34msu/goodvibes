import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  createPowerModule,
  type PowerPlatformSeam,
  type PowerSleepEdgeEvent,
} from './index.ts';

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolveFn!: () => void;
  const promise = new Promise<void>((res) => {
    resolveFn = res;
  });
  return { promise, resolve: resolveFn };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('mod-power R10 burn-down regressions', () => {
  test('[P2-2] createPowerModule().setup() does not throw TypeError, subscribe sleep hooks, notify ready, or register RPCs when dispose() runs during await mgr.start()', async () => {
    const startGate = createDeferred();
    let emitPrepareForSleep: ((goingToSleep: boolean) => void) | null = null;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => {
        await startGate.promise;
        return true;
      },
      readPowerSource: async () => 'ac',
      inhibit: async (options) => ({
        backend: 'systemd-inhibit',
        grantedClasses: [...options.classes],
        deniedClasses: [],
        release: async () => undefined,
      }),
      onPrepareForSleep: (cb) => {
        emitPrepareForSleep = cb;
        return () => {
          emitPrepareForSleep = null;
        };
      },
    };

    const readyCalls: Array<PowerManager | null> = [];
    const sleepEvents: PowerSleepEdgeEvent[] = [];
    const registeredMethods: string[] = [];

    const mod = createPowerModule(
      undefined,
      (mgr) => {
        readyCalls.push(mgr);
      },
      {
        managerOptions: {
          seam,
          enableClockJump: false,
        },
        onBeforeSleep: (ev) => {
          sleepEvents.push(ev);
        },
        onWake: (ev) => {
          sleepEvents.push(ev);
        },
      },
    );

    const fakeCtx = {
      registerRpc: (def: { method: string }) => {
        registeredMethods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0];

    // 1. Start setup() — it suspends inside await mgr.start() -> seam.isAvailable()
    const setupPromise = mod.setup(fakeCtx);
    await flushMicrotasks();

    // 2. Call dispose() BEFORE start() resolves!
    const disposePromise = mod.dispose!();
    await flushMicrotasks();

    // 3. Unblock start() and verify setup() exits cleanly WITHOUT TypeError, sleep subscriptions, ready(mgr), or RPC registrations
    startGate.resolve();
    await Promise.all([setupPromise, disposePromise]);

    expect(registeredMethods).toEqual([]);
    expect(readyCalls).toEqual([null]);
    expect(emitPrepareForSleep).toBeNull();
    expect(sleepEvents).toEqual([]);
  });

  test('[P2-2 symmetry] ABA race with providedManager fences superseded setup(), normal setup() succeeds, and overlapping dispose() chains without dropping pendingDispose', async () => {
    // (A) ABA race: providedManager passed into createPowerModule -> setup1 suspended in start() ->
    //     dispose() -> setup2 completes -> unblock setup1 -> setup1 MUST NOT double-register RPCs on ctx1!
    const firstStartGate = createDeferred();
    let isAvailableCalls = 0;

    const abaSeam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => {
        isAvailableCalls += 1;
        if (isAvailableCalls === 1) {
          await firstStartGate.promise;
        }
        return true;
      },
      readPowerSource: async () => 'ac',
      inhibit: async () => null,
      onPrepareForSleep: () => () => undefined,
    };

    const provided = new PowerManager({ seam: abaSeam, enableClockJump: false });
    const ctx1Methods: string[] = [];
    const ctx2Methods: string[] = [];
    const readyNotifications: Array<PowerManager | null> = [];

    const abaMod = createPowerModule(
      provided,
      (mgr) => {
        readyNotifications.push(mgr);
      },
      {
        onWake: () => undefined,
      },
    );

    const setup1 = abaMod.setup({
      registerRpc: (def: { method: string }) => {
        ctx1Methods.push(def.method);
      },
    } as unknown as Parameters<typeof abaMod.setup>[0]);
    await flushMicrotasks();

    await abaMod.dispose!();
    // Re-setup while setup1 is still suspended on firstStartGate
    const setup2 = abaMod.setup({
      registerRpc: (def: { method: string }) => {
        ctx2Methods.push(def.method);
      },
    } as unknown as Parameters<typeof abaMod.setup>[0]);
    await setup2;

    // Now unblock setup1: generation fence must stop setup1 from touching ctx1 or onManagerReady
    firstStartGate.resolve();
    await setup1;

    expect(ctx1Methods).toEqual([]);
    expect(ctx2Methods.length).toBeGreaterThan(0);
    expect(readyNotifications).toEqual([null, provided]);
    await abaMod.dispose!();

    // (B) Overlapping dispose() chains with in-flight pendingDispose without overwriting it
    const gate1 = createDeferred();
    const gate2 = createDeferred();
    let releaseSeq = 0;

    const chainSeam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        releaseSeq += 1;
        const mySeq = releaseSeq;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            if (mySeq === 1) {
              await gate1.promise;
            } else {
              await gate2.promise;
            }
          },
        };
      },
      onPrepareForSleep: () => () => undefined,
    };

    let currentMgr: PowerManager | null = null;
    const chainMod = createPowerModule(
      undefined,
      (mgr) => {
        currentMgr = mgr;
      },
      {
        managerOptions: {
          seam: chainSeam,
          policy: { mode: 'while-active', inhibitMode: 'block' },
          enableClockJump: false,
        },
      },
    );

    const noopCtx = {
      registerRpc: () => undefined,
    } as unknown as Parameters<typeof chainMod.setup>[0];

    await chainMod.setup(noopCtx);
    expect(currentMgr).not.toBeNull();
    await currentMgr!.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'hold-1' });
    expect(currentMgr!.status().work.held).toBe(true);

    let disp1Done = false;
    const disp1 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp1Done = true;
    });
    await flushMicrotasks();
    expect(disp1Done).toBe(false);

    // Re-setup a second manager while disp1 is STILL pending on gate1
    await chainMod.setup(noopCtx);
    expect(currentMgr).not.toBeNull();
    await currentMgr!.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'hold-2' });
    expect(currentMgr!.status().work.held).toBe(true);

    let disp2Done = false;
    let disp3Done = false;
    const disp2 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp2Done = true;
    });
    const disp3 = Promise.resolve(chainMod.dispose?.()).then(() => {
      disp3Done = true;
    });
    await flushMicrotasks();
    expect(disp1Done).toBe(false);
    expect(disp2Done).toBe(false);
    expect(disp3Done).toBe(false);

    // Resolving only gate2 MUST still keep disp2 & disp3 waiting for gate1 (pendingDispose was chained, not overwritten!)
    gate2.resolve();
    await flushMicrotasks();
    expect(disp1Done).toBe(false);
    expect(disp2Done).toBe(false);
    expect(disp3Done).toBe(false);

    // Resolving gate1 completes all pending disposes
    gate1.resolve();
    await Promise.all([disp1, disp2, disp3]);
    expect(disp1Done).toBe(true);
    expect(disp2Done).toBe(true);
    expect(disp3Done).toBe(true);
  });
});
