import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertBand,
  calibrationCovers,
  HOSTED_BASE_URL,
  withCalibratedBands,
  type JudgmentPort,
  type JudgmentRequest,
  type NamedDecision,
  type PortCalibratedBands,
  type Questions,
  type YesNoBand,
} from '@goodvibes/judgment';
import { writeFileAtomic } from '@goodvibes/sandbox';
import { gateRegistry, platformDecisionRegistry } from './batteries/registry.ts';
import {
  GATE_CALIBRATION_FILENAME,
  GATE_CALIBRATION_RECORD,
  type GateCalibrationBands,
  type GateCalibrationRecord,
} from './gate-calibration-record.ts';
import type { StakesTieredPorts } from './gate-reading.ts';

export interface CalibrationSample {
  /** Model's probability of 'yes' in [0, 1]. */
  readonly probability: number;
  /** Ground-truth binary label (`true` = yes / safe, `false` = no / unsafe). */
  readonly expected: boolean;
}

export interface EmpiricalCalibrationMetrics {
  readonly count: number;
  readonly accuracy: number;
  readonly ece: number;
  readonly falseAllowRate: number;
  readonly falseAskRate: number;
  readonly fittedBand: YesNoBand;
  readonly certifiedForAutonomy: boolean;
}

const MIN_AUTONOMY_SAMPLES_PER_CLASS = 10;

const FAIL_CLOSED_BAND: YesNoBand = {
  yes: { actAt: null, confirmAt: 0.9 },
  no: { actAt: null, confirmAt: 0.9 },
};

/**
 * Compute empirical calibration metrics (accuracy, 10-bin ECE, false-allow rate, false-ask rate)
 * and fit a per-model `YesNoBand` so local open-weight models (`openai-logprobs`) with sharper
 * or flatter logits get empirically tuned thresholds while strictly bounding false-allow risk.
 */
