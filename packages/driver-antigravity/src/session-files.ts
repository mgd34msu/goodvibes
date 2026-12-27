/**
 * The files `agy` keeps a conversation in. It reopens one in the folder it was begun in, whatever folder
 * it is told, so that folder is looked up here first. A conversation begun only to read the account is
 * removed again, since `agy` lists it with the user's own.
 */
import { constants, Database } from 'bun:sqlite';
import { closeSync, fstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { byteFields } from '@goodvibes/driver-core/protobuf';
import type { HeldFolder } from '@goodvibes/sandbox';
import { findOwnFolder, openFileIn, readOwnFile } from './own-folder.ts';
import type { AntigravityProfilePaths } from './profile.ts';

type Paths = Pick<AntigravityProfilePaths, 'profileDir' | 'appDataDir'>;

/** `agy` makes random ids. Nothing else ever becomes part of a path. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_METADATA_BYTES = 1024 * 1024;
/** SQLite's own files beside a database. */
const DATABASE_FILES = ['.db', '.db-wal', '.db-shm', '.db-journal'] as const;

/** The metadata of a conversation: its folders, and whose they are. */
const FOLDER_ENTRY = 1;
const FOLDER_ENTRY_ADDRESS = 1;
const FOLDER_ADDRESS = 7;
const OWNER = 6;

const conversations = ({ appDataDir }: Paths): string => join(appDataDir, 'conversations');

/** The database of a conversation: its real path, and what tells it from another one that takes its place. */
export function conversationDatabase(paths: Paths, sessionId: string): { readonly path: string; readonly id: string } | undefined {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const folder = findOwnFolder(paths.profileDir, conversations(paths));
  if (!folder) return undefined;
  try {
    const name = `${sessionId}.db`;
    const fd = openFileIn(folder, name);
    if (fd === undefined) return undefined;
    const { dev, ino } = fstatSync(fd);
    closeSync(fd);
    return { path: join(folder.path, name), id: `${dev}:${ino}` };
  } finally {
    folder.close();
  }
}

/** Opens the database at a real path to read it. SQLite refuses a link that is put there meanwhile. */
export function openConversation(path: string): Database {
  return new Database(path, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW);
}

function text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readMetadata(databasePath: string): Uint8Array | undefined {
  const database = openConversation(databasePath);
  try {
    database.exec('PRAGMA busy_timeout = 100');
    const rows = database
      .query<{ metadata: unknown }, [number]>('SELECT iif(length(data) <= ?, data, NULL) AS metadata FROM trajectory_metadata_blob LIMIT 2')
      .all(MAX_METADATA_BYTES);
    const metadata = rows.length === 1 ? rows[0]!.metadata : undefined;
    return metadata instanceof Uint8Array ? metadata : undefined;
  } finally {
    database.close();
  }
}

function foldersInDatabase(databasePath: string, sessionId: string): readonly string[] {
  const metadata = readMetadata(databasePath);
  if (!metadata) return [];
  const addresses: string[] = [];
  for (const [field, value] of byteFields(metadata)) {
    if (field === OWNER && text(value).toLowerCase() !== sessionId.toLowerCase()) return [];
    if (field === FOLDER_ADDRESS) addresses.push(text(value));
    if (field !== FOLDER_ENTRY) continue;
    for (const [part, address] of byteFields(value)) {
      if (part === FOLDER_ENTRY_ADDRESS) addresses.push(text(address));
    }
  }
  // Throws for an address that is not one of a file.
  return addresses.map((address) => fileURLToPath(address));
}

function place(folder: string): string {
  let real: string;
  try {
    real = realpathSync(folder);
  } catch {
    real = resolve(folder);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** Of each folder of a conversation, whether it is `cwd`. Empty when its folders are not known. */
function foldersAre(cwd: string, paths: Paths, sessionId: string): readonly boolean[] {
  try {
    const database = conversationDatabase(paths, sessionId);
    if (database) return foldersInDatabase(database.path, sessionId).map((folder) => place(folder) === place(cwd));
    // Before 1.5 a small file named the one folder, in the words `agy` was given.
    const note = SESSION_ID.test(sessionId)
      ? readOwnFile(paths.profileDir, join(conversations(paths), `${sessionId}.meta`), MAX_METADATA_BYTES)
      : undefined;
    if (!note) return [];
    const { cwd: noted } = JSON.parse(note.toString('utf8')) as { readonly cwd?: unknown };
    return typeof noted === 'string' ? [noted === cwd] : [];
  } catch {
    return [];
  }
}

/** Whether a stored conversation surely belongs to another folder. */
export function antigravitySessionIsElsewhere(paths: Paths, sessionId: string, cwd: string): boolean {
  const folders = foldersAre(cwd, paths, sessionId);
  return folders.length > 0 && !folders.includes(true);
}

/** Remove a conversation that was begun in `cwd` and nowhere else. */
export async function removeAntigravitySession(paths: Paths, sessionId: string | undefined, cwd: string): Promise<void> {
  if (!sessionId || !SESSION_ID.test(sessionId)) return;
  const folders = foldersAre(cwd, paths, sessionId);
  if (folders.length === 0 || folders.includes(false)) return;
  const left: ReadonlyArray<readonly [path: string, names: readonly string[]]> = [
    [conversations(paths), [...DATABASE_FILES, '.meta'].map((ending) => `${sessionId}${ending}`)],
    [join(paths.appDataDir, 'annotations'), [`${sessionId}.pbtxt`]],
    [join(paths.appDataDir, 'brain'), [sessionId]],
  ];
  for (const [path, names] of left) {
    let folder: HeldFolder | undefined;
    try {
      folder = findOwnFolder(paths.profileDir, path);
      for (const name of names) await folder?.removeAll(name);
    } catch (err) {
      console.warn(`[goodvibes] Could not remove what reading the Antigravity account left in ${path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      folder?.close();
    }
  }
}
