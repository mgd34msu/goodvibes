import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import {
  isTerminalContractStatus,
  LAUNCHING_ATTEMPT,
  MAX_PENDING_LAUNCH_BUFFERS,
  PENDING_LAUNCH_BUFFER_TTL_MS,
  rowToAttempt,
  safeParseJson,
  type AttemptPatch,
  type BufferedPostTurn,
  type BufferedSessionPatch,
  type ContractAttemptRecord,
  type ContractPostTurnInput,
  type OpenAttempt,
  type PendingSessionAttemptPatch,
  type RawAttemptRow,
} from './types.ts';

export class ContractAttemptStore {
  private readonly expectedLaunchSessions = new Map<string, number>();
  private activeLaunchCount = 0;
  private readonly inflightPostTurnReplays = new Map<string, Promise<ContractAttemptRecord | null>>();

  constructor(
    private readonly db: Database,
    private readonly getSessionProjectId: ((sessionId: string) => string | undefined) | undefined,
    private readonly onPostTurn: (input: ContractPostTurnInput) => Promise<ContractAttemptRecord | null>,
    private readonly pendingSessionPatches: Map<string, BufferedSessionPatch>,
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
    readonly answer?: string | undefined;
    readonly diffStat?: string | undefined;
    readonly unifiedDiff?: string | undefined;
    readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
    readonly score?: number | undefined;
  }): ContractAttemptRecord {
    const id = `att_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    const summary = redactLocalText(input.summary.trim());
    const answer = input.answer !== undefined ? redactLocalText(input.answer) : null;
    const diffStat = input.diffStat !== undefined ? redactLocalText(input.diffStat) : null;
    const unifiedDiff = input.unifiedDiff !== undefined ? redactLocalText(input.unifiedDiff) : null;
    const verStatus = input.verificationStatus ?? 'pending';
    const createdAt = Date.now();
    const row = this.db.transaction(() => {
      const exists = this.db.query<{ id: string; project_id: string; status: string; expected_artifacts_json: string | null }, [string]>(
        'SELECT id, project_id, status, expected_artifacts_json FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
      if (exists.status === 'cancelled') {
        throw new Error(`Contract "${input.contractId}" is cancelled and cannot add attempts`);
      }
      if (exists.status === 'completed') {
        throw new Error(`Contract "${input.contractId}" is already completed and cannot add attempts`);
      }
      const parsedExpected = safeParseJson<unknown>(exists.expected_artifacts_json, []);
      const expectedArtifacts = Array.isArray(parsedExpected)
        ? parsedExpected.filter((x): x is string => typeof x === 'string')
        : [];
      if (
        input.verificationStatus === 'passed'
        && (expectedArtifacts.length > 0 || input.worktreePath !== undefined || input.branchName !== undefined)
      ) {
        throw new Error(
          'Forbidden: cannot self-certify verificationStatus="passed" when contract has expectedArtifacts or a worktree; run contracts.verifyAttempt or verifyExecutionProof instead',
        );
      }
      if (input.sessionId) {
        if (this.getSessionProjectId) {
          const sessionProjectId = this.getSessionProjectId(input.sessionId)?.trim();
          if (!sessionProjectId || sessionProjectId !== exists.project_id) {
            throw new Error(
              `Forbidden: session "${redactLocalText(input.sessionId)}" does not belong to contract project "${exists.project_id}"`,
            );
          }
        }
        const existingOwner = this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_contract_attempts WHERE session_id = ?',
        ).get(input.sessionId);
        if (existingOwner) {
          throw new Error(`Forbidden: session "${redactLocalText(input.sessionId)}" is already bound to attempt "${existingOwner.id}"`);
        }
      }
      this.db.query(`
        INSERT INTO mod_contract_attempts (
          id, contract_id, label, driver_id, model, session_id, worktree_path, project_folder, branch_name,
          summary, answer, diff_stat, unified_diff, verification_status, score, winner, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        id,
        input.contractId,
        label,
        input.driverId,
        input.model ?? null,
        input.sessionId ?? null,
        input.worktreePath ?? null,
        input.projectFolder ?? null,
        input.branchName ?? null,
        summary,
        answer,
        diffStat,
        unifiedDiff,
        verStatus,
        input.score ?? null,
        createdAt,
      );
      return this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(id)!;
    }).immediate();
    return rowToAttempt(row);
  }

  private pruneExpiredLaunchBuffers(now = Date.now()): void {
    const cutoff = now - PENDING_LAUNCH_BUFFER_TTL_MS;
    for (const [sid, registeredAt] of this.expectedLaunchSessions) {
      if (registeredAt < cutoff) this.expectedLaunchSessions.delete(sid);
    }
    for (const [sid, entry] of this.pendingPostTurns) {
      if (entry.bufferedAt < cutoff) this.pendingPostTurns.delete(sid);
    }
    for (const [sid, entry] of this.pendingSessionPatches) {
      if (entry.bufferedAt < cutoff) this.pendingSessionPatches.delete(sid);
    }
  }

  /**
   * Pre-register a sessionId created specifically for a contract attempt so early post-turn
   * completions arriving before `bindAttemptSession` can be safely buffered with a short TTL.
   */
  registerExpectedContractSession(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    const now = Date.now();
    this.pruneExpiredLaunchBuffers(now);
    this.expectedLaunchSessions.delete(trimmed);
    this.expectedLaunchSessions.set(trimmed, now);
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
        for (const sid of [...this.pendingSessionPatches.keys()]) {
          if (!this.expectedLaunchSessions.has(sid)) {
            this.pendingSessionPatches.delete(sid);
          }
        }
      }
    };
  }

  isExpectedLaunchSession(sessionId: string, now = Date.now()): boolean {
    this.pruneExpiredLaunchBuffers(now);
    return this.expectedLaunchSessions.has(sessionId) || this.activeLaunchCount > 0;
  }

  sanitizePostTurnForBuffer(input: ContractPostTurnInput): ContractPostTurnInput {
    return {
      sessionId: input.sessionId,
      status: input.status,
      content: redactLocalText(input.content),
      ...(input.projectPath !== undefined ? { projectPath: redactLocalText(input.projectPath) } : {}),
      ...(input.touchedPaths !== undefined ? { touchedPaths: input.touchedPaths.map((p) => redactLocalText(p)) } : {}),
      ...(input.expectedDigests !== undefined ? { expectedDigests: input.expectedDigests } : {}),
    };
  }

  private sanitizeSessionPatch(patch: PendingSessionAttemptPatch): PendingSessionAttemptPatch {
    return {
      ...(patch.summary !== undefined ? { summary: redactLocalText(patch.summary) } : {}),
      ...(patch.answer !== undefined ? { answer: redactLocalText(patch.answer) } : {}),
      ...(patch.diffStat !== undefined ? { diffStat: redactLocalText(patch.diffStat) } : {}),
      ...(patch.unifiedDiff !== undefined ? { unifiedDiff: redactLocalText(patch.unifiedDiff) } : {}),
      ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
      ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
      ...(patch.verificationStatus !== undefined ? { verificationStatus: patch.verificationStatus } : {}),
    };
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
        if (!sessionProjectId || sessionProjectId !== existing.project_id) {
          throw new Error(
            `Forbidden: session "${redactLocalText(sessionId)}" does not belong to contract project "${existing.project_id}"`,
          );
        }
      }
      const conflictingOwner = this.db.query<{ id: string }, [string, string]>(
        'SELECT id FROM mod_contract_attempts WHERE session_id = ? AND id != ?',
      ).get(sessionId, attemptId);
      if (conflictingOwner) {
        throw new Error(`Forbidden: session "${redactLocalText(sessionId)}" is already bound to attempt "${conflictingOwner.id}"`);
      }
      this.db.query(
        'UPDATE mod_contract_attempts SET session_id = ?, goes_on = 1, summary = COALESCE(?, summary) WHERE id = ?',
      ).run(sessionId, summary !== undefined ? redactLocalText(summary) : null, attemptId);
      this.db.query(
        "UPDATE mod_contracts SET status = 'running', updated_at = ? WHERE status = 'failed' AND id = (SELECT contract_id FROM mod_contract_attempts WHERE id = ?)",
      ).run(Date.now(), attemptId);
      return true;
    }).immediate();
    if (!bound) return undefined;
    this.expectedLaunchSessions.delete(sessionId);
    this.pruneExpiredLaunchBuffers();
    const buffered = this.pendingSessionPatches.get(sessionId);
    if (buffered) {
      this.pendingSessionPatches.delete(sessionId);
      this.updateAttemptBySession(sessionId, buffered.patch);
    }
    this.triggerBufferedPostTurnReplay(sessionId);
    const row = this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(attemptId);
    return row ? rowToAttempt(row) : undefined;
  }

  updateAttempt(attemptId: string, patch: AttemptPatch): boolean {
    const existing = this.db.query<{ id: string; status: string }, [string]>(
      'SELECT a.id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.id = ?',
    ).get(attemptId);
    if (!existing || isTerminalContractStatus(existing.status)) return false;
    const clearHeadSha = patch.verificationStatus === 'pending' || patch.verificationStatus === 'failed' ? 1 : 0;
    return this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          diff_stat = COALESCE(?, diff_stat),
          unified_diff = COALESCE(?, unified_diff),
          worktree_path = COALESCE(?, worktree_path),
          project_folder = COALESCE(?, project_folder),
          branch_name = COALESCE(?, branch_name),
          verification_status = COALESCE(?, verification_status),
          verified_head_sha = CASE WHEN ? = 1 THEN NULL ELSE verified_head_sha END
      WHERE id = ?
    `).run(
      patch.summary !== undefined ? redactLocalText(patch.summary) : null,
      patch.answer !== undefined ? redactLocalText(patch.answer) : null,
      patch.diffStat !== undefined ? redactLocalText(patch.diffStat) : null,
      patch.unifiedDiff !== undefined ? redactLocalText(patch.unifiedDiff) : null,
      patch.worktreePath ?? null,
      patch.projectFolder ?? null,
      patch.branchName ?? null,
      patch.verificationStatus ?? null,
      clearHeadSha,
      attemptId,
    ).changes > 0;
  }

  updateAttemptBySession(sessionId: string, patch: PendingSessionAttemptPatch): boolean {
    const existing = this.db.query<{ id: string; status: string }, [string]>(
      'SELECT a.id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.session_id = ?',
    ).get(sessionId);
    if (!existing) {
      // Only buffer early post-turn completions for explicitly expected or active contract launches
      const now = Date.now();
      if (!this.isExpectedLaunchSession(sessionId, now)) {
        return false;
      }
      const prev = this.pendingSessionPatches.get(sessionId)?.patch;
      const safePatch = this.sanitizeSessionPatch(patch);
      this.pendingSessionPatches.delete(sessionId);
      this.pendingSessionPatches.set(sessionId, {
        bufferedAt: now,
        patch: {
          ...(prev?.summary !== undefined ? { summary: prev.summary } : {}),
          ...(prev?.answer !== undefined ? { answer: prev.answer } : {}),
          ...(prev?.diffStat !== undefined ? { diffStat: prev.diffStat } : {}),
          ...(prev?.unifiedDiff !== undefined ? { unifiedDiff: prev.unifiedDiff } : {}),
          ...(prev?.worktreePath !== undefined ? { worktreePath: prev.worktreePath } : {}),
          ...(prev?.branchName !== undefined ? { branchName: prev.branchName } : {}),
          ...(prev?.verificationStatus !== undefined ? { verificationStatus: prev.verificationStatus } : {}),
          ...(safePatch.summary !== undefined ? { summary: safePatch.summary } : {}),
          ...(safePatch.answer !== undefined ? { answer: safePatch.answer } : {}),
          ...(safePatch.diffStat !== undefined ? { diffStat: safePatch.diffStat } : {}),
          ...(safePatch.unifiedDiff !== undefined ? { unifiedDiff: safePatch.unifiedDiff } : {}),
          ...(safePatch.worktreePath !== undefined ? { worktreePath: safePatch.worktreePath } : {}),
          ...(safePatch.branchName !== undefined ? { branchName: safePatch.branchName } : {}),
          ...(safePatch.verificationStatus !== undefined ? { verificationStatus: safePatch.verificationStatus } : {}),
        },
      });
      while (this.pendingSessionPatches.size > MAX_PENDING_LAUNCH_BUFFERS) {
        const oldest = this.pendingSessionPatches.keys().next().value;
        if (oldest === undefined) break;
        this.pendingSessionPatches.delete(oldest);
      }
      return false;
    }
    if (isTerminalContractStatus(existing.status)) return false;
    const clearHeadSha = patch.verificationStatus === 'pending' || patch.verificationStatus === 'failed' ? 1 : 0;
    this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          diff_stat = COALESCE(?, diff_stat),
          unified_diff = COALESCE(?, unified_diff),
          worktree_path = COALESCE(?, worktree_path),
          branch_name = COALESCE(?, branch_name),
          verification_status = COALESCE(?, verification_status),
          verified_head_sha = CASE WHEN ? = 1 THEN NULL ELSE verified_head_sha END
      WHERE id = ?
    `).run(
      patch.summary !== undefined ? redactLocalText(patch.summary) : null,
      patch.answer !== undefined ? redactLocalText(patch.answer) : null,
      patch.diffStat !== undefined ? redactLocalText(patch.diffStat) : null,
      patch.unifiedDiff !== undefined ? redactLocalText(patch.unifiedDiff) : null,
      patch.worktreePath ?? null,
      patch.branchName ?? null,
      patch.verificationStatus ?? null,
      clearHeadSha,
      existing.id,
    );
    return true;
  }

  dispose(): void {
    this.activeLaunchCount = 0;
    this.expectedLaunchSessions.clear();
    this.pendingSessionPatches.clear();
    this.pendingPostTurns.clear();
    this.inflightPostTurnReplays.clear();
  }
}
