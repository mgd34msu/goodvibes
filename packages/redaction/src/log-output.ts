import { formatWithOptions } from 'node:util';
import { redactLogText } from './index.ts';

const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;

let knownValues: () => readonly string[] = () => [];
let isCleaned = false;

/** Tells the log which stored passwords and keys to hide on top of what shows by its form that it is one. */
export function hideInLogs(values: () => readonly string[]): void {
  knownValues = values;
}

function cleanLine(args: readonly unknown[]): string {
  let values: readonly string[] = [];
  try {
    values = knownValues();
  } catch {
    // The vault cannot be read right now: the line is still written, without what only the vault knows.
  }
  return redactLogText(formatWithOptions({ colors: false }, ...args), { secretValues: values });
}

/** A text as it may stand in the log, for what is kept of it elsewhere. */
export const cleanForLog = (text: string): string => cleanLine([text]);

const MOST_UNSHOWN = 100;
let unshown: string[] | undefined;

/**
 * For a program that draws on the whole terminal, across which its log would stand: what it logs from here on is kept instead.
 * What this returns ends that, and gives the last of it.
 */
export function keepLogOffScreen(): () => readonly string[] {
  const kept: string[] = [];
  unshown = kept;
  return () => {
    if (unshown === kept) unshown = undefined;
    return kept;
  };
}

/** Gets an error that nobody has handled, and says whether the program can go on. Without one, no program does. */
let goesOnAfter: ((err: unknown) => boolean) | undefined;

/**
 * For a service once it runs: an error that nobody has handled no longer ends it, with all that is at work in it. `note` gets
 * each such error and writes it down. Where it gives false, the service can't work any more, and ends as without it. What this
 * returns takes that back.
 */
export function goOnAfterErrors(note: (err: unknown) => boolean): () => void {
  goesOnAfter = note;
  return () => { if (goesOnAfter === note) goesOnAfter = undefined; };
}

/**
 * Hides passwords, keys, tokens and card numbers in everything this process logs from here on, errors that end it
 * included. For the start of a program only, because it changes `console` for all of it. `endProgram` is what ends it.
 */
export function cleanLogOutput(endProgram: (code: number) => void): void {
  if (isCleaned) return;
  isCleaned = true;
  for (const method of METHODS) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      const line = cleanLine(args);
      if (!unshown) return write(line);
      unshown.push(line);
      if (unshown.length > MOST_UNSHOWN) unshown.shift();
    };
  }
  const onError = (err: unknown): void => {
    try {
      if (goesOnAfter?.(err)) return;
    } catch {
      // What can't even be written down ends it.
    }
    console.error(err);
    endProgram(1);
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
}
