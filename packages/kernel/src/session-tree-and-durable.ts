import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  CHAT_IS_CLOSED,
  failureInWords,
  firstChars,
  noSuchChat,
  noSuchMessage,
  sentParts,
  whyNotIdle,
  type AcpAgentRecord,
  type AttachmentRecord,
  type BranchSummaryRecord,
  type CheckpointRecord,
  type CodemodeJournalEntry,
  type CodemodeRunRecord,
  type CodemodeRunStatus,
  type DriverId,
  type FleetNodeRecord,
  type MessagePart,
  type MessageRecord,
  type SessionEvent,
  type SessionRecord,
  type SessionWorkspaceRoot,
  type ToolActivitySummary,
  type TurnSignalRecord,
  type TurnSuspensionRecord,
  type TurnSuspensionStatus,
  type TurnUsage,
} from '@goodvibes/contracts';
import { deleteChatSummaries } from './chat-summaries.ts';
import { deleteContextEdits, deleteOrphanContextEdits } from './model-conversation.ts';
import { deleteNotes, deleteOrphanNotes } from './transcript-projection.ts';

// ---------------------------------------------------------------------------
// Shared Row Mappers
// ---------------------------------------------------------------------------

export interface RawMessageRowWithTree {
  readonly id: string;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly parent_id?: string | null;
  readonly branch_id?: string | null;
  readonly role: string;
  readonly content: string;
  readonly thinking: string | null;
  readonly driver_id: string | null;
  readonly delivery_state: string;
  readonly tools_json: string | null;
  readonly attachments_json: string | null;
  readonly parts_json?: string | null;
  readonly usage_json?: string | null;
  readonly model?: string | null;
  readonly error?: string | null;
  readonly is_steered?: number | null;
  readonly is_cut_off?: number | null;
  readonly own_turn_json?: string | null;
  readonly is_summary?: number | null;
  readonly is_from_elsewhere?: number | null;
  readonly happened_json?: string | null;
  readonly unasked_json?: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface RawCheckpointRowWithGroup {
  readonly id: string;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly message_id?: string | null;
  readonly group_id?: string | null;
  readonly repo_path?: string | null;
  readonly project_id?: string | null;
  readonly ref_name: string;
  readonly commit_sha: string;
  readonly label: string;
  readonly created_at: number;
  /**
   * Why it can't be gone back to. A `cleared` one is not in Git any more, and can be again when its repository was put in
   * place once more. Of a `broken` one something was lost for good. The row stays: it counts for the number of the next one.
   */
  readonly gone?: 'cleared' | 'broken' | null;
}

/** The checkpoints of a chat that can be gone back to, the newest first. */
export const CHECKPOINTS_OF_CHAT_SQL = 'SELECT * FROM checkpoints WHERE session_id = ? AND gone IS NULL ORDER BY created_at DESC, rowid DESC';

/** Why a reply failed also stands at the end of its text. Up to 4.4.0 both had the answer of the provider as it came. */
function whyItFailed({ content, error }: RawMessageRowWithTree): Pick<MessageRecord, 'content' | 'error'> {
  if (!error) return { content };
  const said = failureInWords(error);
  return {
    content: said !== error && content.endsWith(error) ? `${firstChars(content, content.length - error.length)}${said}` : content,
    error: said,
  };
}

export function rowToMessageWithTree(r: RawMessageRowWithTree): MessageRecord {
  return {
    id: r.id,
    sessionId: r.session_id,
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    ...(r.parent_id ? { parentId: r.parent_id } : {}),
    ...(r.branch_id ? { branchId: r.branch_id } : {}),
    role: r.role as MessageRecord['role'],
    ...whyItFailed(r),
    ...(r.thinking ? { thinking: r.thinking } : {}),
    ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
    deliveryState: r.delivery_state as MessageRecord['deliveryState'],
    ...(r.tools_json ? { tools: JSON.parse(r.tools_json) as ToolActivitySummary[] } : {}),
    ...(r.attachments_json ? { attachments: JSON.parse(r.attachments_json) as AttachmentRecord[] } : {}),
    ...(r.parts_json ? { parts: JSON.parse(r.parts_json) as MessagePart[] } : {}),
    ...(r.usage_json ? { usage: JSON.parse(r.usage_json) as TurnUsage } : {}),
    ...(r.model ? { model: r.model } : {}),
    ...(r.is_steered ? { isSteered: true } : {}),
    ...(r.is_cut_off ? { isCutOff: true } : {}),
    ...(r.own_turn_json ? { ownTurn: JSON.parse(r.own_turn_json) as MessageRecord['ownTurn'] } : {}),
    ...(r.is_summary ? { isSummary: true } : {}),
    ...(r.is_from_elsewhere ? { isFromElsewhere: true } : {}),
    ...(r.happened_json ? { happened: JSON.parse(r.happened_json) as MessageRecord['happened'] } : {}),
    ...(r.unasked_json ? { unasked: JSON.parse(r.unasked_json) as MessageRecord['unasked'] } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToCheckpointWithGroup(r: RawCheckpointRowWithGroup): CheckpointRecord {
  return {
    id: r.id,
    sessionId: r.session_id,
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    ...(r.message_id ? { messageId: r.message_id } : {}),
    ...(r.group_id ? { groupId: r.group_id } : {}),
    ...(r.repo_path ? { repoPath: r.repo_path } : {}),
    ...(r.project_id ? { projectId: r.project_id } : {}),
    refName: r.ref_name,
    commitSha: r.commit_sha,
    label: r.label,
    createdAt: r.created_at,
  };
}

// ---------------------------------------------------------------------------
// Multi-Repo Session Workspaces
// ---------------------------------------------------------------------------

interface RawSessionWorkspaceRow {
  readonly session_id: string;
  readonly path: string;
  readonly project_id: string | null;
  readonly role: string;
  readonly worktree_path: string | null;
  readonly branch_name: string | null;
  readonly read_only: number;
  readonly attached_at: number;
}

function rowToSessionWorkspace(r: RawSessionWorkspaceRow): SessionWorkspaceRoot {
  return {
    path: r.path,
    ...(r.project_id ? { projectId: r.project_id } : {}),
    role: r.role === 'primary' ? 'primary' : 'attached',
    ...(r.worktree_path ? { worktreePath: r.worktree_path } : {}),
    ...(r.branch_name ? { branchName: r.branch_name } : {}),
    ...(r.read_only === 1 ? { readOnly: true } : {}),
    attachedAt: r.attached_at,
  };
}

export function assertSessionNotClosedInDb(db: Database, sessionId: string): void {
  const row = db.query<{ status: string }, [string]>('SELECT status FROM sessions WHERE id = ?').get(sessionId);
  if (row?.status === 'closed') {
    throw new Error(CHAT_IS_CLOSED);
  }
}

function upsertSessionWorkspaceRowInDb(
  db: Database,
  sessionId: string,
  input: Omit<SessionWorkspaceRoot, 'attachedAt'> & { readonly attachedAt?: number | undefined },
): SessionWorkspaceRoot {
  const attachedAt = input.attachedAt ?? Date.now();
  const role: 'primary' | 'attached' = input.role === 'primary' ? 'primary' : 'attached';
  db.query(`
    INSERT INTO session_workspaces (session_id, path, project_id, role, worktree_path, branch_name, read_only, attached_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, path) DO UPDATE SET
      project_id = excluded.project_id,
      role = excluded.role,
      worktree_path = excluded.worktree_path,
      branch_name = excluded.branch_name,
      read_only = excluded.read_only,
      attached_at = excluded.attached_at
  `).run(
    sessionId,
    input.path,
    input.projectId ?? null,
    role,
    input.worktreePath ?? null,
    input.branchName ?? null,
    input.readOnly ? 1 : 0,
    attachedAt,
  );
  return {
    path: input.path,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    role,
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    ...(input.branchName ? { branchName: input.branchName } : {}),
    ...(input.readOnly ? { readOnly: true } : {}),
    attachedAt,
  };
}

function deleteSessionWorkspaceRowInDb(db: Database, sessionId: string, path: string): boolean {
  return db.query('DELETE FROM session_workspaces WHERE session_id = ? AND path = ?').run(sessionId, path).changes > 0;
}

export function attachSessionWorkspaceInDb(
  db: Database,
  sessionId: string,
  input: Omit<SessionWorkspaceRoot, 'attachedAt'> & { readonly attachedAt?: number | undefined },
): SessionWorkspaceRoot {
  assertSessionNotClosedInDb(db, sessionId);
  return upsertSessionWorkspaceRowInDb(db, sessionId, input);
}

export function detachSessionWorkspaceInDb(db: Database, sessionId: string, path: string): boolean {
  assertSessionNotClosedInDb(db, sessionId);
  return deleteSessionWorkspaceRowInDb(db, sessionId, path);
}

export function listSessionWorkspacesInDb(db: Database, sessionId: string): SessionWorkspaceRoot[] {
  const stmt = db.prepare<RawSessionWorkspaceRow, [string]>(
    "SELECT session_id, path, project_id, role, worktree_path, branch_name, read_only, attached_at FROM session_workspaces WHERE session_id = ? ORDER BY CASE WHEN role = 'primary' THEN 0 ELSE 1 END, attached_at ASC, path ASC",
  );
  try {
    return stmt.all(sessionId).map(rowToSessionWorkspace);
  } finally {
    stmt.finalize();
  }
}

export function listAllSessionWorkspacesBySessionInDb(db: Database): Map<string, SessionWorkspaceRoot[]> {
  const stmt = db.prepare<RawSessionWorkspaceRow, []>(
    "SELECT session_id, path, project_id, role, worktree_path, branch_name, read_only, attached_at FROM session_workspaces ORDER BY CASE WHEN role = 'primary' THEN 0 ELSE 1 END, attached_at ASC, path ASC",
  );
  let rows: RawSessionWorkspaceRow[];
  try {
    rows = stmt.all();
  } finally {
    stmt.finalize();
  }
  const map = new Map<string, SessionWorkspaceRoot[]>();
  for (const r of rows) {
    const list = map.get(r.session_id) ?? [];
    list.push(rowToSessionWorkspace(r));
    map.set(r.session_id, list);
  }
  return map;
}

export function syncSessionWorkspacesInDb(
  db: Database,
  sessionId: string,
  roots: readonly SessionWorkspaceRoot[],
): void {
  const keepPaths = new Set(roots.map((r) => r.path));
  for (const r of roots) {
    upsertSessionWorkspaceRowInDb(db, sessionId, r);
  }
  const existing = listSessionWorkspacesInDb(db, sessionId);
  for (const cur of existing) {
    if (!keepPaths.has(cur.path)) {
      deleteSessionWorkspaceRowInDb(db, sessionId, cur.path);
    }
  }
}

export function listCheckpointsByGroupInDb(
  db: Database,
  sessionId: string,
  groupId: string,
): CheckpointRecord[] {
  return db.query<RawCheckpointRowWithGroup, [string, string]>(
    'SELECT * FROM checkpoints WHERE session_id = ? AND group_id = ? ORDER BY created_at ASC, id ASC',
  ).all(sessionId, groupId).map(rowToCheckpointWithGroup);
}

// ---------------------------------------------------------------------------
// Durable Turn Suspension & Signals
// ---------------------------------------------------------------------------

export interface SuspendTurnInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly reason: string;
  readonly wakeAt?: number | undefined;
  readonly signalName?: string | undefined;
  readonly payload?: unknown;
  readonly payloadJson?: string | undefined;
  readonly createdAt?: number | undefined;
}

interface RawTurnSuspensionRow {
  readonly id: string;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly reason: string;
  readonly wake_at: number | null;
  readonly signal_name: string | null;
  readonly payload_json: string | null;
  readonly status: string;
  readonly created_at: number;
  readonly resumed_at: number | null;
}

function rowToTurnSuspension(r: RawTurnSuspensionRow): TurnSuspensionRecord {
  const status: TurnSuspensionStatus =
    r.status === 'resumed' || r.status === 'cancelled' || r.status === 'expired'
      ? r.status
      : 'suspended';
  return {
    id: r.id,
    sessionId: r.session_id,
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    reason: r.reason,
    ...(r.wake_at !== null ? { wakeAt: r.wake_at } : {}),
    ...(r.signal_name ? { signalName: r.signal_name } : {}),
    ...(r.payload_json !== null ? { payloadJson: r.payload_json } : {}),
    status,
    createdAt: r.created_at,
    ...(r.resumed_at !== null ? { resumedAt: r.resumed_at } : {}),
  };
}

function runAtomic<T>(db: Database, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn)();
}

export function suspendTurnInDb(db: Database, input: SuspendTurnInput): TurnSuspensionRecord {
  assertSessionNotClosedInDb(db, input.sessionId);
  const id = input.id?.trim() || `susp_${randomUUID().slice(0, 12)}`;
  const createdAt = input.createdAt ?? Date.now();
  const payloadJson = input.payloadJson !== undefined
    ? input.payloadJson
    : (input.payload !== undefined ? JSON.stringify(input.payload) : null);
  return runAtomic(db, () => {
    // Supersede any prior active suspension for this session so at most one row is ever 'suspended'.
    db.query(
      "UPDATE turn_suspensions SET status = 'cancelled', resumed_at = ? WHERE session_id = ? AND status = 'suspended'",
    ).run(createdAt, input.sessionId);
    db.query(`
      INSERT INTO turn_suspensions (id, session_id, turn_id, reason, wake_at, signal_name, payload_json, status, created_at, resumed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'suspended', ?, NULL)
    `).run(
      id,
      input.sessionId,
      input.turnId ?? null,
      input.reason,
      input.wakeAt ?? null,
      input.signalName ?? null,
      payloadJson,
      createdAt,
    );
    return {
      id,
      sessionId: input.sessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      reason: input.reason,
      ...(input.wakeAt !== undefined ? { wakeAt: input.wakeAt } : {}),
      ...(input.signalName ? { signalName: input.signalName } : {}),
      ...(payloadJson !== null ? { payloadJson } : {}),
      status: 'suspended',
      createdAt,
    };
  });
}

export function cancelActiveSuspensionsInDb(db: Database, sessionId: string, cancelledAt = Date.now()): number {
  return db.query(
    "UPDATE turn_suspensions SET status = 'cancelled', resumed_at = ? WHERE session_id = ? AND status = 'suspended'",
  ).run(cancelledAt, sessionId).changes;
}

export function getActiveSuspensionInDb(db: Database, sessionId: string): TurnSuspensionRecord | undefined {
  const row = db.query<RawTurnSuspensionRow, [string]>(
    "SELECT * FROM turn_suspensions WHERE session_id = ? AND status = 'suspended' ORDER BY created_at DESC LIMIT 1",
  ).get(sessionId);
  return row ? rowToTurnSuspension(row) : undefined;
}

export function listDueSuspensionsInDb(db: Database, now = Date.now()): TurnSuspensionRecord[] {
  return db.query<RawTurnSuspensionRow, [number]>(
    "SELECT * FROM turn_suspensions WHERE status = 'suspended' AND wake_at IS NOT NULL AND wake_at <= ? ORDER BY wake_at ASC, created_at ASC",
  ).all(now).map(rowToTurnSuspension);
}

export function resumeSuspensionInDb(
  db: Database,
  suspensionId: string,
  resumedAt = Date.now(),
): TurnSuspensionRecord | undefined {
  const existing = db.query<RawTurnSuspensionRow, [string]>(
    'SELECT * FROM turn_suspensions WHERE id = ?',
  ).get(suspensionId);
  if (!existing || existing.status !== 'suspended') {
    return undefined;
  }
  const updated = db.query(
    "UPDATE turn_suspensions SET status = 'resumed', resumed_at = ? WHERE id = ? AND status = 'suspended'",
  ).run(resumedAt, suspensionId);
  if (updated.changes === 0) return undefined;
  return {
    ...rowToTurnSuspension(existing),
    status: 'resumed',
    resumedAt,
  };
}

export interface RecordTurnSignalInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly signalName: string;
  readonly idempotencyKey?: string | undefined;
  readonly payload?: unknown;
  readonly payloadJson?: string | undefined;
  readonly createdAt?: number | undefined;
}

interface RawTurnSignalRow {
  readonly id: string;
  readonly session_id: string;
  readonly signal_name: string;
  readonly idempotency_key: string | null;
  readonly payload_json: string;
  readonly delivered_at: number | null;
  readonly created_at: number;
}

function rowToTurnSignal(r: RawTurnSignalRow): TurnSignalRecord {
  return {
    id: r.id,
    sessionId: r.session_id,
    signalName: r.signal_name,
    ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key } : {}),
    payloadJson: r.payload_json,
    ...(r.delivered_at !== null ? { deliveredAt: r.delivered_at } : {}),
    createdAt: r.created_at,
  };
}

