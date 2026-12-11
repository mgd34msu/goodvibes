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

  constructor(private readonly github = new GitHubForgeService()) {}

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
    return target;
  }

  list(): CiWatchTarget[] {
    return [...this.targets.values()];
  }

  remove(id: string): boolean {
    return this.targets.delete(id);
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
    return { target: updated, checks };
  }
}

export function createCiWatchModule(service = new CiWatchService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-ci-watch',
      name: 'CI Watch',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Monitor pull request and branch CI checks and detect failures',
      capabilities: ['ci.watch.add', 'ci.watch.list', 'ci.watch.check', 'ci.watch.remove'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'ci.watch.add',
        riskClass: 'write',
        description: 'Watch CI checks for a repository ref',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), ref: z.string().min(1) }),
        handler: async (p) => service.add(p.owner, p.repo, p.ref),
      });
      ctx.registerRpc({
        method: 'ci.watch.list',
        riskClass: 'read',
        description: 'List CI watch targets',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ targets: service.list() }),
      });
      ctx.registerRpc({
        method: 'ci.watch.check',
        riskClass: 'network',
        description: 'Fetch latest CI check runs for a watched ref',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => service.check(p.id),
      });
      ctx.registerRpc({
        method: 'ci.watch.remove',
        riskClass: 'write',
        description: 'Stop watching a CI ref',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: service.remove(p.id) }),
      });
    },
    dispose() {
      service.clear();
    },
  });
}
