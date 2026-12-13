import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  createDarwinCaffeinateSeam,
  createLinuxLogindSeam,
  createPowerModule,
  type PowerChildHandle,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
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

describe('mod-power R9 burn-down regressions', () => {
  test('[P2-2] concurrent PowerManager.stop() / dispose() waits for in-flight OS handle release() completion', async () => {
    const workReleaseGate = createDeferred();
    const keepAwakeReleaseGate = createDeferred();
    let workReleaseCalls = 0;
    let keepAwakeReleaseCalls = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        const isWork = options.who.includes('work');
        const grantedClasses: readonly PowerInhibitClass[] = [...options.classes];
        const handle: PowerInhibitHandle = {
          backend: 'systemd-inhibit',
          grantedClasses,
          deniedClasses: [],
          release: async () => {
            if (isWork) {
              workReleaseCalls += 1;
              await workReleaseGate.promise;
            } else {
              keepAwakeReleaseCalls += 1;
              await keepAwakeReleaseGate.promise;
            }
          },
        };
        return handle;
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pm = new PowerManager({
      seam,
      policy: { mode: 'while-active', inhibitMode: 'block' },
      enableClockJump: false,
    });
    await pm.start();
    await pm.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'r9 active work' });
    await pm.acquireKeepAwake({ leaseId: 'r9-lease', reason: 'r9 keep awake', ttlMs: 60_000 });
    expect(pm.status().work.held).toBe(true);
    expect(pm.status().keepAwake.held).toBe(true);

    let stop1Done = false;
    let stop2Done = false;
    let disposeDone = false;

    const stop1 = pm.stop().then(() => {
      stop1Done = true;
    });
    const stop2 = pm.stop().then(() => {
      stop2Done = true;
    });
    const disp1 = pm.dispose().then(() => {
      disposeDone = true;
    });

    await flushMicrotasks();

    // All concurrent callers MUST wait while both OS handle releases are still pending!
    expect(workReleaseCalls).toBe(1);
    expect(keepAwakeReleaseCalls).toBe(1);
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);
    expect(disposeDone).toBe(false);

    // Releasing only one handle must still keep all callers waiting for the second handle!
    workReleaseGate.resolve();
    await flushMicrotasks();
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);
    expect(disposeDone).toBe(false);

    // Completing the second handle release allows all concurrent stop()/dispose() calls to resolve
    keepAwakeReleaseGate.resolve();
    await Promise.all([stop1, stop2, disp1]);
    expect(stop1Done).toBe(true);
    expect(stop2Done).toBe(true);
    expect(disposeDone).toBe(true);
    expect(workReleaseCalls).toBe(1);
    expect(keepAwakeReleaseCalls).toBe(1);
    expect(pm.status().work.held).toBe(false);
    expect(pm.status().keepAwake.held).toBe(false);

    // Inverse / idempotency check: subsequent stop() and dispose() resolve cleanly without extra release calls
    await pm.stop();
    await pm.dispose();
    expect(workReleaseCalls).toBe(1);
    expect(keepAwakeReleaseCalls).toBe(1);
  });

  test('[P2-2] concurrent stop()/dispose() waits behind queued in-flight inhibit() transition and releases acquired handle', async () => {
    const inhibitGate = createDeferred();
    const releaseGate = createDeferred();
    let releaseCalls = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        await inhibitGate.promise;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            releaseCalls += 1;
            await releaseGate.promise;
          },
        };
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pm = new PowerManager({
      seam,
      policy: { mode: 'while-active', inhibitMode: 'block' },
      enableClockJump: false,
    });
    await pm.start();

    // Start an in-flight inhibit() transition (suspended on inhibitGate)
    const signalPromise = pm.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'in-flight' });
    await flushMicrotasks();

    let stop1Done = false;
    let stop2Done = false;
    const stop1 = pm.stop().then(() => {
      stop1Done = true;
    });
    const stop2 = pm.dispose().then(() => {
      stop2Done = true;
    });

    await flushMicrotasks();
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);

    // Unblock inhibit -> handle gets released immediately by reconcileAll/stop -> still blocked on releaseGate
    inhibitGate.resolve();
    await flushMicrotasks();
    expect(releaseCalls).toBe(1);
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);

    releaseGate.resolve();
    await Promise.all([signalPromise, stop1, stop2]);
    expect(stop1Done).toBe(true);
    expect(stop2Done).toBe(true);
    expect(pm.status().work.held).toBe(false);
  });

  test('[P2-2 sibling] concurrent handle.release() on Linux/Darwin seams and concurrent createPowerModule().dispose() wait for teardown completion', async () => {
    // (A) Linux logind PowerInhibitHandle.release() coalescing
    const linuxExitGate = createDeferred();
    let linuxKills = 0;
    const linuxSeam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      startProbeMs: 0,
      spawnInhibitor: (): PowerChildHandle => ({
        pid: 41001,
        exited: linuxExitGate.promise.then(() => 0),
        kill: () => {
          linuxKills += 1;
        },
      }),
    });
    const linuxHandle = await linuxSeam.inhibit({
      classes: ['idle'],
      who: 'GoodVibes work',
      why: 'r9 linux release test',
    });
    expect(linuxHandle).not.toBeNull();

    let linuxRel1Done = false;
    let linuxRel2Done = false;
    const linuxRel1 = linuxHandle!.release().then(() => {
      linuxRel1Done = true;
    });
    const linuxRel2 = linuxHandle!.release().then(() => {
      linuxRel2Done = true;
    });
    await flushMicrotasks();
    expect(linuxRel1Done).toBe(false);
    expect(linuxRel2Done).toBe(false);
    expect(linuxKills).toBeGreaterThanOrEqual(1);

    linuxExitGate.resolve();
    await Promise.all([linuxRel1, linuxRel2]);
    expect(linuxRel1Done).toBe(true);
    expect(linuxRel2Done).toBe(true);

    // (B) Darwin caffeinate PowerInhibitHandle.release() coalescing
    const darwinExitGate = createDeferred();
    let darwinKills = 0;
    const darwinSeam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'caffeinate' ? '/usr/bin/caffeinate' : null),
      readPowerSource: async () => 'ac',
      startProbeMs: 0,
      spawnInhibitor: (): PowerChildHandle => ({
        pid: 41002,
        exited: darwinExitGate.promise.then(() => 0),
        kill: () => {
          darwinKills += 1;
        },
      }),
    });
    const darwinHandle = await darwinSeam.inhibit({
      classes: ['idle'],
      who: 'GoodVibes work',
      why: 'r9 darwin release test',
    });
    expect(darwinHandle).not.toBeNull();

    let darwinRel1Done = false;
    let darwinRel2Done = false;
    const darwinRel1 = darwinHandle!.release().then(() => {
      darwinRel1Done = true;
    });
    const darwinRel2 = darwinHandle!.release().then(() => {
      darwinRel2Done = true;
    });
    await flushMicrotasks();
    expect(darwinRel1Done).toBe(false);
    expect(darwinRel2Done).toBe(false);
    expect(darwinKills).toBeGreaterThanOrEqual(1);

    darwinExitGate.resolve();
    await Promise.all([darwinRel1, darwinRel2]);
    expect(darwinRel1Done).toBe(true);
    expect(darwinRel2Done).toBe(true);

    // (C) createPowerModule().dispose() concurrent coalescing
    const modReleaseGate = createDeferred();
    const modSeam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => ({
        backend: 'systemd-inhibit',
        grantedClasses: [...options.classes],
        deniedClasses: [],
        release: async () => {
          await modReleaseGate.promise;
        },
      }),
      onPrepareForSleep: () => () => undefined,
    };
    const modMgr = new PowerManager({
      seam: modSeam,
      policy: { mode: 'while-active', inhibitMode: 'block' },
      enableClockJump: false,
    });
    const mod = createPowerModule(modMgr);
    await mod.setup({
      registerRpc: () => undefined,
    } as never);
    await modMgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'mod dispose test' });
    expect(modMgr.status().work.held).toBe(true);

    let modDisp1Done = false;
    let modDisp2Done = false;
    const modDisp1 = mod.dispose?.()?.then(() => {
      modDisp1Done = true;
    });
    const modDisp2 = mod.dispose?.()?.then(() => {
      modDisp2Done = true;
    });
    await flushMicrotasks();
    expect(modDisp1Done).toBe(false);
    expect(modDisp2Done).toBe(false);

    modReleaseGate.resolve();
    await Promise.all([modDisp1, modDisp2]);
    expect(modDisp1Done).toBe(true);
    expect(modDisp2Done).toBe(true);
    expect(modMgr.status().work.held).toBe(false);
  });
});