export function recordTurnSignalInDb(
  db: Database,
  input: RecordTurnSignalInput,
): { readonly signal: TurnSignalRecord; readonly deduplicated: boolean } {
  assertSessionNotClosedInDb(db, input.sessionId);
  const idempotencyKey = input.idempotencyKey?.trim() || undefined;
  const id = input.id?.trim() || `sig_${randomUUID().slice(0, 12)}`;
  const createdAt = input.createdAt ?? Date.now();
  const payloadJson = input.payloadJson !== undefined
    ? input.payloadJson
    : JSON.stringify(input.payload ?? null);
  return runAtomic(db, () => {
    const res = db.query(`
      INSERT OR IGNORE INTO turn_signals (id, session_id, signal_name, idempotency_key, payload_json, delivered_at, created_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?)
    `).run(id, input.sessionId, input.signalName, idempotencyKey ?? null, payloadJson, createdAt);
    if (res.changes === 0 && idempotencyKey) {
      const existing = db.query<RawTurnSignalRow, [string, string]>(
        'SELECT * FROM turn_signals WHERE session_id = ? AND idempotency_key = ?',
      ).get(input.sessionId, idempotencyKey);
      if (existing) {
        return { signal: rowToTurnSignal(existing), deduplicated: true };
      }
    }
    return {
      signal: {
        id,
        sessionId: input.sessionId,
        signalName: input.signalName,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        payloadJson,
        createdAt,
      },
      deduplicated: false,
    };
  });
}

