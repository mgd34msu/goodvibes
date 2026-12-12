import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, platform, release, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { DecisionLog } from '@goodvibes/judgment';
import { platformDecisionRegistry } from '@goodvibes/policy';
import { redactValue } from '@goodvibes/redaction';
import {
  computeJudgmentAccuracy,
  computeJudgmentDrift,
  JudgmentVolumeMonitor,
  type DriftWindowOptions,
  type JudgmentAccuracySummary,
  type JudgmentDriftSummary,
  type JudgmentVolumeAlert,
  type JudgmentVolumeBudget,
  type JudgmentVolumeMonitorSettings,
  type JudgmentVolumeMonitorSettingsPatch,
} from './judgment-monitors.ts';
import {
  buildOtlpTracesPayload,
  generateSpanId,
  generateTraceId,
  OtlpExporter,
  sanitizeTelemetryAttributes,
  type ObserveSpanRecord,
  type OtlpConfig,
  type OtlpConfigPatch,
  type OtlpStatusSnapshot,
} from './otlp.ts';

export * from './judgment-monitors.ts';
export * from './otlp.ts';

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

export interface ObserveServiceOptions {
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly decisionLog?: (() => DecisionLog | undefined) | undefined;
  readonly getOtlpAuthHeader?: (() => string | undefined) | undefined;
  readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const MAX_PERSISTED_SPANS = 2_000;

export class ObserveService {
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly getDecisionLog?: (() => DecisionLog | undefined) | undefined;
  private readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  readonly otlp: OtlpExporter;
  private volumeMonitor: JudgmentVolumeMonitor | null = null;
  private volumeSettings: JudgmentVolumeMonitorSettings = {
    enabled: false,
    budgets: [],
    intervalMs: 60_000,
    windowMs: 3_600_000,
    limit: 10_000,
  };

