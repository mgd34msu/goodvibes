import type { PreparedConfigMutationReceipt } from '../config/manager.js';
import { withAdmittedToolDecision } from '../gate/admitted-decision.js';
import { buildDenialErrorMessage, toolDecisionOf } from '../permissions/denial.js';
import type { PermissionManager } from '../permissions/manager.js';
import { clearPreToolHookNote } from '../permissions/pre-tool-hook-notes.js';
import type { PermissionCheckResult } from '../permissions/types.js';
import type { ToolExecuteOptions, ToolResult } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import {
  ToolInputProjectionError,
  assertProjectionCurrent,
  assertProjectionSignal,
  projectionFunction,
  projectionProperty,
} from './input-projection.js';
import {
  currentToolExecutions,
  executingContext,
  ordinaryCallRegistries,
  registryPermissionOwners,
  settingsResultReceipts,
  type CurrentToolAutonomySource,
  type CurrentToolExecution,
  type ToolExecutionEffect,
} from './registry-types.js';

/**
 * Called by a tool body that only reads local files (and whose registered
 * definition says the same). The call was verified completely when it was
 * claimed and is verified completely again before its result leaves the
 * registry; the body's own intermediate checkpoints only stop work early, so
 * from here on they check the call's signal and that the call has not been
 * retired, which costs a few property reads instead of a full verification
 * per file. An effect or nested call still gets a complete verification.
 * A definition with any other side effect, or a legacy call, is unchanged.
 */
export function relaxCurrentToolReadFences(args: Record<string, unknown>, options?: ToolExecuteOptions): void {
  if (!assertCurrentToolInvocation(args, options)) return;
  const proof = currentToolExecutions.get(options!);
  if (proof?.readOnlyDefinition) proof.liveOnly = true;
}

export function retainSettingsReceipt(proof: CurrentToolExecution, receipt: PreparedConfigMutationReceipt): void {
  const previous = proof.settingsReceipt;
  proof.settingsReceipt = previous ? Object.freeze({
    ...receipt,
    status: previous.status === 'committed' && receipt.status === 'committed' ? 'committed' : 'partial',
    completedPaths: Object.freeze([...previous.completedPaths, ...receipt.completedPaths]),
  }) : receipt;
}

/** What the recorded write did, in words: the call reads failed, but its settings change may stand. */
function settingsReceiptEffect(receipt: PreparedConfigMutationReceipt): string {
  if (receipt.status === 'committed') return 'The change WAS applied and saved. Do not repeat it. Read the setting to confirm.';
  if (receipt.status === 'partial') {
    return `The settings change was PARTLY applied: ${receipt.completedPaths.length} file(s) were written, then ${receipt.uncertainPath ?? 'a later file'} failed. Read the setting before changing it again.`;
  }
  return `It is UNKNOWN whether the settings change was applied${receipt.uncertainPath ? ` (${receipt.uncertainPath} failed while being written)` : ''}. Read the setting before changing it again.`;
}

export function retiredSettingsResult(
  callId: string,
  receipt: PreparedConfigMutationReceipt,
  signal?: AbortSignal,
): ToolResult {
  const result: ToolResult = {
    callId,
    success: false,
    ...(signal?.aborted ? { cancelled: true } : {}),
    // Lead with the effect: a model that only reads `error` must not retry a change that already landed.
    error: `${settingsReceiptEffect(receipt)} The call itself was stopped afterwards, so no further work ran.`,
    output: JSON.stringify({ ...receipt, effect: settingsReceiptEffect(receipt) }),
  };
  settingsResultReceipts.set(result, receipt);
  return result;
}

/**
 * The options of the admitted tool call executing now, the ones a nested call on its behalf is made with
 * (`runRegisteredTool`); undefined outside a tool's body. Carries no authority of its own: a nested call made with them
 * is admitted by the registry's own gate.
 */
export function currentToolExecuteOptions(): ToolExecuteOptions | undefined {
  return executingContext.getStore()?.options;
}

/** True only for the exact currently executing tool and its owned arguments. */
export function isInvocationAdmitted(toolName: string, args: Record<string, unknown>): boolean {
  const current = executingContext.getStore();
  if (!current || current.proof.name !== toolName || current.proof.args !== args) return false;
  return assertCurrentToolInvocation(args, current.options);
}

