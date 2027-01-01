import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { firstChars, type ListPage } from '@goodvibes/contracts';
import { onceAfterImport, runSchemaMigrations } from '@goodvibes/kernel';
import { canGoOn } from './attempt-resume.ts';
import { MOD_CONTRACTS_MIGRATIONS } from './migrations.ts';
import { allAttempts, attemptsPage, contractsPage } from './pages.ts';
import {
  changedFinalAcceptancePolicy,
  createAcceptancePolicySnapshot,
  type AcceptancePolicySnapshot,
  type ContractStakes,
  type WorkspaceArtifactProof,
} from './evidence.ts';
import {
  attemptWorkFolder,
  canonicalizeExistingDir,
  resolveRequireOsContainment,
} from './git-helpers.ts';
import { ContractAttemptStore } from './engine-attempts.ts';
import { settleContract } from './budget.ts';
import { refusedResult, type RefusedResult } from './refusal.ts';
import {
  isFixRoundBudgetExhausted,
  isPastFixing,
  isTerminalContractStatus,
  rowToContract,
  safeParseJson,
  StaleVerificationError,
  toStructuredCriteria,
  type AttemptPatch,
  type BufferedPostTurn,
  type BufferedSessionPatch,
  type ContractAmendmentRecord,
  type ContractAttemptRecord,
  type ContractAttemptSessions,
  type ContractCheckReceipt,
  type ContractDetailRecord,
  type ContractEngineOptions,
  type ContractPostTurnInput,
  type ContractProofRecord,
  type ContractStatus,
  type ContractTaskRecord,
  type ContractTaskStatus,
  type ContractVerificationSnapshot,
  type ContractWorktreeProvisioner,
  type OpenAttempt,
  type PendingSessionAttemptPatch,
  type PickWinnerResult,
  type RawContractRow,
  type StructuredCriterion,
  type VerifyAttemptOptions,
  type VerifyAttemptResult,
  type WorkContractRecord,
} from './types.ts';
import {
  onPostTurnImpl,
  pickWinnerImpl,
  pickWinnerWithMergeImpl,
  verifyAttemptImpl,
  verifyExecutionProofImpl,
  verifyManagedWorktreeStateImpl,
  verifyWorktreeAttemptArtifactsImpl,
  type ContractVerificationHost,
} from './verification.ts';
import { assertInOrder } from './task-order.ts';
import { assertNotOver, CHANGED_WHILE_CHECKED, noSuchContract, OTHER_FOLDER, PROJECT_GONE } from './contract-messages.ts';

export class ContractEngine {
  private readonly pendingSessionPatches = new Map<string, BufferedSessionPatch>();
  private readonly pendingPostTurns = new Map<string, BufferedPostTurn>();
  private readonly attempts: ContractAttemptStore;
  private generation = 0;
  private readonly inFlightWinnerPicks = new Map<string, Promise<void>>();
  private readonly attemptMutationEpoch = new Map<string, number>();
  private readonly attemptWorkQueues = new Map<string, Promise<unknown>>();
  private readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  private readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  private readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  private readonly requireOsContainment?: boolean | (() => boolean) | undefined;

  private readonly attemptSessions?: ContractAttemptSessions | undefined;

  /** A contract, or one of its tasks or attempts, is no longer as it was. */
  onChanged: ((contractId: string) => void) | undefined;
  private readonly changedContracts = new Set<string>();

  /** The result of an attempt was refused. */
  onRefused: ((refused: RefusedResult) => void) | undefined;

