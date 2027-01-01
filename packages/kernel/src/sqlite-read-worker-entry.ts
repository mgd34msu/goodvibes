import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { closeSync, fsyncSync, openSync } from 'node:fs';
import {
  agentRows,
  AUTONOMY_LEVELS,
  foldedSearchTerms,
  foldSearchText,
  holdsEveryTerm,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type FleetNodeRecord,
  type PermissionMode,
  type QueuedMessageRecord,
  type SessionDetailSnapshot,
  type SessionRecord,
  type SessionWorkspaceRoot,
  type TurnUsage,
} from '@goodvibes/contracts';
import { doAtOnce, UNINDEXED_ROWS } from '@goodvibes/sandbox';
import { readApprovalExtra } from './approval-extra-fields.ts';
import { findChats, foundTexts } from './chat-search.ts';
import { ownLevelsOf, SELECT_SESSIONS } from './session-level-overrides.ts';
import { rowToProject, SELECT_ALL_PROJECTS, type ProjectRow } from './project-rows.ts';
import {
  CHECKPOINTS_OF_CHAT_SQL,
  listAllSessionWorkspacesBySessionInDb,
  listSessionWorkspacesInDb,
  readMessagesInDb,
  rowToCheckpointWithGroup,
  rowToMessageWithTree,
  type RawCheckpointRowWithGroup,
  type RawMessageRowWithTree,
  type SessionPart,
} from './session-tree-and-durable.ts';
import { withTranscript } from './transcript.ts';
import { tornTexts } from './split-surrogate-repair.ts';
import { archiveLines, readCurrentSeqFromDb } from './event-retention.ts';
import { readEventsSince } from './events-since.ts';
import {
  buildFts5MatchQuery,
  sessionsWithTitle,
  isFts5StructuralCorruptionError,
  quickCheck,
  type ReadWorkerRequest,
  type ReadWorkerResponse,
  type SearchSessionsAndMessagesResult,
  type WorkerShellSnapshotData,
} from './sqlite-read-worker.ts';
import { paramsOf, rowsAsText, rowsHolding } from './background-table-reads.ts';
import { wordsOf } from './word-index.ts';

const MAX_CHECKPOINT_TIMES = 5;

/**
 * The first commit into an emptied log waits until the disk has its beginning. It is made here, where nobody waits for it, and
 * writes a number that stays the same.
 */
function beginLogAnew(db: Database): void {
  db.exec('PRAGMA busy_timeout = 1000;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.transaction(() => {
    const { user_version: number } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!;
    db.exec(`PRAGMA user_version = ${number};`);
  }).immediate();
}

function queryAllFinalize<Row>(
  db: Database,
  sql: string,
  params: readonly SQLQueryBindings[] = [],
): Row[] {
  const stmt = db.query<Row, SQLQueryBindings[]>(sql);
  try {
    return stmt.all(...params);
  } finally {
    stmt.finalize();
  }
}

function queryGetFinalize<Row>(
  db: Database,
  sql: string,
  params: readonly SQLQueryBindings[] = [],
): Row | null {
  const stmt = db.query<Row, SQLQueryBindings[]>(sql);
  try {
    return stmt.get(...params);
  } finally {
    stmt.finalize();
  }
}

/** The first look at the words of an index makes the table for them, and that only while the connection may do more than read. */
function makeWordsTable(db: Database, index: string): void {
  db.exec('PRAGMA query_only = OFF;');
  try {
    wordsOf(db, index)('');
  } finally {
    db.exec('PRAGMA query_only = ON;');
  }
}

function withReadSnapshot<T>(db: Database, fn: () => T): T {
  db.exec('BEGIN DEFERRED;');
  try {
    return fn();
  } finally {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore if transaction already ended
    }
  }
}

interface RawSessionRow {
  id: string;
  project_id: string;
  parent_session_id: string | null;
  title: string;
  driver_id: string;
  model: string | null;
  options_json?: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  active_leaf_id?: string | null;
  origin_node_id?: string | null;
  lease_fencing_token?: number | null;
  status: string;
  active_turn_id: string | null;
  last_usage_json: string | null;
  created_at: number;
  updated_at: number;
  pinned: number | null;
  archived: number | null;
  assistant: number | null;
  is_agent: number | null;
  overrides_json: string | null;
}

interface RawSearchMsgRow extends RawMessageRowWithTree {
  session_title: string;
}

