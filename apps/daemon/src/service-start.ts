/**
 * The first a program does that starts the service. A new version can fail as soon as the rest of it is loaded, so the start
 * is noted before that, and a version that has failed too often goes before that, too.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { acquireHomeSingleWriterLock, type HeldHomeLock } from '@goodvibes/kernel/home-lock';
import { endProgram, endSignals, endThread, isDiskFull, startThread, unrefTimer, whyNoRoom } from '@goodvibes/sandbox';
import {
  CRASH_LOOP_FAILED_START_THRESHOLD,
  failedStarts,
  isSameVersion,
  lifecycleFile,
  readLifecycle,
  withoutStart,
  withStart,
  writeLifecycle,
  type LifecycleMarker,
} from './lifecycle-marker.ts';
import { logProblem } from './log-problem.ts';
import { isStartCheck, ownCheckout, relaunchWhenUnwatched } from './relaunch.ts';
import { START_AGAIN } from './supervisor-detection.ts';
import { readPlan } from './checkout-integrity.ts';

const BUNDLED_WATCH = '/$bunfs/root/apps/daemon/src/start-watch-worker-entry.js';

export interface ServiceStart {
  /** It counts as failed until something else is noted. */
  readonly isNoted: boolean;
  /** The version before was to come back, and could not. It is not tried again, and the user is not asked again, before the next start. */
  readonly hasTriedToGoBack: boolean;
  /** For the service, once it has the data folder itself. */
  handOver(): void;
  /**
   * For work that may have to wait for something outside of GoodVibes, such as a person, for any time. From `onWaiting` on until
   * it is done, nothing counts against this version. The signal comes when the program is asked to end, which it does after it.
   */
  mayWait<T>(work: (signal: AbortSignal, onWaiting: () => void) => Promise<T>): Promise<T>;
  /** For when the service can be reached. From then on it may have nothing to do for a long time. */
  isUp(): void;
  /** For when the service has shown that it runs, or ends in order. */
  end(): void;
  /** For when it is over without having failed, and another one follows in this process. */
  drop(): void;
}

/** Ends the program as the signal does by itself. What says that it has the data folder, and where it can be reached, goes first. */
function endBy(signal: NodeJS.Signals, dataDir: string): void {
  for (const name of ['daemon.json', 'owner.json']) {
    const file = join(dataDir, name);
    try {
      if ((JSON.parse(readFileSync(file, 'utf8')) as { readonly pid?: unknown }).pid === process.pid) rmSync(file);
    } catch {
      // It has not come that far
    }
  }
  process.kill(process.pid, signal);
}

/**
 * Does work that can take any time. The signal comes when the program is asked to end meanwhile, which it does after the work:
 * what that waits with, such as a program that shows a window, must not stay behind.
 */
async function endAfter<T>(dataDir: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ending = new AbortController();
  const done = work(ending.signal);
  const endWithIt = (signal: NodeJS.Signals): void => {
    ending.abort();
    const endNow = (): void => {
      for (const one of endSignals()) process.off(one, endWithIt);
      endBy(signal, dataDir);
    };
    done.then(endNow, endNow);
  };
  for (const signal of endSignals()) process.on(signal, endWithIt);
  try {
    return await done;
  } finally {
    // Nothing is to follow while it ends.
    if (ending.signal.aborted) await new Promise(() => {});
    for (const signal of endSignals()) process.off(signal, endWithIt);
  }
}

/** Goes back from this version when it has failed too often, or when that was cut off. The program ends then. True when it could not. */
async function goBackWhenDue(dataDir: string, marker: LifecycleMarker, lock: HeldHomeLock): Promise<boolean> {
  if (!marker.undoNext?.begun && failedStarts(marker, GOODVIBES_VERSION, Date.now()).length < CRASH_LOOP_FAILED_START_THRESHOLD) return false;
  let message: string | undefined;
  try {
    message = await (await import('./update-rollback.ts')).goBackBeforeStart(dataDir, (why, work) => {
      console.warn(`[goodvibes-daemon] ${why}`);
      lock.noteService('waiting', why);
      return endAfter(dataDir, work);
    });
    lock.noteService('starting');
  } catch (err) {
    logProblem('It could not be found out whether the last update has to be undone', err, dataDir);
  }
  if (message === undefined) return true;
  console.error(`[goodvibes-daemon] ${message}`);
  lock.release();
  relaunchWhenUnwatched();
  endProgram(START_AGAIN);
}

