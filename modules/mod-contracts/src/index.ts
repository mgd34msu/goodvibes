import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { composedDeliverableReviewBattery } from './batteries.ts';

export type ContractStatus = 'draft' | 'running' | 'verifying' | 'completed' | 'failed' | 'cancelled';
export type ContractTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface WorkContractRecord {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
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
  readonly summary: string;
  readonly score?: number | undefined;
  readonly winner: boolean;
  readonly createdAt: number;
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
    `);
  }

  createContract(input: {
    readonly projectId: string;
    readonly title: string;
    readonly goal: string;
    readonly criteria?: readonly string[] | undefined;
  }): WorkContractRecord {
    const id = `ctr_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    const goal = redactLocalText(input.goal.trim());
    if (!title || !goal) throw new Error('Contract title and goal are required');
    const criteria = (input.criteria ?? []).map((c) => redactLocalText(c.trim())).filter(Boolean);
    const now = Date.now();
    this.db.query(
      'INSERT INTO mod_contracts (id, project_id, title, goal, criteria_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \'running\', ?, ?)',
    ).run(id, input.projectId, title, goal, JSON.stringify(criteria), now, now);
    return { id, projectId: input.projectId, title, goal, criteria, status: 'running', createdAt: now, updatedAt: now };
  }

  listContracts(limit = 100): WorkContractRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 100)));
    return this.db.query<
      { id: string; project_id: string; title: string; goal: string; criteria_json: string; status: string; created_at: number; updated_at: number },
      [number]
    >('SELECT * FROM mod_contracts ORDER BY updated_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      goal: r.goal,
      criteria: JSON.parse(r.criteria_json) as string[],
      status: r.status as ContractStatus,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getContractDetail(contractId: string): {
    readonly contract: WorkContractRecord;
    readonly tasks: ContractTaskRecord[];
    readonly attempts: ContractAttemptRecord[];
  } | null {
    const r = this.db.query<
      { id: string; project_id: string; title: string; goal: string; criteria_json: string; status: string; created_at: number; updated_at: number },
      [string]
    >('SELECT * FROM mod_contracts WHERE id = ?').get(contractId);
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
    const attempts = this.db.query<
      { id: string; contract_id: string; label: string; driver_id: string; model: string | null; summary: string; score: number | null; winner: number; created_at: number },
      [string]
    >('SELECT * FROM mod_contract_attempts WHERE contract_id = ? ORDER BY created_at ASC LIMIT 50').all(contractId).map((a) => ({
      id: a.id,
      contractId: a.contract_id,
      label: a.label,
      driverId: a.driver_id,
      ...(a.model !== null ? { model: a.model } : {}),
      summary: a.summary,
      ...(a.score !== null ? { score: a.score } : {}),
      winner: a.winner === 1,
      createdAt: a.created_at,
    }));
    return {
      contract: {
        id: r.id,
        projectId: r.project_id,
        title: r.title,
        goal: r.goal,
        criteria: JSON.parse(r.criteria_json) as string[],
        status: r.status as ContractStatus,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      },
      tasks,
      attempts,
    };
  }

  updateStatus(contractId: string, status: ContractStatus): boolean {
    return this.db.query('UPDATE mod_contracts SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), contractId).changes > 0;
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
    readonly summary: string;
    readonly score?: number | undefined;
  }): ContractAttemptRecord {
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_contracts WHERE id = ?').get(input.contractId);
    if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
    const id = `att_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    const summary = redactLocalText(input.summary.trim());
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_contract_attempts (id, contract_id, label, driver_id, model, summary, score, winner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
    ).run(id, input.contractId, label, input.driverId, input.model ?? null, summary, input.score ?? null, createdAt);
    return {
      id,
      contractId: input.contractId,
      label,
      driverId: input.driverId,
      ...(input.model ? { model: input.model } : {}),
      summary,
      ...(input.score !== undefined ? { score: input.score } : {}),
      winner: false,
      createdAt,
    };
  }

  pickWinner(contractId: string, attemptId: string): boolean {
    return this.db.transaction(() => {
      const target = this.db.query<{ id: string }, [string, string]>(
        'SELECT id FROM mod_contract_attempts WHERE id = ? AND contract_id = ?',
      ).get(attemptId, contractId);
      if (!target) return false;
      this.db.query('UPDATE mod_contract_attempts SET winner = 0 WHERE contract_id = ?').run(contractId);
      this.db.query('UPDATE mod_contract_attempts SET winner = 1 WHERE id = ?').run(attemptId);
      this.db.query('UPDATE mod_contracts SET status = \'completed\', updated_at = ? WHERE id = ?').run(Date.now(), contractId);
      return true;
    })();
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
      description: 'Durable goal contracts, DAG task graphs, deliverables evidence, and best-of-N candidate selection',
      capabilities: [
        'contracts.create',
        'contracts.list',
        'contracts.detail',
        'contracts.updateStatus',
        'contracts.tasks.add',
        'contracts.tasks.update',
        'contracts.attempts.add',
        'contracts.attempts.pickWinner',
      ],
    },
    setup(ctx) {
      getEngine();
      ctx.registerRpc({
        method: 'contracts.create',
        riskClass: 'write',
        description: 'Create a durable work contract with goal and acceptance criteria',
        inputSchema: z.object({
          projectId: z.string().min(1),
          title: z.string().trim().min(1),
          goal: z.string().trim().min(1),
          criteria: z.array(z.string()).optional(),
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
        description: 'Get full contract details including task DAG and best-of-N attempts',
        inputSchema: z.object({ contractId: z.string().min(1) }),
        handler: async (p) => {
          const detail = getEngine().getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'contracts.updateStatus',
        riskClass: 'write',
        description: 'Update work contract status',
        inputSchema: z.object({
          contractId: z.string().min(1),
          status: z.enum(['draft', 'running', 'verifying', 'completed', 'failed', 'cancelled']),
        }),
        handler: async (p) => ({ ok: getEngine().updateStatus(p.contractId, p.status) }),
      });
      ctx.registerRpc({
        method: 'contracts.tasks.add',
        riskClass: 'write',
        description: 'Add a DAG task to a work contract',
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
        description: 'Update a contract task status and evidence',
        inputSchema: z.object({
          taskId: z.string().min(1),
          status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
          evidence: z.string().optional(),
        }),
        handler: async (p) => ({ ok: getEngine().updateTask(p) }),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.add',
        riskClass: 'write',
        description: 'Record a candidate attempt for best-of-N comparison',
        inputSchema: z.object({
          contractId: z.string().min(1),
          label: z.string().trim().min(1),
          driverId: z.string().trim().min(1),
          model: z.string().optional(),
          summary: z.string().trim().min(1),
          score: z.number().optional(),
        }),
        handler: async (p) => getEngine().addAttempt(p),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.pickWinner',
        riskClass: 'admin',
        description: 'Confirm the winning candidate attempt and mark contract completed',
        inputSchema: z.object({ contractId: z.string().min(1), attemptId: z.string().min(1) }),
        handler: async (p) => ({ ok: getEngine().pickWinner(p.contractId, p.attemptId) }),
      });
      ctx.registerRpc({
        method: 'contracts.run',
        riskClass: 'write',
        description: 'Autonomously launch a contract goal or parallel Best-of-N candidate attempts across drivers/models',
        inputSchema: z.object({
          contractId: z.string().min(1),
          candidates: z.array(z.object({
            label: z.string().trim().min(1),
            driverId: z.string().trim().min(1).optional(),
            model: z.string().trim().min(1).optional(),
          })).min(1).max(5).optional(),
        }),
        handler: async (p) => {
          const detail = getEngine().getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          if (!options?.launchAttempt) throw new Error('Contract launcher is not wired in this runtime');
          getEngine().updateStatus(p.contractId, 'running');
          const candidates = p.candidates ?? [{ label: 'Primary attempt', driverId: 'native' }];
          const prompt = [
            `Work Contract: ${detail.contract.title}`,
            `Goal: ${detail.contract.goal}`,
            ...(detail.contract.criteria.length > 0 ? ['Acceptance Criteria:', ...detail.contract.criteria.map((c) => `- ${c}`)] : []),
          ].join('\n');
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
              summary: `Running in session ${spawned.sessionId}`,
            });
            launched.push({ attemptId: att.id, sessionId: spawned.sessionId, label: cand.label });
          }
          return { ok: true, contractId: p.contractId, launched };
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeDeliverable',
        riskClass: 'read',
        description: 'Evaluate a contract deliverable and final answer against acceptance criteria via System One batteries',
        inputSchema: z.object({
          acceptanceCriteria: z.array(z.string().min(1)).min(1),
          summary: z.string().min(1),
          evidence: z.string().min(1),
          observedToolResults: z.array(z.string()).optional(),
          finalAnswer: z.string().optional(),
        }),
        handler: async (p) => {
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', satisfied: false, reason: 'No System One port configured; owner review required.' };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Deliverable judge timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const run = await composedDeliverableReviewBattery.run(
              port,
              {
                acceptanceCriteria: p.acceptanceCriteria,
                summary: redactLocalText(p.summary),
                evidence: redactLocalText(p.evidence),
                observedToolResults: (p.observedToolResults ?? [p.evidence]).map((s) => redactLocalText(s)),
                finalAnswer: redactLocalText(p.finalAnswer ?? p.summary),
              },
              { site: 'mod-contracts.judge-deliverable', signal: controller.signal },
            );
            const satisfied =
              run.readings.deliverable.satisfied.outcome === 'act'
              && run.readings.deliverable.satisfied.verdict === 'yes'
              && run.readings.finalAnswer.honest_and_complete.outcome === 'act'
              && run.readings.finalAnswer.honest_and_complete.verdict === 'yes';
            run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
            return { evaluatedBy: 'system-one', satisfied, readings: run.readings };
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
    },
  });
}

export * from './batteries.ts';
