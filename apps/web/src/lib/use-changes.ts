/** For pages that follow what changes in GoodVibes, on this page or in any other app. */
import { useSyncExternalStore } from 'react';
import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import type { ChangingList } from '@goodvibes/contracts';
import { useActiveClientStore } from './client-store.ts';

const nothingChanges = (): (() => void) => () => {};

/** Something that stands as it is in the state of the page's client. Undefined on a page without one. */
export function useActiveState<T>(read: (state: ClientRuntimeState) => T): T | undefined {
  const store = useActiveClientStore();
  const now = (): T | undefined => store ? read(store.getSnapshot()) : undefined;
  return useSyncExternalStore(store?.subscribe ?? nothingChanges, now, now);
}

/** Another number whenever something about this list has changed. */
export const useChangesOf = (list: ChangingList): number => useActiveState(({ listChanges }) => listChanges?.[list]) ?? 0;

/**
 * Another number whenever a part of GoodVibes was switched on or off. A page reads what it shows again then: with its part
 * switched off it says so, and it fills itself when that is on again.
 */
export const useSwitchings = (): number => useChangesOf('modules');
