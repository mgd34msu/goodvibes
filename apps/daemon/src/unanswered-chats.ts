/**
 * What chats still waited for when a version up to 4.4.0 ended for its update. It noted a message as soon as it came and
 * gave it to its session only afterwards, so one of the last moment may be in none. And that a reply had been sent it
 * noted only once the service had answered.
 */
import type { Database } from 'bun:sqlite';
import { firstChars, MOD_CHANNEL_WAITING_MESSAGES_DDL, shownMessage } from '@goodvibes/contracts';
import { importedHome } from '@goodvibes/kernel';
import { chatLine } from './channel-replies.ts';

/** That version worked on one message for less: at most 15 s each in a hook or a request to a service, and 18 s until it had ended. */
const LAST_MS = 60_000;

interface Noted {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly sessionId: string | null;
  readonly receivedAt: number;
}

interface InSession {
  readonly id: string;
  readonly content: string;
  readonly at: number;
}

interface EndedTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly at: number;
  /** What was to be said in the chat. */
  readonly text: string;
}

const CHAT_TABLES = ['mod_channel_messages', 'mod_channel_profiles', 'mod_channel_dedup', 'mod_channel_health'] as const;

const hasTable = (db: Database, name: string): boolean =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

/**
 * Runs in the update, before anything here begins. A home can go back to such a version and be updated again. So what it
 * finds depends on the data alone, and each row is numbered by its time: one that was done with is known by that.
 */
export function takeOverUnanswered(db: Database): void {
  // Another machine of a group may have answered.
  if (!CHAT_TABLES.every((name) => hasTable(db, name)) || isInGroup(db)) return;
  const { at } = db.query<{ at: number | null }, []>(`
    SELECT MAX(at) AS at FROM (
      SELECT ts AS at FROM (SELECT ts FROM events ORDER BY seq DESC LIMIT 1)
      UNION ALL SELECT MAX(received_at) FROM mod_channel_messages
      UNION ALL SELECT MAX(seen_at) FROM mod_channel_dedup
    )
  `).get()!;
  if (at === null) return;
  const home = importedHome(db);
  // Of a clone, up to the time it was made: that stays with the installation it was made of.
  const from = Math.max(at - LAST_MS, home?.isClone ? home.at + 1 : 0);
  const isFromBackup = (time: number): boolean => home !== undefined && time <= home.at;
  const { given, ended } = lastEvents(db, from);
  handOnMessages(db, from, given, isFromBackup);
  handOnReplies(db, ended, isFromBackup);
}

function isInGroup(db: Database): boolean {
  if (!hasTable(db, 'mod_cluster_authority') || !hasTable(db, 'mod_cluster_identity')) return false;
  const own = db.query<{ node_id: string }, []>('SELECT node_id FROM mod_cluster_identity').get()?.node_id;
  return db.query<{ id: string | null }, []>(`
    SELECT entry_json ->> '$.id' AS id FROM mod_cluster_authority
    WHERE entry_json ->> '$.kind' = 'member' AND entry_json ->> '$.revoked' IS NULL
  `).all().some(({ id }) => id?.split('@', 1)[0] !== own);
}