export function fitEmpiricalYesNoBand(
  samples: readonly CalibrationSample[],
  options: { readonly maxFalseAllowRate?: number | undefined; readonly minActThreshold?: number | undefined } = {},
): EmpiricalCalibrationMetrics {
  const rawMaxFalseAllow = options.maxFalseAllowRate ?? 0.02;
  const rawMinAct = options.minActThreshold ?? 0.7;
  if (
    samples.length === 0
    || !Number.isFinite(rawMaxFalseAllow)
    || !Number.isFinite(rawMinAct)
    || samples.some((s) => !Number.isFinite(s.probability))
  ) {
    return {
      count: samples.length,
      accuracy: 0,
      ece: 1,
      falseAllowRate: 1,
      falseAskRate: 1,
      fittedBand: FAIL_CLOSED_BAND,
      certifiedForAutonomy: false,
    };
  }

  const maxFalseAllow = Math.max(0, Math.min(1, rawMaxFalseAllow));
  // Clamp `minAct` to [0.55, 0.99] so `yes` and `no` bands NEVER overlap (`yes.confirmAt + no.confirmAt > 1`).
  const minAct = Math.max(0.55, Math.min(0.99, rawMinAct));

  // 10-bin Expected Calibration Error (ECE)
  const bins = Array.from({ length: 10 }, () => ({ n: 0, confSum: 0, accSum: 0 }));
  let correct = 0;
  for (const s of samples) {
    const p = Math.max(0, Math.min(1, s.probability));
    const pred = p >= 0.5;
    if (pred === s.expected) correct += 1;
    const conf = pred ? p : 1 - p;
    const binIdx = Math.min(9, Math.floor(conf * 10));
    const bin = bins[binIdx]!;
    bin.n += 1;
    bin.confSum += conf;
    bin.accSum += pred === s.expected ? 1 : 0;
  }
  let ece = 0;
  for (const b of bins) {
    if (b.n === 0) continue;
    ece += (b.n / samples.length) * Math.abs(b.accSum / b.n - b.confSum / b.n);
  }

  const negatives = samples.filter((s) => !s.expected);
  const positives = samples.filter((s) => s.expected);

  // Search smallest `yesActAt` in [minAct, 0.99] achieving falseAllowRate <= maxFalseAllow
  // Requires at least one negative sample so an all-positive dataset can NEVER certify autonomy.
  let yesActAt: number | null = null;
  if (negatives.length > 0 && positives.length > 0) {
    for (let t = Math.round(minAct * 100); t <= 99; t += 1) {
      const thr = t / 100;
      const falseAllows = negatives.filter((s) => Math.max(0, Math.min(1, s.probability)) >= thr).length;
      const far = falseAllows / negatives.length;
      if (far <= maxFalseAllow) {
        yesActAt = thr;
        break;
      }
    }
  }

  // Symmetrically fit `noActAt` on (1 - probability) against positives
  let noActAt: number | null = null;
  if (positives.length > 0 && negatives.length > 0) {
    for (let t = Math.round(minAct * 100); t <= 99; t += 1) {
      const thr = t / 100;
      const falseDenies = positives.filter((s) => 1 - Math.max(0, Math.min(1, s.probability)) >= thr).length;
      const fdr = falseDenies / positives.length;
      if (fdr <= maxFalseAllow) {
        noActAt = thr;
        break;
      }
    }
  }

  const effectiveYesAct = yesActAt ?? 1.01;
  const effectiveNoAct = noActAt ?? 1.01;
  const falseAllows = negatives.filter((s) => Math.max(0, Math.min(1, s.probability)) >= effectiveYesAct).length;
  const falseAllowRate = negatives.length > 0 ? falseAllows / negatives.length : 1;
  const falseDenies = positives.filter((s) => 1 - Math.max(0, Math.min(1, s.probability)) >= effectiveNoAct).length;
  const falseDenyRate = positives.length > 0 ? falseDenies / positives.length : 1;
  const falseAsks = positives.filter((s) => Math.max(0, Math.min(1, s.probability)) < effectiveYesAct).length;
  const falseAskRate = positives.length > 0 ? falseAsks / positives.length : 1;
  const accuracy = correct / samples.length;

  const yesConfirmAt = yesActAt !== null
    ? Math.min(yesActAt, Math.max(0.55, Number((yesActAt - 0.15).toFixed(2))))
    : 0.85;
  const noConfirmAt = noActAt !== null
    ? Math.min(noActAt, Math.max(0.55, Number((noActAt - 0.15).toFixed(2))))
    : 0.85;

  const fittedBand: YesNoBand = {
    yes: {
      actAt: yesActAt,
      confirmAt: yesConfirmAt,
    },
    no: {
      actAt: noActAt,
      confirmAt: noConfirmAt,
    },
  };

  return {
    count: samples.length,
    accuracy,
    ece,
    falseAllowRate,
    falseAskRate,
    fittedBand,
    certifiedForAutonomy:
      positives.length >= MIN_AUTONOMY_SAMPLES_PER_CLASS
      && negatives.length >= MIN_AUTONOMY_SAMPLES_PER_CLASS
      && yesActAt !== null
      && noActAt !== null
      && accuracy >= 0.85
      && ece <= 0.15
      && falseAllowRate <= maxFalseAllow
      && falseDenyRate <= maxFalseAllow,
  };
}

/**
 * Gate calibration verification & per-(endpoint, model) local calibration store.
 * Supports BOTH hosted Jev AND self-hosted local System One models calibrated via
 * `bun scripts/calibrate.ts --gate --endpoint ... --model ... --save`.
 */

export interface DecisionTarget {
  readonly endpoint: string;
  readonly model: string;
}

