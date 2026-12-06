import { JudgmentError } from '@goodvibes/judgment';
import type { PreparedConfigMutationReceipt } from '../config/manager.js';
import { assertPreparedConfigWriteRoute } from '../config/settings-precondition-client.js';
import { currentExecutionMode, withInvocationExecutionMode } from '../gate/execution-context.js';
import {
  assertAutonomousConfigTransition,
  completeAutonomousConfigTransition,
  isOwnerDirectedAdmission,
  readAutonomousEffectConstraint,
  readAutonomousNestedOwner,
  readAutonomousSettingsPresentation,
  readAutonomousWorkspaceConstraint,
  type AutonomousPermissionAdmission,
} from '../permissions/manager.js';
import { runAsOwnerDirectedCall } from '../security/turn-input-party.js';
import { deferUntrustedIngests, getProcessUntrustedContentLedger } from '../security/untrusted-content.js';
import { ToolError } from '../types/errors.js';
import type { Tool, ToolExecuteOptions, ToolResult } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { repairToolCall } from './auto-repair.js';
import {
  ToolInputProjectionError,
  activateProjectionExecution,
  assertProjectionCurrent,
  assertProjectionSignal,
  captureProjectionArgs,
  combineProjectionSignals,
  projectionFunction,
  projectionProperty,
  projectionSignal,
  type ToolPreparedSettingsMutation,
} from './input-projection.js';
import { mcpResultIngest } from './mcp/result-ingest.js';
import {
  retiredSettingsResult,
  verifyToolExecution,
} from './registry-execution-proof.js';
import {
  assertCapturedIdentity,
  assertExecuting,
  assertPreparationCurrent,
  assertPrepared,
  projectCall,
  releaseCapture,
  repairPort,
  repairProjection,
} from './registry-projection.js';
import {
  applyIntrinsic,
  currentToolExecutions,
  effectSentResults,
  executingContext,
  nestedCallOptions,
  ordinaryCallRegistries,
  registryPermissionOwners,
  settingsResultReceipts,
  type CapturedProjection,
  type CurrentToolExecution,
  type PreparedExecution,
  type PreparedToolCall,
  type ToolExecutionEffect,
  type ToolRegistryDispatchHost,
  type ToolRegistryProjectionState,
} from './registry-types.js';

