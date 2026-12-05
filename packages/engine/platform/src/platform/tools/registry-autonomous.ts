import { randomUUID } from 'node:crypto';
import type { AutonomousChoiceProjection } from '../permissions/autonomous-input-projection.js';
import { captureAutonomousSource } from '../permissions/autonomous.js';
import { bindAutonomousNestedAdmission } from '../permissions/manager.js';
import { clearPreToolHookNote } from '../permissions/pre-tool-hook-notes.js';
import { toolAskWords } from '../permissions/tool-ask-words.js';
import type { ToolExecuteOptions, ToolResult } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import {
  ToolInputProjectionError,
  assertProjectionCurrent,
  assertProjectionSignal,
  combineProjectionSignals,
  projectionFunction,
  projectionProperty,
  projectionSignal,
  type ProjectedToolCall,
} from './input-projection.js';
import { createUntrustedContentPort } from '../security/untrusted-content.js';
import { mcpResultIngest } from './mcp/result-ingest.js';
import { executePrepared } from './registry-dispatch.js';
import {
  hookRefusal,
  nestedRefusalWords,
  retainSettingsReceipt,
  retiredSettingsResult,
  verifyToolExecution,
} from './registry-execution-proof.js';
import {
  assertPrepared,
  prepareCall,
  projectCall,
  releaseProjected,
} from './registry-projection.js';
import {
  currentToolExecutions,
  effectSentResults,
  executingContext,
  nestedCallOptions,
  registryPermissionOwners,
  settingsResultReceipts,
  type ToolRegistryDispatchHost,
} from './registry-types.js';

function applyNestedPostTransform(
  result: ToolResult,
  postTransform: { readonly success?: boolean | undefined; readonly output?: string | undefined; readonly error?: string | undefined },
): ToolResult {
  if (postTransform.output === undefined && postTransform.error === undefined && postTransform.success === undefined) {
    return result;
  }
  const merged: ToolResult = {
    ...result,
    ...(postTransform.success !== undefined ? { success: postTransform.success } : {}),
    ...(postTransform.output !== undefined ? { output: postTransform.output } : {}),
    ...(postTransform.error !== undefined ? { error: postTransform.error } : {}),
  };
  const receipt = settingsResultReceipts.get(result);
  if (receipt) settingsResultReceipts.set(merged, receipt);
  if (effectSentResults.has(result)) effectSentResults.add(merged);
  return merged;
}

