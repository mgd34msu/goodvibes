import type { Database } from 'bun:sqlite';

/**
 * The summaries a chat was made shorter with. When a person had it made shorter, the messages left the chat, and what is
 * kept with the summary is the only copy of them. So it stays as long as the chat does, and goes with it.
 */
export interface ChatSummary {
  readonly id: string;
  readonly sessionId: string;
  readonly createdAt: number;
  /** What the apps say about it, as JSON. */
  readonly about: string;
}

interface SummaryRow {
  readonly id: string;
  readonly session_id: string;
  readonly created_at: number;
  readonly about_json: string;
}

/**
 * Keep a summary of a chat, with what left the chat for it (zstd-compressed JSON) in one piece or several. Call it in the
 * step that takes the messages away. Says whether it is new, which one of a chat that is not there never is.
 */
export function addChatSummary(db: Database, summary: ChatSummary, pieces: readonly Uint8Array[] = []): boolean {
  return db.transaction(() => {
    const isNew = db.query(`
      INSERT OR IGNORE INTO chat_summaries (id, session_id, created_at, about_json)
      SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?2)
    `).run(summary.id, summary.sessionId, summary.createdAt, summary.about).changes > 0;
    if (isNew) {
      const insert = db.query('INSERT INTO chat_summary_pieces (summary_id, seq, body) VALUES (?, ?, ?)');
      for (const [seq, body] of pieces.entries()) insert.run(summary.id, seq, body);
    }
    return isNew;
  })();
}

/** Oldest first; those of all chats without a session. */
export function listChatSummaries(db: Database, sessionId?: string): ChatSummary[] {
  const rows = sessionId === undefined
    ? db.query<SummaryRow, []>('SELECT * FROM chat_summaries ORDER BY created_at, id').all()
    : db.query<SummaryRow, [string]>('SELECT * FROM chat_summaries WHERE session_id = ? ORDER BY created_at, id').all(sessionId);
  return rows.map((row) => ({ id: row.id, sessionId: row.session_id, createdAt: row.created_at, about: row.about_json }));
}

export function readSummaryPieces(db: Database, summaryId: string): Uint8Array[] {
  return db.query<{ body: Uint8Array }, [string]>('SELECT body FROM chat_summary_pieces WHERE summary_id = ? ORDER BY seq')
    .all(summaryId).map(({ body }) => new Uint8Array(body));
}

/** For summaries that were undone: what left the chat for them is in it again. */
export function dropChatSummaries(db: Database, summaryIds: readonly string[]): void {
  db.transaction(() => {
    for (const id of summaryIds) {
      db.query('DELETE FROM chat_summary_pieces WHERE summary_id = ?').run(id);
      db.query('DELETE FROM chat_summaries WHERE id = ?').run(id);
    }
  })();
}

/** With the chat. */
export function deleteChatSummaries(db: Database, sessionId: string): void {
  dropChatSummaries(db, listChatSummaries(db, sessionId).map(({ id }) => id));
}
