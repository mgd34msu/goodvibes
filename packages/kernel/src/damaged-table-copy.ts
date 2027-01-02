import type { Database } from 'bun:sqlite';

export interface TableCopy {
  readonly rowsCopied: number;
  /** The rows that are known to be lost. */
  readonly rowsFailed: number;
  /** Whether those are all of them: what tells of the rows can be damaged too. */
  readonly isLossKnown: boolean;
}

type Value = string | number | bigint | Uint8Array | null;
type Row = Readonly<Record<string, unknown>>;
type Key = string | number | bigint;

interface ColumnRow {
  readonly name: string;
  readonly type: string;
  readonly pk: number;
  readonly hidden: number;
}

const WITHOUT_ROWID_DDL_RE = /\bWITHOUT\s+ROWID\b/i;
const ROWID_NAMES: ReadonlySet<string> = new Set(['rowid', '_rowid_', 'oid']);
const ROWS_AT_ONCE = 500;
/** In so many places it looks for rows between two that it can read, when nothing tells which there are. */
const PLACES_TO_TRY = 50_000;

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function toValue(value: unknown): Value {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return String(value);
}

/** Gives each row to `take` until the end or the first one that can't be read, and says whether it was the end. */
function readRows(source: Database, sql: string, params: readonly Value[], take: (row: Row) => void): boolean {
  let rows: Iterator<Row>;
  try {
    rows = source.query<Row, Value[]>(sql).iterate(...params);
  } catch {
    return false;
  }
  for (;;) {
    let next: IteratorResult<Row>;
    try {
      next = rows.next();
    } catch {
      return false;
    }
    if (next.done) return true;
    take(next.value);
  }
}

/**
 * Copies every row of a table that can still be read, also behind and between damaged places. Throws only when a row can't be
 * stored in the new database.
 */