/** Whether this version has yet to show that it runs. */
function isOnTrial(dataDir: string, { lastStartedVersion }: LifecycleMarker): boolean {
  if (lastStartedVersion === undefined || !isSameVersion(lastStartedVersion, GOODVIBES_VERSION)) return true;
  // Two commits of a checkout can have the same version.
  const root = ownCheckout()?.root;
  const plan = root === undefined ? undefined : readPlan(root);
  return plan?.step === 'new' && plan.dataDir === dataDir;
}

function watch(): Worker {
  const isBundled = import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WATCH);
  const thread = startThread(isBundled ? BUNDLED_WATCH : new URL('./start-watch-worker-entry.ts', import.meta.url));
  // It is no reason to go on.
  unrefTimer(thread);
  return thread;
}

/** Undefined when this start is only a trial, or when someone else has the data folder, and then nothing is noted. */
export async function beginServiceStart(dataDir: string): Promise<ServiceStart | undefined> {
  if (isStartCheck()) return undefined;
  let lock: HeldHomeLock;
  try {
    lock = acquireHomeSingleWriterLock(dataDir, { forService: true, retryMs: 0 });
  } catch {
    // The service says what is wrong when it gets there.
    return undefined;
  }
  const file = lifecycleFile(dataDir);
  const hasTriedToGoBack = await goBackWhenDue(dataDir, readLifecycle(file, GOODVIBES_VERSION), lock);
  let thread: Worker | undefined;
  const begin = (): boolean => {
    try {
      const before = readLifecycle(file, GOODVIBES_VERSION);
      writeLifecycle(file, withStart(before, GOODVIBES_VERSION, Date.now()));
      if (isOnTrial(dataDir, before)) thread = watch();
      return true;
    } catch (err) {
      logProblem('The start could not be noted', err, dataDir);
      return false;
    }
  };
  const isNoted = begin();
  const isUp = (): void => {
    if (thread) void endThread(thread);
    thread = undefined;
  };

  /** The start is over, and has not failed. */
  const drop = (): void => {
    try {
      writeLifecycle(file, withoutStart(readLifecycle(file, GOODVIBES_VERSION)));
    } catch (err) {
      logProblem('That this start has not failed could not be noted', err, dataDir);
    }
  };
  const ignoreErrors = (): void => {
    process.off('uncaughtException', onError);
    process.off('unhandledRejection', onError);
  };
  const end = (): void => {
    for (const signal of endSignals()) process.off(signal, onSignal);
    ignoreErrors();
    isUp();
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (isNoted) drop();
    end();
    // As long as the service doesn't listen for it itself, it ends the program at once.
    if (process.listenerCount(signal) === 0) endBy(signal, dataDir);
  };
  // `cleanLogOutput` logs such an error, and ends the program as long as the service doesn't run.
  const onError = (err: unknown): void => {
    if (isDiskFull(err) || whyNoRoom(dataDir) !== undefined) drop();
  };
  for (const signal of endSignals()) process.on(signal, onSignal);
  if (isNoted) {
    process.prependListener('uncaughtException', onError);
    process.prependListener('unhandledRejection', onError);
  }

  const mayWait: ServiceStart['mayWait'] = async (work) => {
    let isWaiting = false;
    try {
      return await endAfter(dataDir, (signal) => work(signal, () => {
        if (isWaiting || !isNoted) return;
        isWaiting = true;
        isUp();
        drop();
      }));
    } finally {
      if (isWaiting) {
        // While it goes back to another version, that one is noted.
        if (isSameVersion(readLifecycle(file, GOODVIBES_VERSION).version, GOODVIBES_VERSION)) begin();
        else thread = watch();
      }
    }
  };
  return {
    isNoted,
    hasTriedToGoBack,
    handOver: () => lock.release(),
    mayWait,
    isUp: () => { ignoreErrors(); isUp(); },
    end,
    drop: () => { end(); drop(); },
  };
}
