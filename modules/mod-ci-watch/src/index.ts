import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { GitHubForgeService, type GitHubCheckRun } from '@goodvibes/forge-github';
import { detectCiPushInCommand, resolveGitPushTarget, type ResolvedGitPushTarget } from './auto-watch.ts';
import { buildCiRepairPrompt, type CiRepairBrief } from './repair-prompt.ts';

export * from './auto-watch.ts';
export * from './repair-prompt.ts';

export interface CiWatchTarget {
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus: 'pending' | 'passing' | 'failing';
  readonly failingChecks: readonly string[];
  readonly contractId?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly autoRetire: boolean;
  readonly retiredAt?: number | undefined;
  readonly policyRevision: string;
  readonly maxRepairs: number;
  readonly repairAttempts: number;
  readonly updatedAt: number;
}

export type CiContinuationStatus = 'running' | 'completed' | 'failed' | 'revoked' | 'resolved';

export interface CiContinuationRecord {
  readonly id: string;
  readonly watchId: string;
  readonly contractId?: string | undefined;
  readonly repo: string;
  readonly ref: string;
  readonly failingChecks: readonly string[];
  readonly sessionId?: string | undefined;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly policyRevision: string;
  readonly status: CiContinuationStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AddCiWatchOptions {
  readonly contractId?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly autoRetire?: boolean | undefined;
  readonly policyRevision?: string | undefined;
  readonly maxRepairs?: number | undefined;
}

export interface BeginContinuationInput {
  readonly watchId: string;
  readonly failingChecks: readonly string[];
  readonly logs?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly contractGoal?: string | undefined;
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly expectedPolicyRevision?: string | undefined;
}

export interface BeginContinuationResult {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
  readonly continuation?: CiContinuationRecord | undefined;
  readonly repairPrompt?: string | undefined;
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);
const DEFAULT_MAX_REPAIRS = 3;
const MAX_RETAINED_CONTINUATIONS = 500;

interface TargetDbRow {
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly last_status: string;
  readonly failing_checks_json: string;
  readonly contract_id: string | null;
  readonly pr_number: number | null;
  readonly auto_retire: number;
  readonly retired_at: number | null;
  readonly policy_revision: string;
  readonly max_repairs: number;
  readonly repair_attempts: number;
  readonly updated_at: number;
}

interface ContinuationDbRow {
  readonly id: string;
  readonly watch_id: string;
  readonly contract_id: string | null;
  readonly repo: string;
  readonly ref: string;
  readonly failing_checks_json: string;
  readonly session_id: string | null;
  readonly attempt_number: number;
  readonly max_attempts: number;
  readonly policy_revision: string;
  readonly status: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export class CiWatchService {
  private readonly targets = new Map<string, CiWatchTarget>();
  private readonly continuations = new Map<string, CiContinuationRecord>();

  constructor(
    private readonly github = new GitHubForgeService(),
    private readonly db?: Database,
  ) {
    if (this.db) {
      this.ensureSchema(this.db);
      this.loadFromDb(this.db);
    }
  }

  private ensureSchema(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mod_ci_watch_targets (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        repo TEXT NOT NULL,
        ref TEXT NOT NULL,
        last_status TEXT NOT NULL,
        failing_checks_json TEXT NOT NULL,
        contract_id TEXT,
        pr_number INTEGER,
        auto_retire INTEGER NOT NULL DEFAULT 1,
        retired_at INTEGER,
        policy_revision TEXT NOT NULL DEFAULT 'v1',
        max_repairs INTEGER NOT NULL DEFAULT 3,
        repair_attempts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_ci_continuations (
        id TEXT PRIMARY KEY,
        watch_id TEXT NOT NULL,
        contract_id TEXT,
        repo TEXT NOT NULL,
        ref TEXT NOT NULL,
        failing_checks_json TEXT NOT NULL,
        session_id TEXT,
        attempt_number INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        policy_revision TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ci_cont_watch ON mod_ci_continuations(watch_id, created_at);
    `);

    const cols = new Set(
      db.query<{ name: string }, []>('PRAGMA table_info(mod_ci_watch_targets)').all().map((c) => c.name),
    );
    const additions: readonly [string, string][] = [
      ['contract_id', 'TEXT'],
      ['pr_number', 'INTEGER'],
      ['auto_retire', 'INTEGER NOT NULL DEFAULT 1'],
      ['retired_at', 'INTEGER'],
      ['policy_revision', "TEXT NOT NULL DEFAULT 'v1'"],
      ['max_repairs', 'INTEGER NOT NULL DEFAULT 3'],
      ['repair_attempts', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE mod_ci_watch_targets ADD COLUMN ${col} ${def}`);
      }
    }
  }

