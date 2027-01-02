import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { settleContract } from './budget.ts';
import {
  isTerminalContractStatus,
  LAUNCHING_ATTEMPT,
  MAX_PENDING_LAUNCH_BUFFERS,
  PENDING_LAUNCH_BUFFER_TTL_MS,
  rowToAttempt,
  type AttemptPatch,
  type BufferedPostTurn,
  type ContractAttemptRecord,
  type ContractPostTurnInput,
  type OpenAttempt,
  type RawAttemptRow,
} from './types.ts';
import { assertNotOver, CHAT_HAS_ATTEMPT, CHAT_OF_OTHER_PROJECT, noSuchContract } from './contract-messages.ts';

export class ContractAttemptStore {
  private readonly expectedLaunchSessions = new Map<string, { readonly at: number; readonly contractId: string }>();
  private activeLaunchCount = 0;
  private readonly inflightPostTurnReplays = new Map<string, Promise<ContractAttemptRecord | null>>();

  constructor(
    private readonly db: Database,
    private readonly getSessionProjectId: ((sessionId: string) => string | undefined) | undefined,
    private readonly onPostTurn: (input: ContractPostTurnInput) => Promise<ContractAttemptRecord | null>,
    readonly pendingPostTurns: Map<string, BufferedPostTurn>,
  ) {}

