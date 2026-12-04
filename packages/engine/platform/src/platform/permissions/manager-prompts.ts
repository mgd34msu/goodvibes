import { classifyCall, ownerOnlyReason, type CallRuleFact, type OwnerOnlyKind } from '../gate/classify.js';
import { captureOwnedJson } from '../gate/judgment-input.js';
import type { HookDispatcher } from '../hooks/index.js';
import { applyPostToolHookResult } from '../hooks/dispatch-helpers.js';
import { bindTurnHookDispatcher, type TurnHookOwner } from '../hooks/turn-ownership.js';
import type { HookCategory, HookEventPath, HookPhase } from '../hooks/types.js';
import { getProcessUntrustedContentLedger } from '../security/untrusted-content.js';
import type { ToolDecision } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { analyzePermissionRequest } from './analysis.js';
import { buildRememberOptions } from './approval-rules.js';
import { MODEL_CHOICE_REASON, MODEL_PRICE_CHANGE_MODE } from './ask-presentation.js';
import { assertPermissionActive, awaitPermission } from './cancellation.js';
import { describeHookChange } from './hook-change-prompt.js';
import { assertSelectedModeCurrent, getMode } from './manager-config.js';
import { buildCallFacts, directoryHere, getCategory, ownerDeniesTool } from './manager-facts.js';
import { neverRunMatch, neverRunResult, rememberedRulesHere, rememberReply, ruleFactOf } from './manager-rules.js';
import { queuedForOwner } from './manager-safety.js';
import { sessionOfCheck, TOOL_CONFIG_KEYS, type ManagerDependencies, type ManagerSharedState } from './manager-types.js';
import type { PermissionExecutionOptions } from './prompt.js';
import type { PermissionCategory, PermissionCheckResult } from './types.js';

const MAX_NESTED_PRE_TOOL_NOTES = 512;
const nestedPreToolNotes = new Map<string, string>();

function rememberNestedPreToolNote(callId: string, note: string): void {
  if (nestedPreToolNotes.has(callId)) nestedPreToolNotes.delete(callId);
  nestedPreToolNotes.set(callId, note);
  while (nestedPreToolNotes.size > MAX_NESTED_PRE_TOOL_NOTES) {
    const oldest = nestedPreToolNotes.keys().next().value;
    if (oldest === undefined) break;
    nestedPreToolNotes.delete(oldest);
  }
}

/** Drop any stored Pre:tool additionalContext note when a nested call is denied, aborted, or exits early. */
export function clearPreToolHookNote(callId: string): void {
  nestedPreToolNotes.delete(callId);
}

