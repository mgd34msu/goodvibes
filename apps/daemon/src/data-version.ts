/**
 * Which version of GoodVibes a main database is from, as it says itself. `lifecycle.json` only knows of the data that was
 * there all the time, and nothing of what came here in a backup.
 */
import { Database } from 'bun:sqlite';
import { getSchemaVersion } from '@goodvibes/kernel';

/** `runtime_meta` only holds numbers, so the version stands in the key. */
const USED_BY = 'used_by:';

/** Up to 4.4.0 a database does not say it. The last version that laid one out like this, by the number of its newest update. */
const LAST_WITH: ReadonlyMap<number, string> = new Map([[0, '4.0.0'], [3, '4.1.1'], [5, '4.2.4'], [6, '4.2.6'], [8, '4.3.0'], [15, '4.4.0']]);

/** One of them, but for the time after going back: then the later version stands there as well. */
const noted = (db: Database): readonly string[] =>
  db.query<{ key: string }, [string]>('SELECT key FROM runtime_meta WHERE key GLOB ?').all(`${USED_BY}*`).map(({ key }) => key.slice(USED_BY.length));

function readFrom<T>(path: string, read: (db: Database) => T): T | undefined {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    return read(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** Nothing when it can't be told. */
export const versionOfData = (path: string): string | undefined => readFrom(path, (db) => {
  const known = LAST_WITH.get(getSchemaVersion(db, 'core'));
  if (known !== undefined) return known;
  const [version, ...others] = noted(db);
  return others.length === 0 ? version : undefined;
});

/** Only where the database says it itself. After going back it names the later version as well. */
export const versionsNotedIn = (path: string): readonly string[] => readFrom(path, noted) ?? [];

/** `version` works with this database from now on. */
export function noteVersionOfData(db: Database, version: string): void {
  const [before, ...others] = noted(db);
  if (before === version && others.length === 0) return;
  db.transaction(() => {
    db.query('DELETE FROM runtime_meta WHERE key GLOB ?').run(`${USED_BY}*`);
    db.query('INSERT INTO runtime_meta (key, value_int, updated_at) VALUES (?, 1, ?)').run(`${USED_BY}${version}`, Date.now());
  })();
}
