/**
 * `goodvibes service start|stop|restart|status|uninstall`. The data folder has one GoodVibes at a time, and a command, a
 * terminal window or the desktop app may have started it before the background service could. The first four reach it,
 * whoever started it.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { isDaemonSupervised } from '@goodvibes/daemon';
import { homeHolder, whyItWaits, type HomeOwnerClaim } from '@goodvibes/kernel';
import { compareVersions } from '../../daemon/src/boot-rollback.ts';
import { newerDataText, newerVersionIn } from '../../daemon/src/newer-version-data.ts';
import {
  dataDirIn,
  dropEntry,
  dropUnreadEntry,
  LAUNCHD_LABEL,
  serviceOfSystemd,
  SYSTEMD_UNIT,
  usualDataDir,
  type KeptService,
  type ServiceFile,
  type ServiceManager,
} from '../../daemon/src/service-entry.ts';
import { readLiveDiscovery, runningService, type DiscoveryFile } from './cli-daemon-bootstrap.ts';
import { launchdJob, serviceOfLaunchd, startWithLaunchd, stopWithLaunchd } from './launchd.ts';
import {
  endProcess,
  HOPELESS_RESTARTS,
  IDLE_LOOK_MS,
  isService,
  lookAt,
  noteModules,
  output,
  restartDetached,
  restartUnit,
  untilEnded,
  untilIdle,
  untilNewRuns,
  type Say,
} from './service-refresh.ts';

export interface ServiceRequest {
  readonly manager: ServiceManager;
  readonly entry: string;
  /** Only when the person names one. Otherwise it is that of the entry. */
  readonly dataDir?: string | undefined;
  readonly say: Say;
  readonly sayWaiting: Say;
  readonly whileWaiting: <T>(job: Promise<T>, dataDir: string) => Promise<T>;
}

interface Place extends ServiceRequest {
  readonly dataDir: string;
  /** Whether there is an entry, and it is for this data folder. */
  readonly isInstalled: boolean;
  /** What to do about it otherwise. */
  readonly notInstalled: string;
  /** What systemd or launchd runs. After a wait, it may be another process. */
  readonly keptPid: () => Promise<number | undefined>;
}

interface Running extends HomeOwnerClaim {
  /** Where it answers. */
  readonly address?: DiscoveryFile;
}

const isSameFolder = (one: string, other: string): boolean => {
  const real = (path: string): string => {
    try { return realpathSync(path); } catch { return resolve(path); }
  };
  return real(one) === real(other);
};

async function placeOf(request: ServiceRequest): Promise<Place> {
  const { manager, entry } = request;
  const look = (): Promise<KeptService> => (manager === 'launchd' ? serviceOfLaunchd(entry) : serviceOfSystemd());
  let problem: string | undefined;
  const kept = await look().catch((err: unknown): KeptService => {
    problem = err instanceof Error ? err.message : String(err);
    return { isInstalled: false, dataDir: usualDataDir() };
  });
  const dataDir = request.dataDir ?? kept.dataDir;
  return {
    ...request,
    dataDir,
    isInstalled: kept.isInstalled && isSameFolder(kept.dataDir, dataDir),
    notInstalled: problem !== undefined
      ? `The background service can't be reached: ${problem}`
      : kept.isInstalled
        ? `The background service is installed for the data in ${kept.dataDir}. To have it for ${dataDir}: goodvibes service install`
        : 'The background service is not installed. To install it: goodvibes service install',
    keptPid: async () => (problem === undefined ? (await look()).pid : undefined),
  };
}

const named = ({ address }: Running): string => (address?.version === undefined ? 'GoodVibes' : `GoodVibes ${address.version}`);
const numbered = ({ pid }: Running): string => (pid > 0 ? ` (process ${pid})` : '');

const runningAt = (address: DiscoveryFile | undefined): Running | undefined => (
  address?.pid === undefined ? undefined : { pid: address.pid, claimedAt: 0, service: 'running', address }
);

async function whatRuns(dataDir: string): Promise<Running | undefined> {
  return runningAt(await readLiveDiscovery(dataDir) ?? undefined) ?? homeHolder(dataDir) ?? undefined;
}

