/** The index of the words in all messages. The service, a repair and an import make the same one, so that no start has to make it again. */
import type { Database } from 'bun:sqlite';
import { runStatements } from './sql-statements.ts';

/**
 * What of a message goes into the index of words. Taking a very long one in stops everything else for seconds, so the
 * index only notes that there is one, and a search reads it itself.
 */
const MAX_INDEXED_CHARS = 250_000;
/** Stands in the index for a very long message: a word of characters for private use, which nobody searches for. */
const LONG_MESSAGE = 'char(57344, 63743, 57344)';
/** In `runtime_meta`: the index holds all messages. */
const FILLED = "'messages_fts_backfilled'";

/** In `runtime_meta`, with the id of a chat behind it: its messages with a higher rowid than this are not in the index yet. */
const LEFT_OUT = 'unindexed_chat:';
/** What the session id of a message begins with that no chat shows, so it is not searched for either. */
export const NO_CHAT = '~';

/** SQL for what goes into the index for the text in `column`. */
const indexedText = (column: string): string =>
  `CASE WHEN LENGTH(${column}) > ${MAX_INDEXED_CHARS} THEN ${LONG_MESSAGE} ELSE ${column} END`;

/** SQL that says of a message whether its words are in the index, or go into it at once when it is new or changed. */
const isForIndex = (message: string): string => `${message}.delivery_state != 'streaming' AND substr(${message}.session_id, 1, 1) != '${NO_CHAT}'
    AND NOT EXISTS (SELECT 1 FROM runtime_meta WHERE key = '${LEFT_OUT}' || ${message}.session_id AND value_int < ${message}.rowid)`;

/** SQL for the messages whose words the index doesn't hold, newest first: those being written now, those left out for now, and very long ones. */
export const UNINDEXED_ROWS = `SELECT rowid AS row FROM messages WHERE delivery_state = 'streaming' UNION
  SELECT m.rowid FROM runtime_meta AS n CROSS JOIN messages AS m ON m.session_id = substr(n.key, ${LEFT_OUT.length + 1}) AND m.rowid > n.value_int
    WHERE n.key GLOB '${LEFT_OUT}*' UNION
  SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${LONG_MESSAGE} ORDER BY row DESC`;

const WITHOUT_TRIGGERS = `
  DROP TRIGGER IF EXISTS trg_messages_fts_ai;
  DROP TRIGGER IF EXISTS trg_messages_fts_au;
  DROP TRIGGER IF EXISTS trg_messages_fts_au_reset;
  DROP TRIGGER IF EXISTS trg_messages_fts_ad;
`;

const INDEX_AND_TRIGGERS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content,
    session_id UNINDEXED,
    message_id UNINDEXED,
    tokenize='unicode61'
  );
  ${WITHOUT_TRIGGERS}
  CREATE TRIGGER trg_messages_fts_ai
  AFTER INSERT ON messages
  WHEN ${isForIndex('new')}
  BEGIN
    INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
    VALUES (new.rowid, ${indexedText('new.content')}, new.session_id, new.id);
  END;
  CREATE TRIGGER trg_messages_fts_au
  AFTER UPDATE OF content, delivery_state ON messages
  WHEN ${isForIndex('new')}
  BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
    INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
    VALUES (new.rowid, ${indexedText('new.content')}, new.session_id, new.id);
  END;
  CREATE TRIGGER trg_messages_fts_au_reset
  AFTER UPDATE OF delivery_state ON messages
  WHEN old.delivery_state != 'streaming' AND new.delivery_state = 'streaming'
  BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
  END;
  CREATE TRIGGER trg_messages_fts_ad AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
  END;
`;

const ADD_MESSAGES = `
  INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
  SELECT rowid, ${indexedText('content')}, session_id, id FROM messages WHERE delivery_state != 'streaming' AND substr(session_id, 1, 1) != '${NO_CHAT}'
