import { Database, constants as sqlite } from 'bun:sqlite';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, openSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { onSchemaMigrated, runSchemaMigrations, runStatements, type SchemaMigrated } from '@goodvibes/kernel';
import { isDiskFull, syncDirectoryBestEffort, whyDiskFull } from '@goodvibes/sandbox';
import { NOT_TAKEN_OVER_TABLE } from '@goodvibes/secrets';
import type { KnownDatabase } from './database-registry.ts';
import { logProblem } from './log-problem.ts';

/*
 * What happens to a database when a newer version of GoodVibes has changed it and the version before comes back.
 * The database from before the update is put in place again, with everything in it that was done since, as far as it
 * has a place for it. When that is not all, the database of the newer version is kept beside it, with a list of what
 * is still only there. Every later start takes over from it what has got a place by then, and removes the file once
 * nothing is left. Where there is no database from before the update, an empty one takes its place.
 */

/** In the kept database: what is only there. One entry for each row. */
const LEFT = NOT_TAKEN_OVER_TABLE;
/**
 * `new`: the whole row, of a table the older version does not have. `added`: the whole row, which the older version did
 * not take. `changed`: these columns of it. `gone`: the updates of the newer version make this row, and it was deleted
 * since.
 */
type Kind = 'new' | 'added' | 'changed' | 'gone';
const WHOLE_ROWS: readonly Kind[] = ['new', 'added'];

/** How long somebody else may take who is just writing. */
const WAIT_FOR_OTHERS = 'PRAGMA busy_timeout = 5000;';

const SIDECARS = ['-wal', '-shm', '-journal'] as const;
/** The older database while it is filled. All that begins like this is only there meanwhile. */
const UNFINISHED = '.going-back';
/** A copy that is not whole yet. */
const UNFINISHED_COPY = `${UNFINISHED}-copy`;
/** An empty one, where there is none from before the update. */
const UNFINISHED_NEW = `${UNFINISHED}-new`;

export interface PutBack {
  readonly path: string;
  /** Not when the version before can read the one in place. */
  readonly isPutBack: boolean;
  /** The database of the newer version, when it holds something that the older one has no place for. */
  readonly keptFile?: string | undefined;
  /** Why nothing was taken over; all of it is in the kept file then. */
  readonly problem?: string | undefined;
  /** With a problem: the next version can still take it over from there. */
  readonly isListed?: boolean | undefined;
}

interface Table {
  /** Each column, and in SQL what it holds in a row that says nothing about it. */
  readonly columns: ReadonlyMap<string, string>;
  readonly key: readonly string[];
  /** The columns of the key that can hold bytes, which JSON cannot. */
  readonly bytes: ReadonlySet<string>;
  /** SQLite numbers the rows itself: the same number can stand for something else in another database. */
  readonly isNumbered: boolean;
  readonly order: string;
}

const name = (raw: string): string => `"${raw.replaceAll('"', '""')}"`;
const text = (raw: string): string => `'${raw.replaceAll("'", "''")}'`;
const column = (row: string, raw: string): string => `${row}.${name(raw)}`;
const list = (row: string, columns: readonly string[]): string => columns.map((c) => column(row, c)).join(', ');
const same = (a: string, b: string, columns: readonly string[]): string =>
  columns.map((c) => `${column(a, c)} IS ${column(b, c)}`).join(' AND ') || '1';
const keyOf = (row: string, { key, bytes }: Table): string => `json_array(${key.map((c) => {
  const value = column(row, c);
  return bytes.has(c) ? `CASE typeof(${value}) WHEN 'blob' THEN 'blob:' || hex(${value}) ELSE ${value} END` : value;
}).join(', ')})`;
const hasKey = (row: string, table: Table, json: string): string => table.bytes.size > 0
  ? `${json} = ${keyOf(row, table)}`
  : table.key.map((c, i) => `${column(row, c)} IS json_extract(${json}, '$[${i}]')`).join(' AND ');
/** The names of the columns for which a condition holds, as JSON. */
const those = (conditions: readonly (readonly [string, string])[]): string => conditions.length === 0
  ? "'[]'"
  : `(SELECT json_group_array(value) FROM (${conditions.map(([c, when]) => `SELECT ${text(c)} AS value WHERE ${when}`).join(' UNION ALL ')}))`;

/** Statements are given back at once: SQLite lets go of an attached file only when none is left. */
function rowsOf<T>(db: Database, sql: string): T[] {
  const statement = db.prepare<T, []>(sql);
  try {
    return statement.all();
  } finally {
    statement.finalize();
  }
}

function change(db: Database, sql: string): number {
  const statement = db.prepare(sql);
  try {
    return statement.run().changes;
  } finally {
    statement.finalize();
  }
}

/** The tables with data of their own: not SQLite's, not the ones behind a search index, not the list of updates. */
function tablesOf(db: Database, schema: string): Map<string, Table> {
  const tables = new Map<string, Table>();
  for (const { name: table, wr } of rowsOf<{ name: string; type: string; wr: number }>(db, `PRAGMA ${schema}.table_list`).filter(({ type }) => type === 'table')) {
    if (table.startsWith('sqlite_') || table === 'schema_migrations' || table === LEFT) continue;
    const columns = rowsOf<{ name: string; type: string; dflt_value: string | null; pk: number; hidden: number }>(db, `PRAGMA ${schema}.table_xinfo(${text(table)})`)
      .filter(({ hidden }) => hidden === 0);
    const key = columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk);
    const isNumbered = wr === 0 && (key.length === 0 || (key.length === 1 && key[0]!.type.toUpperCase() === 'INTEGER'));
    tables.set(table, {
      columns: new Map([
        ...(key.length === 0 ? [['rowid', 'NULL'] as const] : []),
        ...columns.map((c) => [c.name, c.dflt_value === null ? 'NULL' : `(${c.dflt_value})`] as const),
      ]),
      key: key.length === 0 ? ['rowid'] : key.map((c) => c.name),
      bytes: new Set(key.filter(({ type }) => type === '' || /blob/i.test(type)).map((c) => c.name)),
      isNumbered,
      order: wr === 0 ? 'rowid' : key[0]!.name,
    });
  }
  return tables;
}

