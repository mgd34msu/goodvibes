/**
 * The start after an update where neither systemd nor launchd sees to it. The program that has made the update stays until
 * the new version has shown that it runs, and starts it again when it fails before that. So a version that does not run here
 * has its failed starts, after which the version before comes back by itself. What a failed start is, and when a version has
 * shown that it runs, the service itself writes down in `lifecycle.json`.
 */
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { claimIn, type HomeOwnerClaim } from '@goodvibes/kernel/home-lock';
import { whyNoRoom } from '@goodvibes/sandbox';
import { holdUntil } from './startup-hold.ts';
import { CRASH_LOOP_FAILED_START_THRESHOLD, lifecycleFile, readLifecycle } from './lifecycle-marker.ts';
import { relaunchDaemonDetached, type RelaunchDaemonDetachedResult } from './relaunch.ts';
import { START_AGAIN } from './supervisor-detection.ts';

const LOOK_MS = 1_000;
/** What systemd waits, too. Whatever it has failed for may be over by then. */
const AGAIN_AFTER_MS = 3_000;
/** The last of them is one of the version before. When that fails as well, no other will do better. */
const MOST_FAILED_STARTS = CRASH_LOOP_FAILED_START_THRESHOLD + 1;
/** Somebody has ended it, or the whole computer. */
const ORDERED: ReadonlySet<string | null> = new Set(['SIGTERM', 'SIGINT', 'SIGHUP']);

export interface WatchedStart extends RelaunchDaemonDetachedResult {
  /** Settles when nobody has to stay for the service any more. */
  readonly whenItRuns?: Promise<void> | undefined;
}

interface Service {
  readonly started: RelaunchDaemonDetachedResult;
  readonly at: number;
  /** What stood in the data folder before it. An AppImage may run its programs under another process than the one started. */
  readonly claimBefore: HomeOwnerClaim | null;
  /** With which code it has ended. */
  readonly end: { code?: number | undefined };
}

function start(dataDir: string): Service {
  const at = Date.now();
  const claimBefore = claimIn(dataDir);
  const end: Service['end'] = {};
  const started = relaunchDaemonDetached({
    spawnImpl: (...how) => {
      const child = spawn(...how);
      child.once('error', () => { end.code ??= 1; });
      child.once('exit', (code, signal) => { end.code = code ?? (ORDERED.has(signal) ? 0 : 1); });
      return child;
    },
  });
  if (!started.ok) end.code = 1;
  return { started, at, claimBefore, end };
}

async function untilItRuns(first: Service, dataDir: string): Promise<void> {
  const claimOf = ({ claimBefore }: Service): HomeOwnerClaim | undefined => {
    const claim = claimIn(dataDir);
    return claim === null || (claim.pid === claimBefore?.pid && claim.claimedAt === claimBefore.claimedAt) ? undefined : claim;
  };
  const failedStarts = (): readonly number[] => readLifecycle(lifecycleFile(dataDir), GOODVIBES_VERSION).failedStartTimestamps;
  let service = first;
  for (let failed = 0; ;) {
    await pause(LOOK_MS);
    const { code } = service.end;
    const claim = claimOf(service);
    if (code === undefined) {
      // Each start counts as failed until it is known to be none. A service of 4.4.0 or earlier doesn't say how far it is.
      if (claim && (claim.service ?? 'running') === 'running' && failedStarts().length === 0) return;
      continue;
    }
    if (code === 0 || claim?.service === 'ending') return;
    if (code !== START_AGAIN) {
      const isCounted = failedStarts().some((at) => at >= service.at);
      // It has said itself what is wrong, and would say so again. Without room on the disk, its next start waits.
      if (!isCounted && whyNoRoom(dataDir) === undefined) {
        // A terminal does not hear it.
        if (process.stderr.isTTY) console.error('[goodvibes-daemon] GoodVibes has ended right after its start. Start it again to see why.');
        return;
      }
      if (isCounted) failed += 1;
      if (failed === MOST_FAILED_STARTS) {
        console.error(`[goodvibes-daemon] GoodVibes has failed ${failed} times right after its start, so it is not started again.`);
        return;
      }
      const next = performance.now() + AGAIN_AFTER_MS;
      // Whoever ends GoodVibes meanwhile ends this program.
      await holdUntil(dataDir, 'GoodVibes has failed right after its start. It is started again.', () => performance.now() >= next);
    }
    service = start(dataDir);
  }
}

export function relaunchUntilItRuns(dataDir: string): WatchedStart {
  const service = start(dataDir);
  return service.started.ok ? { ...service.started, whenItRuns: untilItRuns(service, dataDir) } : service.started;
}
