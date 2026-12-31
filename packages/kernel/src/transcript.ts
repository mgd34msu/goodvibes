import type { Database } from 'bun:sqlite';
import {
  addCosts,
  modelFailureNoteId,
  partsOf,
  startedSessions,
  startingCalls,
  type AgentRunRecord,
  type MessageRecord,
  type SessionDetailSnapshot,
  type SessionNote,
} from '@goodvibes/contracts';
import { rowToMessageWithTree, type RawMessageRowWithTree, type SessionPart } from './session-tree-and-durable.ts';

/** Reads back what a session looked like: the agents and workflow steps its replies started, and the text shown between messages. */

function all<TRow>(db: Database, sql: string, ...params: string[]): TRow[] {
  const stmt = db.prepare<TRow, string[]>(sql);
  try {
    return stmt.all(...params);
  } finally {
    stmt.finalize();
  }
}

const readNotes = (db: Database, where: string, ...params: string[]): SessionNote[] =>
  all<{ session_id: string; id: string; after_message_id: string | null; tone: string; text: string; created_at: number }>(
    db, `SELECT session_id, id, after_message_id, tone, text, created_at FROM session_notes WHERE ${where} ORDER BY rowid`, ...params,
  ).map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    ...(r.after_message_id ? { afterMessageId: r.after_message_id } : {}),
    tone: r.tone === 'error' ? 'error' : 'plain',
    text: r.text,
    createdAt: r.created_at,
  }));

export const listNotes = (db: Database, sessionId: string): SessionNote[] => readNotes(db, 'session_id = ?', sessionId);

/** What chats say about a failure of the decision model that was not over yet. The ids alone are read of all others. */
export const listFailureNotes = (db: Database): SessionNote[] => readNotes(
  db,
  `rowid IN (SELECT rowid FROM session_notes WHERE id GLOB '${modelFailureNoteId('*')}') AND tone = 'error'`,
);

/** Give replies from before their order was kept the best order there is. */
function withParts(db: Database, sessionId: string, messages: readonly MessageRecord[]): MessageRecord[] {
  if (messages.every((m) => m.role !== 'assistant' || m.parts)) return [...messages];
  const agents = all<{ id: string; created_at: number }>(
    db, 'SELECT id, created_at FROM sessions WHERE parent_session_id = ? ORDER BY created_at', sessionId,
  );
  return messages.map((m) => (m.role !== 'assistant' || m.parts ? m : {
    ...m,
    parts: [...partsOf(m, agents
      .filter((a) => a.created_at >= m.createdAt && a.created_at <= m.updatedAt)
      .map((a) => ({ sessionId: a.id, createdAt: a.created_at })))],
  }));
}

const MAX_AGENT_DEPTH = 8;
const MAX_TASK_CHARS = 400;

const RUN_STATUS: Readonly<Record<string, AgentRunRecord['status']>> = {
  sent: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};

/** An agent with no reply is about to start, here or on another machine, or never did. */
function statusWithoutReply(db: Database, sessionId: string): AgentRunRecord['status'] {
  const [found] = all<{ busy: number; failed: number }>(db, `
    SELECT
      status IN ('running', 'waiting_approval', 'suspended')
        OR EXISTS (SELECT 1 FROM queued_messages WHERE session_id = sessions.id)
        OR EXISTS (SELECT 1 FROM fleet_nodes WHERE session_id = sessions.id AND status IN ('running', 'waiting')) AS busy,
      EXISTS (SELECT 1 FROM fleet_nodes WHERE session_id = sessions.id AND status = 'error') AS failed
    FROM sessions WHERE id = ?`, sessionId);
  if (found?.busy) return 'running';
  return found?.failed ? 'failed' : 'cancelled';
}

const cutShort: ReadonlySet<string> = new Set(['cancelled', 'failed']);

/**
 * An agent's part in this is its first reply, which goes on in a further message below each that was written into it. Where
 * it was cut off or has failed, the one that goes on with it belongs to it too. Anything else was asked of the agent directly.
 */
function workRows(db: Database, sessionId: string): RawMessageRowWithTree[] {
  const rows = all<RawMessageRowWithTree>(db, `
    WITH first AS (SELECT id, turn_id FROM messages WHERE session_id = ?1 AND role = 'assistant' ORDER BY created_at, rowid LIMIT 1)
    SELECT * FROM messages
    WHERE session_id = ?1 AND role = 'assistant' AND (id = (SELECT id FROM first) OR turn_id = (SELECT turn_id FROM first))
    ORDER BY created_at, rowid`, sessionId);
  for (let last = rows.at(-1); last?.turn_id && cutShort.has(last.delivery_state);) {
    const more = all<RawMessageRowWithTree>(db, `
      WITH asked AS (
        SELECT turn_id, happened_json FROM messages
        WHERE session_id = ?1 AND role = 'user' AND turn_id <> ?3 AND (created_at, rowid) > (SELECT created_at, rowid FROM messages WHERE id = ?2)
        ORDER BY created_at, rowid LIMIT 1
      )
      SELECT * FROM messages
      WHERE session_id = ?1 AND role = 'assistant' AND turn_id = (SELECT turn_id FROM asked WHERE json_extract(happened_json, '$.goesOn') = 1)
      ORDER BY created_at, rowid`, sessionId, last.id, last.turn_id);
    rows.push(...more);
    last = more.at(-1);
  }
  return rows;
}

