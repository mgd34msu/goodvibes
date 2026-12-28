/** What is typed for one of several, such as a project: it stands there again when that one is open again, and never in another one. */
import type { Dispatch, SetStateAction } from 'react';
import { usePlaceState } from './page-place.ts';

/** As `usePlaceState`, with a value of its own for each `owner`. What is set later still goes to the one it was typed for. */
export function useTypedFor<T>(name: string, owner: string, initial: T): readonly [T, Dispatch<SetStateAction<T>>] {
  const [all, setAll] = usePlaceState<Readonly<Record<string, T>>>(name, {});
  const change = (next: SetStateAction<T>): void => setAll((now) => ({
    ...now,
    [owner]: next instanceof Function ? next(now[owner] ?? initial) : next,
  }));
  return [all[owner] ?? initial, change];
}
