import type { Database } from 'bun:sqlite';

export interface ImportedHome {
  /** Up to this time everything here is from the backup. */
  readonly at: number;
  /** Made with `--mode clone`: the installation it comes from goes on beside this one. */
  readonly isClone: boolean;
}

/**
 * Set when this database came here in a backup. What it says was under way then may long be done where the backup comes
 * from: nothing of that goes on by itself here, and what waits for it says so.
 */
export function importedHome(db: Database): ImportedHome | undefined {
  // A module that is tried by itself has a database without this table.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runtime_meta'").get()) return undefined;
  const times = new Map(db.query<{ key: string; value_int: number }, []>(
    "SELECT key, value_int FROM runtime_meta WHERE key IN ('imported_at', 'cloned_at')",
  ).all().map(({ key, value_int }) => [key, value_int]));
  const at = times.get('imported_at');
  return at === undefined ? undefined : { at, isClone: times.get('cloned_at') === at };
}

/**
 * One part of GoodVibes settles what the backup had under way or due in it: once after each import, when it starts for
 * the first time and before anything of it goes on.
 */
export function onceAfterImport(db: Database, part: string, settle: (home: ImportedHome) => void): void {
  const home = importedHome(db);
  if (!home) return;
  const key = `import_settled.${part}`;
  if (db.query<{ value_int: number }, [string]>('SELECT value_int FROM runtime_meta WHERE key = ?').get(key)?.value_int === home.at) return;
  db.transaction(() => {
    settle(home);
    db.query('INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES (?, ?, ?)').run(key, home.at, Date.now());
  })();
}