/** A child receives its own recorded admission under the original live parent source. */
export async function executeNested(
  host: ToolRegistryDispatchHost,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  opts?: ToolExecuteOptions,
  restrictions?: Pick<ToolExecuteOptions, 'signal' | 'assertCurrent'>,
): Promise<ToolResult> {
  const { state, registry } = host;
  const context = executingContext.getStore();
  const parent = opts && currentToolExecutions.get(opts);
  if (!opts || !parent || context?.options !== opts || context.proof !== parent
    || parent.registry !== registry || !parent.active) {
    throw new ToolInputProjectionError('held');
  }
  const restrictionSignal = restrictions === undefined ? undefined : projectionSignal(projectionProperty(restrictions, 'signal'));
  const restrictionCurrent = restrictions === undefined ? undefined : projectionFunction<() => void>(projectionProperty(restrictions, 'assertCurrent'));
  const assertParentProof = () => {
    if (currentToolExecutions.get(opts) !== parent || !parent.active || parent.registry !== registry
      || !verifyToolExecution(parent.args, opts, true)) {
      throw new ToolInputProjectionError('stale');
    }
  };
  const assertParent = () => {
    assertParentProof();
    assertProjectionSignal(restrictionSignal);
    if (restrictions && (projectionProperty(restrictions, 'signal') !== restrictionSignal
      || projectionProperty(restrictions, 'assertCurrent') !== restrictionCurrent)) {
      throw new ToolInputProjectionError('stale');
    }
    if (restrictionCurrent) {
      executingContext.run(context, () => assertProjectionCurrent(restrictionCurrent));
      assertParentProof();
      assertProjectionSignal(restrictionSignal);
    }
  };
  assertParent();
  const { manager, source, decoratePort } = parent.nestedOwner;
  const sourceOf = () => { assertParent(); return source; };
  const sourceId = randomUUID();
  const signal = combineProjectionSignals(opts.signal, restrictionSignal);
  // The owner's Pre:tool hooks see a tool run inside another as they see a model's own call, in every mode.
  const hooked = await manager.preToolHooks(callId, name, args, signal);
  const projections = new Set<ProjectedToolCall>();
  let choiceProjection: AutonomousChoiceProjection | undefined;
  let sourceStarted = false;
  try {
    assertParent();
    if (hooked.refusal !== undefined) return hookRefusal(callId, name, hooked.refusal);
    args = hooked.args;
    const ownerAsk = hooked.ask;
    sourceStarted = true;
    await manager.prepareAutonomousOwner(signal);
    assertParent();
    const original = manager.autonomousPreparation(sourceId, sourceOf, signal, decoratePort);
    const initial = await projectCall(state, callId, name, args, { signal, assertCurrent: () => { assertParent(); original.assertCurrent(); } });
    projections.add(initial);
    assertParent();
    choiceProjection = await host.projectAutonomousChoices(manager, sourceId, callId, sourceOf, signal);
    assertParent();
    original.assertCurrent();
    const prepare = async (toolName: string, input: Record<string, unknown>) => {
      const preparation = manager.autonomousPreparation(sourceId, sourceOf, signal, decoratePort, choiceProjection);
      const assertCurrent = () => { assertParent(); preparation.assertCurrent(); };
      const projected = await projectCall(state, callId, toolName, input, { signal, assertCurrent });
      projections.add(projected);
      assertCurrent();
      const call = await prepareCall(state, callId, toolName, projected.args, { signal, port: preparation.port, assertCurrent });
      assertCurrent();
      return call;
    };
    let call = await prepare(name, initial.args);
    const consumedRevisions: string[] = [];
    let permittedRevisionIds: readonly string[] | undefined;
    while (true) {
      const current = call;
      const admission = await host.admitAutonomous(manager, sourceId, current, {
        sourceOf,
        decoratePort,
        signal,
        choiceProjection,
        sessionId: parent.nestedOwner.sessionId,
        ...(ownerAsk !== undefined ? { ownerAsk } : {}),
        consumedRevisions,
        ...(permittedRevisionIds ? { permittedRevisionIds } : {}),
        schemaRevision: current.schemaRevision,
        preparationDecisionIds: current.judgmentDecisionIds,
        assertPrepared: () => { assertParent(); assertPrepared(state, current); },
      });
      assertParent();
      permittedRevisionIds ??= admission.revisionIds;
      if (admission.revision) {
        const revision = admission.revision;
        if (consumedRevisions.includes(revision.ref.id)) throw new ToolInputProjectionError('stale');
        consumedRevisions.push(revision.ref.id);
        call = await prepare(revision.toolName, revision.args);
        continue;
      }
      if (!admission.result.approved) {
        // Plan mode in plain words, naming what was asked; any other refusal by its reason.
        if (admission.result.reasonCode === 'plan_mode') {
          const asked = toolAskWords(current.name, current.args)?.question.replace(/\?$/, '') ?? `${current.name} was not run`;
          return { callId, success: false, error: `Plan mode is on, so nothing was changed: ${asked}.` };
        }
        // Any other refusal in plain words, naming what was asked and why: the owner's own rule by its description, their
        // No, the gate's own reason; never a decision code.
        const asked = toolAskWords(current.name, current.args)?.question.replace(/\?$/, '') ?? current.name;
        return { callId, success: false, error: `${asked} was not done: ${nestedRefusalWords(admission.result)}.` };
      }
      bindAutonomousNestedAdmission(parent.admissionGuard, admission);
      const childOptions: ToolExecuteOptions = { signal, assertCurrent: assertParent };
      nestedCallOptions.add(childOptions);
      let result: ToolResult;
      try {
        result = await executePrepared(host, current, admission, childOptions);
      } catch (err) {
        try {
          await manager.postToolHooks(current.callId, current.name, current.args, {
            success: false,
            error: summarizeError(err),
          });
        } catch {
          // Post/Fail hooks must never mask the tool's own error.
        }
        throw err;
      }
      const receipt = settingsResultReceipts.get(result);
      if (receipt) retainSettingsReceipt(parent, receipt);
      // An act sent by the child is an act of the parent's call too: a call that routes it answers with it.
      if (effectSentResults.has(result)) parent.effectSent = true;
      try { assertParent(); }
      catch (error) {
        // The child's decided act was sent and answered (its effect may be what changed the parent's authority, as an
        // import that changes permission settings does): its answer is the parent's, and the parent is retired.
        if (!receipt && effectSentResults.has(result) && !signal?.aborted) {
          parent.active = false;
          try {
            const postTransform = await manager.postToolHooks(current.callId, current.name, current.args, result);
            return applyNestedPostTransform(result, postTransform);
          } catch {
            return result;
          }
        }
        if (!receipt) {
          try {
            await manager.postToolHooks(current.callId, current.name, current.args, result);
          } catch {
            // Post/Fail hooks must never mask the parent retirement error.
          }
          throw error;
        }
        parent.active = false;
        const retired = retiredSettingsResult(current.callId, parent.settingsReceipt!, signal);
        try {
          const postTransform = await manager.postToolHooks(current.callId, current.name, current.args, retired);
          return applyNestedPostTransform(retired, postTransform);
        } catch {
          return retired;
        }
      }
      const ingest = mcpResultIngest(current.name, current.args, result);
      if (ingest) {
        // Route through createUntrustedContentPort so nested MCP ingests defer cleanly into
        // parent.deferredIngests AND register in deferredScope.ledgers for subsequent nested Post:tool:* hooks.
        createUntrustedContentPort({ surface: ingest.surface, toolName: current.name }).recordIngest({
          origin: ingest.origin,
          at: ingest.at,
          content: ingest.content,
        });
      }
      const postTransform = await manager.postToolHooks(current.callId, current.name, current.args, result);
      return applyNestedPostTransform(result, postTransform);
    }
  } finally {
    clearPreToolHookNote(callId);
    const released = await Promise.allSettled([
      ...[...projections].map(projected => releaseProjected(state, projected)),
      ...(choiceProjection ? [manager.releaseAutonomousChoices(choiceProjection)] : []),
    ]);
    // Each nested call has its own source id; once it has settled its epoch is not needed.
    if (sourceStarted) manager.retireAutonomousSource(sourceId);
    const failure = released.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}

/**
 * One call the owner confirmed in person: a form they filled in and answered yes
 * to. It is prepared, admitted and run on the same path as a nested call,
 * with no parent tool execution: the source is the owner's stated request,
 * and the admission carries their confirmation, so a deny rule or plan mode
 * still refuses but nobody is asked again. Only the owner's own input path
 * calls this; a model reaches tools through a turn or `executeNested`.
 */
export async function executeOwnerConfirmed(
  host: ToolRegistryDispatchHost,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  request: {
    readonly goal: string;
    readonly criteria: readonly string[];
    readonly signal?: AbortSignal | undefined;
    readonly sessionId?: string | undefined;
  },
): Promise<ToolResult> {
  const { state, registry } = host;
  const manager = registryPermissionOwners.get(registry);
  if (!manager) {
    return { callId, success: false, error: `${name} was not run: this tool registry has no permission owner to admit an owner-confirmed call.` };
  }
  if (!state.tools.has(name)) return { callId, success: false, error: `${name} was not run: no tool by that name is registered here.` };
  const signal = request.signal;
  const source = captureAutonomousSource({ goal: request.goal, criteria: [...request.criteria] });
  const sourceOf = () => { signal?.throwIfAborted(); return source; };
  const sourceId = randomUUID();
  const projections = new Set<ProjectedToolCall>();
  let choiceProjection: AutonomousChoiceProjection | undefined;
  try {
    await manager.prepareAutonomousOwner(signal);
    const original = manager.autonomousPreparation(sourceId, sourceOf, signal);
    const initial = await projectCall(state, callId, name, args, { signal, assertCurrent: () => original.assertCurrent() });
    projections.add(initial);
    choiceProjection = await host.projectAutonomousChoices(manager, sourceId, callId, sourceOf, signal);
    original.assertCurrent();
    const prepare = async (toolName: string, input: Record<string, unknown>) => {
      const preparation = manager.autonomousPreparation(sourceId, sourceOf, signal, undefined, choiceProjection);
      const assertCurrent = () => preparation.assertCurrent();
      const projected = await projectCall(state, callId, toolName, input, { signal, assertCurrent });
      projections.add(projected);
      assertCurrent();
      const call = await prepareCall(state, callId, toolName, projected.args, { signal, port: preparation.port, assertCurrent });
      assertCurrent();
      return call;
    };
    let call = await prepare(name, initial.args);
    const consumedRevisions: string[] = [];
    let permittedRevisionIds: readonly string[] | undefined;
    while (true) {
      const current = call;
      const admission = await host.admitAutonomous(manager, sourceId, current, {
        sourceOf,
        signal,
        choiceProjection,
        ownerConfirmed: true,
        sessionId: request.sessionId,
        consumedRevisions,
        ...(permittedRevisionIds ? { permittedRevisionIds } : {}),
        schemaRevision: current.schemaRevision,
        preparationDecisionIds: current.judgmentDecisionIds,
        assertPrepared: () => assertPrepared(state, current),
      });
      permittedRevisionIds ??= admission.revisionIds;
      if (admission.revision) {
        const revision = admission.revision;
        if (consumedRevisions.includes(revision.ref.id)) throw new ToolInputProjectionError('stale');
        consumedRevisions.push(revision.ref.id);
        call = await prepare(revision.toolName, revision.args);
        continue;
      }
      if (!admission.result.approved) {
        const reason = admission.result.detail ?? admission.result.reasonCode;
        return { callId, success: false, error: `${current.name} was not run: ${reason}.` };
      }
      return await executePrepared(host, current, admission, signal ? { signal } : undefined);
    }
  } finally {
    const released = await Promise.allSettled([
      ...[...projections].map(projected => releaseProjected(state, projected)),
      ...(choiceProjection ? [manager.releaseAutonomousChoices(choiceProjection)] : []),
    ]);
    manager.retireAutonomousSource(sourceId);
    const failure = released.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}