function rowToSession(
  r: RawSessionRow,
  workspaceRoots?: readonly SessionWorkspaceRoot[] | undefined,
): SessionRecord {
  let lastUsage: TurnUsage | undefined;
  if (r.last_usage_json) {
    try {
      lastUsage = JSON.parse(r.last_usage_json) as TurnUsage;
    } catch {
      // ignore malformed usage JSON
    }
  }
  return {
    id: r.id,
    projectId: r.project_id,
    ...(r.parent_session_id ? { parentSessionId: r.parent_session_id } : {}),
    title: r.title,
    ...(r.assistant ? { assistant: true } : {}),
    ...(r.is_agent === 1 ? { agent: true } : {}),
    ...(r.pinned ? { pinned: true } : {}),
    ...(r.archived ? { archived: true } : {}),
    driverId: r.driver_id as DriverId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.options_json ? { options: JSON.parse(r.options_json) as SessionRecord['options'] } : {}),
    ...ownLevelsOf(r.overrides_json),
    ...(r.worktree_path ? { worktreePath: r.worktree_path } : {}),
    ...(r.branch_name ? { branchName: r.branch_name } : {}),
    ...(workspaceRoots && workspaceRoots.length > 0 ? { workspaceRoots: [...workspaceRoots] } : {}),
    ...(r.active_leaf_id ? { activeLeafId: r.active_leaf_id } : {}),
    ...(r.origin_node_id ? { originNodeId: r.origin_node_id } : {}),
    ...(r.lease_fencing_token !== null && r.lease_fencing_token !== undefined ? { leaseFencingToken: r.lease_fencing_token } : {}),
    status: r.status as SessionRecord['status'],
    activeTurnId: r.active_turn_id,
    ...(lastUsage ? { lastUsage } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function getSetting<T>(db: Database, key: string, fallback: T): T {
  const row = queryGetFinalize<{ value_json: string }>(
    db,
    'SELECT value_json FROM settings WHERE key = ?',
    [key],
  );
  return row ? (JSON.parse(row.value_json) as T) : fallback;
}

function listSessions(db: Database): SessionRecord[] {
  const wsBySession = listAllSessionWorkspacesBySessionInDb(db);
  return queryAllFinalize<RawSessionRow>(
    db,
    `${SELECT_SESSIONS} ORDER BY updated_at DESC, created_at DESC, id`,
  ).map((r) => rowToSession(r, wsBySession.get(r.id)));
}

function executeSearch(
  db: Database,
  query: string,
  limit: number,
  fts5Enabled: boolean,
): { readonly result: SearchSessionsAndMessagesResult; readonly ftsCorrupt: boolean } {
  return withReadSnapshot(db, () => {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();
    if (!needle) {
      return { result: { sessions: listSessions(db).slice(0, clamped), messages: [] }, ftsCorrupt: false };
    }

    const titles = queryAllFinalize<{ id: string; title: string }>(db, 'SELECT id, title FROM sessions ORDER BY updated_at DESC');
    const sessionRows = sessionsWithTitle(titles, trimmed, clamped)
      .flatMap((id) => queryAllFinalize<RawSessionRow>(db, `${SELECT_SESSIONS} WHERE id = ?`, [id]));
    const sessions = sessionRows.map((r) => {
      const roots = listSessionWorkspacesInDb(db, r.id);
      return rowToSession(r, roots.length > 0 ? roots : undefined);
    });

    const runFallbackScan = (): RawSearchMsgRow[] => queryAllFinalize<RawSearchMsgRow>(
      db,
      `SELECT m.*, s.title AS session_title
       FROM messages m
       JOIN sessions s ON s.id = m.session_id
       WHERE INSTR(LOWER(m.content), ?) > 0
       ORDER BY m.created_at DESC
       LIMIT ?`,
      [needle, clamped],
    );

    let ftsCorrupt = false;
    let msgRows: RawSearchMsgRow[] = [];
    const ftsQuery = fts5Enabled ? buildFts5MatchQuery(trimmed, wordsOf(db, 'messages_fts')) : null;

    if (ftsQuery !== null) {
      try {
        msgRows = queryAllFinalize<RawSearchMsgRow>(
          db,
          `SELECT m.*, s.title AS session_title
           FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid AND m.id = messages_fts.message_id
           JOIN sessions s ON s.id = m.session_id
           WHERE messages_fts MATCH ?
           ORDER BY bm25(messages_fts) ASC, m.created_at DESC
           LIMIT ?`,
          [ftsQuery, clamped],
        );
        const tokens = foldedSearchTerms(trimmed).filter((tok) => /[\p{L}\p{N}]/u.test(tok));
        const unindexed = msgRows.length < clamped ? queryAllFinalize<{ row: number }>(db, UNINDEXED_ROWS) : [];
        for (const { row } of unindexed) {
          if (msgRows.length >= clamped) break;
          const message = queryGetFinalize<RawSearchMsgRow>(
            db,
            'SELECT m.*, s.title AS session_title FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.rowid = ?',
            [row],
          );
          if (message && holdsEveryTerm(foldSearchText(message.content), tokens)) msgRows.push(message);
        }
      } catch (err) {
        if (isFts5StructuralCorruptionError(err)) {
          ftsCorrupt = true;
        }
        msgRows = runFallbackScan();
      }
    } else {
      msgRows = runFallbackScan();
    }

    const messages = msgRows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      message: rowToMessageWithTree(r),
    }));

    return { result: { sessions, messages }, ftsCorrupt };
  });
}

