/**
 * The files `agy` keeps a conversation in. It reopens one in the folder it was begun in, whatever folder
 * it is told, so that folder is looked up here first. A conversation begun only to read the account is
 * removed again, since `agy` lists it with the user's own.
 */
import { Database } from 'bun:sqlite';
import { lstatSync, readFileSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANTIGRAVITY_APP_DATA_NAME, type AntigravityProfilePaths } from './profile.ts';

type Paths = Pick<AntigravityProfilePaths, 'geminiDir'>;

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

export interface ProfileEntry {
  readonly path: string;
  readonly info: Stats;
}

/** Something in `agy`'s data folder, when nothing on the way to it is a link that leads out of there. */
export function profileEntry(paths: Paths, segments: readonly string[], kind: 'file' | 'directory'): ProfileEntry | undefined {
  try {
    let path = realpathSync(paths.geminiDir);
    let info = lstatSync(path);
    for (const segment of [ANTIGRAVITY_APP_DATA_NAME, ...segments]) {
      if (!info.isDirectory()) return undefined;
      path = join(path, segment);
      info = lstatSync(path);
    }
    const isKind = kind === 'file' ? info.isFile() : info.isDirectory();
    return isKind && realpathSync(path) === path ? { path, info } : undefined;
  } catch {
    return undefined;
  }
}

function conversationFile(paths: Paths, sessionId: string, ending: string): ProfileEntry | undefined {
  return SESSION_ID.test(sessionId) ? profileEntry(paths, ['conversations', `${sessionId}${ending}`], 'file') : undefined;
}

export function conversationDatabase(paths: Paths, sessionId: string): ProfileEntry | undefined {
  return conversationFile(paths, sessionId, '.db');
}

const VARINT = 0;
const LENGTH_DELIMITED = 2;
/** Bytes a number of fixed size takes, by wire type. */
const FIXED_BYTES: Readonly<Record<number, number>> = { 1: 8, 5: 4 };

/** The fields of a protobuf message that hold bytes, a text or a message. Throws when it is no such message. */
export function protobufFields(bytes: Uint8Array): ReadonlyArray<readonly [field: number, value: Uint8Array]> {
  const found: Array<readonly [number, Uint8Array]> = [];
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let place = 1, read = 0; read < 10; read += 1, place *= 128) {
      const byte = bytes[at];
      if (byte === undefined) break;
      at += 1;
      value += (byte & 0x7f) * place;
      if (byte < 0x80) return value;
    }
    throw new Error('A number in the message does not end');
  };
  while (at < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const type = tag % 8;
    if (field < 1) throw new Error('A field of the message has no number');
    if (type === VARINT) {
      varint();
      continue;
    }
    const length = type === LENGTH_DELIMITED ? varint() : FIXED_BYTES[type];
    if (length === undefined) throw new Error(`The message has a field of the unknown type ${type}`);
    if (length > bytes.length - at) throw new Error('The message ends in the middle of a field');
    if (type === LENGTH_DELIMITED) found.push([field, bytes.subarray(at, at + length)]);
    at += length;
  }
  return found;
}

function text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readMetadata(databasePath: string): Uint8Array | undefined {
  const database = new Database(databasePath, { readonly: true });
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
  for (const [field, value] of protobufFields(metadata)) {
    if (field === OWNER && text(value).toLowerCase() !== sessionId.toLowerCase()) return [];
    if (field === FOLDER_ADDRESS) addresses.push(text(value));
    if (field !== FOLDER_ENTRY) continue;
    for (const [part, address] of protobufFields(value)) {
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
    const note = conversationFile(paths, sessionId, '.meta');
    if (!note || note.info.size > MAX_METADATA_BYTES) return [];
    const { cwd: noted } = JSON.parse(readFileSync(note.path, 'utf8')) as { readonly cwd?: unknown };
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
export function removeAntigravitySession(paths: Paths, sessionId: string | undefined, cwd: string): void {
  if (!sessionId || !SESSION_ID.test(sessionId)) return;
  const folders = foldersAre(cwd, paths, sessionId);
  if (folders.length === 0 || folders.includes(false)) return;
  const entries = [
    ...[...DATABASE_FILES, '.meta'].map((ending) => conversationFile(paths, sessionId, ending)),
    profileEntry(paths, ['annotations', `${sessionId}.pbtxt`], 'file'),
    profileEntry(paths, ['brain', sessionId], 'directory'),
  ];
  for (const entry of entries) {
    if (!entry) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[goodvibes] Could not remove ${entry.path}, left by reading the Antigravity account: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