interface Reference {
  readonly parent: string;
  /** The columns here, and the ones there. */
  readonly pairs: readonly (readonly [string, string])[];
}

function referencesOf(db: Database, schema: string, table: string, tables: ReadonlyMap<string, Table>): Reference[] {
  const references = new Map<number, { parent: string; pairs: [string, string][] }>();
  for (const { id, seq, table: parent, from, to } of rowsOf<{ id: number; seq: number; table: string; from: string; to: string | null }>(db, `PRAGMA ${schema}.foreign_key_list(${text(table)})`)) {
    const target = to ?? tables.get(parent)?.key[seq];
    if (target === undefined) continue;
    const reference = references.get(id) ?? { parent, pairs: [] };
    reference.pairs.push([from, target]);
    references.set(id, reference);
  }
  return [...references.values()].filter(({ parent }) => tables.has(parent));
}

const refersTo = (row: string, { pairs }: Reference, parentRow: string): string =>
  pairs.map(([from, to]) => `${column(parentRow, to)} IS ${column(row, from)}`).join(' AND ');
const refers = (row: string, { pairs }: Reference): string => pairs.map(([from]) => `${column(row, from)} IS NOT NULL`).join(' AND ');

/** Everything that is in one table of `newer` and not in `base` goes into the same table of `main`; the rest is listed. */
function takeOverTable(db: Database, table: string, from: Table, to: Table | undefined, inBase: Table | undefined, isOnlyListed: boolean): void {
  const [main, newer, listed] = [`main.${name(table)}`, `newer.${name(table)}`, `newer.${LEFT}`];
  const hasPlace = !isOnlyListed && to !== undefined && to.key.every((c) => from.columns.has(c));
  const key = hasPlace ? to.key : from.key;
  const before = inBase && key.every((c) => inBase.columns.has(c)) ? inBase : undefined;
  const base = before ? `base.${name(table)}` : `(SELECT * FROM ${newer} WHERE 0)`;
  const isAdded = `${column('b', key[0]!)} IS NULL`;
  const isChanged = (c: string): string => `(${isAdded} OR ${before && !before.columns.has(c) ? '1' : `${column('n', c)} IS NOT ${column('b', c)}`})`;
  const joined = `${newer} AS n LEFT JOIN ${base} AS b ON ${same('b', 'n', key)}`;
  const addedOrChanged = (values: readonly string[]): string => `(${[isAdded, ...values.map(isChanged)].join(' OR ')})`;

  if (!hasPlace) {
    const values = [...from.columns.keys()].filter((c) => !key.includes(c));
    change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('n', from)}, CASE WHEN ${isAdded} THEN '${to ? 'added' : 'new'}' ELSE 'changed' END,
      CASE WHEN ${isAdded} THEN '[]' ELSE ${those(values.map((c) => [c, isChanged(c)]))} END FROM ${joined} WHERE ${addedOrChanged(values)}`);
    if (before) {
      change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('b', from)}, 'gone', '[]' FROM ${base} AS b
        WHERE NOT EXISTS (SELECT 1 FROM ${newer} AS n WHERE ${same('n', 'b', key)})`);
    }
    return;
  }

  const common = [...to.columns.keys()].filter((c) => from.columns.has(c));
  const values = common.filter((c) => !key.includes(c));
  const isHere = `EXISTS (SELECT 1 FROM ${main} AS t WHERE ${same('t', 'n', key)})`;
  change(db, `DELETE FROM ${main} AS t WHERE EXISTS (SELECT 1 FROM ${base} AS b WHERE ${same('b', 't', key)})
    AND NOT EXISTS (SELECT 1 FROM ${newer} AS n WHERE ${same('n', 't', key)})`);
  if (values.length > 0) {
    change(db, `UPDATE OR IGNORE ${main} AS t SET ${values.map((c) => `${name(c)} = CASE WHEN ${isChanged(c)} THEN ${column('n', c)} ELSE ${column('t', c)} END`).join(', ')}
      FROM ${joined} WHERE ${same('n', 't', key)} AND ${addedOrChanged(values)}`);
  }
  change(db, `INSERT OR IGNORE INTO ${main} (${common.map(name).join(', ')}) SELECT ${list('n', common)} FROM ${joined}
    WHERE ${addedOrChanged(values)} AND NOT ${isHere} ORDER BY ${column('n', from.order)}`);

  // What the older structure does not take, and the columns it does not have.
  const more = [...from.columns].filter(([c]) => !to.columns.has(c));
  const holdsMore = more.map(([c, unsaid]): readonly [string, string] => {
    if (!before?.columns.has(c)) return [c, '1'];
    // Where the update filled in the rows that were there, it would do that to a new one as well the next time.
    const isLeftEmpty = rowsOf(db, `SELECT 1 FROM ${base} LIMIT 1`).length > 0
      && rowsOf(db, `SELECT 1 FROM ${base} AS b WHERE ${column('b', c)} IS NOT ${unsaid} LIMIT 1`).length === 0;
    return [c, `CASE WHEN ${isAdded} THEN ${isLeftEmpty ? `${column('n', c)} IS NOT ${unsaid}` : '1'} ELSE ${column('n', c)} IS NOT ${column('b', c)} END`];
  });
  const isTaken = [`${same('t', 'n', key)}`, ...values.map((c) => `(NOT ${isChanged(c)} OR ${column('t', c)} IS ${column('n', c)})`)].join(' AND ');
  change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('n', from)}, CASE WHEN ${isHere} THEN 'changed' ELSE 'added' END,
    CASE WHEN ${isHere} THEN ${those([...values.map((c) => [c, isChanged(c)] as const), ...holdsMore])} ELSE '[]' END
    FROM ${joined} WHERE ${addedOrChanged(values)} AND NOT EXISTS (SELECT 1 FROM ${main} AS t WHERE ${isTaken})`);
  if (more.length > 0) {
    change(db, `INSERT OR IGNORE INTO ${listed} SELECT ${text(table)}, key, 'changed', columns
      FROM (SELECT ${keyOf('n', from)} AS key, ${those(holdsMore)} AS columns FROM ${joined}) WHERE columns <> '[]'`);
  }
}

/** A row whose parent has not been taken, or was deleted since, cannot stay. */
function removeOrphans(db: Database, main: ReadonlyMap<string, Table>, base: ReadonlyMap<string, Table>, newer: ReadonlyMap<string, Table>): void {
  const all = [...main].flatMap(([table, { key }]) => referencesOf(db, 'main', table, main).map((reference) => ({ table, key, reference })));
  for (let found = 1; found > 0;) {
    found = 0;
    for (const { table, key, reference } of all) {
      const parent = name(reference.parent);
      const wasOne = base.has(table) && base.has(reference.parent)
        ? `EXISTS (SELECT 1 FROM base.${name(table)} AS b WHERE ${same('b', 't', key)}) AND NOT EXISTS (SELECT 1 FROM base.${parent} AS p WHERE ${refersTo('t', reference, 'p')})`
        : '0';
      const isOne = `${refers('t', reference)} AND NOT EXISTS (SELECT 1 FROM main.${parent} AS p WHERE ${refersTo('t', reference, 'p')}) AND NOT (${wasOne})`;
      const from = newer.get(table);
      if (from && key.every((c) => from.columns.has(c))) {
        change(db, `INSERT OR REPLACE INTO newer.${LEFT} SELECT ${text(table)}, ${keyOf('n', from)}, 'added', '[]'
          FROM main.${name(table)} AS t JOIN newer.${name(table)} AS n ON ${same('n', 't', key)} WHERE ${isOne}`);
      }
      found += change(db, `DELETE FROM main.${name(table)} AS t WHERE ${isOne}`);
    }
  }
}

/** What was numbered since keeps its number, so that nobody who has read up to one misses what comes next. */
function keepCounting(db: Database, tables: ReadonlyMap<string, Table>): void {
  const has = (schema: string): boolean => rowsOf(db, `SELECT 1 FROM ${schema}.sqlite_schema WHERE name = 'sqlite_sequence'`).length > 0;
  if (!has('main') || !has('newer')) return;
  for (const { name: table, seq } of rowsOf<{ name: string; seq: number }>(db, 'SELECT name, seq FROM newer.sqlite_sequence')) {
    if (!tables.has(table)) continue;
    if (change(db, `UPDATE main.sqlite_sequence SET seq = MAX(seq, ${seq}) WHERE name = ${text(table)}`) === 0) {
      change(db, `INSERT INTO main.sqlite_sequence (name, seq) VALUES (${text(table)}, ${seq})`);
    }
  }
}

/** Takes over into the older database what was done in the newer one, or only lists it; says whether something is left there. */
function takeOverChanges(olderPath: string, basePath: string, newerPath: string, giveBack: KnownDatabase['giveBack'], isOnlyListed = false): boolean {
  const db = new Database(olderPath);
  try {
    runStatements(db, `${WAIT_FOR_OTHERS} PRAGMA foreign_keys = OFF; ATTACH ${text(basePath)} AS base; ATTACH ${text(newerPath)} AS newer; BEGIN;
      DROP TABLE IF EXISTS newer.${LEFT};
      CREATE TABLE newer.${LEFT} (table_name TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, columns TEXT NOT NULL, PRIMARY KEY (table_name, key));`);
    const [main, base, newer] = [tablesOf(db, 'main'), tablesOf(db, 'base'), tablesOf(db, 'newer')];
    const finish = isOnlyListed ? undefined : giveBack?.(db);
    for (const [table, from] of newer) takeOverTable(db, table, from, main.get(table), base.get(table), isOnlyListed);
    if (!isOnlyListed) {
      finish?.();
      removeOrphans(db, main, base, newer);
      keepCounting(db, main);
    }
    const isSomethingLeft = rowsOf(db, `SELECT 1 FROM newer.${LEFT} LIMIT 1`).length > 0;
    db.exec('COMMIT;');
    return isSomethingLeft;
  } finally {
    db.close();
  }
}

/** Whether the one at `path` is laid out as this version does it. */
function compareStructure({ structureOf }: KnownDatabase, path: string): ReturnType<KnownDatabase['structureOf']> {
  const db = new Database(path);
  try {
    return structureOf(db);
  } finally {
    db.close();
  }
}

/**
 * The older database with the updates of this version is what the newer one is compared with, so that nothing the
 * updates did is taken for something that was done since.
 */
function copyWithUpdates({ open }: KnownDatabase, backupPath: string, copyPath: string): void {
  copyFileSync(backupPath, copyPath, constants.COPYFILE_FICLONE);
  open(copyPath).close();
}

/** The tables of the modules whose updates have run, as those left them. The file goes when the backup goes. */
const updatedByModules = (backupPath: string): string => `${backupPath}.updated`;

/** Puts tables of the attached database `from` in place of the ones that have the same name. */
function putTables(db: Database, from: string, names?: readonly string[]): void {
  for (const [table, { columns }] of tablesOf(db, from)) {
    if (names && !names.includes(table)) continue;
    const all = [...columns.keys()].map(name).join(', ');
    const { sql } = rowsOf<{ sql: string }>(db, `SELECT sql FROM ${from}.sqlite_schema WHERE type = 'table' AND name = ${text(table)}`)[0]!;
    db.exec(`DROP TABLE IF EXISTS main.${name(table)}`);
    db.exec(sql);
    db.exec(`INSERT INTO main.${name(table)} (${all}) SELECT ${all} FROM ${from}.${name(table)}`);
  }
}

function toCompareWith(database: KnownDatabase, backupPath: string, copyPath: string): string {
  const updated = updatedByModules(backupPath);
  try {
    if (!existsSync(updated) && compareStructure(database, backupPath) === 'same') return backupPath;
    copyWithUpdates(database, backupPath, copyPath);
  } catch (err) {
    if (isDiskFull(err)) throw err;
    // They did not run on the one in place either, then.
    return backupPath;
  }
  if (existsSync(updated)) {
    const db = new Database(copyPath);
    try {
      runStatements(db, `PRAGMA foreign_keys = OFF; ATTACH ${text(updated)} AS updated; BEGIN IMMEDIATE;`);
      putTables(db, 'updated');
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }
  return copyPath;
}

/** The database from before the update is not needed any more. */
export function removeDatabaseBackup(backupPath: string): void {
  remove(updatedByModules(backupPath));
  remove(backupPath);
}

/** Everything that is still beside a database goes into its file. While another program has it open, that is false. */
function intoOneFile(path: string): boolean {
  const db = new Database(path);
  try {
    db.exec(WAIT_FOR_OTHERS);
    if (rowsOf<{ journal_mode: string }>(db, 'PRAGMA journal_mode = DELETE')[0]?.journal_mode !== 'delete') return false;
    // Where it has been like that before, nobody has looked yet whether it is in use.
    runStatements(db, 'BEGIN EXCLUSIVE; COMMIT;');
    return true;
  } catch (err) {
    if (/^SQLITE_(?:BUSY|LOCKED)/.test(String((err as { readonly code?: unknown }).code))) return false;
    throw err;
  } finally {
    db.close();
  }
}

/** For a database that is to be exchanged: what another program still writes would be lost, and nobody would know of it. */
export function assertNobodyHas(path: string): void {
  if (!existsSync(path) || intoOneFile(path)) return;
  throw new Error(`The data was not put back. GoodVibes or another program is still using ${path}. Close it, then try again. Nothing was changed.`);
}

/** With what SQLite may have left beside it, which it would take for a part of the next file of that name. */
function remove(path: string): void {
  for (const file of [path, ...SIDECARS.map((sidecar) => `${path}${sidecar}`)]) if (existsSync(file)) unlinkSync(file);
}

function flush(path: string): void {
  const file = openSync(path, 'r+');
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** `4.5.0 (1a2b3c4)` becomes `goodvibes.db.from-4.5.0-1a2b3c4`. */
const keptName = (dbPath: string, version: string): string => `${dbPath}.from-${version.match(/[\w.-]+/g)?.join('-') ?? ''}`;

/** The updates a database has had, by its own number or by its list of them; `undefined` when that cannot be read. */
function structureOf(path: string): string | undefined {
  const db = new Database(path);
  try {
    const number = rowsOf<{ user_version: number }>(db, 'PRAGMA user_version')[0]!.user_version;
    const hasList = rowsOf(db, "SELECT 1 FROM sqlite_schema WHERE name = 'schema_migrations'").length > 0;
    const updates = hasList ? rowsOf(db, 'SELECT namespace, version FROM schema_migrations ORDER BY namespace, version') : [];
    return hasList || number > 0 ? JSON.stringify([number, updates]) : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Puts the database from before the update to `version`, which was `since`, back in place with what was done since.
 * Nothing may have it open. A power cut at any moment leaves the one or the other in place, whole, and the backup: it
 * can be done again from the beginning.
 */
export function putDatabaseBack(database: KnownDatabase, backupPath: string, version: string, since: number): PutBack {
  const { path } = database;
  cleanUpCutOff(path);
  const structure = structureOf(backupPath);
  if (structure !== undefined && structure === structureOf(path)) {
    // The version before can read the one in place, or it has been put back already.
    return { path, isPutBack: false, keptFile: keptDatabaseSince(path, version, since) };
  }
  return exchange(database, backupPath, version);
}

/**
 * For a database that a later version has left and this one cannot read, before it is opened: an empty one takes its
 * place, and gets what it has a place for. What is kept from versions that were undone is taken over then as well.
 */
export function makeReadable(database: KnownDatabase, laterVersion: string): PutBack | undefined {
  const { path } = database;
  cleanUpCutOff(path);
  if (!existsSync(path)) return undefined;
  let done: PutBack | undefined;
  if (compareStructure(database, path) === 'newer') {
    const empty = `${path}${UNFINISHED_NEW}`;
    database.open(empty).close();
    intoOneFile(empty);
    done = exchange(database, empty, laterVersion);
  }
  const kept = new KeptDatabases(database);
  if (kept.hasAny()) {
    const db = database.open(path);
    try {
      kept.takeOver(db);
    } finally {
      db.close();
    }
  }
  return done;
}

/** Two copies of the older database, and what comes into the first of them. */
function missingRoom(err: unknown, dbPath: string, basePath: string): string {
  const [size, older] = [statSync(dbPath).size, statSync(basePath).size];
  return whyDiskFull(err, dirname(dbPath), older + Math.max(older, size));
}

/** Where nothing can be taken over now, a list of it takes little space, and the next version can do it then. */
function listChanges(database: KnownDatabase, basePath: string, copyPath: string): boolean {
  const list = (base: () => string): boolean => {
    try {
      takeOverChanges(basePath, base(), database.path, undefined, true);
      return true;
    } catch {
      remove(copyPath);
      return false;
    }
  };
  return list(() => toCompareWith(database, basePath, copyPath)) || list(() => basePath);
}

/** Puts a copy of `basePath` in place of the database, with what the one in place has more than that. */
function exchange(database: KnownDatabase, basePath: string, version: string): PutBack {
  const { path: dbPath } = database;
  const [older, copy] = [`${dbPath}${UNFINISHED}`, `${dbPath}${UNFINISHED_COPY}`];
  let problem: string | undefined;
  let isListed = false;
  let isSomethingLeft = true;
  try {
    // A program that only looks into it, or has it open for nothing, keeps nobody from taking over what is in it.
    intoOneFile(dbPath);
    copyFileSync(basePath, older, constants.COPYFILE_FICLONE);
    isSomethingLeft = takeOverChanges(older, toCompareWith(database, basePath, copy), dbPath, database.giveBack);
  } catch (err) {
    for (const file of [older, copy]) remove(file);
    problem = isDiskFull(err) ? missingRoom(err, dbPath, basePath) : err instanceof Error ? err.message : String(err);
    isListed = listChanges(database, basePath, copy);
    try {
      // Takes no space, and nothing reads it by its other name from then on.
      linkSync(basePath, older);
    } catch {
      copyFileSync(basePath, older, constants.COPYFILE_FICLONE);
    }
  }
  removeUnfinished(dbPath, older);
  flush(older);
  let keptFile: string | undefined;
  if (isSomethingLeft) {
    keptFile = keptName(dbPath, version);
    for (let count = 2; existsSync(keptFile); count += 1) keptFile = `${keptName(dbPath, version)}-${count}`;
    flush(dbPath);
    try {
      linkSync(dbPath, keptFile);
    } catch {
      // Not every disk knows two names for one file.
      copyFileSync(dbPath, copy);
      flush(copy);
      renameSync(copy, keptFile);
    }
  }
  for (const sidecar of SIDECARS) {
    if (!existsSync(`${dbPath}${sidecar}`)) continue;
    if (keptFile) renameSync(`${dbPath}${sidecar}`, `${keptFile}${sidecar}`);
    else unlinkSync(`${dbPath}${sidecar}`);
  }
  syncDirectoryBestEffort(dirname(dbPath));
  renameSync(older, dbPath);
  syncDirectoryBestEffort(dirname(dbPath));
  return { path: dbPath, isPutBack: true, keptFile, problem, isListed };
}

function filesThatBeginWith(path: string): string[] {
  return readdirSync(dirname(path)).filter((file) => file.startsWith(basename(path))).map((file) => join(dirname(path), file));
}

const databasesThatBeginWith = (path: string): string[] =>
  filesThatBeginWith(path).filter((file) => !SIDECARS.some((sidecar) => file.endsWith(sidecar)));

const keptFiles = (dbPath: string): string[] => databasesThatBeginWith(keptName(dbPath, ''));

/**
 * Those of these chats that a database beside the one in use still has, so that they can come back: that of a version that
 * was undone, or a damaged one that `goodvibes db salvage` has kept. All of them when such a one can't be read: nobody knows then.
 */
export function chatsBeside(dbPath: string, sessionIds: readonly string[]): ReadonlySet<string> {
  if (sessionIds.length === 0 || dbPath === ':memory:') return new Set();
  const ids = JSON.stringify(sessionIds);
  const chatsIn = (file: string): readonly string[] => {
    // As one that nobody changes, it is read without SQLite leaving something beside it. What is there already belongs to it.
    const db = SIDECARS.some((sidecar) => existsSync(`${file}${sidecar}`))
      ? new Database(file, { readonly: true })
      : new Database(`${pathToFileURL(file).href}?immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI);
    try {
      return rowsOf<{ id: string }>(db, `SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(${text(ids)}))`).map(({ id }) => id);
    } finally {
      db.close();
    }
  };
  try {
    return new Set([...keptFiles(dbPath), ...databasesThatBeginWith(`${dbPath}.corrupt.`)].flatMap(chatsIn));
  } catch {
    return new Set(sessionIds);
  }
}

