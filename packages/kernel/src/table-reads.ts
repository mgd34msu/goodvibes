/** Reading from a table that grows for as long as GoodVibes is used, without everything else waiting for it. */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { Pace } from '@goodvibes/sandbox';
import { holderOf, matchOfWord, queriesForWord, wordsOf, type IndexedTexts } from './word-index.ts';

/** What is read of a table. */
export interface TableQuery {
  readonly sql: string;
  readonly params: readonly SQLQueryBindings[];
  /**
   * Puts before the `params` what this FTS5 index is asked for the texts with one of these words. To look up how they
   * are written there can mean to wait for the disk, so it is done where the rows are read.
   */
  readonly match?: { readonly index: string; readonly words: readonly string[]; readonly mayGoOn?: boolean } | undefined;
  /** Only the rows whose `text` holds this word, which is folded. They come without the text. */
  readonly holding?: string | undefined;
}

/** Reads rows of texts and numbers in a thread. */
export type ReadApart = <Row>(query: TableQuery, signal?: AbortSignal) => Promise<Iterable<Row>>;

/** To go through so many rows takes a few milliseconds. For more a thread is asked. */
const FEW_ROWS = 4_000;
/** So many texts are looked through at once here, where everything waits for it. */
const TEXTS_HERE = 100;
/** And so many in the thread, where only what others read there waits for it. */
const TEXTS_APART = 500;
/** So much text is handed over and read back at once. */
const PIECE_CHARS = 64 * 1024;

export class TableReads {
  constructor(
    private readonly db: Database,
    private readonly table: string,
    private readonly readApart: ReadApart | undefined,
  ) {}

  /** The rows one after the other. Going through many of them is work to do in steps. */
  rows<Row>(sql: string, params: readonly SQLQueryBindings[], signal?: AbortSignal, match?: TableQuery['match']): Promise<Iterable<Row>> {
    return this.read<Row>({ sql, params, match }, signal);
  }

  /** The rowids of the texts in which a word begins like this one. */
  async rowsWithWord(texts: IndexedTexts, word: string, signal?: AbortSignal): Promise<Set<number>> {
    const pace = new Pace();
    const { rows, holdingIt } = queriesForWord(texts, word);
    const found = new Set<number>();
    for (const { r } of await this.read<{ readonly r: number }>(rows, signal)) {
      found.add(r);
      if (pace.isDue()) await pace.rest();
    }
    if (!holdingIt) return found;
    const all = [...found];
    const atOnce = this.apart() ? TEXTS_APART : TEXTS_HERE;
    const holding = new Set<number>();
    for (let from = 0; from < all.length; from += atOnce) {
      signal?.throwIfAborted();
      const some = await this.read<{ readonly r: number }>(holdingIt(all.slice(from, from + atOnce)), signal);
      for (const { r } of some) holding.add(r);
      if (pace.isDue()) await pace.rest();
    }
    return holding;
  }

  private async read<Row>(query: TableQuery, signal: AbortSignal | undefined): Promise<Iterable<Row>> {
    const apart = this.apart();
    return apart ? apart<Row>(query, signal) : readHere<Row>(this.db, query);
  }

  /** The thread, when there is one and the table has more than a few rows. */
  private apart(): ReadApart | undefined {
    const last = this.db.query<{ last: number | null }, []>(`SELECT MAX(rowid) AS last FROM ${this.table}`).get()?.last ?? 0;
    return last > FEW_ROWS ? this.readApart : undefined;
  }
}

/** Reads rows in the thread this is called from. */
export function readHere<Row>(db: Database, query: TableQuery): readonly Row[] {
  return rowsHolding<Row>(db.query<Row & { readonly text?: string }, SQLQueryBindings[]>(query.sql).all(...paramsOf(db, query)), query.holding);
}

/** All parameters of a query. */
export function paramsOf(db: Database, { params, match }: TableQuery): readonly SQLQueryBindings[] {
  if (!match) return params;
  const words = wordsOf(db, match.index);
  return [match.words.map((word) => matchOfWord(words, word, match.mayGoOn)).join(' OR '), ...params];
}

/** The rows whose `text` holds a word, without the text; all of them when there is no word. */
export function rowsHolding<Row>(rows: readonly (Row & { readonly text?: string })[], word: string | undefined): readonly Row[] {
  if (word === undefined) return rows;
  const isIn = holderOf(word);
  return rows.filter((row) => isIn(row.text ?? '')).map((row) => ({ ...row, text: undefined }));
}

/** Rows as one text, which a thread hands over without a copy, in lines that can be read back one at a time. */
export function rowsAsText(rows: Iterable<unknown>): string {
  let text = '';
  let line = '';
  for (const row of rows) {
    line += `${line ? ',' : '['}${JSON.stringify(row)}`;
    if (line.length < PIECE_CHARS) continue;
    text += `${line}]\n`;
    line = '';
  }
  return line ? `${text}${line}]\n` : text;
}

export function* rowsInText<Row>(text: string): Generator<Row, void> {
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start);
    yield* JSON.parse(text.slice(start, end)) as Row[];
    start = end + 1;
  }
}
