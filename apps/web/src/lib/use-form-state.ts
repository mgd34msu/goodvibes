import { useState, type Dispatch, type SetStateAction } from 'react';
import { placeBefore, useKeptPlace } from './page-state.ts';

/**
 * As `usePlaceState`, for the choices and the rows of a form that may hold a key or a password. `toKeep` leaves the text out:
 * `page-state-restore.ts` puts it back by itself, unless it is a secret. `follow` is for what stands on something that can have been
 * changed elsewhere while the page was loaded.
 */
export function useTypedPlace<T>(
  name: string,
  initial: T | (() => T),
  toKeep: (value: T) => T,
  follow: (kept: T) => T = (kept) => kept,
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    const kept = placeBefore<T>(name);
    if (kept !== undefined) return follow(kept);
    return initial instanceof Function ? initial() : initial;
  });
  useKeptPlace(name, () => toKeep(value));
  return [value, setValue];
}
