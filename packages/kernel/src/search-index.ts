/**
 * What of a message goes into the index of words. Taking a very long one in stops everything else for seconds, so the
 * index only notes that there is one, and a search reads it itself.
 */
const MAX_INDEXED_CHARS = 250_000;
/** Stands in the index for a very long message: a word of characters for private use, which nobody searches for. */
const LONG_MESSAGE = 'char(57344, 63743, 57344)';

/** SQL for what goes into the index for the text in `column`. */
export const indexedText = (column: string): string =>
  `CASE WHEN LENGTH(${column}) > ${MAX_INDEXED_CHARS} THEN ${LONG_MESSAGE} ELSE ${column} END`;

/** SQL for the messages whose words the index doesn't hold, newest first: those being written now, and very long ones. */
export const UNINDEXED_ROWS = "SELECT rowid AS row FROM messages WHERE delivery_state = 'streaming' UNION "
  + `SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${LONG_MESSAGE} ORDER BY row DESC`;
