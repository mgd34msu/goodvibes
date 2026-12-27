import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { homedir, platform, release, userInfo } from 'node:os';
import { z } from 'zod';
import {
  cantBeRead, defineModule, firstChars, hasLineBreak, isAtServerOf, KEEPS_NO_KEYS, type GoodVibesModule, type KeyPlaces,
} from '@goodvibes/contracts';
import { DECISIONS_KEPT_DAYS } from '@goodvibes/contracts/decision-model';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { DecisionLog } from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { platformDecisionRegistry } from '@goodvibes/policy';
import { redactLogText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import { Pace } from '@goodvibes/sandbox';
import {
  clampTokenCount,
  MAX_RECORDED_COST_USD,
  MAX_RECORDED_TOKENS_PER_TURN,
  recordedCost,
  UsageLedger,
  type ReplyUsage,
} from '@goodvibes/usage-history/ledger';
import {
  computeJudgmentAccuracy,
  computeJudgmentDrift,
  forEachLogged,
  JudgmentVolumeMonitor,
  LoggedDecisions,
  validateVolumeBudgets,
  type DriftWindowOptions,
  type JudgmentAccuracySummary,
  type JudgmentDriftSummary,
  type JudgmentVolumeAlert,
  type JudgmentVolumeBudget,
  type JudgmentVolumeMonitorSettings,
  type JudgmentVolumeMonitorSettingsPatch,
} from './judgment-monitors.ts';
import { MOD_OBSERVE_MIGRATIONS } from './migrations.ts';
import {
  buildOtlpDeltaMetricsPayload,
  buildOtlpTracesPayload,
  generateSpanId,
  generateTraceId,
  MOST_WAITING,
  normalizeSpanId,
  normalizeTraceId,
  OTLP_HEADER_KEY,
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
    /** Missing when it is not known for any of the turns. */
    readonly costUsd?: number | undefined;
  }>;
}

export interface ObserveServiceOptions {
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly decisionLog?: (() => DecisionLog | undefined) | undefined;
  readonly getOtlpAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
  readonly getOtlpAuthHeaderAsync?: (() => Promise<string | undefined>) | undefined;
  /** Where the Authorization header is kept, with the address it is for. */
  readonly secretStore?: (KeyPlaces & {
    getAsync(key: string): Promise<string | undefined>;
    set(key: string, value: string, isFor?: string): void;
    delete(key: string): boolean;
    has?(key: string): boolean;
  }) | undefined;
  readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const MAX_PERSISTED_SPANS = 2_000;
const MAX_LISTED_SPANS = 1_000;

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

const MAX_OBSERVE_EPOCH_MS = 8_640_000_000_000_000;
const MAX_DRIFT_WINDOW_MS = 365 * 86_400_000;
/** Of what is older, only the decisions the user answered are there, and they would say nothing about the others. */
const DECISIONS_KEPT_HOURS = DECISIONS_KEPT_DAYS * 24;

function normalizeFiniteTimestampMs(value: number, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackMs;
  return Math.max(0, Math.min(MAX_OBSERVE_EPOCH_MS, Math.floor(value)));
}

function clampObserveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export class ObserveService {
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly getDecisionLog?: (() => DecisionLog | undefined) | undefined;
  private readonly onVolumeAlert?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  private readonly secretStore: ObserveServiceOptions['secretStore'];
  readonly otlp: OtlpExporter;
  private readonly ledger: UsageLedger;
  private disposed = false;
  private volumeMonitor: JudgmentVolumeMonitor | null = null;
  private volumeMonitorLog: DecisionLog | null = null;
  private volumeSettings: JudgmentVolumeMonitorSettings = {
    enabled: false,
    budgets: [],
    intervalMs: 60_000,
    windowMs: 3_600_000,
  };
  /** The two tables of a screen ask at the same time, and are worked out from the same decisions. */
  private readonly decisionsBeingRead = new Map<number, Promise<LoggedDecisions>>();
  /** Why 1Password did not give the key. A new one each time that it may be asked again. */
  private keyAnswer: { problem?: unknown } = {};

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

    // First, for it takes over the ledger this module kept.
    this.ledger = new UsageLedger(db);
    runSchemaMigrations(this.db, 'mod-observe', MOD_OBSERVE_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });

