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

/**
 * Hides passwords, keys, tokens and card numbers in everything this process logs from here on, errors that end it
 * included. For the start of a program only, because it changes `console` for all of it. `endProgram` is what ends it.
 */
export function cleanLogOutput(endProgram: (code: number) => void): void {
  if (isCleaned) return;
  isCleaned = true;
  for (const method of METHODS) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => write(cleanLine(args));
  }
  const endWith = (err: unknown): void => {
    console.error(err);
    endProgram(1);
  };
  process.on('uncaughtException', endWith);
  process.on('unhandledRejection', endWith);
}