type Stays = 'in a window' | 'kept by another' | 'a command' | 'out of reach';

/** Why it is not ended from here. Undefined when it can be. */
async function whyItStays(running: Running, keptPid: number | undefined): Promise<Stays | undefined> {
  if (running.service === undefined) return 'a command';
  if (running.pid <= 0) return 'out of reach';
  if (running.pid === keptPid) return undefined;
  // It may just have ended.
  const program = await lookAt(running.pid).catch(() => undefined);
  if (!program) return undefined;
  if (!isService(program)) return 'in a window';
  return program.env && isDaemonSupervised(program.env, process.platform, running.pid) ? 'kept by another' : undefined;
}

const keptByAnother = (running: Running): string => (
  `${named(running)}${numbered(running)} is kept running by a service of yours, which would start it again. Use that one instead.`
);

const HOW_FAR: Readonly<Record<NonNullable<HomeOwnerClaim['service']>, string>> = {
  starting: 'is starting',
  copying: 'is starting. It keeps a copy of your data before the update first',
  waiting: 'is starting',
  running: 'runs, but does not answer',
  ending: 'is ending. It stores everything first',
};

/** What runs, for a person. */
async function describe({ dataDir, isInstalled, notInstalled, keptPid }: Place, running: Running): Promise<readonly string[]> {
  if (!running.address) {
    if (running.service === undefined) return [`Another GoodVibes program${numbered(running)} is at work on the data.`];
    const why = whyItWaits(dataDir, running);
    const howFar = running.service === 'ending' && why !== undefined ? 'is ending' : HOW_FAR[running.service];
    return [`GoodVibes${numbered(running)} ${howFar}.`, ...(why === undefined ? [] : [why])];
  }
  const where = `${running.address.url} (process ${running.pid})`;
  const pid = await keptPid();
  if (running.pid === pid) return [`${named(running)} runs as the background service: ${where}`];
  const stays = await whyItStays(running, pid);
  if (stays === 'kept by another') return [`${named(running)} runs, kept running by a service of yours: ${where}`];
  return [
    `${named(running)} runs ${stays === 'in a window' ? 'in an open terminal window' : 'without the background service'}: ${where}`,
    isInstalled ? 'To have the background service take over: goodvibes service start' : notInstalled,
  ];
}

/** One that was told to end and only waits for another machine, ends at once when it is told again. systemd and launchd tell it once. */
function tellAgain({ service, why, pid }: HomeOwnerClaim): void {
  if (service !== 'ending' || why === undefined || pid <= 0) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* It has ended by now. */ }
}

/** Restarts the service that systemd or launchd keeps, or starts it. `ownPid` is its process when it is the one that runs. */
async function startKept({ manager, entry, dataDir, sayWaiting, whileWaiting }: Place, ownPid: number | undefined): Promise<DiscoveryFile | undefined> {
  if (manager === 'systemd') return restartUnit(dataDir, ownPid, sayWaiting);
  await whileWaiting(stopWithLaunchd(entry), dataDir);
  await startWithLaunchd(entry);
  const seen = new Set<number>();
  const isComing = async (): Promise<boolean> => {
    const job = await launchdJob();
    if (job?.pid !== undefined) seen.add(job.pid);
    return job !== undefined && seen.size <= HOPELESS_RESTARTS;
  };
  return untilNewRuns(dataDir, ownPid ?? 0, isComing, IDLE_LOOK_MS, sayWaiting);
}

