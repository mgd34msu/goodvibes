import type { Database } from 'bun:sqlite';

/**
 * What the model of GoodVibes' own agent was given, turn by turn, and the messages the user left out.
 * Both belong to the messages of a session: they go when those go, and along when those are copied.
 */

/** One message for the model. Only the agent knows what is in it; the ids are those of stored messages. */
export interface ModelMessage {
  readonly id?: string | undefined;
  readonly turnMessageId?: string | undefined;
}

export interface ModelMessagesPart {
  readonly seq: number;
  /** The summary these messages come from. They are the whole conversation up to here then, not a part of the turn. */
  readonly summaryId?: string | undefined;
}

/** A message left out of what the model gets, or given to it in other words. */
export interface KeptContextEdit {
  readonly editId: string;
  readonly targetMessageId?: string | undefined;
}

interface PartRow {
  readonly turn_id: string;
  readonly seq: number;
  readonly summary_id: string | null;
}

const pack = (messages: readonly ModelMessage[]): Uint8Array => Bun.zstdCompressSync(JSON.stringify(messages));
const unpack = (body: Uint8Array): ModelMessage[] =>
  JSON.parse(Bun.zstdDecompressSync(new Uint8Array(body)).toString('utf8')) as ModelMessage[];

const INSERT_PART = 'INSERT OR REPLACE INTO conversation_parts (session_id, turn_id, seq, summary_id, body) VALUES (?, ?, ?, ?, ?)';
const INSERT_EDIT = 'INSERT OR REPLACE INTO context_edits (session_id, edit_id, target_message_id, body) VALUES (?, ?, ?, ?)';

/** Add what the model was given in a turn. `startsTurn` drops what an earlier try of the same turn left. */
export function addModelMessages(
  db: Database,
  sessionId: string,
  turnId: string,
  messages: readonly ModelMessage[],
  options: { readonly startsTurn: boolean; readonly summaryId?: string | undefined },
): void {
  db.transaction(() => {
    if (options.startsTurn) db.query('DELETE FROM conversation_parts WHERE session_id = ? AND turn_id = ?').run(sessionId, turnId);
    const last = db.query<{ seq: number | null }, [string, string]>(
      'SELECT MAX(seq) AS seq FROM conversation_parts WHERE session_id = ? AND turn_id = ?',
    ).get(sessionId, turnId)?.seq ?? -1;
    db.query(INSERT_PART).run(sessionId, turnId, last + 1, options.summaryId ?? null, pack(messages));
  })();
}

/** Which parts are kept of each turn, without what is in them. */
export function listModelMessageParts(db: Database, sessionId: string): Map<string, ModelMessagesPart[]> {
  const parts = new Map<string, ModelMessagesPart[]>();
  for (const row of db.query<PartRow, [string]>(
    'SELECT turn_id, seq, summary_id FROM conversation_parts WHERE session_id = ? ORDER BY turn_id, seq',
  ).all(sessionId)) {
    const ofTurn = parts.get(row.turn_id) ?? [];
    ofTurn.push({ seq: row.seq, ...(row.summary_id === null ? {} : { summaryId: row.summary_id }) });
    parts.set(row.turn_id, ofTurn);
  }
  return parts;
}

export function readModelMessages(db: Database, sessionId: string, turnId: string, seq: number): ModelMessage[] {
  const row = db.query<{ body: Uint8Array }, [string, string, number]>(
    'SELECT body FROM conversation_parts WHERE session_id = ? AND turn_id = ? AND seq = ?',
  ).get(sessionId, turnId, seq);
  return row ? unpack(row.body) : [];
}

/** Keep these messages in the place of those of a part. */
export function changeModelMessages(db: Database, sessionId: string, turnId: string, seq: number, messages: readonly ModelMessage[]): void {
  db.query('UPDATE conversation_parts SET body = ? WHERE session_id = ? AND turn_id = ? AND seq = ?').run(pack(messages), sessionId, turnId, seq);
}

/** Undo summaries: the turns they were made in, and later ones, go on from the whole conversation again. */
export function dropSummaries(db: Database, sessionId: string, summaryIds: readonly string[]): void {
  const drop = db.query('DELETE FROM conversation_parts WHERE session_id = ? AND summary_id = ?');
  db.transaction(() => {
    for (const summaryId of summaryIds) drop.run(sessionId, summaryId);
  })();
}

