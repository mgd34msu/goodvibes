import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import {
  BATTERY_POLICY_BLOCK_NOTE,
  DEFAULT_POWER_POLICY,
  LID_SWITCH_HONEST_SPLIT,
  MAX_LEASE_TTL_MS,
  PowerManager,
  SleepEdgeCoordinator,
  buildPowerChildEnv,
  caffeinateArgs,
  createClockJumpSleepDetector,
  createDarwinCaffeinateSeam,
  createLinuxLogindSeam,
  createLinuxPrepareForSleepParser,
  createPowerModule,
  createUnavailablePowerSeam,
  darwinSleepEdgeFromLogLine,
  darwinSleepWatchArgs,
  defaultPowerChildSpawner,
  detectLinuxPowerCapabilities,
  extractDarwinSleepWatchOwner,
  linuxInhibitChildArgs,
  linuxSleepMonitorArgs,
  linuxSleepWatchOwnerMatchRule,
  parsePmsetPowerSource,
  parsePsElapsedSeconds,
  pidIsOwnedAndAlive,
  readLinuxPowerSource,
  reapOrphanedDarwinSleepWatchers,
  reapOrphanedLinuxPowerChildren,
  watchSleepEdge,
  type PowerChildHandle,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
  type PowerSleepEdgeEvent,
  type PowerSourceKind,
  type PowerTimerApi,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

/** Wait for a file to appear using fs.watch with an inotify-drop safety check. */
function waitForFile(dir: string, filename: string): Promise<string> {
  const target = join(dir, filename);
  if (existsSync(target)) {
    return Promise.resolve(readFileSync(target, 'utf8'));
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;
    const check = (): void => {
      if (settled || !existsSync(target)) return;
      settled = true;
      try { watcher?.close(); } catch { /* ignore */ }
      if (interval !== null) clearInterval(interval);
      try {
        resolve(readFileSync(target, 'utf8'));
      } catch (err) {
        reject(err);
      }
    };
    try {
      watcher = watch(dir, check);
    } catch {
      // Fallback when Linux inotify instance limits are hit under parallel test load
    }
    interval = setInterval(check, 15);
    (interval as unknown as { unref?: () => void }).unref?.();
    check();
  });
}

/** Deterministic fake timer harness for testing TTL expiry, work caps, and backoff without clock waits. */
interface FakeTimerHarness {
  readonly timers: PowerTimerApi;
  readonly activeCount: () => number;
  readonly now: () => number;
  advanceBy(ms: number): void;
  setNow(ms: number): void;
}