/** Keeps that this signal has woken what waited for it. False when it had done so before. */
export function markTurnSignalDeliveredInDb(db: Database, signalId: string, deliveredAt = Date.now()): boolean {
  return db.query(
    'UPDATE turn_signals SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
  ).run(deliveredAt, signalId).changes > 0;
}

// ---------------------------------------------------------------------------
// Codemode Replay Journal Store
// ---------------------------------------------------------------------------

export interface CreateCodemodeRunInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly scriptHash: string;
  /** The script, which the agent has lost after a restart. */
  readonly code?: string | undefined;
  readonly createdAt?: number | undefined;
}

export interface CutOffCodemodeRun {
  readonly id: string;
  readonly code: string;
}

export interface AppendCodemodeJournalEntryInput {
  readonly runId: string;
  readonly sessionId?: string | undefined;
  readonly seq: number;
  readonly toolName: string;
  readonly argsHash: string;
  readonly resultJson: string;
  readonly exposureFlagsJson?: string | undefined;
  readonly taintEntriesJson?: string | undefined;
  readonly createdAt?: number | undefined;
}

export interface CodemodeJournalStore {
  createCodemodeRun(input: CreateCodemodeRunInput): CodemodeRunRecord;
  getCodemodeRun(runId: string): CodemodeRunRecord | undefined;
  appendCodemodeJournalEntry(input: AppendCodemodeJournalEntryInput): CodemodeJournalEntry;
  listCodemodeJournalEntries(runId: string): CodemodeJournalEntry[];
  completeCodemodeRun(
    runId: string,
    status?: Exclude<CodemodeRunStatus, 'running'>,
    completedAt?: number,
    sessionId?: string,
  ): CodemodeRunRecord | undefined;
  resumeCodemodeRun(runId: string, sessionId: string): void;
  /** With what its calls answered. */
  deleteCodemodeRun(runId: string, sessionId: string): void;
}

interface RawCodemodeRunRow {
  readonly id: string;
  readonly session_id: string;
  readonly turn_id: string | null;
  readonly script_hash: string;
  readonly status: string;
  readonly created_at: number;
  readonly completed_at: number | null;
}

function rowToCodemodeRun(r: RawCodemodeRunRow): CodemodeRunRecord {
  const status: CodemodeRunStatus =
    r.status === 'suspended' || r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled'
      ? r.status
      : 'running';
  return {
    id: r.id,
    sessionId: r.session_id,
    ...(r.turn_id ? { turnId: r.turn_id } : {}),
    scriptHash: r.script_hash,
    status,
    createdAt: r.created_at,
    ...(r.completed_at !== null ? { completedAt: r.completed_at } : {}),
  };
}

export function createCodemodeRunInDb(db: Database, input: CreateCodemodeRunInput): CodemodeRunRecord {
  assertSessionNotClosedInDb(db, input.sessionId);
  const id = input.id?.trim() || `cm_${randomUUID().slice(0, 12)}`;
  const createdAt = input.createdAt ?? Date.now();
  db.query(`
    INSERT INTO codemode_runs (id, session_id, turn_id, script_hash, status, created_at, completed_at, code)
    VALUES (?, ?, ?, ?, 'running', ?, NULL, ?)
  `).run(id, input.sessionId, input.turnId ?? null, input.scriptHash, createdAt, input.code ?? null);
  return {
    id,
    sessionId: input.sessionId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    scriptHash: input.scriptHash,
    status: 'running',
    createdAt,
  };
}

export function getCodemodeRunInDb(db: Database, runId: string): CodemodeRunRecord | undefined {
  const row = db.query<RawCodemodeRunRow, [string]>('SELECT * FROM codemode_runs WHERE id = ?').get(runId);
  return row ? rowToCodemodeRun(row) : undefined;
}