`;

const hasTable = (db: Database, name: string): boolean => db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== null;

/** Taking the rows out of a large index one by one takes far longer than all of it at once. */
function beginAnew(db: Database): void {
  db.exec('DROP TABLE IF EXISTS messages_fts');
  runStatements(db, INDEX_AND_TRIGGERS);
}

function noteFilled(db: Database): void {
  if (!hasTable(db, 'runtime_meta')) return;
  db.query('DELETE FROM runtime_meta WHERE key GLOB ?').run(`${LEFT_OUT}*`);
  db.query(`INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES (${FILLED}, 1, ?)`).run(Date.now());
}

/** Leaves the messages out of the index that a chat gets from now on. That is what takes the time when it gets many. */
export function leaveOutOfIndex(db: Database, sessionId: string): void {
  db.query('INSERT OR IGNORE INTO runtime_meta (key, value_int, updated_at) SELECT ?, COALESCE(MAX(rowid), 0), ? FROM messages')
    .run(`${LEFT_OUT}${sessionId}`, Date.now());
}

export const leftOutOfIndex = (db: Database): string[] =>
  db.query<{ key: string }, [string]>('SELECT key FROM runtime_meta WHERE key GLOB ?').all(`${LEFT_OUT}*`).map(({ key }) => key.slice(LEFT_OUT.length));

/** Takes in the messages of a chat that were left out, one at each step. */
export function* takeIntoIndex(db: Database, sessionId: string): Generator<void> {
  const key = `${LEFT_OUT}${sessionId}`;
  const left = db.query<{ row: number }, [string, string]>(
    'SELECT rowid AS row FROM messages WHERE session_id = ? AND rowid > (SELECT value_int FROM runtime_meta WHERE key = ?) ORDER BY row',
  );
  const add = db.query<unknown, [number, string]>(`${ADD_MESSAGES} AND rowid = ? AND session_id = ?`);
  const noteUpTo = db.query('UPDATE runtime_meta SET value_int = ? WHERE key = ?');
  // The chat may get more in the meantime.
  for (let rows = left.all(sessionId, key); rows.length > 0; rows = left.all(sessionId, key)) {
    for (const { row } of rows) {
      add.run(row, sessionId);
      noteUpTo.run(row, key);
      yield;
    }
  }
  db.query('DELETE FROM runtime_meta WHERE key = ?').run(key);
}

/** Makes the index anew at once, with every message there is. */
export function renewMessageIndex(db: Database, onProgress?: (done: number, all: number) => void): void {
  db.transaction(() => {
    const { all } = db.query<{ all: number }, []>('SELECT COUNT(*) AS "all" FROM messages').get()!;
    let done = 0;
    for (const _ of fillMessageIndex(db)) {
      onProgress?.(done, all);
      done += 1;
    }
  })();
}

/** Makes the index anew with one message at each step. What is written meanwhile gets into it by itself. */
export function* fillMessageIndex(db: Database): Generator<void> {
  beginAnew(db);
  yield;
  const next = db.query<{ row: number }, [number]>('SELECT rowid AS row FROM messages WHERE rowid > ? ORDER BY rowid LIMIT 1');
  const add = db.query<unknown, [number]>(`${ADD_MESSAGES} AND rowid = ?`);
  for (let at = next.get(Number.MIN_SAFE_INTEGER); at; at = next.get(at.row)) {
    add.run(at.row);
    yield;
  }
  noteFilled(db);
}

/** For an index that can't be used: messages are stored without it, and the next start makes it anew. */
export function giveMessageIndexUp(db: Database): void {
  runStatements(db, `${WITHOUT_TRIGGERS} DELETE FROM runtime_meta WHERE key = ${FILLED};`);
}

const isFilled = (db: Database): boolean =>
  hasTable(db, 'messages_fts') && db.query(`SELECT 1 FROM runtime_meta WHERE key = ${FILLED} AND value_int = 1`).get() !== null;

/**
 * Whether the index in a copy of a database can stay as it is: it holds every message, and under the numbers they have in the
 * copy. SQLite may number the rows of a table anew there, but never in another order.
 */
export function isMessageIndexWhole(db: Database): boolean {
  if (!hasTable(db, 'runtime_meta') || !isFilled(db)) return false;
  return db.query(`
    SELECT 1 FROM (SELECT id FROM messages_fts_docsize EXCEPT SELECT rowid FROM messages)
    UNION ALL
    SELECT 1 FROM messages m WHERE m.rowid IN (SELECT rowid FROM messages EXCEPT SELECT id FROM messages_fts_docsize) AND ${isForIndex('m')}
    LIMIT 1
  `).get() === null;
}

/** Has the index kept up from now on. False when it doesn't hold all messages and has to be filled first. */
export function keepMessageIndex(db: Database): boolean {
  if (isFilled(db)) {
    runStatements(db, INDEX_AND_TRIGGERS);
  } else if (db.query('SELECT 1 FROM messages LIMIT 1').get() === null) {
    renewMessageIndex(db);
  } else {
    giveMessageIndexUp(db);
    return false;
  }
  return true;
}
