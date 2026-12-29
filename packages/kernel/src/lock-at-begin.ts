import type { Database } from 'bun:sqlite';

/**
 * Has each transaction take the lock for writing as it begins, where SQLite waits until another thread has written. One that
 * reads first and writes then would fail at once when that happens in between: "database is locked".
 */
export function lockAtBegin(db: Database): Database {
  const transaction = db.transaction.bind(db);
  db.transaction = ((work) => transaction(work).immediate) as typeof db.transaction;
  return db;
}
