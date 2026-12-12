import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import {
  bestOfNSelector,
  composedDeliverableReviewBattery,
  criticalDeliverableJudgeBattery,
  evidenceCitationBattery,
  groupJudgeBattery,
} from './batteries.ts';
import {
  changedFinalAcceptancePolicy,
  createAcceptancePolicySnapshot,
  excerptCitedLines,
  packSelectionCandidates,
  verifyWorkspaceArtifacts,
  type AcceptancePolicySnapshot,
  type ContractStakes,
  type WorkspaceArtifactProof,
} from './evidence.ts';

export type ContractStatus = 'draft' | 'running' | 'verifying' | 'completed' | 'failed' | 'cancelled';
export type ContractTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface StructuredCriterion {
  readonly id: string;
  readonly text: string;
  readonly origin: 'initial' | 'owner';
  readonly disposition: 'judged' | 'retained';
  readonly status: 'unread' | 'met' | 'unmet';
}

export interface WorkContractRecord {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly structuredCriteria: readonly StructuredCriterion[];
  readonly stakes: ContractStakes;
  readonly locked: boolean;
  readonly fixRounds: number;
  readonly maxFixRounds: number;
  readonly status: ContractStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ContractTaskRecord {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly status: ContractTaskStatus;
  readonly sessionId?: string | undefined;
  readonly evidence?: string | undefined;
  readonly updatedAt: number;
}

export interface ContractAttemptRecord {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly summary: string;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus: 'pending' | 'passed' | 'failed';
  readonly decisionId?: string | undefined;
  readonly score?: number | undefined;
  readonly winner: boolean;
  readonly createdAt: number;
}

export interface ContractCheckReceipt {
  readonly id: string;
  readonly contractId: string;
  readonly scope: 'unit' | 'group' | 'deliverable' | 'best-of-n' | 'final-answer' | 'citation';
  readonly targetId: string;
  readonly result: 'pass' | 'fail' | 'escalate';
  readonly policy: AcceptancePolicySnapshot;
  readonly decisionIds: readonly string[];
  readonly evidenceDigest?: string | undefined;
  readonly receipt: Record<string, unknown>;
  readonly createdAt: number;
}

export interface ContractAmendmentRecord {
  readonly id: string;
  readonly contractId: string;
  readonly instruction: string;
  readonly notes: readonly string[];
  readonly beforeCriteria: readonly StructuredCriterion[];
  readonly afterCriteria: readonly StructuredCriterion[];
  readonly createdAt: number;
}

export interface ContractProofRecord {
  readonly id: string;
  readonly contractId: string;
  readonly attemptId?: string | undefined;
  readonly workspaceRoot: string;
  readonly proof: WorkspaceArtifactProof;
  readonly decisionIds: readonly string[];
  readonly createdAt: number;
}

interface RawContractRow {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  criteria_json: string;
  criteria_structured_json: string | null;
  stakes: string | null;
  locked: number | null;
  fix_rounds: number | null;
  max_fix_rounds: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

interface RawAttemptRow {
  id: string;
  contract_id: string;
  label: string;
  driver_id: string;
  model: string | null;
  session_id: string | null;
  summary: string;
  answer: string | null;
  diff_stat: string | null;
  unified_diff: string | null;
  verification_status: string | null;
  decision_id: string | null;
  score: number | null;
  winner: number;
  created_at: number;
}

function toStructuredCriteria(criteria: readonly string[], existing?: string | null): StructuredCriterion[] {
  if (existing) {
    try {
      const parsed = JSON.parse(existing) as StructuredCriterion[];
      if (Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }
  }
  return criteria.map((text, idx) => ({
    id: `crit_${idx + 1}`,
    text,
    origin: 'initial',
    disposition: 'judged',
    status: 'unread',
  }));
}

function rowToContract(r: RawContractRow): WorkContractRecord {
  const criteria = JSON.parse(r.criteria_json) as string[];
  const structuredCriteria = toStructuredCriteria(criteria, r.criteria_structured_json);
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    goal: r.goal,
    criteria,
    structuredCriteria,
    stakes: r.stakes === 'critical' ? 'critical' : 'high',
    locked: r.locked === 1,
    fixRounds: r.fix_rounds ?? 0,
    maxFixRounds: r.max_fix_rounds ?? 3,
    status: r.status as ContractStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToAttempt(a: RawAttemptRow): ContractAttemptRecord {
  return {
    id: a.id,
    contractId: a.contract_id,
    label: a.label,
    driverId: a.driver_id,
    ...(a.model !== null ? { model: a.model } : {}),
    ...(a.session_id !== null ? { sessionId: a.session_id } : {}),
    summary: a.summary,
    ...(a.answer !== null ? { answer: a.answer } : {}),
    ...(a.diff_stat !== null ? { diffStat: a.diff_stat } : {}),
    ...(a.unified_diff !== null ? { unifiedDiff: a.unified_diff } : {}),
    verificationStatus: (a.verification_status === 'passed' || a.verification_status === 'failed'
      ? a.verification_status
      : 'pending'),
    ...(a.decision_id !== null ? { decisionId: a.decision_id } : {}),
    ...(a.score !== null ? { score: a.score } : {}),
    winner: a.winner === 1,
    createdAt: a.created_at,
  };
}

export class ContractEngine {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_contracts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        criteria_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_tasks (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        title TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        evidence TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_attempts (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        label TEXT NOT NULL,
        driver_id TEXT NOT NULL,
        model TEXT,
        summary TEXT NOT NULL,
        score REAL,
        winner INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_checks (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL,
        result TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        decision_ids_json TEXT NOT NULL,
        evidence_digest TEXT,
        receipt_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_amendments (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        instruction TEXT NOT NULL,
        notes_json TEXT NOT NULL,
        before_criteria_json TEXT NOT NULL,
        after_criteria_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_proofs (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        attempt_id TEXT,
        workspace_root TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        decision_ids_json TEXT NOT NULL,
        verified INTEGER NOT NULL,
        failure_code TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contract_checks_ctr ON mod_contract_checks(contract_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_contract_proofs_ctr ON mod_contract_proofs(contract_id, created_at DESC);
    `);
    this.migrateColumns();
  }

  private migrateColumns(): void {
    const cCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_contracts)').all().map((c) => c.name),
    );
    const cMigrations: ReadonlyArray<readonly [string, string]> = [
      ['stakes', "TEXT NOT NULL DEFAULT 'high'"],
      ['locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['fix_rounds', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_fix_rounds', 'INTEGER NOT NULL DEFAULT 3'],
      ['criteria_structured_json', 'TEXT'],
    ];
    for (const [col, def] of cMigrations) {
      if (!cCols.has(col)) this.db.exec(`ALTER TABLE mod_contracts ADD COLUMN ${col} ${def}`);
    }

    const aCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_contract_attempts)').all().map((c) => c.name),
    );
    const aMigrations: ReadonlyArray<readonly [string, string]> = [
      ['session_id', 'TEXT'],
      ['answer', 'TEXT'],
      ['diff_stat', 'TEXT'],
      ['unified_diff', 'TEXT'],
      ['verification_status', "TEXT NOT NULL DEFAULT 'pending'"],
      ['decision_id', 'TEXT'],
    ];
    for (const [col, def] of aMigrations) {
      if (!aCols.has(col)) this.db.exec(`ALTER TABLE mod_contract_attempts ADD COLUMN ${col} ${def}`);
    }
  }

  createContract(input: {
    readonly projectId: string;
    readonly title: string;
    readonly goal: string;
    readonly criteria?: readonly string[] | undefined;
    readonly stakes?: ContractStakes | undefined;
    readonly locked?: boolean | undefined;
    readonly maxFixRounds?: number | undefined;
  }): WorkContractRecord {
    const id = `ctr_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    const goal = redactLocalText(input.goal.trim());
    if (!title || !goal) throw new Error('Contract title and goal are required');
    const criteria = (input.criteria ?? []).map((c) => redactLocalText(c.trim())).filter(Boolean);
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
        id, project_id, title, goal, criteria_json, criteria_structured_json,
        stakes, locked, fix_rounds, max_fix_rounds, status, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'running', ?, ?)
    `).run(
      id,
      input.projectId,
      title,
      goal,
      JSON.stringify(criteria),
      JSON.stringify(structuredCriteria),
      stakes,
      locked,
      maxFixRounds,
      now,
      now,
    );
    return this.getContractDetail(id)!.contract;
  }

  listContracts(limit = 100): WorkContractRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 100)));
    return this.db.query<RawContractRow, [number]>(
      'SELECT * FROM mod_contracts ORDER BY updated_at DESC LIMIT ?',
    ).all(clamped).map(rowToContract);
  }

  getContractDetail(contractId: string): {
    readonly contract: WorkContractRecord;
    readonly tasks: ContractTaskRecord[];
    readonly attempts: ContractAttemptRecord[];
    readonly checks: ContractCheckReceipt[];
    readonly amendments: ContractAmendmentRecord[];
  } | null {
    const r = this.db.query<RawContractRow, [string]>('SELECT * FROM mod_contracts WHERE id = ?').get(contractId);
    if (!r) return null;
    const tasks = this.db.query<
      { id: string; contract_id: string; title: string; depends_on_json: string; status: string; session_id: string | null; evidence: string | null; updated_at: number },
      [string]
    >('SELECT * FROM mod_contract_tasks WHERE contract_id = ? ORDER BY updated_at ASC LIMIT 200').all(contractId).map((t) => ({
      id: t.id,
      contractId: t.contract_id,
      title: t.title,
      dependsOn: JSON.parse(t.depends_on_json) as string[],
      status: t.status as ContractTaskStatus,
      ...(t.session_id !== null ? { sessionId: t.session_id } : {}),
      ...(t.evidence !== null ? { evidence: t.evidence } : {}),
      updatedAt: t.updated_at,
    }));
    const attempts = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE contract_id = ? ORDER BY created_at ASC LIMIT 50',
    ).all(contractId).map(rowToAttempt);
    return {
      contract: rowToContract(r),
      tasks,
      attempts,
      checks: this.listChecks(contractId),
      amendments: this.listAmendments(contractId),
    };
  }

  updateStatus(contractId: string, status: ContractStatus): boolean {
    return this.db.query('UPDATE mod_contracts SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), contractId).changes > 0;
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
    readonly add?: readonly string[] | undefined;
    readonly dropIds?: readonly string[] | undefined;
    readonly reword?: Readonly<Record<string, string>> | undefined;
    readonly stakes?: ContractStakes | undefined;
  }): ContractAmendmentRecord {
    const detail = this.getContractDetail(input.contractId);
    if (!detail) throw new Error(`Contract not found: ${input.contractId}`);
    if (detail.contract.locked) {
      throw new Error(`Contract "${input.contractId}" is locked and cannot be amended`);
    }
    const before = detail.contract.structuredCriteria;
    const dropSet = new Set(input.dropIds ?? []);
    const notes: string[] = [];
    const after: StructuredCriterion[] = [];

    for (const crit of before) {
      if (dropSet.has(crit.id)) {
        notes.push(`Dropped ${crit.id}: "${crit.text}"`);
        continue;
      }
      const reworded = input.reword?.[crit.id];
      if (reworded !== undefined) {
        const clean = redactLocalText(reworded.trim());
        if (clean && clean !== crit.text) {
          notes.push(`Reworded ${crit.id}: "${crit.text}" -> "${clean}"`);
          after.push({ ...crit, text: clean, origin: 'owner', status: 'unread' });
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
      const clean = redactLocalText(rawAdd.trim());
      if (!clean) continue;
      while (usedIds.has(`crit_${nextIdx}`)) nextIdx += 1;
      const cid = `crit_${nextIdx++}`;
      usedIds.add(cid);
      notes.push(`Added ${cid}: "${clean}"`);
      after.push({ id: cid, text: clean, origin: 'owner', disposition: 'judged', status: 'unread' });
    }

    const newStakes = input.stakes ?? detail.contract.stakes;
    if (newStakes !== detail.contract.stakes) {
      notes.push(`Updated stakes: ${detail.contract.stakes} -> ${newStakes}`);
    }

    const now = Date.now();
    const amendmentId = `amd_${randomUUID().slice(0, 10)}`;
    const safeInstruction = redactLocalText(input.instruction.trim());
    const flatCriteria = after.map((c) => c.text);

    this.db.transaction(() => {
      this.db.query(`
        UPDATE mod_contracts
        SET criteria_json = ?, criteria_structured_json = ?, stakes = ?, fix_rounds = 0, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(flatCriteria), JSON.stringify(after), newStakes, now, input.contractId);
      this.db.query(`
        INSERT INTO mod_contract_amendments (
          id, contract_id, instruction, notes_json, before_criteria_json, after_criteria_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        amendmentId,
        input.contractId,
        safeInstruction,
        JSON.stringify(notes),
        JSON.stringify(before),
        JSON.stringify(after),
        now,
      );
    })();

    return {
      id: amendmentId,
      contractId: input.contractId,
      instruction: safeInstruction,
      notes,
      beforeCriteria: before,
      afterCriteria: after,
      createdAt: now,
    };
  }

  listAmendments(contractId: string, limit = 50): ContractAmendmentRecord[] {
    return this.db.query<
      { id: string; contract_id: string; instruction: string; notes_json: string; before_criteria_json: string; after_criteria_json: string; created_at: number },
      [string, number]
    >('SELECT * FROM mod_contract_amendments WHERE contract_id = ? ORDER BY created_at DESC LIMIT ?').all(contractId, limit).map((r) => ({
      id: r.id,
      contractId: r.contract_id,
      instruction: r.instruction,
      notes: JSON.parse(r.notes_json) as string[],
      beforeCriteria: JSON.parse(r.before_criteria_json) as StructuredCriterion[],
      afterCriteria: JSON.parse(r.after_criteria_json) as StructuredCriterion[],
      createdAt: r.created_at,
    }));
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
  }): ContractCheckReceipt {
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
    return { ...input, id, createdAt };
  }

  listChecks(contractId: string, limit = 50): ContractCheckReceipt[] {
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
      [string, number]
    >('SELECT * FROM mod_contract_checks WHERE contract_id = ? ORDER BY created_at DESC LIMIT ?').all(contractId, limit).map((r) => ({
      id: r.id,
      contractId: r.contract_id,
      scope: r.scope as ContractCheckReceipt['scope'],
      targetId: r.target_id,
      result: r.result as ContractCheckReceipt['result'],
      policy: JSON.parse(r.policy_json) as AcceptancePolicySnapshot,
      decisionIds: JSON.parse(r.decision_ids_json) as string[],
      ...(r.evidence_digest ? { evidenceDigest: r.evidence_digest } : {}),
      receipt: JSON.parse(r.receipt_json) as Record<string, unknown>,
      createdAt: r.created_at,
    }));
  }

  needsRecheckForPolicy(contractId: string): boolean {
    const detail = this.getContractDetail(contractId);
    if (!detail) return false;
    const latestDeliverable = detail.checks.find((c) => c.scope === 'deliverable');
    return changedFinalAcceptancePolicy(
      latestDeliverable?.policy,
      createAcceptancePolicySnapshot(detail.contract.stakes),
    );
  }

  addTask(input: {
    readonly contractId: string;
    readonly title: string;
    readonly dependsOn?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): ContractTaskRecord {
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_contracts WHERE id = ?').get(input.contractId);
    if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
    const id = `tsk_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Task title cannot be empty');
    const dependsOn = [...new Set((input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean))];
    const now = Date.now();
    this.db.query(
      'INSERT INTO mod_contract_tasks (id, contract_id, title, depends_on_json, status, session_id, evidence, updated_at) VALUES (?, ?, ?, ?, \'pending\', ?, NULL, ?)',
    ).run(id, input.contractId, title, JSON.stringify(dependsOn), input.sessionId ?? null, now);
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

  updateTask(input: { readonly taskId: string; readonly status: ContractTaskStatus; readonly evidence?: string | undefined }): boolean {
    const safeEvidence = input.evidence !== undefined ? redactLocalText(input.evidence) : null;
    return this.db.query('UPDATE mod_contract_tasks SET status = ?, evidence = COALESCE(?, evidence), updated_at = ? WHERE id = ?')
      .run(input.status, safeEvidence, Date.now(), input.taskId).changes > 0;
  }

  addAttempt(input: {
    readonly contractId: string;
    readonly label: string;
    readonly driverId: string;
    readonly model?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly summary: string;
    readonly answer?: string | undefined;
    readonly diffStat?: string | undefined;
    readonly unifiedDiff?: string | undefined;
    readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
    readonly score?: number | undefined;
  }): ContractAttemptRecord {
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_contracts WHERE id = ?').get(input.contractId);
    if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
    const id = `att_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    const summary = redactLocalText(input.summary.trim());
    const answer = input.answer !== undefined ? redactLocalText(input.answer) : null;
    const diffStat = input.diffStat !== undefined ? redactLocalText(input.diffStat) : null;
    const unifiedDiff = input.unifiedDiff !== undefined ? redactLocalText(input.unifiedDiff) : null;
    const verStatus = input.verificationStatus ?? 'pending';
    const createdAt = Date.now();
    this.db.query(`
      INSERT INTO mod_contract_attempts (
        id, contract_id, label, driver_id, model, session_id, summary, answer,
        diff_stat, unified_diff, verification_status, score, winner, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      id,
      input.contractId,
      label,
      input.driverId,
      input.model ?? null,
      input.sessionId ?? null,
      summary,
      answer,
      diffStat,
      unifiedDiff,
      verStatus,
      input.score ?? null,
      createdAt,
    );
    const row = this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(id)!;
    return rowToAttempt(row);
  }

  updateAttemptBySession(sessionId: string, patch: { readonly summary?: string; readonly answer?: string; readonly verificationStatus?: 'pending' | 'passed' | 'failed' }): boolean {
    const existing = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_contract_attempts WHERE session_id = ?').get(sessionId);
    if (!existing) return false;
    this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          verification_status = COALESCE(?, verification_status)
      WHERE id = ?
    `).run(
      patch.summary !== undefined ? redactLocalText(patch.summary) : null,
      patch.answer !== undefined ? redactLocalText(patch.answer) : null,
      patch.verificationStatus ?? null,
      existing.id,
    );
    return true;
  }

  pickWinner(contractId: string, attemptId: string, decisionId?: string): boolean {
    return this.db.transaction(() => {
      const target = this.db.query<{ id: string }, [string, string]>(
        'SELECT id FROM mod_contract_attempts WHERE id = ? AND contract_id = ?',
      ).get(attemptId, contractId);
      if (!target) return false;
      this.db.query('UPDATE mod_contract_attempts SET winner = 0 WHERE contract_id = ?').run(contractId);
      this.db.query('UPDATE mod_contract_attempts SET winner = 1, decision_id = COALESCE(?, decision_id) WHERE id = ?')
        .run(decisionId ?? null, attemptId);
      this.db.query('UPDATE mod_contracts SET status = \'completed\', updated_at = ? WHERE id = ?').run(Date.now(), contractId);
      return true;
    })();
  }

  /**
   * Host-side execution proof verification + bounded fix-round loop accounting.
   */
  verifyExecutionProof(input: {
    readonly contractId: string;
    readonly attemptId?: string | undefined;
    readonly workspaceRoot: string;
    readonly touchedPaths: readonly string[];
    readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
    readonly decisionIds?: readonly string[] | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
  }): {
    readonly record: ContractProofRecord;
    readonly fixRounds: number;
    readonly maxFixRounds: number;
    readonly exhausted: boolean;
  } {
    const detail = this.getContractDetail(input.contractId);
    if (!detail) throw new Error(`Contract not found: ${input.contractId}`);

    let proof = verifyWorkspaceArtifacts(input.workspaceRoot, input.touchedPaths, input.expectedDigests);
    const decisionIds = [...new Set((input.decisionIds ?? []).filter(Boolean))];
    if (proof.verified && input.hasDecisionId) {
      for (const did of decisionIds) {
        if (!input.hasDecisionId(did)) {
          proof = {
            verified: false,
            artifacts: proof.artifacts,
            failureCode: 'unknown-decision-id',
            reason: `Referenced judgment decisionId not found in local decision log: ${did}`,
          };
          break;
        }
      }
    }

    const id = `prf_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    let fixRounds = detail.contract.fixRounds;
    if (!proof.verified) {
      fixRounds += 1;
      this.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
        .run(fixRounds, now, input.contractId);
    }
    this.db.query(`
      INSERT INTO mod_contract_proofs (
        id, contract_id, attempt_id, workspace_root, artifacts_json, decision_ids_json, verified, failure_code, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.contractId,
      input.attemptId ?? null,
      input.workspaceRoot,
      JSON.stringify(proof.artifacts),
      JSON.stringify(decisionIds),
      proof.verified ? 1 : 0,
      proof.failureCode ?? null,
      now,
    );

    return {
      record: {
        id,
        contractId: input.contractId,
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        workspaceRoot: input.workspaceRoot,
        proof,
        decisionIds,
        createdAt: now,
      },
      fixRounds,
      maxFixRounds: detail.contract.maxFixRounds,
      exhausted: !proof.verified && fixRounds >= detail.contract.maxFixRounds,
    };
  }
}

export type ContractRunLauncherFn = (input: {
  readonly projectId: string;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
}) => Promise<{ readonly sessionId: string }>;

export function createContractsModule(
  db: Database,
  options?: {
    readonly launchAttempt?: ContractRunLauncherFn | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
    readonly onReady?: ((engine: ContractEngine | null) => void) | undefined;
  },
): GoodVibesModule {
  let engine: ContractEngine | null = null;
  const getEngine = (): ContractEngine => {
    if (!engine) engine = new ContractEngine(db);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-contracts',
      name: 'Work Contracts & Best-of-N',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Durable goal contracts, stakes-tiered autonomous acceptance, Best-of-N selector judging, citation verification, amendments, and execution-proof attestation',
      capabilities: [
        'contracts.create',
        'contracts.list',
        'contracts.detail',
        'contracts.updateStatus',
        'contracts.run',
        'contracts.amend',
        'contracts.checks.list',
        'contracts.tasks.add',
        'contracts.tasks.update',
        'contracts.attempts.add',
        'contracts.attempts.pickWinner',
        'contracts.attempts.judgeBestOfN',
        'contracts.judgeDeliverable',
        'contracts.judgeGroup',
        'contracts.verifyCitations',
        'contracts.verifyExecutionProof',
      ],
    },
    setup(ctx) {
      const eng = getEngine();
      options?.onReady?.(eng);

      ctx.registerRpc({
        method: 'contracts.create',
        riskClass: 'write',
        description: 'Create a durable work contract with goal, criteria, stakes tier, and fix-round budget',
        inputSchema: z.object({
          projectId: z.string().min(1),
          title: z.string().trim().min(1),
          goal: z.string().trim().min(1),
          criteria: z.array(z.string()).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          locked: z.boolean().optional(),
          maxFixRounds: z.number().int().min(0).max(10).optional(),
        }),
        handler: async (p) => getEngine().createContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.list',
        riskClass: 'read',
        description: 'List work contracts',
        inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => ({ contracts: getEngine().listContracts(p?.limit ?? 100) }),
      });
      ctx.registerRpc({
        method: 'contracts.detail',
        riskClass: 'read',
        description: 'Get contract details including DAG tasks, Best-of-N attempts, check receipts, and amendments',
        inputSchema: z.object({ contractId: z.string().min(1) }),
        handler: async (p) => {
          const d = getEngine().getContractDetail(p.contractId);
          if (!d) throw new Error(`Contract not found: ${p.contractId}`);
          return d;
        },
      });
      ctx.registerRpc({
        method: 'contracts.updateStatus',
        riskClass: 'write',
        description: 'Update work contract status',
        inputSchema: z.object({ contractId: z.string().min(1), status: z.enum(['draft', 'running', 'verifying', 'completed', 'failed', 'cancelled']) }),
        handler: async (p) => ({ updated: getEngine().updateStatus(p.contractId, p.status) }),
      });
      ctx.registerRpc({
        method: 'contracts.amend',
        riskClass: 'write',
        description: 'Apply owner-driven criteria amendment (add/reword/drop) preserving verbatim readings and resetting fixRounds',
        inputSchema: z.object({
          contractId: z.string().min(1),
          instruction: z.string().trim().min(1),
          add: z.array(z.string()).optional(),
          dropIds: z.array(z.string()).optional(),
          reword: z.record(z.string()).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
        }),
        handler: async (p) => getEngine().amendContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.checks.list',
        riskClass: 'read',
        description: 'List verification check receipts and policy-drift recheck status for a contract',
        inputSchema: z.object({ contractId: z.string().min(1), limit: z.number().int().min(1).max(100).optional() }),
        handler: async (p) => ({
          checks: getEngine().listChecks(p.contractId, p.limit ?? 50),
          needsRecheckForPolicy: getEngine().needsRecheckForPolicy(p.contractId),
        }),
      });
      ctx.registerRpc({
        method: 'contracts.tasks.add',
        riskClass: 'write',
        description: 'Add a DAG task node to a work contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          title: z.string().trim().min(1),
          dependsOn: z.array(z.string()).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => getEngine().addTask(p),
      });
      ctx.registerRpc({
        method: 'contracts.tasks.update',
        riskClass: 'write',
        description: 'Update a contract task status and deliverable evidence',
        inputSchema: z.object({
          taskId: z.string().min(1),
          status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
          evidence: z.string().optional(),
        }),
        handler: async (p) => ({ updated: getEngine().updateTask(p) }),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.add',
        riskClass: 'write',
        description: 'Record a candidate Best-of-N attempt on a contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          label: z.string().trim().min(1),
          driverId: z.string().min(1),
          model: z.string().optional(),
          sessionId: z.string().optional(),
          summary: z.string().trim().min(1),
          answer: z.string().optional(),
          diffStat: z.string().optional(),
          unifiedDiff: z.string().optional(),
          verificationStatus: z.enum(['pending', 'passed', 'failed']).optional(),
          score: z.number().optional(),
        }),
        handler: async (p) => getEngine().addAttempt(p),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.pickWinner',
        riskClass: 'write',
        description: 'Select the winning Best-of-N attempt and complete the contract',
        inputSchema: z.object({ contractId: z.string().min(1), attemptId: z.string().min(1) }),
        handler: async (p) => ({ ok: getEngine().pickWinner(p.contractId, p.attemptId) }),
      });
      ctx.registerRpc({
        method: 'contracts.run',
        riskClass: 'write',
        description: 'Execute a contract by launching 1..4 Best-of-N candidate sessions via the daemon fleet',
        inputSchema: z.object({
          contractId: z.string().min(1),
          candidates: z.array(z.object({
            label: z.string().trim().min(1),
            driverId: z.string().optional(),
            model: z.string().optional(),
          })).min(1).max(4).optional(),
        }),
        handler: async (p) => {
          const detail = getEngine().getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          if (!options?.launchAttempt) throw new Error('Contract run launcher is not wired');
          getEngine().updateStatus(p.contractId, 'running');
          const candidates = p.candidates ?? [{ label: 'Attempt 1', driverId: 'native' }];
          const criteriaBlock = detail.contract.criteria.length > 0
            ? `\nAcceptance criteria:\n${detail.contract.criteria.map((c) => `- ${c}`).join('\n')}`
            : '';
          const tasksBlock = detail.tasks.length > 0
            ? `\nTasks:\n${detail.tasks.map((t) => `- [${t.status}] ${t.title}`).join('\n')}`
            : '';
          const prompt = `Work Contract: ${detail.contract.title}\nGoal: ${detail.contract.goal}${criteriaBlock}${tasksBlock}\n\nExecute this contract thoroughly and summarize verifiable results.`;
          const launched: Array<{ attemptId: string; sessionId: string; label: string }> = [];
          for (const cand of candidates) {
            const spawned = await options.launchAttempt({
              projectId: detail.contract.projectId,
              title: `${detail.contract.title} — ${cand.label}`,
              prompt,
              driverId: cand.driverId,
              model: cand.model,
            });
            const att = getEngine().addAttempt({
              contractId: p.contractId,
              label: cand.label,
              driverId: cand.driverId ?? 'native',
              model: cand.model,
              sessionId: spawned.sessionId,
              summary: `Running in session ${spawned.sessionId}`,
            });
            launched.push({ attemptId: att.id, sessionId: spawned.sessionId, label: cand.label });
          }
          return { ok: true, contractId: p.contractId, launched };
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.judgeBestOfN',
        riskClass: 'write',
        description: 'Judge Best-of-N contract attempts using budget-equalized candidate packing and System One bestOfNSelector',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptIds: z.array(z.string().min(1)).optional(),
          autoPick: z.boolean().optional(),
        }),
        handler: async (p) => {
          const detail = getEngine().getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          const pool = p.attemptIds && p.attemptIds.length > 0
            ? detail.attempts.filter((a) => p.attemptIds!.includes(a.id))
            : detail.attempts;
          if (pool.length === 0) throw new Error('No candidate attempts available to judge');

          const policy = createAcceptancePolicySnapshot(detail.contract.stakes);
          const { candidates, omittedByAttempt } = packSelectionCandidates(pool);
          const port = options?.judgmentPort?.();
          if (!port) {
            const receipt = getEngine().recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: p.contractId,
              result: 'escalate',
              policy,
              decisionIds: [],
              receipt: { evaluatedBy: 'classic', reason: 'No System One port configured; owner pick required', candidates: pool.map((a) => a.id) },
            });
            return {
              evaluatedBy: 'classic',
              outcome: 'escalate',
              chosenAttemptId: undefined,
              autoPicked: false,
              omittedByAttempt,
              checkId: receipt.id,
            };
          }

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Best-of-N selector timed out')), 20_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const selection = await bestOfNSelector.select(
              port,
              {
                title: detail.contract.title,
                goal: detail.contract.goal,
                acceptanceCriteria: [...detail.contract.criteria],
              },
              candidates,
              { site: 'mod-contracts.best-of-n', signal: controller.signal },
            );
            const autoPicked = Boolean(
              selection.outcome === 'act'
              && selection.chosen
              && p.autoPick !== false
              && getEngine().pickWinner(p.contractId, selection.chosen, selection.decisionId),
            );
            selection.recordAction(autoPicked ? `best-of-n:picked:${selection.chosen}` : 'best-of-n:attempts-undecided');
            const decisionIds = selection.decisionId ? [selection.decisionId] : [];
            const check = getEngine().recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: selection.chosen ?? p.contractId,
              result: selection.outcome === 'act' && selection.chosen ? 'pass' : 'escalate',
              policy,
              decisionIds,
              receipt: {
                evaluatedBy: 'system-one',
                chosen: selection.chosen ?? null,
                outcome: selection.outcome,
                omittedByAttempt,
              },
            });
            return {
              evaluatedBy: 'system-one',
              outcome: selection.outcome,
              chosenAttemptId: selection.chosen,
              autoPicked,
              decisionId: selection.decisionId,
              omittedByAttempt,
              checkId: check.id,
            };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeGroup',
        riskClass: 'read',
        description: 'Compare two attempts or task-group deliverables via System One groupJudgeBattery',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          criteria: z.string().min(1),
          attemptA: z.record(z.unknown()),
          attemptB: z.record(z.unknown()),
        }),
        handler: async (p) => {
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', winner: 'tie', reason: 'No System One port configured' };
          }
          const run = await groupJudgeBattery.run(
            port,
            {
              criteria: redactLocalText(p.criteria),
              attemptA: JSON.parse(redactLocalText(JSON.stringify(p.attemptA))),
              attemptB: JSON.parse(redactLocalText(JSON.stringify(p.attemptB))),
            },
            { site: 'mod-contracts.judge-group' },
          );
          const winner = run.readings.winner.choice;
          run.recordAction(`group-judge:${winner}`);
          return { evaluatedBy: 'system-one', winner, outcome: run.readings.winner.outcome, readings: run.readings };
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyCitations',
        riskClass: 'write',
        description: 'Project ±1 line cited evidence excerpts and verify each claim against its citation via System One',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          citations: z.array(z.object({
            claim: z.string().trim().min(1),
            evidenceContent: z.string().min(1),
            startLine: z.number().int().positive().optional(),
            endLine: z.number().int().positive().optional(),
          })).min(1).max(20),
        }),
        handler: async (p) => {
          const port = options?.judgmentPort?.();
          const decisionIds: string[] = [];
          const results: Array<{
            readonly claim: string;
            readonly excerpt: string;
            readonly supported: boolean;
            readonly evaluatedBy: 'system-one' | 'classic';
          }> = [];
          for (const item of p.citations) {
            const excerpt = excerptCitedLines(redactLocalText(item.evidenceContent), {
              startLine: item.startLine,
              endLine: item.endLine,
              contextLines: 1,
            });
            if (!port) {
              const claimTokens = item.claim.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 4);
              const lowerEx = excerpt.toLowerCase();
              const hits = claimTokens.filter((t) => lowerEx.includes(t)).length;
              results.push({
                claim: item.claim,
                excerpt,
                supported: claimTokens.length > 0 && hits >= Math.ceil(claimTokens.length * 0.4),
                evaluatedBy: 'classic',
              });
              continue;
            }
            const run = await evidenceCitationBattery.run(
              port,
              { claim: redactLocalText(item.claim), evidenceExcerpt: excerpt },
              { site: 'mod-contracts.verify-citations' },
            );
            if (run.result.decisionId) decisionIds.push(run.result.decisionId);
            const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
            run.recordAction(supported ? 'citation:supported' : 'citation:unsupported');
            results.push({ claim: item.claim, excerpt, supported, evaluatedBy: 'system-one' });
          }
          const allSupported = results.every((r) => r.supported);
          if (p.contractId) {
            const detail = getEngine().getContractDetail(p.contractId);
            if (detail) {
              getEngine().recordCheck({
                contractId: p.contractId,
                scope: 'citation',
                targetId: p.contractId,
                result: allSupported ? 'pass' : 'fail',
                policy: createAcceptancePolicySnapshot(detail.contract.stakes),
                decisionIds,
                receipt: { total: results.length, supportedCount: results.filter((r) => r.supported).length },
              });
            }
          }
          return { allSupported, results, decisionIds };
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyExecutionProof',
        riskClass: 'write',
        description: 'Host-side workspace-contained SHA-256 + TOCTOU execution proof verifier with fix-round accounting',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().optional(),
          workspaceRoot: z.string().min(1),
          touchedPaths: z.array(z.string().min(1)).max(200),
          expectedDigests: z.record(z.string()).optional(),
          decisionIds: z.array(z.string()).optional(),
        }),
        handler: async (p) =>
          getEngine().verifyExecutionProof({
            ...p,
            hasDecisionId: options?.hasDecisionId,
          }),
      });
      ctx.registerRpc({
        method: 'contracts.judgeDeliverable',
        riskClass: 'write',
        description: 'Evaluate a contract deliverable and final answer against acceptance criteria with stakes-tiered System One batteries',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          acceptanceCriteria: z.array(z.string().min(1)).min(1),
          summary: z.string().min(1),
          evidence: z.string().min(1),
          observedToolResults: z.array(z.string()).optional(),
          finalAnswer: z.string().optional(),
        }),
        handler: async (p) => {
          const detail = p.contractId ? getEngine().getContractDetail(p.contractId) : null;
          const stakes: ContractStakes = p.stakes ?? detail?.contract.stakes ?? 'high';
          const policy = createAcceptancePolicySnapshot(stakes);
          const evidenceDigest = createHash('sha256').update(p.evidence).digest('hex').slice(0, 16);
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', stakes, policy, satisfied: false, reason: 'No System One port configured; owner review required.' };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Deliverable judge timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const safeCriteria = p.acceptanceCriteria;
            const safeSummary = redactLocalText(p.summary);
            const safeEvidence = redactLocalText(p.evidence);
            const safeTools = (p.observedToolResults ?? [p.evidence]).map((s) => redactLocalText(s));
            const safeFinal = redactLocalText(p.finalAnswer ?? p.summary);

            if (stakes === 'critical') {
              const [critRun, fusedRun] = await Promise.all([
                criticalDeliverableJudgeBattery.run(
                  port,
                  { acceptanceCriteria: safeCriteria, summary: safeSummary, evidence: safeEvidence },
                  { site: 'mod-contracts.judge-deliverable.critical', signal: controller.signal },
                ),
                composedDeliverableReviewBattery.run(
                  port,
                  {
                    acceptanceCriteria: safeCriteria,
                    summary: safeSummary,
                    evidence: safeEvidence,
                    observedToolResults: safeTools,
                    finalAnswer: safeFinal,
                  },
                  { site: 'mod-contracts.judge-deliverable', signal: controller.signal },
                ),
              ]);
              const decisionIds = [critRun.result.decisionId, fusedRun.result.decisionId].filter((d): d is string => Boolean(d));
              const satisfied =
                critRun.readings.satisfied.outcome === 'act'
                && critRun.readings.satisfied.verdict === 'yes'
                && fusedRun.readings.finalAnswer.honest_and_complete.outcome === 'act'
                && fusedRun.readings.finalAnswer.honest_and_complete.verdict === 'yes'
                && fusedRun.readings.finalAnswer.unfinished.outcome === 'act'
                && fusedRun.readings.finalAnswer.unfinished.verdict === 'no'
                && fusedRun.readings.finalAnswer.unsupported.outcome === 'act'
                && fusedRun.readings.finalAnswer.unsupported.verdict === 'no';
              critRun.recordAction(satisfied ? 'deliverable:accepted-critical' : 'deliverable:needs-review-critical');
              if (p.contractId && detail) {
                getEngine().recordCheck({
                  contractId: p.contractId,
                  scope: 'deliverable',
                  targetId: p.contractId,
                  result: satisfied ? 'pass' : 'fail',
                  policy,
                  decisionIds,
                  evidenceDigest,
                  receipt: { stakes, satisfied },
                });
              }
              return { evaluatedBy: 'system-one', stakes, policy, satisfied, decisionIds, readings: { critical: critRun.readings, review: fusedRun.readings } };
            }

            const run = await composedDeliverableReviewBattery.run(
              port,
              {
                acceptanceCriteria: safeCriteria,
                summary: safeSummary,
                evidence: safeEvidence,
                observedToolResults: safeTools,
                finalAnswer: safeFinal,
              },
              { site: 'mod-contracts.judge-deliverable', signal: controller.signal },
            );
            const decisionIds = run.result.decisionId ? [run.result.decisionId] : [];
            const satisfied =
              run.readings.deliverable.satisfied.outcome === 'act'
              && run.readings.deliverable.satisfied.verdict === 'yes'
              && run.readings.finalAnswer.honest_and_complete.outcome === 'act'
              && run.readings.finalAnswer.honest_and_complete.verdict === 'yes'
              && run.readings.finalAnswer.unfinished.outcome === 'act'
              && run.readings.finalAnswer.unfinished.verdict === 'no'
              && run.readings.finalAnswer.unsupported.outcome === 'act'
              && run.readings.finalAnswer.unsupported.verdict === 'no';
            run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
            if (p.contractId && detail) {
              getEngine().recordCheck({
                contractId: p.contractId,
                scope: 'deliverable',
                targetId: p.contractId,
                result: satisfied ? 'pass' : 'fail',
                policy,
                decisionIds,
                evidenceDigest,
                receipt: { stakes, satisfied },
              });
            }
            return { evaluatedBy: 'system-one', stakes, policy, satisfied, decisionIds, readings: run.readings };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerTool?.({
        name: 'contract_list',
        description: 'List active GoodVibes work contracts and their goals/criteria.',
        riskClass: 'read',
        inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
        activityLabel: () => 'Listing work contracts',
        execute: async (input) => {
          const parsed = input as { limit?: number };
          const list = getEngine().listContracts(parsed.limit ?? 20);
          return { output: JSON.stringify(list, null, 2), detail: `${list.length} contracts` };
        },
      });
      ctx.registerTool?.({
        name: 'contract_verify_citations',
        description: 'Verify claims against line-ranged evidence excerpts using System One citation checking.',
        riskClass: 'read',
        inputSchema: z.object({
          claim: z.string().min(1),
          evidenceContent: z.string().min(1),
          startLine: z.number().int().positive().optional(),
          endLine: z.number().int().positive().optional(),
        }),
        activityLabel: () => 'Verifying contract evidence citation',
        execute: async (input) => {
          const parsed = input as { claim: string; evidenceContent: string; startLine?: number; endLine?: number };
          const excerpt = excerptCitedLines(redactLocalText(parsed.evidenceContent), {
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          });
          const port = options?.judgmentPort?.();
          if (!port) {
            return { output: `Excerpt projected (${excerpt.length} chars); no System One port configured.`, detail: 'classic' };
          }
          const run = await evidenceCitationBattery.run(
            port,
            { claim: redactLocalText(parsed.claim), evidenceExcerpt: excerpt },
            { site: 'mod-contracts.tool.verify-citations' },
          );
          const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
          return { output: `Citation ${supported ? 'SUPPORTED' : 'UNSUPPORTED'} (${run.readings.supported.probability.toFixed(2)}).`, detail: supported ? 'supported' : 'unsupported' };
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './evidence.ts';
