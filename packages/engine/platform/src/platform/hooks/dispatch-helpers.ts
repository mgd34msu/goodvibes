/**
 * Typed live-dispatch helpers for Pre:input:*, Pre:shell:*, Pre:branch:*,
 * and Pre:compact:manual hook contracts so TUI, Agent, and Daemon surfaces
 * enforce identical decision, mutation, and fail-closed/fail-open semantics.
 */

import type { CompactionConfig } from '../core/compaction-types.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { HookDispatcher } from './dispatcher.js';
import type { HookResult } from './types.js';

export type HookDispatcherFire = Pick<HookDispatcher, 'fire'>;

export interface PreInputHookOutcome {
  readonly allowed: boolean;
  readonly text: string;
  readonly additionalContext?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * Dispatch `Pre:input:submit` before sending user text into a turn.
 * Fail-open per contract (`hooks/contracts.ts`); `decision: 'deny'` blocks submission,
 * `updatedInput.text` rewrites the prompt, and `additionalContext` appends context.
 */
export async function firePreInputHook(
  dispatcher: HookDispatcherFire | null | undefined,
  sessionId: string,
  input: {
    readonly text: string;
    readonly surface: 'tui' | 'agent' | 'daemon';
    readonly delivery?: 'steer' | 'follow-up' | 'turn' | undefined;
    readonly spokenOutput?: boolean | undefined;
  },
): Promise<PreInputHookOutcome> {
  if (!dispatcher) return { allowed: true, text: input.text };
  let result: HookResult;
  try {
    result = await dispatcher.fire({
      path: 'Pre:input:submit',
      phase: 'Pre',
      category: 'input',
      specific: 'submit',
      sessionId,
      timestamp: Date.now(),
      payload: {
        text: input.text,
        surface: input.surface,
        ...(input.delivery ? { delivery: input.delivery } : {}),
        ...(input.spokenOutput ? { spokenOutput: true } : {}),
      },
    });
  } catch (err) {
    logger.warn('Pre:input:submit hook error; failing open per contract', { error: summarizeError(err) });
    return { allowed: true, text: input.text };
  }
  if (result.decision === 'deny') {
    return {
      allowed: false,
      text: input.text,
      reason: result.reason ?? 'Input blocked by Pre:input:submit hook.',
    };
  }
  const rewritten = result.updatedInput && typeof result.updatedInput['text'] === 'string'
    ? result.updatedInput['text']
    : input.text;
  return {
    allowed: true,
    text: rewritten,
    ...(result.additionalContext ? { additionalContext: result.additionalContext } : {}),
  };
}

export interface PreShellHookOutcome {
  readonly allowed: boolean;
  readonly command: string;
  readonly reason?: string | undefined;
}

/**
 * Dispatch `Pre:shell:run` before executing interactive `!` / `!!` shell passthrough.
 * Strictly **fail-closed** per contract (`hooks/contracts.ts`): any deny OR hook failure
 * refuses command execution. `updatedInput.command` rewrites the shell command.
 */
export async function firePreShellHook(
  dispatcher: HookDispatcherFire | null | undefined,
  sessionId: string,
  input: {
    readonly command: string;
    readonly includeContext: boolean;
    readonly workingDir: string;
  },
): Promise<PreShellHookOutcome> {
  if (!dispatcher) return { allowed: true, command: input.command };
  let result: HookResult;
  try {
    result = await dispatcher.fire({
      path: 'Pre:shell:run',
      phase: 'Pre',
      category: 'shell',
      specific: 'run',
      sessionId,
      timestamp: Date.now(),
      effects: ['execute'],
      payload: {
        command: input.command,
        includeContext: input.includeContext,
        workingDir: input.workingDir,
        effects: ['execute'],
      },
    });
  } catch (err) {
    const reason = `Pre:shell:run hook failed (${summarizeError(err)}), so shell execution was refused (fail-closed).`;
    logger.warn(reason);
    return { allowed: false, command: input.command, reason };
  }
  if (result.decision === 'deny' || !result.ok) {
    return {
      allowed: false,
      command: input.command,
      reason: result.reason ?? result.error ?? 'Shell command blocked by Pre:shell:run hook.',
    };
  }
  const rewritten = result.updatedInput && typeof result.updatedInput['command'] === 'string'
    ? result.updatedInput['command']
    : input.command;
  return { allowed: true, command: rewritten };
}

export interface PreBranchHookOutcome {
  readonly allowed: boolean;
  readonly summarizeAbandoned: boolean;
  readonly customSummary?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * Dispatch `Pre:branch:navigate` before moving the active leaf in the session DAG.
 * Fail-open per contract; supports `decision: 'deny'` and `updatedInput: { summarizeAbandoned?, customSummary? }`.
 */
export async function firePreBranchHook(
  dispatcher: HookDispatcherFire | null | undefined,
  sessionId: string,
  input: {
    readonly targetNodeId: string;
    readonly currentLeafId: string | null;
    readonly summarizeAbandoned: boolean;
  },
): Promise<PreBranchHookOutcome> {
  if (!dispatcher) {
    return { allowed: true, summarizeAbandoned: input.summarizeAbandoned };
  }
  let result: HookResult;
  try {
    result = await dispatcher.fire({
      path: 'Pre:branch:navigate',
      phase: 'Pre',
      category: 'branch',
      specific: 'navigate',
      sessionId,
      timestamp: Date.now(),
      payload: {
        targetNodeId: input.targetNodeId,
        currentLeafId: input.currentLeafId,
        summarizeAbandoned: input.summarizeAbandoned,
      },
    });
  } catch (err) {
    logger.warn('Pre:branch:navigate hook error; failing open per contract', { error: summarizeError(err) });
    return { allowed: true, summarizeAbandoned: input.summarizeAbandoned };
  }
  if (result.decision === 'deny') {
    return {
      allowed: false,
      summarizeAbandoned: input.summarizeAbandoned,
      reason: result.reason ?? 'Branch navigation blocked by Pre:branch:navigate hook.',
    };
  }
  const summarizeAbandoned = result.updatedInput && typeof result.updatedInput['summarizeAbandoned'] === 'boolean'
    ? result.updatedInput['summarizeAbandoned']
    : input.summarizeAbandoned;
  const customSummary = result.updatedInput && typeof result.updatedInput['customSummary'] === 'string'
    ? result.updatedInput['customSummary']
    : undefined;
  return {
    allowed: true,
    summarizeAbandoned,
    ...(customSummary !== undefined ? { customSummary } : {}),
  };
}

export interface PreCompactManualHookOutcome {
  readonly allowed: boolean;
  readonly customInstructions?: string | undefined;
  readonly budgetOverrides?: Partial<CompactionConfig> | undefined;
  readonly summaryOverride?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * Dispatch `Pre:compact:manual` before running manual `/compact [instructions]`.
 * Fail-open per contract; supports `decision: 'deny'` and `updatedInput: { customInstructions?, budgetOverrides?, summary? }`.
 */
export async function firePreCompactManualHook(
  dispatcher: HookDispatcherFire | null | undefined,
  sessionId: string,
  input: {
    readonly messageCount: number;
    readonly estimatedTokens: number;
    readonly contextWindow: number;
    readonly userInstructions?: string | undefined;
  },
): Promise<PreCompactManualHookOutcome> {
  if (!dispatcher) {
    return {
      allowed: true,
      ...(input.userInstructions ? { customInstructions: input.userInstructions } : {}),
    };
  }
  let result: HookResult;
  try {
    result = await dispatcher.fire({
      path: 'Pre:compact:manual',
      phase: 'Pre',
      category: 'compact',
      specific: 'manual',
      sessionId,
      timestamp: Date.now(),
      payload: {
        trigger: 'manual',
        messageCount: input.messageCount,
        estimatedTokens: input.estimatedTokens,
        contextWindow: input.contextWindow,
        ...(input.userInstructions ? { customInstructions: input.userInstructions } : {}),
      },
    });
  } catch (err) {
    logger.warn('Pre:compact:manual hook error; failing open per contract', { error: summarizeError(err) });
    return {
      allowed: true,
      ...(input.userInstructions ? { customInstructions: input.userInstructions } : {}),
    };
  }
  if (result.decision === 'deny') {
    return {
      allowed: false,
      reason: result.reason ?? 'Compaction blocked by Pre:compact:manual hook.',
    };
  }
  const hookInstructions = result.updatedInput && typeof result.updatedInput['customInstructions'] === 'string'
    ? result.updatedInput['customInstructions']
    : undefined;
  const combinedInstructions = [input.userInstructions, hookInstructions]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join('\n\n') || undefined;
  const summaryOverride = result.updatedInput && typeof result.updatedInput['summary'] === 'string'
    ? result.updatedInput['summary']
    : undefined;
  const budgetOverrides = result.updatedInput && result.updatedInput['budgetOverrides'] && typeof result.updatedInput['budgetOverrides'] === 'object'
    ? result.updatedInput['budgetOverrides'] as Partial<CompactionConfig>
    : undefined;
  return {
    allowed: true,
    ...(combinedInstructions !== undefined ? { customInstructions: combinedInstructions } : {}),
    ...(budgetOverrides !== undefined ? { budgetOverrides } : {}),
    ...(summaryOverride !== undefined ? { summaryOverride } : {}),
  };
}
