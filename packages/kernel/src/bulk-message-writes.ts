/**
 * Takes many messages into a chat or out of it without holding up everything else. They are stored and deleted in small
 * steps while no chat shows them, and in between only whose they are changes, for all of them at once. What takes most of
 * the time, their words in the index of the search, comes afterwards, when nobody waits for it any more.
 */
import type { Database } from 'bun:sqlite';
import type { MessageRecord } from '@goodvibes/contracts';
import { leaveOutOfIndex, leftOutOfIndex, NO_CHAT, STEP_MS, takeIntoIndex } from '@goodvibes/sandbox';
import { setKeptOfChat, type KeptOfChat } from './model-conversation.ts';
import { deleteWithoutMessage } from './session-tree-and-durable.ts';
import type { StepwiseWrites } from './incremental-writes.ts';

/** In `runtime_meta`, with the id of the session behind it: something was stored for it ahead, or is still to be deleted. */
const UNSETTLED = 'unsettled_chat:';

const OWN_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The session that messages belong to while a chat does not show them. There is none of that name. It is as long as the id
 * of the chat: SQLite then writes only these letters anew, and not the whole message.
 */
const asideOf = (sessionId: string): string => `${NO_CHAT}${OWN_ID.test(sessionId) ? sessionId.slice(1) : sessionId}`;

/** Whether this is no session, but where the messages are that no chat shows. */
export const isAside = (sessionId: string): boolean => sessionId.startsWith(NO_CHAT);

/** Deletes the messages that no chat shows from the database `schema` at once: for a version that knows nothing of them, and after damage. */
export function deleteAside(db: Database, schema: string): void {
  // Damage can take whole tables.
  const tables = new Set(db.query<{ name: string }, []>(`SELECT name FROM ${schema}.sqlite_schema WHERE type = 'table'`).all().map(({ name }) => name));
  if (!tables.has('messages')) return;
  db.exec(`DELETE FROM ${schema}.messages WHERE substr(session_id, 1, 1) = '${NO_CHAT}'`);
  if (!tables.has('runtime_meta') || !tables.has('sessions')) return;
  db.exec(`
    DELETE FROM ${schema}.messages WHERE session_id IN (
      SELECT substr(key, ${UNSETTLED.length + 1}) AS chat FROM ${schema}.runtime_meta
      WHERE key GLOB '${UNSETTLED}*' AND chat NOT IN (SELECT id FROM ${schema}.sessions)
    )
  `);
}

/** What belongs to the messages of a session, and goes with it. */
const TABLES = ['messages', 'tool_outputs', 'conversation_parts', 'session_notes', 'branch_summaries', 'context_edits'] as const;
/** What belongs to turns, and can be so much that it takes time to delete it. */
const OF_TURNS = ['tool_outputs', 'conversation_parts'] as const;
/** So many rows are looked for at once. */
const ROWS_AT_ONCE = 50;

/** Where a message stands in its chat. */
export type MessagePlace = Pick<MessageRecord, 'id' | 'parentId' | 'branchId' | 'turnId' | 'createdAt'>;

export interface MessagesChange {
  /** The messages that leave the chat, also those stored for it that it does not get after all. */
  readonly gone: readonly string[];
  /** The messages that stand in another place from now on. */
  readonly placed: readonly MessagePlace[];
  /** The notes and edits it has from now on. Without this it keeps those of the messages that stay. */
  readonly ofChat?: KeptOfChat | undefined;
}

const isThere = (db: Database, sessionId: string): boolean => db.query('SELECT 1 FROM sessions WHERE id = ?').get(sessionId) !== null;

function* deleteOfSession(db: Database, tables: readonly (typeof TABLES)[number][], sessionId: string): Generator<void> {
  for (const table of tables) {
    const deleteOne = db.query(`DELETE FROM ${table} WHERE rowid = (SELECT rowid FROM ${table} WHERE session_id = ? LIMIT 1)`);
    while (deleteOne.run(sessionId).changes > 0) yield;
  }
}