  private loadFromDb(db: Database): void {
    const rows = db.query<TargetDbRow, []>('SELECT * FROM mod_ci_watch_targets ORDER BY updated_at DESC').all();
    for (const r of rows) {
      this.targets.set(r.id, {
        id: r.id,
        owner: r.owner,
        repo: r.repo,
        ref: r.ref,
        lastStatus: r.last_status as CiWatchTarget['lastStatus'],
        failingChecks: JSON.parse(r.failing_checks_json || '[]') as string[],
        ...(r.contract_id !== null ? { contractId: r.contract_id } : {}),
        ...(r.pr_number !== null ? { prNumber: r.pr_number } : {}),
        autoRetire: r.auto_retire !== 0,
        ...(r.retired_at !== null ? { retiredAt: r.retired_at } : {}),
        policyRevision: r.policy_revision || 'v1',
        maxRepairs: r.max_repairs ?? DEFAULT_MAX_REPAIRS,
        repairAttempts: r.repair_attempts ?? 0,
        updatedAt: r.updated_at,
      });
    }
    const cRows = db.query<ContinuationDbRow, []>(
      'SELECT * FROM mod_ci_continuations ORDER BY created_at DESC LIMIT 500',
    ).all();
    for (const c of cRows) {
      this.continuations.set(c.id, this.mapContinuationRow(c));
    }
  }

  private mapContinuationRow(c: ContinuationDbRow): CiContinuationRecord {
    return {
      id: c.id,
      watchId: c.watch_id,
      ...(c.contract_id !== null ? { contractId: c.contract_id } : {}),
      repo: c.repo,
      ref: c.ref,
      failingChecks: JSON.parse(c.failing_checks_json || '[]') as string[],
      ...(c.session_id !== null ? { sessionId: c.session_id } : {}),
      attemptNumber: c.attempt_number,
      maxAttempts: c.max_attempts,
      policyRevision: c.policy_revision,
      status: c.status as CiContinuationStatus,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    };
  }