function createPreparedSettingsCommitters(params: {
  readonly state: ToolRegistryProjectionState;
  readonly call: PreparedToolCall;
  readonly record: PreparedExecution;
  readonly mutation: ToolPreparedSettingsMutation;
  readonly signal: AbortSignal | undefined;
  readonly callerCurrent: ((args?: Record<string, unknown>) => void) | undefined;
  readonly assertAdmissionCurrent: () => void;
  readonly assertEffect: (effect: ToolExecutionEffect) => void;
  readonly getProof: () => CurrentToolExecution | undefined;
}): {
  readonly commitSettings?: (() => PreparedConfigMutationReceipt) | undefined;
  readonly commitSettingsPlan: () => Promise<PreparedConfigMutationReceipt>;
} {
  const { state, call, record, mutation, signal, callerCurrent, assertAdmissionCurrent, assertEffect, getProof } = params;
  const assertPlanSource = () => {
    mutation.owner.assertSettingsWritable();
    assertProjectionCurrent(mutation.assertSourceCurrent);
    if (mutation.route) assertPreparedConfigWriteRoute(mutation.route);
  };
  const assertPlanAuthority = () => {
    assertProjectionCurrent(callerCurrent);
    assertPlanSource();
    if (mutation.mutation) mutation.owner.assertPreparedMutation(mutation.mutation);
    assertExecuting(state, call, record);
    assertProjectionSignal(signal);
    assertAdmissionCurrent();
    assertEffect('write');
    assertPlanSource();
    if (mutation.mutation) mutation.owner.assertPreparedMutation(mutation.mutation);
    assertExecuting(state, call, record);
    assertProjectionSignal(signal);
  };
  const configMutation = mutation.mutation;
  let configReceipt: PreparedConfigMutationReceipt | undefined;
  let priorPlanPaths: readonly string[] = [];
  const commitConfig = configMutation ? () => {
    assertPlanAuthority();
    const transition = mutation.owner.beginPreparedMutation(configMutation);
    const final = () => {
      // Establish only this native transaction on the private owner chain
      // before a child's retained parent samples the authorized onset.
      assertAutonomousConfigTransition(assertAdmissionCurrent, mutation, transition);
      assertProjectionCurrent(callerCurrent);
      assertPlanSource();
      assertExecuting(state, call, record);
      assertProjectionSignal(signal);
      assertEffect('write');
      assertExecuting(state, call, record);
      assertProjectionSignal(signal);
    };
    final();
    const receipt = mutation.owner.finishPreparedMutation(configMutation, transition, final);
    configReceipt = receipt;
    const currentProof = getProof();
    if (currentProof && receipt.completedPaths.length) {
      currentProof.settingsReceipt = Object.freeze({
        ...receipt,
        completedPaths: Object.freeze([...priorPlanPaths, ...receipt.completedPaths]),
      });
    }
    if (receipt.status === 'committed') completeAutonomousConfigTransition(assertAdmissionCurrent, mutation, transition);
    return receipt;
  } : undefined;
  const commitPlan = async (): Promise<PreparedConfigMutationReceipt> => {
    const completedPaths: string[] = [];
    priorPlanPaths = completedPaths;
    const joined = (receipt: PreparedConfigMutationReceipt): PreparedConfigMutationReceipt => Object.freeze({
      ...receipt,
      status: receipt.status !== 'committed' && completedPaths.length ? 'partial' : receipt.status,
      completedPaths: Object.freeze([...completedPaths, ...receipt.completedPaths]),
    });
    try {
      assertPlanAuthority();
      if (!mutation.secretDeletion) {
        return commitConfig ? joined(commitConfig()) : Object.freeze({ status: 'committed', completedPaths: Object.freeze(completedPaths) });
      }
      // The credential's store locks are taken first and the configuration is then published and the credential cleared
      // in one synchronous section, so no file-watcher poll or timer can land between the two steps and make the
      // second one see its own configuration write as a foreign change. The configuration is still published first:
      // a failure between the two leaves an orphan credential, never configuration that points at a deleted one.
      const deletion = mutation.secretDeletion;
      // One pass: the callbacks that can reenter run first, so the owned-data checks after them see the final state.
      const assertAfterConfig = () => {
        assertProjectionCurrent(callerCurrent);
        assertAdmissionCurrent();
        assertEffect('write');
        assertPlanSource();
        if (configMutation) mutation.owner.assertCompletedMutation(configMutation);
        assertExecuting(state, call, record);
        assertProjectionSignal(signal);
      };
      let configResult = undefined as PreparedConfigMutationReceipt | undefined;
      let step: { readonly receipt: PreparedConfigMutationReceipt; readonly verified: boolean } | undefined;
      try {
        step = await deletion.owner.withPreparedScopedDeletion(deletion.mutation, (finish) => {
          configResult = commitConfig
            ? joined(commitConfig())
            : Object.freeze({ status: 'committed', completedPaths: Object.freeze([...completedPaths]) });
          if (configResult.status !== 'committed') return undefined;
          completedPaths.splice(0, completedPaths.length, ...configResult.completedPaths);
          const receipt = finish(assertAfterConfig);
          let verified = true;
          if (receipt.status === 'committed') {
            try { deletion.owner.assertCompletedScopedDeletion(deletion.mutation); assertAfterConfig(); } catch { verified = false; }
          }
          return { receipt, verified };
        });
      } catch (error) {
        // Before the configuration was published nothing happened: let the plan report that. After it, the
        // configuration change stands and only the credential step is uncertain.
        if (configResult === undefined) throw error;
        return Object.freeze({ status: 'partial' as const, completedPaths: Object.freeze([...completedPaths]) });
      }
      if (step === undefined) return configResult!;
      const deleted = step.receipt;
      if (!step.verified) return Object.freeze({ status: 'partial' as const, completedPaths: Object.freeze([...completedPaths]) });
      const combined: PreparedConfigMutationReceipt = Object.freeze({
        ...deleted,
        status: deleted.status === 'committed' ? 'committed' as const : 'partial' as const,
        completedPaths: Object.freeze([...completedPaths, ...deleted.completedPaths]),
      });
      const currentProof = getProof();
      if (currentProof) currentProof.settingsReceipt = combined;
      return combined;
    } catch {
      // Completion/source retirement cannot erase a native receipt for
      // physical effects that already happened. It still retires authority.
      const currentProof = getProof();
      if (currentProof && (configReceipt || completedPaths.length)) currentProof.settingsRetired = true;
      if (configReceipt) return joined(configReceipt);
      return Object.freeze({
        status: completedPaths.length ? 'partial' : 'unknown',
        completedPaths: Object.freeze(completedPaths),
      });
    }
  };
  return {
    ...(commitConfig && !mutation.secretDeletion ? { commitSettings: commitConfig } : {}),
    commitSettingsPlan: commitPlan,
  };
}