function executeShellSnapshot(db: Database): WorkerShellSnapshotData {
  return withReadSnapshot(db, () => {
    const cursor = readCurrentSeqFromDb(db);
    const permissionMode = getSetting<PermissionMode>(db, 'permissions.mode', 'jev-decides');
    const storedAutonomy = getSetting<string | null>(db, 'autonomy.level', null);
    const autonomyLevel: AutonomyLevel =
      storedAutonomy && (AUTONOMY_LEVELS as readonly string[]).includes(storedAutonomy)
        ? (storedAutonomy as AutonomyLevel)
        : permissionModeToAutonomyLevel(permissionMode);
    const reasoningEffort = ReasoningEffortSchema.safeParse(getSetting<unknown>(db, 'model.reasoningEffort', undefined)).data;
    const defaultDriver = getSetting<DriverId>(db, 'drivers.default', 'native');
    const providerDrivers = getSetting<Record<string, DriverId>>(db, 'drivers.providers', {});

    const projects = queryAllFinalize<ProjectRow>(db, SELECT_ALL_PROJECTS).map(rowToProject);

    const sessions = listSessions(db);

    const approvals: ApprovalRecord[] = queryAllFinalize<{
      id: string;
      session_id: string;
      turn_id: string;
      call_id: string;
      tool_name: string;
      risk_class: string;
      summary: string;
      detail: string | null;
      status: string;
      decision_reason: string | null;
      created_at: number;
      resolved_at: number | null;
      extra_json: string | null;
    }>(db, "SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at, rowid").map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id,
      toolName: r.tool_name,
      riskClass: r.risk_class as ApprovalRecord['riskClass'],
      summary: r.summary,
      ...(r.detail ? { detail: r.detail } : {}),
      ...readApprovalExtra(r.extra_json),
      status: r.status as ApprovalRecord['status'],
      ...(r.decision_reason ? { decisionReason: r.decision_reason } : {}),
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    }));

    const fleet: FleetNodeRecord[] = queryAllFinalize<{
      id: string;
      parent_id: string | null;
      session_id: string | null;
      kind: string;
      driver_id: string | null;
      label: string;
      status: string;
      is_background_service: number;
      host_node_id?: string | null;
      remote_session_id?: string | null;
      fencing_token?: number | null;
      updated_at: number;
    }>(db, 'SELECT * FROM fleet_nodes ORDER BY updated_at DESC').map((r) => ({
      id: r.id,
      ...(r.parent_id ? { parentId: r.parent_id } : {}),
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      kind: r.kind as FleetNodeRecord['kind'],
      ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
      label: r.label,
      status: r.status as FleetNodeRecord['status'],
      isBackgroundService: r.is_background_service === 1,
      ...(r.host_node_id ? { hostNodeId: r.host_node_id } : {}),
      ...(r.remote_session_id ? { remoteSessionId: r.remote_session_id } : {}),
      ...(r.fencing_token !== null && r.fencing_token !== undefined ? { fencingToken: r.fencing_token } : {}),
      updatedAt: r.updated_at,
    }));

    return {
      cursor,
      permissionMode,
      autonomyLevel,
      reasoningEffort,
      defaultDriver,
      providerDrivers,
      projects,
      sessions,
      approvals,
      fleet: [...agentRows(fleet)],
    };
  });
}