async function decideHookChange(
  deps: ManagerDependencies,
  state: ManagerSharedState,
  request: import('../tools/state/index.js').HookChangeRequest,
  signal: AbortSignal | undefined,
  hookOwner?: TurnHookOwner,
): Promise<{ approved: boolean; reason?: string }> {
  const hook = request.hook;
  const mode = getMode(deps.configReader, state);
  const { args, analysis } = describeHookChange(request);
  // A command hook runs its command on every event it matches: the owner's never-run rules apply to it in every mode.
  if (request.action === 'add' || request.action === 'enable') {
    const command = hook.type === 'command' && typeof (hook as { readonly command?: unknown }).command === 'string' ? (hook as { readonly command: string }).command : undefined;
    const neverRun = command === undefined ? undefined
      : await neverRunMatch(deps, { commands: [{ text: command }], argv: [], code: [], pieces: [] }, directoryHere(deps.configReader) ?? undefined, signal);
    if (neverRun) return { approved: false, reason: neverRunResult(neverRun, analysis).detail ?? `the never-run rule "${neverRun.rule}" refuses this hook` };
  }
  const configured = (deps.configReader.getAutonomousSnapshot?.() ?? deps.configReader.getSnapshot()).permissions?.tools;
  const underlying = hook.type === 'command' || hook.type === 'ts' ? 'exec' : hook.type === 'http' ? 'fetch' : 'agent';
  const ownerOnly: OwnerOnlyKind = 'grant-access';
  // The setting that denies the tool the hook would use denies the hook too; otherwise the one rule lookup.
  const rule: CallRuleFact | undefined = mode === 'yolo' || mode === 'plan' ? undefined
    : ownerDeniesTool(underlying, 'write', configured)
      ? {
        effect: 'deny',
        source: 'tool-setting',
        description: `the setting ${configured?.write === 'deny' ? 'permissions.tools.write' : `permissions.tools.${TOOL_CONFIG_KEYS[underlying] ?? 'delegate'}`} = deny, which this ${hook.type} hook would use`,
      }
      : await ruleFactOf(deps, state, {
        toolName: 'state',
        args,
        category: 'write',
        mode,
        tools: undefined,
        ownerOnly,
        subjects: undefined,
        policyEnabled: deps.featureFlags?.isEnabled('permissions-policy-engine') === true,
        options: { signal },
      });
  assertPermissionActive(signal);
  if (rule?.effect === 'deny') return { approved: false, reason: `refused by ${rule.description}` };
  // As released: the change is classified as a call of its own (a grant of access), and no decision model reads it: Ask me
  // and Jev decides put it to the owner on its own card, Just vibes holds it for the end of the run, YOLO runs it, plan
  // refuses it.
  const decided = classifyCall(mode, buildCallFacts(deps, {
    toolName: 'the hook change',
    args,
    category: 'write',
    mode,
    surface: deps.gate.surfaceOf?.(),
    definition: undefined,
    ownerOnly,
    directory: directoryHere(deps.configReader),
    rule,
    untrustedRead: (deps.gate.ledger ?? getProcessUntrustedContentLedger()).hasIngestedThisTurn(),
  }));
  const refusal = (decision: ToolDecision): string => [decision.reason, ...(decision.next ?? []).slice(0, 1)].join('; ');
  if (decided.kind === 'fact') return decided.allow ? { approved: true } : { approved: false, reason: refusal(decided.decision) };
  // The owner-only kind it is put to them as: grant-access, or a channel's request, or their own "always ask me" rule.
  const item: OwnerOnlyKind = decided.kind === 'owner-only' ? decided.item : ownerOnly;
  // A just-vibes run does not stop for it: it is held for the owner at the end of the run.
  if (mode === 'just-vibes') {
    const held = queuedForOwner(deps, state, { toolName: 'state', args }, analysis, `held for you: ${ownerOnlyReason(item)}`, item);
    return { approved: false, reason: held.result.decision ? refusal(held.result.decision) : (held.result.detail ?? 'held for the owner') };
  }
  const callId = crypto.randomUUID();
  let reply: Awaited<ReturnType<ManagerDependencies['requestPermission']>>;
  try {
    reply = await awaitPermission(() => deps.requestPermission({
      callId,
      tool: 'state',
      args,
      category: 'write',
      analysis: { ...analysis, reasons: [...analysis.reasons, `Only you decide this: ${ownerOnlyReason(item)}.`] },
      workingDirectory: directoryHere(deps.configReader) ?? undefined,
      // A channel's request is approved one call at a time: no remembered answer can stand in for the owner there.
      rememberOptions: item === 'channel-request' ? [] : buildRememberOptions('state', args, rememberedRulesHere(deps)),
      ownerOnly: item,
    }, { signal }), signal);
  } catch (error) {
    void firePermissionHook(deps, 'Fail:permission:request', 'Fail', 'permission', 'request', {
      callId,
      toolName: 'state',
      category: 'write',
      error: summarizeError(error),
    }, hookOwner);
    throw error;
  }
  assertPermissionActive(signal);
  // The change itself cannot be edited on the card: an answer that edited it remembers nothing.
  const modified = reply.modifiedArgs === undefined ? undefined : captureOwnedJson(reply.modifiedArgs) as Record<string, unknown>;
  const notSaved = item === 'channel-request' ? undefined : await rememberReply(deps, state, 'state', args, reply, modified, item);
  assertPermissionActive(signal);
  if (reply.approved) return { approved: true };
  return { approved: false, reason: reply.reason ?? `the ${hook.type} hook change was not approved${notSaved ? `. ${notSaved}` : ''}` };
}

