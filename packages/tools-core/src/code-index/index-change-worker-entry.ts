/** The thread that changes the code indexes: a step can wait long for the disk, and the conversations go on meanwhile. */
import { Database } from 'bun:sqlite';
import { IndexTables, type IndexChange } from './index-tables.ts';

export interface ChangeForThread {
  /** Which store the index belongs to. An index that was deleted and made again belongs to another one. */
  readonly store: number;
  readonly dbPath: string;
  /** How long the vectors are to be when there are none yet. */
  readonly dims: number;
  /** Without one there are no more changes for now. */
  readonly change?: IndexChange | undefined;
}

export interface ChangeAnswer {
  readonly isDone: boolean;
  /** Why nothing was changed. */
  readonly problem?: string | undefined;
}

declare const self: {
  onmessage: ((event: MessageEvent<ChangeForThread>) => void) | null;
  postMessage(answer: ChangeAnswer): void;
};

/**
 * SQLite writes to a log first. At 4 MB it moves that to the database, for which it waits for the disk. When so many changes
 * come one after the other, it only does so at 40 MB and when they end.
 */
const MANY_CHANGES = 32;
const PAGES_IN_LONG_LOG = 10_000;

interface OpenIndex {
  readonly db: Database;
  readonly tables: IndexTables;
  changes: number;
}

const indexes = new Map<number, OpenIndex>();

function openIndex({ store, dbPath, dims }: ChangeForThread): OpenIndex {
  const known = indexes.get(store);
  if (known) return known;
  const db = new Database(dbPath, { readwrite: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    // Everything in it can be made again from the files, so a build doesn't wait for the disk after each step.
    db.run('PRAGMA synchronous = NORMAL');
    const index: OpenIndex = { db, tables: new IndexTables(db, dims), changes: 0 };
    indexes.set(store, index);
    return index;
  } catch (err) {
    db.close();
    throw err;
  }
}

function change(asked: ChangeForThread, next: IndexChange): boolean {
  const index = openIndex(asked);
  index.changes += 1;
  if (index.changes === MANY_CHANGES) index.db.run(`PRAGMA wal_autocheckpoint = ${PAGES_IN_LONG_LOG}`);
  return index.tables.change(next);
}

/** An open one would keep the space of an index that is deleted. */
function closeIndex(store: number): void {
  const index = indexes.get(store);
  if (!index) return;
  indexes.delete(store);
  try {
    if (index.changes >= MANY_CHANGES) index.db.query('PRAGMA wal_checkpoint(PASSIVE)').get();
  } finally {
    index.db.close();
  }
}

self.onmessage = ({ data }) => {
  try {
    const isDone = data.change === undefined || change(data, data.change);
    if (!data.change) closeIndex(data.store);
    self.postMessage({ isDone });
  } catch (err) {
    self.postMessage({ isDone: false, problem: err instanceof Error ? err.message : String(err) });
  }
};