function removeUnfinished(dbPath: string, except?: string): void {
  // From one that is shared by two databases SQLite still has to see whether the change to the one in place counts.
  const isNeeded = (file: string): boolean => file.startsWith(`${dbPath}${UNFINISHED}-mj`) && existsSync(`${dbPath}-journal`);
  for (const file of filesThatBeginWith(`${dbPath}${UNFINISHED}`)) if (file !== except && !isNeeded(file)) unlinkSync(file);
}

/** What a power cut has left while the database was put back. */
function cleanUpCutOff(dbPath: string): void {
  removeUnfinished(dbPath);
  const inPlace = statSync(dbPath, { throwIfNoEntry: false });
  for (const file of keptFiles(dbPath)) {
    const kept = statSync(file);
    if (kept.ino !== inPlace?.ino || kept.dev !== inPlace.dev) continue;
    // The one in place has got its second name, and nothing has taken its place yet.
    for (const sidecar of SIDECARS) if (existsSync(`${file}${sidecar}`)) renameSync(`${file}${sidecar}`, `${dbPath}${sidecar}`);
    unlinkSync(file);
  }
}

/** The database a version has left when it was undone after `since`, for when that was cut off before it was told. */
export function keptDatabaseSince(dbPath: string, version: string, since: number): string | undefined {
  return keptFiles(dbPath).find((file) => file.startsWith(keptName(dbPath, version)) && statSync(file).mtimeMs >= since);
}

