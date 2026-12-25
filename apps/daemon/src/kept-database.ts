import { Database } from 'bun:sqlite';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, openSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  CLAUDE_COST_MIGRATIONS,
  CLAUDE_COST_MIGRATIONS_NAMESPACE,
  CORE_MIGRATIONS,
  getSchemaVersion,
  onSchemaMigrated,
  runSchemaMigrations,
  type RunSchemaMigrationsOptions,
  type SchemaMigrated,
  type SchemaMigrationSpec,
} from '@goodvibes/kernel';
import { syncDirectoryBestEffort } from '@goodvibes/sandbox';
import { DAEMON_MIGRATIONS, DAEMON_MIGRATIONS_NAMESPACE } from './daemon-migrations.ts';

/*
 * What happens to the database when a newer version of GoodVibes has changed it and the version before comes back.
 * The database from before the update is put in place again, with everything in it that was done since, as far as it
 * has a place for it. When that is not all, the database of the newer version is kept beside it, with a list of what
 * is still only there. Every later start takes over from it what has got a place by then, and removes the file once
 * nothing is left.
 */

/** In the kept database: what is only there. One entry for each row. */
const LEFT = 'goodvibes_not_taken_over';
/**
 * `new`: the whole row, of a table the older version does not have. `added`: the whole row, which the older version did
 * not take. `changed`: these columns of it. `gone`: the updates of the newer version make this row, and it was deleted
 * since.
 */
type Kind = 'new' | 'added' | 'changed' | 'gone';
const WHOLE_ROWS: readonly Kind[] = ['new', 'added'];

const SIDECARS = ['-wal', '-shm', '-journal'] as const;
/** The older database while it is filled. All that begins like this is only there meanwhile. */
const UNFINISHED = '.going-back';
/** A copy that is not whole yet. */
const UNFINISHED_COPY = `${UNFINISHED}-copy`;

export interface PutBack {
  /** Not when the version before can read the one in place. */
  readonly isPutBack: boolean;
  /** The database of the newer version, when it holds something that the older one has no place for. */
  readonly keptFile?: string | undefined;
  /** Why nothing was taken over; all of it is in the kept file then. */
  readonly problem?: string | undefined;
}

