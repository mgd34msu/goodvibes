import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_POWER_POLICY,
  KeepAwakeLeaseStore,
  MAX_KEEP_AWAKE_LEASES,
  PowerManager,
  SleepEdgeCoordinator,
  createClockJumpSleepDetector,
  createDarwinCaffeinateSeam,
  createLinuxLogindSeam,
  createPowerModule,
  stopAllPowerChildren,
  watchSleepEdge,
  type PowerChildHandle,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
  type PowerSleepEdgeEvent,
  type PowerSourceKind,
  type PowerTimerApi,
} from './index.ts';

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeTimers(): {
  readonly timers: PowerTimerApi;
  readonly pendingCount: () => number;
  readonly fireAll: () => void;
} {
  let nextId = 1;
  const active = new Map<number, () => void>();
  const timers: PowerTimerApi = {
    setTimeout: ((cb: () => void) => {
      const id = nextId++;
      active.set(id, cb);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
      active.delete(handle as unknown as number);
    }) as typeof clearTimeout,
  };
  return {
    timers,
    pendingCount: () => active.size,
    fireAll: () => {
      for (const [id, cb] of [...active.entries()]) {
        active.delete(id);
        cb();
      }
    },
  };
}

function createStubChild(pid = 42001, autoExitOnKill = false): {
  readonly handle: PowerChildHandle;
  readonly kills: Array<number | NodeJS.Signals | undefined>;
  readonly exit: (code?: number) => void;
} {
  const gate = createDeferred<number>();
  const kills: Array<number | NodeJS.Signals | undefined> = [];
  let exited = false;
  const exit = (code = 0): void => {
    if (exited) return;
    exited = true;
    gate.resolve(code);
  };
  const handle: PowerChildHandle = {
    pid,
    exited: gate.promise,
    kill: (sig) => {
      kills.push(sig);
      if (autoExitOnKill) exit(0);
    },
  };
  return {
    handle,
    kills,
    exit,
  };
}

