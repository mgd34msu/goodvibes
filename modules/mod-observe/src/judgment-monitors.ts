import {
  actionOf,
  computeBrierScore,
  computeExpectedCalibrationError,
  computeStatisticalDrift,
  concludedAnswer,
  CONFIDENCE_BIN_FLOORS,
  confidenceBins,
  DEFAULT_SWEEP,
  readingSignal,
  readingsOf,
  sweep,
  truthOf,
  type AnyReading,
  type ConfidenceBin,
  type DecisionEntry,
  type DecisionLog,
  type DecisionVolumeEntry,
  type FixtureCheck,
  type Outcome,
  type StatisticalDriftOptions,
  type StatisticalDriftReport,
  type SweepPoint,
} from '@goodvibes/judgment';

export interface LoggedReading {
  readonly id: string;
  readonly battery: string;
  readonly site: string;
  readonly model: string;
  readonly atMs: number;
  readonly signal: number;
  readonly outcome: Outcome;
  readonly got: string;
  readonly truthChecks: readonly FixtureCheck[];
}

export interface BatteryAccuracyReport {
  readonly battery: string;
  readonly totalReadings: number;
  readonly truthChecks: number;
  readonly correct: number;
  readonly accuracy: number | null;
  readonly floor: number | null;
  readonly belowFloor: boolean;
  readonly ece: number | null;
  readonly brier: number | null;
  readonly bins: readonly ConfidenceBin[];
  readonly sweep: readonly SweepPoint[];
}

export interface JudgmentAccuracySummary {
  readonly totalEntries: number;
  readonly answeredEntries: number;
  readonly truthCheckedEntries: number;
  readonly batteries: readonly BatteryAccuracyReport[];
  readonly truncated?: boolean | undefined;
  readonly entryLimit?: number | undefined;
}

export interface DriftWindow {
  readonly from: string;
  readonly to: string;
  readonly readings: number;
  readonly meanSignal: number;
  readonly signalBins: readonly { readonly from: number; readonly readings: number }[];
  readonly outcomeMix: Readonly<Record<Outcome, number>>;
  readonly models: readonly string[];
  readonly changed: boolean;
  readonly reasons: readonly string[];
}

export interface BatteryDriftReport {
  readonly battery: string;
  readonly windows: readonly DriftWindow[];
  readonly changed: boolean;
  readonly skippedReadings?: number | undefined;
}

export interface JudgmentDriftSummary {
  readonly batteries: readonly BatteryDriftReport[];
  readonly statistical: StatisticalDriftReport;
  readonly anyDrift: boolean;
  readonly truncated?: boolean | undefined;
  readonly entryLimit?: number | undefined;
}

export interface DriftWindowOptions {
  readonly windowMs?: number | undefined;
  readonly windows?: number | undefined;
  readonly outcomeShiftThreshold?: number | undefined;
  readonly signalShiftThreshold?: number | undefined;
  readonly minReadings?: number | undefined;
  readonly statistical?: StatisticalDriftOptions | undefined;
}

export type VolumeScopeKind = 'total' | 'battery' | 'site';
export type VolumeMetricKind = 'decisions' | 'wireAttempts' | 'unknownDispatchAttempts';

export interface JudgmentVolumeBudget {
  readonly name: string;
  readonly scope: VolumeScopeKind;
  readonly match?: string | undefined;
  readonly kind: VolumeMetricKind;
  readonly maximum: number;
}

export interface JudgmentVolumeBreach {
  readonly budget: string;
  readonly kind: VolumeMetricKind;
  readonly actual: number;
  readonly maximum: number;
}

export interface JudgmentVolumeMonitorSettings {
  readonly enabled: boolean;
  readonly budgets: readonly JudgmentVolumeBudget[];
  readonly intervalMs: number;
  readonly windowMs: number;
  readonly limit: number;
}

