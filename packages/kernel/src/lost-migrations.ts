/**
 * Finds out which changes were made to a repaired database whose list of them was damaged beyond reading. Made again over
 * what they have changed already, they fail, and GoodVibes does not start. So they are made one after the other in an empty
 * database, and the one after which that looks most like the repaired one was the last.
 */
import type { Database } from 'bun:sqlite';

const TABLE = 'schema_migrations_lost';

export function noteMigrationsLost(repaired: Database): void {
  repaired.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (found_again_for TEXT PRIMARY KEY)`);
}

/** Whether it still has to be found out for these. It is true only once for each, as later changes are in the list again. */
export function areMigrationsLost(db: Database, namespace: string): boolean {
  const isNoted = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE) !== null;
  return isNoted && db.query(`INSERT OR IGNORE INTO ${TABLE} (found_again_for) VALUES (?)`).run(namespace).changes > 0;
}

/** The tables with their columns, the indexes, triggers and views, and how each was written. */
function structureOf(db: Database): ReadonlySet<string> {
  const objects = db.query<{ readonly type: string; readonly name: string; readonly sql: string | null }, []>(
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
  ).all();
  const columns = db.query<{ readonly name: string }, [string]>('SELECT name FROM pragma_table_info(?)');
  return new Set(objects.flatMap(({ type, name, sql }) => [
    `${type} ${name}`,
    `${type} ${name}: ${sql}`,
    ...(type === 'table' ? columns.all(name).map((column) => `column ${name}.${column.name}`) : []),
  ]));
}

/**
 * How many of `changes` were made to `repaired`. `empty` has what was there before the first of them. Where two are as
 * likely, because one changes only rows, it is the later one: the database was in use with it.
 */
export function countMadeChanges(repaired: Database, empty: Database, changes: readonly (() => void)[]): number {
  const steps = [structureOf(empty)];
  for (const change of changes) {
    try {
      change();
    } catch {
      // It needs what its module makes by itself, and counts as the one before it.
    }
    steps.push(structureOf(empty));
  }
  const isThere = structureOf(repaired);
  const all = new Set(steps.flatMap((step) => [...step]));
  const differences = steps.map((step) => [...all].filter((part) => step.has(part) !== isThere.has(part)).length);
  return differences.lastIndexOf(Math.min(...differences));
}