/** For the message that the version before is back. */
export function whatIsKept(databases: readonly PutBack[], version: string): string {
  const failed = databases.filter(({ problem }) => problem !== undefined)
    .map(({ path, keptFile, problem, isListed }) => `What ${basename(path)} got since the update could not be taken over (${problem}). All of it is in ${keptFile}${isListed ? ', and the next version that works takes it over' : ''}.`);
  const files = databases.flatMap(({ keptFile, problem }) => (keptFile && problem === undefined ? [keptFile] : []));
  if (files.length === 0) return failed.join(' ') || 'What was done since the update is still there.';
  const kept = `${files.length === 1 ? files[0] : `${files.slice(0, -1).join(', ')} and ${files.at(-1)}`}, and the next version that works takes it over.`;
  return failed.length > 0
    ? `${failed.join(' ')} What ${version} has no place for is in ${kept}`
    : `What was done since the update is still there, except for what ${version} has no place for: that is in ${kept}`;
}

/** Laid out like the one at `path`, with the same list of updates and no other row. */
function withoutRows(path: string): Database {
  const db = new Database(':memory:');
  db.exec(`ATTACH ${text(path)} AS whole`);
  for (const { sql } of rowsOf<{ sql: string }>(db, 'SELECT sql FROM whole.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid')) {
    try {
      db.exec(sql);
    } catch {
      // SQLite has made the tables behind a search index with it, and not every kind of index is there.
    }
  }
  db.exec('INSERT INTO main.schema_migrations SELECT * FROM whole.schema_migrations');
  db.exec('DETACH whole');
  return db;
}