describe('mod-power Milestone K burn-down regressions (MJ-PW-1..4, 6..16)', () => {
  test('[MJ-PW-1] registers subscribeConfig synchronously BEFORE awaiting OS inhibition and runs a single reconcileAll()', async () => {
    const trace: string[] = [];
    const inhibitReached = createDeferred<void>();
    const inhibitGate = createDeferred<void>();
    let inhibitCount = 0;
    const subscribers = new Map<string, (v: unknown) => void>();

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (input) => {
        inhibitCount += 1;
        trace.push(`inhibit:${inhibitCount}`);
        inhibitReached.resolve();
        await inhibitGate.promise;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...input.classes],
          deniedClasses: [],
          release: async () => undefined,
        };
      },
    };

    const mgr = new PowerManager({
      seam,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      readConfig: (key) => (key === 'power.keepAwake' ? true : undefined),
      subscribeConfig: (key, cb) => {
        if (subscribers.size === 0) trace.push('subscribeConfig');
        subscribers.set(key, cb);
        return () => {
          subscribers.delete(key);
        };
      },
    });

    const startP = mgr.start();
    await inhibitReached.promise;

    // subscribeConfig MUST already be active BEFORE OS inhibition completes!
    expect(trace).toEqual(['subscribeConfig', 'inhibit:1']);
    expect(subscribers.has('power.keepAwake')).toBe(true);

    // A live config change arriving WHILE start's inhibit() is in flight MUST be received
    subscribers.get('power.keepAwake')!(false);
    inhibitGate.resolve();
    await startP;
    await mgr.flush();

    expect(inhibitCount).toBe(1);
    expect(mgr.status().keepAwake.enabled).toBe(false);
    expect(mgr.status().keepAwake.held).toBe(false);
    await mgr.dispose();
  });

  test('[MJ-PW-2] registers trackInhibitorChild synchronously inside probeSpawnedInhibitor and probeCaffeinateStart before probe resolves', async () => {
    const fakeTimers = createFakeTimers();

    // Linux logind
    const linuxStub = createStubChild(50101);
    const linuxSeam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      spawnInhibitor: () => linuxStub.handle,
      startProbeMs: 5_000,
      timers: fakeTimers.timers,
    });
    const linuxInhibitP = linuxSeam.inhibit({ classes: ['idle'], who: 'GoodVibes', why: 'probe test' });
    // Before probe timer fires, stopAllPowerChildren() MUST find and kill the spawned child!
    stopAllPowerChildren();
    expect(linuxStub.kills).toEqual(['SIGTERM']);
    linuxStub.exit(0);
    expect(await linuxInhibitP).toBeNull();

    // Darwin caffeinate
    const darwinStub = createStubChild(50102);
    const darwinSeam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'caffeinate' ? '/usr/bin/caffeinate' : null),
      readPowerSource: async () => 'ac',
      spawnInhibitor: () => darwinStub.handle,
      startProbeMs: 5_000,
      timers: fakeTimers.timers,
    });
    const darwinInhibitP = darwinSeam.inhibit({ classes: ['idle'], who: 'GoodVibes', why: 'probe test' });
    await Promise.resolve();
    stopAllPowerChildren();
    expect(darwinStub.kills).toEqual(['SIGTERM']);
    darwinStub.exit(0);
    expect(await darwinInhibitP).toBeNull();
  });

  test('[MJ-PW-3] SleepEdgeCoordinator fences stale callbacks via startGen, rolls back started on throw, isolates onStatusChange, re-checks listeners across await, and gates elapsedSinceSleep on pendingSleepAt', async () => {
    let nowMs = 1_000;
    let savedCb: ((sleeping: boolean, source?: 'dbus' | 'log-stream') => void) | null = null;
    let savedOff: ((reason: string) => void) | null = null;
    let shouldThrowStart = true;

    const coord = new SleepEdgeCoordinator({
      now: () => nowMs,
      enableClockJump: false,
      debounceMs: 0,
      onStatusChange: () => {
        throw new Error('observer boom');
      },
      seam: {
        onPrepareForSleep: (cb, onOff) => {
          if (shouldThrowStart) {
            throw new Error('watcher init boom');
          }
          savedCb = cb;
          savedOff = onOff ?? null;
          return () => undefined;
        },
      },
    });

    // 1. Throw during start() MUST roll back started=false so retry succeeds
    expect(() => coord.start()).toThrow('watcher init boom');
    shouldThrowStart = false;
    expect(() => coord.start()).not.toThrow();
    expect(coord.getStatus().osWatcherActive).toBe(true);

    // 2. pendingSleepAt gating: before-sleep at 1000, wake at 6000 -> jumpMs = 5000;
    //    subsequent spontaneous wake at 90_000 with NO preceding before-sleep -> jumpMs = 0 (NOT 89_000!)
    const received: PowerSleepEdgeEvent[] = [];
    const gate = createDeferred<void>();
    let listener2Calls = 0;
    let unsub2: (() => void) | null = null;

    coord.subscribe({
      onWake: async (ev) => {
        received.push(ev);
        if (received.length === 1) {
          await gate.promise;
        }
      },
    });
    unsub2 = coord.subscribe({
      onWake: () => {
        listener2Calls += 1;
      },
    });

    savedCb!(true, 'dbus');
    nowMs = 6_000;
    savedCb!(false, 'dbus');
    await Promise.resolve();
    // Unsubscribe listener 2 while listener 1 is awaiting -> listener 2 MUST be skipped!
    unsub2();
    gate.resolve();
    await coord.flush();
    expect(listener2Calls).toBe(0);
    expect(received[0]!.jumpMs).toBe(5_000);

    // Spontaneous second wake without preceding before-sleep
    nowMs = 90_000;
    savedCb!(false, 'dbus');
    await coord.flush();
    expect(received[1]!.jumpMs).toBe(0);

    // 3. Stale callbacks from gen 1 MUST be fenced after stop() and even after restart (gen 2)
    const staleCb = savedCb!;
    const staleOff = savedOff!;
    coord.stop();
    coord.start();
    expect(coord.getStatus().osWatcherActive).toBe(true);
    staleOff('stale watcher died');
    expect(coord.getStatus().osWatcherActive).toBe(true);
    expect(coord.getStatus().note).toBeNull();
    nowMs = 120_000;
    staleCb(false, 'dbus');
    await coord.flush();
    expect(received).toHaveLength(2);

    coord.stop();
  });

  test('[MJ-PW-4] concurrent PowerManager.start() calls share in-flight startPromise and clear it on failure/completion', async () => {
    const availReached = createDeferred<void>();
    const availGate = createDeferred<boolean>();
    let availCalls = 0;
    let shouldFail = true;

    const mgr = new PowerManager({
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      subscribeConfig: () => {
        if (shouldFail) throw new Error('first start fail');
        return () => undefined;
      },
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => {
          availCalls += 1;
          if (availCalls === 1) {
            availReached.resolve();
            return availGate.promise;
          }
          return true;
        },
        readPowerSource: async () => 'ac',
        inhibit: async () => null,
      },
    });

    const p1 = mgr.start();
    const p2 = mgr.start();
    expect(p1).toBe(p2);
    await availReached.promise;
    expect(availCalls).toBe(1);

    availGate.resolve(true);
    await expect(p1).rejects.toThrow('first start fail');
    await expect(p2).rejects.toThrow('first start fail');

    // startPromise cleared on failure -> retry succeeds cleanly
    shouldFail = false;
    await mgr.start();
    expect(availCalls).toBe(2);
    await mgr.dispose();
  });

  test('[MJ-PW-6] releaseAllHoldsNow() isolates clearWorkCapTimer, work handle, and keep-awake handle throws independently', async () => {
    const fakeTimers = createFakeTimers();
    const throwingTimers: PowerTimerApi = {
      setTimeout: fakeTimers.timers.setTimeout,
      clearTimeout: () => {
        throw new Error('clearTimer exploded');
      },
    };
    let workReleaseNowCalls = 0;
    let keepAwakeReleaseNowCalls = 0;

    const mgr = new PowerManager({
      enableClockJump: false,
      timers: throwingTimers,
      registerProcessExitHooks: () => () => undefined,
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (input) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...input.classes],
          deniedClasses: [],
          release: async () => undefined,
          releaseNow: () => {
            if (input.who.includes('work')) {
              workReleaseNowCalls += 1;
              throw new Error('work releaseNow boom');
            }
            keepAwakeReleaseNowCalls += 1;
          },
        }),
      },
    });

    await mgr.start();
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'turn 1' });
    await mgr.acquireKeepAwake({ leaseId: 'l1', reason: 'keep awake' });

    expect(() => mgr.releaseAllHoldsNow()).not.toThrow();
    expect(workReleaseNowCalls).toBe(1);
    expect(keepAwakeReleaseNowCalls).toBe(1);
    await mgr.dispose();
  });

  test('[MJ-PW-7] stop() clears owner/persist/battery state, gates keepAwakeActiveDemand on !stopped, and derives reason from active demand', async () => {
    let source: PowerSourceKind = 'ac';
    const mgr = new PowerManager({
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      writeConfig: () => {
        throw new Error('persist fail');
      },
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => source,
        inhibit: async (input) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...input.classes],
          deniedClasses: [],
          release: async () => undefined,
        }),
      },
    });
    await mgr.start();

    // 1. always-while-remote-enabled + remoteEnabled derives remote reason when idle
    await mgr.setPolicy({ mode: 'always-while-remote-enabled', remoteEnabled: true });
    expect(mgr.status().reason).toBe('remote access enabled (always-while-remote-enabled policy)');

    // 2. mode='manual' suppresses work-only reasons
    await mgr.setPolicy({ mode: 'manual', remoteEnabled: false });
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'turn hidden in manual' });
    expect(mgr.status().reason).toBeUndefined();

    // 3. mode='off' suppresses both lease & work reasons
    await mgr.acquireKeepAwake({ leaseId: 'l1', reason: 'lease hidden when off' });
    await mgr.setPolicy({ mode: 'off' });
    expect(mgr.status().reason).toBeUndefined();
    expect(mgr.status().keepAwake.enabled).toBe(false);

    // 4. Re-enable with battery block + persist failure, then stop() MUST clear all of them
    source = 'battery';
    await mgr.setPolicy({ mode: 'while-active', allowOnBattery: false });
    await mgr.setKeepAwake(true, { persist: true });
    expect(mgr.status().blockedByBattery).toBe(true);
    expect(mgr.status().keepAwake.note).toContain('could not be saved');

    await mgr.stop();
    const afterStop = mgr.status();
    expect(afterStop.blockedByBattery).toBe(false);
    expect(afterStop.keepAwake.enabled).toBe(false);
    expect(afterStop.keepAwake.state).toBe('off');
    expect(afterStop.keepAwake.note).toBeNull();
    expect(afterStop.reason).toBeUndefined();
  });

  test('[MJ-PW-8] reconcileAll() caps expired work signals against now - startedAt >= effectiveCapMs before evaluating hasLiveWork', async () => {
    let nowMs = 1_000;
    const fakeTimers = createFakeTimers();
    let releaseCount = 0;

    const mgr = new PowerManager({
      now: () => nowMs,
      timers: fakeTimers.timers,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      policy: { workInhibitMaxMinutes: 10 },
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (input) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...input.classes],
          deniedClasses: [],
          release: async () => {
            releaseCount += 1;
          },
        }),
      },
    });
    await mgr.start();

    mgr.holdWork('job-old', 'long job');
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);

    // Advance clock past 10-minute cap WITHOUT firing the work-cap timer,
    // then trigger reconcileAll() via a policy update -> expired signal MUST be capped immediately!
    nowMs += 11 * 60_000;
    await mgr.setPolicy({ allowOnBattery: true });

    expect(mgr.status().work.held).toBe(false);
    expect(mgr.status().work.capExpired).toBe(true);
    expect(releaseCount).toBe(1);
    await mgr.dispose();
  });

  test('[MJ-PW-9] tracks unclamped configured defaultLeaseTtlMs, resets reloadConfig to constructor baseline, and reads all keys before mutating', async () => {
    const backing = new Map<string, unknown>();
    let failOnKey: string | null = null;

    const mgr = new PowerManager({
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      policy: {
        mode: 'manual',
        workInhibitMaxMinutes: 45,
        defaultLeaseTtlMs: 3_600_000,
        maxLeaseTtlMs: 7_200_000,
      },
      readConfig: (key) => {
        if (failOnKey === key) throw new Error(`read failed on ${key}`);
        return backing.get(key);
      },
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async () => null,
      },
    });
    await mgr.start();

    // 1. Lowering maxLeaseTtlMs clamps defaultLeaseTtlMs; raising maxLeaseTtlMs restores unclamped default!
    await mgr.setPolicy({ maxLeaseTtlMs: 600_000 });
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(600_000);
    await mgr.setPolicy({ maxLeaseTtlMs: 7_200_000 });
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(3_600_000);

    // Same via applyConfigChange
    await mgr.applyConfigChange('power.maxLeaseTtlMs', 300_000);
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(300_000);
    await mgr.applyConfigChange('power.maxLeaseTtlMs', 5_000_000);
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(3_600_000);

    // 2. reloadConfig() with cleared backing keys resets to CONSTRUCTOR baseline, not DEFAULT_POWER_POLICY
    await mgr.setPolicy({ mode: 'while-active', workInhibitMaxMinutes: 90 });
    await mgr.reloadConfig();
    expect(mgr.getPolicy().mode).toBe('manual');
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(45);
    expect(mgr.getPolicy().defaultLeaseTtlMs).toBe(3_600_000);
    expect(mgr.getPolicy().maxLeaseTtlMs).toBe(7_200_000);
    expect(DEFAULT_POWER_POLICY.mode).toBe('while-active');

    // 3. reloadConfig() reads ALL keys before mutating: failure on final 'power.keepAwake' read leaves policy untouched!
    backing.set('power.mode', 'off');
    backing.set('power.workInhibitMaxMinutes', 15);
    failOnKey = 'power.keepAwake';
    await expect(mgr.reloadConfig()).rejects.toThrow('read failed on power.keepAwake');
    expect(mgr.getPolicy().mode).toBe('manual');
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(45);

    await mgr.dispose();
  });

  test('[MJ-PW-10] holdWork() records named holds while inhibitWhileWorking=false and activates once re-enabled', async () => {
    const mgr = new PowerManager({
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      policy: { inhibitWhileWorking: false },
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (input) => ({
          backend: 'systemd-inhibit',
          grantedClasses: [...input.classes],
          deniedClasses: [],
          release: async () => undefined,
        }),
      },
    });
    await mgr.start();

    mgr.holdWork('bg-task', 'background indexing');
    await mgr.flush();
    expect(mgr.status().workSignals.namedHolds).toEqual([{ id: 'bg-task', reason: 'background indexing' }]);
    expect(mgr.status().work.held).toBe(false);

    await mgr.setPolicy({ inhibitWhileWorking: true });
    expect(mgr.status().work.held).toBe(true);

    mgr.releaseWork('bg-task');
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    await mgr.dispose();
  });

  test('[MJ-PW-11] safeReleaseHandle isolates synchronous throws from handle.release() across reconcileAll, armWorkCap, and stop', async () => {
    const syncThrowHandle = (classes: readonly ('idle' | 'sleep' | 'handle-lid-switch')[]): PowerInhibitHandle => ({
      backend: 'systemd-inhibit',
      grantedClasses: [...classes],
      deniedClasses: [],
      release: () => {
        throw new Error('sync release failure');
      },
    });

    const mgr = new PowerManager({
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
      seam: {
        platform: 'linux-logind',
        isAvailable: async () => true,
        readPowerSource: async () => 'ac',
        inhibit: async (input) => syncThrowHandle(input.classes),
      },
    });
    await mgr.start();
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'work' });
    await mgr.acquireKeepAwake({ leaseId: 'l1', reason: 'keep awake' });

    // Mode switch triggers release() on both handles -> MUST NOT throw!
    await expect(mgr.setPolicy({ inhibitMode: 'delay' })).resolves.toBeDefined();
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().keepAwake.held).toBe(true);

    // Draining work + releasing lease -> MUST NOT throw!
    await expect(mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 't1' })).resolves.toBeDefined();
    await expect(mgr.releaseKeepAwake({ all: true })).resolves.toBeDefined();
    expect(mgr.status().active).toBe(false);

    // Re-acquire and stop() -> MUST NOT throw!
    await mgr.acquireKeepAwake({ leaseId: 'l2', reason: 'again' });
    await expect(mgr.stop()).resolves.toBeUndefined();
  });

  test('[MJ-PW-12] darwin seam forwards env/cwd into ps orphan reaping and dynamically reflects sleep class grant/deny across AC transitions', async () => {
    const seenOpts: Array<{ env?: Readonly<Record<string, string | undefined>> | undefined; cwd?: string | undefined }> = [];
    let powerSource: PowerSourceKind = 'ac';
    const spawned: Array<ReturnType<typeof createStubChild>> = [];

    const customEnv = { PATH: '/usr/bin', LANG: 'C' };
    const seam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'caffeinate' ? '/usr/bin/caffeinate' : null),
      readPowerSource: async () => powerSource,
      env: customEnv,
      cwd: '/tmp',
      startProbeMs: 0,
      runCommand: async (_argv, opts) => {
        seenOpts.push({ env: opts?.env, cwd: opts?.cwd });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
      spawnInhibitor: () => {
        const s = createStubChild(60000 + spawned.length, true);
        spawned.push(s);
        return s.handle;
      },
    });

    const mgr = new PowerManager({
      seam,
      policy: { allowOnBattery: true },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // 1. reapOrphans forwarded env and cwd into listDarwinProcesses -> runCommand
    expect(seenOpts).toHaveLength(1);
    expect(seenOpts[0]!.env).toBe(customEnv);
    expect(seenOpts[0]!.cwd).toBe('/tmp');

    // 2. Start on AC: both work and keepAwake grant 'sleep'
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'build' });
    await mgr.acquireKeepAwake({ leaseId: 'l1', reason: 'remote' });
    expect(mgr.status().work.grantedClasses).toEqual(['idle', 'sleep']);
    expect(mgr.status().work.deniedClasses).toEqual([]);
    expect(mgr.status().keepAwake.grantedClasses).toEqual(['idle', 'sleep']);
    expect(mgr.status().keepAwake.deniedClasses).toEqual(['handle-lid-switch']);

    // 3. Transition to battery (with allowOnBattery: true) -> 'sleep' moves to deniedClasses dynamically!
    powerSource = 'battery';
    // Trigger reconcileAll() via work signal update (or any reconcile)
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'build' });
    expect(mgr.status().powerSource).toBe('battery');
    expect(mgr.status().work.grantedClasses).toEqual(['idle']);
    expect(mgr.status().work.deniedClasses).toEqual(['sleep']);
    expect(mgr.status().keepAwake.grantedClasses).toEqual(['idle']);
    expect(mgr.status().keepAwake.deniedClasses).toEqual(['sleep', 'handle-lid-switch']);

    // 4. Transition back to AC -> 'sleep' returns to grantedClasses dynamically!
    powerSource = 'ac';
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 't1', reason: 'build' });
    expect(mgr.status().work.grantedClasses).toEqual(['idle', 'sleep']);
    expect(mgr.status().work.deniedClasses).toEqual([]);
    expect(mgr.status().keepAwake.grantedClasses).toEqual(['idle', 'sleep']);
    expect(mgr.status().keepAwake.deniedClasses).toEqual(['handle-lid-switch']);

    for (const s of spawned) s.exit(0);
    await mgr.dispose();
  });

  test('[MJ-PW-13] tightens effectiveLabel, deduplicates classes, guards/clears onLost on release, wraps immediate onLost in try/catch, and calls stopAllGracefully in markLost', async () => {
    const spawnedArgs: string[][] = [];
    const linuxStubs: Array<ReturnType<typeof createStubChild>> = [];

    const linuxSeam = createLinuxLogindSeam({
      who: 'GoodVibes',
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      startProbeMs: 0,
      spawnInhibitor: (_cmd, args) => {
        spawnedArgs.push([...args]);
        const stub = createStubChild(61000 + linuxStubs.length);
        linuxStubs.push(stub);
        return stub.handle;
      },
    });

    // 1. effectiveLabel tightening: 'GoodVibesEvil' must fall back to 'GoodVibes' (not match prefix without space)
    //    AND duplicate classes ['idle', 'idle', 'sleep'] must only spawn 2 children!
    const h1 = await linuxSeam.inhibit({
      classes: ['idle', 'idle', 'sleep', 'idle'],
      who: 'GoodVibesEvil',
      why: 'dedup test',
    });
    expect(h1).not.toBeNull();
    expect(spawnedArgs).toHaveLength(2);
    expect(h1!.grantedClasses).toEqual(['idle', 'sleep']);
    expect(spawnedArgs[0]!.some((a) => a.startsWith(`--who=GoodVibes [owner-pid ${process.pid}]`))).toBe(true);

    // 2. When child 0 dies unexpectedly, markLost stops sibling child 1 via stopAllGracefully() AND
    //    subsequent immediate onLost callback throwing is isolated in try/catch!
    let lostFired = 0;
    h1!.onLost?.(() => {
      lostFired += 1;
    });
    linuxStubs[0]!.exit(1);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(lostFired).toBe(1);
    expect(linuxStubs[1]!.kills).toContain('SIGTERM');

    // Immediate onLost after loss MUST isolate callback throws
    expect(() => {
      h1!.onLost?.(() => {
        throw new Error('immediate onLost boom');
      });
    }).not.toThrow();
    linuxStubs[1]!.exit(0);

    // 3. onLost registered AFTER release() must NOT fire (on both Linux and Darwin)
    const h2 = await linuxSeam.inhibit({ classes: ['idle'], who: 'GoodVibes work', why: 'release guard' });
    expect(h2).not.toBeNull();
    expect(spawnedArgs[2]!.some((a) => a.startsWith(`--who=GoodVibes work [owner-pid ${process.pid}]`))).toBe(true);
    let postReleaseLost = 0;
    const relStub = linuxStubs[2]!;
    const relP = h2!.release();
    relStub.exit(0);
    await relP;
    h2!.onLost?.(() => {
      postReleaseLost += 1;
    });
    expect(postReleaseLost).toBe(0);

    // Darwin duplicate classes + post-release onLost guard + immediate onLost throw isolation
    const darwinStubs: Array<ReturnType<typeof createStubChild>> = [];
    const darwinSeam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'caffeinate' ? '/usr/bin/caffeinate' : null),
      readPowerSource: async () => 'ac',
      startProbeMs: 0,
      spawnInhibitor: () => {
        const s = createStubChild(62000 + darwinStubs.length);
        darwinStubs.push(s);
        return s.handle;
      },
    });
    const dh = await darwinSeam.inhibit({
      classes: ['idle', 'idle', 'handle-lid-switch', 'handle-lid-switch'],
      who: 'GoodVibes',
      why: 'darwin dedup',
    });
    expect(dh!.grantedClasses).toEqual(['idle']);
    expect(dh!.deniedClasses).toEqual(['handle-lid-switch']);
    darwinStubs[0]!.exit(1);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(() => {
      dh!.onLost?.(() => {
        throw new Error('darwin immediate onLost boom');
      });
    }).not.toThrow();
  });

  test('[MJ-PW-14] KeepAwakeLeaseStore prunes expired leases before counting in release() and enforces configurable maxLeases while allowing renewals', () => {
    let nowMs = 10_000;
    const fakeTimers = createFakeTimers();
    const expiredNotifications: Array<readonly string[]> = [];

    expect(MAX_KEEP_AWAKE_LEASES).toBe(64);

    const store = new KeepAwakeLeaseStore({
      now: () => nowMs,
      timers: fakeTimers.timers,
      maxLeases: 2,
      onExpired: (ids) => {
        expiredNotifications.push(ids);
      },
    });

    // 1. Enforce maxLeases cap (2), allow renewal of existing lease
    store.acquire({ leaseId: 'a', ttlMs: 5_000 });
    store.acquire({ leaseId: 'b', ttlMs: 10_000 });
    expect(() => store.acquire({ leaseId: 'c', ttlMs: 5_000 })).toThrow(/lease limit \(2\) reached/i);
    // Renewal of 'a' MUST succeed at capacity
    const renewed = store.acquire({ leaseId: 'a', ttlMs: 5_000, reason: 'renewed' });
    expect(renewed.reason).toBe('renewed');

    // 2. Advance clock so 'a' expires (t=15_000) while 'b' is still live (expires at 20_000)
    nowMs = 15_000;
    // release('a') MUST prune 'a' as expired and return 0 (NOT 1!)
    expect(store.release('a')).toBe(0);
    expect(expiredNotifications).toEqual([['a']]);

    // Now 'b' is still live -> acquire 'c' (ttl 2_000 -> expires at 17_000), advance to 17_000 so 'c' expires
    store.acquire({ leaseId: 'c', ttlMs: 2_000 });
    nowMs = 17_000;
    // release() (all) MUST prune expired 'c' and return ONLY 1 (for live 'b', NOT 2!)
    expect(store.release()).toBe(1);
    expect(expiredNotifications).toEqual([['a'], ['c']]);

    store.dispose();
  });

  test('[MJ-PW-15] watchSleepEdge stops child when stopped during spawnWatcher, calls notifyOff when restart setTimer throws, and ClockJumpSleepDetector.checkNow() returns null when stopped', async () => {
    // 1. stop() called synchronously inside spawnWatcher() -> child is immediately killed and not leaked
    const spawnedDuringStop = createStubChild(70001);
    let stopRef: (() => void) | null = null;
    let firstSpawn = true;
    const stop1 = watchSleepEdge({
      label: 'dbus-monitor',
      spawnWatcher: () => {
        if (firstSpawn) {
          firstSpawn = false;
          // Simulate re-entrant stop before second spawn completes via restart
          const s = createStubChild(70000);
          return s.handle;
        }
        stopRef?.();
        return spawnedDuringStop.handle;
      },
      createLineHandler: () => () => undefined,
      restartBackoffMs: 0,
      timers: createFakeTimers().timers,
    });
    stopRef = stop1;
    // Also test direct stop inside initial spawnWatcher via a wrapper that sets stopped during restart:
    // Actually trigger direct re-entrant stop on restart!
    stop1();

    // Direct test with controllable timer firing restart where spawnWatcher triggers stop()
    const fakeTimers = createFakeTimers();
    const initialChild = createStubChild(70010);
    const secondChild = createStubChild(70011);
    let spawnIdx = 0;
    let stopHandle!: () => void;
    stopHandle = watchSleepEdge({
      label: 'dbus-monitor',
      spawnWatcher: () => {
        spawnIdx += 1;
        if (spawnIdx === 1) return initialChild.handle;
        stopHandle();
        return secondChild.handle;
      },
      createLineHandler: () => () => undefined,
      restartBackoffMs: 100,
      timers: fakeTimers.timers,
    });
    initialChild.exit(1);
    await Promise.resolve();
    fakeTimers.fireAll();
    expect(spawnIdx).toBe(2);
    expect(secondChild.kills).toContain('SIGTERM');
    secondChild.exit(0);

    // 2. Restart setTimer throws -> notifyOff is called with fallback reason
    const offReasons: string[] = [];
    const dyingChild = createStubChild(70020);
    let timerCallCount = 0;
    const stop2 = watchSleepEdge({
      label: 'dbus-monitor',
      spawnWatcher: () => dyingChild.handle,
      createLineHandler: () => () => undefined,
      onWatcherOff: (reason) => {
        offReasons.push(reason);
      },
      restartBackoffMs: 100,
      timers: {
        setTimeout: ((cb: () => void) => {
          timerCallCount += 1;
          if (timerCallCount === 1) {
            // healthy uptime timer succeeds
            return 1 as unknown as ReturnType<typeof setTimeout>;
          }
          // restart timer throws!
          void cb;
          throw new Error('restart timer failed');
        }) as typeof setTimeout,
        clearTimeout: (() => undefined) as typeof clearTimeout,
      },
    });
    dyingChild.exit(1);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(offReasons).toHaveLength(1);
    expect(offReasons[0]).toContain('could not schedule a restart');
    stop2();

    // 3. ClockJumpSleepDetector.checkNow() returns null and does not fire onWake after stop()
    let wallMs = 1_000;
    let monoNs = 0n;
    const wakes: PowerSleepEdgeEvent[] = [];
    const detector = createClockJumpSleepDetector({
      now: () => wallMs,
      hrtimeNs: () => monoNs,
      timers: createFakeTimers().timers,
      intervalMs: 5_000,
      jumpThresholdMs: 10_000,
      onWake: (ev) => {
        wakes.push(ev);
      },
    });
    detector.stop();
    wallMs += 60_000;
    monoNs += 1_000_000_000n;
    expect(detector.checkNow()).toBeNull();
    expect(wakes).toEqual([]);
  });

  test('[MJ-PW-16] createPowerModule() re-checks activeManager/lifecycleGen after onManagerReady(mgr) before registering RPCs and gates onManagerReady(null) on managerReadyNotified', async () => {
    const readyCalls: Array<PowerManager | null> = [];
    const registeredMethods: string[] = [];
    let mod!: ReturnType<typeof createPowerModule>;

    mod = createPowerModule(
      undefined,
      (mgr) => {
        readyCalls.push(mgr);
        if (mgr !== null) {
          // Synchronously dispose inside onManagerReady(mgr)!
          void mod.dispose?.();
        }
      },
      {
        managerOptions: {
          enableClockJump: false,
          registerProcessExitHooks: () => () => undefined,
          seam: {
            platform: 'linux-logind',
            isAvailable: async () => true,
            readPowerSource: async () => 'ac',
            inhibit: async () => null,
          },
        },
      },
    );

    // 1. Calling dispose() BEFORE setup() MUST NOT spuriously call onManagerReady(null)
    await mod.dispose?.();
    expect(readyCalls).toEqual([]);

    // 2. setup() where onManagerReady(mgr) synchronously triggers dispose() ->
    //    MUST NOT register any RPCs, and MUST notify [mgr, null] exactly once!
    await mod.setup({
      registerRpc: (def: { method: string }) => {
        registeredMethods.push(def.method);
      },
    } as unknown as Parameters<typeof mod.setup>[0]);

    expect(registeredMethods).toEqual([]);
    expect(readyCalls).toHaveLength(2);
    expect(readyCalls[0]).toBeInstanceOf(PowerManager);
    expect(readyCalls[1]).toBeNull();

    // 3. Calling dispose() again MUST NOT double-call onManagerReady(null)
    await mod.dispose?.();
    expect(readyCalls).toHaveLength(2);
  });
});