/** What the tools gave back and the model was given in turns that have no message in the chat any more. */
function* deleteOrphans(db: Database, sessionId: string): Generator<void> {
  for (const table of OF_TURNS) {
    const deleteSome = db.query(`
      DELETE FROM ${table} WHERE rowid IN (
        SELECT rowid FROM ${table} WHERE session_id = ?1
          AND turn_id NOT IN (SELECT turn_id FROM messages WHERE session_id = ?1 AND turn_id IS NOT NULL) LIMIT ${ROWS_AT_ONCE}
      )
    `);
    while (deleteSome.run(sessionId).changes > 0) yield;
  }
}

/** Says whether all of it was done in the time that everything else can wait. */
function doForOneStep(work: Iterator<void>): boolean {
  for (const until = performance.now() + STEP_MS; performance.now() < until;) if (work.next().done) return true;
  return false;
}

export class ChatChanges {
  /** The chats that messages are being stored for. */
  private readonly storing = new Set<string>();
  /** Something was left to do since it was last looked for. */
  private isLeft = false;
  private settling: Promise<void> | undefined;

  constructor(private readonly db: Database, private readonly writes: StepwiseWrites, private readonly storeMessage: (message: MessageRecord) => void) {}

  /** `work` stores messages for a chat ahead and then takes them in. When it fails, what it has stored is deleted. */
  async during<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (this.storing.has(sessionId)) throw new Error('The messages of this chat are being changed right now. Try again in a moment.');
    this.storing.add(sessionId);
    try {
      await this.writes.run(this.settle(sessionId));
      return await work();
    } finally {
      this.storing.delete(sessionId);
      this.isLeft = true;
      this.settleLater();
    }
  }

  /**
   * Stores messages for a chat ahead, and with `more` what belongs to them, one small piece each time it is asked. A chat
   * that is there gets them with `exchange`; one that is not there yet has them as soon as it is. With `stop` it throws at
   * the next piece.
   */
  async store(sessionId: string, messages: Iterable<MessageRecord>, more: Iterable<void> = [], stop?: AbortSignal): Promise<void> {
    const { db, storeMessage } = this;
    const owner = isThere(db, sessionId) ? asideOf(sessionId) : sessionId;
    const note = (): void => this.note(sessionId);
    const pieces = function* (): Generator<void> {
      note();
      leaveOutOfIndex(db, sessionId);
      for (const message of messages) yield storeMessage({ ...message, sessionId: owner });
      yield* more;
    };
    await this.writes.run((function* () {
      for (const piece of pieces()) {
        stop?.throwIfAborted();
        yield piece;
      }
    })());
  }

  /** In the step that changes the chat: it has the messages stored for it from now on, and not those that leave it. */
  exchange(sessionId: string, { gone, placed, ofChat }: MessagesChange): void {
    const { db } = this;
    db.query('UPDATE messages SET session_id = ? WHERE session_id = ?').run(sessionId, asideOf(sessionId));
    const place = db.query('UPDATE messages SET parent_id = ?, branch_id = ?, turn_id = ?, created_at = ? WHERE id = ? AND session_id = ?');
    for (const { id, parentId, branchId, turnId, createdAt } of placed) {
      place.run(parentId ?? null, branchId ?? null, turnId ?? null, createdAt, id, sessionId);
    }
    this.takeOut(sessionId, gone);
    if (ofChat) setKeptOfChat(db, sessionId, ofChat);
    deleteWithoutMessage(db, sessionId);
  }

  /** In the step that takes messages out of a chat, or all of them with it. What takes longer is deleted afterwards. */
  takeOut(sessionId: string, messageIds?: readonly string[]): void {
    const { db } = this;
    // One that is still being written would be found as such at the next start.
    const isWritten = "id IN (SELECT id FROM messages INDEXED BY idx_messages_streaming WHERE delivery_state = 'streaming')";
    const ids = messageIds ?? db.query<{ id: string }, [string]>('SELECT id FROM messages WHERE session_id = ?').all(sessionId).map(({ id }) => id);
    const deleteOne = db.query('DELETE FROM messages WHERE id = ? AND session_id = ?');
    let deleted = 0;
    const isAllDeleted = doForOneStep((function* () {
      for (; deleted < ids.length; deleted += 1) yield void deleteOne.run(ids[deleted]!, sessionId);
    })());
    if (!isAllDeleted) {
      const left = 'session_id = ?1 AND id IN (SELECT value FROM json_each(?2))';
      const rest = JSON.stringify(ids.slice(deleted));
      db.query(`DELETE FROM messages WHERE ${left} AND ${isWritten}`).run(sessionId, rest);
      db.query(`UPDATE messages SET session_id = ?3 WHERE ${left}`).run(sessionId, rest, asideOf(sessionId));
    }
    if (doForOneStep(deleteOrphans(db, sessionId)) && isAllDeleted) return;
    this.note(sessionId);
    this.isLeft = true;
  }

  /** A message of this id that has left its chat, and is still to be deleted, would stand in the way of it. */
  makeWayFor(messageId: string): void {
    this.db.query('DELETE FROM messages WHERE id = ? AND substr(session_id, 1, 1) = ?').run(messageId, NO_CHAT);
  }

  /** After a step that may have changed the messages of chats: does in the background what is left to do for them. */
  settleLater(): void {
    if (!this.isLeft || this.settling) return;
    this.isLeft = false;
    // What can't be done now is done at the next start.
    this.settleAll().catch(() => {});
  }

  /**
   * Deletes what is left of all chats that messages were taken out of, or that did not get those stored for them, and puts
   * the words into the index of those that did.
   */
  settleAll(): Promise<void> {
    this.settling ??= this.settleEach().finally(() => {
      this.settling = undefined;
      this.settleLater();
    });
    return this.settling;
  }

  private async settleEach(): Promise<void> {
    const { db } = this;
    const noted = db.query<{ key: string }, [string]>('SELECT key FROM runtime_meta WHERE key GLOB ?').all(`${UNSETTLED}*`);
    for (const { key } of noted) await this.behind(key.slice(UNSETTLED.length), (sessionId) => this.settle(sessionId));
    for (const chat of leftOutOfIndex(db)) await this.behind(chat, (sessionId) => takeIntoIndex(db, sessionId));
  }

  /** Work on a chat that nobody waits for. It ends when messages are stored for this chat, and is done after that. */
  private async behind(sessionId: string, workOn: (sessionId: string) => Iterator<void>): Promise<void> {
    const { storing } = this;
    const work = workOn(sessionId);
    await this.writes.runBehind((function* () {
      while (!storing.has(sessionId) && !work.next().done) yield;
    })());
  }

  private *settle(sessionId: string): Generator<void> {
    const { db } = this;
    const key = `${UNSETTLED}${sessionId}`;
    const timesNoted = (): number | undefined => db.query<{ value_int: number }, [string]>('SELECT value_int FROM runtime_meta WHERE key = ?').get(key)?.value_int;
    // More may leave the chat in the meantime.
    for (let times = timesNoted(); times !== undefined; times = timesNoted()) {
      yield* deleteOfSession(db, ['messages'], asideOf(sessionId));
      yield* isThere(db, sessionId) ? deleteOrphans(db, sessionId) : deleteOfSession(db, TABLES, sessionId);
      db.query('DELETE FROM runtime_meta WHERE key = ? AND value_int = ?').run(key, times);
    }
  }

  private note(sessionId: string): void {
    this.db.query(`
      INSERT INTO runtime_meta (key, value_int, updated_at) VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET value_int = value_int + 1, updated_at = excluded.updated_at
    `).run(`${UNSETTLED}${sessionId}`, Date.now());
  }
}

/** Deletes what was stored ahead for a session that was never added. */
export function* deleteUnlessAdded(db: Database, sessionId: string): Generator<void> {
  if (!isThere(db, sessionId)) yield* deleteOfSession(db, TABLES, sessionId);
}
