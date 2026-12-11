import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, assertSafeServiceBaseUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';

export interface ClusterNodeRecord {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string;
  readonly capabilities: readonly string[];
  readonly loadScore: number;
  readonly draining: boolean;
  readonly lastHeartbeatAt: number;
  readonly online: boolean;
  readonly createdAt: number;
}

function validateNodeEndpoint(raw: string): string {
  return assertSafeServiceBaseUrl(raw, 'cluster node endpoint');
}

export class ClusterCoordinator {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_cluster_nodes (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        load_score REAL NOT NULL DEFAULT 0,
        draining INTEGER NOT NULL DEFAULT 0,
        last_heartbeat_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  registerNode(input: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly endpoint: string;
    readonly capabilities?: readonly string[] | undefined;
    readonly loadScore?: number | undefined;
  }): ClusterNodeRecord {
    const id = input.id?.trim() || `node_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    if (!label) throw new Error('Cluster node label cannot be empty');
    const endpoint = validateNodeEndpoint(input.endpoint);
    const capabilities = [...new Set((input.capabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean))];
    const loadScore = Number.isFinite(input.loadScore) ? Math.max(0, Math.min(100, input.loadScore!)) : 0;
    const now = this.nowFn();
    const row = this.db.query<{ created_at: number; draining: number }, [string, string, string, string, number, number, number]>(`
      INSERT INTO mod_cluster_nodes (id, label, endpoint, capabilities_json, load_score, draining, last_heartbeat_at, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        endpoint = excluded.endpoint,
        capabilities_json = excluded.capabilities_json,
        load_score = excluded.load_score,
        last_heartbeat_at = excluded.last_heartbeat_at
      RETURNING created_at, draining
    `).get(id, label, endpoint, JSON.stringify(capabilities), loadScore, now, now)!;
    return {
      id,
      label,
      endpoint,
      capabilities,
      loadScore,
      draining: row.draining === 1,
      lastHeartbeatAt: now,
      online: true,
      createdAt: row.created_at,
    };
  }

  heartbeat(id: string, loadScore?: number): boolean {
    const now = this.nowFn();
    if (loadScore !== undefined) {
      if (!Number.isFinite(loadScore) || loadScore < 0 || loadScore > 100) {
        throw new Error(`Invalid loadScore: ${loadScore}`);
      }
      return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ?, load_score = ? WHERE id = ?')
        .run(now, loadScore, id).changes > 0;
    }
    return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ? WHERE id = ?')
      .run(now, id).changes > 0;
  }

  setDraining(id: string, draining: boolean): boolean {
    return this.db.query('UPDATE mod_cluster_nodes SET draining = ? WHERE id = ?')
      .run(draining ? 1 : 0, id).changes > 0;
  }

  listNodes(staleAfterMs = 60_000, limit = 200): ClusterNodeRecord[] {
    const threshold = Math.max(1_000, Math.floor(Number.isFinite(staleAfterMs) ? staleAfterMs : 60_000));
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    const cutoff = this.nowFn() - threshold;
    return this.db.query<
      {
        id: string;
        label: string;
        endpoint: string;
        capabilities_json: string;
        load_score: number;
        draining: number;
        last_heartbeat_at: number;
        created_at: number;
      },
      [number]
    >('SELECT * FROM mod_cluster_nodes ORDER BY load_score ASC, last_heartbeat_at DESC, id ASC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      label: r.label,
      endpoint: r.endpoint,
      capabilities: JSON.parse(r.capabilities_json) as string[],
      loadScore: r.load_score,
      draining: r.draining === 1,
      lastHeartbeatAt: r.last_heartbeat_at,
      online: r.last_heartbeat_at >= cutoff,
      createdAt: r.created_at,
    }));
  }

  routeJob(input: { readonly requiredCapabilities?: readonly string[] | undefined; readonly staleAfterMs?: number | undefined }): ClusterNodeRecord | null {
    const required = (input.requiredCapabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
    const candidates = this.listNodes(input.staleAfterMs)
      .filter((n) => n.online && !n.draining)
      .filter((n) => required.every((cap) => n.capabilities.includes(cap)));
    return candidates[0] ?? null;
  }

  /** Dispatch a JSON-RPC job directly to the best online non-draining worker node. */
  async dispatchJob(input: {
    readonly method: string;
    readonly params?: unknown;
    readonly requiredCapabilities?: readonly string[] | undefined;
    readonly bearerToken: string;
    readonly fetchImpl?: typeof fetch | undefined;
  }): Promise<{ readonly node: ClusterNodeRecord; readonly result: unknown }> {
    const node = this.routeJob({ requiredCapabilities: input.requiredCapabilities });
    if (!node) throw new Error('No online non-draining cluster node satisfies requiredCapabilities');
    const fetchImpl = input.fetchImpl ?? fetch;
    const safeEndpoint = await assertSafeServiceBaseUrlResolved(node.endpoint, `cluster node "${node.label}" endpoint`, {
      ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
    });
    const resp = await fetchImpl(`${safeEndpoint}/api/rpc`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.bearerToken}`,
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ method: input.method, params: input.params ?? {} }),
    });
    if (!resp.ok) throw new Error(`Cluster dispatch to "${node.label}" failed: HTTP ${resp.status}`);
    const result = await readBoundedJsonStrict(resp, 1024 * 1024, 'Cluster dispatch response');
    return { node, result };
  }

  removeNode(id: string): boolean {
    return this.db.query('DELETE FROM mod_cluster_nodes WHERE id = ?').run(id).changes > 0;
  }
}

