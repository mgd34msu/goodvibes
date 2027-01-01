import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  MAX_SESSION_NOTES,
  addTextPart,
  addThinkingPart,
  putPart,
  settleParts,
  type MessagePart,
  type MessageRecord,
  type SessionEvent,
  type SessionNote,
  type WorkflowRunView,
} from '@goodvibes/contracts';
import { BEFORE_FIRST_MESSAGE, newestMessagesInDb } from './session-tree-and-durable.ts';

type Parts = readonly MessagePart[];

const parseParts = (json: string | null | undefined): Parts | undefined => (json ? JSON.parse(json) as Parts : undefined);

function writeParts(db: Database, messageId: string, parts: Parts): void {
  db.query('UPDATE messages SET parts_json = ? WHERE id = ?').run(JSON.stringify(parts), messageId);
}

/** Keeps the order things happened in within each reply as events are stored, inside the event's own transaction. */
export class TranscriptProjection {
  /** What a message is in the middle of, so most deltas need no look at its parts. */
  private readonly open = new Map<string, 'text' | 'thinking'>();
  /** The agents that began while another machine wrote the reply they belong to, each with the chat that has started it. */
  private readonly late = new Map<string, string>();
  /** Whether another machine is at work in a chat. The reply it writes changes there alone. */
  isElsewhere: (sessionId: string) => boolean = () => false;

  constructor(private readonly db: Database) {}

  /** A transaction was undone, or messages went away. */
  forget(): void {
    this.open.clear();
  }

  /** The message starts over. */
  restarted(messageId: string): void {
    this.open.delete(messageId);
  }

  /** `delta` is about to be added to the message. */
  streaming(kind: 'text' | 'thinking', messageId: string, delta: string, now: number): void {
    if (this.open.get(messageId) === kind) return;
    const row = this.db.query<{ content: string; thinking: string | null; parts_json: string | null }, [string]>(
      "SELECT content, thinking, parts_json FROM messages WHERE id = ? AND delivery_state = 'streaming'",
    ).get(messageId);
    const parts = parseParts(row?.parts_json);
    if (!row || !parts) return;
    const next = kind === 'text'
      ? addTextPart(parts, row.content.length, delta, now)
      : addThinkingPart(parts, row.thinking?.length ?? 0, delta, now);
    if (next !== parts) writeParts(this.db, messageId, next);
    if (next.at(-1)?.kind === kind) this.open.set(messageId, kind);
  }

  put(messageId: string, part: MessagePart, now: number): void {
    this.open.delete(messageId);
    const parts = parseParts(
      this.db.query<{ parts_json: string | null }, [string]>('SELECT parts_json FROM messages WHERE id = ?').get(messageId)?.parts_json,
    );
    if (parts) writeParts(this.db, messageId, putPart(parts, part, now));
  }

  /** The reply something a session just started belongs to: the one being written, or else the last of the branch it is on. */
  private currentReply(sessionId: string): string | undefined {
    const leaf = activeLeaf(this.db, sessionId);
    if (!leaf) {
      return this.db.query<{ id: string }, [string]>(
        "SELECT id FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY delivery_state = 'streaming' DESC, created_at DESC, rowid DESC LIMIT 1",
      ).get(sessionId)?.id;
    }
    const seen = new Set<string>();
    for (let at: BranchRow | null = leaf; at && !seen.has(at.id); at = at.parent_id ? branchRow(this.db, sessionId, at.parent_id) : null) {
      if (at.role === 'assistant') return at.id;
      seen.add(at.id);
    }
    // The branch can start from messages that were stored before sessions had any.
    const [reply] = newestMessagesInDb(this.db, sessionId, ({ role }) => role === 'assistant');
    return reply?.id;
  }