function createFakeTimers(initialNow = 1_700_000_000_000): FakeTimerHarness {
  let currentNow = initialNow;
  let nextId = 1;
  const pending = new Map<number, { readonly fireAt: number; readonly fn: () => void }>();

  const fakeSetTimeout = ((fn: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    const delay = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0;
    pending.set(id, { fireAt: currentNow + delay, fn });
    return {
      [Symbol.toPrimitive]: () => id,
      unref: () => undefined,
      ref: () => undefined,
      hasRef: () => false,
      refresh: () => undefined,
    } as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;

  const fakeClearTimeout = ((handle: ReturnType<typeof setTimeout>): void => {
    const id = Number(handle);
    pending.delete(id);
  }) as unknown as typeof clearTimeout;

  const drainReady = (): void => {
    while (true) {
      let nextEntry: readonly [number, { readonly fireAt: number; readonly fn: () => void }] | null = null;
      for (const entry of pending.entries()) {
        if (entry[1].fireAt <= currentNow) {
          if (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt) {
            nextEntry = entry;
          }
        }
      }
      if (!nextEntry) break;
      pending.delete(nextEntry[0]);
      nextEntry[1].fn();
    }
  };

  return {
    timers: { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout },
    activeCount: () => pending.size,
    now: () => currentNow,
    advanceBy: (ms: number) => {
      currentNow += ms;
      drainReady();
    },
    setNow: (ms: number) => {
      currentNow = ms;
    },
  };
}

/** Controllable in-memory child handle for fast seam/watcher tests. */
interface StubChildController {
  readonly handle: PowerChildHandle;
  readonly killedSignals: Array<number | NodeJS.Signals | undefined>;
  pushStdout(text: string): void;
  closeStdout(): void;
  exit(code?: number): void;
}

function createStubChild(pid = 42424): StubChildController {
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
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
    try { streamCtrl?.close(); } catch { /* ignore */ }
  };

  const exit = (code = 0): void => {
    if (finished) return;
    finished = true;
    closeStdout();
    resolveExit(code);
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
    pushStdout: (text: string) => {
      if (!streamClosed) {
        streamCtrl?.enqueue(encoder.encode(text));
      }
    },
    closeStdout,
    exit,
  };
}

/** Controllable in-memory platform seam for PowerManager policy/work-signal/lease tests. */
interface FakeSeamController {
  readonly seam: PowerPlatformSeam;
  readonly inhibitCalls: Array<{
    readonly classes: readonly PowerInhibitClass[];
    readonly who: string;
    readonly why: string;
    readonly mode?: 'block' | 'delay' | undefined;
  }>;
  readonly activeHandles: Set<{
    readonly releaseCount: () => number;
    readonly triggerLost: () => void;
  }>;
  readonly releaseTotal: () => number;
  readonly watcherStartedCount: () => number;
  readonly watcherStoppedCount: () => number;
  setPowerSource(source: PowerSourceKind): void;
  setDeniedClasses(classes: readonly PowerInhibitClass[]): void;
  setRefuseAll(refuse: boolean): void;
  emitPrepareForSleep(sleeping: boolean): void;
}

function createFakeSeam(initialPowerSource: PowerSourceKind = 'ac'): FakeSeamController {
  let powerSource: PowerSourceKind = initialPowerSource;
  let deniedSet = new Set<PowerInhibitClass>();
  let refuseAll = false;
  let totalReleases = 0;
  let watcherStarts = 0;
  let watcherStops = 0;
  let sleepCb: ((sleeping: boolean, source?: 'dbus' | 'log-stream') => void) | null = null;
  const inhibitCalls: FakeSeamController['inhibitCalls'] = [];
  const activeHandles: FakeSeamController['activeHandles'] = new Set();

  const seam: PowerPlatformSeam = {
    platform: 'linux-logind',
    isAvailable: async () => !refuseAll,
    readPowerSource: async () => powerSource,
    reapOrphans: async () => 0,
    inhibit: async (input) => {
      inhibitCalls.push({
        classes: [...input.classes],
        who: input.who,
        why: input.why,
        mode: input.mode,
      });
      if (refuseAll) return null;
      const granted = input.classes.filter((c) => !deniedSet.has(c));
      const denied = input.classes.filter((c) => deniedSet.has(c));
      if (granted.length === 0) return null;

      let releases = 0;
      let released = false;
      let lost = false;
      const lostListeners: Array<() => void> = [];

      const tracker = {
        releaseCount: () => releases,
        triggerLost: () => {
          if (released || lost) return;
          lost = true;
          activeHandles.delete(tracker);
          for (const fn of lostListeners.splice(0)) fn();
        },
      };
      activeHandles.add(tracker);

      const handle: PowerInhibitHandle = {
        backend: 'systemd-inhibit',
        grantedClasses: granted,
        deniedClasses: denied,
        release: async () => {
          if (released) return;
          released = true;
          releases += 1;
          totalReleases += 1;
          activeHandles.delete(tracker);
        },
        releaseNow: () => {
          if (released) return;
          released = true;
          releases += 1;
          totalReleases += 1;
          activeHandles.delete(tracker);
        },
        onLost: (cb) => {
          if (lost) cb();
          else lostListeners.push(cb);
        },
      };
      return handle;
    },
    onPrepareForSleep: (cb) => {
      watcherStarts += 1;
      sleepCb = cb;
      return () => {
        watcherStops += 1;
        if (sleepCb === cb) sleepCb = null;
      };
    },
  };

  return {
    seam,
    inhibitCalls,
    activeHandles,
    releaseTotal: () => totalReleases,
    watcherStartedCount: () => watcherStarts,
    watcherStoppedCount: () => watcherStops,
    setPowerSource: (s) => { powerSource = s; },
    setDeniedClasses: (classes) => { deniedSet = new Set(classes); },
    setRefuseAll: (r) => { refuseAll = r; },
    emitPrepareForSleep: (sleeping) => { sleepCb?.(sleeping, 'dbus'); },
  };
}

describe('mod-power: contained OS backends & env sanitization', () => {
  test('buildPowerChildEnv strips daemon secrets and injection vars while keeping D-Bus vars', () => {
    const clean = buildPowerChildEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/owner',
      DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/run/dbus/system_bus_socket',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      OPENAI_API_KEY: 'placeholder-not-a-real-key',
      DAEMON_AUTH_SECRET: 'placeholder-daemon-secret',
      GOODVIBES_TOKEN: 'placeholder-gv-token',
      DATABASE_PASSWORD: 'placeholder-db-pass',
      CUSTOM_PRIVATE_STATE: 'must-not-leak',
      LD_PRELOAD: '/tmp/evil.so',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      BUN_OPTIONS: '--preload=/tmp/evil.ts',
    });

    expect(clean['PATH']).toBe('/usr/bin:/bin');
    expect(clean['DBUS_SYSTEM_BUS_ADDRESS']).toBe('unix:path=/run/dbus/system_bus_socket');
    expect(clean['DBUS_SESSION_BUS_ADDRESS']).toBe('unix:path=/run/user/1000/bus');
    expect(clean['XDG_RUNTIME_DIR']).toBe('/run/user/1000');
    expect(clean['OPENAI_API_KEY']).toBeUndefined();
    expect(clean['DAEMON_AUTH_SECRET']).toBeUndefined();
    expect(clean['GOODVIBES_TOKEN']).toBeUndefined();
    expect(clean['DATABASE_PASSWORD']).toBeUndefined();
    expect(clean['CUSTOM_PRIVATE_STATE']).toBeUndefined();
    expect(clean['LD_PRELOAD']).toBeUndefined();
    expect(clean['NODE_OPTIONS']).toBeUndefined();
    expect(clean['BUN_OPTIONS']).toBeUndefined();
  });

  test('Linux logind spawns real contained stub inhibitor with sanitized env, exact flags, and graceful SIGTERM teardown', async () => {
    const dir = makeTempDir('gv-power-linux-stub-');
    const stubBin = join(dir, 'fake-systemd-inhibit.mjs');
    const startedFile = 'started.json';
    const stoppedFile = 'stopped.txt';

    const script = [
      `#!${process.execPath}`,
      `import { renameSync, writeFileSync } from 'node:fs';`,
      `const dir = ${JSON.stringify(dir)};`,
      `if (process.argv.includes('--list')) { process.exit(0); }`,
      `const keepOpen = setInterval(() => {}, 60_000);`,
      `process.on('SIGTERM', () => {`,
      `  clearInterval(keepOpen);`,
      `  writeFileSync(dir + '/stopped.tmp', 'SIGTERM');`,
      `  renameSync(dir + '/stopped.tmp', dir + '/${stoppedFile}');`,
      `  process.exit(0);`,
      `});`,
      `const payload = JSON.stringify({ argv: process.argv.slice(2), env: process.env });`,
      `writeFileSync(dir + '/started.tmp', payload);`,
      `renameSync(dir + '/started.tmp', dir + '/${startedFile}');`,
    ].join('\n');
    writeFileSync(stubBin, script, 'utf8');
    chmodSync(stubBin, 0o755);

    const startedPromise = waitForFile(dir, startedFile);
    const stoppedPromise = waitForFile(dir, stoppedFile);

    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? stubBin : null),
      spawnInhibitor: defaultPowerChildSpawner,
      cwd: dir,
      startProbeMs: 0,
      env: {
        PATH: process.env['PATH'],
        DBUS_SYSTEM_BUS_ADDRESS: 'unix:path=/run/dbus/system_bus_socket',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDG_RUNTIME_DIR: '/run/user/1000',
        OPENAI_API_KEY: 'placeholder-secret-must-not-appear',
        DAEMON_SECRET_TOKEN: 'placeholder-token-must-not-appear',
        LD_PRELOAD: '/tmp/blocked.so',
      },
    });

    expect(await seam.isAvailable()).toBe(true);

    const handle = await seam.inhibit({
      classes: ['sleep'],
      who: 'GoodVibes',
      why: 'Overnight build',
      mode: 'delay',
    });
    expect(handle).not.toBeNull();
    expect(handle!.backend).toBe('systemd-inhibit');
    expect(handle!.grantedClasses).toEqual(['sleep']);
    expect(handle!.deniedClasses).toEqual([]);

    const startedRaw = await startedPromise;
    const started = JSON.parse(startedRaw) as { argv: string[]; env: Record<string, string> };

    expect(started.argv).toEqual([
      '--what=sleep',
      `--who=GoodVibes [owner-pid ${process.pid}]`,
      '--why=Overnight build',
      '--mode=delay',
      '--no-ask-password',
      'cat',
    ]);
    // Stamps owner PID env for orphan/PID-recycling checks
    expect(started.env['GOODVIBES_POWER_OWNER_PID']).toBe(String(process.pid));
    // Preserves non-secret D-Bus vars
    expect(started.env['DBUS_SYSTEM_BUS_ADDRESS']).toBe('unix:path=/run/dbus/system_bus_socket');
    expect(started.env['DBUS_SESSION_BUS_ADDRESS']).toBe('unix:path=/run/user/1000/bus');
    expect(started.env['XDG_RUNTIME_DIR']).toBe('/run/user/1000');
    // Strips all daemon secrets and dynamic-linker injection vars
    expect(started.env['OPENAI_API_KEY']).toBeUndefined();
    expect(started.env['DAEMON_SECRET_TOKEN']).toBeUndefined();
    expect(started.env['LD_PRELOAD']).toBeUndefined();

    await handle!.release();
    expect(await stoppedPromise).toBe('SIGTERM');
  });

  test('macOS caffeinate spawns real contained stub inhibitor with -i -s -d -w <pid>, sanitized env, and graceful teardown', async () => {
    const dir = makeTempDir('gv-power-darwin-stub-');
    const stubBin = join(dir, 'fake-caffeinate.mjs');
    const startedFile = 'caffeinate-started.json';
    const stoppedFile = 'caffeinate-stopped.txt';

    const script = [
      `#!${process.execPath}`,
      `import { renameSync, writeFileSync } from 'node:fs';`,
      `const dir = ${JSON.stringify(dir)};`,
      `const keepOpen = setInterval(() => {}, 60_000);`,
      `process.on('SIGTERM', () => {`,
      `  clearInterval(keepOpen);`,
      `  writeFileSync(dir + '/stopped.tmp', 'SIGTERM');`,
      `  renameSync(dir + '/stopped.tmp', dir + '/${stoppedFile}');`,
      `  process.exit(0);`,
      `});`,
      `writeFileSync(dir + '/started.tmp', JSON.stringify({ argv: process.argv.slice(2), env: process.env }));`,
      `renameSync(dir + '/started.tmp', dir + '/${startedFile}');`,
    ].join('\n');
    writeFileSync(stubBin, script, 'utf8');
    chmodSync(stubBin, 0o755);

    const startedPromise = waitForFile(dir, startedFile);
    const stoppedPromise = waitForFile(dir, stoppedFile);

    const seam = createDarwinCaffeinateSeam({
      caffeinatePath: stubBin,
      fileExists: (p) => p === stubBin,
      readPowerSource: async () => 'ac',
      spawnInhibitor: defaultPowerChildSpawner,
      cwd: dir,
      startProbeMs: 0,
      env: {
        PATH: process.env['PATH'],
        HOME: dir,
        ANTHROPIC_API_KEY: 'placeholder-never-leaks',
        DAEMON_ADMIN_TOKEN: 'placeholder-never-leaks',
      },
    });

    expect(await seam.isAvailable()).toBe(true);
    const handle = await seam.inhibit({
      classes: ['idle', 'sleep', 'handle-lid-switch'],
      who: 'GoodVibes',
      why: 'Remote session',
      preventDisplaySleep: true,
    });
    expect(handle).not.toBeNull();
    expect(handle!.backend).toBe('caffeinate');
    expect(handle!.grantedClasses).toEqual(['idle', 'sleep']);
    expect(handle!.deniedClasses).toEqual(['handle-lid-switch']);

    const started = JSON.parse(await startedPromise) as { argv: string[]; env: Record<string, string> };
    expect(started.argv).toEqual(['-i', '-s', '-d', '-w', String(process.pid)]);
    expect(started.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(started.env['DAEMON_ADMIN_TOKEN']).toBeUndefined();

    await handle!.release();
    expect(await stoppedPromise).toBe('SIGTERM');

    // On battery, macOS caffeinate honestly reports `sleep` as denied while granting `idle`
    const batteryChild = createStubChild();
    const batterySeam = createDarwinCaffeinateSeam({
      caffeinatePath: stubBin,
      fileExists: (p) => p === stubBin,
      readPowerSource: async () => 'battery',
      spawnInhibitor: () => batteryChild.handle,
      startProbeMs: 0,
    });
    const battHandle = await batterySeam.inhibit({
      classes: ['idle', 'sleep', 'handle-lid-switch'],
      who: 'GoodVibes',
      why: 'On battery test',
    });
    expect(battHandle!.grantedClasses).toEqual(['idle']);
    expect(battHandle!.deniedClasses).toEqual(['sleep', 'handle-lid-switch']);
    await battHandle!.release();
  });

  test('Linux logind gracefully degrades when binaries or D-Bus are unavailable (containers/headless)', async () => {
    const caps = detectLinuxPowerCapabilities(() => null);
    expect(caps.systemdInhibitPath).toBeNull();
    expect(caps.monitorTool).toBeNull();

    const seamNoBin = createLinuxLogindSeam({ whichFn: () => null });
    expect(await seamNoBin.isAvailable()).toBe(false);
    expect(await seamNoBin.inhibit({ classes: ['sleep'], who: 'GoodVibes', why: 'test' })).toBeNull();

    const seamNoDbus = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async () => ({ exitCode: 1, stdout: '', stderr: 'Failed to connect to bus', timedOut: false }),
    });
    expect(await seamNoDbus.isAvailable()).toBe(false);

    const unavailable = createUnavailablePowerSeam('headless container');
    expect(unavailable.platform).toBe('unavailable (headless container)');
    expect(await unavailable.isAvailable()).toBe(false);
    expect(await unavailable.inhibit({ classes: ['idle'], who: 'GoodVibes', why: 'test' })).toBeNull();
  });

  test('orphan reapers kill only dead-owner stamped children and spare live owners and third-party tools', async () => {
    const killedLinux: number[] = [];
    const linuxReaped = await reapOrphanedLinuxPowerChildren('GoodVibes', {
      selfPid: 500,
      listProcesses: () => [
        { pid: 1001, args: 'systemd-inhibit --what=sleep --who=GoodVibes [owner-pid 999] --why=work sleep infinity' },
        { pid: 1002, args: 'systemd-inhibit --what=idle --who=GoodVibes [owner-pid 777] --why=work sleep infinity' },
        { pid: 1003, args: 'systemd-inhibit --what=sleep --who=other-app [owner-pid 999] sleep infinity' },
        { pid: 1004, args: "dbus-monitor --system type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep' member='GoodvibesSleepWatchOwner999'" },
        { pid: 1005, args: "busctl --system monitor --match=PrepareForSleep --match=GoodvibesSleepWatchOwner999" },
      ],
      isAlive: (pid) => pid === 777,
      kill: (pid) => { killedLinux.push(pid); },
    });
    expect(linuxReaped).toBe(3);
    expect(killedLinux).toEqual([1001, 1004, 1005]);

    const killedDarwin: number[] = [];
    const darwinReaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: 500,
      listProcesses: () => [
        { pid: 2001, args: '/usr/bin/log stream --style ndjson --predicate GoodvibesSleepWatchOwner888' },
        { pid: 2002, args: '/usr/bin/log stream --style ndjson --predicate GoodvibesSleepWatchOwner777' },
        { pid: 2003, args: '/usr/bin/log stream --style ndjson --predicate unrelated' },
      ],
      isAlive: (pid) => pid === 777,
      kill: (pid) => { killedDarwin.push(pid); },
    });
    expect(darwinReaped).toBe(1);
    expect(killedDarwin).toEqual([2001]);
  });

  test('helpers parse pmset power source, caffeinate args, and macOS kernel log stream transitions accurately', () => {
    expect(parsePmsetPowerSource("Now drawing from 'AC Power'\n -InternalBattery-0 100%")).toBe('ac');
    expect(parsePmsetPowerSource("Now drawing from 'Battery Power'\n -InternalBattery-0 72%")).toBe('battery');
    expect(parsePmsetPowerSource("Now drawing from 'UPS Power'")).toBe('ups');
    expect(parsePmsetPowerSource('unexpected output')).toBe('unknown');

    expect(caffeinateArgs(['idle', 'sleep'], 1234)).toEqual(['-i', '-s', '-w', '1234']);
    expect(caffeinateArgs(['idle', 'handle-lid-switch'], 1234, { preventDisplaySleep: true })).toEqual(['-i', '-d', '-w', '1234']);

    expect(darwinSleepEdgeFromLogLine('Filtering the log data using "process == kernel"')).toBeNull();
    expect(darwinSleepEdgeFromLogLine(JSON.stringify({ eventMessage: 'PMRD: System Sleep' }))).toBe(true);
    expect(darwinSleepEdgeFromLogLine(JSON.stringify({ eventMessage: 'System SafeSleep' }))).toBe(true);
    expect(darwinSleepEdgeFromLogLine(JSON.stringify({ eventMessage: 'PMRD: System Wake' }))).toBe(false);
    expect(darwinSleepEdgeFromLogLine(JSON.stringify({ eventMessage: 'System SafeSleep Wake' }))).toBe(false);
    expect(darwinSleepEdgeFromLogLine('{not valid json')).toBeNull();
  });
});

