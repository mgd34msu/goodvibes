import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_POWER_POLICY,
  PowerManager,
  readLinuxPowerSource,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitMode,
  type PowerPlatformSeam,
  type PowerSourceKind,
  type PowerTimerApi,
} from './index.ts';

function createControllableTimers(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const tasks = new Map<number, { readonly id: number; readonly runAt: number; readonly cb: () => void; cleared: boolean }>();

  const timers: PowerTimerApi = {
    setTimeout: ((cb: () => void, ms?: number) => {
      const id = nextId++;
      tasks.set(id, { id, runAt: currentNow + Math.max(0, ms ?? 0), cb, cleared: false });
      return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout> | undefined) => {
      const id = (handle as unknown as { id?: number } | undefined)?.id;
      if (id !== undefined) {
        const t = tasks.get(id);
        if (t) {
          t.cleared = true;
          tasks.delete(id);
        }
      }
    }) as typeof clearTimeout,
  };

  return {
    timers,
    now: () => currentNow,
    advanceBy: (ms: number) => {
      const target = currentNow + ms;
      while (true) {
        const due = [...tasks.values()]
          .filter((t) => !t.cleared && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
        if (!due) break;
        currentNow = Math.max(currentNow, due.runAt);
        tasks.delete(due.id);
        due.cb();
      }
      currentNow = target;
    },
  };
}

interface FakeHandle extends PowerInhibitHandle {
  readonly id: number;
  readonly who: string;
  readonly mode: PowerInhibitMode;
  released: boolean;
}

function createFakeSeam(initialPower: PowerSourceKind = 'ac') {
  let powerSource = initialPower;
  const createdHandles: FakeHandle[] = [];
  let seq = 0;

  const seam: PowerPlatformSeam = {
    platform: 'fake-r4-seam',
    isAvailable: async () => true,
    readPowerSource: async () => powerSource,
    inhibit: async (req) => {
      const handle: FakeHandle = {
        id: ++seq,
        who: req.who,
        mode: req.mode ?? 'block',
        backend: 'systemd-inhibit',
        grantedClasses: [...req.classes] as readonly PowerInhibitClass[],
        deniedClasses: [],
        released: false,
        release: async () => {
          handle.released = true;
        },
        releaseNow: () => {
          handle.released = true;
        },
      };
      createdHandles.push(handle);
      return handle;
    },
  };

  return {
    seam,
    setPowerSource: (next: PowerSourceKind) => {
      powerSource = next;
    },
    createdHandles,
  };
}

describe('mod-power', () => {
  test('PowerManager persists, hydrates, subscribes, and live-applies all 8 PowerPolicyConfig fields and updates leaseStore bounds', async () => {
    const t0 = 1_700_000_000_000;
    const backing = new Map<string, unknown>();
    const written: Array<{ readonly key: string; readonly value: unknown }> = [];
    const subscribers = new Map<string, Set<(v: unknown) => void>>();

    const subscribeConfig = (key: string, cb: (v: unknown) => void) => {
      let set = subscribers.get(key);
      if (!set) {
        set = new Set();
        subscribers.set(key, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    };

    const fakeSeam1 = createFakeSeam('battery');
    const fakeTimers1 = createControllableTimers(t0);

    const mgr1 = new PowerManager({
      seam: fakeSeam1.seam,
      timers: fakeTimers1.timers,
      now: fakeTimers1.now,
      readConfig: (k) => backing.get(k),
      writeConfig: (k, v) => {
        written.push({ key: k, value: v });
        backing.set(k, v);
      },
      subscribeConfig,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr1.start();

    // 1. All 9 power.* keys are subscribed on start()
    for (const key of [
      'power.keepAwake',
      'power.mode',
      'power.allowOnBattery',
      'power.inhibitWhileWorking',
      'power.workInhibitMaxMinutes',
      'power.defaultLeaseTtlMs',
      'power.maxLeaseTtlMs',
      'power.inhibitMode',
      'power.remoteEnabled',
    ]) {
      expect(subscribers.get(key)?.size).toBe(1);
    }

    // 2. setPolicy persists ALL 8 fields and applies live OS behavior + leaseStore bounds
    await mgr1.setPolicy({
      mode: 'always-while-remote-enabled',
      allowOnBattery: true,
      inhibitWhileWorking: false,
      workInhibitMaxMinutes: 42,
      defaultLeaseTtlMs: 90_000,
      maxLeaseTtlMs: 180_000,
      inhibitMode: 'delay',
      remoteEnabled: true,
    });

    expect(backing.get('power.mode')).toBe('always-while-remote-enabled');
    expect(backing.get('power.allowOnBattery')).toBe(true);
    expect(backing.get('power.inhibitWhileWorking')).toBe(false);
    expect(backing.get('power.workInhibitMaxMinutes')).toBe(42);
    expect(backing.get('power.defaultLeaseTtlMs')).toBe(90_000);
    expect(backing.get('power.maxLeaseTtlMs')).toBe(180_000);
    expect(backing.get('power.inhibitMode')).toBe('delay');
    expect(backing.get('power.remoteEnabled')).toBe(true);
    expect(written.length).toBe(8);

    // On battery with allowOnBattery=true + always-while-remote-enabled + remoteEnabled=true -> keepAwake held in 'delay' mode
    expect(mgr1.status().keepAwake.held).toBe(true);
    expect(fakeSeam1.createdHandles.at(-1)?.mode).toBe('delay');

    // Lease bounds were updated in leaseStore
    const lease1 = (await mgr1.acquireKeepAwake({ leaseId: 'l1' })).lease;
    expect(lease1.ttlMs).toBe(90_000);
    const lease2 = (await mgr1.acquireKeepAwake({ leaseId: 'l2', ttlMs: 999_999 })).lease;
    expect(lease2.ttlMs).toBe(180_000);

    // 3. Live subscribeConfig updates apply all fields including mode='off' & lease bounds
    for (const cb of subscribers.get('power.inhibitMode') ?? []) cb('block');
    await mgr1.flush();
    expect(mgr1.getPolicy().inhibitMode).toBe('block');
    expect(fakeSeam1.createdHandles.at(-1)?.mode).toBe('block');

    for (const cb of subscribers.get('power.defaultLeaseTtlMs') ?? []) cb(45_000);
    for (const cb of subscribers.get('power.maxLeaseTtlMs') ?? []) cb(60_000);
    await mgr1.flush();
    expect(mgr1.getPolicy().defaultLeaseTtlMs).toBe(45_000);
    expect(mgr1.getPolicy().maxLeaseTtlMs).toBe(60_000);
    const lease3 = (await mgr1.acquireKeepAwake({ leaseId: 'l3' })).lease;
    expect(lease3.ttlMs).toBe(45_000);
    const lease4 = (await mgr1.acquireKeepAwake({ leaseId: 'l4', ttlMs: 500_000 })).lease;
    expect(lease4.ttlMs).toBe(60_000);

    for (const cb of subscribers.get('power.mode') ?? []) cb('off');
    await mgr1.flush();
    expect(mgr1.getPolicy().mode).toBe('off');
    expect(mgr1.status().keepAwake.held).toBe(false);

    // Invalid live config values are safely ignored without corrupting policy
    await mgr1.applyConfigChange('power.mode', 'invalid-mode');
    await mgr1.applyConfigChange('power.inhibitMode', 'bogus');
    await mgr1.applyConfigChange('power.allowOnBattery', 'yes');
    await mgr1.applyConfigChange('power.remoteEnabled', 123);
    await mgr1.applyConfigChange('power.defaultLeaseTtlMs', Number.NaN);
    await mgr1.applyConfigChange('power.maxLeaseTtlMs', -500);
    await mgr1.applyConfigChange('power.workInhibitMaxMinutes', Number.POSITIVE_INFINITY);
    expect(mgr1.getPolicy().mode).toBe('off');
    expect(mgr1.getPolicy().inhibitMode).toBe('block');
    expect(mgr1.getPolicy().allowOnBattery).toBe(true);
    expect(mgr1.getPolicy().remoteEnabled).toBe(true);
    expect(mgr1.getPolicy().defaultLeaseTtlMs).toBe(45_000);
    expect(mgr1.getPolicy().maxLeaseTtlMs).toBe(60_000);
    expect(mgr1.getPolicy().workInhibitMaxMinutes).toBe(42);

    await mgr1.dispose();

    // 4. Fresh manager hydrates ALL 8 persisted fields AND updates leaseStore bounds on start()
    const fakeSeam2 = createFakeSeam('battery');
    const mgr2 = new PowerManager({
      seam: fakeSeam2.seam,
      timers: createControllableTimers(t0).timers,
      now: () => t0,
      readConfig: (k) => backing.get(k),
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr2.start();
    expect(mgr2.getPolicy()).toEqual({
      mode: 'always-while-remote-enabled',
      allowOnBattery: true,
      inhibitWhileWorking: false,
      workInhibitMaxMinutes: 42,
      defaultLeaseTtlMs: 90_000,
      maxLeaseTtlMs: 180_000,
      inhibitMode: 'delay',
      remoteEnabled: true,
    });
    expect(mgr2.status().keepAwake.held).toBe(true);
    const hydratedLease = (await mgr2.acquireKeepAwake({ leaseId: 'hyd' })).lease;
    expect(hydratedLease.ttlMs).toBe(90_000);
    const hydratedCapped = (await mgr2.acquireKeepAwake({ leaseId: 'hyd-cap', ttlMs: 999_999 })).lease;
    expect(hydratedCapped.ttlMs).toBe(180_000);
    await mgr2.dispose();
  });

  test('readLinuxPowerSource classifies Linux kernel USB-C / PD charger sysfs types (USB_PD, USB_C, USB_PD_DRP, USB_DCP, USB_CDP, USB_ACA) as ac', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-power-r4-sysfs-'));
    try {
      for (const usbType of ['USB_PD', 'USB_C', 'USB_PD_DRP', 'USB_DCP', 'USB_CDP', 'USB_ACA']) {
        const dir = join(root, `case-${usbType}`);
        const ps = join(dir, 'ucsi-source-psy-0');
        const bat = join(dir, 'BAT0');
        mkdirSync(ps, { recursive: true });
        mkdirSync(bat, { recursive: true });
        writeFileSync(join(ps, 'type'), `${usbType}\n`);
        writeFileSync(join(ps, 'online'), '1\n');
        writeFileSync(join(bat, 'type'), 'Battery\n');
        expect(readLinuxPowerSource(dir)).toBe('ac');
      }

      // Offline USB_PD charger with Battery present -> falls back to 'battery'
      const offlineDir = join(root, 'case-offline');
      mkdirSync(join(offlineDir, 'ucsi-pd'), { recursive: true });
      mkdirSync(join(offlineDir, 'BAT0'), { recursive: true });
      writeFileSync(join(offlineDir, 'ucsi-pd', 'type'), 'USB_PD\n');
      writeFileSync(join(offlineDir, 'ucsi-pd', 'online'), '0\n');
      writeFileSync(join(offlineDir, 'BAT0', 'type'), 'Battery\n');
      expect(readLinuxPowerSource(offlineDir)).toBe('battery');

      // Device-scoped USB_C supply is ignored even when online=1
      const deviceScopeDir = join(root, 'case-device-scope');
      mkdirSync(join(deviceScopeDir, 'hid-usb'), { recursive: true });
      mkdirSync(join(deviceScopeDir, 'BAT0'), { recursive: true });
      writeFileSync(join(deviceScopeDir, 'hid-usb', 'scope'), 'Device\n');
      writeFileSync(join(deviceScopeDir, 'hid-usb', 'type'), 'USB_C\n');
      writeFileSync(join(deviceScopeDir, 'hid-usb', 'online'), '1\n');
      writeFileSync(join(deviceScopeDir, 'BAT0', 'type'), 'Battery\n');
      expect(readLinuxPowerSource(deviceScopeDir)).toBe('battery');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('mergePolicy guards NaN/Infinity TTLs and reloadConfig()/applyConfigChange(key, undefined) reset cleared keys to defaults', async () => {
    const t0 = 1_700_000_000_000;
    const backing = new Map<string, unknown>([
      ['power.keepAwake', true],
      ['power.mode', 'manual'],
      ['power.allowOnBattery', true],
      ['power.inhibitWhileWorking', false],
      ['power.workInhibitMaxMinutes', 25],
      ['power.defaultLeaseTtlMs', 30_000],
      ['power.maxLeaseTtlMs', 120_000],
      ['power.inhibitMode', 'delay'],
      ['power.remoteEnabled', true],
    ]);

    const fakeSeam = createFakeSeam('ac');
    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: createControllableTimers(t0).timers,
      now: () => t0,
      readConfig: (k) => backing.get(k),
      writeConfig: (k, v) => {
        backing.set(k, v);
      },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    expect(mgr.status().keepAwake.held).toBe(true);
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(30_000);
    expect(mgr.getPolicy().maxLeaseTtlMs).toBe(120_000);

    // 1. NaN / Infinity in setPolicy MUST NOT poison defaultLeaseTtlMs / maxLeaseTtlMs / workInhibitMaxMinutes
    await mgr.setPolicy({
      defaultLeaseTtlMs: Number.NaN,
      maxLeaseTtlMs: Number.POSITIVE_INFINITY,
      workInhibitMaxMinutes: Number.NEGATIVE_INFINITY,
    });
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(30_000);
    expect(mgr.getPolicy().maxLeaseTtlMs).toBe(120_000);
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(25);
    expect(Number.isFinite(mgr.getPolicy().defaultLeaseTtlMs)).toBe(true);
    expect(Number.isFinite(mgr.getPolicy().maxLeaseTtlMs)).toBe(true);

    // 2. applyConfigChange(key, undefined) resets cleared keys back to DEFAULT_POWER_POLICY / false
    await mgr.applyConfigChange('power.mode', undefined);
    await mgr.applyConfigChange('power.allowOnBattery', undefined);
    await mgr.applyConfigChange('power.inhibitMode', undefined);
    await mgr.applyConfigChange('power.remoteEnabled', undefined);
    await mgr.applyConfigChange('power.maxLeaseTtlMs', undefined);
    await mgr.applyConfigChange('power.defaultLeaseTtlMs', undefined);
    await mgr.applyConfigChange('power.keepAwake', undefined);

    expect(mgr.getPolicy().mode).toBe(DEFAULT_POWER_POLICY.mode);
    expect(mgr.getPolicy().allowOnBattery).toBe(DEFAULT_POWER_POLICY.allowOnBattery);
    expect(mgr.getPolicy().inhibitMode).toBe(DEFAULT_POWER_POLICY.inhibitMode);
    expect(mgr.getPolicy().remoteEnabled).toBe(DEFAULT_POWER_POLICY.remoteEnabled);
    expect(mgr.getPolicy().maxLeaseTtlMs).toBe(DEFAULT_POWER_POLICY.maxLeaseTtlMs);
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(DEFAULT_POWER_POLICY.defaultLeaseTtlMs);
    expect(mgr.status().keepAwake.enabled).toBe(false);
    expect(mgr.status().keepAwake.held).toBe(false);

    // Lease store bounds were also reset to default 1h / 24h
    const resetLease = (await mgr.acquireKeepAwake({ leaseId: 'after-clear' })).lease;
    expect(resetLease.ttlMs).toBe(DEFAULT_POWER_POLICY.defaultLeaseTtlMs);
    await mgr.releaseKeepAwake({ all: true });

    // 3. Re-populate backing config, reload, then clear ALL keys from backing config and verify reloadConfig() resets everything!
    backing.set('power.keepAwake', true);
    backing.set('power.mode', 'off');
    backing.set('power.allowOnBattery', true);
    backing.set('power.inhibitWhileWorking', false);
    backing.set('power.workInhibitMaxMinutes', 15);
    backing.set('power.defaultLeaseTtlMs', 20_000);
    backing.set('power.maxLeaseTtlMs', 50_000);
    backing.set('power.inhibitMode', 'delay');
    backing.set('power.remoteEnabled', true);
    await mgr.reloadConfig();
    expect(mgr.getPolicy().mode).toBe('off');
    expect(mgr.getPolicy().maxLeaseTtlMs).toBe(50_000);

    backing.clear();
    await mgr.reloadConfig();
    expect(mgr.getPolicy()).toEqual(DEFAULT_POWER_POLICY);
    expect(mgr.status().keepAwake.enabled).toBe(false);
    expect(mgr.status().keepAwake.held).toBe(false);
    const reloadedLease = (await mgr.acquireKeepAwake({ leaseId: 'after-reload-clear' })).lease;
    expect(reloadedLease.ttlMs).toBe(DEFAULT_POWER_POLICY.defaultLeaseTtlMs);

    await mgr.dispose();
  });

  test('setPolicy persists unclamped configuredDefaultLeaseTtlMs so raising maxLeaseTtlMs survives reloadConfig', async () => {
    const backing = new Map<string, unknown>();
    const mgr = new PowerManager({
      seam: createFakeSeam().seam,
      enableClockJump: false,
      powerSourcePollIntervalMs: 0,
      readConfig: (k) => backing.get(k),
      writeConfig: (k, v) => { backing.set(k, v); },
    });
    await mgr.start();

    await mgr.setPolicy({ maxLeaseTtlMs: 60_000 });
    await mgr.setPolicy({ defaultLeaseTtlMs: 120_000 });
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(60_000);
    expect(backing.get('power.defaultLeaseTtlMs')).toBe(120_000);

    await mgr.setPolicy({ maxLeaseTtlMs: 300_000 });
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(120_000);
    expect(backing.get('power.maxLeaseTtlMs')).toBe(300_000);

    // Reloading from disk must keep defaultLeaseTtlMs at 120_000 (not revert to 60_000)
    await mgr.reloadConfig();
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(120_000);

    await mgr.dispose();
  });
});
