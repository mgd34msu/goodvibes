import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';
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

  /** Copies the database as it is now, if `isNeeded` says so of it. Nothing may be about to change it. */
  make(meta: () => DatabaseBackupMeta, isNeeded: (db: Database) => boolean): boolean {
    const { path } = this.database;
    if (!isRegularNonSymlinkFile(path) || statSync(path).size === 0) return false;
    const unfinished = `${this.path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const db = new Database(path);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      if (!isNeeded(db)) return false;
      // One that a power cut has stopped would stay for good.
      for (const file of readdirSync(dirname(path))) if (file.startsWith(`${basename(this.path)}.tmp.`)) unlinkSync(join(dirname(path), file));
      db.exec(`VACUUM INTO '${unfinished.replaceAll("'", "''")}';`);
    } catch (err) {
      try { unlinkSync(unfinished); } catch { /* It was not made */ }
      throw err;
    } finally {
      db.close();
    }
    if (process.platform !== 'win32') {
      try { chmodSync(unfinished, 0o600); } catch { /* best-effort */ }
    }
    removeDatabaseBackup(this.path);
    renameSync(unfinished, this.path);
    syncDirectoryBestEffort(dirname(path));
    writeFileAtomic(this.metaPath, JSON.stringify(meta(), null, 2), { mode: 0o600, ensurePrivateParent: false });
    return true;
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