/** The same database, which adds each text it is given to `texts`. */
const noting = (db: Database, texts: string[]): Database => new Proxy(db, {
  get(target, key) {
    const value: unknown = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]): unknown => {
      if (typeof args[0] === 'string') texts.push(args[0]);
      return Reflect.apply(value, target, args);
    };
  },
});

/** Which tables belong to which module, as seen in databases without data. */
class ModuleTables {
  private empty: Database | undefined;
  private asBefore: Database | undefined;
  private readonly known = new Map<string, readonly string[]>();

  constructor(private readonly database: KnownDatabase, private readonly backupPath: string) {}

  /** The ones that belong to no module. */
  others(): readonly string[] {
    this.empty ??= this.database.open(':memory:');
    return [...tablesOf(this.empty, 'main').keys()];
  }

  of(migrated: SchemaMigrated): readonly string[] {
    const { migrations, options, result: { namespace } } = migrated;
    let tables = this.known.get(namespace);
    if (!tables) {
      const before = this.others();
      // A module makes some of its tables itself, so its updates only name them.
      const named = this.namedIn(migrated).filter((table) => !before.includes(table));
      runSchemaMigrations(this.empty!, namespace, migrations, options);
      tables = [...new Set([...named, ...this.others().filter((table) => !before.includes(table))])];
      this.known.set(namespace, tables);
    }
    return tables;
  }