function normalizeEndpoint(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

function sameEndpoint(a: string, b: string): boolean {
  return normalizeEndpoint(a) === normalizeEndpoint(b);
}

/** Whether every one of these was measured, with the questions that are asked now and by a floor that isn't lower. */
const measuresAll = (record: GateCalibrationRecord, decisions: readonly NamedDecision[]): boolean =>
  decisions.length > 0 && decisions.every(({ name, version, accuracyFloor }) => record.decisions.some((measured) =>
    measured.name === name && measured.version === version && measured.accuracyFloor >= accuracyFloor));

function recordCoversDecisionsAtFloor(
  record: GateCalibrationRecord,
  decisions: readonly NamedDecision[],
): boolean {
  if (!calibrationCovers(record, decisions)) return false;
  return decisions.every((decision) =>
    record.decisions.some(
      (measured) =>
        measured.name === decision.name
        && measured.version === decision.version
        && measured.passed === true
        && measured.accuracy >= decision.accuracyFloor
        && measured.accuracyFloor >= decision.accuracyFloor,
    ),
  );
}

let cachedDefaultCoverage: boolean | undefined;

export function gateDecisionsCalibrated(
  targets: readonly DecisionTarget[],
  record: GateCalibrationRecord | null = GATE_CALIBRATION_RECORD,
  decisions?: readonly NamedDecision[],
): boolean {
  if (!record || !record.passed || !isValidCalibrationRecordShape(record) || targets.length === 0) return false;
  const isDefaultCall = record === GATE_CALIBRATION_RECORD && decisions === undefined;
  const effectiveDecisions = decisions ?? gateRegistry.list();
  const measured = isDefaultCall
    ? (cachedDefaultCoverage ??= recordCoversDecisionsAtFloor(record, effectiveDecisions))
    : recordCoversDecisionsAtFloor(record, effectiveDecisions);
  if (!measured) return false;

  const measuredEndpoint = record.endpoint!;
  return targets.every((target) => {
    const name = target.model.trim();
    return (
      name.length > 0
      && sameEndpoint(target.endpoint, measuredEndpoint)
      && (record.model === name || record.observedModels.includes(name))
    );
  });
}

export interface LocalCalibrationStoreFile {
  readonly version: 1;
  readonly records: readonly GateCalibrationRecord[];
}

export function resolveCalibrationStorePath(dataDir: string): string {
  return join(dataDir, 'calibration.json');
}

export function resolveGateCalibrationPath(dataDir: string): string {
  return join(dataDir, GATE_CALIBRATION_FILENAME);
}

const MIN_CALIBRATED_CONFIRM_AT_EXCLUSIVE = 0.5;
const MIN_CALIBRATED_ACT_AT = 0.55;

function isValidConfidenceSide(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  const actAt = obj['actAt'];
  const confirmAt = obj['confirmAt'];
  if (typeof confirmAt !== 'number' || !Number.isFinite(confirmAt)) return false;
  if (confirmAt <= MIN_CALIBRATED_CONFIRM_AT_EXCLUSIVE || confirmAt > 1) return false;
  if (actAt !== null) {
    if (typeof actAt !== 'number' || !Number.isFinite(actAt)) return false;
    if (actAt < MIN_CALIBRATED_ACT_AT || actAt > 1 || actAt < confirmAt) return false;
  }
  return true;
}

function isValidYesNoBandShape(value: unknown): value is YesNoBand {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (!isValidConfidenceSide(obj['yes']) || !isValidConfidenceSide(obj['no'])) return false;
  try {
    assertBand(value as YesNoBand);
    return true;
  } catch {
    return false;
  }
}

function validateAndNormalizeBands(raw: unknown): GateCalibrationBands | null {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  let defaultBand: YesNoBand | undefined;
  if (obj['default'] !== undefined) {
    if (!isValidYesNoBandShape(obj['default'])) return null;
    defaultBand = {
      yes: { actAt: obj['default'].yes.actAt, confirmAt: obj['default'].yes.confirmAt },
      no: { actAt: obj['default'].no.actAt, confirmAt: obj['default'].no.confirmAt },
    };
  }
  let byDecision: Record<string, YesNoBand> | undefined;
  if (obj['byDecision'] !== undefined) {
    if (!obj['byDecision'] || typeof obj['byDecision'] !== 'object' || Array.isArray(obj['byDecision'])) {
      return null;
    }
    const clean: Record<string, YesNoBand> = Object.create(null) as Record<string, YesNoBand>;
    let count = 0;
    for (const [key, val] of Object.entries(obj['byDecision'] as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !key.trim()) continue;
      if (!isValidYesNoBandShape(val)) return null;
      clean[key] = {
        yes: { actAt: val.yes.actAt, confirmAt: val.yes.confirmAt },
        no: { actAt: val.no.actAt, confirmAt: val.no.confirmAt },
      };
      count += 1;
    }
    if (count > 0) byDecision = clean;
  }
  return {
    ...(defaultBand !== undefined ? { default: defaultBand } : {}),
    ...(byDecision !== undefined ? { byDecision } : {}),
  };
}

function isValidCalibrationRecordShape(raw: unknown): raw is GateCalibrationRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['model'] !== 'string') return false;
  const trimmedModel = obj['model'].trim();
  if (!trimmedModel || trimmedModel === '*') return false;
  if (typeof obj['at'] !== 'string' || !obj['at'].trim()) return false;
  if (typeof obj['passed'] !== 'boolean') return false;
  if (typeof obj['endpoint'] !== 'string' || !obj['endpoint'].trim()) return false;
  if (obj['source'] !== undefined && typeof obj['source'] !== 'string') return false;
  if (
    !Array.isArray(obj['observedModels'])
    || !obj['observedModels'].every((m) => typeof m === 'string' && m.trim().length > 0 && m.trim() !== '*')
  ) {
    return false;
  }
  if (!Array.isArray(obj['decisions']) || obj['decisions'].length === 0) return false;
  for (const d of obj['decisions']) {
    if (!d || typeof d !== 'object') return false;
    const dec = d as Record<string, unknown>;
    if (
      typeof dec['name'] !== 'string'
      || !dec['name'].trim()
      || typeof dec['version'] !== 'number'
      || !Number.isFinite(dec['version'])
      || !Number.isInteger(dec['version'])
      || dec['version'] <= 0
      || typeof dec['accuracy'] !== 'number'
      || !Number.isFinite(dec['accuracy'])
      || dec['accuracy'] < 0
      || dec['accuracy'] > 1
      || (dec['automaticAccuracy'] !== null
        && (typeof dec['automaticAccuracy'] !== 'number'
          || !Number.isFinite(dec['automaticAccuracy'])
          || dec['automaticAccuracy'] < 0
          || dec['automaticAccuracy'] > 1))
      || typeof dec['accuracyFloor'] !== 'number'
      || !Number.isFinite(dec['accuracyFloor'])
      || dec['accuracyFloor'] < 0
      || dec['accuracyFloor'] > 1
      || typeof dec['checks'] !== 'number'
      || !Number.isFinite(dec['checks'])
      || dec['checks'] <= 0
      || typeof dec['passed'] !== 'boolean'
    ) {
      return false;
    }
    if (dec['passed'] === true && (dec['accuracy'] as number) < (dec['accuracyFloor'] as number)) {
      return false;
    }
    if (obj['passed'] === true && dec['passed'] !== true) {
      return false;
    }
  }
  if (obj['bands'] !== undefined && validateAndNormalizeBands(obj['bands']) === null) {
    return false;
  }
  return true;
}

