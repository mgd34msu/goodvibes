/**
 * The parts of the page that are only fetched when they are needed. While the service is away, as during its restart,
 * such a part waits and loads by itself once the service answers again.
 */
import { lazy as reactLazy, useSyncExternalStore } from 'react';
import { checkForPwaUpdate } from './pwa.ts';

const LOOK_AGAIN_MS = 1_000;

let isServiceAway = false;
let isPartMissing = false;
const listeners = new Set<() => void>();
const tellListeners = (): void => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function noteServiceAway(isAway: boolean): void {
  if (isServiceAway === isAway) return;
  isServiceAway = isAway;
  tellListeners();
}

const isNotLoaded = (err: unknown): boolean =>
  /dynamically imported module|importing a module script|module script failed|unable to preload/i.test(String(err));

async function untilServiceAnswers(): Promise<void> {
  while (!await checkForPwaUpdate().then(() => true, () => false)) {
    await new Promise((resolve) => { setTimeout(resolve, LOOK_AGAIN_MS); });
  }
}

/** Calls `load`, an `import()`, once its files can be had. Some browsers never ask again for a file that failed before. */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  // Without a network the page may still count as connected for a while. The service on the same computer answers all the same.
  if (isServiceAway || navigator.onLine === false) await untilServiceAnswers();
  try {
    return await load();
  } catch (err) {
    if (!isNotLoaded(err)) throw err;
  }
  await untilServiceAnswers();
  try {
    return await load();
  } catch (err) {
    if (!isNotLoaded(err)) throw err;
  }
  isPartMissing = true;
  tellListeners();
  return new Promise<T>(() => {});
}

/** As `lazy` of React, which gives a part up for good after the first failure and takes the whole page down with it. */
export const lazy: typeof reactLazy = (load) => reactLazy(() => loadPart(load));

/** Whether something was opened that only comes when the page itself is loaded again. */
export const useIsPartMissing = (): boolean => useSyncExternalStore(subscribe, () => isPartMissing, () => false);

/** Whether the connection is gone that was there before, as during a restart of the service. */
export const useIsServiceAway = (): boolean => useSyncExternalStore(subscribe, () => isServiceAway, () => false);
