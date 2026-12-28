/**
 * What the terminal does without a press of the person: it reads the open screen again when something has changed. A
 * module that is switched off is switched on by what a person opens or chooses, and never by such a reading.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const byItself = new AsyncLocalStorage<boolean>();

export const doByItself = <T>(work: () => T): T => byItself.run(true, work);

export const isByItself = (): boolean => byItself.getStore() === true;

/** For work that waits: it runs for whoever has asked for it now. */
export function askedNow(): <T>(work: () => T) => T {
  const isAskedByItself = isByItself();
  return (work) => byItself.run(isAskedByItself, work);
}