/** Reads an agent and those it started in turn into `runs`, each with its work when that is wanted or it did not end well. */
function runReader(db: Database, runs: Map<string, AgentRunRecord>): (sessionId: string, wanted: boolean, depth?: number) => AgentRunRecord | undefined {
  const read = (sessionId: string, wanted: boolean, depth = 0): AgentRunRecord | undefined => {
    const known = runs.get(sessionId);
    if (known || depth > MAX_AGENT_DEPTH) return known;
    const [session] = all<{ title: string; created_at: number; updated_at: number }>(
      db, 'SELECT title, created_at, updated_at FROM sessions WHERE id = ?', sessionId,
    );
    if (!session) return undefined;
    const [asked] = all<{ content: string }>(
      db, `SELECT SUBSTR(content, 1, ${MAX_TASK_CHARS}) AS content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at, rowid LIMIT 1`, sessionId,
    );
    const work = withParts(db, sessionId, workRows(db, sessionId).map(rowToMessageWithTree));
    const last = work.at(-1);
    const status = last ? RUN_STATUS[last.deliveryState] ?? 'running' : statusWithoutReply(db, sessionId);
    const shown = wanted || status !== 'completed';
    const own: AgentRunRecord = { sessionId, title: session.title, status, tools: 0, startedAt: session.created_at };
    runs.set(sessionId, own);
    const nested = work.flatMap(startedSessions).flatMap((id) => read(id, shown, depth + 1) ?? []);
    const run: AgentRunRecord = {
      ...own,
      ...(status === 'cancelled' && last?.isCutOff ? { isCutOff: true } : {}),
      ...(asked ? { task: asked.content } : {}),
      tools: [...work.map((message) => (message.tools?.length ?? 0) - startingCalls(message).size), ...nested.map(({ tools }) => tools)].reduce((sum, n) => sum + n, 0),
      ...addCosts(...work.flatMap(({ usage }) => usage ?? []), ...nested),
      ...(status !== 'running' ? { finishedAt: last?.updatedAt ?? session.updated_at } : {}),
      ...(last && shown ? { messages: work } : {}),
    };
    runs.set(sessionId, run);
    return run;
  };
  return read;
}

/**
 * The agents and workflow steps these messages started, and those they started in turn. Each comes
 * with its work when `withWork` asks for it or it did not end well, since those are shown open.
 */
function listAgentRuns(
  db: Database,
  messages: readonly MessageRecord[],
  withWork: (sessionId: string, message: MessageRecord) => boolean,
): AgentRunRecord[] {
  const runs = new Map<string, AgentRunRecord>();
  const read = runReader(db, runs);
  for (const message of messages) {
    for (const id of startedSessions(message)) read(id, withWork(id, message));
  }
  return [...runs.values()];
}

/** An agent as its own session tells of it, with its work, and after it those it started in turn. */
export function readAgentRun(db: Database, sessionId: string): AgentRunRecord[] {
  const runs = new Map<string, AgentRunRecord>();
  runReader(db, runs)(sessionId, true);
  return [...runs.values()];
}

/** Complete a session's detail with what its replies started and what was shown between them. */
export function withTranscript(db: Database, detail: SessionDetailSnapshot, part?: SessionPart): SessionDetailSnapshot {
  const sessionId = detail.session.id;
  const messages = withParts(db, sessionId, detail.messages);
  const newest = part?.before === undefined ? messages.findLast((m) => m.role === 'assistant') : undefined;
  const agents = listAgentRuns(db, messages, (_id, message) => message === newest);
  const ids = new Set(messages.map((m) => m.id));
  const notes = listNotes(db, sessionId)
    .filter((n) => !part || (n.afterMessageId ? ids.has(n.afterMessageId) : detail.olderMessages === undefined));
  return {
    ...detail,
    messages,
    ...(agents.length > 0 ? { agents } : {}),
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/** Agents a session's replies started, by their ids, with their work. */
export function readAgentRuns(db: Database, sessionId: string, messages: readonly MessageRecord[], agentIds: readonly string[]): AgentRunRecord[] {
  const wanted = new Set(agentIds);
  return listAgentRuns(db, withParts(db, sessionId, messages), (id) => wanted.has(id)).filter((r) => r.messages);
}
