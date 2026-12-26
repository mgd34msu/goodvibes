/** Looking up which rows of a table hold a word in their text, through an FTS5 index over the same rows. */
import type { Database } from 'bun:sqlite';
import { foldSearchText } from '@goodvibes/contracts';

const MAX_SEARCH_QUERY_CHARS = 2_000;
const MAX_SEARCH_WORDS = 24;
/** Thai, Lao, Burmese, Khmer, Japanese and Chinese. */
const WRITTEN_WITHOUT_SPACES_RE = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

export interface IndexedTexts {
  readonly table: string;
  /** The FTS5 table, whose rowids are those of `table`. */
  readonly index: string;
  /** The indexed text of a row, as SQL. */
  readonly text: string;
}

/** The different words of a search, as they were typed. */
export function searchedWords(query: string): string[] {
  const words = new Map<string, string>();
  for (const word of query.slice(0, MAX_SEARCH_QUERY_CHARS).split(/\s+/).filter(Boolean)) {
    if (!words.has(word.toLowerCase())) words.set(word.toLowerCase(), word);
    if (words.size >= MAX_SEARCH_WORDS) break;
  }
  return [...words.values()];
}

/** The rowids of the texts in which a word begins like this one. */
export function rowsWithWord(db: Database, { table, index, text }: IndexedTexts, word: string): ReadonlySet<number> {
  // The index knows whole words of letters and digits: it has none for "++" and can't look inside
  // a sentence written without spaces.
  if (!/[\p{L}\p{N}]/u.test(word) || WRITTEN_WITHOUT_SPACES_RE.test(word)) {
    return new Set(db.query<{ r: number }, [string]>(`SELECT rowid AS r FROM ${table} WHERE instr(${text}, ?) > 0`).all(word).map((row) => row.r));
  }
  const folded = foldSearchText(word);
  // After a letter the word may go on; "c#" is looked up as the whole word "c"
  const prefix = /[\p{L}\p{N}]$/u.test(word) ? '*' : '';
  const match = [...new Set([word.toLowerCase(), folded])].map((one) => `"${one.replace(/"/g, '""')}"${prefix}`).join(' OR ');
  const found = db.query<{ r: number }, [string]>(`SELECT rowid AS r FROM ${index} WHERE ${index} MATCH ?`).all(match).map((row) => row.r);
  if (/^[\p{L}\p{N}]+$/u.test(word)) return new Set(found);
  // The index leaves symbols out, so the text itself has to show that they are there
  return new Set(db.query<{ r: number; text: string }, [string]>(
    `SELECT rowid AS r, ${text} AS text FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(found)).filter((row) => foldSearchText(row.text).includes(folded)).map((row) => row.r));
}