  /** The reply that lists a workflow run, which can go on after it, or after its session went to another branch. */
  private replyWithRun(sessionId: string, runId: string): string | undefined {
    return this.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM messages WHERE session_id = ? AND role = 'assistant' AND INSTR(parts_json, ?) > 0",
    ).get(sessionId, `"runId":${JSON.stringify(runId)}`)?.id;
  }

  agentStarted(parentSessionId: string, agentSessionId: string, now: number): void {
    const messageId = this.currentReply(parentSessionId);
    if (!messageId) return;
    if (this.isWrittenElsewhere(parentSessionId)) this.late.set(agentSessionId, parentSessionId);
    else this.put(messageId, { kind: 'agent', sessionId: agentSessionId }, now);
  }

  /** To be called when a reply on another machine may have ended. Gives the replies that have such agents from now on. */
  placeLate(now: number): string[] {
    return [...this.late].flatMap(([agentSessionId, parentSessionId]) => {
      if (this.isWrittenElsewhere(parentSessionId)) return [];
      this.late.delete(agentSessionId);
      const messageId = this.currentReply(parentSessionId);
      if (!messageId) return [];
      this.put(messageId, { kind: 'agent', sessionId: agentSessionId }, now);
      return [messageId];
    });
  }

  private isWrittenElsewhere(sessionId: string): boolean {
    return this.isElsewhere(sessionId)
      && this.db.query('SELECT 1 FROM sessions WHERE id = ? AND active_turn_id IS NOT NULL').get(sessionId) !== null;
  }

  workflowUpdated(sessionId: string, run: WorkflowRunView, now: number): void {
    // Its next state comes into the reply once that has ended.
    const messageId = this.replyWithRun(sessionId, run.runId) ?? (this.isWrittenElsewhere(sessionId) ? undefined : this.currentReply(sessionId));
    if (messageId) this.put(messageId, { kind: 'workflow', run }, now);
  }

  /** The message to hold what `event` just started, when its session has no reply yet that could. */
  replyToHold(event: SessionEvent, now: number): MessageRecord | undefined {
    let sessionId: string | undefined;
    let part: MessagePart;
    if (event.type === 'session.created' && event.agent && !event.isAside) {
      sessionId = event.session.parentSessionId;
      part = { kind: 'agent', sessionId: event.session.id };
    } else if (event.type === 'workflow.updated') {
      sessionId = event.sessionId;
      part = { kind: 'workflow', run: event.run };
    } else {
      return undefined;
    }
    if (!sessionId || this.currentReply(sessionId)) return undefined;
    if (part.kind === 'workflow' && this.replyWithRun(sessionId, part.run.runId)) return undefined;
    // A workflow can go on after its session was deleted.
    if (!this.db.query('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)) return undefined;
    const parentId = newestMessageId(this.db, sessionId);
    return {
      id: randomUUID(),
      sessionId,
      ...(parentId ? { parentId } : {}),
      role: 'assistant',
      content: '',
      deliveryState: 'sent',
      tools: [],
      parts: [part],
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * The turn is about to get its last content; `undefined` when it failed. `unstored` is what it wrote after the content
   * stored so far. Gives the parts to store with it, if it has any.
   */
  settle(messageId: string, final: string | undefined, now: number, unstored = ''): string | null {
    this.open.delete(messageId);
    const row = this.db.query<{ content: string; parts_json: string | null }, [string]>(
      'SELECT content, parts_json FROM messages WHERE id = ?',
    ).get(messageId);
    const parts = parseParts(row?.parts_json);
    if (!row || !parts) return null;
    return JSON.stringify(settleParts(addTextPart(parts, row.content.length, unstored, now), row.content + unstored, final, now));
  }

  /** One that is there already only says something else from now on. */
  addNote(note: SessionNote): void {
    this.db.query(
      `INSERT INTO session_notes (session_id, id, after_message_id, tone, text, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, id) DO UPDATE SET tone = excluded.tone, text = excluded.text`,
    ).run(note.sessionId, note.id, note.afterMessageId ?? null, note.tone, note.text, note.createdAt);
    this.db.query(
      'DELETE FROM session_notes WHERE session_id = ? AND rowid NOT IN (SELECT rowid FROM session_notes WHERE session_id = ? ORDER BY rowid DESC LIMIT ?)',
    ).run(note.sessionId, note.sessionId, MAX_SESSION_NOTES);
  }
}

interface BranchRow {
  readonly id: string;
  readonly role: string;
  readonly parent_id: string | null;
}

const branchRow = (db: Database, sessionId: string, messageId: string): BranchRow | null =>
  db.query<BranchRow, [string, string]>('SELECT id, role, parent_id FROM messages WHERE session_id = ? AND id = ?').get(sessionId, messageId);

/** The last message of the branch a session is on; none when it has no branches. */
const activeLeaf = (db: Database, sessionId: string): BranchRow | null => db.query<BranchRow, [string]>(
  'SELECT m.id, m.role, m.parent_id FROM sessions s JOIN messages m ON m.id = s.active_leaf_id AND m.session_id = s.id WHERE s.id = ?',
).get(sessionId);

/** The newest message shown, which is what a note comes after. */
export function newestMessageId(db: Database, sessionId: string): string | undefined {
  return activeLeaf(db, sessionId)?.id ?? db.query<{ id: string }, [string, string]>(`
    SELECT id FROM messages WHERE session_id = ?1 AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?1 AND active_leaf_id = ?2)
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(sessionId, BEFORE_FIRST_MESSAGE)?.id;
}

/** Whether the branch a session is on goes through this message, or ends with it. False when it has no branches. */
export function leadsToLeaf(db: Database, sessionId: string, messageId: string): boolean {
  if (!branchRow(db, sessionId, messageId)) return false;
  return db.query<{ id: string }, [string, string]>(`
    WITH RECURSIVE above(id) AS (
      SELECT active_leaf_id FROM sessions WHERE id = ?1 AND active_leaf_id IS NOT NULL
      UNION SELECT m.parent_id FROM above JOIN messages m ON m.id = above.id AND m.session_id = ?1
      WHERE m.parent_id IS NOT NULL AND m.id <> ?2 AND m.created_at >= (SELECT created_at FROM messages WHERE id = ?2)
    ) SELECT id FROM above WHERE id = ?2
  `).get(sessionId, messageId) !== null;
}

export function deleteNotes(db: Database, sessionId: string): void {
  db.query('DELETE FROM session_notes WHERE session_id = ?').run(sessionId);
}

/** Drop the notes shown after messages that are gone. */
export function deleteOrphanNotes(db: Database, sessionId: string): void {
  db.query(
    'DELETE FROM session_notes WHERE session_id = ? AND after_message_id IS NOT NULL AND after_message_id NOT IN (SELECT id FROM messages WHERE session_id = ?)',
  ).run(sessionId, sessionId);
}