  private persist(target: CiWatchTarget): void {
    this.db?.query(`
      INSERT OR REPLACE INTO mod_ci_watch_targets
      (id, owner, repo, ref, last_status, failing_checks_json, contract_id, pr_number, auto_retire, retired_at, policy_revision, max_repairs, repair_attempts, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      target.id,
      target.owner,
      target.repo,
      target.ref,
      target.lastStatus,
      JSON.stringify(target.failingChecks),
      target.contractId ?? null,
      target.prNumber ?? null,
      target.autoRetire ? 1 : 0,
      target.retiredAt ?? null,
      target.policyRevision,
      target.maxRepairs,
      target.repairAttempts,
      target.updatedAt,
    );
  }

  private persistContinuation(rec: CiContinuationRecord): void {
    this.db?.query(`
      INSERT OR REPLACE INTO mod_ci_continuations
      (id, watch_id, contract_id, repo, ref, failing_checks_json, session_id, attempt_number, max_attempts, policy_revision, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.id,
      rec.watchId,
      rec.contractId ?? null,
      rec.repo,
      rec.ref,
      JSON.stringify(rec.failingChecks),
      rec.sessionId ?? null,
      rec.attemptNumber,
      rec.maxAttempts,
      rec.policyRevision,
      rec.status,
      rec.createdAt,
      rec.updatedAt,
    );
    this.db?.query(`
      DELETE FROM mod_ci_continuations
      WHERE id NOT IN (SELECT id FROM mod_ci_continuations ORDER BY created_at DESC LIMIT ?)
    `).run(MAX_RETAINED_CONTINUATIONS);
    while (this.continuations.size > MAX_RETAINED_CONTINUATIONS) {
      const oldest = this.continuations.keys().next().value;
      if (oldest === undefined) break;
      this.continuations.delete(oldest);
    }
  }

  add(owner: string, repo: string, ref: string, opts?: AddCiWatchOptions): CiWatchTarget {
    const id = `ci_${randomUUID().slice(0, 10)}`;
    const target: CiWatchTarget = {
      id,
      owner,
      repo,
      ref,
      lastStatus: 'pending',
      failingChecks: [],
      ...(opts?.contractId ? { contractId: opts.contractId } : {}),
      ...(opts?.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
      autoRetire: opts?.autoRetire ?? true,
      policyRevision: opts?.policyRevision ?? 'v1',
      maxRepairs: Math.max(0, Math.min(opts?.maxRepairs ?? DEFAULT_MAX_REPAIRS, 20)),
      repairAttempts: 0,
      updatedAt: Date.now(),
    };
    this.targets.set(id, target);
    this.persist(target);
    return target;
  }

  /**
   * Auto-mint a CI watch when a shell command performs `git push` or `gh pr create`.
   * Reuses an existing non-retired watch for the same owner/repo/ref to prevent duplicates.
   */
  async autoMintFromCommand(
    command: string,
    cwd: string,
    opts?: AddCiWatchOptions & {
      readonly resolveTarget?: ((cwd: string, detected: NonNullable<ReturnType<typeof detectCiPushInCommand>>) => Promise<ResolvedGitPushTarget | null>) | undefined;
    },
  ): Promise<{ readonly minted: boolean; readonly target?: CiWatchTarget | undefined; readonly reason?: string | undefined }> {
    const detected = detectCiPushInCommand(command);
    if (!detected) {
      return { minted: false, reason: 'Command is not a push or PR creation' };
    }
    const resolved = opts?.resolveTarget
      ? await opts.resolveTarget(cwd, detected)
      : await resolveGitPushTarget(cwd, detected);
    if (!resolved) {
      return { minted: false, reason: 'Could not resolve GitHub origin remote or branch for push' };
    }
    const existing = [...this.targets.values()].find(
      (t) => t.retiredAt === undefined && t.owner === resolved.owner && t.repo === resolved.repo && t.ref === resolved.ref,
    );
    if (existing) {
      // Re-arm status to 'pending' on a new push so a follow-up failure on repair fix #1 fires attempt #2
      if (existing.lastStatus !== 'pending') {
        const rearmed: CiWatchTarget = {
          ...existing,
          lastStatus: 'pending',
          failingChecks: [],
          updatedAt: Date.now(),
        };
        this.targets.set(existing.id, rearmed);
        this.persist(rearmed);
        return { minted: false, target: rearmed, reason: 'Active watch re-armed for new push' };
      }
      return { minted: false, target: existing, reason: 'Active watch already exists for this ref' };
    }
    const target = this.add(resolved.owner, resolved.repo, resolved.ref, {
      ...opts,
      autoRetire: opts?.autoRetire ?? true,
    });
    return { minted: true, target };
  }

  list(includeRetired = false): CiWatchTarget[] {
    const all = [...this.targets.values()];
    return includeRetired ? all : all.filter((t) => t.retiredAt === undefined);
  }

  get(id: string): CiWatchTarget | undefined {
    return this.targets.get(id);
  }

  remove(id: string): boolean {
    const delMem = this.targets.delete(id);
    for (const [cid, cont] of [...this.continuations.entries()]) {
      if (cont.watchId === id) this.continuations.delete(cid);
    }
    this.db?.query('DELETE FROM mod_ci_continuations WHERE watch_id = ?').run(id);
    const delDb = this.db ? this.db.query('DELETE FROM mod_ci_watch_targets WHERE id = ?').run(id).changes > 0 : false;
    return delMem || delDb;
  }

  clear(): void {
    this.targets.clear();
    this.continuations.clear();
  }

  beginContinuation(input: BeginContinuationInput): BeginContinuationResult {
    const target = this.targets.get(input.watchId);
    if (!target) {
      return { allowed: false, reason: `Unknown CI watch target: ${input.watchId}` };
    }
    if (target.retiredAt !== undefined) {
      return { allowed: false, reason: `CI watch ${target.id} is already retired` };
    }
    if (input.expectedPolicyRevision !== undefined && input.expectedPolicyRevision !== target.policyRevision) {
      return {
        allowed: false,
        reason: `Policy revision mismatch (${input.expectedPolicyRevision} !== ${target.policyRevision}); autonomous CI repair revoked`,
      };
    }
    if (target.repairAttempts >= target.maxRepairs) {
      return {
        allowed: false,
        reason: `Max CI repair attempts reached (${target.repairAttempts}/${target.maxRepairs}) for ${target.owner}/${target.repo}@${target.ref}`,
      };
    }

    const attemptNumber = target.repairAttempts + 1;
    const now = Date.now();
    const updatedTarget: CiWatchTarget = {
      ...target,
      repairAttempts: attemptNumber,
      updatedAt: now,
    };
    this.targets.set(target.id, updatedTarget);
    this.persist(updatedTarget);

    const cont: CiContinuationRecord = {
      id: `cicont_${randomUUID().slice(0, 10)}`,
      watchId: target.id,
      ...(target.contractId ? { contractId: target.contractId } : {}),
      repo: `${target.owner}/${target.repo}`,
      ref: target.ref,
      failingChecks: [...input.failingChecks],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      attemptNumber,
      maxAttempts: target.maxRepairs,
      policyRevision: target.policyRevision,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
    this.continuations.set(cont.id, cont);
    this.persistContinuation(cont);

    const brief: CiRepairBrief = {
      repo: `${target.owner}/${target.repo}`,
      ref: target.ref,
      ...(target.prNumber !== undefined ? { prNumber: target.prNumber } : {}),
      failingJobs: input.failingChecks,
      logs: input.logs ?? '',
      ...(input.contractGoal ? { contractGoal: input.contractGoal } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      attemptNumber,
      maxAttempts: target.maxRepairs,
    };
    return {
      allowed: true,
      continuation: cont,
      repairPrompt: buildCiRepairPrompt(brief),
    };
  }

  completeContinuation(id: string, status: CiContinuationStatus, sessionId?: string): CiContinuationRecord | undefined {
    const existing = this.continuations.get(id);
    if (!existing) return undefined;
    const updated: CiContinuationRecord = {
      ...existing,
      status,
      ...(sessionId ? { sessionId } : {}),
      updatedAt: Date.now(),
    };
    this.continuations.set(id, updated);
    this.persistContinuation(updated);
    return updated;
  }

  revokeContinuation(id: string): boolean {
    const updated = this.completeContinuation(id, 'revoked');
    return updated !== undefined;
  }

  revokeContinuationsForPolicyChange(watchId: string, newPolicyRevision: string): number {
    const target = this.targets.get(watchId);
    const now = Date.now();
    if (target) {
      const updatedTarget: CiWatchTarget = { ...target, policyRevision: newPolicyRevision, updatedAt: now };
      this.targets.set(watchId, updatedTarget);
      this.persist(updatedTarget);
    }
    let revoked = 0;
    for (const cont of this.continuations.values()) {
      if (cont.watchId === watchId && cont.status === 'running') {
        this.completeContinuation(cont.id, 'revoked');
        revoked += 1;
      }
    }
    return revoked;
  }

  listContinuations(watchId?: string, limit = 50): CiContinuationRecord[] {
    const items = [...this.continuations.values()]
      .filter((c) => !watchId || c.watchId === watchId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return items.slice(0, Math.max(1, Math.min(limit, 500)));
  }

  async check(id: string): Promise<{ target: CiWatchTarget; checks: GitHubCheckRun[] }> {
    const existing = this.targets.get(id);
    if (!existing) throw new Error(`Unknown CI watch target: ${id}`);
    const checks = await this.github.getChecks(existing.owner, existing.repo, existing.ref);
    const failing = checks
      .filter((c) => c.conclusion !== null && FAILING_CONCLUSIONS.has(c.conclusion))
      .map((c) => c.name);
    const allCompleted = checks.length > 0 && checks.every((c) => c.status === 'completed');
    const lastStatus: CiWatchTarget['lastStatus'] = failing.length > 0
      ? 'failing'
      : allCompleted
        ? 'passing'
        : 'pending';
    const now = Date.now();
    const shouldRetire = lastStatus === 'passing' && existing.autoRetire;
    const updated: CiWatchTarget = {
      ...existing,
      lastStatus,
      failingChecks: failing,
      ...(shouldRetire ? { retiredAt: now } : {}),
      updatedAt: now,
    };
    this.targets.set(id, updated);
    this.persist(updated);

    // Passing checks automatically resolve open repair continuations for this watch
    if (lastStatus === 'passing') {
      for (const cont of this.continuations.values()) {
        if (cont.watchId === id && cont.status === 'running') {
          this.completeContinuation(cont.id, 'resolved');
        }
      }
    }
    return { target: updated, checks };
  }
}

export function createCiWatchModule(
  serviceOrFactory: CiWatchService | (() => CiWatchService) = () => new CiWatchService(),
  options?: {
    readonly onFailure?: ((target: CiWatchTarget) => Promise<void> | void) | undefined;
    readonly pollIntervalMs?: number | undefined;
    readonly onReady?: ((svc: CiWatchService | null) => void) | undefined;
  },
): GoodVibesModule {
  let service: CiWatchService | null = typeof serviceOrFactory === 'function' ? null : serviceOrFactory;
  const getService = (): CiWatchService => {
    if (!service) service = typeof serviceOrFactory === 'function' ? serviceOrFactory() : serviceOrFactory;
    return service;
  };
  let poller: ReturnType<typeof setInterval> | null = null;
  const inFlightChecks = new Set<string>();
  return defineModule({
    manifest: {
      id: 'mod-ci-watch',
      name: 'CI Watch',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Persistent pull request and branch CI monitoring with push auto-minting, hardened repair prompts, and bounded continuation ledgers',
      capabilities: [
        'ci.watch.add',
        'ci.watch.list',
        'ci.watch.check',
        'ci.watch.remove',
        'ci.watch.autoMint',
        'ci.watch.continuations',
        'ci.watch.revokeContinuation',
      ],
    },
    setup(ctx) {
      const svc = getService();
      options?.onReady?.(svc);
      if (poller) { clearInterval(poller); poller = null; }
      if (options?.onFailure && options.pollIntervalMs && options.pollIntervalMs >= 10_000) {
        poller = setInterval(() => {
          for (const t of svc.list(false)) {
            if (inFlightChecks.has(t.id)) continue;
            inFlightChecks.add(t.id);
            const prevStatus = t.lastStatus;
            void svc.check(t.id).then(({ target }) => {
              if (target.lastStatus === 'failing' && prevStatus !== 'failing') {
                void Promise.resolve(options.onFailure!(target)).catch(() => {});
              }
            }).catch(() => {}).finally(() => {
              inFlightChecks.delete(t.id);
            });
          }
        }, options.pollIntervalMs);
        (poller as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'ci.watch.add',
        riskClass: 'write',
        description: 'Watch CI checks for a repository ref',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          ref: z.string().min(1),
          contractId: z.string().min(1).optional(),
          prNumber: z.number().int().positive().optional(),
          autoRetire: z.boolean().optional(),
          policyRevision: z.string().min(1).optional(),
          maxRepairs: z.number().int().min(0).max(20).optional(),
        }),
        handler: async (p) => svc.add(p.owner, p.repo, p.ref, p),
      });
      ctx.registerRpc({
        method: 'ci.watch.list',
        riskClass: 'read',
        description: 'List CI watch targets',
        inputSchema: z.object({ includeRetired: z.boolean().optional() }).optional(),
        handler: async (p) => ({ targets: svc.list(p?.includeRetired ?? false) }),
      });
      ctx.registerRpc({
        method: 'ci.watch.check',
        riskClass: 'network',
        description: 'Fetch latest CI check runs for a watched ref',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => svc.check(p.id),
      });
      ctx.registerRpc({
        method: 'ci.watch.remove',
        riskClass: 'write',
        description: 'Stop watching a CI ref',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: svc.remove(p.id) }),
      });
      ctx.registerRpc({
        method: 'ci.watch.autoMint',
        riskClass: 'write',
        description: 'Detect a git push or PR creation command and mint a CI watch automatically',
        inputSchema: z.object({
          command: z.string().min(1),
          cwd: z.string().min(1),
          contractId: z.string().min(1).optional(),
          maxRepairs: z.number().int().min(0).max(20).optional(),
        }),
        handler: async (p) => svc.autoMintFromCommand(p.command, p.cwd, p),
      });
      ctx.registerRpc({
        method: 'ci.watch.continuations',
        riskClass: 'read',
        description: 'List CI repair continuation attempts and statuses',
        inputSchema: z.object({
          watchId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }).optional(),
        handler: async (p) => ({ continuations: svc.listContinuations(p?.watchId, p?.limit) }),
      });
      ctx.registerRpc({
        method: 'ci.watch.revokeContinuation',
        riskClass: 'admin',
        description: 'Revoke a CI repair continuation or all continuations for a watch on policy change',
        inputSchema: z.object({
          id: z.string().min(1).optional(),
          watchId: z.string().min(1).optional(),
          newPolicyRevision: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.watchId && p.newPolicyRevision) {
            return { revokedCount: svc.revokeContinuationsForPolicyChange(p.watchId, p.newPolicyRevision) };
          }
          if (p.id) {
            return { revoked: svc.revokeContinuation(p.id) };
          }
          throw new Error('Provide either continuation id or watchId + newPolicyRevision');
        },
      });
    },
    dispose() {
      if (poller) { clearInterval(poller); poller = null; }
      options?.onReady?.(null);
      service?.clear();
      if (typeof serviceOrFactory === 'function') service = null;
    },
  });
}
