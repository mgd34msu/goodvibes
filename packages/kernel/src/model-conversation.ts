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

const INSERT_PART = 'INSERT OR IGNORE INTO conversation_parts (session_id, turn_id, seq, summary_id, body) VALUES (?, ?, ?, ?, ?)';
const INSERT_OUTPUT = 'INSERT OR IGNORE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)';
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

/** What has another name in the copy of a chat, such as a folder of its own. Both are written in JSON as they are. */
export interface Renamed {
  readonly from: string;
  readonly to: string;
}

/** The same with the new name in its texts. */
export function withNewName<T>(value: T, renamed: Renamed | undefined): T {
  const text = renamed && JSON.stringify(value);
  return text?.includes(renamed!.from) ? JSON.parse(text.replaceAll(renamed!.from, () => renamed!.to)) as T : value;
}

/** Copy the edits of a session for one that was given its messages under new ids. */
export function copyContextEdits(db: Database, from: string, to: string, messageIds: ReadonlyMap<string, string>, renamed?: Renamed): void {
  addContextEdits(db, to, withNewName(listContextEdits(db, from), renamed).flatMap((edit) => {
    if (edit.targetMessageId === undefined) return [edit];
    const targetMessageId = messageIds.get(edit.targetMessageId);
    return targetMessageId ? [{ ...edit, targetMessageId }] : [];
  }));
}

/**
 * What the tools gave back in some turns of a session, and what the model was given in them, by its keys. All of it can be
 * a lot, so it is read and written one by one.
 */
export interface KeysOfTurns {
  readonly toolOutputs: ReadonlyArray<readonly [turnId: string, callId: string]>;
  readonly modelMessages: ReadonlyArray<readonly [turnId: string, seq: number]>;
}

export function keysOfTurns(db: Database, sessionId: string, turnIds: ReadonlySet<string | undefined>): KeysOfTurns {
  return {
    toolOutputs: db.query<{ turn_id: string; call_id: string }, [string]>('SELECT turn_id, call_id FROM tool_outputs WHERE session_id = ?')
      .all(sessionId).flatMap((r) => (turnIds.has(r.turn_id) ? [[r.turn_id, r.call_id] as const] : [])),
    modelMessages: db.query<PartRow, [string]>('SELECT turn_id, seq, summary_id FROM conversation_parts WHERE session_id = ?')
      .all(sessionId).flatMap((r) => (turnIds.has(r.turn_id) ? [[r.turn_id, r.seq] as const] : [])),
  };
}

const READ_OUTPUT = 'SELECT body FROM tool_outputs WHERE session_id = ? AND turn_id = ? AND call_id = ?';
type PartWithBody = PartRow & { readonly body: Uint8Array };
const READ_PART = 'SELECT turn_id, seq, summary_id, body FROM conversation_parts WHERE session_id = ? AND turn_id = ? AND seq = ?';

/** A packed text with the new name in it. */
export function packedWithNewName(body: Uint8Array, renamed: Renamed | undefined): Uint8Array {
  if (!renamed) return body;
  const text = Bun.zstdDecompressSync(new Uint8Array(body));
  return text.includes(renamed.from) ? Bun.zstdCompressSync(text.toString('utf8').replaceAll(renamed.from, () => renamed.to)) : body;
}

/** Copy it for another session that was given the messages of `from` under new ids. */
export function* copyTurns(
  db: Database, from: string, to: string, keys: KeysOfTurns, messageIds: ReadonlyMap<string, string>, renamed?: Renamed,
): Generator<void> {
  const readOutput = db.query<{ body: Uint8Array }, [string, string, string]>(READ_OUTPUT);
  const output = db.query(INSERT_OUTPUT);
  for (const [turnId, callId] of keys.toolOutputs) {
    const found = readOutput.get(from, turnId, callId);
    if (found) yield void output.run(to, turnId, callId, packedWithNewName(found.body, renamed));
  }
  const read = db.query<PartWithBody, [string, string, number]>(READ_PART);
  const part = db.query(INSERT_PART);
  const inSeveral = new Set(db.query<{ turn_id: string }, [string]>(
    "SELECT turn_id FROM messages WHERE session_id = ? AND turn_id IS NOT NULL AND role = 'assistant' GROUP BY turn_id HAVING COUNT(*) > 1",
  ).all(from).map((row) => row.turn_id));
  for (const [turnId, seq] of keys.modelMessages) {
    const found = read.get(from, turnId, seq);
    if (!found) continue;
    const body = packedWithNewName(found.body, renamed);
    // It has to be told by the id which message it stands in only when a reply has several, and in what a summary left.
    const namesMessages = found.summary_id !== null || inSeveral.has(turnId) || Bun.zstdDecompressSync(new Uint8Array(body)).includes('"takenIn":');
    yield void part.run(to, turnId, seq, found.summary_id, namesMessages ? pack(withMessageIds(unpack(body), messageIds)) : body);
  }
}

/** Messages under the ids their stored messages have in another session. */
export function withMessageIds(messages: readonly ModelMessage[], messageIds: { readonly get: (id: string) => string | undefined }): ModelMessage[] {
  return messages.map((m) => ({
    ...m,
    ...(m.id !== undefined ? { id: messageIds.get(m.id) ?? m.id } : {}),
    ...(m.turnMessageId !== undefined ? { turnMessageId: messageIds.get(m.turnMessageId) ?? m.turnMessageId } : {}),
  }));
}

