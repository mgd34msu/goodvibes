/**
 * `goodvibes service refresh`: after an installation the service that runs still is the version before. This ends it once
 * its running replies are finished and starts it again as it was started before, from the installed files.
 */
import { existsSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ShellSnapshot } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { BootRollbackCoordinator, CRASH_LOOP_FAILED_START_THRESHOLD, isDaemonSupervised } from '@goodvibes/daemon';
import { runCommand } from '@goodvibes/driver-core';
import { claimIn, homeHolder } from '@goodvibes/kernel';
import { programOnMac, whyNoRoom } from '@goodvibes/sandbox';
import {
  isEnding,
  isSpawnedPidAlive,
  keyBringer,
  readLiveDiscovery,
  resolveDetachedDaemonCommand,
  runningService,
  spawnDetachedSharedDaemon,
  waitingLines,
  whyWaiting,
  type DiscoveryFile,
} from './cli-daemon-bootstrap.ts';
import { SUBCOMMAND_ALIASES } from './cli-args.ts';
import { launchdJob } from './launchd.ts';
import { completeServiceEntry, SYSTEMD_UNIT, watchEndOfService } from '../../daemon/src/service-entry.ts';

const LOOK_MS = 100;
export const IDLE_LOOK_MS = 1_000;

export type Say = (text: string) => void;

export interface RunningProgram {
  readonly pid: number;
  /** The file it was started from; another one may be there now. */
  readonly file: string;
  readonly args: readonly string[];
  /** Only known on Linux. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a command of the system says. */
export async function output(argv: readonly string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const { exitCode, stdout, stderr } = await runCommand(argv, { env });
  if (exitCode !== 0) throw new Error(stderr.trim() || `${argv.join(' ')} ended with ${exitCode}`);
  return stdout.trim();
}

/** What runs as this process. The system names the file by what became of it: replaced, or kept as the version before. */
export async function lookAt(pid: number): Promise<RunningProgram> {
  if (process.platform !== 'linux') {
    // Both begin with what the program was called with, which need not be a path.
    const called = await output(['ps', '-o', 'comm=', '-p', String(pid)]);
    const all = await output(['ps', '-ww', '-o', 'args=', '-p', String(pid)]);
    const file = programOnMac(pid)?.replace(/\.previous$/, '') ?? called;
    return { pid, file: existsSync(file) ? realpathSync(file) : file, args: all.slice(called.length).split(' ').filter(Boolean) };
  }
  const texts = (name: string): string[] => readFileSync(`/proc/${pid}/${name}`, 'utf8').split('\0').filter(Boolean);
  const env = texts('environ').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const);
  return {
    pid,
    file: readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '').replace(/\.previous$/, ''),
    args: texts('cmdline').slice(1),
    env: Object.fromEntries(env),
    cwd: readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, ''),
  };
}

/** Otherwise it is the terminal app or a command, with the service in it. */
export function isService({ file, args }: RunningProgram): boolean {
  return basename(file) === 'goodvibes-daemon'
    // The second one finishes an update of the checkout for a service that starts.
    || args.some((arg) => arg.endsWith('/apps/daemon/src/index.ts') || arg.endsWith('/apps/daemon/src/finish-update.ts') || ['daemon', 'web'].includes(SUBCOMMAND_ALIASES[arg] ?? ''));
}

