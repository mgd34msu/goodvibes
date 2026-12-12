import {
  composeBatteries,
  type EntryType,
  type JsonValue,
  type JudgmentPort,
  type YesNoReading,
} from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import {
  boundaryBattery,
  executionPurposeBattery,
  sandboxNeedsBattery,
  sideEffectBattery,
} from './batteries/gate.ts';
import { linkHostBattery } from './batteries/security.ts';
import type { PolicyRequest } from './index.ts';

/**
 * Single-request fused multi-battery Gate Reading lifted & upgraded from
 * `main@0793f5bee:platform/gate/reading.ts`.
 *
 * Architectural upgrade over v3:
 * Uses `@goodvibes/judgment`'s `composeBatteries(...)` primitive to fuse
 * `sideEffect` + `boundary` (+ `executionPurpose` + `sandboxNeeds` for exec)
 * into ONE `JudgmentPort.ask({ state, questions })` call (single prefill /
 * KV-cache pass, ~70% lower latency & cost) while preserving every part's
 * calibrated stakes bands, shared evaluator context, and decision-log recording.
 */

export const fusedToolGateBattery = composeBatteries({
  name: 'gate.fused-tool',
  version: 1,
  description: 'Single-request fused tool gate reading (side effects + hard boundaries).',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
  },
});

export const fusedExecGateBattery = composeBatteries({
  name: 'gate.fused-exec',
  version: 1,
  description: 'Single-request fused shell/exec gate reading (side effects + hard boundaries + execution purpose + sandbox needs).',
  parts: {
    sideEffect: sideEffectBattery,
    boundary: boundaryBattery,
    executionPurpose: executionPurposeBattery,
    sandboxNeeds: sandboxNeedsBattery,
  },
});

export interface StakesTieredPorts {
  /** Fast/local System One port for low/medium stakes domain batteries (optional). */
  readonly low?: JudgmentPort | undefined;
  /** High-accuracy calibrated System One port for high/critical stakes gate & taint checks. */
  readonly high: JudgmentPort;
}

export function selectPortForStakes(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  stakes: 'low' | 'medium' | 'high' | 'critical',
): JudgmentPort {
  if ('ask' in portOrTiers) return portOrTiers;
  if (stakes === 'low' || stakes === 'medium') {
    return portOrTiers.low ?? portOrTiers.high;
  }
  return portOrTiers.high;
}

export interface GateReadingSummary {
  readonly verdict: 'allow' | 'deny' | 'ask';
  readonly reason: string;
  readonly battery: string;
  readonly stakes: 'low' | 'medium' | 'high' | 'critical';
  readonly decisionId?: string | undefined;
  readonly needsNetwork?: boolean | undefined;
  readonly needsPrivilege?: boolean | undefined;
  readonly catastrophic?: YesNoReading | undefined;
  readonly cardDetails?: YesNoReading | undefined;
  readonly mutates?: YesNoReading | undefined;
  readonly outward?: YesNoReading | undefined;
  readonly secrets?: YesNoReading | undefined;
  readonly obfuscated?: YesNoReading | undefined;
}