export function appendCodemodeJournalEntryInDb(db: Database, input: AppendCodemodeJournalEntryInput): CodemodeJournalEntry {
  const run = getCodemodeRunInDb(db, input.runId);
  if (input.sessionId !== undefined && (!run || run.sessionId !== input.sessionId)) {
    throw new Error(`Codemode run "${input.runId}" does not belong to session "${input.sessionId}"`);
  }
  if (run) {
    assertSessionNotClosedInDb(db, run.sessionId);
  }
  const createdAt = input.createdAt ?? Date.now();
  db.query(`
    INSERT INTO codemode_journal (run_id, seq, tool_name, args_hash, result_json, exposure_flags_json, taint_entries_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.runId,
    input.seq,
    input.toolName,
    input.argsHash,
    input.resultJson,
    input.exposureFlagsJson ?? null,
    input.taintEntriesJson ?? null,
    createdAt,
  );
  return {
    runId: input.runId,
    seq: input.seq,
    toolName: input.toolName,
    argsHash: input.argsHash,
    resultJson: input.resultJson,
    ...(input.exposureFlagsJson !== undefined ? { exposureFlagsJson: input.exposureFlagsJson } : {}),
    ...(input.taintEntriesJson !== undefined ? { taintEntriesJson: input.taintEntriesJson } : {}),
    createdAt,
  };
}

export function listCodemodeJournalEntriesInDb(db: Database, runId: string): CodemodeJournalEntry[] {
  return db.query<{
    run_id: string;
    seq: number;
    tool_name: string;
    args_hash: string;
    result_json: string;
    exposure_flags_json: string | null;
    taint_entries_json: string | null;
    created_at: number;
  }, [string]>(
    'SELECT run_id, seq, tool_name, args_hash, result_json, exposure_flags_json, taint_entries_json, created_at FROM codemode_journal WHERE run_id = ? ORDER BY seq ASC',
  ).all(runId).map((r) => ({
    runId: r.run_id,
    seq: r.seq,
    toolName: r.tool_name,
    argsHash: r.args_hash,
    resultJson: r.result_json,
    ...(r.exposure_flags_json !== null ? { exposureFlagsJson: r.exposure_flags_json } : {}),
    ...(r.taint_entries_json !== null ? { taintEntriesJson: r.taint_entries_json } : {}),
    createdAt: r.created_at,
  }));
}

export function completeCodemodeRunInDb(
  db: Database,
  runId: string,
  status: Exclude<CodemodeRunStatus, 'running'> = 'completed',
  completedAt = Date.now(),
  sessionId?: string,
): CodemodeRunRecord | undefined {
  const existing = getCodemodeRunInDb(db, runId);
  if (!existing) return undefined;
  if (sessionId !== undefined && existing.sessionId !== sessionId) {
    throw new Error(`Codemode run "${runId}" does not belong to session "${sessionId}"`);
  }
  db.query('UPDATE codemode_runs SET status = ?, completed_at = ? WHERE id = ?')
    .run(status, completedAt, runId);
  return {
    ...existing,
    status,
    completedAt,
  };
}

/** What its calls answered can be many megabytes. It is only of use to go on with a script that was cut off. */
export function deleteCodemodeRunInDb(db: Database, runId: string, sessionId: string): void {
  db.transaction(() => {
    const { changes } = db.query('DELETE FROM codemode_runs WHERE id = ? AND session_id = ?').run(runId, sessionId);
    if (changes > 0) db.query('DELETE FROM codemode_journal WHERE run_id = ?').run(runId);
  })();
}

/** The script of a run that was cut off goes on. */
export function resumeCodemodeRunInDb(db: Database, runId: string, sessionId: string): void {
  db.query("UPDATE codemode_runs SET status = 'running', completed_at = NULL WHERE id = ? AND session_id = ?").run(runId, sessionId);
}

/** Calls that were over, without which a run has nothing to go on with. */
const HAS_CALLS = 'EXISTS (SELECT 1 FROM codemode_journal WHERE run_id = codemode_runs.id)';

/**
 * At the start: what ran is cut off, and waits for `takeCutOffCodemodeRunsInDb`. Runs that nobody can go on with are deleted:
 * they are over, have made no call, or the agent never heard of them. Before 4.7.2 it never did, and no script was kept.
 */
export function suspendCodemodeRunsInDb(db: Database): void {
  db.transaction(() => {
    db.query(`DELETE FROM codemode_runs WHERE status IN ('completed', 'failed', 'suspended') OR code IS NULL OR NOT ${HAS_CALLS}`).run();
    db.query('DELETE FROM codemode_journal WHERE run_id NOT IN (SELECT id FROM codemode_runs)').run();
    db.query("UPDATE codemode_runs SET status = 'suspended' WHERE status = 'running'").run();
  })();
}

/**
 * The scripts of this session that the end of GoodVibes cut off after they had made calls, each once. When it was stopped, it
 * ended those of the reply it was at by itself: they are `cancelled` since `since`.
 */
export function takeCutOffCodemodeRunsInDb(db: Database, sessionId: string, since: number): readonly CutOffCodemodeRun[] {
  const runs = db.query<CutOffCodemodeRun, [string, number]>(
    `SELECT id, code FROM codemode_runs WHERE session_id = ? AND (status = 'suspended' OR (status = 'cancelled' AND completed_at >= ?)) AND code IS NOT NULL AND ${HAS_CALLS} ORDER BY created_at`,
  ).all(sessionId, since);
  for (const { id } of runs) completeCodemodeRunInDb(db, id, 'cancelled');
  return runs;
}

// ---------------------------------------------------------------------------
// Non-Linear Message Trees & Branch Summaries
// ---------------------------------------------------------------------------

export interface SessionTreeNode {
  readonly message: MessageRecord;
  readonly parentId?: string | undefined;
  readonly branchId?: string | undefined;
  readonly childrenIds: readonly string[];
  readonly depth: number;
}

export interface SessionMessageTree {
  readonly sessionId: string;
  readonly activeLeafId?: string | undefined;
  readonly nodes: readonly SessionTreeNode[];
  readonly leaves: readonly string[];
  readonly branches: readonly string[];
  readonly summaries: readonly BranchSummaryRecord[];
}

export interface SwitchSessionBranchResult {
  readonly previousLeafId?: string | undefined;
  readonly activeLeafId: string;
}

export interface SaveBranchSummaryInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly branchId: string;
  readonly leafMessageId: string;
  readonly summary: string;
  readonly createdAt?: number | undefined;
}

/** The marked place of a chat that was taken back to before its first message while it has other beginnings: it shows none of them. */
export const BEFORE_FIRST_MESSAGE = 'before-the-first-message';

export function listMessagesTreeAwareInDb(db: Database, sessionId: string): MessageRecord[] {
  return shownMessageRows(db, sessionId).map(rowToMessageWithTree);
}

/** So many messages are read at once from the newest backwards. */
const NEWEST_AT_ONCE = 20;

/** What a message can be looked for by. Its text and its files, which can be many megabytes, are not read for that. */
export type MessageMarks = Pick<MessageRecord, 'id' | 'role' | 'turnId' | 'model'> & {
  /** The assistant wrote it by itself, so it is no reply. */
  readonly isUnasked: boolean;
};

type MarksRow = Pick<RawMessageRowWithTree, 'id' | 'role' | 'turn_id' | 'model' | 'parent_id' | 'branch_id' | 'created_at'> & { readonly rid: number; readonly unasked: number };
const MARKS = 'rowid AS rid, id, role, turn_id, model, parent_id, branch_id, created_at, unasked_json IS NOT NULL AS unasked';

/** The messages on the branch a session shows, newest first, and where each is stored. No more are read than are asked for, also in a very long chat. */
function* newestMarks(db: Database, sessionId: string): Generator<{ readonly rid: number; readonly marks: MessageMarks }> {
  const found = ({ rid, id, role, turn_id: turnId, model, unasked }: MarksRow): { readonly rid: number; readonly marks: MessageMarks } =>
    ({ rid, marks: { id, role: role as MessageRecord['role'], isUnasked: unasked === 1, ...(turnId ? { turnId } : {}), ...(model ? { model } : {}) } });
  const row = db.query<MarksRow, [string, string]>(`SELECT ${MARKS} FROM messages WHERE id = ? AND session_id = ?`);
  const leafId = db.query<{ active_leaf_id: string | null }, [string]>('SELECT active_leaf_id FROM sessions WHERE id = ?').get(sessionId)?.active_leaf_id;
  if (leafId === BEFORE_FIRST_MESSAGE) return;
  let last = leafId ? row.get(leafId, sessionId) : null;
  if (!last) {
    const before = db.query<MarksRow, [string, number, number, number]>(`
      SELECT ${MARKS} FROM messages WHERE session_id = ? AND (created_at, rowid) < (?, ?) ORDER BY created_at DESC, rowid DESC LIMIT ?
    `);
    const newest = db.query<MarksRow, [string, number]>(`SELECT ${MARKS} FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`);
    let rows = newest.all(sessionId, NEWEST_AT_ONCE);
    for (let oldest = rows.at(-1); oldest; oldest = rows.at(-1)) {
      yield* rows.map(found);
      rows = rows.length < NEWEST_AT_ONCE ? [] : before.all(sessionId, oldest.created_at, oldest.rid, NEWEST_AT_ONCE);
    }
    return;
  }
  const seen = new Set<string>();
  for (let next: MarksRow | null = last; next && !seen.has(next.id); next = next.parent_id ? row.get(next.parent_id, sessionId) : null) {
    last = next;
    seen.add(next.id);
    yield found(next);
  }
  if (last.parent_id || last.branch_id) return;
  // The branch can start from messages that were stored before sessions had any.
  for (const { rid, id, role, turn_id, model, created_at, unasked_json } of shownMessageRows(db, sessionId).reverse()) {
    if (!seen.has(id)) yield found({ rid, id, role, turn_id, model: model ?? null, created_at, unasked: unasked_json ? 1 : 0 });
  }
}

/** The messages on the branch a session shows, newest first, those of them that `isIt`. No more are read than are asked for. */
export function* newestMessagesInDb(db: Database, sessionId: string, isIt: (marks: MessageMarks) => boolean = () => true): Generator<MessageRecord> {
  const at = db.query<RawMessageRowWithTree, [number]>('SELECT * FROM messages WHERE rowid = ?');
  for (const { rid, marks } of newestMarks(db, sessionId)) {
    const row = isIt(marks) ? at.get(rid) : null;
    if (row) yield rowToMessageWithTree(row);
  }
}

/** The newest messages of a session, or the newest of those before one of them, up to about `maxChars` together. */
export interface SessionPart {
  readonly maxChars: number;
  /** The id of the message this part ends before. */
  readonly before?: string | undefined;
}

const TEXT_COLUMNS = ['content', 'thinking', 'tools_json', 'attachments_json', 'parts_json'] as const;

/** Reads a session's messages, or one part of them with at least one message, and how many come before that part. */
export function readMessagesInDb(
  db: Database,
  sessionId: string,
  part?: SessionPart,
): { readonly messages: MessageRecord[]; readonly olderMessages?: number } {
  const rows = shownMessageRows(db, sessionId);
  if (!part) return { messages: rows.map(rowToMessageWithTree) };
  const end = part.before === undefined ? rows.length : rows.findIndex((r) => r.id === part.before);
  if (end === -1) throw noSuchMessage();
  let start = end;
  let chars = 0;
  while (start > 0) {
    const row = rows[start - 1]!;
    chars += TEXT_COLUMNS.reduce((sum, column) => sum + (row[column]?.length ?? 0), 0);
    if (chars > part.maxChars && start < end) break;
    start -= 1;
  }
  return { messages: rows.slice(start, end).map(rowToMessageWithTree), ...(start > 0 ? { olderMessages: start } : {}) };
}

/** The messages on the branch a session shows, oldest first. */
function shownMessageRows(db: Database, sessionId: string): Array<RawMessageRowWithTree & { readonly rid: number }> {
  const msgStmt = db.prepare<RawMessageRowWithTree & { readonly rid: number }, [string]>(
    'SELECT *, rowid AS rid FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
  );
  let allRows: Array<RawMessageRowWithTree & { readonly rid: number }>;
  try {
    allRows = msgStmt.all(sessionId);
  } finally {
    msgStmt.finalize();
  }
  if (allRows.length === 0) return [];

  const sessStmt = db.prepare<{ active_leaf_id: string | null }, [string]>(
    'SELECT active_leaf_id FROM sessions WHERE id = ?',
  );
  let sessRow: { active_leaf_id: string | null } | null;
  try {
    sessRow = sessStmt.get(sessionId);
  } finally {
    sessStmt.finalize();
  }
  const activeLeafId = sessRow?.active_leaf_id ?? null;

  // Legacy linear fallback whenever active_leaf_id is unset
  if (!activeLeafId) return allRows;
  if (activeLeafId === BEFORE_FIRST_MESSAGE) return [];

  const byId = new Map<string, RawMessageRowWithTree & { readonly rid: number }>();
  for (const r of allRows) {
    byId.set(r.id, r);
  }

  const leafRow = byId.get(activeLeafId);
  if (!leafRow) {
    // Fallback cleanly to linear order if active_leaf_id points to a deleted message
    return allRows;
  }

  // Walk ancestor chain from activeLeafId -> root with cycle protection
  const chain: Array<RawMessageRowWithTree & { readonly rid: number }> = [];
  const visited = new Set<string>();
  let cur: (RawMessageRowWithTree & { readonly rid: number }) | undefined = leafRow;
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    chain.push(cur);
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  chain.reverse();

  // If a legacy linear session was later branched off an unbranched message (parent_id=null, branch_id=null),
  // preserve earlier linear unbranched messages that preceded the chain root (including prior assistant replies
  // whose parent_id points to an earlier message in the same legacy linear prefix).
  const rootOfChain = chain[0]!;
  if (!rootOfChain.parent_id && !rootOfChain.branch_id) {
    const prefix: Array<RawMessageRowWithTree & { readonly rid: number }> = [];
    const prefixIds = new Set<string>();
    for (const r of allRows) {
      if (r.id === rootOfChain.id) break;
      if (visited.has(r.id) || r.branch_id) continue;
      if (!r.parent_id || prefixIds.has(r.parent_id)) {
        prefix.push(r);
        prefixIds.add(r.id);
      }
    }
    if (prefix.length > 0) return [...prefix, ...chain];
  }

  return chain;
}

/** With `previewChars` a message comes with the beginning of its text and without its tools, thoughts and files. */
export function getSessionTreeInDb(db: Database, sessionId: string, previewChars?: number): SessionMessageTree {
  const contentOf = db.query<{ content: string }, [string]>('SELECT content FROM messages WHERE id = ?');
  const rows = previewChars === undefined
    ? db.query<RawMessageRowWithTree, [string]>(
      'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
    ).all(sessionId)
    : db.query<RawMessageRowWithTree & { readonly has_more: number }, [number, string]>(`
      SELECT id, session_id, parent_id, branch_id, role, substr(content, 1, ?) AS content, delivery_state, own_turn_json, is_summary, happened_json, unasked_json, created_at, updated_at,
        role = 'user' AND (instr(content, '<file path="') > 0 OR substr(content, 1, 14) = '<shell_context') AS has_more
      FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC
    `).all(previewChars, sessionId).map((row) => (row.has_more
      ? { ...row, content: firstChars(sentParts(contentOf.get(row.id)?.content ?? row.content).text, previewChars) }
      : row));
  const allMessages = rows.map(rowToMessageWithTree);

  const sessRow = db.query<{ active_leaf_id: string | null }, [string]>(
    'SELECT active_leaf_id FROM sessions WHERE id = ?',
  ).get(sessionId);
  const activeLeafId = sessRow?.active_leaf_id ?? undefined;

  const byId = new Map<string, MessageRecord>();
  const childrenMap = new Map<string, string[]>();
  const branchesSet = new Set<string>();

  for (const m of allMessages) {
    byId.set(m.id, m);
    if (m.branchId) branchesSet.add(m.branchId);
    if (m.parentId) {
      const list = childrenMap.get(m.parentId) ?? [];
      list.push(m.id);
      childrenMap.set(m.parentId, list);
    }
  }

  // Counted from the nearest message above whose depth is known, so that a long chat is not walked for each message.
  const depths = new Map<string, number>();
  const computeDepth = (msg: MessageRecord): number => {
    const unknown = new Set<string>();
    let at: MessageRecord | undefined = msg;
    while (at && !depths.has(at.id) && !unknown.has(at.id)) {
      unknown.add(at.id);
      at = at.parentId ? byId.get(at.parentId) : undefined;
    }
    let depth = at ? (depths.get(at.id) ?? -1) : -1;
    for (const id of [...unknown].reverse()) {
      depth += 1;
      depths.set(id, depth);
    }
    return depths.get(msg.id) ?? 0;
  };

  const nodes: SessionTreeNode[] = [];
  const leaves: string[] = [];
  for (const m of allMessages) {
    const childrenIds = childrenMap.get(m.id) ?? [];
    if (childrenIds.length === 0) {
      leaves.push(m.id);
    }
    nodes.push({
      message: m,
      ...(m.parentId ? { parentId: m.parentId } : {}),
      ...(m.branchId ? { branchId: m.branchId } : {}),
      childrenIds,
      depth: computeDepth(m),
    });
  }

  return {
    sessionId,
    ...(activeLeafId ? { activeLeafId } : {}),
    nodes,
    leaves,
    branches: [...branchesSet],
    summaries: listBranchSummariesInDb(db, sessionId),
  };
}

export function saveBranchSummaryInDb(db: Database, input: SaveBranchSummaryInput): BranchSummaryRecord {
  assertSessionNotClosedInDb(db, input.sessionId);
  const id = input.id?.trim() || `bs_${randomUUID().slice(0, 12)}`;
  const createdAt = input.createdAt ?? Date.now();
  db.query(`
    INSERT INTO branch_summaries (id, session_id, branch_id, leaf_message_id, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      branch_id = excluded.branch_id,
      leaf_message_id = excluded.leaf_message_id,
      summary = excluded.summary
  `).run(id, input.sessionId, input.branchId, input.leafMessageId, input.summary, createdAt);
  return {
    id,
    sessionId: input.sessionId,
    branchId: input.branchId,
    leafMessageId: input.leafMessageId,
    summary: input.summary,
    createdAt,
  };
}

export function listBranchSummariesInDb(db: Database, sessionId: string): BranchSummaryRecord[] {
  return db.query<{
    id: string;
    session_id: string;
    branch_id: string;
    leaf_message_id: string;
    summary: string;
    created_at: number;
  }, [string]>(
    'SELECT id, session_id, branch_id, leaf_message_id, summary, created_at FROM branch_summaries WHERE session_id = ? ORDER BY created_at ASC, id ASC',
  ).all(sessionId).map((r) => ({
    id: r.id,
    sessionId: r.session_id,
    branchId: r.branch_id,
    leafMessageId: r.leaf_message_id,
    summary: r.summary,
    createdAt: r.created_at,
  }));
}

// ---------------------------------------------------------------------------
// Dynamic ACP Agent Registry CRUD
// ---------------------------------------------------------------------------

interface RawAcpAgentRow {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args_json: string;
  readonly source_url: string | null;
  readonly sha256: string | null;
  readonly enabled: number;
  readonly updated_at: number;
}

function rowToAcpAgent(r: RawAcpAgentRow): AcpAgentRecord {
  let args: string[] = [];
  try {
    const parsed = JSON.parse(r.args_json) as unknown;
    if (Array.isArray(parsed)) {
      args = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    args = [];
  }
  return {
    id: r.id,
    name: r.name,
    command: r.command,
    args,
    ...(r.source_url ? { sourceUrl: r.source_url } : {}),
    ...(r.sha256 ? { sha256: r.sha256 } : {}),
    enabled: r.enabled === 1,
    updatedAt: r.updated_at,
  };
}

export function upsertAcpAgentInDb(
  db: Database,
  input: Omit<AcpAgentRecord, 'updatedAt'> & { readonly updatedAt?: number | undefined },
): AcpAgentRecord {
  const updatedAt = input.updatedAt ?? Date.now();
  const args = [...input.args];
  const enabled = input.enabled !== false;
  db.query(`
    INSERT INTO acp_agents (id, name, command, args_json, source_url, sha256, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      command = excluded.command,
      args_json = excluded.args_json,
      source_url = excluded.source_url,
      sha256 = excluded.sha256,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(
    input.id,
    input.name,
    input.command,
    JSON.stringify(args),
    input.sourceUrl ?? null,
    input.sha256 ?? null,
    enabled ? 1 : 0,
    updatedAt,
  );
  return {
    id: input.id,
    name: input.name,
    command: input.command,
    args,
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
    ...(input.sha256 ? { sha256: input.sha256 } : {}),
    enabled,
    updatedAt,
  };
}

export function getAcpAgentInDb(db: Database, id: string): AcpAgentRecord | undefined {
  const row = db.query<RawAcpAgentRow, [string]>('SELECT * FROM acp_agents WHERE id = ?').get(id);
  return row ? rowToAcpAgent(row) : undefined;
}

export function listAcpAgentsInDb(db: Database, enabledOnly = false): AcpAgentRecord[] {
  const sql = enabledOnly
    ? 'SELECT * FROM acp_agents WHERE enabled = 1 ORDER BY name ASC, id ASC'
    : 'SELECT * FROM acp_agents ORDER BY name ASC, id ASC';
  return db.query<RawAcpAgentRow, []>(sql).all().map(rowToAcpAgent);
}

export function removeAcpAgentInDb(db: Database, id: string): boolean {
  return db.query('DELETE FROM acp_agents WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// Cascade Delete Helper for `session.deleted`
// ---------------------------------------------------------------------------

export function deleteDurableSessionRowsInDb(db: Database, sessionId: string): void {
  db.query('DELETE FROM session_workspaces WHERE session_id = ?').run(sessionId);
  db.query('DELETE FROM turn_suspensions WHERE session_id = ?').run(sessionId);
  db.query('DELETE FROM turn_signals WHERE session_id = ?').run(sessionId);
  db.query(
    'DELETE FROM codemode_journal WHERE run_id IN (SELECT id FROM codemode_runs WHERE session_id = ?)',
  ).run(sessionId);
  db.query('DELETE FROM codemode_runs WHERE session_id = ?').run(sessionId);
  db.query('DELETE FROM branch_summaries WHERE session_id = ?').run(sessionId);
  deleteContextEdits(db, sessionId);
  deleteNotes(db, sessionId);
  deleteChatSummaries(db, sessionId);
}

// ---------------------------------------------------------------------------
// Tree-Aware Rewind Projection & Orchestrated EventSink Helpers
// ---------------------------------------------------------------------------

/**
 * Which messages go when a chat is taken back to one of them, or with null to before its first one: those it shows after that,
 * without the ones that another of its branches goes through.
 */
export function computeRewindTargetIdsInDb(
  db: Database,
  sessionId: string,
  upToMessageId: string | null,
): { readonly found: boolean; readonly idsToDelete: readonly string[]; readonly hasTreeState: boolean } {
  const rows = db.query<
    { id: string; parent_id: string | null; branch_id: string | null; created_at: number; rid: number },
    [string]
  >(
    'SELECT id, parent_id, branch_id, created_at, rowid AS rid FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
  ).all(sessionId);
  const anchor = rows.find((r) => r.id === upToMessageId);
  if (!anchor && upToMessageId !== null) return { found: false, idsToDelete: [], hasTreeState: false };

  const sessRow = db.query<{ active_leaf_id: string | null }, [string]>(
    'SELECT active_leaf_id FROM sessions WHERE id = ?',
  ).get(sessionId);
  const childrenByParent = new Map<string, string[]>();
  const rowIds = new Set<string>(rows.map((r) => r.id));
  let hasFork = false;
  for (const r of rows) {
    if (r.parent_id && rowIds.has(r.parent_id)) {
      const list = childrenByParent.get(r.parent_id) ?? [];
      list.push(r.id);
      childrenByParent.set(r.parent_id, list);
      if (list.length > 1) hasFork = true;
    }
  }
  const hasTreeState = Boolean(
    sessRow?.active_leaf_id
    || hasFork
    || rows.some((r) => r.branch_id !== null),
  );

  if (!anchor || (sessRow?.active_leaf_id && rowIds.has(sessRow.active_leaf_id))) {
    const shown = shownMessageRows(db, sessionId);
    const after = anchor ? shown.slice(shown.findIndex((r) => r.id === anchor.id) + 1 || shown.length) : shown;
    const gone = new Set<string>();
    // From the end: where another branch goes on from a message, that one stays, and so does all above it.
    for (const { id } of after.reverse()) {
      if (childrenByParent.get(id)?.some((child) => !gone.has(child))) break;
      gone.add(id);
    }
    return { found: true, idsToDelete: [...gone], hasTreeState: gone.size < rows.length };
  }

  if (!hasTreeState) {
    const ids = rows
      .filter((r) => r.created_at > anchor.created_at || (r.created_at === anchor.created_at && r.rid > anchor.rid))
      .map((r) => r.id);
    return { found: true, idsToDelete: ids, hasTreeState: false };
  }

  // No place is marked: strict descendants of `upToMessageId` plus any unbranched/orphan linear messages
  // strictly after `anchor`, preserving sibling branches rooted at earlier ancestors.
  const toDelete = new Set<string>();
  const queue: string[] = [...(childrenByParent.get(anchor.id) ?? [])];
  for (const r of rows) {
    const hasValidParent = Boolean(r.parent_id && rowIds.has(r.parent_id));
    if (
      r.id !== anchor.id
      && !hasValidParent
      && !r.branch_id
      && (r.created_at > anchor.created_at || (r.created_at === anchor.created_at && r.rid > anchor.rid))
    ) {
      queue.push(r.id);
    }
  }
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (cur === anchor.id || toDelete.has(cur)) continue;
    toDelete.add(cur);
    const children = childrenByParent.get(cur);
    if (children) {
      for (const childId of children) queue.push(childId);
    }
  }
  return { found: true, idsToDelete: [...toDelete], hasTreeState: true };
}

/** Drop the notes, the edits and the summaries of branches whose message has left the session. */
export function deleteWithoutMessage(db: Database, sessionId: string): void {
  deleteOrphanNotes(db, sessionId);
  deleteOrphanContextEdits(db, sessionId);
  db.query(
    'DELETE FROM branch_summaries WHERE session_id = ? AND leaf_message_id NOT IN (SELECT id FROM messages WHERE session_id = ?)',
  ).run(sessionId, sessionId);
}

/** `takeOut` takes the messages of these ids out of the session, or all of them, with what belongs to their turns. */
export function applySessionRewoundInDb(
  db: Database,
  sessionId: string,
  opts: { readonly upToMessageId?: string | undefined; readonly clearAll?: boolean | undefined },
  now: number,
  takeOut: (messageIds?: readonly string[]) => void,
): void {
  const others = opts.clearAll ? computeRewindTargetIdsInDb(db, sessionId, null) : undefined;
  if (others?.hasTreeState) {
    takeOut(others.idsToDelete);
    deleteWithoutMessage(db, sessionId);
    db.query('UPDATE sessions SET active_leaf_id = ?, updated_at = ? WHERE id = ?').run(BEFORE_FIRST_MESSAGE, now, sessionId);
    return;
  }
  if (opts.clearAll) {
    takeOut();
    db.query('DELETE FROM branch_summaries WHERE session_id = ?').run(sessionId);
    deleteContextEdits(db, sessionId);
    deleteNotes(db, sessionId);
    db.query('UPDATE sessions SET active_leaf_id = NULL, updated_at = ? WHERE id = ?').run(now, sessionId);
    return;
  }
  if (opts.upToMessageId) {
    const { found, idsToDelete, hasTreeState } = computeRewindTargetIdsInDb(db, sessionId, opts.upToMessageId);
    if (found) {
      takeOut(idsToDelete);
      deleteWithoutMessage(db, sessionId);
      if (hasTreeState) {
        db.query('UPDATE sessions SET active_leaf_id = ?, updated_at = ? WHERE id = ?')
          .run(opts.upToMessageId, now, sessionId);
        return;
      }
    }
  }
  db.query('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
}

export interface SessionTreeAndDurableBridge {
  readonly db: Database;
  readonly flushStreamingDeltas: () => void;
  readonly purgeSessionDeltaTracking: (sessionId: string) => void;
  readonly getSession: (sessionId: string) => SessionRecord | undefined;
  readonly commitAtomic: (
    build: () => {
      readonly events: ReadonlyArray<{ readonly sessionId: string; readonly event: SessionEvent }>;
      readonly afterProjections?: (() => void) | undefined;
    } | null,
  ) => void;
}

/** What takes everything a session shows after a message out of it once it is committed, with null all that it shows. */
export function rewindEntryWithBridge(
  bridge: SessionTreeAndDurableBridge,
  sessionId: string,
  upToMessageId: string | null,
): { readonly sessionId: string; readonly event: Extract<SessionEvent, { readonly type: 'session.rewound' }> } {
  bridge.flushStreamingDeltas();
  const sess = bridge.getSession(sessionId);
  if (!sess) throw noSuchChat();
  if (sess.status === 'closed' || sess.status === 'suspended') throw new Error(whyNotIdle(sess));
  const target = computeRewindTargetIdsInDb(bridge.db, sessionId, upToMessageId);
  if (!target.found) throw noSuchMessage();
  const removedCount = target.idsToDelete.length;
  const activeLeafId = target.hasTreeState ? upToMessageId ?? BEFORE_FIRST_MESSAGE : undefined;
  bridge.purgeSessionDeltaTracking(sessionId);
  return {
    sessionId,
    event: {
      type: 'session.rewound',
      sessionId,
      ...(upToMessageId !== null ? { upToMessageId } : { clearAll: true }),
      removedCount,
      ...(activeLeafId ? { activeLeafId } : {}),
    },
  };
}

export function rewindSessionMessagesWithBridge(
  bridge: SessionTreeAndDurableBridge,
  sessionId: string,
  upToMessageId: string | null,
): number {
  let removedCount = 0;
  bridge.commitAtomic(() => {
    const entry = rewindEntryWithBridge(bridge, sessionId, upToMessageId);
    ({ removedCount } = entry.event);
    return { events: [entry] };
  });
  return removedCount;
}

/** The replies still being written in a session are written so far: nothing is added to them any more. */
function settleStreamingMessagesInDb(
  db: Database,
  sessionId: string,
  targetState: 'sent' | 'cancelled',
  now = Date.now(),
): MessageRecord[] {
  return db.query<RawMessageRowWithTree, [string, number, string]>(
    "UPDATE messages SET delivery_state = ?, updated_at = ? WHERE session_id = ? AND delivery_state = 'streaming' RETURNING *",
  ).all(targetState, now, sessionId).map(rowToMessageWithTree);
}

export function buildFleetTransitionEventInDb(
  db: Database,
  sessionId: string,
  fromStatuses: readonly FleetNodeRecord['status'][],
  nextStatus: FleetNodeRecord['status'],
  now = Date.now(),
): { readonly sessionId: string; readonly event: SessionEvent } | undefined {
  const row = db.query<{
    id: string; parent_id: string | null; session_id: string | null; kind: string; driver_id: string | null;
    label: string; status: string; is_background_service: number;
    host_node_id: string | null; remote_session_id: string | null; fencing_token: number | null;
  }, [string]>('SELECT * FROM fleet_nodes WHERE id = ?').get(`session:${sessionId}`);
  if (!row || row.is_background_service === 1 || !fromStatuses.includes(row.status as FleetNodeRecord['status'])) return undefined;
  const node: FleetNodeRecord = {
    id: row.id,
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    kind: row.kind as FleetNodeRecord['kind'],
    ...(row.driver_id ? { driverId: row.driver_id as DriverId } : {}),
    label: row.label,
    status: nextStatus,
    isBackgroundService: false,
    ...(row.host_node_id ? { hostNodeId: row.host_node_id } : {}),
    ...(row.remote_session_id ? { remoteSessionId: row.remote_session_id } : {}),
    ...(row.fencing_token !== null && row.fencing_token !== undefined ? { fencingToken: row.fencing_token } : {}),
    updatedAt: now,
  };
  return { sessionId, event: { type: 'fleet.upserted', node } };
}

export function suspendTurnWithBridge(bridge: SessionTreeAndDurableBridge, input: SuspendTurnInput): TurnSuspensionRecord {
  bridge.flushStreamingDeltas();
  let rec: TurnSuspensionRecord | undefined;
  bridge.commitAtomic(() => {
    const sess = bridge.getSession(input.sessionId);
    if (!sess) throw noSuchChat();
    if (sess.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    rec = suspendTurnInDb(bridge.db, input);
    bridge.purgeSessionDeltaTracking(input.sessionId);
    const settledMsgs = settleStreamingMessagesInDb(bridge.db, input.sessionId, 'sent', rec.createdAt);
    const events: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = settledMsgs.map((message) => ({
      sessionId: rec!.sessionId,
      event: { type: 'message.upserted', message },
    }));
    events.push({
      sessionId: rec.sessionId,
      event: {
        type: 'turn.suspended',
        sessionId: rec.sessionId,
        ...(rec.turnId ? { turnId: rec.turnId } : {}),
        suspensionId: rec.id,
        reason: rec.reason,
        ...(rec.wakeAt !== undefined ? { wakeAt: rec.wakeAt } : {}),
        ...(rec.signalName ? { signalName: rec.signalName } : {}),
        at: rec.createdAt,
      },
    });
    const fleetEvent = buildFleetTransitionEventInDb(bridge.db, rec.sessionId, ['running'], 'waiting', rec.createdAt);
    if (fleetEvent) events.push(fleetEvent);
    return { events };
  });
  return rec!;
}

export function resumeSuspensionWithBridge(
  bridge: SessionTreeAndDurableBridge,
  suspensionId: string,
  opts?: { readonly resumedAt?: number | undefined; readonly resumedBy?: 'timer' | 'signal' | 'manual' | undefined; readonly signalName?: string | undefined },
): TurnSuspensionRecord | undefined {
  bridge.flushStreamingDeltas();
  let rec: TurnSuspensionRecord | undefined;
  bridge.commitAtomic(() => {
    const row = bridge.db.query<{ session_id: string; status: string }, [string]>(
      'SELECT session_id, status FROM turn_suspensions WHERE id = ?',
    ).get(suspensionId);
    if (!row || row.status !== 'suspended') return null;
    const sess = bridge.getSession(row.session_id);
    if (!sess || sess.status === 'closed') return null;
    rec = resumeSuspensionInDb(bridge.db, suspensionId, opts?.resumedAt);
    if (!rec) return null;
    const now = rec.resumedAt ?? Date.now();
    bridge.purgeSessionDeltaTracking(rec.sessionId);
    const settledMsgs = settleStreamingMessagesInDb(bridge.db, rec.sessionId, 'sent', now);
    const events: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = settledMsgs.map((message) => ({
      sessionId: rec!.sessionId,
      event: { type: 'message.upserted', message },
    }));
    events.push({
      sessionId: rec.sessionId,
      event: {
        type: 'turn.resumed',
        sessionId: rec.sessionId,
        ...(rec.turnId ? { turnId: rec.turnId } : {}),
        suspensionId: rec.id,
        ...(opts?.resumedBy ? { resumedBy: opts.resumedBy } : {}),
        ...(opts?.signalName ? { signalName: opts.signalName } : {}),
        ...(rec.resumedAt !== undefined ? { at: rec.resumedAt } : {}),
      },
    });
    const fleetEvent = buildFleetTransitionEventInDb(bridge.db, rec.sessionId, ['running', 'waiting'], 'idle', now);
    if (fleetEvent) events.push(fleetEvent);
    return { events };
  });
  return rec;
}

export function recordTurnSignalWithBridge(
  bridge: SessionTreeAndDurableBridge,
  input: RecordTurnSignalInput,
): { readonly signal: TurnSignalRecord; readonly deduplicated: boolean } {
  let res: { readonly signal: TurnSignalRecord; readonly deduplicated: boolean } | undefined;
  bridge.commitAtomic(() => {
    const sess = bridge.getSession(input.sessionId);
    if (sess?.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    res = recordTurnSignalInDb(bridge.db, input);
    if (res.deduplicated) return null;
    return {
      events: [{
        sessionId: res.signal.sessionId,
        event: {
          type: 'signal.delivered',
          sessionId: res.signal.sessionId,
          signalId: res.signal.id,
          signalName: res.signal.signalName,
          ...(res.signal.idempotencyKey ? { idempotencyKey: res.signal.idempotencyKey } : {}),
          at: res.signal.createdAt,
        },
      }],
    };
  });
  return res!;
}

export function appendMessageWithBridge(
  bridge: SessionTreeAndDurableBridge,
  input: Omit<MessageRecord, 'createdAt' | 'updatedAt'> & { readonly createdAt?: number | undefined; readonly updatedAt?: number | undefined },
): MessageRecord {
  let message: MessageRecord | undefined;
  bridge.commitAtomic(() => {
    const now = Date.now();
    const sess = bridge.getSession(input.sessionId);
    if (sess?.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const fallbackParentId = sess?.activeLeafId ?? newestMessagesInDb(bridge.db, input.sessionId).next().value?.id;
    const parentId = input.parentId ?? fallbackParentId;
    // As with `asNewestMessage`: the clock can have been set back since the one above.
    const above = parentId === undefined ? undefined
      : bridge.db.query<{ created_at: number }, [string, string]>('SELECT created_at FROM messages WHERE session_id = ? AND id = ?').get(input.sessionId, parentId);
    const createdAt = input.createdAt ?? Math.max(now, above?.created_at ?? 0);
    message = {
      ...input,
      ...(parentId ? { parentId } : {}),
      createdAt,
      updatedAt: input.updatedAt ?? Math.max(now, createdAt),
    };
    const events: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [
      { sessionId: message.sessionId, event: { type: 'message.upserted', message } },
    ];
    if (sess) {
      events.push({
        sessionId: message.sessionId,
        event: {
          type: 'session.updated',
          session: { ...sess, activeLeafId: message.id, updatedAt: now },
        },
      });
    }
    return {
      events,
      afterProjections: !sess
        ? () => {
            bridge.db.query('UPDATE sessions SET active_leaf_id = ?, updated_at = ? WHERE id = ?')
              .run(message!.id, now, message!.sessionId);
          }
        : undefined,
    };
  });
  return message!;
}

export function switchSessionBranchWithBridge(
  bridge: SessionTreeAndDurableBridge,
  sessionId: string,
  targetLeafId: string,
): SwitchSessionBranchResult {
  bridge.flushStreamingDeltas();
  let result: SwitchSessionBranchResult | undefined;
  bridge.commitAtomic(() => {
    const session = bridge.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status === 'closed' || session.status === 'suspended') throw new Error(whyNotIdle(session));
    const exists = bridge.db.query<{ id: string }, [string, string]>(
      'SELECT id FROM messages WHERE session_id = ? AND id = ?',
    ).get(sessionId, targetLeafId);
    if (!exists) throw noSuchMessage();
    bridge.purgeSessionDeltaTracking(sessionId);
    const previousLeafId = session.activeLeafId;
    const now = Date.now();
    settleStreamingMessagesInDb(bridge.db, sessionId, 'cancelled', now);
    result = { ...(previousLeafId ? { previousLeafId } : {}), activeLeafId: targetLeafId };
    return {
      events: [{
        sessionId,
        event: {
          type: 'session.updated',
          session: { ...session, activeLeafId: targetLeafId, updatedAt: now },
          branchSwitched: true,
        },
      }],
    };
  });
  return result!;
}