/** Invoke the exact prepared executor/arguments immediately after its one-use admission claim. */
export async function executePrepared(
  host: ToolRegistryDispatchHost,
  call: PreparedToolCall,
  admission: AutonomousPermissionAdmission | (() => void),
  opts?: ToolExecuteOptions,
): Promise<ToolResult> {
  const { state, registry } = host;
  const callerCurrent = opts === undefined ? undefined : projectionFunction<(args?: Record<string, unknown>) => void>(projectionProperty(opts, 'assertCurrent'));
  const record = state.prepared.get(call);
  if (!record || record.claimed || record.projection.executionStarted) {
    throw new ToolError('Prepared tool registration is stale or already claimed', call.name);
  }
  record.projection.executionStarted = true;
  let retireExecution: (() => void) | undefined;
  let proof: CurrentToolExecution | undefined;
  let executionSignal: AbortSignal | undefined;
  let assertReadPublication: (() => void) | undefined;
  // The tool's own result, once it has run: a cleanup failure after that must not hide an effect that happened.
  let outcome: ToolResult | undefined;
  // What the body answered, before any check after it (see `execute` below).
  let ranResult: Awaited<ReturnType<Tool['execute']>> | undefined;
  try {
    const signal = combineProjectionSignals(
      record.projection.signal,
      record.projection.preparationSignal,
      opts === undefined ? undefined : projectionSignal(projectionProperty(opts, 'signal')),
    );
    executionSignal = signal;
    const onProgress = opts === undefined ? undefined : projectionFunction<(note?: string) => void>(projectionProperty(opts, 'onProgress'));
    const executionOptions = Object.freeze({
      signal,
      callId: call.callId,
      ...(callerCurrent ? { assertCurrent: callerCurrent } : {}),
      ...(onProgress ? { onProgress } : {}),
      ...(record.projection.executionContext ? { inputProjectionContext: record.projection.executionContext } : {}),
    });
    // All callbacks and option capture precede claim. The tail below is synchronous
    // and invokes only metadata/intrinsic checks before the exact executor.
    const guardRevision = record.projection.preparationGuards.revision;
    // The one complete verification, immediately before the admission is consumed:
    // consuming claims the call's source, and a preparation check of a claimed
    // source refuses by design, so nothing after this point may run one.
    assertProjectionCurrent(callerCurrent);
    assertPreparationCurrent(state, record.projection);
    assertPrepared(state, call);
    // Compatibility callbacks never mint autonomous body authority. Only the
    // manager's consume-only identity map can authenticate this exact handle.
    const assertAdmissionCurrent = typeof admission === 'function'
      ? (admission(), undefined)
      : host.consumeAdmission(admission, call);
    if (record.projection.resultPublication === 'read-only') {
      // Registration-owned read dispatch only. This check cannot revive body
      // authority and is retained solely until this invocation's cleanup ends.
      assertReadPublication = () => {
        assertCapturedIdentity(state, record.projection, true);
        assertProjectionSignal(signal);
        assertAdmissionCurrent?.();
        assertProjectionCurrent(callerCurrent);
        assertCapturedIdentity(state, record.projection, true);
        assertProjectionSignal(signal);
      };
    }
    assertPrepared(state, call);
    if (record.projection.preparationGuards.revision !== guardRevision) throw new ToolInputProjectionError('stale');
    assertProjectionSignal(signal);
    record.claimed = true;
    record.projection.claimed = true;
    retireExecution = activateProjectionExecution(record.projection.executionContext, call.args, signal);
    if (assertAdmissionCurrent) {
      const assertEffect = readAutonomousEffectConstraint(assertAdmissionCurrent);
      if (!assertEffect) throw new ToolInputProjectionError('held');
      const mutation = record.projection.settingsMutation;
      const settingsCommitters = mutation ? createPreparedSettingsCommitters({
        state,
        call,
        record,
        mutation,
        signal,
        callerCurrent,
        assertAdmissionCurrent,
        assertEffect,
        getProof: () => proof,
      }) : undefined;
      const nestedOwner = readAutonomousNestedOwner(assertAdmissionCurrent);
      if (!nestedOwner) throw new ToolInputProjectionError('held');
      const declaredEffects = record.projection.definition.sideEffects;
      proof = {
        name: call.name,
        registry,
        nestedOwner,
        admissionGuard: assertAdmissionCurrent,
        args: call.args,
        active: true,
        checking: false,
        pendingIngests: [],
        deferredIngests: [],
        assertEffect,
        signal,
        readOnlyDefinition: Array.isArray(declaredEffects) && declaredEffects.length > 0 && declaredEffects.every(effect => effect === 'read_fs'),
        assertWorkspace: readAutonomousWorkspaceConstraint(assertAdmissionCurrent),
        settingsPresentation: readAutonomousSettingsPresentation(assertAdmissionCurrent),
        ...(settingsCommitters ?? {}),
        assertCurrent: () => {
          assertExecuting(state, call, record);
          assertProjectionSignal(signal);
          assertAdmissionCurrent();
          assertProjectionCurrent(callerCurrent);
          assertProjectionCurrent(record.projection.nativeCurrent);
          // Owner authority sampling can reenter. End at an owned-data check.
          assertExecuting(state, call, record);
          assertProjectionSignal(signal);
        },
      };
      currentToolExecutions.set(executionOptions, proof);
    } else {
      ordinaryCallRegistries.set(executionOptions, registry);
    }
    record.projection.executionCurrent = () => {
      assertExecuting(state, call, record);
      assertProjectionSignal(signal);
      assertProjectionCurrent(record.projection.registration.assertCurrent);
      assertProjectionCurrent(callerCurrent);
      assertAdmissionCurrent?.();
      assertExecuting(state, call, record);
      assertProjectionSignal(signal);
    };
    const body = () => applyIntrinsic(record.executor, record.tool, [call.args, executionOptions]);
    const deferred = proof?.deferredIngests;
    // What the body reads is recorded when it ends, as below: recording it now would make this call's own authority stale.
    const executeBody = deferred ? () => deferUntrustedIngests(recordIngest => { deferred.push(recordIngest); }, body) : body;
    // The body's own answer, kept for a call whose decided act was sent (effectSent): published even when a check
    // after the body finds this call's authority changed by that act.
    const execute = async (): Promise<Awaited<ReturnType<typeof body>>> => {
      const value = await executeBody();
      ranResult = value;
      return value;
    };
    const mode = currentExecutionMode() ?? registryPermissionOwners.get(registry)?.getMode();
    const invoke = () => runAsOwnerDirectedCall(
      isOwnerDirectedAdmission(assertAdmissionCurrent),
      () => executingContext.run(proof ? { proof, options: executionOptions } : undefined, execute),
    );
    const assertModeCurrent = proof ? () => {
      if (!proof?.active) throw new ToolInputProjectionError('stale');
      proof.assertCurrent();
    } : undefined;
    const retainedMode = registryPermissionOwners.get(registry)?.captureExecutionMode();
    const result = await (mode === undefined ? invoke() : withInvocationExecutionMode(mode, invoke, assertModeCurrent, retainedMode?.assertCurrent));
    // Before the result is published: a read body that relaxed its
    // checkpoints ends on a complete verification.
    if (proof?.liveOnly) verifyToolExecution(call.args, executionOptions, true);
    assertProjectionCurrent(callerCurrent);
    if (proof?.settingsReceipt) { assertProjectionSignal(signal); assertAdmissionCurrent?.(); }
    if (proof?.settingsRetired) throw new ToolInputProjectionError('stale');
    if (proof) proof.active = false;
    retireExecution();
    retireExecution = undefined;
    const published = {
      ...result,
      callId: call.callId,
      ...(record.warnings.length ? { warnings: [...(result.warnings ?? []), ...record.warnings] } : {}),
    };
    outcome = published;
    annotateRepairs(published, record.repairs, record.unknownParameters, executionSignal);
    if (proof?.settingsReceipt) settingsResultReceipts.set(published, proof.settingsReceipt);
    if (proof?.effectSent) effectSentResults.add(published);
    return published;
  } catch (error) {
    if (proof?.settingsReceipt && (proof.settingsReceipt.status === 'committed' || proof.settingsReceipt.completedPaths.length)) {
      proof.active = false;
      return retiredSettingsResult(call.callId, proof.settingsReceipt, executionSignal);
    }
    // The decided act was sent and answered: a check after it that finds this call's authority changed (the act's own
    // effect changed permission settings) does not turn the act's answer into a failure. Its authority is retired.
    if (proof?.effectSent && ranResult !== undefined && !executionSignal?.aborted) {
      proof.active = false;
      const published = {
        ...ranResult,
        callId: call.callId,
        ...(record.warnings.length ? { warnings: [...(ranResult.warnings ?? []), ...record.warnings] } : {}),
      };
      outcome = published;
      annotateRepairs(published, record.repairs, record.unknownParameters, executionSignal);
      effectSentResults.add(published);
      return published;
    }
    throw error;
  } finally {
    record.projection.executionCurrent = undefined;
    if (proof) proof.active = false;
    retireExecution?.();
    // Recorded last: the exposure revision is part of autonomous authority, so
    // recording earlier would make this very call's own authority stale.
    const recordIngests = (): void => {
      if (outcome === undefined) return;
      const own = opts !== undefined && nestedCallOptions.has(opts) ? undefined : mcpResultIngest(call.name, call.args, outcome);
      for (const recordIngest of proof?.deferredIngests ?? []) recordIngest();
      for (const ingest of [...(proof?.pendingIngests ?? []), ...(own ? [own] : [])]) getProcessUntrustedContentLedger().record(ingest);
    };
    try {
      try { await releaseCapture(record.projection); }
      catch (error) {
        // Owner cleanup failing after the body finished does not undo what the body did. Report the result and say so,
        // instead of a failure that would make the caller repeat a non-idempotent effect.
        if (outcome === undefined || assertReadPublication !== undefined) throw error;
        logger.warn('Tool cleanup failed after the tool finished', { tool: call.name, error: summarizeError(error) });
        // The result still reaches the model, so what it carries is recorded even though cleanup failed.
        recordIngests();
        if (proof?.settingsReceipt && (proof.settingsReceipt.status === 'committed' || proof.settingsReceipt.completedPaths.length)) {
          return retiredSettingsResult(call.callId, proof.settingsReceipt, executionSignal);
        }
        return {
          ...outcome,
          warnings: [
            ...(outcome.warnings ?? []),
            'The tool ran and its result is reported, but cleaning up after it failed. Its effect was applied; do not repeat the call.',
          ],
        };
      }
      assertReadPublication?.();
      recordIngests();
    } catch (error) {
      if (proof?.settingsReceipt && (proof.settingsReceipt.status === 'committed' || proof.settingsReceipt.completedPaths.length)) {
        return retiredSettingsResult(call.callId, proof.settingsReceipt, executionSignal);
      }
      throw error;
    } finally {
      assertReadPublication = undefined;
    }
  }
}