/** Effectful tools must not downgrade wrapped/copied options to legacy authority. */
export function assertCurrentToolInvocation(args: Record<string, unknown>, options?: ToolExecuteOptions): boolean {
  return assertInvocation(args, options, false);
}

function assertInvocation(
  args: Record<string, unknown>,
  options: ToolExecuteOptions | undefined,
  complete: boolean,
): boolean {
  const current = executingContext.getStore();
  if (current && (current.options !== options || currentToolExecutions.get(current.options) !== current.proof
    || current.proof.args !== args || !current.proof.active)) {
    throw new ToolInputProjectionError('stale');
  }
  return verifyToolExecution(args, options, complete);
}

/** A code-owned effect cannot relax the captured owner's deterministic restrictions. */
export function assertCurrentToolEffect(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
  effect: ToolExecutionEffect = 'write',
): boolean {
  if (!assertInvocation(args, options, true)) return false;
  const proof = options && currentToolExecutions.get(options);
  if (!proof) return false;
  try {
    proof.assertEffect(effect);
    return true;
  } catch (error) {
    proof.active = false;
    throw error;
  }
}

/** Read only the original admitted source, while its exact write invocation remains live. */
export function currentToolAutonomySource(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
): CurrentToolAutonomySource | undefined {
  if (!assertCurrentToolEffect(args, options, 'write') || !options) return undefined;
  const proof = currentToolExecutions.get(options)!;
  const source = proof.nestedOwner.source;
  const assertCurrent = () => {
    if (currentToolExecutions.get(options) !== proof || !assertCurrentToolEffect(args, options, 'write')) {
      throw new ToolInputProjectionError('stale');
    }
  };
  const result = Object.freeze({ goal: source.goal, criteria: Object.freeze([...source.criteria]), assertCurrent });
  assertCurrent();
  return result;
}

/** Compatibility name for the existing Exec consumer. */
export const assertCurrentExecInvocation = assertCurrentToolInvocation;

/** Additional restriction only; captured jobs still require their own authority and lease. */
export function captureCurrentExecWorkspaceConstraint(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
): (() => void) | undefined {
  if (!assertCurrentExecInvocation(args, options)) return undefined;
  return currentToolExecutions.get(options!)!.assertWorkspace;
}

/** False for legacy/unadmitted calls; a known expired or mismatched proof throws. */
export function assertCurrentToolExecution(args: Record<string, unknown>, options?: ToolExecuteOptions): boolean {
  return verifyToolExecution(args, options, false);
}

/**
 * `complete` forces the full verification even for a read-only body that
 * relaxed its intermediate checkpoints (an effect, a nested call, a commit).
 */
export function verifyToolExecution(
  args: Record<string, unknown>,
  options: ToolExecuteOptions | undefined,
  complete: boolean,
): boolean {
  // Restrictions apply even to ordinary/legacy invocations. They never mint an
  // authenticated admission: absent proof still returns false below.
  const proof = options && currentToolExecutions.get(options);
  if (!complete && proof?.liveOnly && proof.active && !proof.checking && proof.args === args) {
    try { assertProjectionSignal(proof.signal); }
    catch (error) { proof.active = false; throw error; }
    return true;
  }
  try {
    assertProjectionCurrent(
      options === undefined ? undefined : projectionFunction<(args?: Record<string, unknown>) => void>(projectionProperty(options, 'assertCurrent')),
      args,
    );
  } catch (error) {
    if (proof) proof.active = false;
    throw error;
  }
  if (!proof) return false;
  if (!proof.active || proof.checking || proof.args !== args) throw new ToolInputProjectionError('stale');
  proof.checking = true;
  try {
    proof.assertCurrent();
    if (!proof.active) throw new ToolInputProjectionError('stale');
    return true;
  } catch (error) {
    proof.active = false;
    throw error;
  } finally {
    proof.checking = false;
  }
}

/**
 * Why a nested call was refused, in plain words: the owner's own rule by its description ("a rule of yours refuses it
 * (deny every call to Save an artifact in this project)"), their No, or the gate's own reason. Never a decision code.
 */