export interface JudgmentVolumeMonitorSettingsPatch {
  readonly enabled?: boolean | undefined;
  readonly budgets?: readonly JudgmentVolumeBudget[] | undefined;
  readonly intervalMs?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly limit?: number | undefined;
}
export type JudgmentVolumeAlert =
  | { readonly kind: 'budget-exceeded'; readonly breaches: readonly JudgmentVolumeBreach[] }
  | { readonly kind: 'incomplete-window'; readonly limit: number }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'recovered' };

const OUTCOMES: readonly Outcome[] = ['act', 'confirm', 'escalate'];
const DEFAULT_DRIFT_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_OUTCOME_SHIFT = 0.2;
const DEFAULT_SIGNAL_SHIFT = 0.1;
const DEFAULT_MIN_READINGS = 5;

function isOutcome(v: unknown): v is Outcome {
  return v === 'act' || v === 'confirm' || v === 'escalate';
}

function isLeafReading(value: unknown): value is AnyReading {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (!isOutcome(r.outcome)) return false;
  if (r.kind === 'yes-no') {
    return typeof r.probability === 'number' && Number.isFinite(r.probability);
  }
  if (r.kind === 'choice') {
    return typeof r.choice === 'string' && typeof r.confidence === 'number' && Number.isFinite(r.confidence);
  }
  if (r.kind === 'score') {
    return typeof r.level === 'number' && typeof r.confidence === 'number' && Number.isFinite(r.confidence);
  }
  return false;
}

/**
 * Walk a recorded `readings` tree (supporting both single batteries and composed batteries)
 * to collect leaf `@goodvibes/judgment` `AnyReading` nodes cleanly.
 */
function collectLeafReadings(node: unknown, out: AnyReading[], depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (isLeafReading(node)) {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectLeafReadings(item, out, depth + 1);
    return;
  }
  for (const val of Object.values(node as Record<string, unknown>)) {
    collectLeafReadings(val, out, depth + 1);
  }
}

const OUTCOME_SEVERITY: Readonly<Record<Outcome, number>> = {
  act: 0,
  confirm: 1,
  escalate: 2,
};

function summarizeEntryReadings(
  raw: unknown,
  fallbackAction: string | undefined,
): { readonly signal: number; readonly outcome: Outcome; readonly got: string } | null {
  const leaves: AnyReading[] = [];
  collectLeafReadings(raw, leaves);
  if (leaves.length === 0) return null;
  // Use canonical `@goodvibes/judgment` `readingSignal` (never inverts `'no'` probability!)
  // and worst-case `outcome` across constituent readings.
  let signalSum = 0;
  let worstOutcome: Outcome = 'act';
  for (const leaf of leaves) {
    signalSum += readingSignal(leaf);
    if (OUTCOME_SEVERITY[leaf.outcome] > OUTCOME_SEVERITY[worstOutcome]) {
      worstOutcome = leaf.outcome;
    }
  }
  const got = fallbackAction ?? (leaves.length === 1 ? concludedAnswer(leaves[0]!) : worstOutcome);
  return {
    signal: Math.max(0, Math.min(1, signalSum / leaves.length)),
    outcome: worstOutcome,
    got,
  };
}

export function extractLoggedReadings(entries: readonly DecisionEntry[]): LoggedReading[] {
  const out: LoggedReading[] = [];
  for (const entry of entries) {
    if (entry.status !== 'answered') continue;
    const atMs = Date.parse(entry.at);
    const battery = entry.context.battery ?? '(unnamed)';
    const site = entry.context.site ?? '(unknown)';
    const model = entry.model ?? entry.requestedModel ?? 'unknown';
    const rawReadings = readingsOf(entry);
    const summarized = summarizeEntryReadings(rawReadings, actionOf(entry));
    if (!summarized) continue;
    const truth = truthOf(entry);
    out.push({
      id: entry.id,
      battery,
      site,
      model,
      atMs,
      signal: summarized.signal,
      outcome: summarized.outcome,
      got: summarized.got,
      truthChecks: truth?.checks ?? [],
    });
  }
  return out;
}

