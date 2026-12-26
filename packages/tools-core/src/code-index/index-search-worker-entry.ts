/** The thread that searches a large code index, which takes long, and the conversations go on meanwhile. */
import { Database } from 'bun:sqlite';
import { askIndex, type IndexAnswer, type IndexQuestion } from './index-search.ts';
import { loadSqliteVecOrFallback } from './sqlite-vec-loader.ts';

export interface SearchForThread {
  readonly dbPath: string;
  readonly question: IndexQuestion;
}

declare const self: {
  onmessage: ((event: MessageEvent<SearchForThread>) => void) | null;
  postMessage(answer: IndexAnswer): void;
};

self.onmessage = ({ data: { dbPath, question } }) => {
  // Opened for each question: an open one would keep the space of an index that is deleted.
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    if (question.vector?.backend === 'sqlite-vec') loadSqliteVecOrFallback(db);
    self.postMessage(askIndex(db, question));
  } finally {
    db.close();
  }
};
