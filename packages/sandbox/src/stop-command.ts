/* The commands that the texts for a person name. */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The command as it is typed. It names the data folder when that is not the usual one, so that it never means another GoodVibes. */
export function asTyped(command: string, dataDir: string): string {
  const isUsual = dataDir === join(homedir(), '.goodvibes', 'v4') && !process.env['GOODVIBES_HOME'];
  return `${isUsual ? '' : `GOODVIBES_HOME='${dataDir.replaceAll("'", String.raw`'\''`)}' `}${command}`;
}

export const stopCommand = (dataDir: string): string => asTyped('goodvibes service stop', dataDir);
