import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { cloneFile, freeSpaceIn, sizeText, syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';
import type { UndoReason } from './boot-rollback.ts';
import { putDatabaseBack, removeDatabaseBackup, type PutBack } from './kept-database.ts';
import type { KnownDatabase } from './known-databases.ts';
import { normalizeVersion } from './program-places.ts';

export interface DatabaseBackupMeta {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly createdAt: number;
}

export function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/** The disk is too full for the copy. Nothing has been changed yet. */
export class NoRoomForCopyError extends Error {
  private readonly why: string;

  constructor(folder: string, needed: number, free: number) {
    const missing = `a copy of your data from before the update needs ${sizeText(needed)} in ${folder}, and ${sizeText(free)} are free, so ${sizeText(needed - free)} are missing`;
    super(`There is not enough space on the disk: ${missing}.`);
    this.name = 'NoRoomForCopyError';
    this.why = `there is not enough space on the disk: ${missing}`;
  }

  /** Why `version`, which cannot start for it, has to go for now. */
  in(version: string): UndoReason {
    return { message: `${version} could not start: ${this.why}`, reason: this.why, needsRoom: true };
  }
}

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** What a copy of the database takes on a disk that cannot keep a file twice without taking space. What lies beside it is there twice for a moment. */
export const copyNeeds = (path: string): number => sizeOf(path) + 2 * sizeOf(`${path}-wal`);

/**
 * What lies beside the database goes into it, as far as nobody reads it, and nobody else writes from then on. What is
 * left there belongs to the copy as well, and cannot change: at most it still comes into the file, which says the same.
 */
function hold(db: Database): void {
  db.exec('PRAGMA busy_timeout = 0;');
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // It is copied along.
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('BEGIN IMMEDIATE;');
}

/** The copy as a database in one file, whole on the disk. */
async function finishCopy(path: string): Promise<void> {
  const db = new Database(path);
  try {
    // As it is, it would need files beside it to be read.
    db.exec('PRAGMA journal_mode = DELETE;');
    db.query('SELECT count(*) FROM sqlite_master').get();
  } finally {
    db.close();
  }
  if (process.platform !== 'win32') {
    try { chmodSync(path, 0o600); } catch { /* best-effort */ }
  }
  const file = await open(path, 'r+');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

/** The copy of a database from before an update, beside it, for as long as the update can be undone. */
export class DatabaseBackup {
  readonly path: string;
  private readonly metaPath: string;

  constructor(readonly database: KnownDatabase) {
    this.path = `${database.path}.rollback-backup`;
    this.metaPath = `${this.path}.json`;
  }

  /** What it is a copy of; nothing when there is none. */
  meta(): DatabaseBackupMeta | undefined {
    if (!isRegularNonSymlinkFile(this.path) || !isRegularNonSymlinkFile(this.metaPath)) return undefined;
    try {
      const { fromVersion, toVersion, createdAt } = JSON.parse(readFileSync(this.metaPath, 'utf8')) as Partial<DatabaseBackupMeta>;
      return typeof fromVersion === 'string' && typeof toVersion === 'string' && typeof createdAt === 'number'
        ? { fromVersion: normalizeVersion(fromVersion), toVersion: normalizeVersion(toVersion), createdAt }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Copies the database as it is now, if `isNeeded` says so of it. Where the disk can keep a file twice that is done at
   * once. Elsewhere all of it has to be written, and `whileWriting` is given that to carry out.
   */
  async make(
    meta: () => DatabaseBackupMeta,
    isNeeded: (db: Database) => boolean,
    whileWriting: (write: () => Promise<void>) => Promise<void> = (write) => write(),
  ): Promise<boolean> {
    const { path } = this.database;
    if (!isRegularNonSymlinkFile(path) || statSync(path).size === 0) return false;
    const unfinished = `${this.path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const db = new Database(path);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      if (!isNeeded(db)) return false;
      this.removeUnfinished();
      hold(db);
      const files = (): readonly string[] => (sizeOf(`${path}-wal`) > 0 ? ['', '-wal'] : ['']);
      if (files().every((end) => cloneFile(`${path}${end}`, `${unfinished}${end}`))) {
        await finishCopy(unfinished);
      } else {
        // Trying it has made the system forget that SQLite holds the file.
        db.exec('ROLLBACK;');
        this.removeUnfinished();
        this.expectRoom();
        await whileWriting(async () => {
          hold(db);
          for (const end of files()) await copyFile(`${path}${end}`, `${unfinished}${end}`);
          await finishCopy(unfinished);
        });
      }
    } catch (err) {
      this.removeUnfinished();
      if (/ENOSPC|EDQUOT|database or disk is full/.test(`${(err as NodeJS.ErrnoException).code} ${String(err)}`)) this.expectRoom();
      throw err;
    } finally {
      db.close();
    }
    removeDatabaseBackup(this.path);
    renameSync(unfinished, this.path);
    syncDirectoryBestEffort(dirname(path));
    writeFileAtomic(this.metaPath, JSON.stringify(meta(), null, 2), { mode: 0o600, ensurePrivateParent: false });
    return true;
  }

  /** What a power cut has left would stay for good. */
  private removeUnfinished(): void {
    const folder = dirname(this.path);
    for (const file of readdirSync(folder)) if (file.startsWith(`${basename(this.path)}.tmp.`)) unlinkSync(join(folder, file));
  }

  private expectRoom(): void {
    const { path } = this.database;
    const folder = dirname(path);
    const needed = copyNeeds(path);
    const isTooFull = (): boolean => (freeSpaceIn(folder) ?? Infinity) < needed;
    // One of an earlier update is replaced anyway.
    if (isTooFull()) this.drop();
    if (isTooFull()) throw new NoRoomForCopyError(folder, needed, freeSpaceIn(folder) ?? 0);
  }

  drop(): void {
    try {
      removeDatabaseBackup(this.path);
      if (isRegularNonSymlinkFile(this.metaPath)) unlinkSync(this.metaPath);
    } catch {
      // The next update writes over them
    }
  }

  /** Puts it in place again, with what was done since `version` has changed the database. The copy stays. */
  putBack(version: string, since: number): PutBack {
    return putDatabaseBack(this.database, this.path, version, since);
  }

  /** Puts it in place as it is: what was done since does not count. */
  restore(): void {
    const { path } = this.database;
    for (const sidecar of [`${path}-wal`, `${path}-shm`]) if (isRegularNonSymlinkFile(sidecar)) unlinkSync(sidecar);
    renameSync(this.path, path);
    syncDirectoryBestEffort(dirname(path));
    this.drop();
  }
}