/**
 * Execute a named tool with the given arguments. Wraps errors in ToolResult.
 */
export async function executeToolCall(
  host: ToolRegistryDispatchHost,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  opts?: ToolExecuteOptions,
): Promise<ToolResult> {
  const { state, registry } = host;
  const callerCurrent = opts === undefined ? undefined : projectionFunction<(args?: Record<string, unknown>) => void>(projectionProperty(opts, 'assertCurrent'));
  assertProjectionCurrent(callerCurrent);
  const tool = state.tools.get(name);
  if (!tool) {
    const known = [...state.tools.keys()].sort();
    return {
      callId,
      success: false,
      error: known.length > 0
        ? `Unknown tool: '${name}'. Known tools: ${known.join(', ')}.`
        : `Unknown tool: '${name}'. No tools are registered.`,
    };
  }

  // Omitted protection retains the legacy direct-execution contract: its
  // existing wrappers own their refusal/result shape and original arguments.
  // prepareCall and owned ingress still use immutable captures for admission.
  if (state.registrations.get(name)?.projector === undefined) {
    return executeOrdinary(host, callId, name, tool, args, opts);
  }

  let record: CapturedProjection | undefined;
  let retireExecution: (() => void) | undefined;
  let assertReadPublication: (() => void) | undefined;
  let outcome: ToolResult | undefined;
  try {
    const projected = await projectCall(state, callId, name, args, opts);
    const selected = state.projections.get(projected)!;
    if (selected.executionStarted) throw new ToolInputProjectionError('stale');
    record = selected;
    record.executionStarted = true;
    const signal = combineProjectionSignals(
      record.signal,
      opts === undefined ? undefined : projectionSignal(projectionProperty(opts, 'signal')),
    );
    const repairResult = await repairToolCall(name, projected.args, record.definition, signal, repairPort(record, []));
    assertProjectionSignal(signal);
    const effectiveArgs = captureProjectionArgs(repairResult.repaired ? repairResult.fixed : projected.args, name);
    repairProjection(record, effectiveArgs);
    const onProgress = opts === undefined ? undefined : projectionFunction<(note?: string) => void>(projectionProperty(opts, 'onProgress'));
    const executionOptions = record.registration.projector
      ? Object.freeze({
        signal,
        callId,
        ...(callerCurrent ? { assertCurrent: callerCurrent } : {}),
        ...(onProgress ? { onProgress } : {}),
        ...(record.executionContext ? { inputProjectionContext: record.executionContext } : {}),
      })
      : opts === undefined || projectionProperty(opts, 'inputProjectionContext') === undefined
        ? opts
        : Object.freeze({ signal, callId, ...(onProgress ? { onProgress } : {}) });
    // The claim: the one complete verification immediately before the body.
    assertPreparationCurrent(state, record);
    record.claimed = true;
    const capturedRecord = record;
    record.executionCurrent = () => {
      if (!capturedRecord.claimed || !capturedRecord.executionStarted) throw new ToolInputProjectionError('stale');
      assertCapturedIdentity(state, capturedRecord);
      assertProjectionSignal(signal);
      assertProjectionCurrent(capturedRecord.captureCurrent);
      assertProjectionCurrent(capturedRecord.registration.assertCurrent);
      assertProjectionCurrent(callerCurrent, effectiveArgs);
      assertCapturedIdentity(state, capturedRecord);
      assertProjectionSignal(signal);
    };
    if (record.resultPublication === 'read-only') {
      assertReadPublication = () => {
        assertProjectionCurrent(callerCurrent, effectiveArgs);
        assertCapturedIdentity(state, capturedRecord, true);
        assertProjectionSignal(signal);
      };
    }
    retireExecution = activateProjectionExecution(record.executionContext, effectiveArgs, signal);
    if (executionOptions) ordinaryCallRegistries.set(executionOptions, registry);
    // A separately dispatched call owns its own execution scope. Background
    // agents must not inherit the completed spawning tool's body proof.
    const result = await executingContext.run(undefined, () => applyIntrinsic(capturedRecord.executor, capturedRecord.tool, [effectiveArgs, executionOptions]));
    assertProjectionCurrent(callerCurrent, effectiveArgs);
    retireExecution();
    retireExecution = undefined;
    const toolResult = { ...result, callId };
    if (repairResult.warnings && repairResult.warnings.length > 0) {
      toolResult.warnings = [...(toolResult.warnings ?? []), ...repairResult.warnings];
    }
    annotateRepairs(toolResult, repairResult.repaired ? repairResult.repairs : [], repairResult.unknownParameters ?? [], signal);
    const ingest = mcpResultIngest(name, effectiveArgs, toolResult);
    if (ingest) getProcessUntrustedContentLedger().record(ingest);
    outcome = toolResult;
    return toolResult;
  } catch (err) {
    if (err instanceof ToolInputProjectionError) {
      if (err.problem === 'cancelled' && state.registrations.get(name)?.projector === undefined) {
        throw new ToolError('the judgment call was cancelled', name, { cause: new JudgmentError('aborted', 'the judgment call was cancelled') });
      }
      throw err;
    }
    const message = summarizeError(err);
    throw new ToolError(message, name, err instanceof Error ? { cause: err } : undefined);
  } finally {
    if (record) record.executionCurrent = undefined;
    retireExecution?.();
    try {
      if (record) {
        try { await releaseCapture(record); }
        catch (error) {
          // Owner cleanup failing after the body finished does not undo what the body did; a thrown failure would make the caller repeat it.
          if (outcome === undefined || assertReadPublication !== undefined) throw error;
          logger.warn('Tool cleanup failed after the tool finished', { tool: name, error: summarizeError(error) });
          return {
            ...outcome,
            warnings: [
              ...(outcome.warnings ?? []),
              'The tool ran and its result is reported, but cleaning up after it failed. Its effect was applied; do not repeat the call.',
            ],
          };
        }
      }
      assertReadPublication?.();
    } finally {
      assertReadPublication = undefined;
    }
  }
}

