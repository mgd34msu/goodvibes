import type { FixtureCheck } from '../batteries/decision.ts';
import { truthOf, type DecisionEntry } from '../log/types.ts';
import { CONFIDENCE_BIN_FLOORS } from './report.ts';

export interface StatisticalDriftOptions {
  /** Alert threshold for Expected Calibration Error (ECE). Default 0.10. */
  readonly eceAlertThreshold?: number;
  /** Alert threshold for Brier score. Default 0.25. */
  readonly brierAlertThreshold?: number;
  /** Alert threshold for rolling accuracy drop from earlier half to recent half. Default 0.08. */
  readonly accuracyDropThreshold?: number;
  /** Minimum ground-truth checks before emitting ECE/Brier/drop alerts. Default 5. */
  readonly minTruthChecks?: number;
  /** Expected resolved model versions (e.g. from CalibrationRecord.observedModels). */
  readonly expectedModels?: readonly string[];
  /** Per-battery accuracy floors. */
  readonly accuracyFloors?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
}

export type StatisticalDriftFindingKind =
  | 'ece-high'
  | 'brier-high'
  | 'accuracy-below-floor'
  | 'rolling-accuracy-drop'
  | 'model-alias-shift';

export interface StatisticalDriftFinding {
  readonly battery: string;
  readonly kind: StatisticalDriftFindingKind;
  readonly severity: 'warn' | 'alert';
  readonly message: string;
  readonly value?: number;
  readonly threshold?: number;
  readonly observedModels?: readonly string[];
}

export interface BatteryStatisticalDrift {
  readonly battery: string;
  readonly calls: number;
  readonly truthChecks: number;
  readonly rollingAccuracy: number | null;
  readonly earlierAccuracy: number | null;
  readonly recentAccuracy: number | null;
  readonly ece: number | null;
  readonly brierScore: number | null;
  readonly requestedModels: readonly string[];
  readonly observedModels: readonly string[];
  readonly modelAliasShift: boolean;
  readonly findings: readonly StatisticalDriftFinding[];
}

export interface StatisticalDriftReport {
  readonly batteries: readonly BatteryStatisticalDrift[];
  readonly findings: readonly StatisticalDriftFinding[];
  readonly observedModels: readonly string[];
  readonly drifted: boolean;
}

const DEFAULT_ECE_THRESHOLD = 0.10;
const DEFAULT_BRIER_THRESHOLD = 0.25;
const DEFAULT_ACCURACY_DROP_THRESHOLD = 0.08;
const DEFAULT_MIN_TRUTH_CHECKS = 5;
const UNNAMED_BATTERY = '(unnamed)';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** A time as it was written, and read once: a long log is sorted by it. */
interface Moment {
  readonly at: string;
  readonly ms: number;
}

const momentOf = (at: string): Moment => ({ at, ms: Date.parse(at) });

function compareMoments(a: Moment, b: Moment): number {
  const aValid = Number.isFinite(a.ms);
  const bValid = Number.isFinite(b.ms);
  if (aValid !== bValid) return aValid ? -1 : 1;
  if (aValid && a.ms !== b.ms) return a.ms - b.ms;
  return a.at < b.at ? -1 : a.at > b.at ? 1 : 0;
}

function assertUnitThreshold(name: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`statistical drift: ${name} must be a finite number in [0, 1]`);
  }
  return value;
}

function assertMinTruthChecks(value: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('statistical drift: minTruthChecks must be a positive safe integer');
  }
  return value;
}

function validateAccuracyFloors(
  floors: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
): ReadonlyMap<string, number> | undefined {
  if (floors === undefined) return undefined;
  const validated = new Map<string, number>();
  const entries: Iterable<readonly [string, unknown]> = floors instanceof Map
    ? floors.entries()
    : Object.entries(floors);
  for (const [battery, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`statistical drift: accuracyFloors["${battery}"] must be a finite number in [0, 1]`);
    }
    validated.set(battery, value);
  }
  return validated;
}

/**
 * Expected Calibration Error (ECE) over ground-truth checks using the standard
 * calibration confidence bins: weighted sum of |bin_accuracy - bin_mean_confidence|.
 */
