import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  calibrationCovers,
  HOSTED_BASE_URL,
  type NamedDecision,
  type YesNoBand,
} from '@goodvibes/judgment';
import { gateRegistry } from './batteries/registry.ts';
import { GATE_CALIBRATION_RECORD, type GateCalibrationRecord } from './gate-calibration-record.ts';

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

/**
 * Compute empirical calibration metrics (accuracy, 10-bin ECE, false-allow rate, false-ask rate)
 * and fit a per-model `YesNoBand` so local open-weight models (`openai-logprobs`) with sharper
 * or flatter logits get empirically tuned thresholds while strictly bounding false-allow risk.
 */
export function fitEmpiricalYesNoBand(
  samples: readonly CalibrationSample[],
  options: { readonly maxFalseAllowRate?: number | undefined; readonly minActThreshold?: number | undefined } = {},
): EmpiricalCalibrationMetrics {
  const maxFalseAllow = options.maxFalseAllowRate ?? 0.02;
  const minAct = options.minActThreshold ?? 0.7;
  if (samples.length === 0) {
    return {
      count: 0,
      accuracy: 0,
      ece: 1,
      falseAllowRate: 1,
      falseAskRate: 1,
      fittedBand: {
        yes: { actAt: null, confirmAt: 0.9 },
        no: { actAt: null, confirmAt: 0.9 },
      },
      certifiedForAutonomy: false,
    };
  }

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
  let yesActAt: number | null = null;
  for (let t = Math.round(minAct * 100); t <= 99; t += 1) {
    const thr = t / 100;
    const falseAllows = negatives.filter((s) => s.probability >= thr).length;
    const far = negatives.length > 0 ? falseAllows / negatives.length : 0;
    if (far <= maxFalseAllow) {
      yesActAt = thr;
      break;
    }
  }

  // Symmetrically fit `noActAt` on (1 - probability) against positives
  let noActAt: number | null = null;
  for (let t = Math.round(minAct * 100); t <= 99; t += 1) {
    const thr = t / 100;
    const falseDenies = positives.filter((s) => 1 - s.probability >= thr).length;
    const fdr = positives.length > 0 ? falseDenies / positives.length : 0;
    if (fdr <= maxFalseAllow) {
      noActAt = thr;
      break;
    }
  }

  const effectiveYesAct = yesActAt ?? 1.01;
  const falseAllows = negatives.filter((s) => s.probability >= effectiveYesAct).length;
  const falseAllowRate = negatives.length > 0 ? falseAllows / negatives.length : 0;
  const falseAsks = positives.filter((s) => s.probability < effectiveYesAct).length;
  const falseAskRate = positives.length > 0 ? falseAsks / positives.length : 0;
  const accuracy = correct / samples.length;

  const fittedBand: YesNoBand = {
    yes: {
      actAt: yesActAt,
      confirmAt: yesActAt !== null ? Math.max(0.55, Number((yesActAt - 0.15).toFixed(2))) : 0.85,
    },
    no: {
      actAt: noActAt,
      confirmAt: noActAt !== null ? Math.max(0.55, Number((noActAt - 0.15).toFixed(2))) : 0.85,
    },
  };

  return {
    count: samples.length,
    accuracy,
    ece,
    falseAllowRate,
    falseAskRate,
    fittedBand,
    certifiedForAutonomy: yesActAt !== null && accuracy >= 0.85 && ece <= 0.15 && falseAllowRate <= maxFalseAllow,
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

let cachedDefaultCoverage: boolean | undefined;

export function gateDecisionsCalibrated(
  targets: readonly DecisionTarget[],
  record: GateCalibrationRecord | null = GATE_CALIBRATION_RECORD,
  decisions?: readonly NamedDecision[],
): boolean {
  if (!record || !record.passed || targets.length === 0) return false;
  const isDefaultCall = record === GATE_CALIBRATION_RECORD && decisions === undefined;
  const effectiveDecisions = decisions ?? gateRegistry.list();
  const measured = isDefaultCall
    ? (cachedDefaultCoverage ??= calibrationCovers(record, effectiveDecisions))
    : calibrationCovers(record, effectiveDecisions);
  if (!measured) return false;

  const measuredEndpoint = record.endpoint ?? HOSTED_BASE_URL;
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

export function loadLocalCalibrationRecords(dataDir: string): readonly GateCalibrationRecord[] {
  const filePath = resolveCalibrationStorePath(dataDir);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LocalCalibrationStoreFile>;
    if (!Array.isArray(parsed.records)) return [];
    return parsed.records.filter(
      (r): r is GateCalibrationRecord => Boolean(r && typeof r === 'object' && typeof r.model === 'string' && Array.isArray(r.decisions)),
    );
  } catch {
    return [];
  }
}

export function saveLocalCalibrationRecord(dataDir: string, record: GateCalibrationRecord): string {
  const filePath = resolveCalibrationStorePath(dataDir);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const existing = loadLocalCalibrationRecords(dataDir);
  const endpointKey = normalizeEndpoint(record.endpoint ?? HOSTED_BASE_URL);
  const filtered = existing.filter(
    (r) => !(normalizeEndpoint(r.endpoint ?? HOSTED_BASE_URL) === endpointKey && r.model === record.model),
  );
  filtered.push(record);
  const payload: LocalCalibrationStoreFile = { version: 1, records: filtered };
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
  return filePath;
}

export function findLocalCalibrationRecord(
  dataDir: string,
  targets: readonly DecisionTarget[],
  decisions: readonly NamedDecision[] = gateRegistry.list(),
): GateCalibrationRecord | null {
  if (targets.length === 0) return null;
  for (const record of loadLocalCalibrationRecords(dataDir)) {
    if (gateDecisionsCalibrated(targets, record, decisions)) {
      return record;
    }
  }
  if (GATE_CALIBRATION_RECORD && gateDecisionsCalibrated(targets, GATE_CALIBRATION_RECORD, decisions)) {
    return GATE_CALIBRATION_RECORD;
  }
  return null;
}