/** Has the background service take the place of what runs, which is ended for it. */
async function takeOver(place: Place, running: Running | undefined): Promise<number> {
  const { manager, entry, say, sayWaiting } = place;
  const usedBy = running ? undefined : newerVersionIn(place.dataDir);
  if (usedBy !== undefined) {
    for (const line of newerDataText(usedBy)) say(line);
    return 1;
  }
  const keptPid = await place.keptPid();
  const isOwn = running !== undefined && running.pid === keptPid;
  if (running && !isOwn) {
    const stays = await whyItStays(running, keptPid);
    if (stays === 'kept by another') {
      say(keptByAnother(running));
      return 1;
    }
    if (running.address?.version !== undefined && compareVersions(running.address.version, GOODVIBES_VERSION) > 0) {
      say(`${named(running)}${numbered(running)} runs already. The background service would start ${GOODVIBES_VERSION}, which is older. Update that first.`);
      return 1;
    }
    // The service waits until the other one has ended. So it comes even when this command ends with that one, in a terminal of GoodVibes.
    if (manager === 'launchd') await startWithLaunchd(entry);
    else await output(['systemctl', '--user', 'start', SYSTEMD_UNIT]);
    if (stays === 'in a window') {
      say(`${named(running)} runs in an open terminal window${numbered(running)}. The background service starts as soon as you close that.`);
      return 0;
    }
    if (stays === undefined) await endProcess(place.dataDir, running.pid, sayWaiting);
  }
  if (isOwn) tellAgain(running);
  const now = runningAt(await startKept(place, isOwn ? running.pid : undefined));
  if (!now) {
    say(`The background service does not start. This shows why: goodvibes ${manager === 'systemd' ? 'service status' : 'daemon'}`);
    return 1;
  }
  for (const line of await describe(place, now)) say(line);
  return now.pid === await place.keptPid() ? 0 : 1;
}

async function start(place: Place): Promise<number> {
  const { dataDir, say, sayWaiting } = place;
  const command = 'goodvibes service start';
  if (!place.isInstalled) {
    say(place.notInstalled);
    return 1;
  }
  const running = runningAt(await runningService(dataDir, sayWaiting));
  const keptPid = await place.keptPid();
  if (running && running.pid === keptPid) {
    for (const line of await describe(place, running)) say(line);
    return 0;
  }
  // After an installation for another data folder, the service still works on the one before.
  if (keptPid !== undefined) {
    const served = await lookAt(keptPid).then(({ env }) => env?.['GOODVIBES_HOME'] ?? usualDataDir(), () => dataDir);
    if (!isSameFolder(served, dataDir) && !await untilIdle(served, keptPid, command, sayWaiting)) return 1;
  }
  if (running?.address && await whyItStays(running, keptPid) === undefined) {
    if (!await untilIdle(dataDir, running.pid, command, sayWaiting)) return 1;
    const { version } = running.address;
    // It may have ended meanwhile, and then nobody knows.
    if (version !== undefined && version !== GOODVIBES_VERSION) await noteModules(dataDir, running.address, version).catch(() => {});
  }
  return takeOver(place, running);
}

async function stop(place: Place): Promise<number> {
  const { manager, entry, dataDir, say, sayWaiting, whileWaiting } = place;
  const before = await whatRuns(dataDir);
  if (before) tellAgain(before);
  if (place.isInstalled) await whileWaiting<unknown>(manager === 'launchd' ? stopWithLaunchd(entry) : output(['systemctl', '--user', 'stop', SYSTEMD_UNIT]), dataDir);
  const running = await whatRuns(dataDir);
  const stays = running && await whyItStays(running, undefined);
  const isClosed = stays === 'in a window' && running?.service === 'ending';
  if (running && stays !== undefined && !isClosed) {
    say({
      'in a window': `${named(running)} runs in an open terminal window${numbered(running)}. Close the window to end it.`,
      'kept by another': keptByAnother(running),
      'a command': `Another GoodVibes program${numbered(running)} is at work on the data. It ends by itself.`,
      'out of reach': 'GoodVibes is running, but this system does not say in which process, so it can\'t be ended from here.',
    }[stays]);
    return 1;
  }
  if (running) await (isClosed ? untilEnded : endProcess)(dataDir, running.pid, sayWaiting);
  say(before ?? running ? 'GoodVibes has ended.' : 'GoodVibes is not running.');
  return 0;
}