describe('mod-power: sleep-edge watcher & monotonic clock-jump detector', () => {
  test('parses real stub gdbus monitor PrepareForSleep(true/false) signals and cleans up child on unsubscribe', async () => {
    const dir = makeTempDir('gv-power-gdbus-stub-');
    const stubGdbus = join(dir, 'fake-gdbus.mjs');
    const stoppedFile = 'monitor-stopped.txt';

    const script = [
      `#!${process.execPath}`,
      `import { renameSync, writeFileSync } from 'node:fs';`,
      `const dir = ${JSON.stringify(dir)};`,
      `const keepOpen = setInterval(() => {}, 60_000);`,
      `process.on('SIGTERM', () => {`,
      `  clearInterval(keepOpen);`,
      `  writeFileSync(dir + '/stopped.tmp', 'STOPPED');`,
      `  renameSync(dir + '/stopped.tmp', dir + '/${stoppedFile}');`,
      `  process.exit(0);`,
      `});`,
      `process.stdout.write('/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)\\n');`,
      `process.stdout.write('/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (false,)\\n');`,
    ].join('\n');
    writeFileSync(stubGdbus, script, 'utf8');
    chmodSync(stubGdbus, 0o755);

    const stoppedPromise = waitForFile(dir, stoppedFile);

    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'gdbus' ? stubGdbus : null),
      spawnMonitor: defaultPowerChildSpawner,
      cwd: dir,
    });

    const events: PowerSleepEdgeEvent[] = [];
    let resolveBoth!: () => void;
    const bothReceived = new Promise<void>((resolve) => {
      resolveBoth = resolve;
    });

    const coordinator = new SleepEdgeCoordinator({
      seam,
      enableClockJump: false,
      debounceMs: 0,
    });
    coordinator.subscribe({
      onBeforeSleep: (ev) => { events.push(ev); },
      onWake: (ev) => {
        events.push(ev);
        if (events.length >= 2) resolveBoth();
      },
    });

    coordinator.start();
    await bothReceived;
    await coordinator.flush();

    expect(events).toHaveLength(2);
    expect(events[0]!.kind).toBe('before-sleep');
    expect(events[0]!.source).toBe('dbus');
    expect(events[1]!.kind).toBe('wake');
    expect(events[1]!.source).toBe('dbus');
    expect(coordinator.getHistory()).toHaveLength(2);

    coordinator.stop();
    expect(await stoppedPromise).toBe('STOPPED');
  });

  test('parses dbus-monitor and busctl monitor PrepareForSleep formats cleanly', () => {
    const edges: boolean[] = [];
    const parse = createLinuxPrepareForSleepParser((sleeping) => edges.push(sleeping));

    // dbus-monitor format
    parse('signal time=1700.1 sender=:1.2 -> destination=(null) interface=org.freedesktop.login1.Manager; member=PrepareForSleep');
    parse('   boolean true');
    parse('signal time=1705.2 sender=:1.2 -> destination=(null) interface=org.freedesktop.login1.Manager; member=PrepareForSleep');
    parse('   boolean false');

    // busctl monitor format
    parse('‣ Type=signal  Endian=l  Flags=1  Version=1 Cookie=42');
    parse('  Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep');
    parse('  MESSAGE "b" {');
    parse('          BOOLEAN true;');
    parse('  };');
    parse('  Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep');
    parse('  b false');

    expect(edges).toEqual([true, false, true, false]);
  });

  test('watchSleepEdge enforces bounded restart backoff and invokes onWatcherOff when budget is exhausted', async () => {
    const fakeTimers = createFakeTimers();
    const spawned: StubChildController[] = [];
    const offReasons: string[] = [];

    const stop = watchSleepEdge({
      label: 'dbus-monitor',
      maxRestarts: 2,
      restartBackoffMs: 100,
      timers: fakeTimers.timers,
      spawnWatcher: () => {
        const stub = createStubChild(5000 + spawned.length);
        spawned.push(stub);
        return stub.handle;
      },
      createLineHandler: () => () => undefined,
      onWatcherOff: (reason) => offReasons.push(reason),
    });

    expect(spawned).toHaveLength(1);
    spawned[0]!.exit(1);
    await Promise.resolve();
    fakeTimers.advanceBy(100);
    expect(spawned).toHaveLength(2);

    spawned[1]!.exit(1);
    await Promise.resolve();
    fakeTimers.advanceBy(200);
    expect(spawned).toHaveLength(3);

    spawned[2]!.exit(1);
    await Promise.resolve();
    expect(offReasons).toHaveLength(1);
    expect(offReasons[0]).toContain('dbus-monitor');

    stop();
  });

  test('monotonic vs wall-clock detector catches Linux suspend divergence, macOS wall jumps, and ignores NTP rollback', () => {
    const fakeTimers = createFakeTimers(1_700_000_000_000);
    let monoNs = 10_000_000_000n;
    const wakes: PowerSleepEdgeEvent[] = [];

    const detector = createClockJumpSleepDetector({
      intervalMs: 5_000,
      jumpThresholdMs: 15_000,
      now: fakeTimers.now,
      hrtimeNs: () => monoNs,
      timers: fakeTimers.timers,
      onWake: (ev) => wakes.push(ev),
    });

    // Normal 5s tick: wall +5s, monotonic +5s -> no wake
    fakeTimers.setNow(fakeTimers.now() + 5_000);
    monoNs += 5_000_000_000n;
    expect(detector.checkNow()).toBeNull();
    expect(wakes).toHaveLength(0);

    // Backward NTP clock adjustment: wall -30s -> ignored
    fakeTimers.setNow(fakeTimers.now() - 30_000);
    monoNs += 5_000_000_000n;
    expect(detector.checkNow()).toBeNull();
    expect(wakes).toHaveLength(0);

    // Linux suspend: wall jumps +60s while monotonic pauses (+100ms)
    fakeTimers.setNow(fakeTimers.now() + 60_000);
    monoNs += 100_000_000n;
    const linuxWake = detector.checkNow();
    expect(linuxWake).not.toBeNull();
    expect(linuxWake!.kind).toBe('wake');
    expect(linuxWake!.source).toBe('clock-jump');
    expect(linuxWake!.jumpMs).toBeGreaterThanOrEqual(59_000);

    // macOS/Windows suspend: both wall and monotonic jump +45s past 5s interval
    fakeTimers.setNow(fakeTimers.now() + 45_000);
    monoNs += 45_000_000_000n;
    const macWake = detector.checkNow();
    expect(macWake).not.toBeNull();
    expect(macWake!.jumpMs).toBeGreaterThanOrEqual(40_000);

    expect(wakes).toHaveLength(2);
    detector.stop();
    expect(detector.active).toBe(false);
    expect(fakeTimers.activeCount()).toBe(0);
  });

  test('SleepEdgeCoordinator debounces duplicate wake signals, isolates failing listeners, and bounds history', async () => {
    let nowMs = 1_700_000_000_000;
    const coordinator = new SleepEdgeCoordinator({
      enableClockJump: false,
      debounceMs: 2_000,
      maxListeners: 2,
      maxHistory: 3,
      now: () => nowMs,
    });

    const healthyWakes: PowerSleepEdgeEvent[] = [];
    coordinator.subscribe({
      onWake: () => { throw new Error('broken listener'); },
    });
    coordinator.subscribe({
      onWake: (ev) => { healthyWakes.push(ev); },
    });

    // Listener cap enforced
    expect(() => coordinator.subscribe({ onWake: () => undefined })).toThrow(/listener limit/);

    // First wake fires; duplicate within 2000ms debounce window is dropped
    expect(await coordinator.recordAndDispatch({ kind: 'wake', timestamp: nowMs, source: 'dbus' })).toBe(true);
    expect(await coordinator.recordAndDispatch({ kind: 'wake', timestamp: nowMs + 500, source: 'clock-jump', jumpMs: 30_000 })).toBe(false);
    expect(healthyWakes).toHaveLength(1);

    // Past debounce window -> fires and caps history to maxHistory=3
    nowMs += 5_000;
    await coordinator.recordAndDispatch({ kind: 'before-sleep', timestamp: nowMs, source: 'dbus' });
    nowMs += 5_000;
    await coordinator.recordAndDispatch({ kind: 'wake', timestamp: nowMs, source: 'dbus' });
    nowMs += 5_000;
    await coordinator.recordAndDispatch({ kind: 'before-sleep', timestamp: nowMs, source: 'dbus' });

    const history = coordinator.getHistory();
    expect(history).toHaveLength(3);
    expect(history[0]!.kind).toBe('before-sleep');
    expect(history[2]!.timestamp).toBe(nowMs);
  });
});