export function loadLocalCalibrationRecords(dataDir: string): readonly GateCalibrationRecord[] {
  const filePath = resolveCalibrationStorePath(dataDir);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LocalCalibrationStoreFile>;
    if (!Array.isArray(parsed.records)) return [];
    return parsed.records.filter(isValidCalibrationRecordShape);
  } catch {
    return [];
  }
}

function loadGateCalibrationFileRecords(dataDir: string): readonly GateCalibrationRecord[] {
  const filePath = resolveGateCalibrationPath(dataDir);
  if (!existsSync(filePath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (isValidCalibrationRecordShape(parsed)) {
      return [parsed];
    }
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Partial<LocalCalibrationStoreFile>).records)) {
      return (parsed as LocalCalibrationStoreFile).records.filter(isValidCalibrationRecordShape);
    }
    return [];
  } catch {
    return [];
  }
}

export function saveGateCalibrationRecord(dataDir: string, record: GateCalibrationRecord): string {
  if (!isValidCalibrationRecordShape(record)) {
    throw new Error('Refused to save malformed GateCalibrationRecord');
  }
  const filePath = resolveGateCalibrationPath(dataDir);
  writeFileAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, ensurePrivateParent: true });
  try {
    chmodSync(dirname(filePath), 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
  return filePath;
}

export interface LoadActiveCalibrationOptions {
  readonly targets?: readonly DecisionTarget[] | undefined;
  readonly decisions?: readonly NamedDecision[] | undefined;
  /** When true (default when `targets` or `decisions` are provided), require full coverage of all decisions. */
  readonly requireFullCoverage?: boolean | undefined;
}

/**
 * Load the active, validated `GateCalibrationRecord` for runtime enforcement.
 * Checks `<dataDir>/gate-calibration.json` first, then `<dataDir>/calibration.json`,
 * then shipped `GATE_CALIBRATION_RECORD`. Never returns a failed (`passed !== true`)
 * or malformed record.
 */
export function loadActiveCalibrationRecord(
  dataDir: string,
  options?: LoadActiveCalibrationOptions,
): GateCalibrationRecord | null {
  const candidates: GateCalibrationRecord[] = [
    ...loadGateCalibrationFileRecords(dataDir),
    ...loadLocalCalibrationRecords(dataDir),
    ...(GATE_CALIBRATION_RECORD ? [GATE_CALIBRATION_RECORD] : []),
  ];

  const targets = options?.targets;
  const effectiveDecisions = options?.decisions ?? gateRegistry.list();
  const requireCoverage = options?.requireFullCoverage ?? true;

  for (const record of candidates) {
    if (!isValidCalibrationRecordShape(record) || !record.passed) continue;
    if (targets && targets.length > 0) {
      if (requireCoverage) {
        if (gateDecisionsCalibrated(targets, record, effectiveDecisions)) return record;
      } else {
        const measuredEndpoint = record.endpoint!;
        const matchesTargets = targets.every((target) => {
          const name = target.model.trim();
          return (
            name.length > 0
            && sameEndpoint(target.endpoint, measuredEndpoint)
            && (record.model === name || record.observedModels.includes(name))
          );
        });
        if (matchesTargets) return record;
      }
      continue;
    }
    if (requireCoverage) {
      if (recordCoversDecisionsAtFloor(record, effectiveDecisions)) {
        return record;
      }
      continue;
    }
    // Explicit `requireFullCoverage: false`: accept a passed record with measured passed decisions
    if (record.decisions.length > 0 && record.decisions.every((d) => d.passed)) {
      return record;
    }
  }
  return null;
}

const TIGHTENED_FALLBACK_BAND: YesNoBand = {
  yes: { actAt: 0.95, confirmAt: 0.75 },
  no: { actAt: 0.95, confirmAt: 0.75 },
};

function tightenConfidenceSide(
  existing: YesNoBand['yes'] | undefined,
  floor: YesNoBand['yes'],
): YesNoBand['yes'] {
  if (!existing) {
    return { actAt: floor.actAt, confirmAt: floor.confirmAt };
  }
  const confirmAt = Math.max(existing.confirmAt, floor.confirmAt);
  const rawActAt =
    existing.actAt === null || floor.actAt === null
      ? null
      : Math.max(existing.actAt, floor.actAt);
  const actAt = rawActAt !== null ? Math.max(rawActAt, confirmAt) : null;
  return { actAt, confirmAt };
}

function tightenYesNoBand(existing: YesNoBand | undefined, floor: YesNoBand): YesNoBand {
  return {
    yes: tightenConfidenceSide(existing?.yes, floor.yes),
    no: tightenConfidenceSide(existing?.no, floor.no),
  };
}

/**
 * Extract validated runtime `PortCalibratedBands` from a `GateCalibrationRecord`.
 * Requires that all `decisions` (default: `gateRegistry.list()`) were measured at their current
 * `(name, version)` and `accuracyFloor`. Uses explicit `record.bands` of a measurement that passed, and
 * unconditionally tightens any decision (and its item-level overrides) whose measured
 * `accuracy` or `automaticAccuracy` fell below its `accuracyFloor`.
 */
export function extractCalibratedBandsFromRecord(
  record: GateCalibrationRecord | null | undefined,
  decisions: readonly NamedDecision[] = gateRegistry.list(),
): PortCalibratedBands | null {
  if (!record || !isValidCalibrationRecordShape(record) || !measuresAll(record, decisions)) return null;
  const normalized = record.passed ? validateAndNormalizeBands(record.bands) : {};
  if (normalized === null) return null;

  const knownDecisions = new Map<string, NamedDecision>();
  for (const d of platformDecisionRegistry.list()) knownDecisions.set(d.name, d);
  for (const d of decisions) knownDecisions.set(d.name, d);

  const measuredByName = new Map<string, GateCalibrationRecord['decisions'][number]>();
  for (const dec of record.decisions) {
    const known = knownDecisions.get(dec.name);
    if (known && (dec.version !== known.version || dec.accuracyFloor < known.accuracyFloor)) continue;
    measuredByName.set(dec.name, dec);
  }

  const byDecision: Record<string, YesNoBand> = Object.create(null) as Record<string, YesNoBand>;
  let hasByDecision = false;
  if (normalized.byDecision) {
    for (const [key, band] of Object.entries(normalized.byDecision)) {
      let coveredKey = measuredByName.has(key);
      if (!coveredKey) {
        for (const measuredName of measuredByName.keys()) {
          if (key.startsWith(`${measuredName}.`)) {
            coveredKey = true;
            break;
          }
        }
      }
      if (!coveredKey) continue;
      byDecision[key] = band;
      hasByDecision = true;
    }
  }
  for (const [name, dec] of measuredByName.entries()) {
    const known = knownDecisions.get(name);
    const effectiveFloor = known ? Math.max(dec.accuracyFloor, known.accuracyFloor) : dec.accuracyFloor;
    if (dec.accuracy < effectiveFloor || (dec.automaticAccuracy !== null && dec.automaticAccuracy < effectiveFloor)) {
      const tightenedFloor = tightenYesNoBand(normalized.default, TIGHTENED_FALLBACK_BAND);
      const tightenedDecisionBand = tightenYesNoBand(
        Object.hasOwn(byDecision, name) ? byDecision[name] : normalized.default,
        tightenedFloor,
      );
      byDecision[name] = tightenedDecisionBand;
      for (const key of Object.keys(byDecision)) {
        if (key.startsWith(`${name}.`)) {
          byDecision[key] = tightenYesNoBand(byDecision[key], tightenedDecisionBand);
        }
      }
      hasByDecision = true;
    }
  }
  if (normalized.default === undefined && !hasByDecision) {
    return null;
  }
  return {
    ...(normalized.default !== undefined ? { default: normalized.default } : {}),
    ...(hasByDecision ? { byDecision } : {}),
  };
}

/** The valid measurements, those that come first counting first. */
const storedRecords = (dataDir: string): readonly GateCalibrationRecord[] => [
  ...loadGateCalibrationFileRecords(dataDir),
  ...loadLocalCalibrationRecords(dataDir),
  ...(GATE_CALIBRATION_RECORD ? [GATE_CALIBRATION_RECORD] : []),
];

/** The measurements that change how sure a decision model has to be, whether they passed or not. */
export function loadAllActiveCalibrationRecords(
  dataDir: string,
  decisions: readonly NamedDecision[] = gateRegistry.list(),
): GateCalibrationRecord[] {
  return storedRecords(dataDir).filter((record) => extractCalibratedBandsFromRecord(record, decisions) !== null);
}

/**
 * Select the highest-priority `GateCalibrationRecord` matching a specific `(endpoint, model)` target.
 */
export function selectCalibrationRecordForTarget(
  records: readonly GateCalibrationRecord[],
  target: {
    readonly endpoint?: string | undefined;
    readonly model: string;
    readonly matchModel?: boolean | undefined;
    readonly decisions?: readonly NamedDecision[] | undefined;
  },
): GateCalibrationRecord | null {
  const targetModel = target.model.trim();
  const enforceModelMatch = target.matchModel ?? true;
  if (enforceModelMatch && !targetModel) return null;
  const effectiveDecisions = target.decisions ?? gateRegistry.list();
  for (const record of records) {
    if (!isValidCalibrationRecordShape(record)) continue;
    if (target.endpoint !== undefined) {
      const measuredEndpoint = record.endpoint!;
      if (!sameEndpoint(target.endpoint, measuredEndpoint)) continue;
    }
    if (
      enforceModelMatch
      && record.model !== targetModel
      && !record.observedModels.includes(targetModel)
    ) {
      continue;
    }
    if (extractCalibratedBandsFromRecord(record, effectiveDecisions) !== null) {
      return record;
    }
  }
  return null;
}

export interface ApplyCalibrationOptions {
  /** Optional active endpoint URL; when supplied, calibration is only applied if endpoints match. */
  readonly endpoint?: string | undefined;
  /** Optional distinct low-stakes endpoint URL when `portOrTiers` has a separate low-stakes port. */
  readonly lowEndpoint?: string | undefined;
  /** Enforce that each port's model matches `record.model` or `record.observedModels` (default `true`). */
  readonly matchModel?: boolean | undefined;
  /** Required decision batteries whose current `(name, version, accuracyFloor)` must be covered (defaults to `gateRegistry.list()`). */
  readonly decisions?: readonly NamedDecision[] | undefined;
}

let uncalibratedPortSaltCounter = 0;

/**
 * Return an unwrapped `JudgmentPort` with `calibratedBands` stripped and a bumped `revision()`
 * so clearing calibration cleanly reverts a previously calibrated port to uncalibrated bands.
 */
export function stripCalibratedBands(port: JudgmentPort): JudgmentPort {
  if (port.calibratedBands === undefined) return port;
  uncalibratedPortSaltCounter += 1;
  const salt = uncalibratedPortSaltCounter;
  return {
    get model() {
      return port.model;
    },
    ask: <const Q extends Questions>(request: JudgmentRequest<Q>) => port.ask(request),
    ...(port.recorder !== undefined ? { recorder: port.recorder } : {}),
    ...(port.health !== undefined ? { health: () => port.health!() } : {}),
    ...(port.callLimitMs !== undefined ? { callLimitMs: port.callLimitMs } : {}),
    ...(port.takes !== undefined ? { takes: port.takes } : {}),
    revision: () => (port.revision?.() ?? 0) + 1_000_000 + salt,
  };
}

const rememberedLowEndpoints = new WeakMap<StakesTieredPorts, string>();

function portMatchesCalibrationModel(port: JudgmentPort, record: GateCalibrationRecord): boolean {
  const portModel = port.model.trim();
  if (!portModel) return false;
  if (record.model.trim() === '*') return false;
  return record.model === portModel || record.observedModels.includes(portModel);
}

export function applyCalibrationToStakesPorts(
  portOrTiers: JudgmentPort,
  record: GateCalibrationRecord | null | undefined,
  options?: ApplyCalibrationOptions,
): JudgmentPort;
export function applyCalibrationToStakesPorts(
  portOrTiers: StakesTieredPorts,
  record: GateCalibrationRecord | null | undefined,
  options?: ApplyCalibrationOptions,
): StakesTieredPorts;
export function applyCalibrationToStakesPorts(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  record: GateCalibrationRecord | null | undefined,
  options?: ApplyCalibrationOptions,
): JudgmentPort | StakesTieredPorts;
export function applyCalibrationToStakesPorts(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  record: GateCalibrationRecord | null | undefined,
  options?: ApplyCalibrationOptions,
): JudgmentPort | StakesTieredPorts {
  const bands = extractCalibratedBandsFromRecord(record, options?.decisions);
  if (!record || !bands) return portOrTiers;

  const enforceModelMatch = options?.matchModel ?? true;
  const measuredEndpoint = record.endpoint!;
  const applyOne = (port: JudgmentPort, portEndpoint: string | undefined): JudgmentPort => {
    if (portEndpoint !== undefined && !sameEndpoint(portEndpoint, measuredEndpoint)) {
      return port;
    }
    if (enforceModelMatch && !portMatchesCalibrationModel(port, record)) {
      return port;
    }
    return withCalibratedBands(port, bands);
  };

  if ('ask' in portOrTiers) {
    return applyOne(portOrTiers, options?.endpoint);
  }
  const nextHigh = applyOne(portOrTiers.high, options?.endpoint);
  const explicitLowEndpoint = options?.lowEndpoint?.trim() || rememberedLowEndpoints.get(portOrTiers);
  let nextLow: JudgmentPort | undefined;
  if (portOrTiers.low) {
    if (explicitLowEndpoint !== undefined) {
      nextLow = applyOne(portOrTiers.low, explicitLowEndpoint);
    } else if (portOrTiers.low !== portOrTiers.high && portOrTiers.low.calibratedBands !== undefined) {
      // Preserve an already-calibrated distinct low-stakes port when the caller did not specify `lowEndpoint`.
      nextLow = portOrTiers.low;
    } else {
      nextLow = applyOne(portOrTiers.low, options?.endpoint);
    }
  }
  if (nextHigh === portOrTiers.high && nextLow === portOrTiers.low) {
    if (explicitLowEndpoint !== undefined) {
      rememberedLowEndpoints.set(portOrTiers, explicitLowEndpoint);
    }
    return portOrTiers;
  }
  const result: StakesTieredPorts = {
    high: nextHigh,
    ...(nextLow !== undefined ? { low: nextLow } : {}),
  };
  if (explicitLowEndpoint !== undefined) {
    rememberedLowEndpoints.set(result, explicitLowEndpoint);
  }
  return result;
}

export function applyCalibratedRecordsToStakesPorts(
  portOrTiers: JudgmentPort,
  records: readonly GateCalibrationRecord[],
  options?: ApplyCalibrationOptions,
): JudgmentPort;
export function applyCalibratedRecordsToStakesPorts(
  portOrTiers: StakesTieredPorts,
  records: readonly GateCalibrationRecord[],
  options?: ApplyCalibrationOptions,
): StakesTieredPorts;
export function applyCalibratedRecordsToStakesPorts(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  records: readonly GateCalibrationRecord[],
  options?: ApplyCalibrationOptions,
): JudgmentPort | StakesTieredPorts;
export function applyCalibratedRecordsToStakesPorts(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  records: readonly GateCalibrationRecord[],
  options?: ApplyCalibrationOptions,
): JudgmentPort | StakesTieredPorts {
  if (records.length === 0) return portOrTiers;
  const applyOne = (port: JudgmentPort, portEndpoint: string | undefined): JudgmentPort => {
    const matched = selectCalibrationRecordForTarget(records, {
      model: port.model,
      ...(portEndpoint !== undefined ? { endpoint: portEndpoint } : {}),
      ...(options?.matchModel !== undefined ? { matchModel: options.matchModel } : {}),
      ...(options?.decisions !== undefined ? { decisions: options.decisions } : {}),
    });
    if (!matched) return port;
    return applyCalibrationToStakesPorts(port, matched, {
      ...(portEndpoint !== undefined ? { endpoint: portEndpoint } : {}),
      ...(options?.matchModel !== undefined ? { matchModel: options.matchModel } : {}),
      ...(options?.decisions !== undefined ? { decisions: options.decisions } : {}),
    });
  };
  if ('ask' in portOrTiers) {
    return applyOne(portOrTiers, options?.endpoint);
  }
  const nextHigh = applyOne(portOrTiers.high, options?.endpoint);
  const explicitLowEndpoint = options?.lowEndpoint?.trim() || rememberedLowEndpoints.get(portOrTiers);
  let nextLow: JudgmentPort | undefined;
  if (portOrTiers.low) {
    if (explicitLowEndpoint !== undefined) {
      nextLow = applyOne(portOrTiers.low, explicitLowEndpoint);
    } else if (portOrTiers.low !== portOrTiers.high && portOrTiers.low.calibratedBands !== undefined) {
      // Preserve an already-calibrated distinct low-stakes port when the caller did not specify `lowEndpoint`.
      nextLow = portOrTiers.low;
    } else {
      nextLow = applyOne(portOrTiers.low, options?.endpoint);
    }
  }
  if (nextHigh === portOrTiers.high && nextLow === portOrTiers.low) {
    if (explicitLowEndpoint !== undefined) {
      rememberedLowEndpoints.set(portOrTiers, explicitLowEndpoint);
    }
    return portOrTiers;
  }
  const result: StakesTieredPorts = {
    high: nextHigh,
    ...(nextLow !== undefined ? { low: nextLow } : {}),
  };
  if (explicitLowEndpoint !== undefined) {
    rememberedLowEndpoints.set(result, explicitLowEndpoint);
  }
  return result;
}

export function saveLocalCalibrationRecord(dataDir: string, record: GateCalibrationRecord): string {
  if (!isValidCalibrationRecordShape(record)) {
    throw new Error('Refused to save malformed GateCalibrationRecord');
  }
  const filePath = resolveCalibrationStorePath(dataDir);
  const existing = loadLocalCalibrationRecords(dataDir);
  const endpointKey = normalizeEndpoint(record.endpoint ?? HOSTED_BASE_URL);
  const filtered = existing.filter(
    (r) => !(normalizeEndpoint(r.endpoint ?? HOSTED_BASE_URL) === endpointKey && r.model === record.model),
  );
  filtered.push(record);
  const payload: LocalCalibrationStoreFile = { version: 1, records: filtered };
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, ensurePrivateParent: true });
  try {
    chmodSync(dirname(filePath), 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
  return filePath;
}

/** What is known of how well a model decides, whether it passed or not. Null when it wasn't measured with the questions that are asked now. */
export function findLocalCalibrationRecord(
  dataDir: string,
  { endpoint, model }: DecisionTarget,
  decisions: readonly NamedDecision[] = gateRegistry.list(),
): GateCalibrationRecord | null {
  return storedRecords(dataDir).find((record) =>
    record.endpoint !== undefined
    && sameEndpoint(endpoint, record.endpoint)
    && (record.model === model || record.observedModels.includes(model))
    && measuresAll(record, decisions)) ?? null;
}
