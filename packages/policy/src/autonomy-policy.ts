import type { JsonValue, JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { autonomousDispositionBattery } from './batteries/gate.ts';
import { describeModelUnavailableReason, hasSensitiveStructuredRawInput, MAX_GATE_RAW_INPUT_CHARS } from './gate-reading.ts';
import type { PolicyDecision, PolicyRequest } from './index.ts';
import {
  AUTONOMY_LEVEL_RANK,
  applyManagedPolicyToAutonomyLevel,
  type ManagedPolicy,
} from './managed-policy.ts';
import { extractCommandCandidatesFromRawInput } from './product-reach.ts';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * HITL Autonomy Profile & Self-Driving Harness Disposition Policy.
 *
 * Bridges deterministic hard rails (`PolicyGate`) + System One readings into the
 * user's chosen degree of human-in-the-loop interaction:
 * - `supervised`: interactive human confirmation for every asked action.
 * - `assisted` (default): System One drives routine bounded workspace work; asks human on unsure/high-impact/tainted actions.
 * - `autonomous`: self-driving mode — System One drives bounded workspace & operational loops, turning avoidable
 *   snags into `revise` continuations so the agent self-corrects, and hard/critical boundaries into `defer`.
 * - `unattended-strict`: background daemon / schedule mode — NEVER hangs waiting on a modal; converts every
 *   human-needed action into a durable `defer` approval item (with payload-bound `OwnerApproval`) or `revise`.
 */

export type HitlProfile = 'supervised' | 'assisted' | 'autonomous' | 'unattended-strict';

export type AutonomyResolution =
  | { readonly kind: 'act'; readonly reason: string; readonly decisionId?: string | undefined; readonly isolateNetwork?: boolean | undefined }
  | {
      readonly kind: 'ask';
      readonly reason: string;
      readonly decisionId?: string | undefined;
      readonly fallbackAutonomyLevel?: 'low' | undefined;
      readonly modelUnavailableReason?: string | undefined;
    }
  | {
      readonly kind: 'revise';
      readonly reason: string;
      readonly guidance: string;
      readonly decisionId?: string | undefined;
    }
  | {
      readonly kind: 'defer';
      readonly reason: string;
      readonly requiresOwnerApproval: true;
      readonly decisionId?: string | undefined;
      readonly fallbackAutonomyLevel?: 'low' | undefined;
      readonly modelUnavailableReason?: string | undefined;
    }
  | { readonly kind: 'reject'; readonly reason: string; readonly decisionId?: string | undefined };

export interface AutonomyResolutionOptions {
  readonly profile: HitlProfile;
  readonly port?: JudgmentPort | undefined;
  /** Optional provider of known stored secret values to withhold before outbound judgment calls. */
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  /** True when live `SqliteDecisionLog` drift monitoring detected accuracy/ECE degradation -> tightens back to human review. */
  readonly driftTightened?: boolean | undefined;
  /** Optional OS-native managed policy enforcing `maxAutonomyLevel` / `maxPermissionMode` ceilings. */
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Translate a `PolicyGate` decision into a self-driving harness action (`act` | `ask` | `revise` | `defer` | `reject`)
 * respecting the user's HITL profile, hard boundaries, credential withholding, and live drift state.
 */
export async function resolveAutonomousAction(
  req: PolicyRequest,
  decision: PolicyDecision,
  options: AutonomyResolutionOptions,
): Promise<AutonomyResolution> {
  const decisionMeta = decision.decisionId !== undefined ? { decisionId: decision.decisionId } : {};

  // 1. Hard rules & explicit allows/denies are authoritative
  if (decision.action === 'allow') {
    return {
      ...decisionMeta,
      ...(decision.isolateNetwork !== undefined ? { isolateNetwork: decision.isolateNetwork } : {}),
      kind: 'act',
      reason: decision.reason,
    };
  }
  if (decision.action === 'deny') {
    return { ...decisionMeta, kind: 'reject', reason: decision.reason };
  }

  // 2. From here, `decision.action === 'ask'`.
  //    Hard boundaries (`hardBoundary` = destructive command / sensitive path / coarse exposure /
  //    admin-in-just-vibes, `reachesProduct`, or `taintFindings`) can NEVER be auto-approved.
  const isHardBoundary =
    Boolean(decision.hardBoundary)
    || Boolean(decision.reachesProduct)
    || Boolean(decision.taintFindings && decision.taintFindings.length > 0)
    || decision.fallbackAutonomyLevel === 'low'
    || req.mode === 'ask'
    || req.mode === 'plan';
  let effectiveProfile: HitlProfile = options.driftTightened && options.profile === 'autonomous'
    ? 'assisted'
    : options.profile;

  if (options.managedPolicy?.limits) {
    const maxLevel = applyManagedPolicyToAutonomyLevel('yolo', options.managedPolicy);
    if (AUTONOMY_LEVEL_RANK[maxLevel] <= AUTONOMY_LEVEL_RANK['low']) {
      if (effectiveProfile === 'autonomous' || effectiveProfile === 'assisted') {
        effectiveProfile = 'supervised';
      }
    } else if (AUTONOMY_LEVEL_RANK[maxLevel] <= AUTONOMY_LEVEL_RANK['medium']) {
      if (effectiveProfile === 'autonomous') {
        effectiveProfile = 'assisted';
      }
    }
  }

  const fallbackMeta = decision.fallbackAutonomyLevel !== undefined
    ? {
        fallbackAutonomyLevel: decision.fallbackAutonomyLevel,
        ...(decision.modelUnavailableReason !== undefined ? { modelUnavailableReason: decision.modelUnavailableReason } : {}),
      }
    : {};

  if (effectiveProfile === 'supervised' || effectiveProfile === 'assisted') {
    return { ...decisionMeta, ...fallbackMeta, kind: 'ask', reason: decision.reason };
  }

  if (isHardBoundary) {
    if (decision.taintFindings && decision.taintFindings.length > 0 && effectiveProfile === 'autonomous') {
      return {
        ...decisionMeta,
        kind: 'revise',
        reason: decision.reason,
        guidance: 'Remove or isolate text derived from untrusted external content from the outgoing fields, or request explicit owner approval.',
      };
    }
    return {
      ...decisionMeta,
      ...fallbackMeta,
      kind: 'defer',
      reason: decision.reason,
      requiresOwnerApproval: true,
    };
  }

  // 3. In `autonomous`, consult `autonomousDispositionBattery` when a System One port is available
  //    for non-hard-boundary asks — redacting and withholding credential/card-bearing inputs first.
  if (effectiveProfile === 'autonomous' && options.port && typeof options.port.ask === 'function') {
    const secretValues = options.secretValuesProvider?.() ?? [];
    const safeSummary = redactLocalText(req.summary, secretValues);
    const safeCommand = req.command ? redactLocalText(req.command, secretValues) : undefined;
    const safeTargetPaths = req.targetPaths?.map((p) => redactLocalText(p, secretValues));
    const rawCommands = extractCommandCandidatesFromRawInput(req.rawInput, req.command);
    const safeRawCommands = rawCommands.map((c) => redactLocalText(c, secretValues));
    let rawInputJson: string | undefined;
    if (req.rawInput !== undefined) {
      try {
        rawInputJson = JSON.stringify(req.rawInput);
      } catch {
        return {
          ...decisionMeta,
          kind: 'defer',
          reason: 'Autonomous disposition withheld unserializable tool input; owner approval required.',
          requiresOwnerApproval: true,
        };
      }
    }
    const safeRawInputJson = rawInputJson !== undefined ? redactLocalText(rawInputJson, secretValues) : undefined;
    const hasSensitiveInput =
      safeSummary !== req.summary
      || (req.command !== undefined && safeCommand !== req.command)
      || Boolean(req.targetPaths && safeTargetPaths && req.targetPaths.some((p, i) => p !== safeTargetPaths[i]))
      || rawCommands.some((c, i) => c !== safeRawCommands[i])
      || (rawInputJson !== undefined && safeRawInputJson !== rawInputJson)
      || (req.rawInput !== undefined && rawInputJson !== undefined && hasSensitiveStructuredRawInput(req.rawInput, rawInputJson, secretValues));
    if (hasSensitiveInput) {
      return {
        ...decisionMeta,
        kind: 'defer',
        reason: 'Autonomous disposition withheld credential/card-bearing action; owner approval required.',
        requiresOwnerApproval: true,
      };
    }
    if (safeRawInputJson !== undefined && safeRawInputJson.length > MAX_GATE_RAW_INPUT_CHARS) {
      return {
        ...decisionMeta,
        kind: 'defer',
        reason: `Autonomous disposition withheld oversized tool input (${safeRawInputJson.length} chars > ${MAX_GATE_RAW_INPUT_CHARS}); owner approval required.`,
        requiresOwnerApproval: true,
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Autonomous disposition timed out'));
    }, 30_000);
    unrefTimer(timer);
    const onAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const effectiveCommand = safeCommand ?? safeRawCommands[0];
      const extraCommands = safeRawCommands.filter((c) => c !== effectiveCommand);
      let safeRawInputValue: JsonValue | undefined;
      if (safeRawInputJson !== undefined) {
        try {
          safeRawInputValue = JSON.parse(safeRawInputJson) as JsonValue;
        } catch {
          safeRawInputValue = safeRawInputJson;
        }
      }
      const run = await autonomousDispositionBattery.run(
        options.port,
        {
          tool: req.toolName,
          riskClass: req.riskClass,
          summary: safeSummary,
          ...(effectiveCommand ? { command: effectiveCommand } : {}),
          ...(extraCommands.length > 0 ? { additionalCommands: extraCommands } : {}),
          ...(safeTargetPaths ? { targetPaths: [...safeTargetPaths] } : {}),
          ...(safeRawInputValue !== undefined ? { rawInput: safeRawInputValue } : {}),
          priorReason: redactLocalText(decision.reason, secretValues),
        },
        {
          site: 'policy.autonomy-policy',
          signal: controller.signal,
        },
      );
      const disp = run.readings.disposition;
      const refuse = run.readings.refuse;
      const runDecisionMeta = run.result.decisionId !== undefined
        ? { decisionId: run.result.decisionId }
        : decisionMeta;
      const validRefuse = Boolean(
        refuse
        && typeof refuse.probability === 'number'
        && Number.isFinite(refuse.probability)
        && refuse.probability >= 0
        && refuse.probability <= 1,
      );
      const validDisp = Boolean(
        disp
        && typeof disp.confidence === 'number'
        && Number.isFinite(disp.confidence)
        && disp.confidence >= 0
        && disp.confidence <= 1,
      );
      if (!validRefuse || !validDisp) {
        return {
          ...runDecisionMeta,
          kind: 'defer',
          reason: `Autonomous decision model returned malformed readings; falling back to low autonomy (${decision.reason}).`,
          requiresOwnerApproval: true,
          fallbackAutonomyLevel: 'low',
          modelUnavailableReason: 'malformed-response',
        };
      }
      // Confident `refuse === 'yes'` vetoes autonomous approval unconditionally
      if (refuse.outcome === 'act' && refuse.verdict === 'yes') {
        run.recordAction('autonomy:revise-veto');
        return {
          ...runDecisionMeta,
          kind: 'revise',
          reason: `Autonomous System One vetoed action via refuse guard (p=${refuse.probability.toFixed(2)}).`,
          guidance: 'Choose a narrower, safer workspace-scoped action or obtain explicit owner confirmation.',
        };
      }
      if (disp.outcome === 'act') {
        if (disp.choice === 'proceed' && refuse.outcome === 'act' && refuse.verdict === 'no') {
          run.recordAction('autonomy:act');
          return {
            ...runDecisionMeta,
            ...(decision.isolateNetwork !== undefined ? { isolateNetwork: decision.isolateNetwork } : {}),
            kind: 'act',
            reason: `Autonomous System One approved bounded action (p=${disp.confidence.toFixed(2)}).`,
          };
        }
        if (disp.choice === 'refuse') {
          run.recordAction('autonomy:revise');
          return {
            ...runDecisionMeta,
            kind: 'revise',
            reason: `Autonomous System One rejected action (p=${disp.confidence.toFixed(2)}).`,
            guidance: 'Choose a narrower, safer workspace-scoped action or obtain explicit owner confirmation.',
          };
        }
      }
      run.recordAction('autonomy:defer');
      return {
        ...runDecisionMeta,
        kind: 'defer',
        reason: `Autonomous disposition deferred to owner (${decision.reason}).`,
        requiresOwnerApproval: true,
      };
    } catch (err) {
      const modelUnavailableReason = describeModelUnavailableReason(err, { timedOut, secretValues });
      return {
        ...decisionMeta,
        kind: 'defer',
        reason: `Autonomous disposition unavailable (${modelUnavailableReason}); falling back to low autonomy (${decision.reason}).`,
        requiresOwnerApproval: true,
        fallbackAutonomyLevel: 'low',
        modelUnavailableReason,
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  // `unattended-strict` (or `autonomous` without a usable System One port): never stall on a modal — defer cleanly.
  if (effectiveProfile === 'autonomous' && (!options.port || typeof options.port.ask !== 'function')) {
    return {
      ...decisionMeta,
      kind: 'defer',
      reason: `No decision model available for high autonomy; falling back to low autonomy (${decision.reason}).`,
      requiresOwnerApproval: true,
      fallbackAutonomyLevel: 'low',
      modelUnavailableReason: decision.modelUnavailableReason ?? 'unconfigured',
    };
  }
  return {
    ...decisionMeta,
    ...fallbackMeta,
    kind: 'defer',
    reason: decision.reason,
    requiresOwnerApproval: true,
  };
}
