import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { GitHubForgeService, type GitHubCheckRun } from '@goodvibes/forge-github';

export interface CiWatchTarget {
  readonly id: string;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus: 'pending' | 'passing' | 'failing';
  readonly failingChecks: readonly string[];
  readonly updatedAt: number;
}

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);

export class CiWatchService {
  private readonly targets = new Map<string, CiWatchTarget>();

  constructor(
    private readonly github = new GitHubForgeService(),
    private readonly db?: Database,
  ) {
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mod_ci_watch_targets (
          id TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          repo TEXT NOT NULL,
          ref TEXT NOT NULL,
          last_status TEXT NOT NULL,
          failing_checks_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      const rows = this.db.query<
        { id: string; owner: string; repo: string; ref: string; last_status: string; failing_checks_json: string; updated_at: number },
        []
      >('SELECT * FROM mod_ci_watch_targets ORDER BY updated_at DESC').all();
      for (const r of rows) {
        this.targets.set(r.id, {
          id: r.id,
          owner: r.owner,
          repo: r.repo,
          ref: r.ref,
          lastStatus: r.last_status as CiWatchTarget['lastStatus'],
          failingChecks: JSON.parse(r.failing_checks_json || '[]') as string[],
          updatedAt: r.updated_at,
        });
      }
    }
  }

  private persist(target: CiWatchTarget): void {
    this.db?.query(
      'INSERT OR REPLACE INTO mod_ci_watch_targets (id, owner, repo, ref, last_status, failing_checks_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(target.id, target.owner, target.repo, target.ref, target.lastStatus, JSON.stringify(target.failingChecks), target.updatedAt);
  }

  add(owner: string, repo: string, ref: string): CiWatchTarget {
    const id = `ci_${randomUUID().slice(0, 10)}`;
    const target: CiWatchTarget = {
      id,
      owner,
      repo,
      ref,
      lastStatus: 'pending',
      failingChecks: [],
      updatedAt: Date.now(),
    };
    this.targets.set(id, target);
    this.persist(target);
    return target;
  }

  list(): CiWatchTarget[] {
    return [...this.targets.values()];
  }

  remove(id: string): boolean {
    const delMem = this.targets.delete(id);
    const delDb = this.db ? this.db.query('DELETE FROM mod_ci_watch_targets WHERE id = ?').run(id).changes > 0 : false;
    return delMem || delDb;
  }

  clear(): void {
    this.targets.clear();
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
    const updated: CiWatchTarget = {
      ...existing,
      lastStatus,
      failingChecks: failing,
      updatedAt: Date.now(),
    };
    this.targets.set(id, updated);
    this.persist(updated);
    return { target: updated, checks };
  }
}

export function createCiWatchModule(
  serviceOrFactory: CiWatchService | (() => CiWatchService) = () => new CiWatchService(),
  options?: {
    readonly onFailure?: ((target: CiWatchTarget) => Promise<void> | void) | undefined;
    readonly pollIntervalMs?: number | undefined;
  },
): GoodVibesModule {
  let service: CiWatchService | null = typeof serviceOrFactory === 'function' ? null : serviceOrFactory;
  const getService = (): CiWatchService => {
    if (!service) service = typeof serviceOrFactory === 'function' ? serviceOrFactory() : serviceOrFactory;
    return service;
  };
  let poller: ReturnType<typeof setInterval> | null = null;
  return defineModule({
    manifest: {
      id: 'mod-ci-watch',
      name: 'CI Watch',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Persistent pull request and branch CI check monitoring with live polling and autonomous failure triggers',
      capabilities: ['ci.watch.add', 'ci.watch.list', 'ci.watch.check', 'ci.watch.remove'],
    },
    setup(ctx) {
      const svc = getService();
      if (poller) { clearInterval(poller); poller = null; }
      if (options?.onFailure && options.pollIntervalMs && options.pollIntervalMs >= 10_000) {
        poller = setInterval(() => {
          for (const t of svc.list()) {
            const prevStatus = t.lastStatus;
            void svc.check(t.id).then(({ target }) => {
              if (target.lastStatus === 'failing' && prevStatus !== 'failing') {
                void Promise.resolve(options.onFailure!(target)).catch(() => {});
              }
            }).catch(() => {});
          }
        }, options.pollIntervalMs);
        (poller as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'ci.watch.add',
        riskClass: 'write',
        description: 'Watch CI checks for a repository ref',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), ref: z.string().min(1) }),
        handler: async (p) => svc.add(p.owner, p.repo, p.ref),
      });
      ctx.registerRpc({
        method: 'ci.watch.list',
        riskClass: 'read',
        description: 'List CI watch targets',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ targets: svc.list() }),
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
    },
    dispose() {
      if (poller) { clearInterval(poller); poller = null; }
      service?.clear();
      if (typeof serviceOrFactory === 'function') service = null;
    },
  });
}