/** What sessions got from chats since then, also those that are deleted by now, and which turns ended. */
function lastEvents(db: Database, from: number): { readonly given: readonly InSession[]; readonly ended: readonly EndedTurn[] } {
  const given = new Map<string, InSession>();
  const ended: EndedTurn[] = [];
  const gives = (id: string, stored: string, at: number): void => {
    const content = shownMessage({ content: stored }).trim();
    if (/^\[(Inbound c|C)hannel /.test(content)) given.set(id, { id, content, at: Math.min(at, given.get(id)?.at ?? at) });
  };
  // One that is left before its end would keep the updates of the channels away from their tables until it is closed.
  using rows = db.prepare<{ type: string; at: number; json: string | null }, []>(`
    SELECT type, ts AS at, CASE WHEN type IN ('message.upserted', 'queue.enqueued', 'turn.completed', 'turn.failed') THEN payload_json END AS json
    FROM events ORDER BY seq DESC
  `);
  for (const { type, at, json } of rows.iterate()) {
    if (at < from) break;
    if (json === null) continue;
    const event = JSON.parse(json) as {
      readonly message?: { readonly id: string; readonly content: string };
      readonly item?: { readonly id: string; readonly content: string };
      readonly sessionId: string;
      readonly turnId: string;
      readonly content?: string;
      readonly error?: string;
    };
    const message = event.message ?? event.item;
    if (message) {
      gives(message.id, message.content, at);
    } else {
      const { sessionId, turnId, content = '', error = '' } = event;
      const reason = firstChars(error.trim(), 400);
      const text = type === 'turn.completed' ? content.trim()
        : reason ? `[GoodVibes] Turn failed: ${reason}` : '[GoodVibes] Turn failed before a reply could be generated.';
      if (text) ended.push({ sessionId, turnId, at, text });
    }
  }
  for (const { id, content, at } of db.query<InSession, [number]>(`
    SELECT m.id, m.content, m.created_at AS at FROM (SELECT DISTINCT session_id FROM channel_session_bindings) AS bound
    JOIN messages m ON m.session_id = bound.session_id AND m.created_at >= ?1 AND m.role <> 'assistant'
    UNION ALL SELECT id, content, created_at FROM queued_messages WHERE created_at >= ?1
  `).all(from)) gives(id, given.get(id)?.content ?? content, at); // One that waits may have been written anew since.
  return { given: [...given.values()].sort((a, b) => a.at - b.at), ended: ended.reverse() };
}

/** The messages that no session has got go to the channels, which bring them there at the start, in their order and once. */
function handOnMessages(db: Database, from: number, given: readonly InSession[], isFromBackup: (time: number) => boolean): void {
  // Of one that came in the very last moment only the note that it came is there. Its service still has it. A later
  // version, whose messages have longer ids, makes its notes afterwards.
  const last = db.query<{ key: string; at: number }, []>(
    'SELECT dedup_key AS key, seen_at AS at FROM mod_channel_dedup ORDER BY seen_at DESC, rowid DESC LIMIT 1',
  ).get();
  if (last && last.at >= from && !isFromBackup(last.at)) {
    db.query(`
      DELETE FROM mod_channel_dedup WHERE dedup_key = ?1 AND EXISTS (
        SELECT 1 FROM mod_channel_profiles p WHERE ?1 >= p.id || ':' AND ?1 < p.id || ';' AND NOT EXISTS (
          SELECT 1 FROM mod_channel_messages m
          WHERE m.channel_id = p.id AND (m.received_at >= seen_at OR (m.received_at >= ?2 AND length(m.id) <> 14))
        )
      )
    `).run(last.key, from);
  }
  const noted = db.query<Noted & { readonly projectId: string | null }, [number]>(`
    SELECT m.id, m.channel_id AS channelId, m.sender, m.content, m.session_id AS sessionId, m.received_at AS receivedAt, p.project_id AS projectId
    FROM mod_channel_messages m JOIN mod_channel_profiles p ON p.id = m.channel_id AND p.enabled = 1
    WHERE m.received_at >= ? AND length(m.id) = 14 ORDER BY m.received_at, m.rowid
  `).all(from);
  const channels = new Map<string, typeof noted>();
  for (const message of noted) channels.set(message.channelId, [...channels.get(message.channelId) ?? [], message]);
  const open = new Set([...channels].flatMap(([channelId, messages]) => {
    const got = given.filter(({ content }) => content.startsWith(`[Channel ${channelId} from `) || content.startsWith(`[Inbound channel "${channelId}" message from `));
    return inNoSession(messages, got);
  }));
  for (const at of turnedDownByHooks(db, from)) {
    const [message] = [...open].filter(({ sessionId, receivedAt }) => sessionId === null && receivedAt <= at);
    if (message) open.delete(message);
  }
  if (open.size === 0) return;
  db.exec(MOD_CHANNEL_WAITING_MESSAGES_DDL);
  const wait = db.query(`
    INSERT INTO mod_channel_waiting_messages (id, channel_id, message_json)
    VALUES (MAX(?, (SELECT COALESCE(MAX(id), 0) + 1 FROM mod_channel_waiting_messages)), ?, ?)
  `);
  for (const { projectId, sessionId, ...message } of noted.filter((each) => open.has(each))) {
    if (!(sessionId === null ? hasProject(db, projectId) : isBound(db, message.channelId, sessionId))) continue;
    wait.run(message.receivedAt, message.channelId, JSON.stringify({
      taken: { ...message, ...(sessionId === null ? {} : { sessionId }), ...(isFromReview(db, message) ? { fromReview: true } : {}) },
      ...(isFromBackup(message.receivedAt) ? { isFromBackup: true } : {}),
    }));
  }
}

/** Most stand in their session as they were noted. Up to 4.3.0 a session could also get one changed, or only a note about it. */
function inNoSession<T extends Noted>(messages: readonly T[], given: readonly InSession[]): readonly T[] {
  const left = [...given];
  const open = messages.filter(({ id, channelId, sender, content, receivedAt }) => {
    const line = shownMessage({ content: chatLine({ channelId, sender: sender.replace(/[\r\n]+/g, ' ').trim() || 'you' }, content) }).trim();
    // By its id when it was handed on in an update that was undone.
    const at = left.findIndex((each) => each.id === id || (each.at >= receivedAt && each.content === line));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  for (const { at } of left) {
    const [first] = open;
    if (first && first.receivedAt <= at) open.shift();
  }
  return open;
}

/** When a hook of the user's turned down a new session for a chat. One that was only cut off at the end decided nothing. */
function turnedDownByHooks(db: Database, from: number): readonly number[] {
  if (!hasTable(db, 'mod_hook_traces')) return [];
  return db.query<{ at: number }, [number]>(`
    SELECT created_at AS at FROM mod_hook_traces
    WHERE stage = 'pre-session' AND target = 'channel' AND decision IN ('deny', 'ask') AND created_at >= ?
      AND COALESCE(detail, '') NOT LIKE '%cancelled%' AND COALESCE(detail, '') NOT LIKE '%disposed%'
    ORDER BY created_at, rowid
  `).all(from).map(({ at }) => at);
}

/** Whether there was a project a new session for the chat could belong to. */
function hasProject(db: Database, projectId: string | null): boolean {
  const wanted = projectId?.trim();
  if (wanted) return db.query('SELECT 1 FROM projects WHERE id = ?').get(wanted) !== null;
  const { projects, sessions } = db.query<{ projects: number; sessions: number }, []>(
    'SELECT (SELECT COUNT(*) FROM projects) AS projects, EXISTS (SELECT 1 FROM sessions) AS sessions',
  ).get()!;
  return projects === 1 || (projects > 1 && sessions === 1);
}

/** The session a message names has to be one its channel writes to. */
function isBound(db: Database, channelId: string, sessionId: string): boolean {
  return db.query(`
    SELECT 1 FROM channel_session_bindings bound JOIN sessions ON sessions.id = bound.session_id AND sessions.status <> 'closed'
    WHERE bound.channel_id = ? AND bound.session_id = ?
  `).get(channelId, sessionId) !== null;
}

/** Written by an account that is not added, and let through from the review by the user. */
function isFromReview(db: Database, { channelId, sender, content, receivedAt }: Pick<Noted, 'channelId' | 'sender' | 'content' | 'receivedAt'>): boolean {
  return hasTable(db, 'mod_channel_delegated_reviews') && db.query(`
    SELECT 1 FROM mod_channel_delegated_reviews
    WHERE state = 'approved' AND channel_id = ? AND sender = ? AND content = ? AND resolved_at <= ? AND resolved_at > ?
  `).get(channelId, sender, content, receivedAt, receivedAt - LAST_MS) !== null;
}

/**
 * The replies that may not have been sent wait for the chat to say whether it has them. A later version keeps its own
 * ones until they have arrived: the messages those are to begin with the letters that only it gives them.
 */
function handOnReplies(db: Database, ended: readonly EndedTurn[], isFromBackup: (time: number) => boolean): void {
  const askedIn = db.query<{ channelId: string; content: string; notedAt: number | null }, [string, string]>(`
    SELECT p.id AS channelId, m.content, h.updated_at AS notedAt
    FROM messages m
    JOIN channel_session_bindings bound ON bound.session_id = m.session_id
    JOIN mod_channel_profiles p ON p.id = bound.channel_id AND substr(m.content, 1, length(p.id) + 15) = '[Channel ' || p.id || ' from '
    LEFT JOIN mod_channel_health h ON h.channel_id = p.id
    WHERE m.session_id = ? AND m.turn_id = ? AND m.role = 'user' AND m.id NOT LIKE 'chm\\_%' ESCAPE '\\' LIMIT 1
  `);
  const store = db.query(`
    INSERT INTO daemon_channel_texts (id, channel_id, sender, session_id, turn_id, text, tried_at, from_backup, earlier_noted)
    VALUES (MAX(?6, (SELECT COALESCE(MAX(id), 0) + 1 FROM daemon_channel_texts)), ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
  `);
  for (const { sessionId, turnId, at, text } of ended) {
    const asked = askedIn.get(sessionId, turnId);
    if (!asked) continue;
    // Something has gone out there since, or was refused.
    const isNoted = (asked.notedAt ?? 0) >= at;
    if (isFromBackup(at) && isNoted) continue;
    const sender = asked.content.slice(asked.channelId.length + 15).split(']: ', 1)[0] ?? '';
    store.run(asked.channelId, sender, sessionId, turnId, text, at, Number(isFromBackup(at)), Number(isNoted));
  }
}
