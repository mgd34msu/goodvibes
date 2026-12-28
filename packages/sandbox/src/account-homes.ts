/** Which folders in `/home` are the home of an account, and which are another place for a person's files, such as a drive. */
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CLOSED_HOME_SUBPATHS, isPathAtOrInside, isPathEqual } from './paths.ts';
import { LINUXBREW_FOLDER } from './program-folders.ts';

const ACCOUNTS = '/etc/passwd';
/** The homes in it, and what tells whether it is still the same list: every command asks for them. */
let accounts: { readonly state: string; readonly homes: readonly string[] } | undefined;

/** The list of accounts. One that comes from a server isn't in it, nor is a person's on a Mac. */
function homesOfAccounts(): readonly string[] {
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(ACCOUNTS);
    const state = `${ino} ${size} ${mtimeMs} ${ctimeMs}`;
    if (accounts?.state !== state) {
      accounts = { state, homes: readFileSync(ACCOUNTS, 'utf8').split('\n').flatMap((line) => line.split(':')[5] ?? []).filter((home) => home.startsWith('/')) };
    }
    return accounts.homes;
  } catch {
    return [];
  }
}

function canOpen(folder: string, how: number): boolean {
  try {
    accessSync(folder, how);
    return true;
  } catch {
    return false;
  }
}

/** Whether a folder in `/home` is a drive or something like it, and not the home of an account. */
export const isPlaceInHomes = (top: string): boolean =>
  canOpen(top, constants.R_OK | constants.X_OK)
  && !isPathAtOrInside(LINUXBREW_FOLDER, top)
  && !homesOfAccounts().some((home) => isPathEqual(home, top))
  && ![...CLOSED_HOME_SUBPATHS,'.bashrc', '.zshrc', '.profile', 'Library'].some((name) => existsSync(join(top, name)));

/**
 * Whether a command can't be shown this although it is asked for by its path, because it lies in a home folder that isn't
 * the person's: that one as a whole, and what is closed in every home folder. A project there is like any other.
 */
export function isClosedInOtherHome(path: string, realHome: string, ignoreCase?: boolean): boolean {
  const top = /^\/(?:home|users)\/[^/]+/i.exec(path)?.[0];
  if (top === undefined || (realHome !== '' && isPathAtOrInside(path, realHome, ignoreCase))) return false;
  if (!canOpen(top, constants.X_OK)) return true;
  if (isPathEqual(path, top, ignoreCase)) return !isPlaceInHomes(top);
  return CLOSED_HOME_SUBPATHS.map((name) => join(top, name))
    .some((closed) => isPathAtOrInside(path, closed, ignoreCase) || (isPathAtOrInside(closed, path, ignoreCase) && existsSync(closed)));
}