  addAttempt(input: {
    readonly contractId: string;
    readonly label: string;
    readonly driverId: string;
    readonly model?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly worktreePath?: string | undefined;
    readonly projectFolder?: string | undefined;
    readonly branchName?: string | undefined;
    readonly summary: string;
  }): ContractAttemptRecord {
    const id = `att_${randomUUID().slice(0, 10)}`;
    const row = this.db.transaction(() => {
      const exists = this.db.query<{ project_id: string; status: string }, [string]>('SELECT project_id, status FROM mod_contracts WHERE id = ?').get(input.contractId);
      if (!exists) throw noSuchContract();
      assertNotOver(exists.status);
      if (input.sessionId) {
        if (this.getSessionProjectId) {
          const sessionProjectId = this.getSessionProjectId(input.sessionId)?.trim();
          if (!sessionProjectId || sessionProjectId !== exists.project_id) throw new Error(CHAT_OF_OTHER_PROJECT);
        }
        const existingOwner = this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_contract_attempts WHERE session_id = ?',
        ).get(input.sessionId);
        if (existingOwner) throw new Error(CHAT_HAS_ATTEMPT);
      }
      this.db.query(`
        INSERT INTO mod_contract_attempts (
          id, contract_id, label, driver_id, model, session_id, worktree_path, project_folder, branch_name, summary, verification_status, winner, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)
      `).run(
        id,
        input.contractId,
        input.label.trim(),
        input.driverId,
        input.model ?? null,
        input.sessionId ?? null,
        input.worktreePath ?? null,
        input.projectFolder ?? null,
        input.branchName ?? null,
        input.summary.trim(),
        Date.now(),
      );
      return this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(id)!;
    }).immediate();
    return rowToAttempt(row);
  }

  private pruneExpiredLaunchBuffers(now = Date.now()): void {
    const cutoff = now - PENDING_LAUNCH_BUFFER_TTL_MS;
    for (const [sid, expected] of this.expectedLaunchSessions) {
      if (expected.at < cutoff) this.expectedLaunchSessions.delete(sid);
    }
    for (const [sid, entry] of this.pendingPostTurns) {
      if (entry.bufferedAt < cutoff) this.pendingPostTurns.delete(sid);
    }
  }

  /**
   * Pre-register a sessionId created specifically for a contract attempt so early post-turn
   * completions arriving before `bindAttemptSession` can be safely buffered with a short TTL.
   */
  registerExpectedContractSession(sessionId: string, contractId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    const now = Date.now();
    this.pruneExpiredLaunchBuffers(now);
    this.expectedLaunchSessions.delete(trimmed);
    this.expectedLaunchSessions.set(trimmed, { at: now, contractId });
    while (this.expectedLaunchSessions.size > MAX_PENDING_LAUNCH_BUFFERS) {
      const oldest = this.expectedLaunchSessions.keys().next().value;
      if (oldest === undefined) break;
      this.expectedLaunchSessions.delete(oldest);
    }
  }

  /**
   * Mark an in-flight `contracts.run` launch window. When all active launches finish,
   * any unclaimed transient buffers for non-expected sessions are purged immediately.
   */
  beginContractLaunch(): () => void {
    this.activeLaunchCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeLaunchCount = Math.max(0, this.activeLaunchCount - 1);
      if (this.activeLaunchCount === 0) {
        this.pruneExpiredLaunchBuffers();
        for (const sid of [...this.pendingPostTurns.keys()]) {
          if (!this.expectedLaunchSessions.has(sid)) {
            this.pendingPostTurns.delete(sid);
          }
        }
      }
    };
  }

  isExpectedLaunchSession(sessionId: string, now = Date.now()): boolean {
    this.pruneExpiredLaunchBuffers(now);
    return this.expectedLaunchSessions.has(sessionId) || this.activeLaunchCount > 0;
  }

  private triggerBufferedPostTurnReplay(sessionId: string): boolean {
    this.pruneExpiredLaunchBuffers();
    const bufferedEntry = this.pendingPostTurns.get(sessionId);
    if (!bufferedEntry) return false;
    this.pendingPostTurns.delete(sessionId);
    const replay = this.onPostTurn(bufferedEntry.input);
    const tracked = replay.finally(() => {
      if (this.inflightPostTurnReplays.get(sessionId) === tracked) {
        this.inflightPostTurnReplays.delete(sessionId);
      }
    });
    void tracked.catch(() => {});
    this.inflightPostTurnReplays.set(sessionId, tracked);
    return true;
  }

  /**
   * Await completion of any buffered early `onPostTurn` replay (including `diffWorktree` and
   * `verifyWorkspaceArtifacts`) triggered when `sessionId` was bound to an attempt.
   */
  async flushPendingPostTurn(sessionId: string): Promise<ContractAttemptRecord | null> {
    const inflight = this.inflightPostTurnReplays.get(sessionId);
    if (inflight) {
      return inflight;
    }
    this.pruneExpiredLaunchBuffers();
    const bufferedEntry = this.pendingPostTurns.get(sessionId);
    if (bufferedEntry) {
      this.pendingPostTurns.delete(sessionId);
      return this.onPostTurn(bufferedEntry.input);
    }
    return this.getAttemptBySession(sessionId);
  }

  getAttempt(attemptId: string): ContractAttemptRecord | null {
    const row = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE id = ?',
    ).get(attemptId);
    return row ? rowToAttempt(row) : null;
  }

  getAttemptBySession(sessionId: string): ContractAttemptRecord | null {
    const row = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE session_id = ?',
    ).get(sessionId);
    return row ? rowToAttempt(row) : null;
  }

  /** The contract whose attempt a session was started for, also while it isn't bound to the attempt yet. */
  contractOfSession(sessionId: string): string | undefined {
    return this.expectedLaunchSessions.get(sessionId)?.contractId
      ?? this.db.query<{ contract_id: string }, [string]>('SELECT contract_id FROM mod_contract_attempts WHERE session_id = ?').get(sessionId)?.contract_id;
  }

  listOpenAttempts(): OpenAttempt[] {
    return this.db.query<
      { id: string; contract_id: string; session_id: string | null; worktree_path: string | null; goes_on: number },
      [string]
    >(`
      SELECT a.id, a.contract_id, a.session_id, a.worktree_path, a.goes_on
      FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id
      WHERE a.verification_status = 'pending' AND c.status NOT IN ('completed', 'cancelled')
        AND (a.session_id IS NOT NULL OR a.summary = ?)
      ORDER BY a.created_at ASC, a.rowid ASC
    `).all(LAUNCHING_ATTEMPT).map((a) => ({
      id: a.id,
      contractId: a.contract_id,
      ...(a.session_id !== null ? { sessionId: a.session_id } : {}),
      ...(a.worktree_path !== null ? { worktreePath: a.worktree_path } : {}),
      goesOn: a.goes_on === 1,
    }));
  }

  bindAttemptSession(attemptId: string, sessionId: string, summary?: string): ContractAttemptRecord | undefined {
    const bound = this.db.transaction(() => {
      const existing = this.db.query<{ id: string; project_id: string; status: string }, [string]>(
        'SELECT a.id, c.project_id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.id = ?',
      ).get(attemptId);
      if (!existing || isTerminalContractStatus(existing.status)) return false;
      if (this.getSessionProjectId) {
        const sessionProjectId = this.getSessionProjectId(sessionId)?.trim();
        if (!sessionProjectId || sessionProjectId !== existing.project_id) throw new Error(CHAT_OF_OTHER_PROJECT);
      }
      const conflictingOwner = this.db.query<{ id: string }, [string, string]>(
        'SELECT id FROM mod_contract_attempts WHERE session_id = ? AND id != ?',
      ).get(sessionId, attemptId);
      if (conflictingOwner) throw new Error(CHAT_HAS_ATTEMPT);
      this.db.query(
        'UPDATE mod_contract_attempts SET session_id = ?, goes_on = 1, summary = COALESCE(?, summary) WHERE id = ?',
      ).run(sessionId, summary ?? null, attemptId);
      this.db.query(
        "UPDATE mod_contracts SET status = 'running', updated_at = ? WHERE status IN ('failed', 'stopped') AND id = (SELECT contract_id FROM mod_contract_attempts WHERE id = ?)",
      ).run(Date.now(), attemptId);
      return true;
    }).immediate();
    if (!bound) return undefined;
    this.expectedLaunchSessions.delete(sessionId);
    this.pruneExpiredLaunchBuffers();
    this.triggerBufferedPostTurnReplay(sessionId);
    const row = this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(attemptId);
    return row ? rowToAttempt(row) : undefined;
  }

  updateAttempt(attemptId: string, patch: AttemptPatch): boolean {
    const existing = this.db.query<{ contract_id: string; status: string }, [string]>(
      'SELECT a.contract_id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.id = ?',
    ).get(attemptId);
    if (!existing || isTerminalContractStatus(existing.status)) return false;
    const isNew = patch.verificationStatus !== undefined;
    const isChanged = this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          diff_stat = COALESCE(?, diff_stat),
          unified_diff = COALESCE(?, unified_diff),
          worktree_path = COALESCE(?, worktree_path),
          project_folder = COALESCE(?, project_folder),
          branch_name = COALESCE(?, branch_name),
          verification_status = COALESCE(?, verification_status),
          failure_reason = CASE WHEN ? THEN NULL ELSE failure_reason END,
          criteria_check = CASE WHEN ? THEN NULL ELSE criteria_check END,
          criteria_error = CASE WHEN ? THEN NULL ELSE criteria_error END,
          verified_head_sha = CASE WHEN ? THEN NULL ELSE verified_head_sha END
      WHERE id = ?
    `).run(
      patch.summary ?? null,
      patch.answer ?? null,
      patch.diffStat ?? null,
      patch.unifiedDiff ?? null,
      patch.worktreePath ?? null,
      patch.projectFolder ?? null,
      patch.branchName ?? null,
      patch.verificationStatus ?? null,
      isNew,
      isNew,
      isNew,
      isNew,
      attemptId,
    ).changes > 0;
    // It is at work again, or could not be started at all.
    if (isNew) settleContract(this.db, existing.contract_id);
    return isChanged;
  }

  dispose(): void {
    this.activeLaunchCount = 0;
    this.expectedLaunchSessions.clear();
    this.pendingPostTurns.clear();
    this.inflightPostTurnReplays.clear();
  }
}
