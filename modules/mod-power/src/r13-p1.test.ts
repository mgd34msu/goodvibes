import { describe, expect, test } from 'bun:test';
import {
  SLEEP_WATCH_DEFAULT_HEALTHY_UPTIME_MS,
  watchSleepEdge,
  type PowerChildHandle,
  type PowerTimerApi,
} from './index.ts';

interface ScheduledTimer {
  readonly id: number;
  readonly delayMs: number;
  readonly fireAt: number;
  readonly fn: () => void;
  unrefCount: number;
}

interface FakeTimerHarness {
  readonly timers: PowerTimerApi;
  readonly scheduled: ScheduledTimer[];
  readonly clearedIds: number[];
  readonly activeTimers: () => readonly ScheduledTimer[];
  readonly activeCount: () => number;
  readonly now: () => number;
  advanceBy(ms: number): void;
}

function createFakeTimers(initialNow = 1_700_000_000_000): FakeTimerHarness {
  let currentNow = initialNow;
  let nextId = 1;
  const pending = new Map<number, ScheduledTimer>();
  const scheduled: ScheduledTimer[] = [];
  const clearedIds: number[] = [];

  const fakeSetTimeout = ((fn: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    const delayMs = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const entry: ScheduledTimer = {
      id,
      delayMs,
      fireAt: currentNow + delayMs,
      fn,
      unrefCount: 0,
    };
    pending.set(id, entry);
    scheduled.push(entry);
    return {
      [Symbol.toPrimitive]: () => id,
      unref: () => {
        entry.unrefCount += 1;
        return undefined;
      },
      ref: () => undefined,
      hasRef: () => false,
      refresh: () => undefined,
    } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const fakeClearTimeout = ((handle: ReturnType<typeof setTimeout>): void => {
    const id = Number(handle);
    if (pending.delete(id)) {
      clearedIds.push(id);
    }
  }) as unknown as typeof clearTimeout;

  const drainReady = (): void => {
    while (true) {
      let nextEntry: ScheduledTimer | null = null;
      for (const entry of pending.values()) {
        if (entry.fireAt <= currentNow) {
          if (!nextEntry || entry.fireAt < nextEntry.fireAt || (entry.fireAt === nextEntry.fireAt && entry.id < nextEntry.id)) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      pending.delete(nextEntry.id);
      nextEntry.fn();
    }
  };

  return {
    timers: { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout },
    scheduled,
    clearedIds,
    activeTimers: () => [...pending.values()],
    activeCount: () => pending.size,
    now: () => currentNow,
    advanceBy: (ms: number) => {
      currentNow += ms;
      drainReady();
    },
  };
}

interface StubChildController {
  readonly handle: PowerChildHandle;
  readonly killedSignals: Array<number | NodeJS.Signals | undefined>;
  pushStdout(text: string): void;
  closeStdout(): void;
  exit(code?: number): void;
  rejectExit(err: Error): void;
}

function createStubChild(pid = 42424): StubChildController {
  let resolveExit!: (code: number) => void;
  let rejectExitFn!: (err: Error) => void;
  const exited = new Promise<number>((resolve, reject) => {
    resolveExit = resolve;
    rejectExitFn = reject;
  });
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let streamClosed = false;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      streamCtrl = controller;
    },
  });
  const encoder = new TextEncoder();
  const killedSignals: Array<number | NodeJS.Signals | undefined> = [];
  let finished = false;

  const closeStdout = (): void => {
    if (streamClosed) return;
    streamClosed = true;
    try {
      streamCtrl?.close();
    } catch {
      // ignore already-closed stream
    }
  };

  const exit = (code = 0): void => {
    if (finished) return;
    finished = true;
    closeStdout();
    resolveExit(code);
  };

  const rejectExit = (err: Error): void => {
    if (finished) return;
    finished = true;
    closeStdout();
    rejectExitFn(err);
  };

  return {
    handle: {
      pid,
      stdout,
      exited,
      kill: (sig) => {
        killedSignals.push(sig);
        exit(0);
      },
    },
    killedSignals,
    pushStdout: (text) => {
      if (!streamClosed) {
        streamCtrl?.enqueue(encoder.encode(text));
      }
    },
    closeStdout,
    exit,
    rejectExit,
  };
}

/** Flush queued microtasks so stream readers and `.exited` continuations settle deterministically. */
async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('Milestone J R13 P1-1 — watchSleepEdge healthy-uptime restart reset', () => {
  test('startup stdout banners followed by immediate exit still exhaust maxRestarts with exponential backoff and invoke onWatcherOff', async () => {
    const fakeTimers = createFakeTimers();
    const spawned: StubChildController[] = [];
    const seenLines: string[] = [];
    const offReasons: string[] = [];

    const banners = [
      'Filtering the log data using "subsystem == \\"com.apple.powerd\\""',
      'Monitoring bus message stream.',
      'signal time=1700000000.000 sender=org.freedesktop.DBus -> destination=:1.42 serial=2 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameAcquired',
      'Monitoring bus message stream.',
    ];

    const stop = watchSleepEdge({
      label: 'dbus-monitor',
      maxRestarts: 3,
      restartBackoffMs: 100,
      healthyUptimeMs: 30_000,
      timers: fakeTimers.timers,
      spawnWatcher: () => {
        const stub = createStubChild(6000 + spawned.length);
        spawned.push(stub);
        return stub.handle;
      },
      createLineHandler: () => (line) => {
        seenLines.push(line);
      },
      onWatcherOff: (reason) => offReasons.push(reason),
    });

    const expectedBackoffs = [100, 200, 400];

    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(spawned).toHaveLength(attempt + 1);
      // Healthy-uptime timer is armed and unref'd on every launch
      const activeBeforeExit = fakeTimers.activeTimers();
      expect(activeBeforeExit).toHaveLength(1);
      expect(activeBeforeExit[0]!.delayMs).toBe(30_000);
      expect(activeBeforeExit[0]!.unrefCount).toBe(1);

      const child = spawned[attempt]!;
      const banner = banners[attempt]!;
      child.pushStdout(`${banner}\n`);
      await flushMicrotasks();

      // Non-vacuous proof that the startup banner line was genuinely read before exit
      expect(seenLines).toHaveLength(attempt + 1);
      expect(seenLines[attempt]).toBe(banner);

      // Child exits immediately after emitting its startup banner
      child.exit(1);
      await flushMicrotasks();

      if (attempt < 3) {
        expect(offReasons).toHaveLength(0);
        // Healthy-uptime timer was cleared; only the exponential backoff restart timer remains
        const activeAfterExit = fakeTimers.activeTimers();
        expect(activeAfterExit).toHaveLength(1);
        expect(activeAfterExit[0]!.delayMs).toBe(expectedBackoffs[attempt]!);
        expect(activeAfterExit[0]!.unrefCount).toBe(1);

        // Must not respawn 1ms early
        fakeTimers.advanceBy(expectedBackoffs[attempt]! - 1);
        expect(spawned).toHaveLength(attempt + 1);

        // Respawns on the exact backoff boundary
        fakeTimers.advanceBy(1);
        expect(spawned).toHaveLength(attempt + 2);
      } else {
        // Retry budget exhausted even though every child emitted stdout output
        expect(offReasons).toHaveLength(1);
        expect(offReasons[0]).toContain('dbus-monitor');
        expect(fakeTimers.activeCount()).toBe(0);
      }
    }

    // No further respawns even after advancing far into the future
    fakeTimers.advanceBy(120_000);
    expect(spawned).toHaveLength(4);
    expect(offReasons).toHaveLength(1);
    expect(fakeTimers.activeCount()).toBe(0);

    stop();
  });

  test('staying alive continuously past healthyUptimeMs resets restart budget and backoff for a later transient crash', async () => {
    const fakeTimers = createFakeTimers();
    const spawned: StubChildController[] = [];
    const offReasons: string[] = [];

    const stop = watchSleepEdge({
      label: 'busctl',
      maxRestarts: 2,
      restartBackoffMs: 100,
      healthyUptimeMs: 5_000,
      timers: fakeTimers.timers,
      spawnWatcher: () => {
        const stub = createStubChild(7000 + spawned.length);
        spawned.push(stub);
        return stub.handle;
      },
      createLineHandler: () => () => undefined,
      onWatcherOff: (reason) => offReasons.push(reason),
    });

    // Crash #1 -> restarts = 1, backoff = 100ms
    spawned[0]!.pushStdout('Monitoring bus message stream.\n');
    await flushMicrotasks();
    spawned[0]!.exit(1);
    await flushMicrotasks();
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(100);
    fakeTimers.advanceBy(100);
    expect(spawned).toHaveLength(2);

    // Crash #2 -> restarts = 2 (now at maxRestarts), backoff = 200ms
    spawned[1]!.pushStdout('Monitoring bus message stream.\n');
    await flushMicrotasks();
    spawned[1]!.exit(1);
    await flushMicrotasks();
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(200);
    fakeTimers.advanceBy(200);
    expect(spawned).toHaveLength(3);

    // Child #3 stays alive continuously past healthyUptimeMs (5_000ms)
    fakeTimers.advanceBy(4_999);
    expect(fakeTimers.activeCount()).toBe(1);
    fakeTimers.advanceBy(1);
    expect(fakeTimers.activeCount()).toBe(0);

    // Later transient crash gets fresh restart budget (restarts reset to 0) and fresh 100ms backoff
    spawned[2]!.exit(1);
    await flushMicrotasks();
    expect(offReasons).toHaveLength(0);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(100);

    // Advance 100ms -> Child #4 spawns
    fakeTimers.advanceBy(100);
    expect(spawned).toHaveLength(4);

    // Child #4 crashes immediately -> restarts = 2, backoff = 200ms
    spawned[3]!.pushStdout('Monitoring bus message stream.\n');
    await flushMicrotasks();
    spawned[3]!.exit(1);
    await flushMicrotasks();
    expect(offReasons).toHaveLength(0);
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(200);

    // Advance 200ms -> Child #5 spawns and crashes immediately -> exhausts fresh budget -> onWatcherOff
    fakeTimers.advanceBy(200);
    expect(spawned).toHaveLength(5);
    spawned[4]!.exit(1);
    await flushMicrotasks();
    expect(offReasons).toHaveLength(1);
    expect(fakeTimers.activeCount()).toBe(0);

    stop();
  });

  test('stopping the watcher, spawn failures, and child exit rejection all clear healthy-uptime and restart timers cleanly', async () => {
    // 1. Stop before healthyUptimeMs fires
    {
      const fakeTimers = createFakeTimers();
      const child = createStubChild(8001);
      const stop = watchSleepEdge({
        label: 'log stream',
        timers: fakeTimers.timers,
        spawnWatcher: () => child.handle,
        createLineHandler: () => () => undefined,
      });

      expect(fakeTimers.activeCount()).toBe(1);
      const healthyTimer = fakeTimers.activeTimers()[0]!;
      expect(healthyTimer.delayMs).toBe(SLEEP_WATCH_DEFAULT_HEALTHY_UPTIME_MS);
      expect(healthyTimer.unrefCount).toBe(1);

      fakeTimers.advanceBy(SLEEP_WATCH_DEFAULT_HEALTHY_UPTIME_MS - 1);
      expect(fakeTimers.activeCount()).toBe(1);

      stop();
      expect(fakeTimers.activeCount()).toBe(0);
      expect(fakeTimers.clearedIds).toContain(healthyTimer.id);

      fakeTimers.advanceBy(60_000);
      expect(fakeTimers.activeCount()).toBe(0);
    }

    // 2. Spawn failure on respawn leaves zero timers and notifies off once
    {
      const fakeTimers = createFakeTimers();
      const offReasons: string[] = [];
      const firstChild = createStubChild(8002);
      let calls = 0;

      const stop = watchSleepEdge({
        label: 'dbus-monitor',
        restartBackoffMs: 50,
        healthyUptimeMs: 10_000,
        timers: fakeTimers.timers,
        spawnWatcher: () => {
          calls += 1;
          if (calls === 1) return firstChild.handle;
          throw new Error('ENOENT');
        },
        createLineHandler: () => () => undefined,
        onWatcherOff: (reason) => offReasons.push(reason),
      });

      firstChild.exit(1);
      await flushMicrotasks();
      expect(fakeTimers.activeCount()).toBe(1);
      expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(50);

      fakeTimers.advanceBy(50);
      expect(offReasons).toHaveLength(1);
      expect(fakeTimers.activeCount()).toBe(0);

      stop();
    }

    // 3. Rejected child.exited clears healthyUptimeTimer cleanly and notifies off once
    {
      const fakeTimers = createFakeTimers();
      const offReasons: string[] = [];
      const child = createStubChild(8003);

      const stop = watchSleepEdge({
        label: 'dbus-monitor',
        healthyUptimeMs: 10_000,
        timers: fakeTimers.timers,
        spawnWatcher: () => child.handle,
        createLineHandler: () => () => undefined,
        onWatcherOff: (reason) => offReasons.push(reason),
      });

      expect(fakeTimers.activeCount()).toBe(1);
      child.rejectExit(new Error('waitpid failed'));
      await flushMicrotasks();

      expect(fakeTimers.activeCount()).toBe(0);
      expect(offReasons).toHaveLength(1);

      stop();
    }
  });

  test('restartBackoffMs === 0 schedules respawn asynchronously via setTimer(..., 0) rather than synchronously recursing', async () => {
    const fakeTimers = createFakeTimers();
    const spawned: StubChildController[] = [];
    const offReasons: string[] = [];

    const stop = watchSleepEdge({
      label: 'dbus-monitor',
      maxRestarts: 3,
      restartBackoffMs: 0,
      healthyUptimeMs: 5_000,
      timers: fakeTimers.timers,
      spawnWatcher: () => {
        const stub = createStubChild(9000 + spawned.length);
        spawned.push(stub);
        return stub.handle;
      },
      createLineHandler: () => () => undefined,
      onWatcherOff: (reason) => offReasons.push(reason),
    });

    expect(spawned).toHaveLength(1);

    // Exit child #1: respawn MUST NOT happen synchronously inside child.exited
    spawned[0]!.exit(1);
    await flushMicrotasks();
    expect(spawned).toHaveLength(1);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(0);
    expect(fakeTimers.activeTimers()[0]!.unrefCount).toBe(1);

    // Firing the 0ms timer spawns child #2
    fakeTimers.advanceBy(0);
    expect(spawned).toHaveLength(2);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(5_000);

    // Exit child #2, then stop() before the 0ms restart timer fires -> cleanly cancelled
    spawned[1]!.exit(1);
    await flushMicrotasks();
    expect(spawned).toHaveLength(2);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.activeTimers()[0]!.delayMs).toBe(0);

    stop();
    expect(fakeTimers.activeCount()).toBe(0);

    fakeTimers.advanceBy(100);
    expect(spawned).toHaveLength(2);
    expect(offReasons).toHaveLength(0);
  });
});
