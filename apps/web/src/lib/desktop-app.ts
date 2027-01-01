/** The version of the desktop app itself, in which this page is open, and starting the one that is in its place now. */
import { invokeTauri } from './desktop-bridge.ts';
import { untilFilesAreKept } from './draft-storage.ts';

export interface AppOnDisk {
  /** The version that starts the next time. Empty when it doesn't say it. */
  readonly version: string;
  /** What an update takes the place of. None when the app did not come in a package of a release. */
  readonly place?: string | null | undefined;
  /** Whether it is another version than the one that runs. */
  readonly isAnother: boolean;
}

const STILL_KEEPING = 'Files you have attached are still being stored. The app starts again when that is done. To start it at once, press "Update" at the top. The files may be missing then.';
const NO_ANSWER = 'Another window of GoodVibes does not answer. The app starts again as soon as it does. To start it at once, press "Update" at the top. What is typed in that window may be missing then.';

export const appOnDisk = (): Promise<AppOnDisk | null> => invokeTauri<AppOnDisk>('get_app_on_disk');

/** Whoever waits for less than this needs no explanation. */
const SAY_AFTER_MS = 1_000;
let isWaiting = false;

/**
 * Ends the app and starts the version that is in its place now, with the same windows and all that is written in them. It
 * waits until the attached files are kept and each window has kept what is typed there, but no longer when it is asked
 * again meanwhile.
 * @param say hears why it takes long
 */
export async function restartDesktopApp(say?: (why: string) => void): Promise<void> {
  if (!isWaiting) {
    isWaiting = true;
    const timer = setTimeout(() => say?.(STILL_KEEPING), SAY_AFTER_MS);
    await untilFilesAreKept();
    clearTimeout(timer);
    isWaiting = false;
  }
  const timer = setTimeout(() => say?.(NO_ANSWER), SAY_AFTER_MS);
  try {
    await invokeTauri('restart_desktop_app');
  } finally {
    clearTimeout(timer);
  }
}