  /** The tables of before that the updates of a module since then name. */
  private namedIn({ migrations, options, result: { namespace } }: SchemaMigrated): readonly string[] {
    this.asBefore ??= withoutRows(this.backupPath);
    const texts: string[] = [];
    runSchemaMigrations(noting(this.asBefore, texts), namespace, migrations, options);
    const words = new Set(texts.join('\n').match(/\w+/g));
    return [...tablesOf(this.asBefore, 'main').keys()].filter((table) => words.has(table));
  }
}

/** The databases of versions that were undone, and what is still only there. */
export class KeptDatabases {
  private readonly files: Set<string>;
  /** The tables that were gone through, with the columns they had: the same again would give the same. */
  private readonly seen = new Set<string>();

  /** Before the database is opened. */
  constructor(private readonly database: KnownDatabase) {
    cleanUpCutOff(database.path);
    this.files = new Set(keptFiles(database.path));
  }

  hasAny(): boolean {
    return this.files.size > 0;
  }

  /**
   * Takes over what has a place now, and again each time a module has brought its tables up to date.
   * `backupPath`: the database from before the update to this version, while that can be undone.
   */
  follow(db: Database, backupPath: string | undefined): void {
    if (!backupPath) {
      this.takeOver(db);
      if (this.files.size > 0) onSchemaMigrated(db, () => this.takeOver(db));
      return;
    }
    // A table of a module stays as it is until its update has run and is written down.
    const modules = new ModuleTables(this.database, backupPath);
    const ready = new Set(this.files.size > 0 ? modules.others() : []);
    this.takeOver(db, ready);
    onSchemaMigrated(db, (migrated) => {
      const { namespace, previousVersion, appliedVersions } = migrated.result;
      const hasUpdated = previousVersion > 0 && appliedVersions.length > 0;
      if (!hasUpdated && this.files.size === 0) return;
      try {
        const tables = modules.of(migrated);
        if (hasUpdated && existsSync(backupPath)) this.writeDown(tables, updatedByModules(backupPath));
        for (const table of tables) ready.add(table);
      } catch (err) {
        logProblem(`The update of ${namespace} could not be written down`, err, dirname(this.database.path));
      }
      this.takeOver(db, ready);
    });
  }