export function computeExpectedCalibrationError(checks: readonly FixtureCheck[]): number | null {
  if (checks.length === 0) return null;
  let weightedError = 0;
  for (let index = 0; index < CONFIDENCE_BIN_FLOORS.length; index++) {
    const from = CONFIDENCE_BIN_FLOORS[index]!;
    const isLast = index === CONFIDENCE_BIN_FLOORS.length - 1;
    const to = isLast ? 1 : CONFIDENCE_BIN_FLOORS[index + 1]!;
    const binned = checks.filter((check) => {
      const s = clamp01(check.signal);
      return s >= from && (isLast ? s <= to : s < to);
    });
    if (binned.length === 0) continue;
    const binAccuracy = binned.filter((check) => check.correct).length / binned.length;
    const binConfidence = binned.reduce((sum, check) => sum + clamp01(check.signal), 0) / binned.length;
    weightedError += (binned.length / checks.length) * Math.abs(binAccuracy - binConfidence);
  }
  return weightedError;
}

/**
 * Brier score over ground-truth checks: mean squared error between predicted
 * confidence `signal` and binary outcome `correct ? 1 : 0`. Lower is better (0 = perfect).
 */
export function computeBrierScore(checks: readonly FixtureCheck[]): number | null {
  if (checks.length === 0) return null;
  let sumSq = 0;
  for (const check of checks) {
    const p = clamp01(check.signal);
    const y = check.correct ? 1 : 0;
    const diff = p - y;
    sumSq += diff * diff;
  }
  return sumSq / checks.length;
}

interface BatteryCounts {
  calls: number;
  /** With the time of their decision, in the order the entries came. */
  readonly checks: { readonly when: Moment; readonly checks: readonly FixtureCheck[] }[];
  readonly requestedModels: Set<string>;
  readonly observedModels: Set<string>;
  readonly baselineModels: Set<string>;
  readonly aliasToObserved: Map<string, { readonly requested: string; readonly models: Set<string>; first: Moment }>;
}

/** What the drift is worked out from: small beside the entries, so that a long log is counted without holding it. */
export interface StatisticalDriftCounts {
  readonly byBattery: Map<string, BatteryCounts>;
  readonly observedModels: Set<string>;
}

export const noStatisticalDriftCounts = (): StatisticalDriftCounts => ({ byBattery: new Map(), observedModels: new Set() });

/** Adds one entry; they may come in any order. */
export function countForStatisticalDrift({ byBattery, observedModels }: StatisticalDriftCounts, entry: DecisionEntry): void {
  if (entry.status !== 'answered') return;
  const battery = entry.context.battery ?? UNNAMED_BATTERY;
  let acc = byBattery.get(battery);
  if (!acc) {
    acc = {
      calls: 0,
      checks: [],
      requestedModels: new Set(),
      observedModels: new Set(),
      baselineModels: new Set(),
      aliasToObserved: new Map(),
    };
    byBattery.set(battery, acc);
  }
  const when = momentOf(entry.at);
  acc.calls += 1;
  acc.requestedModels.add(entry.requestedModel);
  acc.observedModels.add(entry.model);
  observedModels.add(entry.model);

  // What can drift is one configured target, so the entry is filed under the target that answered it: a
  // fallback's answer is a different model by design, not the same one having changed.
  const answeredBy = entry.lineage?.attempts.findLast((attempt) => attempt.outcome === 'answered');
  const aliasKey = answeredBy
    ? `${answeredBy.endpointIndex}|${answeredBy.endpointKind}|${answeredBy.requestedModel}`
    : entry.requestedModel;
  let resolvedForAlias = acc.aliasToObserved.get(aliasKey);
  if (!resolvedForAlias) {
    resolvedForAlias = { requested: answeredBy?.requestedModel ?? entry.requestedModel, models: new Set(), first: when };
    acc.aliasToObserved.set(aliasKey, resolvedForAlias);
  } else if (compareMoments(when, resolvedForAlias.first) < 0) {
    resolvedForAlias.first = when;
  }
  resolvedForAlias.models.add(entry.model);
  // The calibrated baseline is the primary's: only its answers (and entries with no lineage) are held to it.
  if (!answeredBy || answeredBy.endpointIndex === 0) acc.baselineModels.add(entry.model);

  const truth = truthOf(entry);
  if (truth && truth.checks.length > 0) acc.checks.push({ when, checks: truth.checks });
}