  constructor(
    private readonly db: Database,
    optionsOrSecrets?: (() => readonly string[]) | ObserveServiceOptions,
  ) {
    const opts: ObserveServiceOptions = typeof optionsOrSecrets === 'function'
      ? { getExtraSecrets: optionsOrSecrets }
      : (optionsOrSecrets ?? {});
    this.getExtraSecrets = opts.getExtraSecrets;
    this.getDecisionLog = opts.decisionLog;
    this.onVolumeAlert = opts.onVolumeAlert;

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
      CREATE TABLE IF NOT EXISTS mod_observe_spans (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_time_ms INTEGER NOT NULL,
        end_time_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        attributes_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_observe_spans_time ON mod_observe_spans(start_time_ms);
      CREATE TABLE IF NOT EXISTS mod_observe_otlp_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        endpoint TEXT NOT NULL DEFAULT '',
        service_name TEXT NOT NULL DEFAULT 'goodvibes-daemon',
        export_interval_ms INTEGER NOT NULL DEFAULT 30000,
        timeout_ms INTEGER NOT NULL DEFAULT 10000,
        max_queue_size INTEGER NOT NULL DEFAULT 200,
        max_retries INTEGER NOT NULL DEFAULT 2
      );
      CREATE TABLE IF NOT EXISTS mod_observe_volume_budgets (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        budgets_json TEXT NOT NULL DEFAULT '[]',
        interval_ms INTEGER NOT NULL DEFAULT 60000,
        window_ms INTEGER NOT NULL DEFAULT 3600000,
        row_limit INTEGER NOT NULL DEFAULT 10000
      );
    `);

    const savedOtlp = this.loadOtlpConfig();
    this.otlp = new OtlpExporter({
      config: savedOtlp,
      fetchImpl: opts.fetchImpl,
      getAuthHeader: opts.getOtlpAuthHeader,
    });
    if (savedOtlp?.enabled && savedOtlp.endpoint) {
      this.otlp.start();
    }

    const savedVol = this.loadVolumeSettings();
    if (savedVol) {
      this.volumeSettings = savedVol;
    }
    this.syncVolumeMonitor();
  }

  private loadOtlpConfig(): Partial<OtlpConfig> | undefined {
    const row = this.db.query<
      { enabled: number; endpoint: string; service_name: string; export_interval_ms: number; timeout_ms: number; max_queue_size: number; max_retries: number },
      []
    >('SELECT * FROM mod_observe_otlp_config WHERE id = 1').get();
    if (!row) return undefined;
    return {
      enabled: row.enabled === 1,
      endpoint: row.endpoint,
      serviceName: row.service_name,
      exportIntervalMs: row.export_interval_ms,
      timeoutMs: row.timeout_ms,
      maxQueueSize: row.max_queue_size,
      maxRetries: row.max_retries,
    };
  }

  private loadVolumeSettings(): JudgmentVolumeMonitorSettings | undefined {
    const row = this.db.query<
      { enabled: number; budgets_json: string; interval_ms: number; window_ms: number; row_limit: number },
      []
    >('SELECT * FROM mod_observe_volume_budgets WHERE id = 1').get();
    if (!row) return undefined;
    let budgets: JudgmentVolumeBudget[] = [];
    try {
      budgets = JSON.parse(row.budgets_json) as JudgmentVolumeBudget[];
    } catch {
      budgets = [];
    }
    return {
      enabled: row.enabled === 1,
      budgets,
      intervalMs: row.interval_ms,
      windowMs: row.window_ms,
      limit: row.row_limit,
    };
  }

  private syncVolumeMonitor(): void {
    const log = this.getDecisionLog?.();
    if (!log) return;
    if (!this.volumeMonitor) {
      this.volumeMonitor = new JudgmentVolumeMonitor({
        log,
        settings: this.volumeSettings,
        notify: this.onVolumeAlert,
      });
    }
    this.volumeMonitor.configure(this.volumeSettings);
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
    if (this.otlp.getConfig().enabled) {
      this.otlp.enqueue('metrics', this.exportOtlpPayload(1));
    }
    return { id };
  }

  recordSpan(input: {
    readonly name: string;
    readonly kind: ObserveSpanRecord['kind'];
    readonly startTimeMs: number;
    readonly endTimeMs: number;
    readonly status?: 'ok' | 'error' | undefined;
    readonly traceId?: string | undefined;
    readonly parentSpanId?: string | undefined;
    readonly attributes?: Readonly<Record<string, unknown>> | undefined;
  }): ObserveSpanRecord {
    const record: ObserveSpanRecord = {
      id: `spn_${randomUUID().slice(0, 10)}`,
      traceId: input.traceId ?? generateTraceId(),
      spanId: generateSpanId(),
      ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
      name: input.name.slice(0, 128),
      kind: input.kind,
      startTimeMs: Math.max(0, Math.floor(input.startTimeMs)),
      endTimeMs: Math.max(Math.floor(input.startTimeMs), Math.floor(input.endTimeMs)),
      status: input.status ?? 'ok',
      attributes: sanitizeTelemetryAttributes(input.attributes, this.getExtraSecrets?.() ?? []),
    };
    this.db.query(`
      INSERT INTO mod_observe_spans
      (id, trace_id, span_id, parent_span_id, name, kind, start_time_ms, end_time_ms, status, attributes_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.traceId,
      record.spanId,
      record.parentSpanId ?? null,
      record.name,
      record.kind,
      record.startTimeMs,
      record.endTimeMs,
      record.status,
      JSON.stringify(record.attributes),
    );
    // Keep spans table bounded
    this.db.query(`
      DELETE FROM mod_observe_spans
      WHERE id NOT IN (SELECT id FROM mod_observe_spans ORDER BY start_time_ms DESC LIMIT ?)
    `).run(MAX_PERSISTED_SPANS);

    if (this.otlp.getConfig().enabled) {
      this.otlp.enqueue('traces', buildOtlpTracesPayload([record], this.otlp.getConfig().serviceName));
    }
    return record;
  }

  listSpans(limit = 50): ObserveSpanRecord[] {
    const cap = Math.max(1, Math.min(limit, 500));
    return this.db.query<
      { id: string; trace_id: string; span_id: string; parent_span_id: string | null; name: string; kind: string; start_time_ms: number; end_time_ms: number; status: string; attributes_json: string },
      [number]
    >('SELECT * FROM mod_observe_spans ORDER BY start_time_ms DESC LIMIT ?').all(cap).map((r) => ({
      id: r.id,
      traceId: r.trace_id,
      spanId: r.span_id,
      ...(r.parent_span_id !== null ? { parentSpanId: r.parent_span_id } : {}),
      name: r.name,
      kind: r.kind as ObserveSpanRecord['kind'],
      startTimeMs: r.start_time_ms,
      endTimeMs: r.end_time_ms,
      status: r.status as 'ok' | 'error',
      attributes: JSON.parse(r.attributes_json || '{}') as Record<string, string | number | boolean>,
    }));
  }

