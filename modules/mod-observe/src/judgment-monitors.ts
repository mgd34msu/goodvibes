import {
  actionOf,
  computeBrierScore,
  computeExpectedCalibrationError,
  computeStatisticalDrift,
  concludedAnswer,
  CONFIDENCE_BIN_FLOORS,
  confidenceBins,
  DEFAULT_SWEEP,
  likelierSide,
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
): { readonly signal: number; readonly outcome: Outcome; readonly got: string } {
  const leaves: AnyReading[] = [];
  collectLeafReadings(raw, leaves);
  if (leaves.length > 0) {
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

  // Fallback for legacy/flat reading shapes
  let signal = 0.5;
  let outcome: Outcome = 'confirm';
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (isOutcome(rec.outcome)) outcome = rec.outcome;
    if (typeof rec.signal === 'number' && Number.isFinite(rec.signal)) {
      signal = Math.max(0, Math.min(1, rec.signal));
    } else if (typeof rec.confidence === 'number' && Number.isFinite(rec.confidence)) {
      signal = Math.max(0, Math.min(1, rec.confidence));
    } else if (typeof rec.probability === 'number' && Number.isFinite(rec.probability)) {
      signal = likelierSide(rec.probability);
    }
  }
  if (fallbackAction === 'act' || fallbackAction === 'confirm' || fallbackAction === 'escalate') {
    outcome = fallbackAction;
  }
  return { signal, outcome, got: fallbackAction ?? outcome };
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

  const outcomeThreshold = options.outcomeShiftThreshold ?? DEFAULT_OUTCOME_SHIFT;
  const signalThreshold = options.signalShiftThreshold ?? DEFAULT_SIGNAL_SHIFT;
  const minReadings = Math.max(1, options.minReadings ?? DEFAULT_MIN_READINGS);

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

    let start: number;
    let length: number;
    if (options.windows !== undefined) {
      const count = Math.max(1, Math.floor(options.windows));
      start = first;
      length = Math.max(1, Math.ceil((last - first + 1) / count));
    } else {
      length = Math.max(1, options.windowMs ?? DEFAULT_DRIFT_WINDOW_MS);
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
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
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
    const seenIdentities = new Set<string>();
    let total = 0;
    for (const entry of entries) {
      if (budget.scope === 'battery' && entry.context.battery !== budget.match) continue;
      if (budget.scope === 'site' && entry.context.site !== budget.match) continue;
      const identity = ('status' in entry ? entry.lineage?.logicalRequestId : entry.volume.logicalRequestId) ?? entry.id;
      if (seenIdentities.has(identity)) continue;
      seenIdentities.add(identity);
      if (budget.kind === 'decisions') {
        total += 1;
      } else if ('volume' in entry && entry.volume) {
        if (budget.kind === 'wireAttempts') {
          total += entry.volume.wireAttempts;
        } else if (budget.kind === 'unknownDispatchAttempts') {
          total += entry.volume.unknownDispatchAttempts + entry.volume.callsWithoutAttemptEvidence;
        }
      } else if ('status' in entry) {
        const lineage = entry.lineage;
        if (!lineage || (lineage.attempts.length === 0 && !lineage.omittedAttempts)) {
          if (budget.kind === 'unknownDispatchAttempts') {
            total += 1;
          }
        } else if (budget.kind === 'wireAttempts') {
          total += lineage.attempts.filter((a) => a.dispatched === true).length;
        } else if (budget.kind === 'unknownDispatchAttempts') {
          total += lineage.attempts.filter((a) => a.dispatched === undefined).length + (lineage.omittedAttempts ?? 0);
        }
      }
    }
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

export function validateVolumeBudgets(budgets: readonly JudgmentVolumeBudget[]): void {
  for (const b of budgets) {
    if ((b.scope === 'battery' || b.scope === 'site') && (!b.match || b.match.trim().length === 0)) {
      throw new Error(`Volume budget "${b.name}" with scope "${b.scope}" requires a non-empty match value`);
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
      intervalMs: Math.max(1_000, Math.min(options.settings?.intervalMs ?? 60_000, 86_400_000)),
      windowMs: Math.max(1_000, Math.min(options.settings?.windowMs ?? 3_600_000, 30 * 86_400_000)),
      limit: Math.max(1, Math.min(options.settings?.limit ?? 10_000, 100_000)),
    };
  }

  configure(settings: JudgmentVolumeMonitorSettingsPatch): JudgmentVolumeMonitorSettings {
    if (settings.budgets) {
      validateVolumeBudgets(settings.budgets);
    }
    this.settings = {
      enabled: settings.enabled ?? this.settings.enabled,
      budgets: settings.budgets ?? this.settings.budgets,
      intervalMs: Math.max(1_000, Math.min(settings.intervalMs ?? this.settings.intervalMs, 86_400_000)),
      windowMs: Math.max(1_000, Math.min(settings.windowMs ?? this.settings.windowMs, 30 * 86_400_000)),
      limit: Math.max(1, Math.min(settings.limit ?? this.settings.limit, 100_000)),
    };
    this.stop();
    if (this.settings.enabled && this.settings.budgets.length > 0 && !this.disposed) {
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
        const sig = alert.kind === 'budget-exceeded'
          ? JSON.stringify(alert.breaches.map((b) => [b.budget, b.kind, b.maximum]).sort())
          : alert.kind;
        const previous = this.lastSignature;
        if (sig !== previous) {
          this.lastSignature = sig;
          this.latestAlert = alert;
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