export function nestedRefusalWords(
  result: Pick<PermissionCheckResult, 'reasonCode' | 'userReason' | 'detail' | 'decision'>,
): string {
  const decision = result.decision;
  if (result.reasonCode === 'user_denied') return `you said no${result.userReason ? ` (${result.userReason.replace(/\.+$/, '')})` : ''}`;
  if (decision?.decidedBy === 'rule' && decision.limit) return `a rule of yours refuses it (${decision.limit})`;
  const words = (decision?.reason ?? result.detail ?? '').trim().replace(/\.+$/, '');
  return words || 'it was not allowed';
}

/**
 * What the permission owner of the registry running the call `options` belongs to would decide for `name` with
 * `args`, without asking or running anything (ToolRegistry.previewDecision): undefined when that registry is not
 * known or has no permission owner.
 */
export function previewRegisteredTool(
  name: string,
  args: Record<string, unknown>,
  options: ToolExecuteOptions | undefined,
): ReturnType<PermissionManager['previewDecision']> | undefined {
  const registry = options ? currentToolExecutions.get(options)?.registry ?? ordinaryCallRegistries.get(options) : undefined;
  return registry?.previewDecision(name, args, options?.signal);
}

/**
 * Runs another registered tool on behalf of the tool now executing, through
 * the registry that is running it: inside an admitted call it is a nested call
 * with its own admission (approval, recording and the tool's own checks). An
 * ordinary call was gated by its caller as itself, never as the tool it runs,
 * so the nested tool is checked by the registry's permission owner first and
 * refused when the registry has none. Undefined when the registry running this
 * call is not known or has no tool of that name.
 */
export async function runRegisteredTool(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
  signalOverride?: AbortSignal,
): Promise<ToolResult | undefined> {
  const proof = options && currentToolExecutions.get(options);
  if (proof) {
    return proof.registry.has(name)
      ? proof.registry.executeNested(
          callId,
          name,
          args,
          options,
          signalOverride ? { signal: signalOverride } : undefined,
        )
      : undefined;
  }
  const registry = options && ordinaryCallRegistries.get(options);
  const definition = registry?.definitionOf(name);
  if (!registry || !definition) return undefined;
  const owner = registryPermissionOwners.get(registry);
  if (!owner) {
    return {
      callId,
      success: false,
      error: `${name} was not run: the call asking for it was not admitted through a permission owner, so ${name} cannot be approved on its behalf. Nothing was done; call ${name} directly.`,
    };
  }
  const signal = options?.signal && signalOverride && options.signal !== signalOverride
    ? AbortSignal.any([options.signal, signalOverride])
    : (signalOverride ?? options?.signal);
  // The owner's Pre:tool hooks see a tool run on another's behalf as they see a model's own call.
  const hooked = await owner.preToolHooks(callId, name, args, signal);
  try {
    if (hooked.refusal !== undefined) return hookRefusal(callId, name, hooked.refusal);
    const verdict = await owner.checkDetailed(name, hooked.args, undefined, {
      definition,
      ...(signal ? { signal } : {}),
      ...(hooked.ask !== undefined ? { ownerAsk: hooked.ask } : {}),
    });
    if (!verdict.approved) {
      clearPreToolHookNote(callId);
      const source = {
        reasonCode: verdict.reasonCode,
        sourceLayer: verdict.sourceLayer,
        userReason: verdict.userReason,
        detail: verdict.detail,
        decision: verdict.decision,
      };
      return {
        callId,
        success: false,
        error: buildDenialErrorMessage(name, source, hooked.args),
        decision: toolDecisionOf({ ...source, approved: false }, name, hooked.args),
      };
    }
    const admitted = toolDecisionOf({
      reasonCode: verdict.reasonCode,
      sourceLayer: verdict.sourceLayer,
      userReason: verdict.userReason,
      detail: verdict.detail,
      decision: verdict.decision,
      approved: true,
    }, name);
    // The owner's own yes to exactly this call, as their card showed it: a one-call grant (gate/admitted-decision.ts).
    const ownersYes = verdict.sourceLayer === 'user_prompt' && verdict.modifiedArgs === undefined;
    const effectiveArgs = verdict.modifiedArgs ?? hooked.args;
    let result: ToolResult;
    try {
      result = await withAdmittedToolDecision(
        admitted,
        () => registry.execute(callId, name, effectiveArgs, signal ? { signal } : undefined),
        ownersYes,
      );
    } catch (err) {
      try {
        await owner.postToolHooks(callId, name, effectiveArgs, {
          success: false,
          error: summarizeError(err),
        });
      } catch {
        // Post/Fail hooks must never mask the tool's own error.
      }
      throw err;
    }
    const postTransform = await owner.postToolHooks(callId, name, effectiveArgs, result);
    if (postTransform.output !== undefined || postTransform.error !== undefined || postTransform.success !== undefined) {
      return {
        ...result,
        ...(postTransform.success !== undefined ? { success: postTransform.success } : {}),
        ...(postTransform.output !== undefined ? { output: postTransform.output } : {}),
        ...(postTransform.error !== undefined ? { error: postTransform.error } : {}),
      };
    }
    return result;
  } finally {
    clearPreToolHookNote(callId);
  }
}

