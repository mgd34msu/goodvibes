/** Why the service does not start, for whoever has started it. The system and SQLite only name what went wrong. */
import { Database } from 'bun:sqlite';
import { accessSync, constants, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { quickCheck } from '@goodvibes/kernel';
import { isRefused } from '@goodvibes/sandbox';

/** Its message is all that a person has to know. */
export class NotStartedError extends Error {}

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err ? String(err.code) : '');

/** For Bun, a port is in use wherever it can't listen. Node says what it is, and nothing about a name that can't be looked up. */
function faultAt(host: string, port: number): Promise<string> {
  const server = createServer();
  return new Promise<string>((resolve) => {
    server.once('error', (err) => resolve(codeOf(err)));
    server.listen({ host, port, exclusive: true }, () => resolve('free'));
  }).finally(() => server.close());
}

async function whyNotThere(host: string, port: number): Promise<string> {
  const fault = await faultAt(host, port);
  if (fault === 'EINVAL' && /^fe[89ab]/i.test(host)) {
    return `${host} only works together with the name of a network card, and browsers take no such address. Start GoodVibes with another address of this computer, or without --hostname for this computer alone.`;
  }
  switch (fault) {
    case 'EACCES': return `GoodVibes may not use port ${port} here. Start it with another one, from 1024 on: goodvibes serve --port 4878`;
    // Also one that stands for many computers.
    case 'EINVAL':
    case 'EADDRNOTAVAIL': return `${host} is not an address of this computer, so GoodVibes can't be reached there. Start it with another one, or without --hostname for this computer alone.`;
    case '': return `The name ${host} could not be looked up. Start GoodVibes with an address of this computer, or without --hostname for this computer alone.`;
    default: return `Another program already uses port ${port}. End that one, or start GoodVibes with another port: goodvibes serve --port ${port === 65_535 ? 4878 : port + 1}`;
  }
}

const isDamaged = (dbPath: string): string => `The file with your chats is damaged: ${dbPath}. To repair it: goodvibes db salvage. `
  + 'If you have a backup, that brings them back too: goodvibes backup import <file> --force';

function whyNoData(code: string, dbPath: string): string | undefined {
  if (/^SQLITE_(?:CORRUPT|NOTADB)/.test(code)) return isDamaged(dbPath);
  if (code.startsWith('SQLITE_IOERR')) return `The disk could not read or write the file with your chats: ${dbPath}`;
  if (!/^SQLITE_(?:CANTOPEN|READONLY|PERM)/.test(code)) return undefined;
  return `GoodVibes may not ${code.startsWith('SQLITE_READONLY') ? 'write into' : 'open'} the file with your chats: ${dbPath}. Look who owns it and what its permissions are.`;
}

/** Undefined when the file with the chats is in order, or without `readsAll` can be opened, and when there is none yet. */
export function whyNotReadable(dbPath: string, readsAll: boolean): string | undefined {
  if (!existsSync(dbPath)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.query('SELECT count(*) FROM sqlite_schema').get();
    return readsAll && quickCheck(db).toLowerCase() !== 'ok' ? isDamaged(dbPath) : undefined;
  } catch (err) {
    return whyNoData(codeOf(err), dbPath);
  } finally {
    db?.close();
  }
}

/** Whether an error means that the running service has lost the file with the chats: it can't be opened again either. */
export const isDatabaseLost = (err: unknown, dbPath: string): boolean =>
  /^SQLITE_(?:CANTOPEN|CORRUPT|IOERR|NOTADB|PERM|READONLY)/.test(codeOf(err)) && (!existsSync(dbPath) || whyNotReadable(dbPath, false) !== undefined);

/** SQLite has a file in up to three parts, and needs each of them that is there. */
const isClosed = (path: string): boolean => [path, `${path}-wal`, `${path}-shm`].some((part) => {
  if (!existsSync(part)) return false;
  try {
    accessSync(part, constants.R_OK | constants.W_OK);
    return false;
  } catch {
    return true;
  }
});

/** The files beside the one with the chats that every start opens, and how to go on when one is damaged. */
const OTHERS: readonly (readonly [name: string, wayOut: string])[] = [
  ['decisions.db', 'To repair it: goodvibes db salvage --db decisions'],
  ['secrets.lock.sqlite', 'Move it to another folder. GoodVibes makes a new one.'],
  ['secrets.init.lock.sqlite', 'Move it to another folder. GoodVibes makes a new one.'],
];

/** SQLite doesn't say which file it means. It is another one only when that one has the fault and the one with the chats doesn't. */
function whyNoOther(code: string, dbPath: string, dataDir: string): string | undefined {
  if (/^SQLITE_(?:CANTOPEN|READONLY|PERM)/.test(code)) {
    const closed = isClosed(dbPath) ? undefined : OTHERS.map(([name]) => join(dataDir, name)).find(isClosed);
    return closed && `GoodVibes may not use a file in its data folder: ${closed}. Look who owns it and what its permissions are.`;
  }
  if (!/^SQLITE_(?:CORRUPT|NOTADB)/.test(code) || whyNotReadable(dbPath, false) !== undefined) return undefined;
  const damaged = OTHERS.find(([name]) => whyNotReadable(join(dataDir, name), false) !== undefined);
  return damaged && `A file in the data folder of GoodVibes is damaged: ${join(dataDir, damaged[0])}. ${damaged[1]}`;
}

/** The error of a start in words, where a person can do something about it. Every other one stays as it is. */
export async function whyNotStarted(
  err: unknown,
  { host, port, dbPath, dataDir }: { readonly host: string; readonly port: number; readonly dbPath: string; readonly dataDir: string },
): Promise<unknown> {
  const isListening = err instanceof Error && 'syscall' in err && err.syscall === 'listen';
  const why = isListening ? await whyNotThere(host, port) : whyNoOther(codeOf(err), dbPath, dataDir) ?? whyNoData(codeOf(err), dbPath);
  return why === undefined ? err : new NotStartedError(why, { cause: err });
}

/** For the step that makes the data folder. */
export const whyNoFolder = (err: unknown, dataDir: string): unknown => (
  isRefused(err)
    ? new NotStartedError(`GoodVibes may not make its data folder ${dataDir}. Look who owns the folder above it and what its permissions are, or choose another place with GOODVIBES_HOME.`, { cause: err })
    : err
);
