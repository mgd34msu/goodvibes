/* The command that ends GoodVibes, for the texts that ask a person to. */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** As it is typed. It names the data folder when that is not the usual one, so that it never ends another GoodVibes. */
export function stopCommand(dataDir: string): string {
  const isUsual = dataDir === join(homedir(), '.goodvibes', 'v4') && !process.env['GOODVIBES_HOME'];
  return `${isUsual ? '' : `GOODVIBES_HOME='${dataDir.replaceAll("'", String.raw`'\''`)}' `}goodvibes service stop`;
}
