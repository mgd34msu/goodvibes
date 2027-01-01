/** For a service that finds a disk which takes nothing more: it can't start, and nothing is wrong with its version. */
import { HomeLockBusyError } from '@goodvibes/kernel';
import { waitsForRoom, whyNoRoom } from '@goodvibes/sandbox';
import type { DaemonOptions } from './daemon-context.ts';
import { NoRoomForCopyError } from './database-backup.ts';
import { holdUntil, REST_AFTER_TRY } from './startup-hold.ts';
import { startDaemon, type RunningDaemon } from './server.ts';
import { beginServiceStart } from './service-start.ts';
import { StartNotice } from './startup-status.ts';
import { resolveGoodVibesV4Home } from './supervisor-detection.ts';

interface MissingRoom {
  /** For the person who waits. */
  readonly why: string;
  /** What has to fit, when that is known. */
  readonly bytes?: number | undefined;
}

/** Undefined when the start has failed for something else. */
function missingRoom(err: unknown, dataDir: string): MissingRoom | undefined {
  if (err instanceof HomeLockBusyError) return undefined;
  const noRoom = whyNoRoom(dataDir);
  if (noRoom !== undefined) return { why: waitsForRoom(noRoom) };
  return err instanceof NoRoomForCopyError ? { why: `${err.message} As soon as there is room, GoodVibes starts by itself.`, bytes: err.needed } : undefined;
}

/** Starts the service, as soon as there is room for it on the disk. */
export async function startWhenThereIsRoom(options: DaemonOptions, startImpl = startDaemon): Promise<RunningDaemon> {
  const dataDir = options.dataDir ?? resolveGoodVibesV4Home();
  let { start } = options;
  while (true) {
    const begun = performance.now();
    try {
      return await startImpl({ ...options, start });
    } catch (err) {
      const missing = options.checkStartOnly ? undefined : missingRoom(err, dataDir);
      if (!missing) throw err;
      const isThereRoom = (): boolean => whyNoRoom(dataDir, missing.bytes) === undefined;
      // Some disks only show that there is too little while the copy is written, and it is not to be written all the time.
      const next = isThereRoom() ? performance.now() + REST_AFTER_TRY * (performance.now() - begun) : 0;
      start?.isUp();
      start?.handOver();
      // For whoever has the page open.
      const notice = new StartNotice(options.host ?? '127.0.0.1', options.port ?? 4878, missing.why);
      await holdUntil(dataDir, missing.why, () => performance.now() >= next && isThereRoom());
      await notice.stop();
      start?.drop();
      start = await beginServiceStart(dataDir);
    }
  }
}