/** The result of a call the owner's Pre:tool hook refused (or that failed): not run, with the hook's reason. */
export function hookRefusal(callId: string, name: string, reason: string): ToolResult {
  return {
    callId,
    success: false,
    error: reason,
    decision: {
      state: 'refused',
      decidedBy: 'rule',
      reason,
      limit: `Pre:tool:${name} hook`,
      next: ['Do something else, or ask the owner to change the hook.'],
    },
  };
}

/** Consume the exact registered local effect. Neither options nor callbacks mint a grant. */
export function commitCurrentToolSettings(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
): PreparedConfigMutationReceipt {
  const proof = options && currentToolExecutions.get(options);
  if (!proof?.commitSettings || !verifyToolExecution(args, options, true)) throw new ToolInputProjectionError('held');
  // Retire before begin: a callback can never reenter this invocation to write.
  proof.active = false;
  const receipt = proof.commitSettings();
  proof.settingsReceipt = receipt;
  return receipt;
}

/** Consume a complete config/credential plan once. Async acquisition stays under its original proof. */
export async function commitCurrentToolSettingsPlan(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
): Promise<PreparedConfigMutationReceipt> {
  const proof = options && currentToolExecutions.get(options);
  if (!proof?.commitSettingsPlan || !verifyToolExecution(args, options, true)) throw new ToolInputProjectionError('held');
  proof.active = false;
  const receipt = await proof.commitSettingsPlan();
  proof.settingsReceipt = receipt;
  return receipt;
}

/**
 * The body is about to send the act its call was decided for (a capability run on the daemon). The call is verified
 * whole here, effect included, so a change underneath a decision (a permission setting changed by someone else while
 * it was pending) still ends the call as it always did. From here on the act is the decided one: what it changes (an
 * import that changes permission settings) is its effect, not a change underneath its decision, and its answer is
 * published even when this call's authority is stale once it returns. Grants nothing: the call must be current.
 */
export function noteCurrentToolEffectSent(args: Record<string, unknown>, options?: ToolExecuteOptions): void {
  if (!assertInvocation(args, options, true)) return;
  const proof = currentToolExecutions.get(options!);
  if (proof) proof.effectSent = true;
}

/** Captured display data is not execution authority and can accompany the committed receipt. */
export function currentToolSettingsPresentation(
  args: Record<string, unknown>,
  options?: ToolExecuteOptions,
): Readonly<{ previous: unknown; current: unknown }> {
  const proof = options && currentToolExecutions.get(options);
  if (!proof?.settingsPresentation || !assertCurrentToolExecution(args, options)) {
    throw new ToolInputProjectionError('held');
  }
  return proof.settingsPresentation;
}

/** The remote dispatch owns the effect after this synchronous one-shot boundary. */
export function claimCurrentToolSettingsDispatch(args: Record<string, unknown>, options?: ToolExecuteOptions): void {
  const proof = options && currentToolExecutions.get(options);
  if (!proof?.settingsPresentation || !assertCurrentToolExecution(args, options)) {
    throw new ToolInputProjectionError('held');
  }
  proof.active = false;
}