/** Whether this command was started by that process, or by something it runs. */
async function runsIn(pid: number): Promise<boolean> {
  let above = process.ppid;
  while (above > 1 && above !== pid) {
    const parent = process.platform === 'linux'
      ? /^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${above}/status`, 'utf8'))?.[1]
      : await output(['ps', '-o', 'ppid=', '-p', String(above)]);
    above = Number(parent);
  }
  return above === pid;
}

async function ask<T>({ url, token }: DiscoveryFile, method: string): Promise<T> {
  const response = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params: {} }),
  });
  const { ok, result, message } = await response.json() as { ok: boolean; result?: T; message?: string };
  if (!ok) throw new Error(message ?? `it answered with ${response.status}`);
  return result as T;
}

/** What a restart would cut off. */
async function workOf(service: DiscoveryFile): Promise<string | undefined> {
  const { sessions, approvals } = await ask<ShellSnapshot>(service, 'shell.snapshot');
  if (sessions.some(({ status }) => status === 'running')) return 'Waiting until the running replies are finished';
  const asks = approvals.some(({ status }) => status === 'pending') || sessions.some(({ status }) => status === 'waiting_approval');
  return asks ? 'Waiting for your answer to an open question in GoodVibes' : undefined;
}

/** Waits until a restart cuts nothing off. False when it would wait for itself, and then it has said so. */
export async function untilIdle(dataDir: string, pid: number, command: string, say: Say): Promise<boolean> {
  let said: string | undefined;
  while (isSpawnedPidAlive(pid)) {
    const service = await readLiveDiscovery(dataDir);
    if (service && service.pid !== pid) return true;
    const claim = service ? null : claimIn(dataDir);
    const ending = claim?.pid === pid && claim.service === 'ending' ? whyWaiting(dataDir, claim) : undefined;
    // One that has much to do may not answer at once.
    const work = service ? await workOf(service) : ending ?? 'Waiting for the running GoodVibes to answer';
    if (work === undefined) return true;
    // A reply that runs this command waits for its end. In a terminal of GoodVibes, somebody reads what it says.
    if (said === undefined && !process.stdout.isTTY && await runsIn(pid).catch(() => false)) {
      say(`This command runs in GoodVibes itself, which has to end for it. Once the running replies are finished, run it in a terminal of your own: ${command}`);
      return false;
    }
    if (work !== said) say(ending ?? `${work}. To leave it for later, press Ctrl+C and run: ${command}`);
    said = work;
    await pause(IDLE_LOOK_MS);
  }
  return true;
}

/** Writes down which modules run: when one of them does not start in the new version, the one before comes back. */
export async function noteModules(dataDir: string, service: DiscoveryFile, version: string): Promise<void> {
  const { modules } = await ask<{ modules: ReadonlyArray<{ readonly id: string; readonly enabled: boolean; readonly builtIn: boolean }> }>(service, 'modules.list');
  const running = modules.filter(({ enabled, builtIn }) => enabled && !builtIn).map(({ id }) => id);
  new BootRollbackCoordinator({ dataDir, currentVersion: version }).recordPreviousVersion(version, GOODVIBES_VERSION, running);
}

/** The service that runs now, once it answers. Undefined when it does not come up. */
export async function untilNewRuns(dataDir: string, oldPid: number, isComing: () => boolean | Promise<boolean>, lookMs: number, say: Say): Promise<DiscoveryFile | undefined> {
  const tell = waitingLines(say);
  const isOver = new AbortController();
  const bringKey = keyBringer(dataDir, isOver.signal);
  try {
    while (true) {
      const service = await readLiveDiscovery(dataDir);
      if (service && service.pid !== oldPid) return service;
      if (!await isComing()) return undefined;
      const holder = homeHolder(dataDir);
      if (holder) {
        tell(holder.pid === oldPid ? whyWaiting(dataDir, holder) : bringKey(holder));
      }
      await pause(lookMs);
    }
  } finally {
    isOver.abort();
  }
}

/** By then the version before has come back, which takes a start that puts it back and one of its own. */
export const HOPELESS_RESTARTS = CRASH_LOOP_FAILED_START_THRESHOLD + 2;

/** Starts the service that systemd runs, or restarts it: then `pid` is its process, and its end can take a while. */
export async function restartUnit(dataDir: string, pid: number | undefined, say: Say): Promise<DiscoveryFile | undefined> {
  // Otherwise systemd would end the version before by force when it takes long to store everything.
  await completeServiceEntry('version before').catch(() => {});
  await output(['systemctl', '--user', ...(pid === undefined ? [] : ['--no-block']), 'restart', SYSTEMD_UNIT]);
  const watch = watchEndOfService(say);
  const isComing = async (): Promise<boolean> => {
    await watch();
    const said = await output(['systemctl', '--user', 'show', '-p', 'Job', '-p', 'ActiveState', '-p', 'NRestarts', SYSTEMD_UNIT]);
    // As long as systemd is at it, the rest is about the one before.
    if (/^Job=[1-9]/m.test(said)) return true;
    return !/^ActiveState=(?:failed|inactive)$/m.test(said) && Number(/^NRestarts=(\d+)$/m.exec(said)?.[1]) < HOPELESS_RESTARTS;
  };
  return untilNewRuns(dataDir, pid ?? 0, isComing, IDLE_LOOK_MS, say);
}

export async function endProcess(dataDir: string, pid: number, say: Say): Promise<void> {
  if (isSpawnedPidAlive(pid)) process.kill(pid, 'SIGTERM');
  await untilEnded(dataDir, pid, say);
}

export async function untilEnded(dataDir: string, pid: number, say: Say): Promise<void> {
  const tell = waitingLines(say);
  while (isSpawnedPidAlive(pid)) {
    const claim = claimIn(dataDir);
    tell(isEnding(pid, claim?.pid === pid && claim.service === 'ending' ? claim.why : undefined));
    await pause(LOOK_MS);
  }
}

/** Starts it as it was started before. When it does not come up again and again, it goes back to the version before. */
export async function restartDetached(dataDir: string, folder: string, old: RunningProgram, { host, listensAt = host, port }: Partial<DiscoveryFile>, say: Say): Promise<DiscoveryFile | undefined> {
  const command = old.env ? [join(folder, basename(old.file)), ...old.args] : resolveDetachedDaemonCommand() ?? [];
  const env = old.env ?? { ...process.env, GOODVIBES_HOME: dataDir, GOODVIBES_HOST: listensAt, GOODVIBES_PORT: port === undefined ? undefined : String(port) };
  const cwd = old.cwd !== undefined && existsSync(old.cwd) ? old.cwd : undefined;
  const start = (): ReturnType<typeof spawnDetachedSharedDaemon> => spawnDetachedSharedDaemon(command, { cwd, env });
  await endProcess(dataDir, old.pid, say);
  let started = start();
  let failures = 0;
  return untilNewRuns(dataDir, old.pid, () => {
    // An open terminal window may have started it first, and it is only not ready yet.
    if (started.isAlive?.() || homeHolder(dataDir)) return true;
    if (!started.wantsRestart?.()) failures += 1;
    if (failures > CRASH_LOOP_FAILED_START_THRESHOLD) return false;
    started = start();
    return true;
  }, LOOK_MS, say);
}

/** Says nothing when no service runs. */
export async function refreshService(dataDir: string, say: Say): Promise<number> {
  const service = await runningService(dataDir, say);
  if (service?.pid === undefined) {
    new BootRollbackCoordinator({ dataDir, currentVersion: GOODVIBES_VERSION }).dropCutOffUndo();
    return 0;
  }
  if (service.version === GOODVIBES_VERSION) return 0;
  const { pid } = service;
  const folder = dirname(realpathSync(process.execPath));
  const old = await lookAt(pid);
  const isKeptBySystemd = process.platform === 'linux'
    && Bun.which('systemctl') !== null
    && await output(['systemctl', '--user', 'show', '-p', 'MainPID', '--value', SYSTEMD_UNIT]).catch(() => '') === String(pid);
  if (dirname(old.file) !== folder) {
    say(`GoodVibes ${service.version} still runs, from ${old.file}. End it and start GoodVibes again to use ${GOODVIBES_VERSION}.`);
    return 0;
  }
  if (!isService(old)) {
    say(`GoodVibes ${service.version} still runs in an open terminal window. Close the window and open it again to use ${GOODVIBES_VERSION}.`);
    return 0;
  }
  if (!await untilIdle(dataDir, pid, 'goodvibes service refresh', say)) return 0;
  const copy = new BootRollbackCoordinator({ dataDir, currentVersion: GOODVIBES_VERSION, dbPath: join(dataDir, 'goodvibes.db') }).dbBackupNeeds(dataDir);
  const noRoom = whyNoRoom(dataDir, copy || undefined);
  if (noRoom !== undefined) {
    say(`GoodVibes ${GOODVIBES_VERSION} can't start yet, as ${noRoom}. ${service.version} goes on running. When there is room, run: goodvibes service restart`);
    return 0;
  }
  // It may have ended meanwhile, and then nobody knows.
  if (service.version !== undefined) await noteModules(dataDir, service, service.version).catch(() => {});
  let now: DiscoveryFile | undefined;
  if (isKeptBySystemd) {
    now = await restartUnit(dataDir, pid, say);
  } else if (process.platform === 'darwin' && (await launchdJob())?.pid === pid) {
    // launchd starts it again whenever it ends.
    await endProcess(dataDir, pid, say);
    now = await untilNewRuns(dataDir, pid, async () => await launchdJob() !== undefined, IDLE_LOOK_MS, say);
  } else if (old.env && isDaemonSupervised(old.env, process.platform, pid)) {
    say(`GoodVibes ${service.version} still runs, and is kept running by a service of yours. Restart that to use ${GOODVIBES_VERSION}.`);
    return 0;
  } else {
    now = await restartDetached(dataDir, folder, old, service, say);
  }
  if (!now) {
    say(`GoodVibes ${GOODVIBES_VERSION} does not start. This shows why: goodvibes daemon`);
    return 1;
  }
  if (now.version === GOODVIBES_VERSION) {
    say(`GoodVibes ${GOODVIBES_VERSION} runs now.`);
    return 0;
  }
  const { receipts } = await ask<{ receipts?: ReadonlyArray<{ readonly kind: string; readonly message: string }> }>(now, 'daemon.update.status');
  const last = receipts?.at(-1);
  say(last?.kind === 'rollback' ? last.message : `GoodVibes ${GOODVIBES_VERSION} does not run on this computer, and ${now.version} is back.`);
  return 1;
}
