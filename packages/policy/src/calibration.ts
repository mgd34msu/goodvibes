import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  calibrationCovers,
  HOSTED_BASE_URL,
  type NamedDecision,
  type YesNoBand,
} from '@goodvibes/judgment';
import { writeFileAtomic } from '@goodvibes/sandbox';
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
