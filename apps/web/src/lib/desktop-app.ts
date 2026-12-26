/** The version of the desktop app itself, in which this page is open, and updating it. */
import type { UpdateOverview } from '@goodvibes/contracts';
import { invokeTauri } from './desktop-bridge.ts';
import { untilFilesAreKept } from './kept-drafts.ts';

export interface AppOnDisk {
  /** The version that starts the next time. Empty when it doesn't say it. */
  readonly version: string;
  /** What an update takes the place of. None when the app did not come in a package of a release. */
  readonly place?: string | null | undefined;
  /** Whether it is another version than the one that runs. */
  readonly isAnother: boolean;
}

export const appOnDisk = (): Promise<AppOnDisk | null> => invokeTauri<AppOnDisk>('get_app_on_disk');

/** Ends the app and starts the version that is in its place now, with the same windows and all that is written in them. */
export async function restartDesktopApp(): Promise<void> {
  await untilFilesAreKept();
  await invokeTauri('restart_desktop_app');
}

const LOOK_AGAIN_AFTER_MS = 60 * 60_000;
let looked: { readonly at: number; readonly overview: UpdateOverview } | undefined;

/** Asks for the newest version of the app. `isFresh` asks now, otherwise an answer of the last hour will do. */
export async function lookForAppUpdate(isFresh: boolean): Promise<UpdateOverview | undefined> {
  if (!isFresh && looked && Date.now() - looked.at < LOOK_AGAIN_AFTER_MS) return looked.overview;
  const overview = await invokeTauri<UpdateOverview>('look_for_app_update');
  if (!overview) return undefined;
  looked = { at: Date.now(), overview };
  return overview;
}

/** Updates the app. `onState` hears how far it is, and the answer says how it has ended. */
export async function installAppUpdate(onState: (overview: UpdateOverview) => void): Promise<UpdateOverview | undefined> {
  const take = (event: Event): void => onState((event as CustomEvent<UpdateOverview>).detail);
  window.addEventListener('goodvibes:app-update', take);
  try {
    looked = undefined;
    return await invokeTauri<UpdateOverview>('install_app_update') ?? undefined;
  } finally {
    window.removeEventListener('goodvibes:app-update', take);
  }
}
