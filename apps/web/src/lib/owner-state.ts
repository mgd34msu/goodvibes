/** The user's name, picture and links as this window knows them, for every part of the page that shows them. `OwnerStateSync.tsx` reads them. */
import { useSyncExternalStore } from 'react';
import type { OwnerDetails } from '@goodvibes/client-runtime';
import type { Reading } from './use-readings.ts';

export interface OwnerHere {
  /** Missing until they were read, and while their part of GoodVibes is switched off. */
  readonly details: OwnerDetails | undefined;
  /** Their picture as a data address, when there is one and it is loaded. */
  readonly picture: string | undefined;
  readonly reading: Reading | undefined;
  /** Shows what a change was answered with, before the service tells of it. */
  readonly put: (details: OwnerDetails) => void;
  /** Reads them again after a press. */
  readonly load: () => void;
}

let here: OwnerHere | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function showOwner(next: OwnerHere | undefined): void {
  here = next;
  for (const listener of listeners) listener();
}

/** Nothing on a device that may not do everything. */
export const useOwner = (): OwnerHere | undefined => useSyncExternalStore(subscribe, () => here, () => undefined);
