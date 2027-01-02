import type { Database } from 'bun:sqlite';
import { basename, join } from 'node:path';
import { ASSISTANT_CHAT_ID, ProjectRecordSchema, SessionRecordSchema, titleFrom, type ProjectRecord, type SessionRecord } from '@goodvibes/contracts';
import { ensurePrivateDir } from '@goodvibes/sandbox';
import { rejoinLostBranches } from './orphaned-branches.ts';
import { BEFORE_FIRST_MESSAGE } from './session-tree-and-durable.ts';

/** What was done so that the messages that were saved from a damaged database can be seen again. */
export interface ChatsPutTogether {
  /** Projects that were gone from the list. */
  readonly projectsBack: number;
  /** Those of them of which the folder is not known. */
  readonly projectsWithoutFolder: number;
  /** Chats that were gone from the list. */
  readonly chatsBack: number;
  /** Those of them that are in the project used last, as nothing says where they belong. */
  readonly chatsInLastProject: number;
  /** Messages that came after a lost one, and now come after the message before it. */
  readonly messagesJoined: number;
}

/** From which lists something is lost, or may be. */
export interface LostFrom {
  readonly projects: boolean;
  readonly sessions: boolean;
  readonly messages: boolean;
}

const RECOVERED_FOLDER = 'recovered-projects';

export function putChatsTogether(db: Database, dataDir: string, lost: LostFrom): ChatsPutTogether {
  return db.transaction(() => {
    const projects = lost.projects ? bringProjectsBack(db, dataDir) : { back: 0, withoutFolder: 0 };
    const chats = lost.sessions ? bringChatsBack(db, dataDir) : { back: 0, inLastProject: 0, projectsMade: 0 };
    const messagesJoined = lost.messages ? joinAroundLostMessages(db) : 0;
    if (lost.sessions) rejoinLostBranches(db);
    return {
      projectsBack: projects.back + chats.projectsMade,
      projectsWithoutFolder: projects.withoutFolder + chats.projectsMade,
      chatsBack: chats.back,
      chatsInLastProject: chats.inLastProject,
      messagesJoined,
    };
  })();
}

