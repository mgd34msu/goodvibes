/** Where the outside programs keep what belongs to an account. */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_ACCOUNT, HOME_FIELD, SHARE_FIELD, type DriverId } from '@goodvibes/contracts';
import { antigravityProfileFolder } from '@goodvibes/driver-antigravity';
import { claudeConfigDir, resolveClaudeProfileDir } from '@goodvibes/driver-claude-code';
import { codexHomeDir, expandHome, resolveIsolatedHarnessProfileDir } from '@goodvibes/driver-core';

export interface AccountFolders {
  /** With the sign-in of the account. */
  readonly own?: string | undefined;
  /** With conversations and settings, for an account that shares those of another one. */
  readonly shared?: string | undefined;
}

export interface AccountPlace {
  readonly driverId: DriverId;
  readonly id: string;
  /** The fields that count, without secrets. */
  readonly fields: Readonly<Record<string, string | undefined>>;
  /** The variables the program is started with. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** `first`: the first account of the program, for one that shares its folder. */
export function accountFolders(account: AccountPlace, first: AccountPlace, dataDir: string): AccountFolders {
  const { driverId, id, fields, env } = account;
  const typed = fields[HOME_FIELD]?.trim();
  const isFirst = id === FIRST_ACCOUNT;
  switch (driverId) {
    case 'codex': {
      if (isFirst) return { own: resolve(typed ? expandHome(typed) : codexHomeDir(env)) };
      // Not the folder with the links, which would be in the way of what Codex keeps itself.
      if (fields[SHARE_FIELD] === 'off') return { own: typed ? resolve(expandHome(typed)) : ownCodexFolder(`${id}-alone`, dataDir) };
      return { own: ownCodexFolder(id, dataDir), shared: accountFolders(first, first, dataDir).own };
    }
    case 'claude-code':
      return { own: typed ? expandHome(typed) : resolveClaudeProfileDir(dataDir, id, { create: false }) ?? claudeConfigDir(env, process.cwd()) };
    case 'antigravity':
      return { own: antigravityProfileFolder(dataDir, id) };
    default:
      return {};
  }
}

function ownCodexFolder(id: string, dataDir: string): string {
  return resolveIsolatedHarnessProfileDir('codex', dataDir, id);
}

/**
 * Where the conversations of an account lie, with links resolved: another account of the program with the
 * same place can go on with them. Nothing for a program whose accounts keep them apart.
 */
export function conversationPlace(driverId: DriverId, folders: AccountFolders): string | undefined {
  const place = driverId === 'codex' || driverId === 'claude-code' ? folders.shared ?? folders.own : undefined;
  if (place === undefined) return undefined;
  try {
    return realpathSync(place);
  } catch {
    return resolve(place);
  }
}