  constructor(private readonly db: Database, options?: ContractEngineOptions) {
    this.attemptSessions = options?.attemptSessions;
    this.worktreeProvisioner = options?.worktreeProvisioner;
    this.resolveProjectPath = options?.resolveProjectPath;
    this.getSessionProjectId = options?.getSessionProjectId;
    this.requireOsContainment = options?.requireOsContainment;
    runSchemaMigrations(this.db, 'mod-contracts', MOD_CONTRACTS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    this.attempts = new ContractAttemptStore(
      this.db,
      this.getSessionProjectId,
      (input) => this.onPostTurn(input),
      this.pendingSessionPatches,
      this.pendingPostTurns,
    );
  }

  /** Says once that a contract changed, after everything that is written along with it. */
  private noteChange(contractId: string | undefined): void {
    if (!this.onChanged || contractId === undefined) return;
    this.changedContracts.add(contractId);
    if (this.changedContracts.size > 1) return;
    queueMicrotask(() => {
      const changed = [...this.changedContracts];
      this.changedContracts.clear();
      for (const id of changed) this.onChanged?.(id);
    });
  }

  private noteAttemptChange(attemptId: string): void {
    if (!this.onChanged) return;
    this.noteChange(this.db.query<{ contract_id: string }, [string]>('SELECT contract_id FROM mod_contract_attempts WHERE id = ?').get(attemptId)?.contract_id);
  }

  /** The session of an attempt was paused, resumed or bound; other sessions are no concern of a contract. */
  noteSessionChange(sessionId: string): void {
    if (!this.onChanged) return;
    this.noteChange(this.db.query<{ contract_id: string }, [string]>('SELECT contract_id FROM mod_contract_attempts WHERE session_id = ?').get(sessionId)?.contract_id);
  }

  createContract(input: {
    readonly projectId: string;
    readonly title: string;
    readonly goal: string;
    readonly criteria?: readonly string[] | undefined;
    readonly expectedArtifacts?: readonly string[] | undefined;
    readonly stakes?: ContractStakes | undefined;
    readonly locked?: boolean | undefined;
    readonly maxFixRounds?: number | undefined;
  }): WorkContractRecord {
    const id = `ctr_${randomUUID().slice(0, 10)}`;
    const title = input.title.trim();
    const goal = input.goal.trim();
    if (!title || !goal) throw new Error('Contract title and goal are required');
    const criteria = (input.criteria ?? []).map((c) => c.trim()).filter(Boolean);
    const expectedArtifacts = [...new Set((input.expectedArtifacts ?? []).map((p) => p.trim()).filter(Boolean))];
    const structuredCriteria: StructuredCriterion[] = criteria.map((text, idx) => ({
      id: `crit_${idx + 1}`,
      text,
      origin: 'initial',
      disposition: 'judged',
      status: 'unread',
    }));
    const stakes: ContractStakes = input.stakes === 'critical' ? 'critical' : 'high';
    const locked = input.locked ? 1 : 0;
    const maxFixRounds = Math.max(0, Math.min(10, Math.floor(input.maxFixRounds ?? 3)));
    const now = Date.now();
    this.db.query(`
      INSERT INTO mod_contracts (
        id, project_id, title, goal, criteria_json, criteria_structured_json, expected_artifacts_json,
        stakes, locked, fix_rounds, max_fix_rounds, status, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'draft', ?, ?)
    `).run(
      id,
      input.projectId,
      title,
      goal,
      JSON.stringify(criteria),
      JSON.stringify(structuredCriteria),
      expectedArtifacts.length > 0 ? JSON.stringify(expectedArtifacts) : null,
      stakes,
      locked,
      maxFixRounds,
      now,
      now,
    );
    this.noteChange(id);
    return this.getContract(id)!;
  }

  /** The contracts from the one changed last on, page by page. */
  listContracts(wanted: Parameters<typeof contractsPage>[1]): ListPage<WorkContractRecord> {
    return contractsPage(this.db, wanted);
  }

  /** A contract by itself, for whoever doesn't need its tasks, attempts and checks. */
  getContract(contractId: string): WorkContractRecord | null {
    const row = this.db.query<RawContractRow, [string]>('SELECT * FROM mod_contracts WHERE id = ?').get(contractId);
    return row && rowToContract(row);
  }

  /** The attempts of a contract from the oldest on, page by page. */
  listAttempts(contractId: string, cursor: string): ListPage<ContractAttemptRecord> {
    const { items, nextCursor } = attemptsPage(this.db, contractId, cursor);
    return { items: this.withPauses(items), nextCursor };
  }

  private withPauses(attempts: readonly ContractAttemptRecord[]): ContractAttemptRecord[] {
    return attempts.map((attempt) => (
      attempt.verificationStatus === 'pending' && attempt.sessionId !== undefined && this.attemptSessions?.isPaused(attempt.sessionId)
        ? { ...attempt, isPaused: true as const }
        : attempt
    ));
  }

  private listTasks(contractId: string): ContractTaskRecord[] {
    return this.db.query<
      { id: string; contract_id: string; title: string; depends_on_json: string; status: string; session_id: string | null; evidence: string | null; updated_at: number },
      [string]
    >('SELECT * FROM mod_contract_tasks WHERE contract_id = ? ORDER BY rowid ASC').all(contractId).map((t) => {
      const depsRaw = safeParseJson<unknown>(t.depends_on_json, []);
      const dependsOn = Array.isArray(depsRaw) ? depsRaw.filter((x): x is string => typeof x === 'string') : [];
      return {
        id: t.id,
        contractId: t.contract_id,
        title: t.title,
        dependsOn,
        status: t.status as ContractTaskStatus,
        ...(t.session_id !== null ? { sessionId: t.session_id } : {}),
        ...(t.evidence !== null ? { evidence: t.evidence } : {}),
        updatedAt: t.updated_at,
      };
    });
  }

  /** A contract and all that belongs to it: every attempt with its answer and its changes. */
  getContractDetail(contractId: string): ContractDetailRecord | null {
    const about = this.aboutContract(contractId);
    return about && { ...about, attempts: this.withPauses(allAttempts(this.db, contractId)) };
  }

  /** The same with the first page of its attempts. `listAttempts` has the others. */
  openContract(contractId: string): (ContractDetailRecord & { readonly nextAttempts?: string | undefined }) | null {
    const about = this.aboutContract(contractId);
    if (!about) return null;
    const { items, nextCursor } = this.listAttempts(contractId, '');
    return { ...about, attempts: [...items], nextAttempts: nextCursor };
  }

  private aboutContract(contractId: string): Omit<ContractDetailRecord, 'attempts'> | null {
    const contract = this.getContract(contractId);
    return contract && {
      contract,
      tasks: this.listTasks(contractId),
      checks: this.listChecks(contractId),
      amendments: this.listAmendments(contractId),
      proofs: this.listProofs(contractId),
    };
  }

  updateCriteriaStatuses(contractId: string, status: 'met' | 'unmet'): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ status: string; criteria_json: string; criteria_structured_json: string | null }, [string]>(
        'SELECT status, criteria_json, criteria_structured_json FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!row || isTerminalContractStatus(row.status)) return false;
      const parsedCriteria = safeParseJson<unknown>(row.criteria_json, []);
      const criteria = Array.isArray(parsedCriteria)
        ? parsedCriteria.filter((x): x is string => typeof x === 'string')
        : [];
      const structured = toStructuredCriteria(criteria, row.criteria_structured_json);
      const updated: StructuredCriterion[] = structured.map((c) =>
        c.disposition === 'judged' ? { ...c, status } : c,
      );
      this.noteChange(contractId);
      return this.db.query("UPDATE mod_contracts SET criteria_structured_json = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'completed')")
        .run(JSON.stringify(updated), Date.now(), contractId).changes > 0;
    }).immediate();
  }

  updateStatus(contractId: string, status: ContractStatus): boolean {
    if (status === 'completed') return false;
    return this.db.transaction(() => {
      const existing = this.db.query<{
        status: string;
        fix_rounds: number | null;
        max_fix_rounds: number | null;
      }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!existing) return false;
      if (isTerminalContractStatus(existing.status)) return false;
      if (
        status !== 'cancelled'
        && isFixRoundBudgetExhausted(existing.status, existing.fix_rounds, existing.max_fix_rounds)
      ) {
        return false;
      }
      this.noteChange(contractId);
      return this.db.query("UPDATE mod_contracts SET status = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'completed')")
        .run(status, Date.now(), contractId).changes > 0;
    }).immediate();
  }

  /** Calls a contract off with its attempts at work. One that is being taken goes into the project first. False when the contract was over by then. */
  async cancel(contractId: string, why: string): Promise<boolean> {
    while (this.inFlightWinnerPicks.has(contractId)) await this.inFlightWinnerPicks.get(contractId);
    const isCancelled = this.updateStatus(contractId, 'cancelled');
    if (isCancelled) await this.stopAttempts(contractId, why);
    return isCancelled;
  }

  /** The chats of its attempts stay, with their worktrees, and so does its card on the board. */
  async deleteContract(contractId: string): Promise<boolean> {
    await this.cancel(contractId, 'Stopped, because the contract was deleted.');
    return this.db.transaction(() => {
      this.db.query('UPDATE mod_kanban_cards SET contract_id = NULL WHERE contract_id = ?').run(contractId);
      this.db.query('DELETE FROM mod_contract_tasks WHERE contract_id = ?').run(contractId);
      this.db.query('DELETE FROM mod_contract_checks WHERE contract_id = ?').run(contractId);
      this.db.query('DELETE FROM mod_contract_amendments WHERE contract_id = ?').run(contractId);
      this.db.query('DELETE FROM mod_contract_proofs WHERE contract_id = ?').run(contractId);
      this.db.query('DELETE FROM mod_contract_attempts WHERE contract_id = ?').run(contractId);
      this.noteChange(contractId);
      return this.db.query('DELETE FROM mod_contracts WHERE id = ?').run(contractId).changes > 0;
    }).immediate();
  }

  /**
   * Owner-driven structured contract amendment:
   * - Refuses changes when contract is `locked`.
   * - Preserves prior `status` on criteria whose text stays verbatim identical.
   * - Stamps added/reworded criteria with `origin: 'owner'` and `status: 'unread'`.
   * - Resets `fix_rounds` to 0 so the agent gets a fresh verification budget under the new criteria.
   */
  amendContract(input: {
    readonly contractId: string;
    readonly instruction: string;
    readonly title?: string | undefined;
    readonly goal?: string | undefined;
    readonly add?: readonly string[] | undefined;
    readonly dropIds?: readonly string[] | undefined;
    readonly reword?: Readonly<Record<string, string>> | undefined;
    readonly stakes?: ContractStakes | undefined;
  }): ContractAmendmentRecord {
    const dropSet = new Set(input.dropIds ?? []);
    const amendmentId = `amd_${randomUUID().slice(0, 10)}`;
    const instruction = input.instruction.trim();

    return this.db.transaction(() => {
      const currentRow = this.db.query<RawContractRow, [string]>(
        'SELECT * FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!currentRow) throw noSuchContract();
      const currentContract = rowToContract(currentRow);
      assertNotOver(currentContract.status);
      if (currentContract.locked) throw new Error('This contract is locked and can\'t be changed.');

      const before = currentContract.structuredCriteria;
      const notes: string[] = [];
      const after: StructuredCriterion[] = [];
      let criteriaAddedOrReworded = false;
      const title = input.title?.trim() || currentContract.title;
      const goal = input.goal?.trim() || currentContract.goal;
      if (title !== currentContract.title) notes.push(`Renamed: "${currentContract.title}" -> "${title}"`);
      if (goal !== currentContract.goal) notes.push(`Goal: "${currentContract.goal}" -> "${goal}"`);

      for (const crit of before) {
        if (dropSet.has(crit.id)) {
          notes.push(`Dropped ${crit.id}: "${crit.text}"`);
          continue;
        }
        const hasReword = input.reword !== undefined && Object.prototype.hasOwnProperty.call(input.reword, crit.id);
        const reworded = hasReword ? input.reword[crit.id] : undefined;
        if (typeof reworded === 'string') {
          const clean = reworded.trim();
          if (clean && clean !== crit.text) {
            notes.push(`Reworded ${crit.id}: "${crit.text}" -> "${clean}"`);
            after.push({ ...crit, text: clean, origin: 'owner', status: 'unread' });
            criteriaAddedOrReworded = true;
            continue;
          }
        }
        // Preserved verbatim — keep existing reading status
        after.push(crit);
      }

      let nextIdx = before.reduce((max, c) => {
        const m = /^crit_(\d+)$/.exec(c.id);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
      const usedIds = new Set(after.map((c) => c.id));
      for (const rawAdd of input.add ?? []) {
        const clean = rawAdd.trim();
        if (!clean) continue;
        while (usedIds.has(`crit_${nextIdx}`)) nextIdx += 1;
        const cid = `crit_${nextIdx++}`;
        usedIds.add(cid);
        notes.push(`Added ${cid}: "${clean}"`);
        after.push({ id: cid, text: clean, origin: 'owner', disposition: 'judged', status: 'unread' });
        criteriaAddedOrReworded = true;
      }

      const newStakes = input.stakes ?? currentContract.stakes;
      const stakesChanged = newStakes !== currentContract.stakes;
      if (stakesChanged) {
        notes.push(`Updated stakes: ${currentContract.stakes} -> ${newStakes}`);
      }

      const now = Date.now();
      const flatCriteria = after.map((c) => c.text);
      this.db.query(`
        UPDATE mod_contracts
        SET title = ?, goal = ?, criteria_json = ?, criteria_structured_json = ?, stakes = ?, fix_rounds = 0,
            status = CASE WHEN status = 'failed' THEN 'stopped' ELSE status END,
            updated_at = ?
        WHERE id = ? AND status NOT IN ('cancelled', 'completed')
      `).run(title, goal, JSON.stringify(flatCriteria), JSON.stringify(after), newStakes, now, input.contractId);
      if (criteriaAddedOrReworded || stakesChanged) {
        this.db.query(
          "UPDATE mod_contract_attempts SET verification_status = 'pending', verified_head_sha = NULL WHERE contract_id = ? AND verification_status = 'passed'",
        ).run(input.contractId);
        const affectedAttempts = this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_contract_attempts WHERE contract_id = ?',
        ).all(input.contractId);
        for (const att of affectedAttempts) {
          this.bumpAttemptEpoch(att.id);
        }
      }
      settleContract(this.db, input.contractId);
      this.db.query(`
        INSERT INTO mod_contract_amendments (
          id, contract_id, instruction, notes_json, before_criteria_json, after_criteria_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        amendmentId,
        input.contractId,
        instruction,
        JSON.stringify(notes),
        JSON.stringify(before),
        JSON.stringify(after),
        now,
      );
      this.noteChange(input.contractId);

      return {
        id: amendmentId,
        contractId: input.contractId,
        instruction,
        notes,
        beforeCriteria: before,
        afterCriteria: after,
        createdAt: now,
      };
    }).immediate();
  }

  listAmendments(contractId: string, limit = 50): ContractAmendmentRecord[] {
    return this.db.query<
      { id: string; contract_id: string; instruction: string; notes_json: string; before_criteria_json: string; after_criteria_json: string; created_at: number },
      [string, number]
    >('SELECT * FROM mod_contract_amendments WHERE contract_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(contractId, limit).map((r) => {
      const notesRaw = safeParseJson<unknown>(r.notes_json, []);
      const beforeRaw = safeParseJson<unknown>(r.before_criteria_json, []);
      const afterRaw = safeParseJson<unknown>(r.after_criteria_json, []);
      return {
        id: r.id,
        contractId: r.contract_id,
        instruction: r.instruction,
        notes: Array.isArray(notesRaw) ? notesRaw.filter((x): x is string => typeof x === 'string') : [],
        beforeCriteria: Array.isArray(beforeRaw) ? (beforeRaw as StructuredCriterion[]) : [],
        afterCriteria: Array.isArray(afterRaw) ? (afterRaw as StructuredCriterion[]) : [],
        createdAt: r.created_at,
      };
    });
  }

  recordCheck(input: {
    readonly contractId: string;
    readonly scope: ContractCheckReceipt['scope'];
    readonly targetId: string;
    readonly result: 'pass' | 'fail' | 'escalate';
    readonly policy: AcceptancePolicySnapshot;
    readonly decisionIds: readonly string[];
    readonly evidenceDigest?: string | undefined;
    readonly receipt: Record<string, unknown>;
    readonly allowCompletedReceipt?: boolean | undefined;
  }): ContractCheckReceipt {
    const contractRow = this.db.query<{ status: string }, [string]>(
      'SELECT status FROM mod_contracts WHERE id = ?',
    ).get(input.contractId);
    if (!contractRow) throw noSuchContract();
    if (contractRow.status !== 'completed' || input.allowCompletedReceipt !== true) assertNotOver(contractRow.status);
    const id = `chk_${randomUUID().slice(0, 10)}`;
    const createdAt = Date.now();
    this.db.query(`
      INSERT INTO mod_contract_checks (
        id, contract_id, scope, target_id, result, policy_json, decision_ids_json, evidence_digest, receipt_json, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.contractId,
      input.scope,
      input.targetId,
      input.result,
      JSON.stringify(input.policy),
      JSON.stringify(input.decisionIds),
      input.evidenceDigest ?? null,
      JSON.stringify(input.receipt),
      createdAt,
    );
    this.noteChange(input.contractId);
    return { ...input, id, createdAt };
  }

  listChecks(contractId: string, limit = 50, scope?: ContractCheckReceipt['scope']): ContractCheckReceipt[] {
    return this.db.query<
      {
        id: string;
        contract_id: string;
        scope: string;
        target_id: string;
        result: string;
        policy_json: string;
        decision_ids_json: string;
        evidence_digest: string | null;
        receipt_json: string;
        created_at: number;
      },
      [string, string | null, string | null, number]
    >(`
      SELECT * FROM mod_contract_checks WHERE contract_id = ? AND (? IS NULL OR scope = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(contractId, scope ?? null, scope ?? null, limit).map((r) => {
      const decisionRaw = safeParseJson<unknown>(r.decision_ids_json, []);
      const receiptRaw = safeParseJson<unknown>(r.receipt_json, {});
      return {
        id: r.id,
        contractId: r.contract_id,
        scope: r.scope as ContractCheckReceipt['scope'],
        targetId: r.target_id,
        result: r.result as ContractCheckReceipt['result'],
        policy: safeParseJson<AcceptancePolicySnapshot>(r.policy_json, createAcceptancePolicySnapshot('high')),
        decisionIds: Array.isArray(decisionRaw) ? decisionRaw.filter((x): x is string => typeof x === 'string') : [],
        ...(r.evidence_digest ? { evidenceDigest: r.evidence_digest } : {}),
        receipt: receiptRaw && typeof receiptRaw === 'object' && !Array.isArray(receiptRaw)
          ? (receiptRaw as Record<string, unknown>)
          : {},
        createdAt: r.created_at,
      };
    });
  }

  listProofs(contractId: string, limit = 50): ContractProofRecord[] {
    const cap = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    return this.db.query<
      {
        id: string;
        contract_id: string;
        attempt_id: string | null;
        workspace_root: string;
        verified_head_sha: string | null;
        artifacts_json: string;
        decision_ids_json: string;
        verified: number;
        failure_code: string | null;
        created_at: number;
      },
      [string, number]
    >('SELECT * FROM mod_contract_proofs WHERE contract_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(contractId, cap).map((r) => {
      const artifactsRaw = safeParseJson<unknown>(r.artifacts_json, []);
      const decisionRaw = safeParseJson<unknown>(r.decision_ids_json, []);
      return {
        id: r.id,
        contractId: r.contract_id,
        ...(r.attempt_id !== null ? { attemptId: r.attempt_id } : {}),
        workspaceRoot: r.workspace_root,
        ...(r.verified_head_sha !== null ? { verifiedHeadSha: r.verified_head_sha } : {}),
        proof: {
          verified: r.verified === 1,
          artifacts: Array.isArray(artifactsRaw) ? (artifactsRaw as WorkspaceArtifactProof['artifacts']) : [],
          ...(r.failure_code !== null ? { failureCode: r.failure_code } : {}),
        },
        decisionIds: Array.isArray(decisionRaw) ? decisionRaw.filter((x): x is string => typeof x === 'string') : [],
        createdAt: r.created_at,
      };
    });
  }

  needsRecheckForPolicy(contractId: string): boolean {
    const contract = this.getContract(contractId);
    if (!contract) return false;
    const [latestDeliverable] = this.listChecks(contractId, 1, 'deliverable');
    return changedFinalAcceptancePolicy(
      latestDeliverable?.policy,
      createAcceptancePolicySnapshot(contract.stakes),
    );
  }

  /** Those of `ids` that are tasks of the contract. One can have been deleted meanwhile. */
  private tasksAmong(ids: readonly string[], contractId: string): string[] {
    const wanted = new Set(ids.map((id) => id.trim()));
    return this.listTasks(contractId).map(({ id }) => id).filter((id) => wanted.has(id));
  }

  addTask(input: {
    readonly contractId: string;
    readonly title: string;
    readonly dependsOn?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): ContractTaskRecord {
    const exists = this.db.query<{ id: string; status: string }, [string]>('SELECT id, status FROM mod_contracts WHERE id = ?').get(input.contractId);
    if (!exists) throw noSuchContract();
    assertNotOver(exists.status);
    const id = `tsk_${randomUUID().slice(0, 10)}`;
    const title = input.title.trim();
    if (!title) throw new Error('Task title cannot be empty');
    const dependsOn = this.tasksAmong(input.dependsOn ?? [], input.contractId);
    const now = Date.now();
    this.db.query(
      'INSERT INTO mod_contract_tasks (id, contract_id, title, depends_on_json, status, session_id, evidence, updated_at) VALUES (?, ?, ?, ?, \'pending\', ?, NULL, ?)',
    ).run(id, input.contractId, title, JSON.stringify(dependsOn), input.sessionId ?? null, now);
    this.noteChange(input.contractId);
    return {
      id,
      contractId: input.contractId,
      title,
      dependsOn,
      status: 'pending',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      updatedAt: now,
    };
  }

  /** The contract of a task, unless one of the two is gone or the contract is over. */
  private openContractOf(taskId: string): string | undefined {
    const row = this.db.query<{ contract_id: string; status: string }, [string]>(
      'SELECT t.contract_id, c.status FROM mod_contract_tasks t JOIN mod_contracts c ON c.id = t.contract_id WHERE t.id = ?',
    ).get(taskId);
    return row && !isTerminalContractStatus(row.status) ? row.contract_id : undefined;
  }

  updateTask({ taskId, title, dependsOn, status, evidence }: {
    readonly taskId: string;
    readonly title?: string | undefined;
    readonly dependsOn?: readonly string[] | undefined;
    readonly status?: ContractTaskStatus | undefined;
    readonly evidence?: string | undefined;
  }): boolean {
    const contractId = this.openContractOf(taskId);
    if (contractId === undefined) return false;
    const before = dependsOn && this.tasksAmong(dependsOn, contractId).filter((id) => id !== taskId);
    if (before || status === 'completed') assertInOrder(this.listTasks(contractId), taskId, before, status);
    this.noteChange(contractId);
    return this.db.query(`
      UPDATE mod_contract_tasks
      SET title = COALESCE(?, title), depends_on_json = COALESCE(?, depends_on_json), status = COALESCE(?, status),
          evidence = COALESCE(?, evidence), updated_at = ?
      WHERE id = ?
    `).run(
      title?.trim() || null,
      before ? JSON.stringify(before) : null,
      status ?? null,
      evidence ?? null,
      Date.now(),
      taskId,
    ).changes > 0;
  }

  /** The tasks that come after it don't wait for it any more. */
  deleteTask(taskId: string): boolean {
    return this.db.transaction(() => {
      const contractId = this.openContractOf(taskId);
      if (contractId === undefined) return false;
      for (const { id, dependsOn } of this.listTasks(contractId)) {
        if (dependsOn.includes(taskId)) this.updateTask({ taskId: id, dependsOn: dependsOn.filter((one) => one !== taskId) });
      }
      this.noteChange(contractId);
      return this.db.query('DELETE FROM mod_contract_tasks WHERE id = ?').run(taskId).changes > 0;
    }).immediate();
  }

  addAttempt(input: Parameters<ContractAttemptStore['addAttempt']>[0]): ContractAttemptRecord {
    this.noteChange(input.contractId);
    return this.attempts.addAttempt(input);
  }

  registerExpectedContractSession(sessionId: string, contractId: string): void {
    this.attempts.registerExpectedContractSession(sessionId, contractId);
  }

  /** The contract that measures the work of a session: it works on an attempt, itself or for the agent that does. */
  measuredBy(sessionId: string): string | undefined {
    const seen = new Set<string>();
    for (let id: string | undefined = sessionId; id && !seen.has(id); id = this.attemptSessions?.startedBy(id)) {
      seen.add(id);
      const contractId = this.attempts.contractOfSession(id);
      if (contractId !== undefined) return contractId;
    }
    return undefined;
  }

  beginContractLaunch(): () => void {
    return this.attempts.beginContractLaunch();
  }

  flushPendingPostTurn(sessionId: string): Promise<ContractAttemptRecord | null> {
    return this.attempts.flushPendingPostTurn(sessionId);
  }

  getAttempt(attemptId: string): ContractAttemptRecord | null {
    return this.attempts.getAttempt(attemptId);
  }

  getAttemptBySession(sessionId: string): ContractAttemptRecord | null {
    return this.attempts.getAttemptBySession(sessionId);
  }

  bindAttemptSession(attemptId: string, sessionId: string, summary?: string): ContractAttemptRecord | undefined {
    this.noteAttemptChange(attemptId);
    return this.attempts.bindAttemptSession(attemptId, sessionId, summary);
  }

  updateAttempt(attemptId: string, patch: AttemptPatch): boolean {
    this.noteAttemptChange(attemptId);
    return this.attempts.updateAttempt(attemptId, patch);
  }

  updateAttemptBySession(sessionId: string, patch: PendingSessionAttemptPatch): boolean {
    this.noteSessionChange(sessionId);
    return this.attempts.updateAttemptBySession(sessionId, patch);
  }

  private isOsContainmentRequired(): boolean {
    return resolveRequireOsContainment(this.requireOsContainment);
  }

  getAttemptEpoch(attemptId: string): number {
    return this.attemptMutationEpoch.get(attemptId) ?? 0;
  }

  private bumpAttemptEpoch(attemptId: string): number {
    const next = (this.attemptMutationEpoch.get(attemptId) ?? 0) + 1;
    this.attemptMutationEpoch.set(attemptId, next);
    this.noteAttemptChange(attemptId);
    return next;
  }

  captureContractVerificationSnapshot(contractId: string): ContractVerificationSnapshot | null {
    const row = this.db.query<{
      criteria_json: string;
      stakes: string | null;
      amendment_count: number;
    }, [string]>(
      `SELECT criteria_json, stakes,
              (SELECT COUNT(*) FROM mod_contract_amendments
               WHERE contract_id = mod_contracts.id AND before_criteria_json <> after_criteria_json) AS amendment_count
       FROM mod_contracts WHERE id = ?`,
    ).get(contractId);
    if (!row) return null;
    return {
      criteriaJson: row.criteria_json,
      stakes: row.stakes === 'critical' ? 'critical' : 'high',
      amendmentCount: row.amendment_count,
    };
  }

  private matchesContractVerificationSnapshot(
    contractId: string,
    snapshot: ContractVerificationSnapshot,
  ): boolean {
    const current = this.captureContractVerificationSnapshot(contractId);
    if (!current) return false;
    return (
      current.criteriaJson === snapshot.criteriaJson
      && current.stakes === snapshot.stakes
      && current.amendmentCount === snapshot.amendmentCount
    );
  }

  private assertContractVerificationSnapshotUnchanged(
    contractId: string,
    snapshot: ContractVerificationSnapshot | undefined,
  ): void {
    if (!snapshot) return;
    if (!this.matchesContractVerificationSnapshot(contractId, snapshot)) {
      throw this.getContract(contractId) ? new StaleVerificationError(CHANGED_WHILE_CHECKED) : noSuchContract();
    }
  }

  private enqueueAttemptWork<T>(attemptId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.attemptWorkQueues.get(attemptId);
    const run = prev
      ? prev.catch(() => {}).then(fn)
      : fn();
    const settled = run.then(
      () => {},
      () => {},
    );
    const cleanup = settled.finally(() => {
      if (this.attemptWorkQueues.get(attemptId) === cleanup) {
        this.attemptWorkQueues.delete(attemptId);
      }
    });
    this.attemptWorkQueues.set(attemptId, cleanup);
    return run;
  }

  private failAttemptAndConsumeFixRound(
    contractId: string,
    attemptId: string,
    patch?: {
      readonly failureReason?: string | undefined;
      readonly summary?: string | undefined;
      readonly answer?: string | undefined;
      readonly diffStat?: string | undefined;
      readonly unifiedDiff?: string | undefined;
      readonly isStopped?: boolean | undefined;
    },
    guards?: {
      readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
      readonly expectedAttemptEpoch?: number | undefined;
    },
  ): ContractAttemptRecord | null {
    const updated = this.db.transaction(() => {
      if (guards?.expectedAttemptEpoch !== undefined && this.getAttemptEpoch(attemptId) !== guards.expectedAttemptEpoch) {
        return false;
      }
      if (guards?.expectedContractSnapshot && !this.matchesContractVerificationSnapshot(contractId, guards.expectedContractSnapshot)) {
        return false;
      }
      const contract = this.getContract(contractId);
      if (!contract || isTerminalContractStatus(contract.status) || isPastFixing(contract, this.getAttempt(attemptId))) return false;
      this.db.query(`
        UPDATE mod_contract_attempts
        SET summary = COALESCE(?, summary),
            answer = COALESCE(?, answer),
            diff_stat = COALESCE(?, diff_stat),
            unified_diff = COALESCE(?, unified_diff),
            verification_status = 'failed',
            failure_reason = ?,
            verified_head_sha = NULL
        WHERE id = ? AND contract_id = ?
      `).run(
        patch?.summary ?? null,
        patch?.answer ?? null,
        patch?.diffStat ?? null,
        patch?.unifiedDiff ?? null,
        patch?.failureReason ?? null,
        attemptId,
        contractId,
      );
      settleContract(this.db, contractId, patch?.isStopped ? undefined : 'failed');
      this.bumpAttemptEpoch(attemptId);
      return true;
    }).immediate();
    if (!updated) return null;
    const failed = this.getAttempt(attemptId);
    this.tellRefused(failed);
    return failed;
  }

  /** What was refused of the attempt a session works on, if its last result was. */
  refusedResultOf(sessionId: string): RefusedResult | undefined {
    return refusedResult(this.db, sessionId);
  }

  private tellRefused(attempt: ContractAttemptRecord | null): void {
    if (attempt?.verificationStatus !== 'failed' || attempt.sessionId === undefined || !this.onRefused) return;
    const refused = this.refusedResultOf(attempt.sessionId);
    if (refused) this.onRefused(refused);
  }

  /** Attempts of contracts that are not over, which began and have no verdict yet. */
  listOpenAttempts(): OpenAttempt[] {
    return this.attempts.listOpenAttempts();
  }

  /** Ends an attempt that never got a verdict. It says why, and no fix round is used up. */
  stopAttempt(attemptId: string, why: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ contract_id: string }, [string, string]>(`
        UPDATE mod_contract_attempts SET verification_status = 'failed', verified_head_sha = NULL, summary = ?
        WHERE id = ? AND verification_status = 'pending' RETURNING contract_id
      `).get(firstChars(why, 600), attemptId);
      if (!row) return false;
      settleContract(this.db, row.contract_id);
      this.bumpAttemptEpoch(attemptId);
      return true;
    }).immediate();
  }

  /** What was at work when a backup was made may have been finished since where it comes from: it isn't taken up here. */
  stopAttemptsOfBackup(isPaused: (sessionId: string) => boolean): void {
    onceAfterImport(this.db, 'contracts', () => {
      for (const { id, sessionId } of this.listOpenAttempts()) {
        if (sessionId !== undefined && isPaused(sessionId)) continue;
        this.stopAttempt(id, 'It was at work when the backup was made and may have been finished since, so it does not go on by itself. Launch it again if it still has to be done.');
      }
    });
  }

  /** Whether the session works on an attempt that has no verdict yet. */
  isAtWork(sessionId: string): boolean {
    return this.listOpenAttempts().some((attempt) => attempt.sessionId === sessionId);
  }

  /** Whether an attempt goes on by itself in this session, whose reply a restart cut off. */
  goesOnIn(sessionId: string): boolean {
    return this.listOpenAttempts().some((attempt) => attempt.sessionId === sessionId && canGoOn(attempt));
  }

  /** A paused attempt was stopped for good. Its turn has ended before, so nothing else says so. */
  stoppedWhilePaused(sessionId: string): void {
    if (!this.isAtWork(sessionId)) return;
    void this.onPostTurn({ sessionId, status: 'cancelled', content: '' }).catch(() => {});
  }

  /** The session of an attempt was deleted: without a verdict yet, the attempt ends with it. */
  sessionDeleted(sessionId: string): void {
    for (const attempt of this.listOpenAttempts()) {
      if (attempt.sessionId === sessionId) this.stopAttempt(attempt.id, 'Stopped, because its session was deleted.');
    }
  }

  /** Ends the attempts of a contract that are still at work, except this one, and waits until they have ended. */
  async stopAttempts(contractId: string, why: string, exceptAttemptId?: string): Promise<void> {
    const stop = this.attemptSessions?.stop;
    if (!stop) return;
    const others = this.db.query<{ id: string; session_id: string }, [string, string]>(
      'SELECT id, session_id FROM mod_contract_attempts WHERE contract_id = ? AND session_id IS NOT NULL AND id != ?',
    ).all(contractId, exceptAttemptId ?? '');
    await Promise.all(others.map(async ({ id, session_id: sessionId }) => {
      const stopped = await stop(sessionId).catch(() => false);
      if (stopped) this.stopAttempt(id, why);
    }));
  }

  /**
   * Resolve the authoritative project root for `projectId` from `resolveProjectPath`.
   * Never allows caller-supplied `suppliedProjectPath` to override or escape the registered project root.
   */
  resolveAuthoritativeProjectPath(projectId: string, suppliedProjectPath?: string): string | undefined {
    const authoritative = this.resolveProjectPath?.(projectId);
    if (!authoritative) {
      if (suppliedProjectPath !== undefined) throw new Error(PROJECT_GONE);
      return undefined;
    }
    const safeAuthoritative = canonicalizeExistingDir(authoritative, 'Contract registered project root');
    if (suppliedProjectPath !== undefined && canonicalizeExistingDir(suppliedProjectPath, 'Supplied projectPath') !== safeAuthoritative) {
      throw new Error(OTHER_FOLDER);
    }
    return safeAuthoritative;
  }

  /**
   * Resolve the authoritative workspace root for verification/proofs:
   * - The project's folder in the bound attempt's worktree takes precedence when present.
   * - Otherwise the contract's registered project path (`resolveProjectPath(contract.projectId)`).
   * - Rejects any caller-supplied `suppliedWorkspaceRoot` that does not canonicalize equal to that root.
   */
  resolveAuthoritativeWorkspaceRoot(
    projectId: string,
    attempt: ContractAttemptRecord | null | undefined,
    suppliedWorkspaceRoot?: string,
  ): string {
    let folder: string;
    if (attempt?.worktreePath) {
      folder = canonicalizeExistingDir(attemptWorkFolder(attempt.worktreePath, attempt.projectFolder), 'Contract attempt worktree');
    } else if (this.resolveProjectPath) {
      const registered = this.resolveProjectPath(projectId);
      if (!registered) throw new Error(PROJECT_GONE);
      folder = canonicalizeExistingDir(registered, 'Contract registered project workspace');
    } else {
      if (!suppliedWorkspaceRoot) throw new Error('Say which folder is checked (workspaceRoot).');
      return suppliedWorkspaceRoot;
    }
    if (suppliedWorkspaceRoot !== undefined && canonicalizeExistingDir(suppliedWorkspaceRoot, 'Supplied workspaceRoot') !== folder) {
      throw new Error(OTHER_FOLDER);
    }
    return folder;
  }

  private getVerificationHost(): ContractVerificationHost {
    return {
      db: this.db,
      worktreeProvisioner: this.worktreeProvisioner,
      resolveProjectPath: this.resolveProjectPath,
      inFlightWinnerPicks: this.inFlightWinnerPicks,
      pendingPostTurns: this.attempts.pendingPostTurns,
      getGeneration: () => this.generation,
      getContract: (contractId) => this.getContract(contractId),
      allAttempts: (contractId) => allAttempts(this.db, contractId),
      getAttempt: (attemptId) => this.getAttempt(attemptId),
      getAttemptBySession: (sessionId) => this.getAttemptBySession(sessionId),
      updateAttempt: (attemptId, patch) => this.updateAttempt(attemptId, patch),
      isExpectedLaunchSession: (sessionId, now) => this.attempts.isExpectedLaunchSession(sessionId, now),
      isOsContainmentRequired: () => this.isOsContainmentRequired(),
      getAttemptEpoch: (attemptId) => this.getAttemptEpoch(attemptId),
      bumpAttemptEpoch: (attemptId) => this.bumpAttemptEpoch(attemptId),
      captureContractVerificationSnapshot: (contractId) => this.captureContractVerificationSnapshot(contractId),
      matchesContractVerificationSnapshot: (contractId, snapshot) => this.matchesContractVerificationSnapshot(contractId, snapshot),
      assertContractVerificationSnapshotUnchanged: (contractId, snapshot) =>
        this.assertContractVerificationSnapshotUnchanged(contractId, snapshot),
      enqueueAttemptWork: (attemptId, fn) => this.enqueueAttemptWork(attemptId, fn),
      failAttemptAndConsumeFixRound: (contractId, attemptId, patch, guards) =>
        this.failAttemptAndConsumeFixRound(contractId, attemptId, patch, guards),
      tellRefused: (attempt) => this.tellRefused(attempt),
      stopAttempts: (contractId, why, exceptAttemptId) => this.stopAttempts(contractId, why, exceptAttemptId),
      resolveAuthoritativeProjectPath: (projectId, suppliedProjectPath) =>
        this.resolveAuthoritativeProjectPath(projectId, suppliedProjectPath),
      resolveAuthoritativeWorkspaceRoot: (projectId, attempt, suppliedWorkspaceRoot) =>
        this.resolveAuthoritativeWorkspaceRoot(projectId, attempt, suppliedWorkspaceRoot),
    };
  }

  verifyManagedWorktreeState(
    input: Parameters<typeof verifyManagedWorktreeStateImpl>[1],
  ): ReturnType<typeof verifyManagedWorktreeStateImpl> {
    return verifyManagedWorktreeStateImpl(this.getVerificationHost(), input);
  }

  verifyWorktreeAttemptArtifacts(
    input: Parameters<typeof verifyWorktreeAttemptArtifactsImpl>[1],
  ): ReturnType<typeof verifyWorktreeAttemptArtifactsImpl> {
    return verifyWorktreeAttemptArtifactsImpl(this.getVerificationHost(), input);
  }

  verifyAttempt(attemptId: string, opts?: VerifyAttemptOptions): Promise<VerifyAttemptResult> {
    return verifyAttemptImpl(this.getVerificationHost(), attemptId, opts);
  }

  onPostTurn(input: ContractPostTurnInput): Promise<ContractAttemptRecord | null> {
    return onPostTurnImpl(this.getVerificationHost(), input);
  }

  pickWinner(contractId: string, attemptId: string, decisionId?: string): boolean {
    this.noteChange(contractId);
    return pickWinnerImpl(this.getVerificationHost(), contractId, attemptId, decisionId);
  }

  pickWinnerWithMerge(
    contractId: string,
    attemptId: string,
    opts?: Parameters<typeof pickWinnerWithMergeImpl>[3],
  ): Promise<PickWinnerResult> {
    return pickWinnerWithMergeImpl(this.getVerificationHost(), contractId, attemptId, opts).finally(() => this.noteChange(contractId));
  }

  verifyExecutionProof(
    input: Parameters<typeof verifyExecutionProofImpl>[1],
  ): ReturnType<typeof verifyExecutionProofImpl> {
    return verifyExecutionProofImpl(this.getVerificationHost(), input).finally(() => this.noteChange(input.contractId));
  }

  dispose(): void {
    this.generation += 1;
    this.inFlightWinnerPicks.clear();
    this.attemptMutationEpoch.clear();
    this.attemptWorkQueues.clear();
    this.attempts.dispose();
  }
}