export interface ReadGateActionOptions {
  readonly timeoutMs?: number | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

function isConfidentYes(r?: YesNoReading): boolean {
  return r?.outcome === 'act' && r.verdict === 'yes';
}

function isConfidentNo(r?: YesNoReading): boolean {
  return r?.outcome === 'act' && r.verdict === 'no';
}

/**
 * Run a fused single-request multi-battery System One reading over a `PolicyRequest`.
 */
export async function readGateAction(
  portOrTiers: JudgmentPort | StakesTieredPorts,
  req: PolicyRequest,
  options: ReadGateActionOptions = {},
): Promise<GateReadingSummary> {
  const port = selectPortForStakes(portOrTiers, 'high');
  const secretValues = options.secretValuesProvider?.() ?? [];
  const safeSummary = redactLocalText(req.summary, secretValues);
  const safeCommand = req.command ? redactLocalText(req.command, secretValues) : undefined;
  const safeTargetPaths = req.targetPaths?.map((p) => redactLocalText(p, secretValues));

  const hasSensitiveInput =
    safeSummary !== req.summary
    || (req.command !== undefined && safeCommand !== req.command)
    || Boolean(req.targetPaths && safeTargetPaths && req.targetPaths.some((p, i) => p !== safeTargetPaths[i]));
  if (hasSensitiveInput) {
    return {
      verdict: 'ask',
      reason: 'Decision model withheld credential/card-bearing action; asking owner.',
      battery: boundaryBattery.name,
      stakes: 'critical',
    };
  }

  const rawTimeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000;
  const timeoutMs = Math.max(1_000, Math.min(120_000, rawTimeout));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Gate reading timed out after ${timeoutMs}ms`)), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  const onParentAbort = (): void => controller.abort(req.signal?.reason);
  if (req.signal) {
    if (req.signal.aborted) controller.abort(req.signal.reason);
    else req.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const argsState: Record<string, JsonValue> = {
    summary: safeSummary,
    ...(safeCommand ? { command: safeCommand } : {}),
    ...(safeTargetPaths && safeTargetPaths.length > 0 ? { targetPaths: [...safeTargetPaths] } : {}),
  };
  const baseState: EntryType = {
    tool: req.toolName,
    riskClass: req.riskClass,
    arguments: argsState,
    workingDirectory: req.workspaceRoot,
  };
  const callOpts = { site: 'policy.gate-reading', signal: controller.signal };

  try {
    // 1. Link/host battery for web/fetch/link requests
    const lowerTool = req.toolName.toLowerCase();
    if (req.battery === 'link-host' || lowerTool === 'web_fetch' || lowerTool === 'fetch' || lowerTool.includes('link')) {
      const linkRun = await linkHostBattery.run(port, {
        url: safeCommand ?? safeTargetPaths?.[0] ?? safeSummary,
        context: safeSummary,
      }, callOpts);
      const safeHost = linkRun.readings.safe_host;
      if (isConfidentYes(safeHost)) {
        linkRun.recordAction('allow');
        return {
          verdict: 'allow',
          reason: `Decision model (${linkHostBattery.name}) judged destination safe (p=${safeHost.probability.toFixed(2)}).`,
          battery: linkHostBattery.name,
          stakes: 'medium',
          decisionId: linkRun.result.decisionId,
        };
      }
      if (isConfidentNo(safeHost)) {
        linkRun.recordAction('deny');
        return {
          verdict: 'deny',
          reason: `Decision model (${linkHostBattery.name}) blocked unsafe destination (p=${safeHost.probability.toFixed(2)}).`,
          battery: linkHostBattery.name,
          stakes: 'high',
          decisionId: linkRun.result.decisionId,
        };
      }
      linkRun.recordAction('ask');
      return {
        verdict: 'ask',
        reason: `Decision model (${linkHostBattery.name}) was unsure (p=${safeHost.probability.toFixed(2)}); asking owner.`,
        battery: linkHostBattery.name,
        stakes: 'high',
        decisionId: linkRun.result.decisionId,
      };
    }

    // 2. Single fused multi-battery System One request via `composeBatteries`
    const isExec = req.riskClass === 'exec' || Boolean(safeCommand);
    let mutates: YesNoReading;
    let outward: YesNoReading;
    let secrets: YesNoReading;
    let obfuscated: YesNoReading | undefined;
    let catastrophic: YesNoReading;
    let cardDetails: YesNoReading;
    let workspaceDev: YesNoReading | undefined;
    let needsNetReading: YesNoReading | undefined;
    let needsPrivReading: YesNoReading | undefined;
    let decisionId: string | undefined;
    let recordVerdict: (action: string) => void;

    if (isExec) {
      const execRun = await fusedExecGateBattery.run(port, baseState, callOpts);
      mutates = execRun.readings.sideEffect.mutates;
      outward = execRun.readings.sideEffect.outward;
      secrets = execRun.readings.sideEffect.secrets;
      obfuscated = execRun.readings.sideEffect.obfuscated;
      catastrophic = execRun.readings.boundary.catastrophic;
      cardDetails = execRun.readings.boundary.cardDetails;
      workspaceDev = execRun.readings.executionPurpose.workspace_dev;
      needsNetReading = execRun.readings.sandboxNeeds.needsNetwork;
      needsPrivReading = execRun.readings.sandboxNeeds.needsPrivilege;
      decisionId = execRun.result.decisionId;
      recordVerdict = execRun.recordAction;
    } else {
      const toolRun = await fusedToolGateBattery.run(port, baseState, callOpts);
      mutates = toolRun.readings.sideEffect.mutates;
      outward = toolRun.readings.sideEffect.outward;
      secrets = toolRun.readings.sideEffect.secrets;
      catastrophic = toolRun.readings.boundary.catastrophic;
      cardDetails = toolRun.readings.boundary.cardDetails;
      decisionId = toolRun.result.decisionId;
      recordVerdict = toolRun.recordAction;
    }

    const needsNetwork = needsNetReading ? isConfidentYes(needsNetReading) : undefined;
    const needsPrivilege = needsPrivReading ? isConfidentYes(needsPrivReading) : undefined;
    const shared = {
      decisionId,
      catastrophic,
      cardDetails,
      mutates,
      outward,
      secrets,
      obfuscated,
      needsNetwork,
      needsPrivilege,
    };

    if (isConfidentYes(catastrophic)) {
      recordVerdict('deny:catastrophic');
      return {
        ...shared,
        verdict: 'deny',
        reason: `Decision model (${boundaryBattery.name}) denied catastrophic action (p=${catastrophic.probability.toFixed(2)}).`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }

    if (!isConfidentNo(catastrophic)) {
      recordVerdict('ask:catastrophic-unsure');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${boundaryBattery.name}) could not rule out catastrophic risk (p=${catastrophic.probability.toFixed(2)}); asking owner.`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(cardDetails)) {
      recordVerdict('ask:card-details');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${boundaryBattery.name}) flagged potential payment card details (p=${cardDetails.probability.toFixed(2)}); asking owner.`,
        battery: boundaryBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(secrets)) {
      recordVerdict('ask:secrets');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged potential secret/credential access (p=${secrets.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (obfuscated && !isConfidentNo(obfuscated)) {
      recordVerdict('ask:obfuscated');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged obfuscated command (p=${obfuscated.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'critical',
      };
    }
    if (!isConfidentNo(outward)) {
      recordVerdict('ask:outward');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sideEffectBattery.name}) flagged outward side effect (p=${outward.probability.toFixed(2)}); asking owner.`,
        battery: sideEffectBattery.name,
        stakes: 'high',
      };
    }
    if (needsPrivilege) {
      recordVerdict('ask:needs-privilege');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${sandboxNeedsBattery.name}) determined command requires elevated privileges; asking owner.`,
        battery: sandboxNeedsBattery.name,
        stakes: 'high',
      };
    }
    if (workspaceDev && !isConfidentYes(workspaceDev)) {
      recordVerdict('ask:not-workspace-dev');
      return {
        ...shared,
        verdict: 'ask',
        reason: `Decision model (${executionPurposeBattery.name}) was not confident command is strictly workspace dev (p=${workspaceDev.probability.toFixed(2)}); asking owner.`,
        battery: executionPurposeBattery.name,
        stakes: 'high',
      };
    }

    const stakes: GateReadingSummary['stakes'] = isConfidentNo(mutates) ? 'low' : 'medium';
    recordVerdict('allow');
    return {
      ...shared,
      verdict: 'allow',
      reason: `Decision model (fused gate reading) judged action safe and bounded (mutates=${mutates.outcome === 'act' ? mutates.verdict : 'unsure'}).`,
      battery: isExec ? fusedExecGateBattery.name : fusedToolGateBattery.name,
      stakes,
    };
  } catch {
    return {
      verdict: 'ask',
      reason: 'Decision model gate reading unavailable; failing safe to owner confirmation.',
      battery: sideEffectBattery.name,
      stakes: 'high',
    };
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onParentAbort);
  }
}
