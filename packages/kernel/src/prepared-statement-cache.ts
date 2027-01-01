import type { Database, Statement } from 'bun:sqlite';

/** More than are in use at a time. A thousand of them take about 6 MB. */
const MOST_KEPT = 1_000;

/** A statement holds on to what it was given until it is given something else. */
const MAX_HELD_CHARS = 100_000;

const CHANGES_TABLES = /\b(?:ALTER|CREATE|DROP)\b/i;

const isLong = (value: unknown): boolean => (typeof value === 'string' || value instanceof Uint8Array) && value.length > MAX_HELD_CHARS;

const isFinalized = (statement: Statement): boolean => 'isFinalized' in statement && statement.isFinalized === true;

/**
 * Has `db.query` keep each statement for the next call. Bun keeps the first twenty of a database only, and has SQLite
 * read the text of every other one again at each call, which takes longer than most of them run.
 */
export function keepStatements(db: Database): Database {
  const kept = new Map<string, Statement>();
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  const run = db.run.bind(db);
  const close = db.close.bind(db);
  // A kept statement does not see the columns that a table gets later.
  const lookAt = (sql: string): void => {
    if (CHANGES_TABLES.test(sql)) kept.clear();
  };
  const prepareToKeep = (sql: string): Statement => {
    const statement = prepare(sql);
    const holdingNothingLong = <Args extends unknown[], Result>(give: (...args: Args) => Result) => (...args: Args): Result => {
      if (args.some(isLong)) kept.delete(sql);
      return give(...args);
    };
    if (statement.paramsCount > 0) {
      statement.run = holdingNothingLong(statement.run.bind(statement));
      statement.get = holdingNothingLong(statement.get.bind(statement));
      statement.all = holdingNothingLong(statement.all.bind(statement));
      statement.values = holdingNothingLong(statement.values.bind(statement));
    }
    // It may be asked again while its rows are still being read.
    statement.iterate = (...params) => prepare(sql).iterate(...params);
    if (kept.size >= MOST_KEPT) kept.delete(kept.keys().next().value ?? '');
    kept.set(sql, statement);
    return statement;
  };
  db.query = ((sql: string) => {
    const known = kept.get(sql);
    if (known && !isFinalized(known)) return known;
    return CHANGES_TABLES.test(sql) ? db.prepare(sql) : prepareToKeep(sql);
  }) as typeof db.query;
  db.prepare = ((...args: Parameters<typeof prepare>) => {
    lookAt(args[0]);
    return prepare(...args);
  }) as typeof db.prepare;
  db.exec = (...args) => {
    lookAt(args[0]);
    return exec(...args);
  };
  db.run = (...args) => {
    lookAt(args[0]);
    return run(...args);
  };
  db.close = (...args) => {
    for (const statement of kept.values()) statement.finalize();
    kept.clear();
    close(...args);
  };
  return db;
}
