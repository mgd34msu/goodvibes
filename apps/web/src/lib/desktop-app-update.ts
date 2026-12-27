/** Looks for a newer version of the desktop app in which this page is open, and installs it. */
import type { UpdateOverview } from '@goodvibes/contracts';
import { invokeTauri } from './desktop-bridge.ts';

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
