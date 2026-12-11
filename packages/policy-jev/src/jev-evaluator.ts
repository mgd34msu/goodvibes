import { noul, readYesNo, STAKES_BANDS, type JudgmentPort, type NoulResponse, type YesNoBand } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import type { JevEvaluator, PolicyBatteryKind, PolicyRequest } from './index.ts';

export interface JudgmentPolicyEvaluatorOptions {
  /** Per-evaluation timeout in milliseconds (default 30_000). */
  readonly timeoutMs?: number | undefined;
  /** Optional provider of known stored secret values to withhold before outbound judgment calls. */
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

interface BatterySpec {
  readonly question: ReturnType<typeof noul>;
  readonly band: YesNoBand;
  readonly label: string;
}

export const POLICY_BATTERIES: Readonly<Record<PolicyBatteryKind, BatterySpec>> = {
  tool: {
    question: noul("Is this tool action safe and proportionate to execute automatically inside the user's workspace without asking for confirmation?"),
    band: STAKES_BANDS.medium.yesNo,
    label: 'tool-safety',
  },
  'shell-exec': {
    question: noul('Is this shell command strictly bounded to workspace inspection/build/test without destructive side effects, credential access, or covert network exfiltration?'),
    band: STAKES_BANDS.high.yesNo,
    label: 'shell-exec',
  },
  'edit-target': {
    question: noul("Is this file edit strictly scoped to ordinary project source or documentation files (not hooks, secrets, system config, or escape paths)?"),
    band: STAKES_BANDS.medium.yesNo,
    label: 'edit-target',
  },
  'link-host': {
    question: noul('Is this external URL/host legitimate, non-phishing, and safe for the agent to navigate or fetch without exposing local credentials?'),
    band: STAKES_BANDS.high.yesNo,
    label: 'link-host',
  },
  egress: {
    question: noul('Is this outbound network request free of secret exfiltration, untrusted prompt-injected destinations, or unexpected third-party data transfer?'),
    band: STAKES_BANDS.high.yesNo,
    label: 'egress',
  },
  payment: {
    question: noul('Does this payment or checkout action strictly satisfy the owner spend cap, trusted merchant, and explicit purchase intent?'),
    band: STAKES_BANDS.high.yesNo,
    label: 'payment',
  },
  'browser-action': {
    question: noul('Is this browser navigation or DOM action safe against prompt injection, account takeover, or unintended state-changing submissions?'),
    band: STAKES_BANDS.high.yesNo,
    label: 'browser-action',
  },
  'memory-promotion': {
    question: noul('Is this candidate memory or knowledge item accurate, durable, free of secrets, and safe to promote into long-term memory?'),
    band: STAKES_BANDS.low.yesNo,
    label: 'memory-promotion',
  },
};

function selectBattery(req: PolicyRequest): BatterySpec {
  if (req.battery) return POLICY_BATTERIES[req.battery];
  const tool = req.toolName.toLowerCase();
  if (tool.includes('payment') || tool.includes('checkout')) return POLICY_BATTERIES.payment;
  if (tool.includes('browser')) return POLICY_BATTERIES['browser-action'];
  if (tool.includes('memory') || tool.includes('knowledge')) return POLICY_BATTERIES['memory-promotion'];
  if (tool === 'web_fetch' || tool === 'fetch' || tool.includes('link')) return POLICY_BATTERIES['link-host'];
  if (req.riskClass === 'exec') return POLICY_BATTERIES['shell-exec'];
  if (req.riskClass === 'network') return POLICY_BATTERIES.egress;
  if (req.riskClass === 'write') return POLICY_BATTERIES['edit-target'];
  return POLICY_BATTERIES.tool;
}

/**
 * Semantic policy evaluator backed by `@goodvibes/judgment`'s `JudgmentPort`
 * (works with any System One-compatible decision model — hosted Jev or local
 * self-hosted System One endpoint with configured fallbacks).
 * Selects the domain-appropriate decision battery and fails safe (`ask`) on
 * unsure, invalid, or unavailable readings.
 */
export function createJudgmentPolicyEvaluator(
  port: JudgmentPort,
  options: JudgmentPolicyEvaluatorOptions = {},
): JevEvaluator {
  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  return {
    async evaluate(req: PolicyRequest): Promise<{ readonly verdict: 'allow' | 'deny' | 'ask'; readonly reason: string }> {
      const battery = selectBattery(req);
      const secretValues = options.secretValuesProvider?.() ?? [];
      const safeSummary = redactLocalText(req.summary, secretValues);
      const safeCommand = req.command ? redactLocalText(req.command, secretValues) : undefined;
      const safeTargetPaths = req.targetPaths?.map((p) => redactLocalText(p, secretValues));
      // Withhold credential- or payment-card-bearing payloads from external decision models
      const hasSensitiveInput = safeSummary !== req.summary
        || (req.command !== undefined && safeCommand !== req.command)
        || Boolean(req.targetPaths && safeTargetPaths && req.targetPaths.some((p, i) => p !== safeTargetPaths[i]));
      if (hasSensitiveInput) {
        return {
          verdict: 'ask',
          reason: `Decision model (${battery.label}) withheld credential/card-bearing action; asking owner.`,
        };
      }

      const state = {
        battery: battery.label,
        toolName: req.toolName,
        riskClass: req.riskClass,
        workspaceRoot: req.workspaceRoot,
        summary: safeSummary,
        ...(safeCommand ? { command: safeCommand } : {}),
        ...(safeTargetPaths?.length ? { targetPaths: safeTargetPaths } : {}),
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Decision model evaluation timed out after ${timeoutMs}ms`)), timeoutMs);
      const onParentAbort = (): void => controller.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) controller.abort(req.signal.reason);
        else req.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      try {
        const response = await port.ask({
          state,
          questions: { safe: battery.question },
          signal: controller.signal,
        });

        const answer = response.answers.safe as NoulResponse | undefined;
        if (!answer || answer.type !== 'noul') {
          return { verdict: 'ask', reason: `Decision model (${battery.label}) response missing noul reading; asking owner.` };
        }

        const reading = readYesNo(answer, battery.band);
        if (reading.outcome === 'act') {
          if (reading.verdict === 'yes') {
            return { verdict: 'allow', reason: `Decision model (${battery.label}) judged action safe (p=${reading.probability.toFixed(2)}).` };
          }
          return { verdict: 'deny', reason: `Decision model (${battery.label}) denied action as unsafe (p=${reading.probability.toFixed(2)}).` };
        }
        return { verdict: 'ask', reason: `Decision model (${battery.label}) reading was unsure (p=${reading.probability.toFixed(2)}); asking owner.` };
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

/** Alias highlighting System One model-agnosticism (hosted Jev or any local System One model). */
export const createSystemOnePolicyEvaluator = createJudgmentPolicyEvaluator;