/**
 * Computes online statistical drift over decision log entries:
 * - Rolling accuracy (overall + earlier half vs recent half)
 * - Expected Calibration Error (ECE)
 * - Brier score
 * - Silent model-alias version shifts (one requested alias resolving to multiple models,
 *   or resolving to a model outside `expectedModels`).
 */
export function computeStatisticalDrift(
  entries: readonly DecisionEntry[],
  options: StatisticalDriftOptions = {},
): StatisticalDriftReport {
  const counts = noStatisticalDriftCounts();
  for (const entry of entries) countForStatisticalDrift(counts, entry);
  return statisticalDriftOf(counts, options);
}

/** The same for entries that are counted already. */
export function statisticalDriftOf(
  { byBattery, observedModels: allObservedModels }: StatisticalDriftCounts,
  options: StatisticalDriftOptions = {},
): StatisticalDriftReport {
  const eceThreshold = assertUnitThreshold('eceAlertThreshold', options.eceAlertThreshold ?? DEFAULT_ECE_THRESHOLD);
  const brierThreshold = assertUnitThreshold('brierAlertThreshold', options.brierAlertThreshold ?? DEFAULT_BRIER_THRESHOLD);
  const dropThreshold = assertUnitThreshold('accuracyDropThreshold', options.accuracyDropThreshold ?? DEFAULT_ACCURACY_DROP_THRESHOLD);
  const minChecks = assertMinTruthChecks(options.minTruthChecks ?? DEFAULT_MIN_TRUTH_CHECKS);
  const validatedFloors = validateAccuracyFloors(options.accuracyFloors);
  const expectedSet = options.expectedModels && options.expectedModels.length > 0
    ? new Set(options.expectedModels)
    : undefined;

  const batteries: BatteryStatisticalDrift[] = [];
  const allFindings: StatisticalDriftFinding[] = [];

  for (const [battery, acc] of [...byBattery.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // Chronologically, oldest first, by parsed epoch time (with deterministic lexical fallback), so that
    // rolling splits compare earlier vs recent accurately across timezone offsets and fractional seconds.
    const checks = acc.checks.toSorted((a, b) => compareMoments(a.when, b.when)).flatMap((one) => one.checks);
    const truthChecks = checks.length;
    const rollingAccuracy = truthChecks === 0
      ? null
      : checks.filter((c) => c.correct).length / truthChecks;

    let earlierAccuracy: number | null = null;
    let recentAccuracy: number | null = null;
    if (truthChecks >= Math.max(4, minChecks)) {
      const mid = Math.floor(truthChecks / 2);
      const earlier = checks.slice(0, mid);
      const recent = checks.slice(mid);
      earlierAccuracy = earlier.filter((c) => c.correct).length / earlier.length;
      recentAccuracy = recent.filter((c) => c.correct).length / recent.length;
    }

    const ece = computeExpectedCalibrationError(checks);
    const brierScore = computeBrierScore(checks);
    const requestedModels = [...acc.requestedModels].sort();
    const observedModels = [...acc.observedModels].sort();
    const findings: StatisticalDriftFinding[] = [];

    // 1. Model-alias version shift detection
    let modelAliasShift = false;
    for (const { requested, models } of [...acc.aliasToObserved.values()].sort((a, b) => compareMoments(a.first, b.first))) {
      if (models.size > 1) {
        modelAliasShift = true;
        const versions = [...models].sort();
        findings.push({
          battery,
          kind: 'model-alias-shift',
          severity: 'alert',
          message: `requested model alias "${requested}" resolved to multiple versions (${versions.join(', ')})`,
          observedModels: versions,
        });
      }
    }
    if (expectedSet) {
      const unexpected = [...acc.baselineModels].sort().filter((model) => !expectedSet.has(model));
      if (unexpected.length > 0) {
        modelAliasShift = true;
        findings.push({
          battery,
          kind: 'model-alias-shift',
          severity: 'alert',
          message: `observed model(s) not in calibrated baseline: ${unexpected.join(', ')}`,
          observedModels: unexpected,
        });
      }
    }

    // 2. Accuracy floor breach
    const floor = validatedFloors?.get(battery);
    if (floor !== undefined && rollingAccuracy !== null && truthChecks >= minChecks && rollingAccuracy < floor) {
      findings.push({
        battery,
        kind: 'accuracy-below-floor',
        severity: 'alert',
        message: `rolling accuracy ${(rollingAccuracy * 100).toFixed(1)}% is below floor ${(floor * 100).toFixed(1)}% (n=${truthChecks})`,
        value: rollingAccuracy,
        threshold: floor,
      });
    }

    // 3. Rolling accuracy drop
    if (earlierAccuracy !== null && recentAccuracy !== null && (earlierAccuracy - recentAccuracy) >= dropThreshold) {
      const drop = earlierAccuracy - recentAccuracy;
      findings.push({
        battery,
        kind: 'rolling-accuracy-drop',
        severity: 'warn',
        message: `rolling accuracy dropped ${(drop * 100).toFixed(1)}pp (${(earlierAccuracy * 100).toFixed(1)}% -> ${(recentAccuracy * 100).toFixed(1)}%)`,
        value: drop,
        threshold: dropThreshold,
      });
    }

    // 4. ECE alert
    if (ece !== null && truthChecks >= minChecks && ece >= eceThreshold) {
      findings.push({
        battery,
        kind: 'ece-high',
        severity: 'alert',
        message: `Expected Calibration Error ${ece.toFixed(3)} exceeds threshold ${eceThreshold.toFixed(3)} (n=${truthChecks})`,
        value: ece,
        threshold: eceThreshold,
      });
    }

    // 5. Brier score alert
    if (brierScore !== null && truthChecks >= minChecks && brierScore >= brierThreshold) {
      findings.push({
        battery,
        kind: 'brier-high',
        severity: 'warn',
        message: `Brier score ${brierScore.toFixed(3)} exceeds threshold ${brierThreshold.toFixed(3)} (n=${truthChecks})`,
        value: brierScore,
        threshold: brierThreshold,
      });
    }

    allFindings.push(...findings);
    batteries.push({
      battery,
      calls: acc.calls,
      truthChecks,
      rollingAccuracy,
      earlierAccuracy,
      recentAccuracy,
      ece,
      brierScore,
      requestedModels,
      observedModels,
      modelAliasShift,
      findings,
    });
  }

  return {
    batteries,
    findings: allFindings,
    observedModels: [...allObservedModels].sort(),
    drifted: allFindings.length > 0,
  };
}

/** Plain-text summary of statistical drift metrics and alerts. */
export function formatStatisticalDriftReport(report: StatisticalDriftReport): string {
  if (report.batteries.length === 0) {
    return 'statistical drift: no answered decisions in window';
  }
  const lines: string[] = [
    `statistical drift: ${report.drifted ? `DRIFT DETECTED (${report.findings.length} finding(s))` : 'steady'}  models ${report.observedModels.join(', ') || '-'}`,
  ];
  for (const row of report.batteries) {
    const accStr = row.rollingAccuracy === null ? '-' : `${(row.rollingAccuracy * 100).toFixed(1)}%`;
    const eceStr = row.ece === null ? '-' : row.ece.toFixed(3);
    const brierStr = row.brierScore === null ? '-' : row.brierScore.toFixed(3);
    const shiftStr = row.modelAliasShift ? ' MODEL-SHIFT' : '';
    lines.push(
      `  ${row.battery}  calls=${row.calls}  truth=${row.truthChecks}  accuracy=${accStr}  ECE=${eceStr}  Brier=${brierStr}  models=${row.observedModels.join(', ')}${shiftStr}`,
    );
    for (const finding of row.findings) {
      lines.push(`    [${finding.severity.toUpperCase()}] ${finding.kind}: ${finding.message}`);
    }
  }
  return lines.join('\n');
}
