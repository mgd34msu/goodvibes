import { join } from 'node:path';

/**
 * Where a browser made from Chromium keeps its data when a command starts it on Linux: with the command's temporary files. The
 * folder of the person is closed, and such a browser doesn't even start when it can't write reports about crashes there, not
 * even with a profile of its own.
 */
export function browserHome(tmp: string): Readonly<Record<string, string>> {
  const home = join(tmp, '.config');
  return { CHROME_CONFIG_HOME: home, ...(process.env['CHROME_USER_DATA_DIR'] ? { CHROME_USER_DATA_DIR: join(home, 'chromium') } : {}) };
}
