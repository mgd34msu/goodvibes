import { describe, expect, test } from 'bun:test';
import {
  KEEP_AWAKE_NOT_SAVED,
  PowerManager,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitStatus,
  type PowerPlatformSeam,
} from './index.ts';

function createStubSeam(): PowerPlatformSeam {
  return {
    platform: 'linux-logind',
    isAvailable: async () => true,
    readPowerSource: async () => 'ac',
    inhibit: async (options) => {
      const grantedClasses: readonly PowerInhibitClass[] = [...options.classes];
      const handle: PowerInhibitHandle = {
        backend: 'systemd-inhibit',
        grantedClasses,
        deniedClasses: [],
        release: async () => undefined,
      };
      return handle;
    },
    onPrepareForSleep: () => () => undefined,
  };
}

describe('mod-power R7 burn-down regressions', () => {
  test('[P3-2] OS-seam PowerManager clears active, acquiredAt, and handle state on unexpected handle loss, stop()/dispose(), and releaseAllHoldsNow()', async () => {
    const fixedNow = 1_700_000_000_000;
    const lossState: { trigger: (() => void) | null } = { trigger: null };
    let allowInhibit = true;
    const emitted: PowerInhibitStatus[] = [];

    // (A) Handle unexpected loss when OS refuses re-acquire clears active and acquiredAt
    const lossSeam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        if (!allowInhibit) return null;
        const grantedClasses: readonly PowerInhibitClass[] = [...options.classes];
        const handle: PowerInhibitHandle = {
          backend: 'systemd-inhibit',
          grantedClasses,
          deniedClasses: [],
          release: async () => undefined,
          onLost: (cb) => {
            lossState.trigger = cb;
          },
        };
        return handle;
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pmLoss = new PowerManager({
      seam: lossSeam,
      now: () => fixedNow,
      enableClockJump: false,
      onStateChanged: (st) => {
        emitted.push(st);
      },
    });
    await pmLoss.start();

    const acquired = await pmLoss.acquireKeepAwake({ reason: 'Nightly build', leaseId: 'lease-loss' });
    expect(acquired.status.active).toBe(true);
    expect(acquired.status.reason).toBe('Nightly build');
    expect(acquired.status.acquiredAt).toBe(fixedNow);

    allowInhibit = false;
    lossState.trigger?.();
    await pmLoss.flush();

    const afterLoss = pmLoss.status();
    expect(afterLoss.active).toBe(false);
    expect(afterLoss.acquiredAt).toBeUndefined();
    expect(afterLoss.keepAwake.state).toBe('refused');
    expect(emitted.at(-1)?.active).toBe(false);
    expect(emitted.at(-1)?.acquiredAt).toBeUndefined();
    await pmLoss.dispose();

    // (B) stop() / dispose() releases handle and clears active, reason, acquiredAt, and leases
    let releasedOnStop = 0;
    const pmStop = new PowerManager({
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (options) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            releasedOnStop += 1;
          },
        }),
        onPrepareForSleep: () => () => undefined,
      },
      now: () => fixedNow,
      enableClockJump: false,
    });
    await pmStop.start();

    const beforeStop = await pmStop.acquireKeepAwake({ reason: 'Long render', leaseId: 'lease-stop' });
    expect(beforeStop.status.active).toBe(true);
    expect(beforeStop.status.reason).toBe('Long render');
    expect(beforeStop.status.acquiredAt).toBe(fixedNow);

    await pmStop.dispose();
    expect(releasedOnStop).toBe(1);
    const afterStop = pmStop.status();
    expect(afterStop.active).toBe(false);
    expect(afterStop.reason).toBeUndefined();
    expect(afterStop.acquiredAt).toBeUndefined();
    expect(afterStop.leases).toEqual([]);

    // (C) Symmetry: releaseAllHoldsNow() invokes releaseNow() and clears active and acquiredAt immediately
    let releasedNow = 0;
    const pmEmergency = new PowerManager({
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (options) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => undefined,
          releaseNow: () => {
            releasedNow += 1;
          },
        }),
        onPrepareForSleep: () => () => undefined,
      },
      now: () => fixedNow,
      enableClockJump: false,
    });
    await pmEmergency.start();

    await pmEmergency.acquireKeepAwake({ reason: 'Emergency exit test', leaseId: 'lease-em' });
    expect(pmEmergency.status().reason).toBe('Emergency exit test');
    expect(pmEmergency.status().acquiredAt).toBe(fixedNow);

    pmEmergency.releaseAllHoldsNow();
    expect(releasedNow).toBe(1);
    expect(pmEmergency.status().active).toBe(false);
    expect(pmEmergency.status().acquiredAt).toBeUndefined();
    await pmEmergency.dispose();
  });

  test('[P3-3] reloadConfig() and applyConfigChange("power.keepAwake", ...) reset stale keepAwakePersistFailed warning', async () => {
    const configStore = new Map<string, unknown>();
    let throwOnWrite = true;
    const emitted: PowerInhibitStatus[] = [];

    const pm = new PowerManager({
      seam: createStubSeam(),
      policy: { mode: 'manual' },
      readConfig: (key) => configStore.get(key),
      writeConfig: (key, value) => {
        if (throwOnWrite) {
          throw new Error('simulated disk full');
        }
        configStore.set(key, value);
      },
      onStateChanged: (st) => {
        emitted.push(st);
      },
      enableClockJump: false,
    });

    await pm.start();

    // 1. setKeepAwake(true) fails to persist -> KEEP_AWAKE_NOT_SAVED note is surfaced
    const afterFail = await pm.setKeepAwake(true);
    expect(afterFail.keepAwake.enabled).toBe(true);
    expect(afterFail.keepAwake.held).toBe(true);
    expect(afterFail.keepAwake.note).toContain(KEEP_AWAKE_NOT_SAVED);

    // 2. Backing config is updated externally and reloadConfig() runs ->
    //    keepAwakePersistFailed MUST reset so stale KEEP_AWAKE_NOT_SAVED note disappears!
    configStore.set('power.keepAwake', true);
    const afterReload = await pm.reloadConfig();
    expect(afterReload.keepAwake.enabled).toBe(true);
    expect(afterReload.keepAwake.held).toBe(true);
    expect(afterReload.keepAwake.note).toBeNull();

    // 3. Trigger persist failure again, then reloadConfig() with power.keepAwake=false
    const afterFail2 = await pm.setKeepAwake(false);
    expect(afterFail2.keepAwake.enabled).toBe(false);
    expect(afterFail2.keepAwake.note).toContain(KEEP_AWAKE_NOT_SAVED);

    // 4. Symmetry: applyConfigChange('power.keepAwake', false) (even matching current ownerKeepAwakeEnabled)
    //    clears stale KEEP_AWAKE_NOT_SAVED and notifies listeners!
    emitted.length = 0;
    const afterApply = await pm.applyConfigChange('power.keepAwake', false);
    expect(afterApply.keepAwake.enabled).toBe(false);
    expect(afterApply.keepAwake.note).toBeNull();
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    expect(emitted.at(-1)?.keepAwake.note).toBeNull();

    // 5. Verify normal persistence works once writeConfig recovers
    throwOnWrite = false;
    const afterRecover = await pm.setKeepAwake(true);
    expect(afterRecover.keepAwake.enabled).toBe(true);
    expect(afterRecover.keepAwake.note).toBeNull();
    expect(configStore.get('power.keepAwake')).toBe(true);

    await pm.dispose();
  });
});
