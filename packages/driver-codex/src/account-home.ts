/**
 * A Codex account that shares the conversations and settings of another one: a small folder with the
 * sign-in, in which everything else is a link into the shared Codex folder.
 */
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { AccountUnavailableError } from '@goodvibes/driver-core';
import { record, type Fields } from './fields.ts';

export interface CodexHome {
  /** With the sign-in. */
  readonly folder: string;
  /** With conversations and settings, when they are not in `folder` too. */
  readonly shared?: string | undefined;
}

export interface PreparedHome {
  readonly variables: Readonly<Record<string, string>>;
  readonly arguments: readonly string[];
  /** What is not shared although it should be, and why. */
  readonly warnings: readonly string[];
}

/** Made before Codex does, so that they can be linked from the start. */
const SHARED_FOLDERS = [
  'sessions',
  'archived_sessions',
  'sqlite',
  'shell_snapshots',
  'worktrees',
  'skills',
  'plugins',
  'cache',
  'logs',
  'mcp-oauth-locks',
  'thread-writer-locks',
] as const;

const WRITER_LOCKS = 'thread-writer-locks';
/** They hold nothing that is worth keeping. */
const REPLACEABLE = new Set(['mcp-oauth-locks', WRITER_LOCKS, '.sqlite-maintenance.lock']);
const SETTINGS_FILE = 'config.toml';

/** `own`: each account has one of its own, and an old link goes. `alone`: nothing happens to it. */
function treatment(name: string): 'link' | 'own' | 'alone' {
  if (name === 'auth.json' || name === 'auth.lock') return 'alone';
  if (/^models_cache(?:\.[^/]+)?\.json$/.test(name)) return 'own';
  // SQLite puts its lock files beside the path a database is opened by, so there may be only one path.
  if (/\.sqlite(?:-wal|-shm|-journal)?$/.test(name)) return 'own';
  return name === 'log' || name === 'memories' || name === 'tmp' || name === '.DS_Store' ? 'alone' : 'link';
}

const inFolder = new Map<string, Promise<unknown>>();

/** Call before every start of Codex: a newer Codex can have put something new into the shared folder. */
export function prepareCodexHome(home: CodexHome, env: Readonly<Record<string, string | undefined>>): Promise<PreparedHome> {
  const { folder, shared } = home;
  const before = inFolder.get(folder) ?? Promise.resolve();
  const prepared = before.catch(() => {}).then(async (): Promise<PreparedHome> => {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (shared === undefined) return { variables: { CODEX_HOME: folder }, arguments: [], warnings: [] };
    return {
      variables: { CODEX_HOME: folder, ...(env['CODEX_SQLITE_HOME']?.trim() ? {} : { CODEX_SQLITE_HOME: shared }) },
      // Codex unpacks these under its home and writes the path into the settings, which all accounts share.
      arguments: ['-c', `marketplaces.openai-bundled.source=${JSON.stringify(join(folder, '.tmp', 'bundled-marketplaces', 'openai-bundled'))}`],
      warnings: await linkHome(folder, shared),
    };
  });
  inFolder.set(folder, prepared);
  const done = (): void => { if (inFolder.get(folder) === prepared) inFolder.delete(folder); };
  void prepared.then(done, done);
  return prepared;
}

async function linkHome(folder: string, shared: string): Promise<readonly string[]> {
  await mkdir(shared, { recursive: true });
  if (resolve(folder) === resolve(shared) || await realpath(folder) === await realpath(shared)) {
    throw new AccountUnavailableError(`The account and the shared Codex have the same folder, ${shared}.`);
  }
  if ((await look(join(folder, 'auth.json')))?.isSymbolicLink()) {
    throw new AccountUnavailableError(`${join(folder, 'auth.json')} is a link, so this account would use the sign-in of another one. Remove the link, then sign in.`);
  }
  await Promise.all(SHARED_FOLDERS.map((name) => mkdir(join(shared, name), { recursive: true })));
  if (!await look(join(shared, SETTINGS_FILE))) await bringSettingsBack(folder, shared);
  const warnings: string[] = [];
  for (const name of await readdir(shared)) {
    const kind = treatment(name);
    if (kind === 'alone') continue;
    const warning = kind === 'own' ? await dropLink(join(folder, name)) : await link(name, folder, shared);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

async function look(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((err: unknown) => {
    if (record(err)?.['code'] === 'ENOENT') return undefined;
    throw err;
  });
}

async function dropLink(path: string): Promise<undefined> {
  if ((await look(path))?.isSymbolicLink()) await unlink(path);
}

/** Gives the reason when something else is in the way. */
async function link(name: string, folder: string, shared: string): Promise<string | undefined> {
  const path = join(folder, name);
  const target = join(shared, name);
  const there = await look(path);
  if (there?.isSymbolicLink()) {
    if (resolve(folder, await readlink(path)) === target) return undefined;
    await unlink(path);
  } else if (there) {
    const isFree = name === SETTINGS_FILE ? await bringSettingsBack(folder, shared)
      : REPLACEABLE.has(name) && !(name === WRITER_LOCKS && await isWrittenTo(path));
    if (!isFree) {
      return name === WRITER_LOCKS
        ? `Another Codex may be writing in ${path}, so it is left as it is until later.`
        : `${path} is in the way of the shared ${target}, so this account does not share it. Move it away to share it again.`;
    }
    await rm(path, { recursive: true, force: true });
  }
  const isFolder = (await stat(target).catch(() => undefined))?.isDirectory() === true;
  try {
    await symlink(target, path, isFolder ? 'junction' : 'file');
  } catch (err) {
    const code = record(err)?.['code'];
    // Another start has made it in the meantime, or Windows does not let this user link files: then the account has its own.
    if (code !== 'EEXIST' && !(process.platform === 'win32' && !isFolder && code === 'EPERM')) throw err;
  }
  return undefined;
}

async function isWrittenTo(locks: string): Promise<boolean> {
  return (await readdir(locks)).some((name) => name.endsWith('.lock') && name !== '.coordination.lock');
}

/**
 * A program that saves the settings by renaming a new file over them leaves a file where the link was.
 * When it is the newer one, it goes into the shared folder. `true` when the link can be made again.
 */
async function bringSettingsBack(folder: string, shared: string): Promise<boolean> {
  const path = join(folder, SETTINGS_FILE);
  const own = await look(path);
  if (!own?.isFile()) return false;
  const target = join(shared, SETTINGS_FILE);
  const other = await stat(target).catch(() => undefined);
  const text = await readFile(path, 'utf8');
  if (other && await readFile(target, 'utf8') === text) return true;
  if (other && other.mtimeMs >= own.mtimeMs) return false;
  await writeFile(target, text);
  return true;
}

/**
 * Only a sign-in in a file is kept apart for each account. Names of the setting and its values:
 * `cli_auth_credentials_store` = `file` (when not set), `keyring`, `auto`.
 */
export function refuseKeychain(config: Fields | undefined): void {
  const store = config?.['cli_auth_credentials_store'];
  if (store === 'keyring' || store === 'auto') {
    throw new AccountUnavailableError(
      `Codex keeps its sign-in in the keychain of this computer, where a second account cannot be kept apart. Set cli_auth_credentials_store to "file" in ${SETTINGS_FILE} of the shared Codex folder, then sign in again.`,
    );
  }
}