/**
 * Decides a model-requested hook change. A hook runs on events for as long as it is registered and an
 * http hook sends each event's tool arguments and results to its URL, so a change is the owner's grant
 * of access (owner-only `grant-access`), classified like any call: plan mode refuses it (it is a
 * write), yolo allows it, a surface that cannot direct changes cannot direct this one, a deny (a
 * setting that denies the tool the hook would use, or a remembered deny) refuses it, and otherwise the
 * owner is asked. The owner is asked once: an answer they chose to remember is their answer to this kind, so the
 * same change is not asked again for as long as they chose (this exact change for the session, or a rule).
 * just-vibes holds it for them at the end of the run.
 */
export async function checkHookChange(
  deps: ManagerDependencies,
  state: ManagerSharedState,
  request: import('../tools/state/index.js').HookChangeRequest,
  options?: PermissionExecutionOptions,
): Promise<{ approved: boolean; reason?: string }> {
  assertSelectedModeCurrent(deps.configReader, state);
  assertPermissionActive(options?.signal);
  // A session answer belongs to the hosted session that gave it, as for every gated call.
  return sessionOfCheck.run(options?.hookOwner?.sessionId, () => decideHookChange(deps, state, request, options?.signal, options?.hookOwner));
}

/**
 * Puts a delegation to the owner when nothing they said settles it and the
 * decision model could not read it (agents/delegation-authority.ts): which
 * agents, how many, to do what, yes or no. yolo and just-vibes run without
 * asking, so they start it; plan mode starts nothing; ask-me and jev-decides
 * ask, in the ordinary approval prompt. Nothing is offered to remember here:
 * the agent tool keeps the answer for the rest of the conversation.
 */