export function deleteContextEdits(db: Database, sessionId: string): void {
  db.query('DELETE FROM context_edits WHERE session_id = ?').run(sessionId);
}

/** Drop the edits of messages that are gone. An edit without a message counts them, so it goes too. */
export function deleteOrphanContextEdits(db: Database, sessionId: string): void {
  db.query(
    'DELETE FROM context_edits WHERE session_id = ? AND (target_message_id IS NULL OR target_message_id NOT IN (SELECT id FROM messages WHERE session_id = ?))',
  ).run(sessionId, sessionId);
}

/** What the tools gave back in some turns, and what the model was given in them, as text. */
export interface KeptOfTurns {
  readonly toolOutputs: readonly KeptToolOutput[];
  readonly modelMessages: readonly KeptModelMessages[];
}
export type KeptToolOutput = readonly [turnId: string, callId: string, body: string];
export type KeptModelMessages = readonly [turnId: string, seq: number, summaryId: string | null, body: string];

/** The edits of a session, and the notes shown between its messages, as text. */
export interface KeptOfChat {
  readonly contextEdits: readonly KeptContextEdit[];
  readonly notes: readonly string[];
}

/** The rows kept beside a session's messages, so they can be put back with those messages. */
export interface KeptBesideMessages extends KeptOfTurns, KeptOfChat {}

const asText = (body: Uint8Array): string => Buffer.from(body).toString('base64');

export function readKeptToolOutput(db: Database, sessionId: string, [turnId, callId]: KeysOfTurns['toolOutputs'][number]): KeptToolOutput | undefined {
  const row = db.query<{ body: Uint8Array }, [string, string, string]>(READ_OUTPUT).get(sessionId, turnId, callId);
  return row ? [turnId, callId, asText(row.body)] : undefined;
}

export function readKeptModelMessages(db: Database, sessionId: string, [turnId, seq]: KeysOfTurns['modelMessages'][number]): KeptModelMessages | undefined {
  const row = db.query<PartWithBody, [string, string, number]>(READ_PART).get(sessionId, turnId, seq);
  return row ? [turnId, seq, row.summary_id, asText(row.body)] : undefined;
}

/** Puts back what is missing of it. */
export function* putBackTurns(db: Database, sessionId: string, kept: KeptOfTurns): Generator<void> {
  const output = db.query(INSERT_OUTPUT);
  for (const [turnId, callId, body] of kept.toolOutputs) yield void output.run(sessionId, turnId, callId, Buffer.from(body, 'base64'));
  const part = db.query(INSERT_PART);
  for (const [turnId, seq, summaryId, body] of kept.modelMessages) yield void part.run(sessionId, turnId, seq, summaryId, Buffer.from(body, 'base64'));
}

const NOTE_COLUMNS = 'id, after_message_id, tone, text, created_at';
type NoteRow = [id: string, afterMessageId: string | null, tone: string, text: string, createdAt: number];
const noteRow = (note: string): NoteRow => JSON.parse(note) as NoteRow;

/** What goes when of all messages only those of `stayingIds` stay. */
export function ofChatThatGoes(kept: KeptOfChat, stayingIds: ReadonlySet<string>): KeptOfChat {
  return {
    contextEdits: kept.contextEdits.filter(({ targetMessageId }) => targetMessageId === undefined || !stayingIds.has(targetMessageId)),
    notes: kept.notes.filter((note) => {
      const [, afterMessageId] = noteRow(note);
      return afterMessageId !== null && !stayingIds.has(afterMessageId);
    }),
  };
}

/** What went, together with what a session has now. `placeOf` says after which message a note of now comes. */
export function ofChatTogether(gone: KeptOfChat, now: KeptOfChat, placeOf: (messageId: string, createdAt: number) => string | undefined): KeptOfChat {
  return {
    contextEdits: [...gone.contextEdits, ...now.contextEdits],
    notes: [...gone.notes, ...now.notes.map((note) => {
      const [id, afterMessageId, tone, text, createdAt] = noteRow(note);
      return JSON.stringify([id, afterMessageId === null ? null : placeOf(afterMessageId, createdAt) ?? null, tone, text, createdAt]);
    })],
  };
}

export function readKeptOfChat(db: Database, sessionId: string): KeptOfChat {
  return {
    contextEdits: listContextEdits(db, sessionId),
    notes: db.query<Record<string, unknown>, [string]>(
      `SELECT ${NOTE_COLUMNS} FROM session_notes WHERE session_id = ? ORDER BY rowid`,
    ).all(sessionId).map((r) => JSON.stringify(Object.values(r))),
  };
}

/** Keep these and no others. */
export function setKeptOfChat(db: Database, sessionId: string, kept: KeptOfChat): void {
  setContextEdits(db, sessionId, kept.contextEdits);
  db.query('DELETE FROM session_notes WHERE session_id = ?').run(sessionId);
  const note = db.query(`INSERT OR IGNORE INTO session_notes (session_id, ${NOTE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const row of kept.notes) note.run(sessionId, ...noteRow(row));
}
