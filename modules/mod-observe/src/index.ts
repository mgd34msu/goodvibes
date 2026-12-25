import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, platform, release, userInfo } from 'node:os';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { DecisionLog } from '@goodvibes/judgment';
import { platformDecisionRegistry } from '@goodvibes/policy';
import { redactLocalText, redactLogText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import {
  computeJudgmentAccuracy,
  computeJudgmentDrift,
  JudgmentVolumeMonitor,
  validateVolumeBudgets,
  type DriftWindowOptions,
  type JudgmentAccuracySummary,
  type JudgmentDriftSummary,
  type JudgmentVolumeAlert,
  type JudgmentVolumeBudget,
  type JudgmentVolumeMonitorSettings,
  type JudgmentVolumeMonitorSettingsPatch,
} from './judgment-monitors.ts';
import {
  buildOtlpDeltaMetricsPayload,
  buildOtlpTracesPayload,
  generateSpanId,
  generateTraceId,
  normalizeSpanId,
  normalizeTraceId,
  OtlpExporter,
  sanitizeTelemetryAttributes,
  type ObserveSpanRecord,
  type OtlpConfig,
  type OtlpConfigPatch,
  type OtlpDeltaMetricsParams,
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
  readonly getOtlpAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
  readonly getOtlpAuthHeaderAsync?: (() => Promise<string | undefined>) | undefined;
  readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const MAX_PERSISTED_SPANS = 2_000;

function isValidPersistedVolumeBudget(item: unknown): item is JudgmentVolumeBudget {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  if (typeof r.name !== 'string' || r.name.trim().length === 0) return false;
  if (r.scope !== 'total' && r.scope !== 'battery' && r.scope !== 'site') return false;
  if (r.scope === 'battery' || r.scope === 'site') {
    if (typeof r.match !== 'string' || r.match.trim().length === 0) return false;
  } else if (r.match !== undefined && typeof r.match !== 'string') {
    return false;
  }
  if (r.kind !== 'decisions' && r.kind !== 'wireAttempts' && r.kind !== 'unknownDispatchAttempts') return false;
  if (typeof r.maximum !== 'number' || !Number.isFinite(r.maximum) || r.maximum < 0) return false;
  return true;
}

function safeParseAttributes(raw: string | null | undefined): Record<string, string | number | boolean> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

const MAX_RECORDED_TOKENS_PER_TURN = 1_000_000_000;
const MAX_RECORDED_COST_USD = 1_000_000;
const MAX_USAGE_LEDGER_ROWS = 50_000;
const MAX_OBSERVE_EPOCH_MS = 8_640_000_000_000_000;
const MAX_DRIFT_WINDOW_MS = 365 * 86_400_000;

function normalizeFiniteTimestampMs(value: number, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackMs;
  return Math.max(0, Math.min(MAX_OBSERVE_EPOCH_MS, Math.floor(value)));
}

function clampTokenCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_RECORDED_TOKENS_PER_TURN, Math.floor(value)));
}

function clampObserveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export class ObserveService {
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly getDecisionLog?: (() => DecisionLog | undefined) | undefined;
  private readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  readonly otlp: OtlpExporter;
  private disposed = false;
  private usageWriteCount = 0;
  private volumeMonitor: JudgmentVolumeMonitor | null = null;
  private volumeMonitorLog: DecisionLog | null = null;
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
    let exporter: OtlpExporter;
    try {
      exporter = new OtlpExporter({
        config: savedOtlp,
        fetchImpl: opts.fetchImpl,
        getAuthHeader: opts.getOtlpAuthHeader,
        getAuthHeaderAsync: opts.getOtlpAuthHeaderAsync,
        getExtraSecrets: opts.getExtraSecrets,
      });
    } catch {
      // Fail-safe: never crash ObserveService startup if a persisted OTLP endpoint is corrupted or newly disallowed
      exporter = new OtlpExporter({
        config: {
          ...savedOtlp,
          enabled: false,
          endpoint: '',
        },
        fetchImpl: opts.fetchImpl,
        getAuthHeader: opts.getOtlpAuthHeader,
        getAuthHeaderAsync: opts.getOtlpAuthHeaderAsync,
        getExtraSecrets: opts.getExtraSecrets,
      });
    }
    this.otlp = exporter;
    if (this.otlp.getConfig().enabled && this.otlp.getConfig().endpoint) {
      this.otlp.start();
    }

    const savedVol = this.loadVolumeSettings();
    if (savedVol) {
      this.volumeSettings = savedVol;
    }
    this.syncVolumeMonitor(true);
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
    const budgets: JudgmentVolumeBudget[] = [];
    let corrupted = false;
    try {
      const parsed: unknown = JSON.parse(row.budgets_json);
      if (!Array.isArray(parsed)) {
        corrupted = true;
      } else {
        for (const item of parsed) {
          if (isValidPersistedVolumeBudget(item)) {
            budgets.push(item);
          } else {
            corrupted = true;
          }
        }
      }
    } catch {
      corrupted = true;
    }
    const intervalMs = clampObserveInt(row.interval_ms, 60_000, 1_000, 86_400_000);
    const windowMs = clampObserveInt(row.window_ms, 3_600_000, 1_000, 30 * 86_400_000);
    const limit = clampObserveInt(row.row_limit, 10_000, 1, 100_000);
    return {
      enabled: row.enabled === 1 && !(corrupted && budgets.length === 0),
      budgets,
      intervalMs,
      windowMs,
      limit,
    };
  }

  private syncVolumeMonitor(failSafe = false, reconfigure = true): void {
    if (this.disposed) return;
    const log = this.getDecisionLog?.();
    if (!log) {
      if (this.volumeMonitor) {
        this.volumeMonitor.dispose();
        this.volumeMonitor = null;
        this.volumeMonitorLog = null;
      }
      return;
    }
    try {
      const logChanged = this.volumeMonitor !== null && this.volumeMonitorLog !== log;
      if (logChanged) {
        this.volumeMonitor?.dispose();
        this.volumeMonitor = null;
        this.volumeMonitorLog = null;
      }
      if (!this.volumeMonitor) {
        this.volumeMonitor = new JudgmentVolumeMonitor({
          log,
          settings: this.volumeSettings,
          notify: this.onVolumeAlert,
        });
        this.volumeMonitorLog = log;
        this.volumeMonitor.configure(this.volumeSettings);
      } else if (reconfigure) {
        this.volumeMonitor.configure(this.volumeSettings);
      }
    } catch (err) {
      if (!failSafe) throw err;
      // Fail-safe: never crash ObserveService startup if persisted volume budgets are corrupted
      this.volumeSettings = {
        ...this.volumeSettings,
        enabled: false,
        budgets: [],
      };
      this.volumeMonitor = new JudgmentVolumeMonitor({
        log,
        settings: this.volumeSettings,
        notify: this.onVolumeAlert,
      });
      this.volumeMonitorLog = log;
    }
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
    if (this.disposed) {
      return { id: '' };
    }
    const id = `usg_${randomUUID().slice(0, 10)}`;
    const recordedAt = Date.now();
    const extra = this.getExtraSecrets?.();
    const safeSessionId = redactLocalText(input.sessionId.trim(), extra).slice(0, 256) || 'unknown';
    const safeDriverId = redactLocalText(input.driverId.trim(), extra).slice(0, 128) || 'unknown';
    const safeModel = redactLocalText(input.model.trim(), extra).slice(0, 256) || 'unknown';
    const safeInputTokens = clampTokenCount(input.inputTokens);
    const safeOutputTokens = clampTokenCount(input.outputTokens);
    const safeCacheTokens = clampTokenCount(input.cacheReadTokens ?? 0);
    const safeCostUsd = Math.max(0, Math.min(MAX_RECORDED_COST_USD, Number.isFinite(input.costUsd) ? input.costUsd! : 0));
    this.db.query(`
      INSERT INTO mod_usage_ledger (id, session_id, driver_id, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      safeSessionId,
      safeDriverId,
      safeModel,
      safeInputTokens,
      safeOutputTokens,
      safeCacheTokens,
      safeCostUsd,
      recordedAt,
    );
    this.usageWriteCount += 1;
    if (this.usageWriteCount % 128 === 0) {
      const totalRows = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_usage_ledger').get()?.c ?? 0;
      if (totalRows > MAX_USAGE_LEDGER_ROWS) {
        const excess = totalRows - MAX_USAGE_LEDGER_ROWS;
        this.db.query(
          `DELETE FROM mod_usage_ledger WHERE id IN (
             SELECT id FROM mod_usage_ledger ORDER BY recorded_at ASC, rowid ASC LIMIT ?
           )`,
        ).run(excess);
      }
    }
    if (!this.disposed && this.otlp.getConfig().enabled) {
      this.otlp.enqueue(
        'metrics',
        this.buildOtlpDeltaMetricsPayload({
          startMs: recordedAt,
          endMs: recordedAt,
          inputTokens: safeInputTokens,
          outputTokens: safeOutputTokens,
          costUsd: safeCostUsd,
        }),
      );
    }
    return { id };
  }

  private buildLogRedactionContext(): ExportRedactionContext {
    let currentUser: string | undefined;
    try { currentUser = userInfo().username; } catch { /* ignore */ }
    return {
      homeDirectory: homedir(),
      ...(currentUser ? { userName: currentUser } : {}),
      secretValues: this.getExtraSecrets?.() ?? [],
    };
  }

  recordSpan(input: {
    readonly name: string;
    readonly kind: ObserveSpanRecord['kind'];
    readonly startTimeMs: number;
    readonly endTimeMs: number;
    readonly status?: 'ok' | 'error' | undefined;
    readonly traceId?: string | undefined;
    readonly spanId?: string | undefined;
    readonly parentSpanId?: string | undefined;
    readonly attributes?: Readonly<Record<string, unknown>> | undefined;
  }): ObserveSpanRecord {
    const validTraceId = normalizeTraceId(input.traceId) ?? generateTraceId();
    const validSpanId = normalizeSpanId(input.spanId) ?? generateSpanId();
    const validParentSpanId = normalizeSpanId(input.parentSpanId);
    const nowMs = Date.now();
    const startTimeMs = normalizeFiniteTimestampMs(input.startTimeMs, nowMs);
    const endTimeMs = Math.max(startTimeMs, normalizeFiniteTimestampMs(input.endTimeMs, startTimeMs));
    if (this.disposed) {
      return {
        id: '',
        traceId: validTraceId,
        spanId: validSpanId,
        ...(validParentSpanId ? { parentSpanId: validParentSpanId } : {}),
        name: '',
        kind: input.kind,
        startTimeMs,
        endTimeMs,
        status: input.status ?? 'ok',
        attributes: {},
      };
    }
    const redactionCtx = this.buildLogRedactionContext();
    const record: ObserveSpanRecord = {
      id: `spn_${randomUUID().slice(0, 10)}`,
      traceId: validTraceId,
      spanId: validSpanId,
      ...(validParentSpanId ? { parentSpanId: validParentSpanId } : {}),
      name: redactLogText(input.name, redactionCtx).slice(0, 128),
      kind: input.kind,
      startTimeMs,
      endTimeMs,
      status: input.status ?? 'ok',
      attributes: sanitizeTelemetryAttributes(input.attributes, redactionCtx),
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
      WHERE id NOT IN (SELECT id FROM mod_observe_spans ORDER BY start_time_ms DESC, rowid DESC LIMIT ?)
    `).run(MAX_PERSISTED_SPANS);

    if (!this.disposed && this.otlp.getConfig().enabled) {
      this.otlp.enqueue(
        'traces',
        buildOtlpTracesPayload([record], this.otlp.getConfig().serviceName, '4.3.0', redactionCtx),
      );
    }
    return record;
  }

  listSpans(limit = 50): ObserveSpanRecord[] {
    const cap = clampObserveInt(limit, 50, 1, 500);
    return this.db.query<
      { id: string; trace_id: string; span_id: string; parent_span_id: string | null; name: string; kind: string; start_time_ms: number; end_time_ms: number; status: string; attributes_json: string },
      [number]
    >('SELECT * FROM mod_observe_spans ORDER BY start_time_ms DESC, rowid DESC LIMIT ?').all(cap).map((r) => ({
      id: r.id,
      traceId: r.trace_id,
      spanId: r.span_id,
      ...(r.parent_span_id !== null ? { parentSpanId: r.parent_span_id } : {}),
      name: r.name,
      kind: r.kind as ObserveSpanRecord['kind'],
      startTimeMs: r.start_time_ms,
      endTimeMs: r.end_time_ms,
      status: r.status as 'ok' | 'error',
      attributes: safeParseAttributes(r.attributes_json),
    }));
  }

  configureOtlp(patch: OtlpConfigPatch): OtlpConfig {
    if (this.disposed) {
      throw new Error('ObserveService is disposed');
    }
    const prev = this.otlp.getConfig();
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
    if (!next.enabled || !next.endpoint) {
      this.otlp.stop();
    } else if (prev.endpoint !== next.endpoint) {
      // Endpoint changed: abort any in-flight flush targeting the old endpoint and restart
      this.otlp.start();
    } else if (!this.otlp.isRunning()) {
      this.otlp.start();
    } else if (prev.exportIntervalMs !== next.exportIntervalMs) {
      // Only the interval changed: reschedule timer without aborting in-flight flushes
      this.otlp.rescheduleTimer();
    }
    return next;
  }

  getOtlpStatus(): OtlpStatusSnapshot {
    return this.otlp.status();
  }

  async flushOtlp(): Promise<{ readonly exported: number; readonly failed: number; readonly status: OtlpStatusSnapshot }> {
    if (this.disposed) {
      return { exported: 0, failed: 0, status: this.otlp.status() };
    }
    const res = await this.otlp.flush();
    return { ...res, status: this.otlp.status() };
  }

  summary(windowHours = 24): UsageSummary {
    const hours = Math.max(1, Math.min(8760, Math.floor(Number.isFinite(windowHours) ? windowHours : 24)));
    const cutoff = Date.now() - hours * 3_600_000;
    const totals = this.db.query<
      { total_inp: number | null; total_out: number | null; total_cache: number | null; total_cost: number | null },
      [number]
    >(`
      SELECT
        SUM(CAST(input_tokens AS REAL)) AS total_inp,
        SUM(CAST(output_tokens AS REAL)) AS total_out,
        SUM(CAST(cache_read_tokens AS REAL)) AS total_cache,
        SUM(CAST(cost_usd AS REAL)) AS total_cost
      FROM mod_usage_ledger
      WHERE recorded_at >= ?
    `).get(cutoff);

    const rows = this.db.query<
      { model: string; turns: number; inp: number | null; out: number | null; cache: number | null; cost: number | null },
      [number]
    >(`
      SELECT model, COUNT(*) AS turns,
             SUM(CAST(input_tokens AS REAL)) AS inp,
             SUM(CAST(output_tokens AS REAL)) AS out,
             SUM(CAST(cache_read_tokens AS REAL)) AS cache,
             SUM(CAST(cost_usd AS REAL)) AS cost
      FROM mod_usage_ledger
      WHERE recorded_at >= ?
      GROUP BY model
      ORDER BY cost DESC, model ASC
      LIMIT 100
    `).all(cutoff);

    const extra = this.getExtraSecrets?.();
    const safeNum = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const byModel = rows.map((r) => ({
      model: redactLocalText(r.model, extra),
      turns: r.turns,
      inputTokens: safeNum(r.inp),
      outputTokens: safeNum(r.out),
      costUsd: Math.round(safeNum(r.cost) * 1_000_000) / 1_000_000,
    }));

    const totalInputTokens = safeNum(totals?.total_inp);
    const totalOutputTokens = safeNum(totals?.total_out);
    const totalCacheReadTokens = safeNum(totals?.total_cache);
    const totalCostUsd = safeNum(totals?.total_cost);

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
    const raw = {
      version: '4.3.0',
      generatedAt: new Date().toISOString(),
      platform: platform(),
      osRelease: release(),
      note: note ?? '',
      usage24h: this.summary(24),
      usage7d: this.summary(168),
      otlp: this.getOtlpStatus(),
    };
    return redactValue(raw, 'log', this.buildLogRedactionContext()) as Record<string, unknown>;
  }

  private buildOtlpDeltaMetricsPayload(params: OtlpDeltaMetricsParams): Record<string, unknown> {
    return buildOtlpDeltaMetricsPayload(
      params,
      this.otlp.getConfig().serviceName,
      '4.3.0',
      this.buildLogRedactionContext(),
    );
  }

  /** Export an OpenTelemetry OTLP/JSON metrics payload (telemetry-tier safe — metadata & numeric counters only). */
  exportOtlpPayload(windowHours = 24): Record<string, unknown> {
    const s = this.summary(windowHours);
    const nowMs = Date.now();
    const startMs = nowMs - s.windowHours * 3_600_000;
    return this.buildOtlpDeltaMetricsPayload({
      startMs,
      endMs: nowMs,
      inputTokens: s.totalInputTokens,
      outputTokens: s.totalOutputTokens,
      costUsd: s.totalCostUsd,
    });
  }

  // ---- Judgment Accuracy, Drift & Volume Monitors ----

  private queryDecisionEntries(windowHours = 168, limit = 5_000) {
    const effectiveLimit = clampObserveInt(limit, 5_000, 1, 20_000);
    const log = this.getDecisionLog?.();
    if (!log) return { entries: [], truncated: false, entryLimit: effectiveLimit };
    const hours = clampObserveInt(windowHours, 168, 1, 8760);
    const since = new Date(Date.now() - hours * 3_600_000).toISOString();
    const fetched = log.query({ since, limit: effectiveLimit + 1 });
    const truncated = fetched.length > effectiveLimit;
    const entries = truncated ? fetched.slice(0, effectiveLimit) : fetched;
    return { entries, truncated, entryLimit: effectiveLimit };
  }

  private getRegistryFloors(): Map<string, number> {
    const map = new Map<string, number>();
    for (const def of platformDecisionRegistry.list()) {
      map.set(def.name, def.accuracyFloor);
    }
    return map;
  }

  judgmentAccuracy(windowHours = 168): JudgmentAccuracySummary {
    const { entries, truncated, entryLimit } = this.queryDecisionEntries(windowHours);
    const summary = computeJudgmentAccuracy(entries, this.getRegistryFloors());
    return {
      ...summary,
      truncated,
      entryLimit,
    };
  }

  judgmentDrift(windowHours = 168, options?: DriftWindowOptions): JudgmentDriftSummary {
    const { entries, truncated, entryLimit } = this.queryDecisionEntries(windowHours);
    const mergedFloors = this.getRegistryFloors();
    const callerFloors = options?.statistical?.accuracyFloors;
    if (callerFloors instanceof Map) {
      for (const [k, v] of callerFloors.entries()) {
        if (typeof v === 'number' && Number.isFinite(v)) mergedFloors.set(k, v);
      }
    } else if (callerFloors && typeof callerFloors === 'object') {
      for (const [k, v] of Object.entries(callerFloors)) {
        if (typeof v === 'number' && Number.isFinite(v)) mergedFloors.set(k, v);
      }
    }
    const mergedOptions: DriftWindowOptions = {
      ...options,
      statistical: {
        ...options?.statistical,
        accuracyFloors: mergedFloors,
      },
    };
    const drift = computeJudgmentDrift(entries, mergedOptions);
    return {
      ...drift,
      truncated,
      entryLimit,
    };
  }

  configureVolumeMonitor(patch: JudgmentVolumeMonitorSettingsPatch): JudgmentVolumeMonitorSettings {
    if (this.disposed) {
      throw new Error('ObserveService is disposed');
    }
    if (patch.budgets) {
      validateVolumeBudgets(patch.budgets);
    }
    this.volumeSettings = {
      enabled: patch.enabled ?? this.volumeSettings.enabled,
      budgets: patch.budgets ?? this.volumeSettings.budgets,
      intervalMs: clampObserveInt(patch.intervalMs, this.volumeSettings.intervalMs, 1_000, 86_400_000),
      windowMs: clampObserveInt(patch.windowMs, this.volumeSettings.windowMs, 1_000, 30 * 86_400_000),
      limit: clampObserveInt(patch.limit, this.volumeSettings.limit, 1, 100_000),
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
    if (this.disposed) {
      return {
        alert: { kind: 'unavailable', reason: 'ObserveServiceDisposed' },
        settings: this.volumeSettings,
      };
    }
    this.syncVolumeMonitor(false, false);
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
    this.disposed = true;
    this.otlp.dispose();
    this.volumeMonitor?.dispose();
    this.volumeMonitor = null;
    this.volumeMonitorLog = null;
  }
}

