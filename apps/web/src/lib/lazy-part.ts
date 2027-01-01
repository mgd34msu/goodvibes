/**
 * The parts of the page that are only fetched when they are needed. While the service is away, as during its restart,
 * such a part waits and loads by itself once the service answers again.
 */
import { lazy as reactLazy, useSyncExternalStore } from 'react';
import { PartFileError } from './chunk-loader.ts';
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
  while (!await checkForPwaUpdate().then(() => true, () => false)) await lookAgain();
}

/** Without a network the page may still count as connected for a while. The service on the same computer answers all the same. */
const mustWait = (): boolean => isServiceAway || navigator.onLine === false;

const lookAgain = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, LOOK_AGAIN_MS); });

/** Calls `load`, an `import()`, until its files could be had. The answer is undefined when only another page load helps. */
async function loaded<T>(load: () => Promise<T>, onWait?: () => void): Promise<{ readonly part: T } | undefined> {
  let isImportFailed = false;
  for (let isFirst = true; ; isFirst = false) {
    if (!isFirst || mustWait()) {
      onWait?.();
      await untilServiceAnswers();
    }
    try {
      return { part: await load() };
    } catch (err) {
      if (err instanceof PartFileError) {
        if (err.isGone) return undefined;
      } else {
        if (!isNotLoaded(err)) throw err;
        if (isImportFailed) return undefined;
        isImportFailed = true;
      }
    }
    if (!isFirst) await lookAgain();
  }
}

/** Loads a part before anybody needs it. When that fails nothing is said: `loadPart` does that once somebody opens it. */
export async function loadAhead(load: () => Promise<unknown>): Promise<void> {
  await loaded(load).catch(() => {});
}

/** Calls `load`, an `import()`, once its files can be had. `onWait` is called when that is not at once. */
export async function loadPart<T>(load: () => Promise<T>, onWait?: () => void): Promise<T> {
  const there = await loaded(load, onWait);
  if (there) return there.part;
  isPartMissing = true;
  tellListeners();
  return new Promise<T>(() => {});
}

/**
 * For what can't wait for a part. The answer is undefined while the service is away. The part then comes by itself, and is
 * there the next time.
 */
export function partIfThere<T>(load: () => Promise<T>): () => Promise<T | undefined> {
  let part: T | undefined;
  let loading: Promise<T | undefined> | undefined;
  return () => {
    if (part !== undefined) return Promise.resolve(part);
    loading ??= new Promise((resolve, reject) => {
      loadPart(load, () => resolve(undefined)).then(
        (loaded) => {
          part = loaded;
          resolve(loaded);
        },
        (err: unknown) => {
          loading = undefined;
          reject(err);
        },
      );
    });
    return loading;
  };
}

/** Calls `run` once the page is drawn and has nothing else to do. What is given back calls it off. */
export function whenIdle(run: () => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const waiting = requestIdleCallback(run);
    return () => cancelIdleCallback(waiting);
  }
  // Safari can't tell
  const waiting = setTimeout(run, 1_000);
  return () => clearTimeout(waiting);
}

/** As `lazy` of React, which gives a part up for good after the first failure and takes the whole page down with it. */
export const lazy: typeof reactLazy = (load) => reactLazy(() => loadPart(load));

/** Whether something was opened that only comes when the page itself is loaded again. */
export const useIsPartMissing = (): boolean => useSyncExternalStore(subscribe, () => isPartMissing, () => false);

/** Whether the connection is gone that was there before, as during a restart of the service. */
export const useIsServiceAway = (): boolean => useSyncExternalStore(subscribe, () => isServiceAway, () => false);