export function computeJudgmentAccuracy(
  entries: readonly DecisionEntry[],
  floorsByBattery?: ReadonlyMap<string, number>,
): JudgmentAccuracySummary {
  const readings = extractLoggedReadings(entries);
  const byBattery = new Map<string, LoggedReading[]>();
  for (const r of readings) {
    const arr = byBattery.get(r.battery) ?? [];
    arr.push(r);
    byBattery.set(r.battery, arr);
  }

  const batteries: BatteryAccuracyReport[] = [];
  let truthCheckedTotal = 0;

  for (const [battery, items] of [...byBattery.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const checks: FixtureCheck[] = [];
    for (const r of items) {
      for (const ch of r.truthChecks) {
        checks.push(ch);
      }
    }
    truthCheckedTotal += checks.length;
    const correctCount = checks.filter((c) => c.correct).length;
    const accuracy = checks.length > 0 ? correctCount / checks.length : null;
    const floor = floorsByBattery?.get(battery) ?? null;
    const belowFloor = accuracy !== null && floor !== null ? accuracy < floor : false;
    batteries.push({
      battery,
      totalReadings: items.length,
      truthChecks: checks.length,
      correct: correctCount,
      accuracy,
      floor,
      belowFloor,
      ece: computeExpectedCalibrationError(checks),
      brier: computeBrierScore(checks),
      bins: confidenceBins(checks),
      sweep: sweep(checks, DEFAULT_SWEEP),
    });
  }

  return {
    totalEntries: entries.length,
    answeredEntries: readings.length,
    truthCheckedEntries: truthCheckedTotal,
    batteries,
  };
}

export function outcomeShift(
  a: Readonly<Record<Outcome, number>>,
  b: Readonly<Record<Outcome, number>>,
): number {
  return OUTCOMES.reduce((sum, o) => sum + Math.abs(a[o] - b[o]), 0) / 2;
}

export function computeJudgmentDrift(
  entries: readonly DecisionEntry[],
  options: DriftWindowOptions = {},
): JudgmentDriftSummary {
  const readings = extractLoggedReadings(entries);
  const byBattery = new Map<string, LoggedReading[]>();
  for (const r of readings) {
    const list = byBattery.get(r.battery) ?? [];
    list.push(r);
    byBattery.set(r.battery, list);
  }

  const outcomeThreshold = typeof options.outcomeShiftThreshold === 'number' && Number.isFinite(options.outcomeShiftThreshold) && options.outcomeShiftThreshold >= 0
    ? options.outcomeShiftThreshold
    : DEFAULT_OUTCOME_SHIFT;
  const signalThreshold = typeof options.signalShiftThreshold === 'number' && Number.isFinite(options.signalShiftThreshold) && options.signalShiftThreshold >= 0
    ? options.signalShiftThreshold
    : DEFAULT_SIGNAL_SHIFT;
  const minReadings = typeof options.minReadings === 'number' && Number.isFinite(options.minReadings)
    ? Math.max(1, Math.min(100_000, Math.floor(options.minReadings)))
    : DEFAULT_MIN_READINGS;

  const batteries: BatteryDriftReport[] = [];

  for (const [battery, items] of [...byBattery.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const timed = items.filter((r) => Number.isFinite(r.atMs));
    const skipped = items.length - timed.length;
    if (timed.length === 0) {
      batteries.push({
        battery,
        windows: [],
        changed: false,
        ...(skipped > 0 ? { skippedReadings: skipped } : {}),
      });
      continue;
    }

    let first = Infinity;
    let last = -Infinity;
    for (const r of timed) {
      if (r.atMs < first) first = r.atMs;
      if (r.atMs > last) last = r.atMs;
    }

    const MAX_DRIFT_WINDOW_MS = 365 * 86_400_000;
    const MAX_JS_DATE_MS = 8_640_000_000_000_000;
    const safeIsoFromMs = (ms: number): string => {
      const finite = Number.isFinite(ms) ? ms : 0;
      const clamped = Math.max(-MAX_JS_DATE_MS, Math.min(MAX_JS_DATE_MS, finite));
      return new Date(clamped).toISOString();
    };

    let start: number;
    let length: number;
    if (options.windows !== undefined) {
      const rawCount = Number.isFinite(options.windows) ? options.windows : 1;
      const count = Math.max(1, Math.min(365, Math.floor(rawCount)));
      start = first;
      length = Math.max(1, Math.ceil((last - first + 1) / count));
    } else {
      const rawWin = options.windowMs;
      const clampedWin = typeof rawWin === 'number' && Number.isFinite(rawWin) && rawWin >= 1
        ? Math.min(MAX_DRIFT_WINDOW_MS, Math.floor(rawWin))
        : DEFAULT_DRIFT_WINDOW_MS;
      length = Math.max(1, clampedWin);
      start = Math.floor(first / length) * length;
    }

    const buckets = new Map<number, LoggedReading[]>();
    for (const r of timed) {
      const idx = Math.floor((r.atMs - start) / length);
      const list = buckets.get(idx) ?? [];
      list.push(r);
      buckets.set(idx, list);
    }

    const sortedIdx = [...buckets.keys()].sort((a, b) => a - b);
    const windows: DriftWindow[] = [];
    let prevComparable: Omit<DriftWindow, 'changed' | 'reasons'> | undefined;

    for (const idx of sortedIdx) {
      const bucket = buckets.get(idx)!;
      const fromMs = start + idx * length;
      const toMs = fromMs + length;
      const count = bucket.length;
      const mix: Record<Outcome, number> = { act: 0, confirm: 0, escalate: 0 };
      for (const r of bucket) mix[r.outcome] += 1;
      const stats: Omit<DriftWindow, 'changed' | 'reasons'> = {
        from: safeIsoFromMs(fromMs),
        to: safeIsoFromMs(toMs),
        readings: count,
        meanSignal: bucket.reduce((s, r) => s + r.signal, 0) / count,
        signalBins: CONFIDENCE_BIN_FLOORS.map((floor, i) => {
          const next = CONFIDENCE_BIN_FLOORS[i + 1];
          return {
            from: floor,
            readings: bucket.filter((r) => r.signal >= floor && (next === undefined || r.signal < next)).length,
          };
        }),
        outcomeMix: {
          act: mix.act / count,
          confirm: mix.confirm / count,
          escalate: mix.escalate / count,
        },
        models: [...new Set(bucket.map((r) => r.model))].sort(),
      };

      const reasons: string[] = [];
      if (prevComparable && count >= minReadings) {
        const shift = outcomeShift(prevComparable.outcomeMix, stats.outcomeMix);
        if (shift >= outcomeThreshold) {
          reasons.push(`outcome mix moved ${shift.toFixed(2)} (threshold ${outcomeThreshold})`);
        }
        const moved = Math.abs(stats.meanSignal - prevComparable.meanSignal);
        if (moved >= signalThreshold) {
          reasons.push(`mean signal moved ${moved.toFixed(2)} (threshold ${signalThreshold})`);
        }
        const newModels = stats.models.filter((m) => !prevComparable!.models.includes(m));
        if (newModels.length > 0) {
          reasons.push(`new models observed: ${newModels.join(', ')}`);
        }
      }
      if (count >= minReadings) {
        prevComparable = stats;
      }
      windows.push({
        ...stats,
        changed: reasons.length > 0,
        reasons,
      });
    }

    batteries.push({
      battery,
      windows,
      changed: windows.some((w) => w.changed),
      ...(skipped > 0 ? { skippedReadings: skipped } : {}),
    });
  }

  const statistical = computeStatisticalDrift(entries, options.statistical);
  return {
    batteries,
    statistical,
    anyDrift: batteries.some((b) => b.changed) || statistical.findings.length > 0,
  };
}

export function evaluateVolumeBreaches(
  entries: readonly (DecisionVolumeEntry | DecisionEntry)[],
  budgets: readonly JudgmentVolumeBudget[],
): JudgmentVolumeBreach[] {
  const breaches: JudgmentVolumeBreach[] = [];
  for (const budget of budgets) {
    const countByIdentity = new Map<string, number>();
    for (const entry of entries) {
      if (budget.scope === 'battery' && entry.context.battery !== budget.match) continue;
      if (budget.scope === 'site' && entry.context.site !== budget.match) continue;
      const identity = ('status' in entry ? entry.lineage?.logicalRequestId : entry.volume.logicalRequestId) ?? entry.id;
      let entryCount = 0;
      if (budget.kind === 'decisions') {
        entryCount = 1;
      } else if ('volume' in entry && entry.volume) {
        if (budget.kind === 'wireAttempts') {
          entryCount = entry.volume.wireAttempts;
        } else if (budget.kind === 'unknownDispatchAttempts') {
          entryCount = entry.volume.unknownDispatchAttempts + entry.volume.callsWithoutAttemptEvidence;
        }
      } else if ('status' in entry) {
        const lineage = entry.lineage;
        if (!lineage || (lineage.attempts.length === 0 && !lineage.omittedAttempts)) {
          if (budget.kind === 'unknownDispatchAttempts') {
            entryCount = 1;
          }
        } else if (budget.kind === 'wireAttempts') {
          entryCount = lineage.attempts.filter((a) => a.dispatched === true).length;
        } else if (budget.kind === 'unknownDispatchAttempts') {
          entryCount = lineage.attempts.filter((a) => a.dispatched === undefined).length + (lineage.omittedAttempts ?? 0);
        }
      }
      const prev = countByIdentity.get(identity);
      if (prev === undefined || entryCount > prev) {
        countByIdentity.set(identity, entryCount);
      }
    }
    let total = 0;
    for (const c of countByIdentity.values()) total += c;
    if (total > budget.maximum) {
      breaches.push({
        budget: budget.name,
        kind: budget.kind,
        actual: total,
        maximum: budget.maximum,
      });
    }
  }
  return breaches;
}

export type JudgmentVolumeLog = Pick<DecisionLog, 'query'> & Partial<Pick<DecisionLog, 'queryVolume'>>;

function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'non-error failure';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{3,40}$/.test(code) ? code : error.name;
}

function clampMonitorInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function validateVolumeBudgets(budgets: readonly JudgmentVolumeBudget[]): void {
  for (const b of budgets) {
    if (typeof b.name !== 'string' || b.name.trim().length === 0) {
      throw new Error('Volume budget requires a non-empty name');
    }
    if (b.scope !== 'total' && b.scope !== 'battery' && b.scope !== 'site') {
      throw new Error(`Volume budget "${b.name}" has invalid scope "${String(b.scope)}"`);
    }
    if ((b.scope === 'battery' || b.scope === 'site') && (!b.match || b.match.trim().length === 0)) {
      throw new Error(`Volume budget "${b.name}" with scope "${b.scope}" requires a non-empty match value`);
    }
    if (b.kind !== 'decisions' && b.kind !== 'wireAttempts' && b.kind !== 'unknownDispatchAttempts') {
      throw new Error(`Volume budget "${b.name}" has invalid metric kind "${String(b.kind)}"`);
    }
    if (typeof b.maximum !== 'number' || !Number.isFinite(b.maximum) || b.maximum < 0) {
      throw new Error(`Volume budget "${b.name}" maximum must be a finite non-negative number`);
    }
  }
}

export class JudgmentVolumeMonitor {
  private settings: JudgmentVolumeMonitorSettings;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private checking = false;
  private lastSignature: string | undefined;
  private latestAlert: JudgmentVolumeAlert | undefined;
  private lastCheckedAt: number | undefined;
  private readonly log: JudgmentVolumeLog;
  private readonly notify?: ((alert: JudgmentVolumeAlert) => void) | undefined;
  private readonly now: () => number;

  constructor(options: {
    readonly log: JudgmentVolumeLog;
    readonly settings?: Partial<JudgmentVolumeMonitorSettings> | undefined;
    readonly notify?: ((alert: JudgmentVolumeAlert) => void) | undefined;
    readonly now?: (() => number) | undefined;
  }) {
    this.log = options.log;
    this.notify = options.notify;
    this.now = options.now ?? (() => Date.now());
    if (options.settings?.budgets) {
      validateVolumeBudgets(options.settings.budgets);
    }
    this.settings = {
      enabled: options.settings?.enabled ?? false,
      budgets: options.settings?.budgets ?? [],
      intervalMs: clampMonitorInt(options.settings?.intervalMs, 60_000, 1_000, 86_400_000),
      windowMs: clampMonitorInt(options.settings?.windowMs, 3_600_000, 1_000, 30 * 86_400_000),
      limit: clampMonitorInt(options.settings?.limit, 10_000, 1, 100_000),
    };
  }

  configure(settings: JudgmentVolumeMonitorSettingsPatch): JudgmentVolumeMonitorSettings {
    if (settings.budgets) {
      validateVolumeBudgets(settings.budgets);
    }
    const prev = this.settings;
    const next: JudgmentVolumeMonitorSettings = {
      enabled: settings.enabled ?? this.settings.enabled,
      budgets: settings.budgets ?? this.settings.budgets,
      intervalMs: clampMonitorInt(settings.intervalMs, this.settings.intervalMs, 1_000, 86_400_000),
      windowMs: clampMonitorInt(settings.windowMs, this.settings.windowMs, 1_000, 30 * 86_400_000),
      limit: clampMonitorInt(settings.limit, this.settings.limit, 1, 100_000),
    };
    this.settings = next;
    const shouldRun = next.enabled && next.budgets.length > 0 && !this.disposed;
    const wasRunning = this.timer !== null;
    const intervalChanged = prev.intervalMs !== next.intervalMs;
    if (!shouldRun) {
      this.stop();
    } else if (!wasRunning || intervalChanged) {
      this.start();
    }
    return this.settings;
  }

  check(): JudgmentVolumeAlert {
    if (this.disposed || this.checking) {
      return this.latestAlert ?? { kind: 'recovered' };
    }
    this.checking = true;
    let alert: JudgmentVolumeAlert;
    try {
      const nowMs = this.now();
      this.lastCheckedAt = nowMs;
      const query = {
        since: new Date(nowMs - this.settings.windowMs).toISOString(),
        until: new Date(nowMs).toISOString(),
        limit: this.settings.limit + 1,
      };
      const entries = this.log.queryVolume ? this.log.queryVolume(query) : this.log.query(query);
      if (entries.length > this.settings.limit) {
        alert = { kind: 'incomplete-window', limit: this.settings.limit };
      } else {
        const breaches = evaluateVolumeBreaches(entries, this.settings.budgets);
        alert = breaches.length > 0 ? { kind: 'budget-exceeded', breaches } : { kind: 'recovered' };
      }
    } catch (err) {
      alert = { kind: 'unavailable', reason: failureReason(err) };
    }

    try {
      if (!this.disposed) {
        this.latestAlert = alert;
        const sig = alert.kind === 'budget-exceeded'
          ? JSON.stringify(alert.breaches.map((b) => [b.budget, b.kind, b.maximum]).sort())
          : alert.kind;
        const previous = this.lastSignature;
        if (sig !== previous) {
          this.lastSignature = sig;
          // Do not emit an initial 'recovered' alert on first healthy check
          if (!(previous === undefined && alert.kind === 'recovered')) {
            try {
              this.notify?.(alert);
            } catch {
              // Restore previous signature so a transient listener failure retries on the next check
              this.lastSignature = previous;
            }
          }
        }
      }
    } catch {
      // Never let a listener exception break the monitor loop
    } finally {
      this.checking = false;
    }
    return alert;
  }

  start(): void {
    this.stop();
    if (this.disposed || !this.settings.enabled || this.settings.budgets.length === 0) return;
    this.timer = setInterval(() => {
      this.check();
    }, this.settings.intervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  status(): {
    readonly settings: JudgmentVolumeMonitorSettings;
    readonly latestAlert?: JudgmentVolumeAlert | undefined;
    readonly lastCheckedAt?: number | undefined;
  } {
    return {
      settings: this.settings,
      ...(this.latestAlert ? { latestAlert: this.latestAlert } : {}),
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
    };
  }
}