export function listContextEdits(db: Database, sessionId: string): KeptContextEdit[] {
  return db.query<{ body: string }, [string]>('SELECT body FROM context_edits WHERE session_id = ? ORDER BY rowid')
    .all(sessionId).map((row) => JSON.parse(row.body) as KeptContextEdit);
}

function addContextEdits(db: Database, sessionId: string, edits: readonly KeptContextEdit[]): void {
  const insert = db.query(INSERT_EDIT);
  for (const edit of edits) insert.run(sessionId, edit.editId, edit.targetMessageId ?? null, JSON.stringify(edit));
}

/** Keep these and no others. */
export function setContextEdits(db: Database, sessionId: string, edits: readonly KeptContextEdit[]): void {
  db.transaction(() => {
    db.query('DELETE FROM context_edits WHERE session_id = ?').run(sessionId);
    addContextEdits(db, sessionId, edits);
  })();
}

/** Copy both for the messages of a session that another one was given under new ids. */
export function copyModelConversation(db: Database, from: string, to: string, messageIds: ReadonlyMap<string, string>): void {
  db.transaction(() => {
    // Only what a summary left names messages by their ids.
    db.query(`
      INSERT OR IGNORE INTO conversation_parts (session_id, turn_id, seq, summary_id, body)
      SELECT ?, turn_id, seq, summary_id, body FROM conversation_parts
      WHERE session_id = ? AND turn_id IN (SELECT turn_id FROM messages WHERE session_id = ?)
    `).run(to, from, to);
    const update = db.query('UPDATE conversation_parts SET body = ? WHERE session_id = ? AND turn_id = ? AND seq = ?');
    for (const row of db.query<PartRow & { body: Uint8Array }, [string]>(
      'SELECT turn_id, seq, summary_id, body FROM conversation_parts WHERE session_id = ? AND summary_id IS NOT NULL',
    ).all(to)) {
      update.run(pack(withMessageIds(unpack(row.body), messageIds)), to, row.turn_id, row.seq);
    }
    addContextEdits(db, to, listContextEdits(db, from).flatMap((edit) => {
      if (edit.targetMessageId === undefined) return [edit];
      const targetMessageId = messageIds.get(edit.targetMessageId);
      return targetMessageId ? [{ ...edit, targetMessageId }] : [];
    }));
  })();
}

/** Messages under the ids their stored messages have in another session. */
export function withMessageIds(messages: readonly ModelMessage[], messageIds: ReadonlyMap<string, string>): ModelMessage[] {
  return messages.map((m) => ({
    ...m,
    ...(m.id !== undefined ? { id: messageIds.get(m.id) ?? m.id } : {}),
    ...(m.turnMessageId !== undefined ? { turnMessageId: messageIds.get(m.turnMessageId) ?? m.turnMessageId } : {}),
  }));
}

export function deleteModelConversation(db: Database, sessionId: string): void {
  db.query('DELETE FROM conversation_parts WHERE session_id = ?').run(sessionId);
  db.query('DELETE FROM context_edits WHERE session_id = ?').run(sessionId);
}

/** Drop what belongs to messages that are gone. An edit without a message counts them, so it goes too. */
export function deleteOrphanModelConversation(db: Database, sessionId: string): void {
  db.query(
    'DELETE FROM conversation_parts WHERE session_id = ? AND turn_id NOT IN (SELECT turn_id FROM messages WHERE session_id = ? AND turn_id IS NOT NULL)',
  ).run(sessionId, sessionId);
  db.query(
    'DELETE FROM context_edits WHERE session_id = ? AND (target_message_id IS NULL OR target_message_id NOT IN (SELECT id FROM messages WHERE session_id = ?))',
  ).run(sessionId, sessionId);
}

/** The rows kept beside a session's messages, as text, so they can be put back with those messages. */
export interface KeptBesideMessages {
  readonly toolOutputs: ReadonlyArray<readonly [turnId: string, callId: string, body: string]>;
  readonly modelMessages: ReadonlyArray<readonly [turnId: string, seq: number, summaryId: string | null, body: string]>;
  readonly contextEdits: readonly KeptContextEdit[];
  readonly notes: readonly string[];
}

const NOTE_COLUMNS = 'id, after_message_id, tone, text, created_at';
type NoteRow = [id: string, afterMessageId: string | null, tone: string, text: string, createdAt: number];
const noteRow = (note: string): NoteRow => JSON.parse(note) as NoteRow;

