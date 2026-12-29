/** A thread that looks into the code indexes, for which it waits for the disk. The conversations go on meanwhile. */
import { Database } from 'bun:sqlite';
import { askIndex, countsOf, lossIn, stateOf, type IndexAnswer, type IndexCounts, type IndexLoss, type IndexQuestion, type IndexState } from './index-search.ts';
import { loadSqliteVecOrFallback } from './sqlite-vec-loader.ts';

/** What the index at `dbPath` is asked. */
export interface SearchForThread {
  readonly dbPath: string;
  readonly question: 'state' | 'counts' | IndexQuestion;
}

/** The one that was asked for, or why there is none. */
export interface FromSearchThread {
  readonly state?: IndexState;
  readonly counts?: IndexCounts;
  readonly found?: IndexAnswer;
  readonly problem?: string;
  readonly loss?: IndexLoss | undefined;
}

declare const self: {
  onmessage: ((event: MessageEvent<SearchForThread>) => void) | null;
  postMessage(answer: FromSearchThread): void;
};

function answerTo(db: Database, question: SearchForThread['question']): FromSearchThread {
  if (question === 'state') return { state: stateOf(db) };
  if (question === 'counts') return { counts: countsOf(db) };
  if (question.vector && stateOf(db).backend === 'sqlite-vec') loadSqliteVecOrFallback(db);
  return { found: askIndex(db, question) };
}

self.onmessage = ({ data: { dbPath, question } }) => {
  let db: Database | undefined;
  let answer: FromSearchThread;
  try {
    // Opened for each question: an open one would keep the space of an index that is deleted.
    db = new Database(dbPath, { readonly: true });
    db.run('PRAGMA busy_timeout = 5000');
    answer = answerTo(db, question);
  } catch (err) {
    answer = { problem: err instanceof Error ? err.message : String(err), loss: lossIn(err, dbPath) };
  } finally {
    db?.close();
  }
  self.postMessage(answer);
};