export function copyReadableRows(source: Database, target: Database, tableName: string, tableSql: string): TableCopy {
  const table = quoteIdent(tableName);
  const columns = target.query<ColumnRow, []>(`PRAGMA table_xinfo(${table})`).all().filter(({ hidden }) => hidden === 0);
  if (columns.length === 0) return { rowsCopied: 0, rowsFailed: 0, isLossKnown: true };

  const hasRowid = !WITHOUT_ROWID_DDL_RE.test(tableSql);
  const primary = columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk).map(({ name }) => name);
  const [only, ...others] = columns.filter(({ pk }) => pk > 0);
  const isRowidColumn = only !== undefined && others.length === 0 && /^INTEGER$/i.test(only.type.trim());
  const isNamedLikeRowid = columns.some(({ name }) => ROWID_NAMES.has(name.toLowerCase()));
  // The number of a row that no column holds is kept too.
  const names = [...(hasRowid && !isRowidColumn && !isNamedLikeRowid ? ['rowid'] : []), ...columns.map(({ name }) => name)];
  const list = names.map((name) => (name === 'rowid' ? name : quoteIdent(name))).join(', ');
  const insert = target.query<unknown, Value[]>(`INSERT OR IGNORE INTO ${table} (${list}) VALUES (${names.map(() => '?').join(', ')})`);

  /** What a row is found by: its number, or the values of its primary key. */
  const keys = hasRowid ? 'rowid AS row_key' : primary.map(quoteIdent).join(', ');
  const keyOf = (row: Row): Key => (hasRowid ? row['row_key'] as number | bigint : JSON.stringify(primary.map((name) => row[name])));
  const valuesOf = (key: Key): readonly Value[] => (hasRowid ? [key] : JSON.parse(String(key)) as Value[]);
  const copied = new Set<Key>();
  let rowsCopied = 0;
  let batch: { readonly key: Key; readonly values: Value[] }[] = [];
  const write = target.transaction(() => {
    for (const { key, values } of batch) {
      const { changes } = insert.run(...values);
      rowsCopied += changes;
      // It came from a page of another table that stands in a wrong place. The real one can still be found.
      if (changes === 0) copied.delete(key);
    }
  });
  const flush = (): void => {
    write();
    batch = [];
  };
  const take = (row: Row): void => {
    const key = keyOf(row);
    if (copied.has(key)) return;
    copied.add(key);
    batch.push({ key, values: names.map((name) => toValue(row[name])) });
    if (batch.length >= ROWS_AT_ONCE) flush();
  };
  const everything = `SELECT ${hasRowid ? `${keys}, ` : ''}${list} FROM ${table}`;
  readRows(source, everything, [], take);
  flush();

  // Each index tells of all rows, and so does the table itself when only long texts are damaged. A table with a page in a
  // wrong place can be read to its end without some of them, so all are asked.
  const missed = new Set<Key>();
  let indexes: string[] = [];
  try {
    indexes = source.query<{ name: string; partial: number }, []>(`PRAGMA index_list(${table})`).all().filter(({ partial }) => partial === 0).map(({ name }) => name);
  } catch { /* the table can still tell */ }
  const tells = [`${table} NOT INDEXED`, ...indexes.map((name) => `${table} INDEXED BY ${quoteIdent(name)}`)].map((from) =>
    readRows(source, `SELECT ${keys} FROM ${from}`, [], (row) => {
      const key = keyOf(row);
      if (!copied.has(key)) missed.add(key);
    }));
  const isLossKnown = tells.includes(true);

  if (!isLossKnown && hasRowid) readBetweenDamage(source, everything, take);
  if (!isLossKnown && !hasRowid) readRows(source, `${everything} ORDER BY ${primary.map((name) => `${quoteIdent(name)} DESC`).join(', ')}`, [], take);
  const one = `${everything} WHERE ${hasRowid ? 'rowid = ?' : primary.map((name) => `${quoteIdent(name)} = ?`).join(' AND ')}`;
  for (const key of missed) readRows(source, one, valuesOf(key), take);
  flush();
  return { rowsCopied, rowsFailed: [...missed].filter((key) => !copied.has(key)).length, isLossKnown };
}

/** Goes on behind every damaged place, as far as there are row numbers, and looks at what lies between two places as well. */
function readBetweenDamage(source: Database, everything: string, take: (row: Row) => void): void {
  /** Reads on from this row number. Gives the number behind the last row it could read, or nothing when there is damage at once. */
  const readFrom = (from: number, to = Number.MAX_SAFE_INTEGER): { readonly next: number; readonly isEnd: boolean } | undefined => {
    let next = from;
    const isEnd = readRows(source, `${everything} WHERE rowid >= ? AND rowid < ? ORDER BY rowid`, [from, to], (row) => {
      next = Number(row['row_key']) + 1;
      take(row);
    });
    return isEnd || next > from ? { next, isEnd } : undefined;
  };
  const readBack = (before: number, from: number): void => {
    readRows(source, `${everything} WHERE rowid >= ? AND rowid < ? ORDER BY rowid DESC`, [from, before], take);
  };

  let at = 0;
  for (;;) {
    const here = readFrom(at);
    if (here?.isEnd) return;
    const damagedFrom = here?.next ?? at;
    let step = 1;
    let behind = readFrom(damagedFrom + step);
    while (!behind) {
      step *= 2;
      if (damagedFrom + step > Number.MAX_SAFE_INTEGER) return;
      behind = readFrom(damagedFrom + step);
    }
    const reached = damagedFrom + step;
    const pace = Math.ceil(step / PLACES_TO_TRY);
    for (let place = damagedFrom; place < reached; place += pace) {
      const between = readFrom(place, reached);
      if (!between) continue;
      if (pace > 1) readBack(place, Math.max(damagedFrom, place - pace));
      if (between.isEnd) break;
      place = between.next - 1;
    }
    if (behind.isEnd) return;
    at = behind.next;
  }
}
