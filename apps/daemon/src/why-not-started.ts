/** Why the service does not start, for whoever has started it. The system and SQLite only name what went wrong. */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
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
  switch (await faultAt(host, port)) {
    case 'EACCES': return `GoodVibes may not use port ${port} here. Start it with another one, from 1024 on: goodvibes serve --port 4878`;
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

/** The error of a start in words, where a person can do something about it. Every other one stays as it is. */
export async function whyNotStarted(
  err: unknown,
  { host, port, dbPath }: { readonly host: string; readonly port: number; readonly dbPath: string },
): Promise<unknown> {
  const isListening = err instanceof Error && 'syscall' in err && err.syscall === 'listen';
  const why = isListening ? await whyNotThere(host, port) : whyNoData(codeOf(err), dbPath);
  return why === undefined ? err : new NotStartedError(why, { cause: err });
}

/** For the step that makes the data folder. */
export const whyNoFolder = (err: unknown, dataDir: string): unknown => (
  isRefused(err)
    ? new NotStartedError(`GoodVibes may not make its data folder ${dataDir}. Look who owns the folder above it and what its permissions are, or choose another place with GOODVIBES_HOME.`, { cause: err })
    : err
);