function executeSessionDetail(
  db: Database,
  sessionId: string,
  part: SessionPart | undefined,
): SessionDetailSnapshot | undefined {
  return withReadSnapshot(db, () => {
    const sessionRow = queryGetFinalize<RawSessionRow>(
      db,
      `${SELECT_SESSIONS} WHERE id = ?`,
      [sessionId],
    );
    if (!sessionRow) return undefined;

    const roots = listSessionWorkspacesInDb(db, sessionId);
    const session = rowToSession(sessionRow, roots.length > 0 ? roots : undefined);
    const cursor = readCurrentSeqFromDb(db);
    const read = readMessagesInDb(db, sessionId, part);
    if (part?.before !== undefined) return withTranscript(db, { cursor, session, ...read, queued: [], checkpoints: [] }, part);

    const queued: QueuedMessageRecord[] = queryAllFinalize<{
      id: string;
      session_id: string;
      content: string;
      attachments_json: string | null;
      own_turn_json: string | null;
      happened_json: string | null;
      begins_branch_json: string | null;
      position: number;
      created_at: number;
    }>(
      db,
      'SELECT id, session_id, content, attachments_json, own_turn_json, happened_json, begins_branch_json, position, created_at FROM queued_messages WHERE session_id = ? ORDER BY position ASC, created_at ASC',
      [sessionId],
    ).map((r) => {
      let attachments: AttachmentRecord[] | undefined;
      if (r.attachments_json) {
        try {
          const parsed = JSON.parse(r.attachments_json) as unknown;
          if (Array.isArray(parsed) && parsed.length > 0) {
            attachments = parsed as AttachmentRecord[];
          }
        } catch {
          // ignore malformed JSON
        }
      }
      return {
        id: r.id,
        sessionId: r.session_id,
        content: r.content,
        ...(attachments ? { attachments } : {}),
        ...(r.own_turn_json ? { ownTurn: JSON.parse(r.own_turn_json) as QueuedMessageRecord['ownTurn'] } : {}),
        ...(r.happened_json ? { happened: JSON.parse(r.happened_json) as QueuedMessageRecord['happened'] } : {}),
        ...(r.begins_branch_json ? { beginsBranch: JSON.parse(r.begins_branch_json) as QueuedMessageRecord['beginsBranch'] } : {}),
        position: r.position,
        createdAt: r.created_at,
      };
    });

    const checkpoints: CheckpointRecord[] = queryAllFinalize<RawCheckpointRowWithGroup>(
      db,
      CHECKPOINTS_OF_CHAT_SQL,
      [sessionId],
    ).map(rowToCheckpointWithGroup);

    return withTranscript(db, { cursor, session, ...read, queued, checkpoints }, part);
  });
}

// Worker thread runtime bridge
const rawPostMessage: unknown = Reflect.get(globalThis, 'postMessage');
const workerPostMessage = typeof rawPostMessage === 'function'
  ? (rawPostMessage as (msg: ReadWorkerResponse) => void).bind(globalThis)
  : undefined;
const isWorkerRuntime = typeof Bun !== 'undefined' && !Bun.isMainThread && workerPostMessage !== undefined;