/** Original non-projected execute path; never used by a required projector. */
async function executeOrdinary(
  host: ToolRegistryDispatchHost,
  callId: string,
  name: string,
  tool: Tool,
  args: Record<string, unknown>,
  opts?: ToolExecuteOptions,
): Promise<ToolResult> {
  const signal = opts?.signal;
  const assertCurrent = opts === undefined ? undefined : projectionFunction<(args?: Record<string, unknown>) => void>(projectionProperty(opts, 'assertCurrent'));
  assertProjectionCurrent(assertCurrent);
  try {
    const repair = await repairToolCall(name, args, tool.definition, signal);
    if (signal?.aborted) throw new JudgmentError('aborted', 'the judgment call was cancelled');
    assertProjectionCurrent(assertCurrent);
    const effectiveArgs = repair.repaired ? repair.fixed : args;
    // The new projection-context field is owner-only, even on a legacy call.
    const onProgress = opts === undefined ? undefined : projectionFunction<(note?: string) => void>(projectionProperty(opts, 'onProgress'));
    const executionOptions = assertCurrent
      ? Object.freeze({ signal, callId, assertCurrent, ...(onProgress ? { onProgress } : {}) })
      : opts === undefined || projectionProperty(opts, 'inputProjectionContext') === undefined
        ? opts
        : Object.freeze({ signal, callId, ...(onProgress ? { onProgress } : {}) });
    assertProjectionCurrent(assertCurrent, effectiveArgs);
    if (executionOptions) ordinaryCallRegistries.set(executionOptions, host.registry);
    // A call the owner approved in person on a channel request's card runs as the owner's own call (security/turn-input-party.ts
    // `runAsOwnerDirectedCall`): its command is not held to the read-only sandbox of a turn on someone else's input.
    const result = await runAsOwnerDirectedCall(
      isOwnerDirectedAdmission(assertCurrent),
      () => executingContext.run(undefined, () => tool.execute(effectiveArgs, executionOptions)),
    );
    assertProjectionCurrent(assertCurrent, effectiveArgs);
    const toolResult = { ...result, callId };
    if (repair.warnings?.length) toolResult.warnings = [...(toolResult.warnings ?? []), ...repair.warnings];
    annotateRepairs(toolResult, repair.repaired ? repair.repairs : [], repair.unknownParameters ?? [], signal);
    const ingest = mcpResultIngest(name, effectiveArgs, toolResult);
    if (ingest) getProcessUntrustedContentLedger().record(ingest);
    return toolResult;
  } catch (error) {
    throw new ToolError(summarizeError(error), name, error instanceof Error ? { cause: error } : undefined);
  }
}