export async function askDelegation(
  deps: Pick<ManagerDependencies, 'configReader' | 'requestPermission'> & Partial<Pick<ManagerDependencies, 'hookDispatcher'>>,
  state: Pick<ManagerSharedState, 'answeredDelegations' | 'assumeAnswering'>,
  question: { readonly tasks: readonly string[]; readonly reason: string },
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<{ approved: boolean; asked: boolean; reason?: string }> {
  assertSelectedModeCurrent(deps.configReader, state);
  const signal = options?.signal;
  assertPermissionActive(signal);
  const mode = getMode(deps.configReader, state);
  if (mode === 'yolo' || mode === 'just-vibes') return { approved: true, asked: false };
  if (mode === 'plan') return { approved: false, asked: false, reason: 'plan mode is on, and agents are not started while planning' };
  // The gate put this very call to the owner a moment ago: their answer is the answer.
  const key = JSON.stringify(question.tasks);
  const answered = state.answeredDelegations.get(key);
  if (answered !== undefined) {
    state.answeredDelegations.delete(key);
    return { ...answered, asked: true };
  }
  const args: Record<string, unknown> = question.tasks.length === 1
    ? { mode: 'spawn', task: question.tasks[0] } : { mode: 'batch-spawn', tasks: question.tasks.map((task) => ({ task })) };
  const category = getCategory('agent', args);
  const analysis = analyzePermissionRequest('agent', args, category);
  const callId = crypto.randomUUID();
  let reply: Awaited<ReturnType<ManagerDependencies['requestPermission']>>;
  try {
    reply = await awaitPermission(() => deps.requestPermission({
      callId,
      tool: 'agent',
      args,
      category,
      analysis: { ...analysis, reasons: [...analysis.reasons, question.reason] },
      workingDirectory: directoryHere(deps.configReader) ?? undefined,
      rememberOptions: [],
    }, { signal }), signal);
  } catch (error) {
    if (deps.hookDispatcher) {
      void firePermissionHook({ hookDispatcher: deps.hookDispatcher }, 'Fail:permission:request', 'Fail', 'permission', 'request', {
        callId,
        toolName: 'agent',
        category,
        error: summarizeError(error),
      });
    }
    throw error;
  }
  assertPermissionActive(signal);
  return reply.approved ? { approved: true, asked: true } : { approved: false, asked: true, ...(reply.reason ? { reason: reply.reason } : {}) };
}

/**
 * Puts a model whose price moved away from free since it was chosen to the
 * owner before the first send to it (providers/model-price-changes.ts), in
 * the ordinary approval prompt, when their mode has them decide (Ask me, Plan,
 * and Jev decides without a working decision model; core/orchestrator.ts
 * decidePriceChange routes the other modes). With no one to answer (a headless
 * run that answers no prompts) it is refused, as every such ask is. Nothing
 * is offered to remember: the provider registry keeps a yes for this change.
 */
export async function askModelPriceChange(
  deps: Pick<ManagerDependencies, 'configReader' | 'requestPermission'> & Partial<Pick<ManagerDependencies, 'hookDispatcher'>>,
  question: { readonly registryKey: string; readonly name: string; readonly provider: string; readonly price?: string | undefined },
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<'keep' | 'refuse' | 'choose-model'> {
  const signal = options?.signal;
  assertPermissionActive(signal);
  const args: Record<string, unknown> = {
    mode: MODEL_PRICE_CHANGE_MODE,
    registryKey: question.registryKey,
    model: question.name,
    provider: question.provider,
    ...(question.price ? { price: question.price } : {}),
  };
  const callId = crypto.randomUUID();
  let reply: Awaited<ReturnType<ManagerDependencies['requestPermission']>>;
  try {
    reply = await awaitPermission(() => deps.requestPermission({
      callId,
      tool: 'model',
      args,
      category: 'execute',
      analysis: {
        classification: 'model-price-change',
        riskLevel: 'high',
        summary: `${question.name} is no longer free`,
        reasons: ['The model catalog no longer lists this model as free, so sending to it is charged.'],
      },
      workingDirectory: directoryHere(deps.configReader) ?? undefined,
      rememberOptions: [],
    }, { signal }), signal);
  } catch (error) {
    if (deps.hookDispatcher) {
      void firePermissionHook({ hookDispatcher: deps.hookDispatcher }, 'Fail:permission:request', 'Fail', 'permission', 'request', {
        callId,
        toolName: 'model',
        category: 'execute',
        error: summarizeError(error),
      });
    }
    throw error;
  }
  assertPermissionActive(signal);
  if (reply.approved) return 'keep';
  return reply.reason === MODEL_CHOICE_REASON ? 'choose-model' : 'refuse';
}

/**
 * Puts enabling a Google API on the owner's Cloud project to them, in the
 * ordinary approval prompt on its normal default, when their mode has them
 * decide (google/connection-repair.ts decideGoogleApiEnable routes the other
 * modes). A request of theirs was refused because the API is off; a yes runs
 * `gcloud services enable` as the signed-in gcloud account and the request
 * is sent again. With no one to answer it is refused, as every such ask is.
 */
export async function askEnableGoogleApis(
  deps: Pick<ManagerDependencies, 'configReader' | 'requestPermission'> & Partial<Pick<ManagerDependencies, 'hookDispatcher'>>,
  question: { readonly services: readonly string[]; readonly project: string; readonly account: string },
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<boolean> {
  const signal = options?.signal;
  assertPermissionActive(signal);
  const command = `gcloud services enable ${question.services.join(' ')} --project=${question.project}`;
  const args: Record<string, unknown> = { mode: 'enable-apis', command, services: [...question.services], project: question.project, account: question.account };
  const callId = crypto.randomUUID();
  let reply: Awaited<ReturnType<ManagerDependencies['requestPermission']>>;
  try {
    reply = await awaitPermission(() => deps.requestPermission({
      callId,
      tool: 'google',
      args,
      category: 'execute',
      analysis: {
        classification: 'google-enable-apis',
        riskLevel: 'medium',
        summary: `Turn on ${question.services.join(' and ')} on Google Cloud project ${question.project}`,
        reasons: [`A Google request was refused because the API is off on the project. GoodVibes runs ${command} as ${question.account}, then sends the request again.`],
      },
      workingDirectory: directoryHere(deps.configReader) ?? undefined,
      rememberOptions: [],
    }, { signal }), signal);
  } catch (error) {
    if (deps.hookDispatcher) {
      void firePermissionHook({ hookDispatcher: deps.hookDispatcher }, 'Fail:permission:request', 'Fail', 'permission', 'request', {
        callId,
        toolName: 'google',
        category: 'execute',
        error: summarizeError(error),
      });
    }
    throw error;
  }
  assertPermissionActive(signal);
  return reply.approved;
}

/**
 * The owner's `Pre:tool:<tool>` hooks on a call one tool makes inside
 * another (the registry's nested and ordinary on-behalf calls): the same
 * point a model's own call fires, in every permission mode. A deny or a
 * failing hook refuses the call; an ask is handed to the gate (`ownerAsk`)
 * so the owner decides; a rewrite is what is admitted and run. Nothing is
 * fired when no hook dispatcher is wired.
 */
export async function preToolHooks(
  deps: Pick<ManagerDependencies, 'hookDispatcher'>,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  readonly args: Record<string, unknown>;
  readonly refusal?: string;
  readonly ask?: string;
  readonly additionalContext?: string | undefined;
}> {
  nestedPreToolNotes.delete(callId);
  const dispatcher = deps.hookDispatcher;
  if (!dispatcher) return { args };
  let result: Awaited<ReturnType<HookDispatcher['fire']>>;
  // The call's effect as the gate classes it, so a hook bound to an effect fires for nested calls too.
  const effects = [getCategory(toolName, args)];
  try {
    result = await dispatcher.fire({
      path: `Pre:tool:${toolName}`, phase: 'Pre', category: 'tool', specific: toolName,
      sessionId: sessionOfCheck.getStore() ?? 'nested', timestamp: Date.now(), effects,
      payload: { callId, tool: toolName, args, nested: true, effects },
    });
  } catch (error) {
    assertPermissionActive(signal);
    return { args, refusal: `Tool '${toolName}' was not run because its Pre hook failed (${summarizeError(error)}). Fix or remove the hook, then retry.` };
  }
  assertPermissionActive(signal);
  if (result.decision === 'deny' || !result.ok) {
    return { args, refusal: result.reason ?? result.error ?? `Tool '${toolName}' was refused by its Pre hook.` };
  }
  const next = result.updatedInput ? captureOwnedJson(result.updatedInput) as Record<string, unknown> : args;
  const additionalContext = typeof result.additionalContext === 'string' && result.additionalContext.length > 0
    ? result.additionalContext
    : undefined;
  if (additionalContext !== undefined) {
    rememberNestedPreToolNote(callId, additionalContext);
  }
  return {
    args: next,
    ...(result.decision === 'ask' ? { ask: `Your Pre:tool:${toolName} hook asks you about this call${result.reason ? `: ${result.reason}` : '.'}` } : {}),
    ...(additionalContext !== undefined ? { additionalContext } : {}),
  };
}

/**
 * Run Post:tool:<name> or Fail:tool:<name> hooks after a nested tool call settles.
 * Mirrors top-level tool hook coverage so nested calls (e.g. from codemode) never
 * bypass Post/Fail hook observability, opt-in output transforms, or taint tracking.
 */
export async function postToolHooks(
  deps: Pick<ManagerDependencies, 'hookDispatcher'>,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: { readonly success: boolean; readonly output?: string | undefined; readonly error?: string | undefined },
): Promise<{
  readonly success?: boolean | undefined;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
}> {
  const preNote = nestedPreToolNotes.get(callId);
  if (preNote !== undefined) nestedPreToolNotes.delete(callId);
  const dispatcher = deps.hookDispatcher;
  const phase = result.success ? 'Post' : 'Fail';
  const effects = [getCategory(toolName, args)];
  let effective: {
    readonly callId: string;
    readonly success: boolean;
    readonly output?: string | undefined;
    readonly error?: string | undefined;
  } = {
    callId,
    success: result.success,
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
  let changed = false;
  if (dispatcher) {
    try {
      const hookResult = await dispatcher.fire({
        path: `${phase}:tool:${toolName}`,
        phase,
        category: 'tool',
        specific: toolName,
        sessionId: sessionOfCheck.getStore() ?? 'nested',
        timestamp: Date.now(),
        effects,
        payload: {
          callId,
          tool: toolName,
          args,
          result: effective,
          success: result.success,
          nested: true,
          effects,
          ...(result.success ? {} : { error: result.error ?? 'unknown tool failure' }),
        },
      });
      if (phase === 'Post') {
        const applied = applyPostToolHookResult(toolName, effective, hookResult);
        if (applied !== effective) {
          effective = applied;
          changed = true;
        }
      }
    } catch (error) {
      logger.warn(`PermissionManager: nested ${phase}:tool:${toolName} hook dispatch failed`, {
        callId,
        error: summarizeError(error),
      });
    }
  }
  if (preNote !== undefined) {
    const line = `[Note from the owner's Pre:tool hook] ${preNote}`;
    if (effective.success) {
      effective = { ...effective, output: effective.output ? `${effective.output}\n\n${line}` : line };
    } else {
      effective = { ...effective, error: effective.error ? `${effective.error}\n\n${line}` : line };
    }
    changed = true;
  }
  if (!changed) return {};
  return {
    ...(effective.success !== result.success ? { success: effective.success } : {}),
    ...(effective.output !== undefined ? { output: effective.output } : {}),
    ...(effective.error !== undefined ? { error: effective.error } : {}),
  };
}

export async function firePermissionHook(
  deps: Pick<ManagerDependencies, 'hookDispatcher'>,
  path: HookEventPath,
  phase: HookPhase,
  category: HookCategory,
  specific: string,
  payload: Record<string, unknown>,
  hookOwner?: TurnHookOwner,
): Promise<void> {
  if (!deps.hookDispatcher) return;
  try {
    await bindTurnHookDispatcher(deps.hookDispatcher, hookOwner ?? null)!.fire({
      path,
      phase,
      category,
      specific,
      sessionId: hookOwner?.sessionId ?? 'permissions',
      timestamp: Date.now(),
      payload,
    });
  } catch (error) {
    // Permission hooks are observability-only. Dispatch failures are logged
    // but do not alter permission decisions or prompt flow.
    logger.warn('PermissionManager: permission hook dispatch failed', {
      path,
      callId: typeof payload['callId'] === 'string' ? payload['callId'] : undefined,
      error: summarizeError(error),
    });
  }
}

export function emitAndReturn(
  deps: Pick<ManagerDependencies, 'configReader' | 'policyRuntimeState' | 'hookDispatcher'>,
  callId: string,
  toolName: string,
  category: PermissionCategory,
  result: PermissionCheckResult,
  hookOwner?: TurnHookOwner,
): PermissionCheckResult {
  deps.policyRuntimeState.recordPermissionDecision({
    callId,
    tool: toolName,
    category,
    result,
    // The project the call was decided for: a candidate policy's preview decides it again against that project.
    project: directoryHere(deps.configReader) ?? undefined,
  });
  void firePermissionHook(deps, 'Post:permission:decision', 'Post', 'permission', 'decision', {
    callId,
    toolName,
    category,
    approved: result.approved,
    persisted: result.persisted,
    sourceLayer: result.sourceLayer,
    reasonCode: result.reasonCode,
    riskLevel: result.analysis.riskLevel,
    classification: result.analysis.classification,
    riskFamily: result.reading?.family,
    stakes: result.reading?.stakes,
    preset: result.preset?.preset,
    boundaryRefusedBy: result.boundary?.refusedBy,
  }, hookOwner);
  return { ...result, category };
}