interface Table {
  /** Each column, and in SQL what it holds in a row that says nothing about it. */
  readonly columns: ReadonlyMap<string, string>;
  readonly key: readonly string[];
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
const keyOf = (row: string, key: readonly string[]): string => `json_array(${list(row, key)})`;
const hasKey = (row: string, key: readonly string[], json: string): string =>
  key.map((c, i) => `${column(row, c)} IS json_extract(${json}, '$[${i}]')`).join(' AND ');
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
function takeOverTable(db: Database, table: string, from: Table, to: Table | undefined, inBase: Table | undefined): void {
  const [main, newer, listed] = [`main.${name(table)}`, `newer.${name(table)}`, `newer.${LEFT}`];
  const hasPlace = to !== undefined && to.key.every((c) => from.columns.has(c));
  const key = hasPlace ? to.key : from.key;
  const before = inBase && key.every((c) => inBase.columns.has(c)) ? inBase : undefined;
  const base = before ? `base.${name(table)}` : `(SELECT * FROM ${newer} WHERE 0)`;
  const isAdded = `${column('b', key[0]!)} IS NULL`;
  const isChanged = (c: string): string => `(${isAdded} OR ${before && !before.columns.has(c) ? '1' : `${column('n', c)} IS NOT ${column('b', c)}`})`;
  const joined = `${newer} AS n LEFT JOIN ${base} AS b ON ${same('b', 'n', key)}`;
  const addedOrChanged = (values: readonly string[]): string => `(${[isAdded, ...values.map(isChanged)].join(' OR ')})`;

  if (!hasPlace) {
    const values = [...from.columns.keys()].filter((c) => !key.includes(c));
    change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('n', from.key)}, CASE WHEN ${isAdded} THEN '${to ? 'added' : 'new'}' ELSE 'changed' END,
      CASE WHEN ${isAdded} THEN '[]' ELSE ${those(values.map((c) => [c, isChanged(c)]))} END FROM ${joined} WHERE ${addedOrChanged(values)}`);
    if (before && !to) {
      change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('b', from.key)}, 'gone', '[]' FROM ${base} AS b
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
    const isSaid = `${column('n', c)} IS NOT ${unsaid}`;
    return [c, before?.columns.has(c) ? `CASE WHEN ${isAdded} THEN ${isSaid} ELSE ${column('n', c)} IS NOT ${column('b', c)} END` : isSaid];
  });
  const isTaken = [`${same('t', 'n', key)}`, ...values.map((c) => `(NOT ${isChanged(c)} OR ${column('t', c)} IS ${column('n', c)})`)].join(' AND ');
  change(db, `INSERT INTO ${listed} SELECT ${text(table)}, ${keyOf('n', from.key)}, CASE WHEN ${isHere} THEN 'changed' ELSE 'added' END,
    CASE WHEN ${isHere} THEN ${those([...values.map((c) => [c, isChanged(c)] as const), ...holdsMore])} ELSE '[]' END
    FROM ${joined} WHERE ${addedOrChanged(values)} AND NOT EXISTS (SELECT 1 FROM ${main} AS t WHERE ${isTaken})`);
  if (more.length > 0) {
    change(db, `INSERT OR IGNORE INTO ${listed} SELECT ${text(table)}, key, 'changed', columns
      FROM (SELECT ${keyOf('n', from.key)} AS key, ${those(holdsMore)} AS columns FROM ${joined}) WHERE columns <> '[]'`);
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
        change(db, `INSERT OR REPLACE INTO newer.${LEFT} SELECT ${text(table)}, ${keyOf('n', from.key)}, 'added', '[]'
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

/** Takes over into the older database what was done in the newer one; says whether something is left there. */
function takeOverChanges(olderPath: string, basePath: string, newerPath: string): boolean {
  const db = new Database(olderPath);
  try {
    db.exec(`PRAGMA foreign_keys = OFF; ATTACH ${text(basePath)} AS base; ATTACH ${text(newerPath)} AS newer; BEGIN IMMEDIATE;`);
    db.exec(`DROP TABLE IF EXISTS newer.${LEFT};
      CREATE TABLE newer.${LEFT} (table_name TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, columns TEXT NOT NULL, PRIMARY KEY (table_name, key));`);
    const [main, base, newer] = [tablesOf(db, 'main'), tablesOf(db, 'base'), tablesOf(db, 'newer')];
    for (const [table, from] of newer) takeOverTable(db, table, from, main.get(table), base.get(table));
    removeOrphans(db, main, base, newer);
    keepCounting(db, main);
    const isSomethingLeft = rowsOf(db, `SELECT 1 FROM newer.${LEFT} LIMIT 1`).length > 0;
    db.exec('COMMIT;');
    return isSomethingLeft;
  } finally {
    db.close();
  }
}

/** The updates that GoodVibes itself makes to a database. The modules make theirs when they start. */
const OWN_UPDATES = [
  [CORE_MIGRATIONS, 'core', undefined],
  [CLAUDE_COST_MIGRATIONS, CLAUDE_COST_MIGRATIONS_NAMESPACE, undefined],
  [DAEMON_MIGRATIONS, DAEMON_MIGRATIONS_NAMESPACE, { allowBaselineChecksumAdoption: true }],
] as const;

function hasOwnUpdates(path: string): boolean {
  const db = new Database(path);
  try {
    return OWN_UPDATES.every(([updates, namespace]) => getSchemaVersion(db, namespace) === updates.at(-1)?.version);
  } finally {
    db.close();
  }
}

function update(path: string, updates: readonly SchemaMigrationSpec[], namespace: string, options: RunSchemaMigrationsOptions | undefined): void {
  const db = new Database(path);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    runSchemaMigrations(db, namespace, updates, options);
  } finally {
    db.close();
  }
}

/**
 * The older database with the updates of this version is what the newer one is compared with, so that nothing the
 * updates did is taken for something that was done since.
 */
function copyWithUpdates(backupPath: string, copyPath: string): void {
  copyFileSync(backupPath, copyPath, constants.COPYFILE_FICLONE);
  for (const [updates, namespace, options] of OWN_UPDATES) update(copyPath, updates, namespace, options);
}

/** That copy, when a module has updated its part too. It goes when the backup goes. */
const withUpdatesOfModules = (backupPath: string): string => `${backupPath}.updated`;

function toCompareWith(backupPath: string, copyPath: string): string {
  const updated = withUpdatesOfModules(backupPath);
  if (existsSync(updated)) return updated;
  try {
    if (hasOwnUpdates(backupPath)) return backupPath;
    copyWithUpdates(backupPath, copyPath);
    return copyPath;
  } catch {
    // They did not run on the one in place either, then.
    return backupPath;
  }
}

/** The database from before the update is not needed any more. */
export function removeDatabaseBackup(backupPath: string): void {
  remove(withUpdatesOfModules(backupPath));
  remove(backupPath);
}

/** Everything that is still beside a database goes into its file. Fails while somebody else has it open. */
function intoOneFile(path: string): void {
  const db = new Database(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const mode = rowsOf<{ journal_mode: string }>(db, 'PRAGMA journal_mode = DELETE')[0]?.journal_mode;
    if (mode !== 'delete') throw new Error('the database is in use');
  } finally {
    db.close();
  }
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

/** The newest update each part of GoodVibes has made to a database; `undefined` when it cannot be read. */
function structureOf(path: string): string | undefined {
  const db = new Database(path);
  try {
    return JSON.stringify(db.query('SELECT namespace, MAX(version) FROM schema_migrations GROUP BY namespace ORDER BY namespace').values());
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
export function putDatabaseBack(dbPath: string, backupPath: string, version: string, since: number): PutBack {
  cleanUpCutOff(dbPath);
  const structure = structureOf(backupPath);
  if (structure !== undefined && structure === structureOf(dbPath)) {
    // The version before can read the one in place, or it has been put back already.
    return { isPutBack: false, keptFile: keptDatabaseSince(dbPath, version, since) };
  }
  const [older, copy] = [`${dbPath}${UNFINISHED}`, `${dbPath}${UNFINISHED_COPY}`];
  let problem: string | undefined;
  let isSomethingLeft = true;
  try {
    intoOneFile(dbPath);
    copyFileSync(backupPath, older, constants.COPYFILE_FICLONE);
    isSomethingLeft = takeOverChanges(older, toCompareWith(backupPath, copy), dbPath);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
    remove(older);
    copyFileSync(backupPath, older, constants.COPYFILE_FICLONE);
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
  return { isPutBack: true, keptFile, problem };
}

function filesThatBeginWith(path: string): string[] {
  return readdirSync(dirname(path)).filter((file) => file.startsWith(basename(path))).map((file) => join(dirname(path), file));
}

const keptFiles = (dbPath: string): string[] =>
  filesThatBeginWith(keptName(dbPath, '')).filter((file) => !SIDECARS.some((sidecar) => file.endsWith(sidecar)));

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
export function whatIsKept({ keptFile, problem }: PutBack, version: string): string {
  if (problem) return `What was done since the update could not be taken over (${problem}). All of it is in ${keptFile}.`;
  return keptFile
    ? `What was done since the update is still there, except for what ${version} has no place for: that is in ${keptFile}, and the next version that works takes it over.`
    : 'What was done since the update is still there.';
}

/** The databases of versions that were undone, and what is still only there. */
export class KeptDatabases {
  private readonly files: Set<string>;
  /** The tables that were gone through, with the columns they had: the same again would give the same. */
  private readonly seen = new Set<string>();

  /** Before the database is opened. */
  constructor(private readonly dbPath: string) {
    cleanUpCutOff(dbPath);
    this.files = new Set(keptFiles(dbPath));
  }

  /**
   * Takes over what has a place now, and again each time a module has brought its tables up to date.
   * `backupPath`: the database from before the update to this version, while that can be undone.
   */
  follow(db: Database, backupPath: string | undefined): void {
    this.takeOver(db);
    if (this.files.size === 0 && !backupPath) return;
    onSchemaMigrated(db, (migrated) => {
      if (backupPath) this.updateCopy(backupPath, migrated);
      this.takeOver(db);
    });
  }

  /** What the update of a module does to its data must not be taken for something that was done since. */
  private updateCopy(backupPath: string, { migrations, options, result: { namespace, previousVersion, appliedVersions } }: SchemaMigrated): void {
    if (previousVersion === 0 || appliedVersions.length === 0 || !existsSync(backupPath)) return;
    const copy = withUpdatesOfModules(backupPath);
    try {
      if (!existsSync(copy)) {
        const unfinished = `${this.dbPath}${UNFINISHED_COPY}`;
        remove(unfinished);
        copyWithUpdates(backupPath, unfinished);
        flush(unfinished);
        renameSync(unfinished, copy);
      }
      update(copy, migrations, namespace, options);
    } catch (err) {
      console.warn(`[goodvibes-daemon] The update of ${namespace} could not be written down: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  takeOver(db: Database): void {
    if (this.files.size === 0 || db.inTransaction) return;
    const here = tablesOf(db, 'main');
    for (const file of this.files) {
      try {
        if (this.takeOverFrom(db, file, here)) {
          remove(file);
          syncDirectoryBestEffort(dirname(file));
          this.files.delete(file);
        }
      } catch (err) {
        console.warn(`[goodvibes-daemon] What is kept in ${file} could not be taken over: ${err instanceof Error ? err.message : String(err)}`);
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
        db.exec(`PRAGMA synchronous = FULL; DROP TABLE IF EXISTS temp.taken;
          CREATE TEMP TABLE taken (table_name TEXT NOT NULL, key TEXT NOT NULL, columns TEXT NOT NULL, PRIMARY KEY (table_name, key));
          BEGIN IMMEDIATE; PRAGMA defer_foreign_keys = ON;`);
        try {
          for (const { table, to, from } of tables) takeOverRows(db, table, to, from, there);
          removeRowsWithoutParent(db, tables, here, there);
          db.exec('COMMIT;');
        } catch (err) {
          db.exec('ROLLBACK;');
          throw err;
        }
        const entry = `FROM temp.taken AS x WHERE x.table_name = l.table_name AND x.key = l.key`;
        db.exec(`BEGIN IMMEDIATE;
          UPDATE kept.${LEFT} AS l SET kind = 'changed', columns = (SELECT x.columns ${entry}) WHERE EXISTS (SELECT 1 ${entry});
          DELETE FROM kept.${LEFT} AS l WHERE EXISTS (SELECT 1 ${entry} AND x.columns = '[]');
          COMMIT;`);
      }
      return rowsOf(db, `SELECT 1 FROM kept.${LEFT} LIMIT 1`).length === 0;
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK;');
      db.exec(`DROP TABLE IF EXISTS temp.taken; DETACH kept; PRAGMA synchronous = ${synchronous};`);
    }
  }

}

function takeOverRows(db: Database, table: string, to: Table, from: Table, there: ReadonlyMap<string, Table>): void {
  const [main, kept] = [`main.${name(table)}`, `kept.${name(table)}`];
  const isOf = (...kinds: readonly Kind[]): string => `l.table_name = ${text(table)} AND l.kind IN (${kinds.map(text).join(', ')})`;
  const entries = (...kinds: readonly Kind[]): string => `kept.${LEFT} AS l CROSS JOIN ${kept} AS k ON ${hasKey('k', from.key, 'l.key')} AND ${isOf(...kinds)}`;
  const inKind = (kind: Kind): string => `FROM kept.${LEFT} AS l WHERE ${isOf(kind)}`;

  if (from.key.every((c) => to.columns.has(c))) {
    change(db, `DELETE FROM ${main} WHERE (${from.key.map(name).join(', ')}) IN (SELECT ${from.key.map((_, i) => `json_extract(l.key, '$[${i}]')`).join(', ')} ${inKind('gone')})`);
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
  const holdsMore = those([...from.columns].filter(([c]) => !to.columns.has(c)).map(([c, unsaid]) => [c, `${column('k', c)} IS NOT ${unsaid}`]));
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
              AND NOT EXISTS (SELECT 1 FROM kept.${LEFT} AS o WHERE o.table_name = ${text(reference.parent)} AND ${isWhole('o.kind')} AND o.key = ${keyOf('p', parent.key)}))`
          : '0';
        const own = reference.pairs.map(([c]) => c);
        const orphans = rowsOf<{ key: string; hereKey: string; isNew: number; isGone: number }>(db, `SELECT x.key, ${keyOf('t', to.key)} AS hereKey, ${isWhole('l.kind')} AS isNew, ${wasTaken} AS isGone
          FROM temp.taken AS x JOIN kept.${LEFT} AS l ON l.table_name = x.table_name AND l.key = x.key
          CROSS JOIN kept.${name(table)} AS k ON x.table_name = ${text(table)} AND ${hasKey('k', from.key, 'x.key')}
          JOIN main.${name(table)} AS t ON ${same('t', 'k', to.key)}
          WHERE ${refers('t', reference)} AND NOT EXISTS (SELECT 1 FROM main.${name(reference.parent)} AS p WHERE ${refersTo('t', reference, 'p')})
            AND (${isWhole('l.kind')} OR EXISTS (SELECT 1 FROM json_each(l.columns) WHERE value IN (${own.map(text).join(', ')})))`);
        for (const { key, hereKey, isNew, isGone } of orphans) {
          found = true;
          const row = `main.${name(table)} AS t`;
          const isIt = hasKey('t', to.key, text(hereKey));
          change(db, isNew ? `DELETE FROM ${row} WHERE ${isIt}` : `UPDATE ${row} SET ${own.map((c) => `${name(c)} = NULL`).join(', ')} WHERE ${isIt}`);
          const entry = `WHERE table_name = ${text(table)} AND key = ${text(key)}`;
          if (!isGone) change(db, `DELETE FROM temp.taken ${entry}`);
          else if (isNew) change(db, `UPDATE temp.taken SET columns = '[]' ${entry}`);
        }
      }
    }
  }
}