/**
 * Tells the model what the registry changed in its call (repaired arguments) and
 * which arguments were ignored, on every execution path. A cancelled or aborted
 * call carries no note.
 */
export function annotateRepairs(
  result: { output?: string | undefined; cancelled?: boolean | undefined },
  repairs: readonly string[],
  unknownParameters: readonly string[],
  signal?: AbortSignal,
): void {
  if (result.cancelled || signal?.aborted) return;
  if (repairs.length > 0) {
    const note = `[Auto-repaired: ${repairs.join(', ')}]`;
    result.output = withRepairNote(result.output, note, repairs);
  }
  if (unknownParameters.length > 0) result.output = withParameterWarnings(result.output, unknownParameters);
}

/** A JSON object result gains a leading `auto_repaired` field so its parsers keep working; other results get a first line. */
function withRepairNote(output: string | undefined, note: string, repairs: readonly string[]): string {
  if (typeof output !== 'string') return note;
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ auto_repaired: [...repairs], ...parsed as Record<string, unknown> });
    }
  } catch {
    // Not JSON: fall through to a text line.
  }
  return `${note}\n${output}`;
}

/**
 * Tells the model which arguments were ignored. A JSON object result gains a
 * leading `parameter_warnings` field so parsers of the result keep working;
 * other results get a first line.
 */
function withParameterWarnings(output: string | undefined, warnings: readonly string[]): string {
  if (typeof output === 'string') {
    try {
      const parsed: unknown = JSON.parse(output);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify({ parameter_warnings: [...warnings], ...parsed as Record<string, unknown> });
      }
    } catch {
      // Not JSON: fall through to a text line.
    }
    return `[Ignored parameters: ${warnings.join(' ')}]\n${output}`;
  }
  return `[Ignored parameters: ${warnings.join(' ')}]`;
}