describe('mod-power: work signals, remote policy, battery/AC, TTL leases & lazy module', () => {
  test('reads Linux /sys/class/power_supply fixtures accurately (AC, battery, UPS, unknown)', () => {
    const acDir = makeTempDir('gv-ps-ac-');
    mkdirSync(join(acDir, 'AC0'));
    writeFileSync(join(acDir, 'AC0', 'type'), 'Mains\n');
    writeFileSync(join(acDir, 'AC0', 'online'), '1\n');
    mkdirSync(join(acDir, 'BAT0'));
    writeFileSync(join(acDir, 'BAT0', 'type'), 'Battery\n');
    expect(readLinuxPowerSource(acDir)).toBe('ac');

    const battDir = makeTempDir('gv-ps-batt-');
    mkdirSync(join(battDir, 'AC0'));
    writeFileSync(join(battDir, 'AC0', 'type'), 'Mains\n');
    writeFileSync(join(battDir, 'AC0', 'online'), '0\n');
    mkdirSync(join(battDir, 'BAT0'));
    writeFileSync(join(battDir, 'BAT0', 'type'), 'Battery\n');
    expect(readLinuxPowerSource(battDir)).toBe('battery');

    const upsDir = makeTempDir('gv-ps-ups-');
    mkdirSync(join(upsDir, 'UPS0'));
    writeFileSync(join(upsDir, 'UPS0', 'type'), 'UPS\n');
    writeFileSync(join(upsDir, 'UPS0', 'online'), '1\n');
    expect(readLinuxPowerSource(upsDir)).toBe('ups');

    const emptyDir = makeTempDir('gv-ps-empty-');
    expect(readLinuxPowerSource(emptyDir)).toBe('unknown');
    expect(readLinuxPowerSource(join(emptyDir, 'missing'))).toBe('unknown');
  });

  test('work-signal refcounting holds across overlapping turns/remote/cluster/schedules and releases only when drained', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createFakeTimers();
    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    expect(mgr.status().active).toBe(false);

    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-1', reason: 'Turn 1 running' });
    expect(mgr.status().active).toBe(true);
    expect(mgr.status().workSignals.activeTurns).toBe(1);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Overlapping signals must NOT spawn duplicate work inhibitors
    await mgr.setWorkSignal({ signal: 'activeRemoteSessions', action: 'increment', id: 'remote-1' });
    await mgr.setWorkSignal({ signal: 'activeClusterWork', action: 'set', count: 2 });
    await mgr.setWorkSignal({ signal: 'activeSchedules', action: 'increment', id: 'sched-1' });
    expect(mgr.status().workSignals.totalActive).toBe(5);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Draining partial work keeps the inhibitor held
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 'turn-1' });
    await mgr.setWorkSignal({ signal: 'activeRemoteSessions', action: 'decrement', id: 'remote-1' });
    await mgr.setWorkSignal({ signal: 'activeClusterWork', action: 'set', count: 0 });
    expect(mgr.status().active).toBe(true);
    expect(fakeSeam.releaseTotal()).toBe(0);

    // Draining the final schedule releases the OS inhibitor cleanly
    await mgr.setWorkSignal({ signal: 'activeSchedules', action: 'decrement', id: 'sched-1' });
    expect(mgr.status().active).toBe(false);
    expect(mgr.status().workSignals.totalActive).toBe(0);
    expect(fakeSeam.releaseTotal()).toBe(1);

    await mgr.dispose();
  });

  test('named work holds (holdWork / releaseWork) and setWorkSignal compose cleanly and release when last work drains', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createFakeTimers();

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    mgr.holdWork('turn:t-1', 'turn t-1 running');
    mgr.holdWork('run:r-1', 'scheduled run r-1');
    await mgr.flush();
    expect(mgr.status().active).toBe(true);
    expect(mgr.status().workSignals.namedHolds).toHaveLength(2);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Idempotent duplicate holdWork does not duplicate entries or acquire extra inhibitors
    mgr.holdWork('turn:t-1', 'turn t-1 updated reason');
    await mgr.flush();
    expect(mgr.status().workSignals.namedHolds).toHaveLength(2);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Mixing category work signal with named hold keeps inhibitor held until both drain
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'cat-1', reason: 'category turn' });
    mgr.releaseWork('turn:t-1');
    mgr.releaseWork('run:r-1');
    await mgr.flush();
    expect(mgr.status().workSignals.namedHolds).toHaveLength(0);
    expect(mgr.status().workSignals.activeTurns).toBe(1);
    expect(mgr.status().active).toBe(true);
    expect(fakeSeam.releaseTotal()).toBe(0);

    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 'cat-1' });
    expect(mgr.status().active).toBe(false);
    expect(mgr.status().workSignals.totalActive).toBe(0);
    expect(fakeSeam.releaseTotal()).toBe(1);

    await mgr.dispose();
  });

  test('remote keep-awake policies (off, while-active, always-while-remote-enabled, manual) and battery/AC enforcement', async () => {
    const fakeSeam = createFakeSeam('ac');
    fakeSeam.setDeniedClasses(['handle-lid-switch']);
    const fakeTimers = createFakeTimers();

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // 1. always-while-remote-enabled holds keep-awake when remoteEnabled is true even with 0 work
    await mgr.setPolicy({ mode: 'always-while-remote-enabled', remoteEnabled: true });
    let st = mgr.status();
    expect(st.active).toBe(true);
    expect(st.keepAwake.state).toBe('held-partial');
    expect(st.keepAwake.note).toBe(LID_SWITCH_HONEST_SPLIT);

    // 2. Switching to battery with allowOnBattery=false pauses inhibition honestly
    fakeSeam.setPowerSource('battery');
    await mgr.setPolicy({ allowOnBattery: false });
    st = mgr.status();
    expect(st.active).toBe(false);
    expect(st.blockedByBattery).toBe(true);
    expect(st.powerSource).toBe('battery');
    expect(st.keepAwake.note).toBe(BATTERY_POLICY_BLOCK_NOTE);

    // 3. Enabling allowOnBattery=true resumes inhibition on battery
    await mgr.setPolicy({ allowOnBattery: true });
    st = mgr.status();
    expect(st.active).toBe(true);
    expect(st.blockedByBattery).toBe(false);

    // 4. Policy 'off' releases everything even while remoteEnabled and turns are active
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 2 });
    await mgr.setPolicy({ mode: 'off' });
    st = mgr.status();
    expect(st.active).toBe(false);
    expect(fakeSeam.activeHandles.size).toBe(0);

    // 5. Policy 'manual' ignores automatic work signals, inhibits ONLY for explicit leases
    await mgr.setPolicy({ mode: 'manual' });
    expect(mgr.status().active).toBe(false);

    await mgr.acquireKeepAwake({ leaseId: 'ops-1', reason: 'Manual deploy window', ttlMs: 30_000 });
    expect(mgr.status().active).toBe(true);
    expect(mgr.status().leases).toHaveLength(1);

    await mgr.releaseKeepAwake({ leaseId: 'ops-1' });
    expect(mgr.status().active).toBe(false);

    await mgr.dispose();
  });

  test('bounded TTL lease expiry, idempotent renewal, 24h cap, and automatic OS release on expiry', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createFakeTimers(1_700_000_000_000);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // TTL above 24h is clamped to MAX_LEASE_TTL_MS
    const first = await mgr.acquireKeepAwake({
      leaseId: 'deploy-1',
      reason: 'Long migration',
      ttlMs: MAX_LEASE_TTL_MS * 3,
    });
    expect(first.lease.ttlMs).toBe(MAX_LEASE_TTL_MS);
    expect(first.status.active).toBe(true);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Idempotent renewal updates reason & shortens TTL without spawning a second OS inhibitor
    fakeTimers.advanceBy(5_000);
    const renewed = await mgr.acquireKeepAwake({
      leaseId: 'deploy-1',
      reason: 'Renewed migration',
      ttlMs: 10_000,
    });
    expect(renewed.lease.reason).toBe('Renewed migration');
    expect(renewed.lease.ttlMs).toBe(10_000);
    expect(renewed.lease.createdAt).toBe(first.lease.createdAt);
    expect(fakeSeam.inhibitCalls).toHaveLength(1);

    // Advance past 10s expiry -> timer fires, lease pruned, OS inhibitor released
    fakeTimers.advanceBy(10_001);
    await mgr.flush();
    expect(mgr.listKeepAwakeLeases()).toHaveLength(0);
    expect(mgr.status().active).toBe(false);
    expect(fakeSeam.releaseTotal()).toBe(1);
    expect(fakeTimers.activeCount()).toBe(0);

    await mgr.dispose();
  });

  test('strictly lazy defineModule allocates zero resources while disabled, serves full RPC surface with redaction & Zod validation, and cleans up on dispose', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createFakeTimers();
    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: true,
      clockJumpIntervalMs: 5_000,
      registerProcessExitHooks: () => () => undefined,
    });

    let readyArg: PowerManager | null | undefined;
    const mod = createPowerModule(mgr, (m) => { readyArg = m; });

    // Before setup(): strictly lazy — zero watchers, zero timers, zero inhibitors!
    expect(fakeSeam.watcherStartedCount()).toBe(0);
    expect(fakeTimers.activeCount()).toBe(0);
    expect(fakeSeam.inhibitCalls).toHaveLength(0);
    expect(readyArg).toBeUndefined();

    const rpcs = new Map<string, RpcMethodRegistration<unknown, unknown>>();
    const ctx: ModuleContext = {
      registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
        rpcs.set(reg.method, reg as unknown as RpcMethodRegistration<unknown, unknown>);
      },
      publishEvent: () => ({} as EventEnvelope),
    };

    await mod.setup(ctx);
    expect(readyArg).toBe(mgr);
    expect(fakeSeam.watcherStartedCount()).toBe(1);
    expect(fakeTimers.activeCount()).toBe(1); // clock-jump detector timer

    // Verify all required RPCs and risk classes
    const expectedMethods: ReadonlyArray<readonly [string, 'read' | 'admin']> = [
      ['power.status', 'read'],
      ['power.keepAwake.acquire', 'admin'],
      ['power.keepAwake.release', 'admin'],
      ['power.keepAwake.list', 'read'],
      ['power.keepAwake.set', 'admin'],
      ['power.policy.get', 'read'],
      ['power.policy.set', 'admin'],
      ['power.sleepHistory', 'read'],
      ['power.workSignal.set', 'admin'],
    ];
    for (const [method, riskClass] of expectedMethods) {
      const reg = rpcs.get(method);
      expect(reg).toBeDefined();
      expect(reg!.riskClass).toBe(riskClass);
    }

    const callRpc = async (method: string, rawInput?: unknown): Promise<unknown> => {
      const reg = rpcs.get(method)!;
      const parsed = reg.inputSchema.parse(rawInput);
      return reg.handler(parsed);
    };

    // Zod rejects TTL > 24h
    expect(() => rpcs.get('power.keepAwake.acquire')!.inputSchema.parse({ ttlMs: MAX_LEASE_TTL_MS + 1 })).toThrow();

    // Acquire lease with sensitive Bearer value in reason -> redacted via @goodvibes/redaction
    const acquired = (await callRpc('power.keepAwake.acquire', {
      leaseId: 'rpc-1',
      reason: 'Deploying with Authorization: Bearer supersecretvalue12345',
      ttlMs: 60_000,
    })) as { lease: { reason: string }; status: { active: boolean } };
    expect(acquired.status.active).toBe(true);
    expect(acquired.lease.reason).not.toContain('supersecretvalue12345');

    const listed = (await callRpc('power.keepAwake.list')) as { leases: ReadonlyArray<{ id: string }> };
    expect(listed.leases).toHaveLength(1);
    expect(listed.leases[0]!.id).toBe('rpc-1');

    // Policy get/set
    const polBefore = (await callRpc('power.policy.get')) as typeof DEFAULT_POWER_POLICY;
    expect(polBefore.mode).toBe('while-active');
    await callRpc('power.policy.set', { allowOnBattery: true, remoteEnabled: true });
    const polAfter = (await callRpc('power.policy.get')) as typeof DEFAULT_POWER_POLICY;
    expect(polAfter.allowOnBattery).toBe(true);
    expect(polAfter.remoteEnabled).toBe(true);

    // Work signal RPC
    await callRpc('power.workSignal.set', { signal: 'activeRemoteSessions', action: 'set', count: 3 });
    const statusNow = (await callRpc('power.status')) as { workSignals: { activeRemoteSessions: number } };
    expect(statusNow.workSignals.activeRemoteSessions).toBe(3);

    // Sleep history RPC
    fakeSeam.emitPrepareForSleep(true);
    await mgr.flush();
    const historyRes = (await callRpc('power.sleepHistory', { limit: 5 })) as { events: readonly PowerSleepEdgeEvent[] };
    expect(historyRes.events).toHaveLength(1);
    expect(historyRes.events[0]!.kind).toBe('before-sleep');

    // Dispose cleans up watcher, timers, and all OS inhibitors
    await mod.dispose?.();
    expect(readyArg).toBeNull();
    expect(fakeSeam.watcherStoppedCount()).toBe(1);
    expect(fakeSeam.activeHandles.size).toBe(0);
    expect(fakeTimers.activeCount()).toBe(0);
  });
});

