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

/** SQL for what goes into the index for the text in `column`. */
const indexedText = (column: string): string =>
  `CASE WHEN LENGTH(${column}) > ${MAX_INDEXED_CHARS} THEN ${LONG_MESSAGE} ELSE ${column} END`;

/** SQL for the messages whose words the index doesn't hold, newest first: those being written now, and very long ones. */
export const UNINDEXED_ROWS = "SELECT rowid AS row FROM messages WHERE delivery_state = 'streaming' UNION "
  + `SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${LONG_MESSAGE} ORDER BY row DESC`;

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
  WHEN new.delivery_state != 'streaming'
  BEGIN
    INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
    VALUES (new.rowid, ${indexedText('new.content')}, new.session_id, new.id);
  END;
  CREATE TRIGGER trg_messages_fts_au
  AFTER UPDATE OF content, delivery_state ON messages
  WHEN new.delivery_state != 'streaming'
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
  SELECT rowid, ${indexedText('content')}, session_id, id FROM messages WHERE delivery_state != 'streaming'
`;

const hasTable = (db: Database, name: string): boolean => db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== null;

/** Taking the rows out of a large index one by one takes far longer than all of it at once. */
function beginAnew(db: Database): void {
  db.exec('DROP TABLE IF EXISTS messages_fts');
  runStatements(db, INDEX_AND_TRIGGERS);
}

function noteFilled(db: Database): void {
  if (!hasTable(db, 'runtime_meta')) return;
  db.query(`INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES (${FILLED}, 1, ?)`).run(Date.now());
}

/** Makes the index anew at once, with every message there is. */
export function renewMessageIndex(db: Database): void {
  db.transaction(() => {
    beginAnew(db);
    db.exec(ADD_MESSAGES);
    noteFilled(db);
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

/** Has the index kept up from now on. False when it doesn't hold all messages and has to be filled first. */
export function keepMessageIndex(db: Database): boolean {
  const isFilled = hasTable(db, 'messages_fts') && db.query(`SELECT 1 FROM runtime_meta WHERE key = ${FILLED} AND value_int = 1`).get() !== null;
  if (isFilled) {
    runStatements(db, INDEX_AND_TRIGGERS);
  } else if (db.query('SELECT 1 FROM messages LIMIT 1').get() === null) {
    renewMessageIndex(db);
  } else {
    giveMessageIndexUp(db);
    return false;
  }
  return true;
}
