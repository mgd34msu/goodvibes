import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, platform, release, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactValue } from '@goodvibes/redaction';

export interface UsageSummary {
  readonly windowHours: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCostUsd: number;
  readonly byModel: ReadonlyArray<{
    readonly model: string;
    readonly turns: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
  }>;
}

export class ObserveService {
  constructor(
    private readonly db: Database,
    private readonly getExtraSecrets?: () => readonly string[],
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_usage_ledger (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        driver_id TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        recorded_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_recorded ON mod_usage_ledger(recorded_at);
    `);
  }

  recordUsage(input: {
    readonly sessionId: string;
    readonly driverId: string;
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens?: number | undefined;
    readonly costUsd?: number | undefined;
  }): { readonly id: string } {
    const id = `usg_${randomUUID().slice(0, 10)}`;
    this.db.query(`
      INSERT INTO mod_usage_ledger (id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.sessionId,
      input.driverId,
      input.model,
      Math.max(0, Math.floor(input.inputTokens)),
      Math.max(0, Math.floor(input.outputTokens)),
      Math.max(0, Math.floor(input.cacheReadTokens ?? 0)),
      Math.max(0, Number.isFinite(input.costUsd) ? input.costUsd! : 0),
      Date.now(),
    );
    return { id };
  }

  summary(windowHours = 24): UsageSummary {
    const hours = Math.max(1, Math.min(8760, Math.floor(Number.isFinite(windowHours) ? windowHours : 24)));
    const cutoff = Date.now() - hours * 3_600_000;
    const rows = this.db.query<
      { model: string; turns: number; inp: number; out: number; cache: number; cost: number },
      [number]
    >(`
      SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS inp, SUM(output_tokens) AS out,
             SUM(cache_read_tokens) AS cache, SUM(cost_usd) AS cost
      FROM mod_usage_ledger
      WHERE recorded_at >= ?
      GROUP BY model
      ORDER BY cost DESC
      LIMIT 100
    `).all(cutoff);

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCostUsd = 0;
    const byModel = rows.map((r) => {
      totalInputTokens += r.inp ?? 0;
      totalOutputTokens += r.out ?? 0;
      totalCacheReadTokens += r.cache ?? 0;
      totalCostUsd += r.cost ?? 0;
      return {
        model: r.model,
        turns: r.turns,
        inputTokens: r.inp ?? 0,
        outputTokens: r.out ?? 0,
        costUsd: Math.round((r.cost ?? 0) * 1_000_000) / 1_000_000,
      };
    });

    return {
      windowHours: hours,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      byModel,
    };
  }

  /** Export a secret-scrubbed, owner-anonymized diagnostic support bundle. */
  exportSupportBundle(note?: string): Record<string, unknown> {
    let currentUser: string | undefined;
    try { currentUser = userInfo().username; } catch { /* ignore */ }
    const raw = {
      version: '4.0.0-alpha.1',
      generatedAt: new Date().toISOString(),
      platform: platform(),
      osRelease: release(),
      note: note ?? '',
      usage24h: this.summary(24),
      usage7d: this.summary(168),
    };
    return redactValue(raw, 'export', {
      homeDirectory: homedir(),
      ...(currentUser ? { userName: currentUser } : {}),
      secretValues: this.getExtraSecrets?.() ?? [],
    }) as Record<string, unknown>;
  }

  /** Export an OpenTelemetry OTLP/JSON metrics payload (telemetry-tier safe — metadata & numeric counters only). */
  exportOtlpPayload(windowHours = 24): Record<string, unknown> {
    const s = this.summary(windowHours);
    const nowNano = `${Date.now()}000000`;
    return {
      resourceMetrics: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'goodvibes-daemon' } },
              { key: 'service.version', value: { stringValue: '4.0.0-alpha.1' } },
            ],
          },
          scopeMetrics: [
            {
              scope: { name: 'goodvibes.observe' },
              metrics: [
                { name: 'goodvibes.tokens.input', sum: { dataPoints: [{ timeUnixNano: nowNano, asInt: s.totalInputTokens }] } },
                { name: 'goodvibes.tokens.output', sum: { dataPoints: [{ timeUnixNano: nowNano, asInt: s.totalOutputTokens }] } },
                { name: 'goodvibes.cost.usd', gauge: { dataPoints: [{ timeUnixNano: nowNano, asDouble: s.totalCostUsd }] } },
              ],
            },
          ],
        },
      ],
    };
  }
}

export function createObserveModule(
  db: Database,
  getExtraSecrets?: () => readonly string[],
  onServiceReady?: (svc: ObserveService | null) => void,
): GoodVibesModule {
  let svc: ObserveService | null = null;
  const getSvc = (): ObserveService => {
    if (!svc) svc = new ObserveService(db, getExtraSecrets);
    return svc;
  };
  return defineModule({
    manifest: {
      id: 'mod-observe',
      name: 'Observability, Usage & Support Bundles',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Token usage and USD cost ledger plus export-tier redacted diagnostic support bundles',
      capabilities: ['observe.recordUsage', 'observe.summary', 'support.bundle'],
    },
    setup(ctx) {
      onServiceReady?.(getSvc());
      ctx.registerRpc({
        method: 'observe.recordUsage',
        riskClass: 'write',
        description: 'Record token and cost usage for a completed turn',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          driverId: z.string().min(1),
          model: z.string().min(1),
          inputTokens: z.number().int().nonnegative(),
          outputTokens: z.number().int().nonnegative(),
          cacheReadTokens: z.number().int().nonnegative().optional(),
          costUsd: z.number().nonnegative().optional(),
        }),
        handler: async (p) => getSvc().recordUsage(p),
      });
      ctx.registerRpc({
        method: 'observe.summary',
        riskClass: 'read',
        description: 'Summarize token and USD spend over a rolling time window',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => getSvc().summary(p?.windowHours ?? 24),
      });
      ctx.registerRpc({
        method: 'observe.exportOtlp',
        riskClass: 'read',
        description: 'Generate an OpenTelemetry OTLP/JSON usage metrics payload',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => getSvc().exportOtlpPayload(p?.windowHours ?? 24),
      });
      ctx.registerRpc({
        method: 'support.bundle',
        riskClass: 'read',
        description: 'Generate an export-tier redacted diagnostic support bundle',
        inputSchema: z.object({ note: z.string().max(1000).optional() }).optional(),
        handler: async (p) => ({ bundle: getSvc().exportSupportBundle(p?.note) }),
      });
    },
    dispose() {
      onServiceReady?.(null);
    },
  });
}