async function restart(place: Place): Promise<number> {
  const { dataDir, say, sayWaiting } = place;
  const running = await whatRuns(dataDir);
  if (place.isInstalled) return takeOver(place, running);
  if (!running) {
    say(`GoodVibes is not running. ${place.notInstalled}`);
    return 1;
  }
  // That one says why it can't be ended.
  if (await whyItStays(running, undefined) !== undefined) return stop(place);
  const program = await lookAt(running.pid);
  const now = await restartDetached(dataDir, dirname(program.file), program, running.address ?? {}, sayWaiting);
  say(now ? `GoodVibes ${now.version} runs again: ${now.url} (process ${now.pid})` : 'GoodVibes does not start. This shows why: goodvibes daemon');
  return now ? 0 : 1;
}

async function status(place: Place): Promise<number> {
  const running = await whatRuns(place.dataDir);
  const usedBy = running ? undefined : newerVersionIn(place.dataDir);
  const lines = running
    ? await describe(place, running)
    : usedBy !== undefined
      ? ['GoodVibes is not running.', ...newerDataText(usedBy)]
      : [`GoodVibes is not running. ${place.isInstalled ? 'To start it: goodvibes service start' : place.notInstalled}`];
  for (const line of lines) place.say(line);
  return running ? 0 : 3;
}

/** After the entry was written: the service takes over from what runs already. Without anything there, it is started later. */
export async function handOverAfterInstall(request: ServiceRequest): Promise<number> {
  const place = await placeOf(request);
  if (!place.isInstalled) return 0;
  const running = await whatRuns(place.dataDir);
  const keptPid = await place.keptPid();
  const isNothingToDo = running ? running.service === undefined || running.pid === keptPid : keptPid === undefined;
  return isNothingToDo ? 0 : start(place);
}

/**
 * Ends the background service and takes its entry away. The entry also goes where systemd or launchd can't be asked or
 * doesn't end the service, as after `su`. What still runs then is named.
 */
export async function removeService({ manager, entry, say, sayWaiting: sayProblem, whileWaiting }: ServiceRequest, file: ServiceFile): Promise<number> {
  const found = [entry, file.unread].find((path) => path !== undefined && lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  let problem: string | undefined;
  let kept: KeptService | undefined;
  if (Bun.which(manager === 'systemd' ? 'systemctl' : 'launchctl')) {
    try {
      kept = manager === 'launchd' ? await serviceOfLaunchd(entry) : await serviceOfSystemd();
      if (kept.isInstalled || kept.pid !== undefined) {
        await whileWaiting<unknown>(manager === 'launchd' ? stopWithLaunchd(entry) : output(['systemctl', '--user', 'stop', SYSTEMD_UNIT]), kept.dataDir);
        // Without an entry there is nothing to switch off, and the links of this one go below.
        if (manager === 'systemd') await output(['systemctl', '--user', 'disable', SYSTEMD_UNIT]).catch(() => {});
      }
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
  }
  const dataDir = kept?.dataDir ?? (found !== undefined && manager === 'systemd' && existsSync(found) ? dataDirIn(found) : usualDataDir());
  dropEntry(entry);
  dropUnreadEntry(file);
  if (kept && manager === 'systemd') await output(['systemctl', '--user', 'daemon-reload']).catch(() => {});

  const running = problem === undefined ? undefined : await whatRuns(dataDir);
  const isKept = running !== undefined && (running.pid === kept?.pid || await whyItStays(running, undefined) === 'kept by another');
  if (!running || (found === undefined && !isKept)) {
    say(found === undefined ? `The service is not installed. There is no ${entry}` : `The service is removed (${found}).`);
    return 0;
  }
  sayProblem(`The service could not be stopped: ${problem}`);
  sayProblem(`${named(running)} still runs${numbered(running)}. ${isKept
    ? `To end it, sign in to this computer and run: ${manager === 'systemd' ? `systemctl --user stop ${SYSTEMD_UNIT}` : `launchctl remove ${LAUNCHD_LABEL}`}`
    : 'To end it: goodvibes service stop'}`);
  if (found !== undefined) say(`It does not start by itself any more: ${found} is removed.`);
  return 1;
}

const ACTIONS = { start, stop, restart, status };
export type ServiceAction = keyof typeof ACTIONS;

export const controlService = async (action: ServiceAction, request: ServiceRequest): Promise<number> => ACTIONS[action](await placeOf(request));