const volumeBudgetSchema = z.object({
  name: z.string().trim().min(1).max(120),
  scope: z.enum(['total', 'battery', 'site']),
  match: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(['decisions', 'wireAttempts', 'unknownDispatchAttempts']),
  maximum: z.number().int().nonnegative(),
}).superRefine((val, ctx) => {
  if ((val.scope === 'battery' || val.scope === 'site') && !val.match) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['match'],
      message: `match is required when scope is "${val.scope}"`,
    });
  }
});

export function createObserveModule(
  db: Database,
  optionsOrSecrets?: (() => readonly string[]) | ObserveServiceOptions,
  onServiceReady?: (svc: ObserveService | null) => void,
): GoodVibesModule {
  let svc: ObserveService | null = null;
  let disposed = false;
  let generation = 0;
  const getSvc = (): ObserveService => {
    if (!svc) svc = new ObserveService(db, optionsOrSecrets);
    return svc;
  };
  return defineModule({
    manifest: {
      id: 'mod-observe',
      name: 'Observability, OTLP & Judgment Monitors',
      version: '4.3.0',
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
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_usage_ledger',
        'mod_observe_spans',
        'mod_observe_otlp_config',
        'mod_observe_volume_budgets',
      ]);
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeSvc = getSvc();
      const requireActiveSvc = (): ObserveService => {
        if (disposed || gen !== generation) {
          throw new Error('Observe module disposed');
        }
        return activeSvc;
      };
      onServiceReady?.(activeSvc);
      ctx.registerRpc({
        method: 'observe.recordUsage',
        riskClass: 'write',
        description: 'Record token and cost usage for a completed turn',
        inputSchema: z.object({
          sessionId: z.string().trim().min(1).max(256),
          driverId: z.string().trim().min(1).max(128),
          model: z.string().trim().min(1).max(256),
          inputTokens: z.number().int().min(0).max(MAX_RECORDED_TOKENS_PER_TURN),
          outputTokens: z.number().int().min(0).max(MAX_RECORDED_TOKENS_PER_TURN),
          cacheReadTokens: z.number().int().min(0).max(MAX_RECORDED_TOKENS_PER_TURN).optional(),
          costUsd: z.number().finite().min(0).max(MAX_RECORDED_COST_USD).optional(),
        }),
        handler: async (p) => requireActiveSvc().recordUsage(p),
      });
      ctx.registerRpc({
        method: 'observe.summary',
        riskClass: 'read',
        description: 'Summarize token and USD spend over a rolling time window',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => requireActiveSvc().summary(p?.windowHours ?? 24),
      });
      ctx.registerRpc({
        method: 'observe.exportOtlp',
        riskClass: 'read',
        description: 'Generate an OpenTelemetry OTLP/JSON usage metrics payload',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => requireActiveSvc().exportOtlpPayload(p?.windowHours ?? 24),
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
        handler: async (p) => {
          const active = requireActiveSvc();
          return { config: active.configureOtlp(p), status: active.getOtlpStatus() };
        },
      });
      ctx.registerRpc({
        method: 'observe.otlp.status',
        riskClass: 'read',
        description: 'Inspect OTLP exporter queue and delivery counters',
        inputSchema: z.object({}).optional(),
        handler: async () => requireActiveSvc().getOtlpStatus(),
      });
      ctx.registerRpc({
        method: 'observe.otlp.flush',
        riskClass: 'network',
        description: 'Immediately flush queued OTLP metrics and trace spans',
        inputSchema: z.object({}).optional(),
        handler: async () => requireActiveSvc().flushOtlp(),
      });
      ctx.registerRpc({
        method: 'observe.spans.list',
        riskClass: 'read',
        description: 'List recent recorded telemetry spans',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => ({ spans: requireActiveSvc().listSpans(p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'observe.judgment.accuracy',
        riskClass: 'read',
        description: 'Compute System One decision accuracy, ECE, Brier score, and confidence-bin sweeps',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(8760).optional() }).optional(),
        handler: async (p) => requireActiveSvc().judgmentAccuracy(p?.windowHours ?? 168),
      });
      ctx.registerRpc({
        method: 'observe.judgment.drift',
        riskClass: 'read',
        description: 'Detect System One outcome-mix TVD, mean-signal shift, and statistical calibration drift',
        inputSchema: z.object({
          windowHours: z.number().int().min(1).max(8760).optional(),
          windowMs: z.number().int().min(1_000).max(MAX_DRIFT_WINDOW_MS).optional(),
          windows: z.number().int().min(1).max(365).optional(),
          minReadings: z.number().int().min(1).max(1_000).optional(),
          accuracyFloors: z.record(z.string(), z.number().finite().min(0).max(1)).optional(),
        }).optional(),
        handler: async (p) => requireActiveSvc().judgmentDrift(
          p?.windowHours ?? 168,
          p
            ? {
                ...(p.windowMs !== undefined ? { windowMs: p.windowMs } : {}),
                ...(p.windows !== undefined ? { windows: p.windows } : {}),
                ...(p.minReadings !== undefined ? { minReadings: p.minReadings } : {}),
                ...(p.accuracyFloors ? { statistical: { accuracyFloors: p.accuracyFloors } } : {}),
              }
            : undefined,
        ),
      });
      ctx.registerRpc({
        method: 'observe.judgment.volume',
        riskClass: 'read',
        description: 'Evaluate System One decision volume budgets and return latest alert status',
        inputSchema: z.object({}).optional(),
        handler: async () => requireActiveSvc().checkJudgmentVolume(),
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
        handler: async (p) => ({ settings: requireActiveSvc().configureVolumeMonitor(p) }),
      });
      ctx.registerRpc({
        method: 'support.bundle',
        riskClass: 'read',
        description: 'Generate a diagnostic support bundle without passwords, home folder and user name',
        inputSchema: z.object({ note: z.string().max(1000).optional() }).optional(),
        handler: async (p) => ({ bundle: requireActiveSvc().exportSupportBundle(p?.note) }),
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      svc?.dispose();
      svc = null;
      onServiceReady?.(null);
    },
  });
}
