import type { JudgmentPort } from '@goodvibes/judgment';
import {
  applyCalibratedRecordsToStakesPorts,
  applyCalibrationToStakesPorts,
  loadAllActiveCalibrationRecords,
} from './calibration.ts';
import type { GateCalibrationRecord } from './gate-calibration-record.ts';
import { readGateAction, type StakesTieredPorts } from './gate-reading.ts';
import type { JevEvaluator, PolicyRequest } from './index.ts';

export interface JudgmentPolicyEvaluatorOptions {
  /** Per-evaluation timeout in milliseconds (default 30_000). */
  readonly timeoutMs?: number | undefined;
  /** Optional provider of known stored secret values to withhold before outbound judgment calls. */
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  /** The same without the stored addresses of servers, which are no secret by themselves. */
  readonly secretsBesidesServers?: (() => readonly string[]) | undefined;
  /** Optional explicit gate calibration record to apply to the judgment port(s). */
  readonly calibrationRecord?: GateCalibrationRecord | null | undefined;
  /** Optional list of calibration records for per-target `(endpoint, model)` matching. */
  readonly calibrationRecords?: readonly GateCalibrationRecord[] | undefined;
  /** Optional GoodVibes data directory (`~/.goodvibes/v4`) from which to load `gate-calibration.json` / `calibration.json`. */
  readonly dataDir?: string | undefined;
  /** Optional active System One endpoint URL for high-stakes calibration matching. */
  readonly endpoint?: string | undefined;
  /** Optional distinct System One endpoint URL for low-stakes calibration matching. */
  readonly lowEndpoint?: string | undefined;
}

/**
 * Canonical semantic policy evaluator backed by `@goodvibes/judgment`'s `JudgmentPort`
 * (works identically with hosted Jev, Cloudflare Clef, Laya, or any local OpenAI-logprobs
 * server via `composeBatteries` single-request fused `readGateAction`).
 */
export function createJudgmentPolicyEvaluator(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  options: JudgmentPolicyEvaluatorOptions = {},
): JevEvaluator {
  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  const applyOpts = {
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    ...(options.lowEndpoint !== undefined ? { lowEndpoint: options.lowEndpoint } : {}),
  };
  let calibratedPorts: JudgmentPort | StakesTieredPorts = portOrTiers;
  if (options.calibrationRecords && options.calibrationRecords.length > 0) {
    calibratedPorts = applyCalibratedRecordsToStakesPorts(portOrTiers, options.calibrationRecords, applyOpts);
  } else if (options.calibrationRecord !== undefined) {
    calibratedPorts = options.calibrationRecord
      ? applyCalibrationToStakesPorts(portOrTiers, options.calibrationRecord, applyOpts)
      : portOrTiers;
  } else if (options.dataDir) {
    const diskRecords = loadAllActiveCalibrationRecords(options.dataDir);
    if (diskRecords.length > 0) {
      calibratedPorts = applyCalibratedRecordsToStakesPorts(portOrTiers, diskRecords, applyOpts);
    }
  }
  return {
    async evaluate(req: PolicyRequest): Promise<{
      readonly verdict: 'allow' | 'deny' | 'ask';
      readonly reason: string;
      readonly decisionId?: string | undefined;
      readonly hardBoundary?: boolean | undefined;
      readonly modelUnavailableReason?: string | undefined;
      readonly notAsked?: boolean | undefined;
      readonly isolateNetwork?: boolean | undefined;
    }> {
      const summary = await readGateAction(calibratedPorts, req, {
        timeoutMs,
        secretValuesProvider: options.secretValuesProvider,
        secretsBesidesServers: options.secretsBesidesServers,
      });
      return {
        verdict: summary.verdict,
        reason: summary.reason,
        ...(summary.decisionId !== undefined ? { decisionId: summary.decisionId } : {}),
        ...(summary.verdict === 'ask' && (summary.stakes === 'critical' || summary.stakes === 'high') ? { hardBoundary: true } : {}),
        ...(summary.modelUnavailableReason !== undefined ? { modelUnavailableReason: summary.modelUnavailableReason } : {}),
        ...(summary.notAsked ? { notAsked: true } : {}),
        ...(summary.needsNetwork !== undefined ? { isolateNetwork: !summary.needsNetwork } : {}),
      };
    },
  };
}

/** Alias highlighting System One model-agnosticism (hosted Jev or any local System One model). */
export const createSystemOnePolicyEvaluator = createJudgmentPolicyEvaluator;