  /** What the update of a module does to its data must not be taken for something that was done since. */
  private writeDown(tables: readonly string[], path: string): void {
    const db = new Database(path);
    try {
      runStatements(db, `PRAGMA foreign_keys = OFF; ATTACH ${text(this.database.path)} AS live; BEGIN IMMEDIATE;`);
      putTables(db, 'live', tables);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }

  /** `ready`: the tables that count, if not all of them do. */
  takeOver(db: Database, ready?: ReadonlySet<string>): void {
    if (this.files.size === 0 || db.inTransaction) return;
    const here = new Map([...tablesOf(db, 'main')].filter(([table]) => ready?.has(table) !== false));
    for (const file of this.files) {
      try {
        if (this.takeOverFrom(db, file, here)) {
          remove(file);
          syncDirectoryBestEffort(dirname(file));
          this.files.delete(file);
        }
      } catch (err) {
        logProblem(`What is kept in ${file} could not be taken over`, err, dirname(file));
      }
    }
  }

  /** True when nothing is left in the file. */
  private takeOverFrom(db: Database, file: string, here: ReadonlyMap<string, Table>): boolean {
    const { synchronous } = rowsOf<{ synchronous: number }>(db, 'PRAGMA synchronous')[0]!;
    db.exec(`ATTACH ${text(file)} AS kept;`);
    try {
      if (rowsOf(db, `SELECT 1 FROM kept.sqlite_schema WHERE name = '${LEFT}'`).length === 0) {
        // Nobody knows what was taken over from it.
        this.files.delete(file);
        return false;
      }
      const there = tablesOf(db, 'kept');
      const tables = rowsOf<{ table: string }>(db, `SELECT DISTINCT table_name AS "table" FROM kept.${LEFT}`).flatMap(({ table }) => {
        const [to, from] = [here.get(table), there.get(table)];
        const seen = JSON.stringify([file, table, ...(to?.columns.keys() ?? [])]);
        if (!to || !from || this.seen.has(seen) || !to.key.every((c) => from.columns.has(c))) return [];
        this.seen.add(seen);
        return [{ table, to, from }];
      });
      if (tables.length > 0) {
        // Only what is safe on the disk may be taken off the list.
        runStatements(db, `PRAGMA synchronous = FULL; DROP TABLE IF EXISTS temp.taken;
          CREATE TEMP TABLE taken (table_name TEXT NOT NULL, key TEXT NOT NULL, columns TEXT NOT NULL, PRIMARY KEY (table_name, key));
          BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;`);
        for (const { table, to, from } of tables) takeOverRows(db, table, to, from, there);
        removeRowsWithoutParent(db, tables, here, there);
        db.exec('COMMIT;');
        const entry = `FROM temp.taken AS x WHERE x.table_name = l.table_name AND x.key = l.key`;
        runStatements(db, `BEGIN IMMEDIATE;
          UPDATE kept.${LEFT} AS l SET kind = 'changed', columns = (SELECT x.columns ${entry}) WHERE EXISTS (SELECT 1 ${entry});
          DELETE FROM kept.${LEFT} AS l WHERE EXISTS (SELECT 1 ${entry} AND x.columns = '[]');
          COMMIT;`);
      }
      return rowsOf(db, `SELECT 1 FROM kept.${LEFT} LIMIT 1`).length === 0;
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK;');
      runStatements(db, `PRAGMA synchronous = ${synchronous}; DROP TABLE IF EXISTS temp.taken; DETACH kept;`);
    }
  }

}

function takeOverRows(db: Database, table: string, to: Table, from: Table, there: ReadonlyMap<string, Table>): void {
  const [main, kept] = [`main.${name(table)}`, `kept.${name(table)}`];
  const isOf = (...kinds: readonly Kind[]): string => `l.table_name = ${text(table)} AND l.kind IN (${kinds.map(text).join(', ')})`;
  // The second one is looked up: a row by its key, or an entry by what the key of the row is in JSON.
  const tables = from.bytes.size > 0 ? `${kept} AS k CROSS JOIN kept.${LEFT} AS l` : `kept.${LEFT} AS l CROSS JOIN ${kept} AS k`;
  const entries = (...kinds: readonly Kind[]): string => `${tables} ON ${hasKey('k', from, 'l.key')} AND ${isOf(...kinds)}`;
  const inKind = (kind: Kind): string => `FROM kept.${LEFT} AS l WHERE ${isOf(kind)}`;

  if (from.key.every((c) => to.columns.has(c))) {
    change(db, from.bytes.size > 0
      ? `DELETE FROM ${main} AS t WHERE EXISTS (SELECT 1 ${inKind('gone')} AND ${hasKey('t', from, 'l.key')})`
      : `DELETE FROM ${main} WHERE (${from.key.map(name).join(', ')}) IN (SELECT ${from.key.map((_, i) => `json_extract(l.key, '$[${i}]')`).join(', ')} ${inKind('gone')})`);
    change(db, `INSERT INTO temp.taken SELECT l.table_name, l.key, '[]' ${inKind('gone')}`);
  }

  const columns = rowsOf<{ value: string }>(db, `SELECT DISTINCT j.value FROM kept.${LEFT} AS l, json_each(l.columns) AS j WHERE ${isOf('changed')}`)
    .map(({ value }) => value).filter((c) => to.columns.has(c) && from.columns.has(c));
  if (columns.length > 0) {
    const isListed = (c: string): string => `EXISTS (SELECT 1 FROM json_each(l.columns) WHERE value = ${text(c)})`;
    change(db, `UPDATE OR IGNORE ${main} AS t SET ${columns.map((c) => `${name(c)} = CASE WHEN ${isListed(c)} THEN ${column('k', c)} ELSE ${column('t', c)} END`).join(', ')}
      FROM ${entries('changed')} WHERE ${same('t', 'k', to.key)}`);
    // A row that is not here any more was deleted since, and with it what belongs to it.
    change(db, `INSERT INTO temp.taken SELECT l.table_name, l.key, CASE WHEN ${column('t', to.key[0]!)} IS NULL THEN '[]' ELSE
        (SELECT json_group_array(j.value) FROM json_each(l.columns) AS j WHERE NOT (${columns.map((c) => `(j.value = ${text(c)} AND ${column('t', c)} IS ${column('k', c)})`).join(' OR ')})) END
      FROM ${entries('changed')} LEFT JOIN ${main} AS t ON ${same('t', 'k', to.key)}`);
  }

  const common = [...to.columns.keys()].filter((c) => from.columns.has(c));
  const values = common.filter((c) => !to.key.includes(c));
  const isHere = `EXISTS (SELECT 1 FROM ${main} AS t WHERE ${same('t', 'k', to.key)})`;
  const insert = (into: readonly string[], when: string): string =>
    `INSERT OR IGNORE INTO ${main} (${into.map(name).join(', ')}) SELECT ${list('k', into)} FROM ${entries(...WHOLE_ROWS)} WHERE ${when} ORDER BY ${column('k', from.order)}`;
  if (!to.isNumbered && values.length > 0) {
    // The table has only just come, so a row in it is one the update has made. What was done with that row is here.
    change(db, `UPDATE OR IGNORE ${main} AS t SET ${values.map((c) => `${name(c)} = ${column('k', c)}`).join(', ')} FROM ${entries('new')} WHERE ${same('t', 'k', to.key)}`);
  }
  change(db, insert(common, `NOT ${isHere}`));
  const holdsMore = `json(${text(JSON.stringify([...from.columns.keys()].filter((c) => !to.columns.has(c))))})`;
  change(db, `INSERT INTO temp.taken SELECT l.table_name, l.key, ${holdsMore} FROM ${entries(...WHOLE_ROWS)} WHERE EXISTS (SELECT 1 FROM ${main} AS t WHERE ${same('t', 'k', common)})`);
  if (to.isNumbered && values.length > 0 && ![...there.keys()].some((other) => referencesOf(db, 'kept', other, there).some(({ parent }) => parent === table))) {
    // Its number has gone to another row since. It gets the next one, unless it did so before a power cut.
    const isTaken = 'EXISTS (SELECT 1 FROM temp.taken AS x WHERE x.table_name = l.table_name AND x.key = l.key)';
    const isCopied = `EXISTS (SELECT 1 FROM ${main} AS t WHERE ${same('t', 'k', values)})`;
    change(db, insert(values, `${isHere} AND NOT ${isTaken} AND NOT ${isCopied}`));
    change(db, `INSERT INTO temp.taken SELECT l.table_name, l.key, '[]' FROM ${entries(...WHOLE_ROWS)} WHERE NOT ${isTaken} AND ${isCopied} AND ${holdsMore} = '[]'`);
  }
}

/** What belongs to something that was deleted since goes with it. What belongs to something still missing waits. */
function removeRowsWithoutParent(
  db: Database,
  tables: readonly { readonly table: string; readonly to: Table; readonly from: Table }[],
  here: ReadonlyMap<string, Table>,
  there: ReadonlyMap<string, Table>,
): void {
  const isWhole = (kind: string): string => `${kind} IN (${WHOLE_ROWS.map(text).join(', ')})`;
  for (let found = true; found;) {
    found = false;
    for (const { table, to, from } of tables) {
      for (const reference of referencesOf(db, 'main', table, here)) {
        const parent = there.get(reference.parent);
        const wasTaken = parent && reference.pairs.every(([, c]) => parent.columns.has(c))
          ? `EXISTS (SELECT 1 FROM kept.${name(reference.parent)} AS p WHERE ${refersTo('t', reference, 'p')}
              AND NOT EXISTS (SELECT 1 FROM kept.${LEFT} AS o WHERE o.table_name = ${text(reference.parent)} AND ${isWhole('o.kind')} AND o.key = ${keyOf('p', parent)}))`
          : '0';
        const own = reference.pairs.map(([c]) => c);
        const orphans = rowsOf<{ key: string; hereKey: string; isNew: number; isGone: number }>(db, `SELECT x.key, ${keyOf('t', to)} AS hereKey, ${isWhole('l.kind')} AS isNew, ${wasTaken} AS isGone
          FROM temp.taken AS x JOIN kept.${LEFT} AS l ON l.table_name = x.table_name AND l.key = x.key
          CROSS JOIN kept.${name(table)} AS k ON x.table_name = ${text(table)} AND ${hasKey('k', from, 'x.key')}
          JOIN main.${name(table)} AS t ON ${same('t', 'k', to.key)}
          WHERE ${refers('t', reference)} AND NOT EXISTS (SELECT 1 FROM main.${name(reference.parent)} AS p WHERE ${refersTo('t', reference, 'p')})
            AND (${isWhole('l.kind')} OR EXISTS (SELECT 1 FROM json_each(l.columns) WHERE value IN (${own.map(text).join(', ')})))`);
        for (const { key, hereKey, isNew, isGone } of orphans) {
          found = true;
          const row = `main.${name(table)} AS t`;
          const isIt = hasKey('t', to, text(hereKey));
          change(db, isNew ? `DELETE FROM ${row} WHERE ${isIt}` : `UPDATE ${row} SET ${own.map((c) => `${name(c)} = NULL`).join(', ')} WHERE ${isIt}`);
          const entry = `WHERE table_name = ${text(table)} AND key = ${text(key)}`;
          if (!isGone) change(db, `DELETE FROM temp.taken ${entry}`);
          else if (isNew) change(db, `UPDATE temp.taken SET columns = '[]' ${entry}`);
        }
      }
    }
  }
}