  configureOtlp(patch: OtlpConfigPatch): OtlpConfig {
    const next = this.otlp.configure(patch);
    this.db.query(`
      INSERT OR REPLACE INTO mod_observe_otlp_config
      (id, enabled, endpoint, service_name, export_interval_ms, timeout_ms, max_queue_size, max_retries)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      next.enabled ? 1 : 0,
      next.endpoint,
      next.serviceName,
      next.exportIntervalMs,
      next.timeoutMs,
      next.maxQueueSize,
      next.maxRetries,
    );
    if (next.enabled && next.endpoint) {
      this.otlp.start();
    } else {
      this.otlp.stop();
    }
    return next;
  }

  getOtlpStatus(): OtlpStatusSnapshot {
    return this.otlp.status();
  }

  async flushOtlp(): Promise<{ readonly exported: number; readonly failed: number; readonly status: OtlpStatusSnapshot }> {
    const res = await this.otlp.flush();
    return { ...res, status: this.otlp.status() };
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
      otlp: this.getOtlpStatus(),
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
              { key: 'service.name', value: { stringValue: this.otlp.getConfig().serviceName } },
              { key: 'service.version', value: { stringValue: '4.0.0-alpha.1' } },
            ],
          },
          scopeMetrics: [
            {
              scope: { name: 'goodvibes.observe' },
              metrics: [
                {
                  name: 'goodvibes.tokens.input',
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [{ timeUnixNano: nowNano, asInt: String(s.totalInputTokens) }],
                  },
                },
                {
                  name: 'goodvibes.tokens.output',
                  sum: {
                    aggregationTemporality: 2,
                    isMonotonic: true,
                    dataPoints: [{ timeUnixNano: nowNano, asInt: String(s.totalOutputTokens) }],
                  },
                },
                {
                  name: 'goodvibes.cost.usd',
                  gauge: {
                    dataPoints: [{ timeUnixNano: nowNano, asDouble: s.totalCostUsd }],
                  },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  // ---- Judgment Accuracy, Drift & Volume Monitors ----

  private queryDecisionEntries(windowHours = 168, limit = 5_000) {
    const log = this.getDecisionLog?.();
    if (!log) return [];
    const hours = Math.max(1, Math.min(8760, windowHours));
    const since = new Date(Date.now() - hours * 3_600_000).toISOString();
    return log.query({ since, limit: Math.max(1, Math.min(limit, 20_000)) });
  }

  private getRegistryFloors(): Map<string, number> {
    const map = new Map<string, number>();
    for (const def of platformDecisionRegistry.list()) {
      map.set(def.name, def.accuracyFloor);
    }
    return map;
  }

  judgmentAccuracy(windowHours = 168): JudgmentAccuracySummary {
    const entries = this.queryDecisionEntries(windowHours);
    return computeJudgmentAccuracy(entries, this.getRegistryFloors());
  }

  judgmentDrift(windowHours = 168, options?: DriftWindowOptions): JudgmentDriftSummary {
    const entries = this.queryDecisionEntries(windowHours);
    return computeJudgmentDrift(entries, options);
  }

  configureVolumeMonitor(patch: JudgmentVolumeMonitorSettingsPatch): JudgmentVolumeMonitorSettings {
    this.volumeSettings = {
      enabled: patch.enabled ?? this.volumeSettings.enabled,
      budgets: patch.budgets ?? this.volumeSettings.budgets,
      intervalMs: Math.max(1_000, Math.min(patch.intervalMs ?? this.volumeSettings.intervalMs, 86_400_000)),
      windowMs: Math.max(1_000, Math.min(patch.windowMs ?? this.volumeSettings.windowMs, 30 * 86_400_000)),
      limit: Math.max(1, Math.min(patch.limit ?? this.volumeSettings.limit, 100_000)),
    };
    this.db.query(`
      INSERT OR REPLACE INTO mod_observe_volume_budgets
      (id, enabled, budgets_json, interval_ms, window_ms, row_limit)
      VALUES (1, ?, ?, ?, ?, ?)
    `).run(
      this.volumeSettings.enabled ? 1 : 0,
      JSON.stringify(this.volumeSettings.budgets),
      this.volumeSettings.intervalMs,
      this.volumeSettings.windowMs,
      this.volumeSettings.limit,
    );
    this.syncVolumeMonitor();
    return this.volumeSettings;
  }

  checkJudgmentVolume(): {
    readonly alert: JudgmentVolumeAlert;
    readonly settings: JudgmentVolumeMonitorSettings;
  } {
    this.syncVolumeMonitor();
    if (!this.volumeMonitor) {
      return {
        alert: { kind: 'unavailable', reason: 'DecisionLogNotConfigured' },
        settings: this.volumeSettings,
      };
    }
    const alert = this.volumeMonitor.check();
    return { alert, settings: this.volumeSettings };
  }

  dispose(): void {
    this.otlp.stop();
    this.volumeMonitor?.dispose();
    this.volumeMonitor = null;
  }
}

const volumeBudgetSchema = z.object({
  name: z.string().trim().min(1).max(120),
  scope: z.enum(['total', 'battery', 'site']),
  match: z.string().min(1).max(120).optional(),
  kind: z.enum(['decisions', 'wireAttempts', 'unknownDispatchAttempts']),
  maximum: z.number().int().nonnegative(),
});

export function createObserveModule(
  db: Database,
  optionsOrSecrets?: (() => readonly string[]) | ObserveServiceOptions,
  onServiceReady?: (svc: ObserveService | null) => void,
): GoodVibesModule {
  let svc: ObserveService | null = null;
  const getSvc = (): ObserveService => {
    if (!svc) svc = new ObserveService(db, optionsOrSecrets);
    return svc;
  };
  return defineModule({
    manifest: {
      id: 'mod-observe',
      name: 'Observability, OTLP & Judgment Monitors',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Usage/cost ledger, live OTLP metrics/traces exporter, diagnostic support bundles, and System One accuracy/drift/volume monitors',
      capabilities: [
        'observe.recordUsage',
        'observe.summary',
        'observe.exportOtlp',
        'observe.otlp.configure',
        'observe.otlp.status',
        'observe.otlp.flush',
        'observe.spans.list',
        'observe.judgment.accuracy',
        'observe.judgment.drift',
        'observe.judgment.volume',
        'observe.judgment.volume.configure',
        'support.bundle',
      ],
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
        method: 'observe.otlp.configure',
        riskClass: 'admin',
        description: 'Configure live non-blocking OTLP/HTTP metrics and traces export',
        inputSchema: z.object({
          enabled: z.boolean().optional(),
          endpoint: z.string().max(1024).optional(),
          serviceName: z.string().min(1).max(128).optional(),
          exportIntervalMs: z.number().int().min(1_000).max(3_600_000).optional(),
          timeoutMs: z.number().int().min(500).max(60_000).optional(),
          maxQueueSize: z.number().int().min(10).max(2_000).optional(),
          maxRetries: z.number().int().min(0).max(5).optional(),
        }),
        handler: async (p) => ({ config: getSvc().configureOtlp(p), status: getSvc().getOtlpStatus() }),
      });
      ctx.registerRpc({
        method: 'observe.otlp.status',
        riskClass: 'read',
        description: 'Inspect OTLP exporter queue and delivery counters',
        inputSchema: z.object({}).optional(),
        handler: async () => getSvc().getOtlpStatus(),
      });
      ctx.registerRpc({
        method: 'observe.otlp.flush',
        riskClass: 'network',
        description: 'Immediately flush queued OTLP metrics and trace spans',
        inputSchema: z.object({}).optional(),
        handler: async () => getSvc().flushOtlp(),
      });
      ctx.registerRpc({
        method: 'observe.spans.list',
        riskClass: 'read',
        description: 'List recent recorded telemetry spans',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => ({ spans: getSvc().listSpans(p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'observe.judgment.accuracy',
        riskClass: 'read',
        description: 'Compute System One decision accuracy, ECE, Brier score, and confidence-bin sweeps',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => getSvc().judgmentAccuracy(p?.windowHours ?? 168),
      });
      ctx.registerRpc({
        method: 'observe.judgment.drift',
        riskClass: 'read',
        description: 'Detect System One outcome-mix TVD, mean-signal shift, and statistical calibration drift',
        inputSchema: z.object({
          windowHours: z.number().int().min(1).max(8760).optional(),
          windowMs: z.number().int().min(1_000).optional(),
          windows: z.number().int().min(1).max(365).optional(),
          minReadings: z.number().int().min(1).max(1_000).optional(),
        }).optional(),
        handler: async (p) => getSvc().judgmentDrift(p?.windowHours ?? 168, p),
      });
      ctx.registerRpc({
        method: 'observe.judgment.volume',
        riskClass: 'read',
        description: 'Evaluate System One decision volume budgets and return latest alert status',
        inputSchema: z.object({}).optional(),
        handler: async () => getSvc().checkJudgmentVolume(),
      });
      ctx.registerRpc({
        method: 'observe.judgment.volume.configure',
        riskClass: 'admin',
        description: 'Configure System One decision volume budgets and periodic monitor interval',
        inputSchema: z.object({
          enabled: z.boolean().optional(),
          budgets: z.array(volumeBudgetSchema).max(100).optional(),
          intervalMs: z.number().int().min(1_000).max(86_400_000).optional(),
          windowMs: z.number().int().min(1_000).max(30 * 86_400_000).optional(),
          limit: z.number().int().min(1).max(100_000).optional(),
        }),
        handler: async (p) => ({ settings: getSvc().configureVolumeMonitor(p) }),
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
      svc?.dispose();
      svc = null;
      onServiceReady?.(null);
    },
  });
}
