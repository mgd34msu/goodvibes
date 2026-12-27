import { useState, type Dispatch, type SetStateAction } from 'react';
import { placeBefore, useKeptPlace } from './page-place.ts';

/**
 * As `usePlaceState`, for the choices and the rows of a form that may hold a key or a password. `toKeep` leaves the text out:
 * `page-keep.ts` puts it back by itself, unless it is a secret.
 */
export function useTypedPlace<T>(name: string, initial: T | (() => T), toKeep: (value: T) => T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => placeBefore<T>(name) ?? (initial instanceof Function ? initial() : initial));
  useKeptPlace(name, () => toKeep(value));
  return [value, setValue];
}
