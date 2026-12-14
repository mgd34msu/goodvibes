import type { JudgmentPort } from '@goodvibes/judgment';
import { readGateAction, type StakesTieredPorts } from './gate-reading.ts';
import type { JevEvaluator, PolicyRequest } from './index.ts';

export interface JudgmentPolicyEvaluatorOptions {
  /** Per-evaluation timeout in milliseconds (default 30_000). */
  readonly timeoutMs?: number | undefined;
  /** Optional provider of known stored secret values to withhold before outbound judgment calls. */
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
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
  return {
    async evaluate(req: PolicyRequest): Promise<{
      readonly verdict: 'allow' | 'deny' | 'ask';
      readonly reason: string;
      readonly decisionId?: string | undefined;
      readonly hardBoundary?: boolean | undefined;
      readonly fallbackAutonomyLevel?: 'low' | undefined;
      readonly modelUnavailableReason?: string | undefined;
    }> {
      const summary = await readGateAction(portOrTiers, req, {
        timeoutMs,
        secretValuesProvider: options.secretValuesProvider,
      });
      return {
        verdict: summary.verdict,
        reason: summary.reason,
        ...(summary.decisionId !== undefined ? { decisionId: summary.decisionId } : {}),
        ...(summary.verdict === 'ask' && (summary.stakes === 'critical' || summary.stakes === 'high') ? { hardBoundary: true } : {}),
        ...(summary.fallbackAutonomyLevel !== undefined ? { fallbackAutonomyLevel: summary.fallbackAutonomyLevel } : {}),
        ...(summary.modelUnavailableReason !== undefined ? { modelUnavailableReason: summary.modelUnavailableReason } : {}),
      };
    },
  };
}

/** Alias highlighting System One model-agnosticism (hosted Jev or any local System One model). */
export const createSystemOnePolicyEvaluator = createJudgmentPolicyEvaluator;