describe('mod-power: Cycle 8 hardening (#44, #45, #58, #59)', () => {
  test('#44: Linux sleep monitor omits unrestricted org.goodvibes.SleepWatch match rule and parser fails closed on spoofed lines', () => {
    const dbusArgs = linuxSleepMonitorArgs('dbus-monitor', 4242);
    expect(dbusArgs).toHaveLength(2);
    expect(dbusArgs.some((arg) => arg.includes('org.goodvibes.SleepWatch'))).toBe(false);
    expect(dbusArgs[1]).toContain("sender='org.freedesktop.login1'");

    const busctlArgs = linuxSleepMonitorArgs('busctl', 4242);
    expect(busctlArgs.some((arg) => arg.includes('org.goodvibes.SleepWatch'))).toBe(false);
    expect(busctlArgs.some((arg) => arg.includes("sender='org.freedesktop.login1'"))).toBe(true);

    // Legacy exported helper itself is pinned to login1 sender + path
    const legacyRule = linuxSleepWatchOwnerMatchRule(4242);
    expect(legacyRule).toContain("sender='org.freedesktop.login1'");
    expect(legacyRule).toContain("path='/org/freedesktop/login1'");

    const edges: boolean[] = [];
    const parse = createLinuxPrepareForSleepParser((sleeping) => edges.push(sleeping));

    // Spoofed / fail-open attempts MUST all be ignored
    parse('PrepareForSleep (true,)');
    parse('org.freedesktop.login1.Manager.PrepareForSleep (true,)');
    parse('/org/evil/object: org.freedesktop.login1.Manager.PrepareForSleep (true,)');
    parse('/org/freedesktop/login1: org.evil.Manager.PrepareForSleep (true,)');
    parse('   /org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)');
    parse('   string "member=PrepareForSleep"');
    parse('   boolean true');
    parse('signal time=1 sender=:1.99 -> destination=(null) member=PrepareForSleep');
    parse('   boolean true');
    parse('signal time=1 sender=:1.99 -> destination=(null) path=/org/evil; interface=org.freedesktop.login1.Manager; member=PrepareForSleep');
    parse('   boolean true');
    parse('‣ Type=method_call  Endian=l  Flags=1  Version=1 Cookie=1');
    parse('  Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep');
    parse('          BOOLEAN true;');
    parse('  STRING "Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep"');
    parse('          BOOLEAN true;');
    expect(edges).toEqual([]);

    // Genuine login1 signals still parse cleanly
    parse('/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)');
    parse('signal time=10 sender=:1.2 -> destination=(null) path=/org/freedesktop/login1; interface=org.freedesktop.login1.Manager; member=PrepareForSleep');
    parse('   boolean false');
    parse('‣ Type=signal  Endian=l  Flags=1  Version=1 Cookie=2');
    parse('  Sender=:1.2  Path=/org/freedesktop/login1  Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep');
    parse('          BOOLEAN true;');
    expect(edges).toEqual([true, false, true]);
  });

  test('#45: Linux systemd-inhibit uses stdin pipe + cat for parent-death binding and orphan reapers detect recycled PIDs', async () => {
    const args = linuxInhibitChildArgs('sleep', 'GoodVibes [owner-pid 123]', 'active build', 'block');
    expect(args[args.length - 1]).toBe('cat');

    let observedStdin: string | undefined;
    const stubChild = createStubChild(7001);
    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      spawnInhibitor: (_cmd, _argv, opts) => {
        observedStdin = opts?.stdin;
        return stubChild.handle;
      },
      startProbeMs: 0,
    });
    const handle = await seam.inhibit({ classes: ['sleep'], who: 'GoodVibes', why: 'test' });
    expect(handle).not.toBeNull();
    expect(observedStdin).toBe('pipe');
    await handle!.release();

    // PID recycling detection on Linux: ownerPid=777 is alive, but startTime proves recycling!
    const killedLinux: number[] = [];
    const linuxReaped = await reapOrphanedLinuxPowerChildren('GoodVibes', {
      selfPid: 500,
      listProcesses: () => [
        // Stamped ownerStartTime (1000) != liveOwnerStartTime (9000) -> recycled!
        {
          pid: 1001,
          args: 'systemd-inhibit --what=sleep --who=GoodVibes [owner-pid 777] --why=work cat',
          ownerPidEnv: 777,
          ownerStartTime: '1000',
          startTime: '1050',
        },
        // Legacy child without ownerStartTime, but liveOwnerStartTime (9000) > childStartTime (2000) -> recycled!
        {
          pid: 1002,
          args: 'dbus-monitor --system PrepareForSleep',
          ownerPidEnv: 777,
          startTime: '2000',
        },
        // Genuine live owner: ownerStartTime matches and liveOwnerStartTime (500) <= childStartTime (600) -> spared!
        {
          pid: 1003,
          args: 'systemd-inhibit --what=idle --who=GoodVibes [owner-pid 888] --why=work cat',
          ownerPidEnv: 888,
          ownerStartTime: '500',
          startTime: '600',
        },
      ],
      isAlive: (pid) => pid === 777 || pid === 888,
      getProcessStartTime: (pid) => (pid === 777 ? '9000' : pid === 888 ? '500' : null),
      kill: (pid) => { killedLinux.push(pid); },
    });
    expect(linuxReaped).toBe(2);
    expect(killedLinux).toEqual([1001, 1002]);

    // PID recycling detection on macOS via ps etime / startTime
    const killedDarwin: number[] = [];
    const darwinReaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: 500,
      listProcesses: () => [
        // Recycled owner PID 777 started 10s ago (start=990) while watcher started 120s ago (start=880)
        {
          pid: 2001,
          args: `/usr/bin/log ${darwinSleepWatchArgs(777).join(' ')}`,
          startTime: '880',
        },
        // Live owner PID 888 started before watcher (start=800 <= 880)
        {
          pid: 2002,
          args: `/usr/bin/log ${darwinSleepWatchArgs(888).join(' ')}`,
          startTime: '880',
        },
      ],
      isAlive: (pid) => pid === 777 || pid === 888,
      getProcessStartTime: (pid) => (pid === 777 ? '990' : pid === 888 ? '800' : null),
      kill: (pid) => { killedDarwin.push(pid); },
    });
    expect(darwinReaped).toBe(1);
    expect(killedDarwin).toEqual([2001]);

    // pidIsOwnedAndAlive returns true for self and false for invalid/non-existent PIDs
    expect(pidIsOwnedAndAlive(process.pid)).toBe(true);
    expect(pidIsOwnedAndAlive(0)).toBe(false);
    expect(pidIsOwnedAndAlive(-5)).toBe(false);
    expect(parsePsElapsedSeconds('05:12')).toBe(312);
    expect(parsePsElapsedSeconds('1-02:03:04')).toBe(93_784);
  });

  test('#58: Darwin sleep watcher reaper rejects truncated quoted PIDs and drops final truncated ps line', async () => {
    // Unclosed quoted predicate (truncated mid-PID) must return null
    expect(
      extractDarwinSleepWatchOwner('/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner123'),
    ).toBeNull();
    // Complete quoted predicate extracts exact PID (and optional start token)
    expect(
      extractDarwinSleepWatchOwner('/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner123456")'),
    ).toEqual({ ownerPid: 123456 });
    expect(
      extractDarwinSleepWatchOwner('/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner123456:1700000000")'),
    ).toEqual({ ownerPid: 123456, ownerStartTime: '1700000000' });

    // When ps output is truncated at maxOutputBytes, the incomplete final line is dropped
    // so a live watcher whose owner PID was cut from 123456 -> 123 is NOT killed.
    const killed: number[] = [];
    const reaped = await reapOrphanedDarwinSleepWatchers(
      {
        selfPid: 500,
        isAlive: (pid) => pid === 123456,
        kill: (pid) => { killed.push(pid); },
      },
      async () => ({
        exitCode: 0,
        timedOut: false,
        truncated: true,
        stderr: '',
        stdout: [
          '3001 05:00 /usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner999")',
          '3002 01:00 /usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner123',
        ].join('\n'),
      }),
    );
    expect(reaped).toBe(1);
    expect(killed).toEqual([3001]);
  });

  test('#59: busctl monitor fallback is skipped for non-root users and only auto-selected for root', () => {
    const onlyBusctl = (bin: string): string | null => (bin === 'busctl' ? '/usr/bin/busctl' : null);

    const nonRootCaps = detectLinuxPowerCapabilities(onlyBusctl, { uid: 1000 });
    expect(nonRootCaps.busctlPath).toBe('/usr/bin/busctl');
    expect(nonRootCaps.monitorTool).toBeNull();
    expect(nonRootCaps.monitorPath).toBeNull();

    const rootCaps = detectLinuxPowerCapabilities(onlyBusctl, { uid: 0 });
    expect(rootCaps.monitorTool).toBe('busctl');
    expect(rootCaps.monitorPath).toBe('/usr/bin/busctl');

    // Non-root seam invokes onWatcherOff immediately without spawning busctl
    let spawnCount = 0;
    const offReasons: string[] = [];
    const seam = createLinuxLogindSeam({
      whichFn: onlyBusctl,
      uid: 1000,
      spawnMonitor: () => {
        spawnCount += 1;
        return createStubChild().handle;
      },
    });
    const stop = seam.onPrepareForSleep?.(
      () => undefined,
      (reason) => offReasons.push(reason),
    );
    expect(spawnCount).toBe(0);
    expect(offReasons).toHaveLength(1);
    expect(offReasons[0]).toContain('busctl');
    expect(offReasons[0]).toContain('root');
    stop?.();
  });

  test('Linux logind seam dynamically falls back when systemd-inhibit (< 257) rejects --no-ask-password', async () => {
    const seenProbeArgvs: string[][] = [];
    const seenSpawnArgvs: string[][] = [];
    const stubChild = createStubChild(7101);
    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async (argv) => {
        seenProbeArgvs.push([...argv]);
        if (argv.includes('--no-ask-password')) {
          return { exitCode: 1, stdout: '', stderr: "systemd-inhibit: unrecognized option '--no-ask-password'", timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
      spawnInhibitor: (_cmd, argv) => {
        seenSpawnArgvs.push([...argv]);
        return stubChild.handle;
      },
      startProbeMs: 0,
    });

    expect(await seam.isAvailable()).toBe(true);
    expect(seenProbeArgvs).toEqual([
      ['/usr/bin/systemd-inhibit', '--list', '--no-legend', '--no-ask-password'],
      ['/usr/bin/systemd-inhibit', '--list', '--no-legend'],
    ]);

    const handle = await seam.inhibit({ classes: ['sleep'], who: 'GoodVibes', why: 'work' });
    expect(handle).not.toBeNull();
    expect(seenSpawnArgvs).toHaveLength(1);
    expect(seenSpawnArgvs[0]).not.toContain('--no-ask-password');
    expect(seenSpawnArgvs[0]?.[seenSpawnArgvs[0].length - 1]).toBe('cat');
    await handle!.release();

    // Lazy probe when inhibit() is called without prior isAvailable()
    const lazySpawnArgvs: string[][] = [];
    const lazyChild = createStubChild(7102);
    const lazySeam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async (argv) => {
        if (argv.includes('--no-ask-password')) {
          return { exitCode: 1, stdout: '', stderr: "unrecognized option '--no-ask-password'", timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
      spawnInhibitor: (_cmd, argv) => {
        lazySpawnArgvs.push([...argv]);
        if (argv.includes('--no-ask-password')) {
          const failing = createStubChild(7103);
          failing.exit(1);
          return failing.handle;
        }
        return lazyChild.handle;
      },
      startProbeMs: 0,
    });
    const lazyHandle = await lazySeam.inhibit({ classes: ['idle'], who: 'GoodVibes', why: 'work' });
    expect(lazyHandle).not.toBeNull();
    expect(lazySpawnArgvs).toHaveLength(2);
    expect(lazySpawnArgvs[0]).toContain('--no-ask-password');
    expect(lazySpawnArgvs[1]).not.toContain('--no-ask-password');
    await lazyHandle!.release();
  });

  test('Linux and macOS orphan reapers reap recycled-selfPid predecessor orphans while sparing own children', async () => {
    const killedLinux: number[] = [];
    const linuxReaped = await reapOrphanedLinuxPowerChildren('GoodVibes', {
      selfPid: 500,
      listProcesses: () => [
        // Own current process entry (live startTime = 9000)
        { pid: 500, args: 'goodvibes-daemon', startTime: '9000' },
        // Predecessor child whose PID happened to match recycled selfPid=500 (ownerStartTime 1000 != 9000) -> MUST REAP
        {
          pid: 1101,
          args: 'systemd-inhibit --what=sleep --who=GoodVibes [owner-pid 500] --why=work cat',
          ownerPidEnv: 500,
          ownerStartTime: '1000',
          startTime: '1050',
        },
        // Legacy predecessor child without ownerStartTime, started before selfPid=500 (startTime 2000 < 9000) -> MUST REAP
        {
          pid: 1102,
          args: 'systemd-inhibit --what=idle --who=GoodVibes [owner-pid 500] --why=work cat',
          startTime: '2000',
        },
        // Current process's own child (matching ownerStartTime 9000, started at 9050) -> MUST SPARE
        {
          pid: 1103,
          args: 'systemd-inhibit --what=sleep --who=GoodVibes [owner-pid 500] --why=work cat',
          ownerPidEnv: 500,
          ownerStartTime: '9000',
          startTime: '9050',
        },
        // Current process's own child without start-time metadata -> MUST SPARE
        {
          pid: 1104,
          args: 'systemd-inhibit --what=sleep --who=GoodVibes [owner-pid 500] --why=work cat',
        },
      ],
      isAlive: (pid) => pid === 500,
      kill: (pid) => { killedLinux.push(pid); },
    });
    expect(linuxReaped).toBe(2);
    expect(killedLinux).toEqual([1101, 1102]);

    const killedDarwin: number[] = [];
    const darwinReaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: 500,
      listProcesses: () => [
        { pid: 500, args: 'goodvibes-daemon', startTime: '9000' },
        // Recycled selfPid predecessor watcher (ownerStart 1000 != 9000) -> MUST REAP
        {
          pid: 2101,
          args: '/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner500:1000")',
          startTime: '1005',
        },
        // Own watcher (ownerStart 9000 == 9000) -> MUST SPARE
        {
          pid: 2102,
          args: '/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner500:9000")',
          startTime: '9001',
        },
        // Own legacy watcher without start-time metadata -> MUST SPARE
        {
          pid: 2103,
          args: '/usr/bin/log stream --style ndjson --predicate process == "kernel" AND NOT (eventMessage == "GoodvibesSleepWatchOwner500")',
        },
      ],
      isAlive: (pid) => pid === 500,
      kill: (pid) => { killedDarwin.push(pid); },
    });
    expect(darwinReaped).toBe(1);
    expect(killedDarwin).toEqual([2101]);
  });
});
