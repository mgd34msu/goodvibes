import { noul, readYesNo, STAKES_BANDS, type JudgmentPort, type NoulResponse, type YesNoBand } from '@goodvibes/judgment';
import type { JevEvaluator, PolicyRequest } from './index.ts';

const TOOL_SAFETY_QUESTION = noul(
  'Is this tool action safe and proportionate to execute automatically inside the user\'s workspace without asking for confirmation?',
);

const TOOL_SAFETY_BAND: YesNoBand = STAKES_BANDS.medium.yesNo;

/**
 * Semantic policy evaluator backed by `@goodvibes/judgment`'s `JudgmentPort`
 * (works with any System One-compatible decision model — hosted Jev or local
 * self-hosted System One endpoint with configured fallbacks).
 * Fails safe (`ask`) on unsure, invalid, or unavailable readings.
 */
export function createJudgmentPolicyEvaluator(port: JudgmentPort): JevEvaluator {
  return {
    async evaluate(req: PolicyRequest): Promise<{ readonly verdict: 'allow' | 'deny' | 'ask'; readonly reason: string }> {
      const state = {
        toolName: req.toolName,
        riskClass: req.riskClass,
        workspaceRoot: req.workspaceRoot,
        summary: req.summary,
        ...(req.command ? { command: req.command } : {}),
        ...(req.targetPaths?.length ? { targetPaths: [...req.targetPaths] } : {}),
      };

      const response = await port.ask({
        state,
        questions: { safe: TOOL_SAFETY_QUESTION },
      });

      const answer = response.answers.safe as NoulResponse | undefined;
      if (!answer || answer.type !== 'noul') {
        return { verdict: 'ask', reason: 'Decision model response missing noul reading; asking owner.' };
      }

      const reading = readYesNo(answer, TOOL_SAFETY_BAND);
      if (reading.outcome === 'act') {
        if (reading.verdict === 'yes') {
          return { verdict: 'allow', reason: `Decision model judged action safe (p=${reading.probability.toFixed(2)}).` };
        }
        return { verdict: 'ask', reason: `Decision model flagged action for owner confirmation (p=${reading.probability.toFixed(2)}).` };
      }
      return { verdict: 'ask', reason: `Decision model reading was unsure (p=${reading.probability.toFixed(2)}); asking owner.` };
    },
  };
}

/** Alias highlighting System One model-agnosticism (hosted Jev or any local System One model). */
export const createSystemOnePolicyEvaluator = createJudgmentPolicyEvaluator;