export function createClusterModule(db: Database): GoodVibesModule {
  let coordinator: ClusterCoordinator | null = null;
  const getCoordinator = (): ClusterCoordinator => {
    if (!coordinator) coordinator = new ClusterCoordinator(db);
    return coordinator;
  };
  return defineModule({
    manifest: {
      id: 'mod-cluster',
      name: 'Multi-Node Cluster',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Worker node registration, heartbeat liveness, draining, and capability-aware job routing',
      capabilities: ['cluster.registerNode', 'cluster.heartbeat', 'cluster.setDraining', 'cluster.listNodes', 'cluster.routeJob', 'cluster.removeNode'],
    },
    setup(ctx) {
      getCoordinator();
      ctx.registerRpc({
        method: 'cluster.dispatch',
        riskClass: 'network',
        description: 'Route and forward a JSON-RPC job to the best online non-draining cluster node',
        inputSchema: z.object({
          method: z.string().min(1),
          params: z.unknown().optional(),
          requiredCapabilities: z.array(z.string()).optional(),
          bearerToken: z.string().min(1),
        }),
        handler: async (p) => getCoordinator().dispatchJob(p),
      });
      ctx.registerRpc({
        method: 'cluster.registerNode',
        riskClass: 'admin',
        description: 'Register or update a cluster worker node',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          label: z.string().trim().min(1),
          endpoint: z.string().min(1),
          capabilities: z.array(z.string()).optional(),
          loadScore: z.number().min(0).max(100).optional(),
        }),
        handler: async (p) => getCoordinator().registerNode(p),
      });
      ctx.registerRpc({
        method: 'cluster.heartbeat',
        riskClass: 'write',
        description: 'Record a worker node heartbeat and optional load score',
        inputSchema: z.object({ id: z.string().min(1), loadScore: z.number().min(0).max(100).optional() }),
        handler: async (p) => ({ ok: getCoordinator().heartbeat(p.id, p.loadScore) }),
      });
      ctx.registerRpc({
        method: 'cluster.setDraining',
        riskClass: 'admin',
        description: 'Toggle drain mode on a cluster worker node',
        inputSchema: z.object({ id: z.string().min(1), draining: z.boolean() }),
        handler: async (p) => ({ ok: getCoordinator().setDraining(p.id, p.draining) }),
      });
      ctx.registerRpc({
        method: 'cluster.listNodes',
        riskClass: 'read',
        description: 'List cluster worker nodes and live online status',
        inputSchema: z.object({ staleAfterMs: z.number().int().positive().optional() }).optional(),
        handler: async (p) => ({ nodes: getCoordinator().listNodes(p?.staleAfterMs) }),
      });
      ctx.registerRpc({
        method: 'cluster.routeJob',
        riskClass: 'read',
        description: 'Select the healthiest online non-draining node matching required capabilities',
        inputSchema: z.object({
          requiredCapabilities: z.array(z.string()).optional(),
          staleAfterMs: z.number().int().positive().optional(),
        }).optional(),
        handler: async (p) => ({ node: getCoordinator().routeJob(p ?? {}) }),
      });
      ctx.registerRpc({
        method: 'cluster.removeNode',
        riskClass: 'admin',
        description: 'Remove a cluster worker node',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: getCoordinator().removeNode(p.id) }),
      });
    },
  });
}