if (isWorkerRuntime) {
  let activeDb: Database | null = null;
  let activePath: string | null = null;

  const ensureDb = (dbPath: string): Database => {
    if (activeDb !== null && activePath === dbPath) {
      return activeDb;
    }
    if (activeDb !== null) {
      try {
        activeDb.close();
      } catch {
        // ignore close error
      }
      activeDb = null;
      activePath = null;
    }
    const db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    try {
      makeWordsTable(db, 'messages_fts');
    } catch {
      // There is no index
    }
    activeDb = db;
    activePath = dbPath;
    return db;
  };

  Reflect.set(globalThis, 'onmessage', (ev: MessageEvent): void => {
    const req = ev.data as ReadWorkerRequest | undefined;
    if (!req || typeof req !== 'object') return;

    if (req.kind === 'init') {
      try {
        ensureDb(req.dbPath);
      } catch {
        // Will retry or report on first actual query
      }
      return;
    }

    if (req.kind === 'close') {
      if (activeDb !== null) {
        try {
          activeDb.close();
        } catch {
          // ignore close error
        }
        activeDb = null;
        activePath = null;
      }
      workerPostMessage({ kind: 'closed' });
      return;
    }

    try {
      if (req.kind === 'syncLog') {
        // SQLite has its locks on the two other files, so closing this one drops none (see `isGoodVibesDatabaseFile`).
        const log = openSync(`${req.dbPath}-wal`, 'r+');
        try {
          fsyncSync(log);
        } finally {
          closeSync(log);
        }
        workerPostMessage({ kind: 'syncLog', id: req.id, ok: true });
        return;
      }
      if (req.kind === 'checkpoint') {
        const writable = new Database(req.dbPath, { readwrite: true });
        try {
          writable.exec('PRAGMA checkpoint_fullfsync = ON;');
          // SQLite begins its log anew only when nothing was added to it meanwhile. The next time there is little left to move.
          const move = writable.query<{ checkpointed: number }, []>('PRAGMA wal_checkpoint(PASSIVE)');
          let moved: number | undefined;
          for (let times = 0; times < MAX_CHECKPOINT_TIMES; times += 1) {
            const inAll = move.get()?.checkpointed;
            if (inAll === moved) break;
            moved = inAll;
          }
          beginLogAnew(writable);
        } finally {
          writable.close();
        }
        workerPostMessage({ kind: 'checkpoint', id: req.id, ok: true });
        return;
      }
      if (req.kind === 'quickCheck') {
        // On a connection of its own: one that has read the index of words before checks that with what it still knows of it
        // from then, and takes everything written since for damage.
        const unread = new Database(req.dbPath, { readonly: true });
        try {
          unread.exec('PRAGMA busy_timeout = 5000;');
          workerPostMessage({ kind: 'quickCheck', id: req.id, ok: true, result: quickCheck(unread) });
        } finally {
          unread.close();
        }
        return;
      }
      const db = ensureDb(req.dbPath);
      switch (req.kind) {
        case 'search': {
          const { result, ftsCorrupt } = executeSearch(
            db,
            req.query,
            req.limit,
            req.fts5Enabled,
          );
          workerPostMessage({
            kind: 'search',
            id: req.id,
            ok: true,
            result,
            ...(ftsCorrupt ? { ftsCorrupt: true } : {}),
          });
          break;
        }
        case 'searchChats':
        case 'foundTexts': {
          let ftsCorrupt = false;
          const onBroken = (): void => { ftsCorrupt = true; };
          const all = <Row>(sql: string, params: readonly SQLQueryBindings[]): Row[] => queryAllFinalize<Row>(db, sql, params);
          const words = req.fts5Enabled ? wordsOf(db, 'messages_fts') : undefined;
          workerPostMessage(withReadSnapshot(db, (): ReadWorkerResponse => (req.kind === 'searchChats'
            ? { kind: req.kind, id: req.id, ok: true, result: findChats(all, req.search, words, onBroken), ftsCorrupt }
            : { kind: req.kind, id: req.id, ok: true, result: foundTexts(all, req.query, req.after, words, onBroken), ftsCorrupt })));
          break;
        }
        case 'readEventsSince': {
          const result = withReadSnapshot(db, () => readEventsSince(db, req.sinceSeq, req.sessionId, req.mostMissed));
          workerPostMessage({
            kind: 'readEventsSince',
            id: req.id,
            ok: true,
            result,
          });
          break;
        }
        case 'shellSnapshot': {
          const result = executeShellSnapshot(db);
          workerPostMessage({
            kind: 'shellSnapshot',
            id: req.id,
            ok: true,
            result,
          });
          break;
        }
        case 'sessionDetail': {
          const result = executeSessionDetail(db, req.sessionId, req.part);
          workerPostMessage({
            kind: 'sessionDetail',
            id: req.id,
            ok: true,
            result,
          });
          break;
        }
        case 'rows': {
          const { sql, match, holding } = req.query;
          if (match) makeWordsTable(db, match.index);
          const rows = queryAllFinalize<{ readonly text?: string }>(db, sql, paramsOf(db, req.query));
          workerPostMessage({ kind: 'rows', id: req.id, ok: true, text: rowsAsText(rowsHolding<object>(rows, holding)) });
          break;
        }
        case 'archiveLines': {
          workerPostMessage({ kind: 'archiveLines', id: req.id, ok: true, text: doAtOnce(archiveLines(db, req.seqs, req.secretValues)) });
          break;
        }
        case 'tornTexts': {
          workerPostMessage({ kind: 'tornTexts', id: req.id, ok: true, result: tornTexts(db) });
          break;
        }
      }
    } catch (err) {
      workerPostMessage({
        kind: 'error',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