/** The rows that go when of all messages only `staying` stay. */
export function besideThatGoes(kept: KeptBesideMessages, staying: ReadonlyArray<{ readonly id: string; readonly turnId?: string | undefined }>): KeptBesideMessages {
  const ids = new Set(staying.map(({ id }) => id));
  const turnIds = new Set(staying.map(({ turnId }) => turnId));
  return {
    toolOutputs: kept.toolOutputs.filter(([turnId]) => !turnIds.has(turnId)),
    modelMessages: kept.modelMessages.filter(([turnId]) => !turnIds.has(turnId)),
    contextEdits: kept.contextEdits.filter(({ targetMessageId }) => targetMessageId === undefined || !ids.has(targetMessageId)),
    notes: kept.notes.filter((note) => {
      const [, afterMessageId] = noteRow(note);
      return afterMessageId !== null && !ids.has(afterMessageId);
    }),
  };
}

/**
 * The rows that went, together with those a session has now, which count where both have one. `placeOf` says after which
 * message a note of now comes.
 */
export function besideTogether(gone: KeptBesideMessages, now: KeptBesideMessages, placeOf: (messageId: string, createdAt: number) => string | undefined): KeptBesideMessages {
  return {
    toolOutputs: [...gone.toolOutputs, ...now.toolOutputs],
    modelMessages: [...gone.modelMessages, ...now.modelMessages],
    contextEdits: [...gone.contextEdits, ...now.contextEdits],
    notes: [...gone.notes, ...now.notes.map((note) => {
      const [id, afterMessageId, tone, text, createdAt] = noteRow(note);
      return JSON.stringify([id, afterMessageId === null ? null : placeOf(afterMessageId, createdAt) ?? null, tone, text, createdAt]);
    })],
  };
}

export function readKeptBesideMessages(db: Database, sessionId: string): KeptBesideMessages {
  const text = (body: Uint8Array): string => Buffer.from(body).toString('base64');
  return {
    toolOutputs: db.query<{ turn_id: string; call_id: string; body: Uint8Array }, [string]>(
      'SELECT turn_id, call_id, body FROM tool_outputs WHERE session_id = ?',
    ).all(sessionId).map((r) => [r.turn_id, r.call_id, text(r.body)] as const),
    modelMessages: db.query<PartRow & { body: Uint8Array }, [string]>(
      'SELECT turn_id, seq, summary_id, body FROM conversation_parts WHERE session_id = ?',
    ).all(sessionId).map((r) => [r.turn_id, r.seq, r.summary_id, text(r.body)] as const),
    contextEdits: listContextEdits(db, sessionId),
    notes: db.query<Record<string, unknown>, [string]>(
      `SELECT ${NOTE_COLUMNS} FROM session_notes WHERE session_id = ? ORDER BY rowid`,
    ).all(sessionId).map((r) => JSON.stringify(Object.values(r))),
  };
}

/** Put back what belongs to the messages a session has now. */
export function putBackBesideMessages(db: Database, sessionId: string, kept: KeptBesideMessages): void {
  db.transaction(() => {
    const output = db.query('INSERT OR REPLACE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)');
    for (const [turnId, callId, body] of kept.toolOutputs) output.run(sessionId, turnId, callId, Buffer.from(body, 'base64'));
    const part = db.query(INSERT_PART);
    for (const [turnId, seq, summaryId, body] of kept.modelMessages) part.run(sessionId, turnId, seq, summaryId, Buffer.from(body, 'base64'));
    addContextEdits(db, sessionId, kept.contextEdits);
    const note = db.query(`INSERT OR IGNORE INTO session_notes (session_id, ${NOTE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const row of kept.notes) note.run(sessionId, ...noteRow(row));
    db.query(
      'DELETE FROM tool_outputs WHERE session_id = ? AND turn_id NOT IN (SELECT turn_id FROM messages WHERE session_id = ? AND turn_id IS NOT NULL)',
    ).run(sessionId, sessionId);
    db.query(
      'DELETE FROM session_notes WHERE session_id = ? AND after_message_id IS NOT NULL AND after_message_id NOT IN (SELECT id FROM messages WHERE session_id = ?)',
    ).run(sessionId, sessionId);
    deleteOrphanModelConversation(db, sessionId);
  })();
}
