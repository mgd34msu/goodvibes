/** Reading from a table that grows for as long as GoodVibes is used, without everything else waiting for it. */
import type { Database, SQLQueryBindings } from 'bun:sqlite';

/** Reads rows of texts and numbers in a thread. */
export type ReadApart = <Row>(sql: string, params: readonly SQLQueryBindings[], signal?: AbortSignal) => Promise<Iterable<Row>>;

/** To go through so many rows takes a few milliseconds. For more a thread is asked. */
const FEW_ROWS = 4_000;
/** So much text is handed over and read back at once. */
const PIECE_CHARS = 64 * 1024;

export class TableReads {
  constructor(
    private readonly db: Database,
    private readonly table: string,
    private readonly readApart: ReadApart | undefined,
  ) {}

  /** The rows one after the other. Going through many of them is work to do in steps. */
  async rows<Row>(sql: string, params: readonly SQLQueryBindings[], signal?: AbortSignal): Promise<Iterable<Row>> {
    if (this.readApart && (this.db.query<{ last: number | null }, []>(`SELECT MAX(rowid) AS last FROM ${this.table}`).get()?.last ?? 0) > FEW_ROWS) {
      return this.readApart<Row>(sql, params, signal);
    }
    return this.db.query<Row, SQLQueryBindings[]>(sql).all(...params);
  }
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