function addProject(db: Database, { id, name, path, createdAt, updatedAt, assistant, offList }: ProjectRecord): void {
  db.query('INSERT INTO projects (id, name, path, created_at, updated_at, assistant, off_list) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, name, path, createdAt, updatedAt, assistant ? 1 : null, offList ? 1 : null);
}

/** One whose folder is not known. Its chats can be read there and moved to another project. Gives back its id. */
function addProjectWithoutFolder(db: Database, dataDir: string, id: string, at: number): string {
  const path = join(dataDir, RECOVERED_FOLDER, id);
  ensurePrivateDir(path);
  addProject(db, { id, name: 'Recovered project', path, createdAt: at, updatedAt: at });
  return id;
}

/** What the log still says about the projects, the newest of each. */
function projectsInLog(db: Database): ReadonlyMap<string, ProjectRecord> {
  const found = new Map<string, ProjectRecord>();
  for (const { project } of db.query<{ project: string | null }, []>(
    "SELECT json_extract(payload_json, '$.project') AS project FROM events WHERE type = 'project.upserted' ORDER BY seq",
  ).iterate()) {
    const parsed = project === null ? undefined : ProjectRecordSchema.safeParse(JSON.parse(project));
    if (parsed?.success) found.set(parsed.data.id, parsed.data);
  }
  return found;
}

function bringProjectsBack(db: Database, dataDir: string): { readonly back: number; readonly withoutFolder: number } {
  const log = projectsInLog(db);
  const withChats = db.query<{ id: string; at: number; assistant: number | null }, []>(
    'SELECT project_id AS id, MAX(updated_at) AS at, MAX(assistant) AS assistant FROM sessions GROUP BY project_id',
  ).all();
  const isThere = db.query<{ id: string }, [string]>('SELECT id FROM projects WHERE id = ?');
  const atPath = db.query<{ id: string }, [string]>('SELECT id FROM projects WHERE path = ?');
  const folderOf = db.query<{ path: string }, [string]>(`
    SELECT path FROM session_workspaces WHERE project_id = ?1
    UNION ALL SELECT c.repo_path FROM checkpoints c JOIN sessions s ON s.id = c.session_id
      WHERE c.repo_path IS NOT NULL AND s.project_id = ?1 AND s.worktree_path IS NULL
    LIMIT 1
  `);
  let back = 0;
  let withoutFolder = 0;
  for (const id of new Set([...log.keys(), ...withChats.map((project) => project.id)])) {
    if (isThere.get(id)) continue;
    const ofChats = withChats.find((project) => project.id === id);
    const logged = log.get(id);
    // The assistant's own is made again when GoodVibes starts.
    if (!logged && ofChats?.assistant) continue;
    const path = logged?.path ?? folderOf.get(id)?.path;
    const same = path === undefined ? undefined : atPath.get(path)?.id;
    if (same !== undefined) {
      db.query('UPDATE sessions SET project_id = ? WHERE project_id = ?').run(same, id);
      continue;
    }
    back += 1;
    const at = ofChats?.at ?? 0;
    if (logged) {
      addProject(db, logged);
    } else if (path !== undefined) {
      addProject(db, { id, name: basename(path) || path, path, createdAt: at, updatedAt: at });
    } else {
      withoutFolder += 1;
      addProjectWithoutFolder(db, dataDir, id, at);
    }
  }
  return { back, withoutFolder };
}

/** What the log still says about a chat. Nothing for one that was deleted. */
function chatInLog(db: Database, id: string): SessionRecord | 'deleted' | undefined {
  const newest = db.query<{ type: string; session: string | null }, [string]>(`
    SELECT type, json_extract(payload_json, '$.session') AS session FROM events
    WHERE session_id = ? AND type IN ('session.created', 'session.updated', 'session.deleted') ORDER BY seq DESC LIMIT 1
  `).get(id);
  if (newest?.type === 'session.deleted') return 'deleted';
  const parsed = newest?.session ? SessionRecordSchema.safeParse(JSON.parse(newest.session)) : undefined;
  return parsed?.success ? parsed.data : undefined;
}

/** The project of a chat of which only messages are left: the one it has checkpoints in, or whose files it worked with the most. */
function projectByItsMessages(db: Database, sessionId: string): string | undefined {
  const ofCheckpoint = db.query<{ id: string }, [string]>(
    'SELECT p.id FROM checkpoints c JOIN projects p ON p.id = c.project_id OR p.path = c.repo_path WHERE c.session_id = ? LIMIT 1',
  ).get(sessionId);
  return (ofCheckpoint ?? db.query<{ id: string }, [string]>(`
    SELECT p.id, COUNT(*) AS times FROM messages m JOIN projects p ON p.assistant IS NULL AND (
      instr(m.tools_json, p.path || '/') > 0 OR instr(m.tools_json, p.path || '"') > 0 OR instr(m.content, p.path || '/') > 0
    ) WHERE m.session_id = ? GROUP BY p.id ORDER BY times DESC, length(p.path) DESC LIMIT 1
  `).get(sessionId))?.id;
}

/** Makes an entry in the list of chats for the messages that have none. */
function bringChatsBack(db: Database, dataDir: string): { readonly back: number; readonly inLastProject: number; readonly projectsMade: number } {
  const without = db.query<{ id: string; begun: number; ended: number; driver: string | null; text: string | null }, []>(`
    SELECT session_id AS id, MIN(created_at) AS begun, MAX(updated_at) AS ended,
      (SELECT driver_id FROM messages d WHERE d.session_id = m.session_id AND driver_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1) AS driver,
      (SELECT content FROM messages t WHERE t.session_id = m.session_id AND role = 'user' ORDER BY created_at, rowid LIMIT 1) AS text
    FROM messages m WHERE session_id NOT IN (SELECT id FROM sessions) GROUP BY session_id
  `).all();
  const insert = db.query(`
    INSERT INTO sessions (id, project_id, parent_session_id, title, driver_id, model, options_json, worktree_path, branch_name, active_leaf_id,
      origin_node_id, lease_fencing_token, status, active_turn_id, last_usage_json, created_at, updated_at, pinned, archived, assistant, is_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
  `);
  const hasProject = db.query<{ id: string }, [string]>('SELECT id FROM projects WHERE id = ?');
  const hasBranches = db.query<{ id: string }, [string]>("SELECT id FROM messages WHERE session_id = ? AND (branch_id IS NOT NULL OR (role = 'user' AND parent_id IS NOT NULL)) LIMIT 1");
  const newest = db.query<{ id: string }, [string]>('SELECT id FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1');
  const usedLast = db.query<{ id: string }, []>('SELECT id FROM projects WHERE assistant IS NULL ORDER BY off_list IS NULL DESC, updated_at DESC LIMIT 1');
  let back = 0;
  let inLastProject = 0;
  let projectsMade = 0;
  for (const { id, begun, ended, driver, text } of without) {
    const logged = chatInLog(db, id);
    // The assistant's chat is made again when GoodVibes starts.
    if (logged === 'deleted' || (!logged && id === ASSISTANT_CHAT_ID)) continue;
    const known = logged && hasProject.get(logged.projectId) ? logged.projectId : projectByItsMessages(db, id);
    if (known === undefined) inLastProject += 1;
    const projectId = known ?? usedLast.get()?.id ?? addProjectWithoutFolder(db, dataDir, id, ended);
    if (projectId === id) projectsMade += 1;
    const leaf = hasBranches.get(id) ? newest.get(id)!.id : null;
    insert.run(
      id, projectId, logged?.parentSessionId ?? null, logged?.title ?? (titleFrom(text ?? '') || 'Recovered chat'), logged?.driverId ?? driver ?? 'native',
      logged?.model ?? null, logged?.options ? JSON.stringify(logged.options) : null, logged?.worktreePath ?? null, logged?.branchName ?? null, leaf,
      logged?.originNodeId ?? null, logged?.leaseFencingToken ?? null, logged?.status === 'closed' ? 'closed' : 'idle',
      logged?.lastUsage ? JSON.stringify(logged.lastUsage) : null, logged?.createdAt ?? begun, Math.max(logged?.updatedAt ?? 0, ended),
      logged?.pinned ? 1 : null, logged?.archived ? 1 : null, logged?.assistant ? 1 : null, logged?.agent ? 1 : null,
    );
    back += 1;
  }
  return { back, inLastProject, projectsMade };
}

interface PlacedRow {
  readonly id: string;
  readonly session_id: string;
  readonly parent_id: string;
  readonly branch_id: string | null;
  readonly created_at: number;
  readonly rid: number;
}

/** What comes after a lost message goes after the one before it, so that the chat shows both again. */
function joinAroundLostMessages(db: Database): number {
  const after = db.query<PlacedRow, []>(`
    SELECT id, session_id, parent_id, branch_id, created_at, rowid AS rid FROM messages m
    WHERE parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.id = m.parent_id) ORDER BY created_at, rowid
  `).all();
  // The one before the earliest of those that came after the same message. On another branch only when this one has none.
  const before = db.query<{ id: string }, [string, number, number, string | null]>(`
    SELECT id FROM messages WHERE session_id = ?1 AND (created_at, rowid) < (?2, ?3) ORDER BY branch_id IS ?4 DESC, created_at DESC, rowid DESC LIMIT 1
  `);
  const join = db.query<unknown, [string | null, string, string]>('UPDATE messages SET parent_id = ? WHERE session_id = ? AND parent_id = ?');
  const done = new Set<string>();
  for (const { session_id: sessionId, parent_id: lostId, branch_id: branchId, created_at: at, rid } of after) {
    const key = `${sessionId}\n${lostId}`;
    if (done.has(key)) continue;
    done.add(key);
    join.run(before.get(sessionId, at, rid, branchId)?.id ?? null, sessionId, lostId);
  }
  db.query(`
    UPDATE sessions SET active_leaf_id = (SELECT id FROM messages WHERE session_id = sessions.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
    WHERE active_leaf_id IS NOT NULL AND active_leaf_id <> ? AND NOT EXISTS (SELECT 1 FROM messages WHERE id = active_leaf_id)
  `).run(BEFORE_FIRST_MESSAGE);
  db.exec(`
    UPDATE session_notes SET after_message_id = (
      SELECT id FROM messages m WHERE m.session_id = session_notes.session_id AND m.created_at <= session_notes.created_at ORDER BY created_at DESC, rowid DESC LIMIT 1
    ) WHERE after_message_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = after_message_id)
  `);
  return after.length;
}