    this.secretStore = opts.secretStore;
    const savedOtlp = this.loadOtlpConfig();
    // GoodVibes up to 4.4 sent the header to whatever address was entered: it is for the one that is entered now.
    this.noteHeaderIsFor(savedOtlp?.endpoint);
    const getAuthHeaderAsync = (goesTo: string): Promise<string | undefined> => this.headerFor(goesTo, opts);
    let exporter: OtlpExporter;
    try {
      exporter = new OtlpExporter({
        db,
        config: savedOtlp,
        fetchImpl: opts.fetchImpl,
        getAuthHeaderAsync,
        getExtraSecrets: opts.getExtraSecrets,
      });
    } catch {
      // Fail-safe: never crash ObserveService startup if a persisted OTLP endpoint is corrupted or newly disallowed
      exporter = new OtlpExporter({
        db,
        config: {
          ...savedOtlp,
          enabled: false,
          endpoint: '',
        },
        fetchImpl: opts.fetchImpl,
        getAuthHeaderAsync,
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

  private noteHeaderIsFor(address: string | undefined): void {
    this.secretStore?.noteFor?.({ [OTLP_HEADER_KEY]: address || undefined });
  }

  /** What is saved comes before what stands where GoodVibes was started, also when it can't be read. */
  private async headerFor(
    goesTo: string,
    { getOtlpAuthHeader, getOtlpAuthHeaderAsync }: ObserveServiceOptions,
  ): Promise<string | undefined> {
    const store = this.secretStore;
    if (!store?.has?.(OTLP_HEADER_KEY)) return this.askForKey(async () => (getOtlpAuthHeaderAsync ? getOtlpAuthHeaderAsync() : getOtlpAuthHeader?.()));
    const isFor = store.savedFor?.(OTLP_HEADER_KEY);
    if (isFor && !isAtServerOf(goesTo, isFor)) return undefined;
    const saved = await this.askForKey(() => store.getAsync(OTLP_HEADER_KEY));
    if (saved === undefined) throw new Error(cantBeRead(OTLP_HEADER_KEY));
    return saved;
  }

  /**
   * What waits is tried again all the time, and 1Password can open a window each time that it is asked while it is locked.
   * So after it did not give the key, it is asked again when there is something new to send, or when the person wants it.
   */
  private async askForKey(ask: () => Promise<string | undefined>): Promise<string | undefined> {
    const answer = this.keyAnswer;
    if (answer.problem !== undefined) throw answer.problem;
    try {
      return await ask();
    } catch (err) {
      answer.problem = err;
      throw err;
    }
  }

  private enqueue(...item: Parameters<OtlpExporter['enqueue']>): void {
    this.keyAnswer = {};
    this.otlp.enqueue(...item);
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
      { enabled: number; budgets_json: string; interval_ms: number; window_ms: number },
      []
    >('SELECT enabled, budgets_json, interval_ms, window_ms FROM mod_observe_volume_budgets WHERE id = 1').get();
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
    return {
      enabled: row.enabled === 1 && !(corrupted && budgets.length === 0),
      budgets,
      intervalMs,
      windowMs,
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

  recordUsage(input: ReplyUsage): { readonly id: string } {
    if (this.disposed) {
      return { id: '' };
    }
    const { id, recordedAt } = this.ledger.recordUsage(input);
    if (this.otlp.getConfig().enabled) {
      this.enqueue(
        'metrics',
        this.buildOtlpDeltaMetricsPayload({
          startMs: recordedAt,
          endMs: recordedAt,
          inputTokens: clampTokenCount(input.inputTokens),
          outputTokens: clampTokenCount(input.outputTokens),
          costUsd: recordedCost(input.costUsd),
        }),
      );
    }
    return { id };
  }

  recordCost(id: string, costUsd: number): void {
    if (this.disposed) return;
    // The receiver adds up what it is sent, and nothing can be taken away from that.
    const more = costUsd - this.ledger.recordCost(id, costUsd);
    if (!this.otlp.getConfig().enabled || !(more > 0)) return;
    const now = Date.now();
    this.enqueue('metrics', this.buildOtlpDeltaMetricsPayload({ startMs: now, endMs: now, inputTokens: 0, outputTokens: 0, costUsd: recordedCost(more) }));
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
      name: firstChars(redactLogText(input.name, redactionCtx), 128),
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
      this.enqueue(
        'traces',
        buildOtlpTracesPayload([record], this.otlp.getConfig().serviceName, GOODVIBES_VERSION, redactionCtx),
      );
    }
    return record;
  }

  countSpans(): number {
    return this.db.query<{ total: number }, []>('SELECT COUNT(*) AS total FROM mod_observe_spans').get()?.total ?? 0;
  }

  /** The last ones first. */
  listSpans(limit = 50, offset = 0): ObserveSpanRecord[] {
    const cap = clampObserveInt(limit, 50, 1, MAX_LISTED_SPANS);
    return this.db.query<
      { id: string; trace_id: string; span_id: string; parent_span_id: string | null; name: string; kind: string; start_time_ms: number; end_time_ms: number; status: string; attributes_json: string },
      [number, number]
    >('SELECT * FROM mod_observe_spans ORDER BY start_time_ms DESC, rowid DESC LIMIT ? OFFSET ?').all(cap, offset).map((r) => ({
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

  /** `authorization` is the header for the address in `patch`; `null` removes the saved one. */
  configureOtlp({ authorization, ...patch }: OtlpConfigPatch & { readonly authorization?: string | null | undefined }): OtlpConfig {
    if (this.disposed) {
      throw new Error('ObserveService is disposed');
    }
    if (authorization !== undefined && !this.secretStore) throw new Error(KEEPS_NO_KEYS);
    if (authorization && /[\r\n\0]/.test(authorization)) throw new Error(hasLineBreak(OTLP_HEADER_KEY));
    const prev = this.otlp.getConfig();
    const next = this.otlp.configure(patch);
    try {
      this.db.transaction(() => {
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
        if (authorization) this.secretStore?.set('OTEL_EXPORTER_OTLP_AUTH_HEADER', authorization, next.endpoint || undefined);
        else if (authorization === null) this.secretStore?.delete(OTLP_HEADER_KEY);
        // One that was entered by its name under Keys and Passwords is for the address that stood here then.
        else this.noteHeaderIsFor(prev.endpoint || next.endpoint);
      })();
    } catch (err) {
      this.otlp.configure(prev);
      throw err;
    }
    this.keyAnswer = {};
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
    const status = this.otlp.status();
    const headerIsFor = this.secretStore?.has?.(OTLP_HEADER_KEY)
      ? this.secretStore.savedFor?.(OTLP_HEADER_KEY) ?? status.endpoint
      : undefined;
    return { ...status, ...(headerIsFor !== undefined ? { headerIsFor } : {}) };
  }

  async flushOtlp(): Promise<{ readonly exported: number; readonly failed: number; readonly status: OtlpStatusSnapshot }> {
    if (this.disposed) {
      return { exported: 0, failed: 0, status: this.getOtlpStatus() };
    }
    this.keyAnswer = {};
    const res = await this.otlp.flush();
    return { ...res, status: this.getOtlpStatus() };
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
      FROM usage_ledger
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
      FROM usage_ledger
      WHERE recorded_at >= ?
      GROUP BY model
      ORDER BY cost DESC, model ASC
      LIMIT 100
    `).all(cutoff);

    const safeNum = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const byModel = rows.map((r) => ({
      model: r.model,
      turns: r.turns,
      inputTokens: safeNum(r.inp),
      outputTokens: safeNum(r.out),
      ...(r.cost !== null ? { costUsd: Math.round(safeNum(r.cost) * 1_000_000) / 1_000_000 } : {}),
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
      version: GOODVIBES_VERSION,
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
      GOODVIBES_VERSION,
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

  private readDecisions(windowHours: number): Promise<LoggedDecisions> {
    const hours = clampObserveInt(windowHours, 168, 1, DECISIONS_KEPT_HOURS);
    let reading = this.decisionsBeingRead.get(hours);
    if (!reading) {
      reading = this.readDecisionsOf(hours).finally(() => this.decisionsBeingRead.delete(hours));
      this.decisionsBeingRead.set(hours, reading);
    }
    return reading;
  }

  private async readDecisionsOf(hours: number): Promise<LoggedDecisions> {
    const decisions = new LoggedDecisions();
    const log = this.getDecisionLog?.();
    if (log) {
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();
      await forEachLogged((page) => log.query(page), { since }, new Pace(), (entry) => decisions.add(entry));
    }
    return decisions;
  }

  private getRegistryFloors(): Map<string, number> {
    const map = new Map<string, number>();
    for (const def of platformDecisionRegistry.list()) {
      map.set(def.name, def.accuracyFloor);
    }
    return map;
  }

  async judgmentAccuracy(windowHours = 168): Promise<JudgmentAccuracySummary> {
    return computeJudgmentAccuracy(await this.readDecisions(windowHours), this.getRegistryFloors());
  }

  async judgmentDrift(windowHours = 168, options?: DriftWindowOptions): Promise<JudgmentDriftSummary> {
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
    return computeJudgmentDrift(await this.readDecisions(windowHours), mergedOptions);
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
    };
    this.db.query(`
      INSERT OR REPLACE INTO mod_observe_volume_budgets
      (id, enabled, budgets_json, interval_ms, window_ms)
      VALUES (1, ?, ?, ?, ?)
    `).run(
      this.volumeSettings.enabled ? 1 : 0,
      JSON.stringify(this.volumeSettings.budgets),
      this.volumeSettings.intervalMs,
      this.volumeSettings.windowMs,
    );
    this.syncVolumeMonitor();
    return this.volumeSettings;
  }

  async checkJudgmentVolume(): Promise<{
    readonly alert: JudgmentVolumeAlert;
    readonly settings: JudgmentVolumeMonitorSettings;
  }> {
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
    const settings = this.volumeSettings;
    return { alert: await this.volumeMonitor.check(), settings };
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
      version: '4.4.0',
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
        'mod_observe_spans',
        'mod_observe_otlp_config',
        'mod_observe_waiting',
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
          cacheWriteTokens: z.number().int().min(0).max(MAX_RECORDED_TOKENS_PER_TURN).optional(),
          thinkingTokens: z.number().int().min(0).max(MAX_RECORDED_TOKENS_PER_TURN).optional(),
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
          /** What the program at `endpoint` asks for, such as "Bearer …". `null` removes the saved one. */
          authorization: z.string().trim().min(1).nullable().optional(),
          serviceName: z.string().min(1).max(128).optional(),
          exportIntervalMs: z.number().int().min(1_000).max(3_600_000).optional(),
          timeoutMs: z.number().int().min(500).max(60_000).optional(),
          maxQueueSize: z.number().int().min(10).max(MOST_WAITING).optional(),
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
        description: 'List the replies and tool calls that were measured, the last ones first',
        inputSchema: z.object({
          limit: z.number().int().min(1).max(MAX_LISTED_SPANS).optional(),
          offset: z.number().int().min(0).optional(),
        }).optional(),
        handler: async (p) => {
          const service = requireActiveSvc();
          return { spans: service.listSpans(p?.limit, p?.offset), total: service.countSpans() };
        },
      });
      ctx.registerRpc({
        method: 'observe.judgment.accuracy',
        riskClass: 'read',
        description: 'Work out how often the decision model was right, and how sure it was',
        inputSchema: z.object({ windowHours: z.number().int().min(1).max(DECISIONS_KEPT_HOURS).optional() }).optional(),
        handler: async (p) => requireActiveSvc().judgmentAccuracy(p?.windowHours ?? 168),
      });
      ctx.registerRpc({
        method: 'observe.judgment.drift',
        riskClass: 'read',
        description: 'Tell whether the decision model answers differently than it used to',
        inputSchema: z.object({
          windowHours: z.number().int().min(1).max(DECISIONS_KEPT_HOURS).optional(),
          windowMs:z.number().int().min(1_000).max(MAX_DRIFT_WINDOW_MS).optional(),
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
        description: 'Tell whether the decision model is asked more often than you want to be told about',
        inputSchema: z.object({}).optional(),
        handler: async () => requireActiveSvc().checkJudgmentVolume(),
      });
      ctx.registerRpc({
        method: 'observe.judgment.volume.configure',
        riskClass: 'admin',
        description: 'Set from how many decisions on you are told, and how often this is looked at',
        inputSchema: z.object({
          enabled: z.boolean().optional(),
          budgets: z.array(volumeBudgetSchema).optional(),
          intervalMs: z.number().int().min(1_000).max(86_400_000).optional(),
          windowMs: z.number().int().min(1_000).max(30 * 86_400_000).optional(),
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
