import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  WorkSignalTracker,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
  type PowerSourceKind,
  type PowerTimerApi,
} from './index.ts';

interface ScheduledTask {
  readonly id: number;
  readonly runAt: number;
  readonly delayMs: number;
  readonly callback: () => void;
  cleared: boolean;
}

function createControllableTimers(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  const timers: PowerTimerApi = {
    setTimeout: ((cb: () => void, ms?: number) => {
      const id = nextId++;
      const delayMs = Math.max(0, ms ?? 0);
      tasks.set(id, {
        id,
        runAt: currentNow + delayMs,
        delayMs,
        callback: cb,
        cleared: false,
      });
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
    activeTasks: () => [...tasks.values()].filter((t) => !t.cleared),
    fireEarliestEarly: () => {
      const earliest = [...tasks.values()]
        .filter((t) => !t.cleared)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!earliest) return false;
      tasks.delete(earliest.id);
      earliest.callback();
      return true;
    },
    advanceBy: (ms: number) => {
      const target = currentNow + ms;
      while (true) {
        const due = [...tasks.values()]
          .filter((t) => !t.cleared && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
        if (!due) break;
        currentNow = Math.max(currentNow, due.runAt);
        tasks.delete(due.id);
        due.callback();
      }
      currentNow = target;
    },
  };
}

interface FakeHandle extends PowerInhibitHandle {
  readonly id: number;
  readonly who: string;
  released: boolean;
}

function createFakeSeam(initialPower: PowerSourceKind = 'ac') {
  const powerSource = initialPower;
  const createdHandles: FakeHandle[] = [];
  let seq = 0;

  const seam: PowerPlatformSeam = {
    platform: 'fake-r3-seam',
    isAvailable: async () => true,
    readPowerSource: async () => powerSource,
    inhibit: async (req) => {
      const id = ++seq;
      const handle: FakeHandle = {
        id,
        who: req.who,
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
    createdHandles,
    workHandles: () => createdHandles.filter((h) => h.who === 'GoodVibes work'),
  };
}

describe('mod-power R3 burn-down regressions', () => {
  test('[P2-1] setPolicy persists power.* via widened writeConfig, avoids split-brain with readConfig, hydrates on start(), and applies live config updates', async () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const backingConfig = new Map<string, unknown>([
      ['power.inhibitWhileWorking', true],
      ['power.workInhibitMaxMinutes', 30],
    ]);
    const writtenConfig: Array<{ readonly key: string; readonly value: unknown }> = [];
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

    const fakeSeam1 = createFakeSeam('ac');
    const fakeTimers1 = createControllableTimers(t0);

    // Manager 1: hydrates from backingConfig during start()
    const mgr1 = new PowerManager({
      seam: fakeSeam1.seam,
      timers: fakeTimers1.timers,
      now: fakeTimers1.now,
      readConfig: (k) => backingConfig.get(k),
      writeConfig: (k, v) => {
        writtenConfig.push({ key: k, value: v });
        backingConfig.set(k, v);
      },
      subscribeConfig,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr1.start();
    expect(mgr1.getPolicy().inhibitWhileWorking).toBe(true);
    expect(mgr1.getPolicy().workInhibitMaxMinutes).toBe(30);

    // Start a work signal -> held with 30m cap
    await mgr1.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-1', reason: 'build' });
    expect(mgr1.status().work.held).toBe(true);
    expect(mgr1.status().work.capMinutes).toBe(30);

    // Even if readConfig returns stale values (e.g. writeConfig fails or doesn't immediately reflect),
    // setPolicy() MUST be the single source of truth!
    const staleReadSeam = createFakeSeam('ac');
    const staleMgr = new PowerManager({
      seam: staleReadSeam.seam,
      timers: createControllableTimers(t0).timers,
      now: () => t0,
      readConfig: (k) => (k === 'power.inhibitWhileWorking' ? true : k === 'power.workInhibitMaxMinutes' ? 120 : undefined),
      writeConfig: () => {
        throw new Error('simulated config write error');
      },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await staleMgr.start();
    expect(staleMgr.getPolicy().workInhibitMaxMinutes).toBe(120);

    await staleMgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-s', reason: 'stale test' });
    expect(staleMgr.status().work.held).toBe(true);

    // setPolicy disables inhibitWhileWorking and sets cap=15 -> MUST NOT be overridden by stale readConfig!
    await staleMgr.setPolicy({ inhibitWhileWorking: false, workInhibitMaxMinutes: 15 });
    expect(staleMgr.status().work.held).toBe(false);
    expect(staleMgr.status().work.capMinutes).toBe(15);
    staleMgr.holdWork('named-1', 'should be ignored while inhibitWhileWorking=false');
    await staleMgr.flush();
    expect(staleMgr.status().work.held).toBe(false);
    await staleMgr.dispose();

    // Now test persistence + restart hydration on mgr1 -> mgr2
    await mgr1.setPolicy({ inhibitWhileWorking: false, workInhibitMaxMinutes: 12 });
    expect(mgr1.status().work.held).toBe(false);
    expect(mgr1.status().work.capMinutes).toBe(12);
    expect(backingConfig.get('power.inhibitWhileWorking')).toBe(false);
    expect(backingConfig.get('power.workInhibitMaxMinutes')).toBe(12);
    expect(writtenConfig).toContainEqual({ key: 'power.inhibitWhileWorking', value: false });
    expect(writtenConfig).toContainEqual({ key: 'power.workInhibitMaxMinutes', value: 12 });

    // Live subscribeConfig notification re-enables inhibitWhileWorking and updates cap
    for (const cb of subscribers.get('power.inhibitWhileWorking') ?? []) cb(true);
    for (const cb of subscribers.get('power.workInhibitMaxMinutes') ?? []) cb(8);
    await mgr1.flush();
    expect(mgr1.status().work.held).toBe(true);
    expect(mgr1.status().work.capMinutes).toBe(8);
    expect(mgr1.status().work.capExpiresAt).toBe(t0 + 8 * min);

    // Public applyConfigChange() & reloadConfig() for daemon settings.set push
    await mgr1.applyConfigChange('power.workInhibitMaxMinutes', 20);
    expect(mgr1.status().work.capMinutes).toBe(20);

    backingConfig.set('power.inhibitWhileWorking', false);
    backingConfig.set('power.workInhibitMaxMinutes', 45);
    await mgr1.reloadConfig();
    expect(mgr1.getPolicy().inhibitWhileWorking).toBe(false);
    expect(mgr1.getPolicy().workInhibitMaxMinutes).toBe(45);
    expect(mgr1.status().work.held).toBe(false);

    await mgr1.dispose();

    // Manager 2 restarts against the same persisted config and hydrates cleanly
    const mgr2 = new PowerManager({
      seam: createFakeSeam('ac').seam,
      timers: createControllableTimers(t0).timers,
      now: () => t0,
      readConfig: (k) => backingConfig.get(k),
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr2.start();
    expect(mgr2.getPolicy().inhibitWhileWorking).toBe(false);
    expect(mgr2.getPolicy().workInhibitMaxMinutes).toBe(45);
    await mgr2.dispose();
  });

  test('[P2-2] re-arms workCapTimer when earliest signal finishes, avoids premature OS inhibitor drop/respawn, and trims releaseWork(id)', async () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createControllableTimers(t0);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      policy: { workInhibitMaxMinutes: 10 },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // 1. Signal A starts at t=0 (deadline t0 + 10m), Signal B starts at t=5m (deadline t0 + 15m)
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-A', reason: 'turn A' });
    expect(fakeSeam.workHandles().length).toBe(1);
    const firstHandle = fakeSeam.workHandles()[0]!;

    fakeTimers.advanceBy(5 * min);
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-B', reason: 'turn B' });
    expect(fakeSeam.workHandles().length).toBe(1);

    // 2. Signal A finishes at t=6m -> reconcileAll MUST re-arm workCapTimer to t0 + 15m!
    fakeTimers.advanceBy(1 * min);
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 'turn-A' });
    expect(mgr.status().work.capExpiresAt).toBe(t0 + 15 * min);

    // Advance past t0 + 10m (old Signal A deadline) -> ZERO drop, ZERO respawn!
    fakeTimers.advanceBy(5 * min); // now t0 + 11m
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().work.heldSince).toBe(t0);
    expect(firstHandle.released).toBe(false);
    expect(fakeSeam.workHandles().length).toBe(1);

    // 3. Spurious early timer fire when newlyCapped === 0 MUST NOT drop or respawn workHandle!
    const fired = fakeTimers.fireEarliestEarly();
    expect(fired).toBe(true);
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().work.heldSince).toBe(t0);
    expect(firstHandle.released).toBe(false);
    expect(fakeSeam.workHandles().length).toBe(1);

    // 4. Advance to t0 + 15m -> Signal B actually hits its 10m cap and inhibitor releases cleanly
    fakeTimers.advanceBy(4 * min); // now t0 + 15m
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    expect(firstHandle.released).toBe(true);
    expect(mgr.status().work.capExpired).toBe(true);

    // Clear turn-B so we can test named hold untrimmed releaseWork(id)
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 'turn-B' });

    // 5. Untrimmed releaseWork('  job-1  ') clears BOTH namedHolds AND cappedWork!
    mgr.holdWork('  job-1  ', 'long running job');
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);

    // Let job-1 hit its 10m cap -> 'job-1' enters cappedWork
    fakeTimers.advanceBy(10 * min);
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    expect(mgr.status().work.capExpired).toBe(true);

    // Release with surrounding whitespace -> must remove 'job-1' from cappedWork too!
    mgr.releaseWork('  job-1  ');
    await mgr.flush();
    expect(mgr.status().work.capExpired).toBe(false);

    // Re-holding 'job-1' later MUST acquire work inhibitor (not stuck in cappedWork!)
    mgr.holdWork('job-1', 'fresh job-1 run');
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);

    // Sibling check: WorkSignalTracker.getNamedStartedAt trims IDs consistently
    const tracker = new WorkSignalTracker(() => t0);
    tracker.holdNamed('  task-x  ', 'task x');
    expect(tracker.getNamedStartedAt('  task-x  ')).toBe(t0);
    expect(tracker.getNamedStartedAt('task-x')).toBe(t0);

    await mgr.dispose();
  });
});
