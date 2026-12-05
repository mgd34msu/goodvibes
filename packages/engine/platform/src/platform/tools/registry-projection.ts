import { isDeepStrictEqual, types as nodeTypes } from 'node:util';
import { createSharedRegexTester, judgmentPort, type SharedRegexTester } from '@goodvibes/engine/errors';
import { firstJsonSchemaFailureAsync } from '@goodvibes/engine/transport-http';
import { JudgmentError, type JudgmentPort } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { endDecisionPhaseWithoutModel, isClassicOperation } from '../runtime/decision-policy.js';
import { ToolError } from '../types/errors.js';
import type { ToolDefinition } from '../types/tools.js';
import { consumeRepairTruthObservations, repairToolCall } from './auto-repair.js';
import { recordDecisionTruth } from '../runtime/judge.js';
import {
  ToolInputProjectionError,
  assertProjectionCurrent,
  assertProjectionSignal,
  captureAdmissionEvidence,
  captureProjectionArgs,
  captureProjectionStructure,
  captureSettingsAdmissionEvidence,
  captureSettingsMutation,
  combineProjectionSignals,
  projectionContext,
  projectionFunction,
  projectionProperty,
  projectionSignal,
  type ProjectedToolCall,
  type ToolAdmissionEvidence,
  type ToolInputProjectionOptions,
  type ToolInputProjectionResult,
  type ToolOwnedAdmissionEvidence,
  type ToolPreparedSettingsMutation,
} from './input-projection.js';
import { captureNativeReferenceProjection } from './native-reference-projection.js';
import { ToolInputError, UnknownPreparedToolError } from './preparation-error.js';
import {
  TOOL_SCHEMA_PATTERN_DEADLINE_MS,
  applyIntrinsic,
  preparationData,
  type CapturedDefinition,
  type CapturedProjection,
  type PreparedExecution,
  type PreparedToolCall,
  type ProjectionRegistration,
  type ToolRegistryProjectionState,
} from './registry-types.js';

/** Capture/project before conversation storage, repair, or any ordinary judgment. */
export async function projectCall(
  state: ToolRegistryProjectionState,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  opts?: ToolInputProjectionOptions,
): Promise<ProjectedToolCall> {
  const signal = opts === undefined ? undefined : projectionSignal(projectionProperty(opts, 'signal'));
  const captureCurrent = opts === undefined ? undefined : projectionFunction<() => void>(projectionProperty(opts, 'assertCurrent'));
  assertProjectionSignal(signal);
  const reused = state.projectedArgs.get(args);
  if (reused) {
    if (reused.call.callId !== callId || reused.call.name !== name) throw new ToolInputProjectionError('binding-changed');
    try { assertProjectionCurrent(captureCurrent); }
    catch (error) { if (reused.registration.projector) throw new ToolInputProjectionError('stale'); throw error; }
    assertCaptured(state, reused, true);
    return reused.call;
  }
  const registration = state.registrations.get(name);
  if (!registration) {
    captureProjectionArgs(args, name);
    throw new UnknownPreparedToolError(name);
  }
  if (registration.projector === null) throw new ToolInputProjectionError('unconfigured');
  const captured = registration.captureNativeReferences ? captureProjectionStructure(args) : captureProjectionArgs(args, name);
  const { executor, definition, raw: rawDefinition, revision: definitionRevision } = capturedDefinition(state, registration, name);
  const combined = combineProjectionSignals(signal, registration.signal);
  const skeleton = {
    registration,
    tool: registration.tool,
    executor,
    definition,
    rawDefinition,
    definitionRevision,
    captureCurrent,
    preparationGuards: { callbacks: new Set<() => void>(), revision: 0 },
    executionStarted: false,
    signal: combined,
    assertCurrent: undefined,
    assertRepairedArgs: undefined,
    release: undefined,
    executionContext: undefined,
    admissionEvidence: undefined,
    settingsMutation: undefined,
    resultPublication: undefined,
    released: false,
    claimed: false,
  };
  const provisional: CapturedProjection = {
    ...skeleton,
    call: Object.freeze({
      callId,
      name,
      args: Object.freeze({}),
      schemaRevision: definitionRevision,
      projectionRevision: registration.revision,
    }),
  };
  let capturedRecord: CapturedProjection | undefined;
  // An owner may retain this restriction through its actual tool body. A
  // preparation guard expires at claim; the exact execution takes its place.
  const assertProjectorCurrent = () => {
    if (capturedRecord?.executionCurrent) return capturedRecord.executionCurrent();
    if (capturedRecord?.claimed || capturedRecord?.released) throw new ToolInputProjectionError('stale');
    assertCaptured(state, provisional, true);
    if (capturedRecord) assertCapturedIdentity(state, capturedRecord);
  };
  let release: (() => Promise<void>) | undefined;
  try {
    let projected = captured;
    let nativeCurrent: (() => void) | undefined;
    let nativeAssertArgs: ((args: Record<string, unknown>) => void) | undefined;
    let nativeSchemaArgs: ((args: Record<string, unknown>) => Record<string, unknown>) | undefined;
    let nativeReferenceContext: object | undefined;
    if (registration.captureNativeReferences) {
      const native: unknown = applyIntrinsic(registration.captureNativeReferences, registration.projector, [Object.freeze({
        callId,
        name,
        args: captured,
        signal: combined,
        assertCurrent: assertProjectorCurrent,
      })]);
      if (native !== undefined) {
        if (!native || typeof native !== 'object' || nodeTypes.isProxy(native)) throw new ToolInputProjectionError('invalid');
        if (nodeTypes.isPromise(native)) { assertProjectionCurrent(() => native); throw new ToolInputProjectionError('invalid'); }
        release = projectionFunction<() => Promise<void>>(projectionProperty(native, 'release'));
        const binding = captureNativeReferenceProjection(native, captured, name);
        projected = binding.args;
        nativeCurrent = binding.assertCurrent;
        nativeAssertArgs = binding.assertArgs;
        nativeSchemaArgs = binding.schemaArgs;
        nativeReferenceContext = binding.executionContext;
      } else {
        projected = captureProjectionArgs(captured, name);
      }
    }
    let resultSignal: AbortSignal | undefined;
    let assertCurrent: (() => void) | undefined;
    let assertRepairedArgs: ((args: Record<string, unknown>) => void) | undefined;
    let executionContext: object | undefined = nativeReferenceContext;
    let admissionEvidence: ToolOwnedAdmissionEvidence | undefined;
    let settingsMutation: ToolPreparedSettingsMutation | undefined;
    let resultPublication: 'read-only' | undefined;
    if (registration.projector && registration.project) {
      const result: ToolInputProjectionResult = await applyIntrinsic(registration.project, registration.projector, [Object.freeze({
        callId,
        name,
        args: projected,
        signal: combined,
        assertCurrent: assertProjectorCurrent,
        ...(nativeReferenceContext ? { nativeReferenceContext } : {}),
      })]);
      if (!result || typeof result !== 'object' || nodeTypes.isProxy(result)) throw new ToolInputProjectionError('invalid');
      const projectedRelease = projectionFunction<() => Promise<void>>(projectionProperty(result, 'release'));
      const nativeRelease = release;
      release = nativeRelease && projectedRelease ? async () => {
        const results = await Promise.allSettled([Promise.resolve().then(nativeRelease), Promise.resolve().then(projectedRelease)]);
        if (results.some(entry => entry.status === 'rejected')) throw new ToolInputProjectionError('unavailable');
      } : projectedRelease ?? nativeRelease;
      const status = projectionProperty(result, 'status');
      if (status === 'held') throw new ToolInputProjectionError('held');
      if (status !== 'projected') throw new ToolInputProjectionError('invalid');
      projected = captureProjectionArgs(projectionProperty(result, 'args'), name);
      nativeAssertArgs?.(projected);
      resultSignal = projectionSignal(projectionProperty(result, 'signal'));
      const projectedCurrent = projectionFunction<() => void>(projectionProperty(result, 'assertCurrent'));
      assertCurrent = nativeCurrent ? () => {
        assertProjectionCurrent(nativeCurrent);
        assertProjectionCurrent(projectedCurrent);
        assertProjectionCurrent(nativeCurrent);
      } : projectedCurrent;
      const projectedRepairedArgs = projectionFunction<(args: Record<string, unknown>) => void>(projectionProperty(result, 'assertRepairedArgs'));
      const originalProjected = projected;
      assertRepairedArgs = nativeAssertArgs ? effective => {
        nativeAssertArgs(effective);
        if (projectedRepairedArgs) assertProjectionCurrent(projectedRepairedArgs, effective);
        else if (!isDeepStrictEqual(captureOwnedJson(effective), captureOwnedJson(originalProjected))) {
          throw new ToolInputProjectionError('binding-changed');
        }
        nativeAssertArgs(effective);
      } : projectedRepairedArgs;
      const projectedContext = projectionContext(projectionProperty(result, 'executionContext'));
      if (nativeReferenceContext && projectedContext && nativeReferenceContext !== projectedContext) {
        throw new ToolInputProjectionError('binding-changed');
      }
      executionContext = projectedContext ?? nativeReferenceContext;
      admissionEvidence = captureAdmissionEvidence(projectionProperty(result, 'admissionEvidence'));
      const settingsEvidence = captureSettingsAdmissionEvidence(projectionProperty(result, 'settingsAdmissionEvidence'));
      if (admissionEvidence && settingsEvidence) throw new ToolInputProjectionError('invalid');
      admissionEvidence ??= settingsEvidence;
      settingsMutation = captureSettingsMutation(projectionProperty(result, 'settingsMutation'));
      if (settingsMutation && admissionEvidence?.kind !== 'agent-settings') throw new ToolInputProjectionError('invalid');
      const publication = projectionProperty(result, 'resultPublication');
      if (publication !== undefined && publication !== 'read-only') throw new ToolInputProjectionError('invalid');
      if (publication === 'read-only') {
        // Mixed state tools can resolve an invocation to a read in their
        // trusted projector. Explicit execution/write and owned mutations cannot opt in.
        if (settingsMutation || admissionEvidence?.kind === 'agent-settings'
          || definition.sideEffects?.some(effect => effect !== 'read_fs' && effect !== 'network' && effect !== 'state')) {
          throw new ToolInputProjectionError('invalid');
        }
        resultPublication = publication;
      }
    }
    const call = Object.freeze({
      callId,
      name,
      args: projected,
      schemaRevision: definitionRevision,
      projectionRevision: registration.revision,
    });
    const record: CapturedProjection = {
      ...skeleton,
      call,
      signal: combineProjectionSignals(combined, resultSignal),
      assertCurrent,
      nativeCurrent,
      nativeSchemaArgs,
      assertRepairedArgs,
      release,
      executionContext,
      admissionEvidence,
      settingsMutation,
      resultPublication,
    };
    capturedRecord = record;
    assertCaptured(state, record, true);
    state.projections.set(call, record);
    state.projectedArgs.set(call.args, record);
    return call;
  } catch (error) {
    if (release) await cleanupProjection(release);
    if (error instanceof ToolInputProjectionError) throw error;
    if (registration.projector) throw new ToolInputProjectionError('unavailable');
    throw error;
  }
}

/**
 * The definition calls of this registration are prepared against. It is
 * captured (screened and copied) once per definition object and reused while
 * the tool keeps that object and executor; a tool that replaces its
 * definition between calls (the Agent compacts descriptions after
 * registration) is captured again, keeping its revision when unchanged.
 */
function capturedDefinition(
  state: ToolRegistryProjectionState,
  registration: ProjectionRegistration,
  name: string,
): CapturedDefinition {
  const known = state.definitionRevisions.get(registration);
  if (known && registration.tool.definition === known.raw && registration.tool.execute === known.executor) return known;
  const { executor, definition, rawDefinition } = preparationData(registration.tool, name);
  const revision = known && isDeepStrictEqual(known.definition, definition)
    ? known.revision
    : `tool-schema-${(++state.definitionSequence).toString(36)}`;
  const captured: CapturedDefinition = Object.freeze({ raw: rawDefinition, executor, definition, revision });
  state.definitionRevisions.set(registration, captured);
  return captured;
}

/** Live owner callbacks run only before admission, never in the post-claim tail. */
export function assertProjected(state: ToolRegistryProjectionState, call: ProjectedToolCall): void {
  const record = state.projections.get(call);
  if (!record) throw new ToolInputProjectionError('invalid');
  assertCaptured(state, record, true);
}

/** Callback-free final check for consumers composing several projected alternatives. */
export function assertProjectedSnapshot(state: ToolRegistryProjectionState, call: ProjectedToolCall): void {
  const record = state.projections.get(call);
  if (!record) throw new ToolInputProjectionError('invalid');
  assertCaptured(state, record, false);
}

/** Idempotent resource release; refusal and callers that never execute must await it too. */
export async function releaseProjected(state: ToolRegistryProjectionState, call: ProjectedToolCall): Promise<void> {
  const record = state.projections.get(call);
  if (!record) throw new ToolInputProjectionError('invalid');
  return releaseCapture(record);
}

async function cleanupProjection(release: () => Promise<void>): Promise<void> {
  try { await release(); } catch { throw new ToolInputProjectionError('unavailable'); }
}

export function releaseCapture(record: CapturedProjection): Promise<void> {
  if (record.releasePromise) return record.releasePromise;
  record.released = true;
  // Publish the shared completion before invoking owner cleanup (which may reenter).
  record.releasePromise = Promise.resolve().then(async () => {
    if (record.release) await cleanupProjection(record.release);
  });
  return record.releasePromise;
}

/** With callbacks=false this checks only owned data, descriptors and intrinsic signals. */
function assertCaptured(state: ToolRegistryProjectionState, record: CapturedProjection, callbacks: boolean): void {
  if (record.claimed) throw new ToolInputProjectionError('stale');
  assertCapturedIdentity(state, record);
  if (callbacks) {
    try {
      assertProjectionCurrent(record.captureCurrent);
      assertProjectionCurrent(record.registration.assertCurrent);
      assertProjectionCurrent(record.assertCurrent);
    } catch (error) {
      if (record.registration.projector) throw new ToolInputProjectionError('stale');
      throw error;
    }
    assertCaptured(state, record, false);
  }
}

/** Registration and owned lifetime checks also valid after the one-use claim. */
export function assertCapturedIdentity(
  state: ToolRegistryProjectionState,
  record: CapturedProjection,
  afterRelease = false,
): void {
  const { registration, call } = record;
  if (record.released && !afterRelease) throw new ToolInputProjectionError('released');
  if (state.registrations.get(call.name) !== registration || state.tools.get(call.name) !== record.tool) {
    throw new ToolInputProjectionError('stale');
  }
  // The call runs on the definition captured when it was projected: a tool
  // that replaced its definition or executor since then is a different tool.
  if (record.tool.definition !== record.rawDefinition || record.tool.execute !== record.executor) {
    throw new ToolInputProjectionError('stale');
  }
  if (registration.projector && (projectionProperty(registration.projector, 'project') !== registration.project
    || projectionProperty(registration.projector, 'captureNativeReferences') !== registration.captureNativeReferences
    || projectionProperty(registration.projector, 'assertCurrent') !== registration.assertCurrent
    || projectionProperty(registration.projector, 'signal') !== registration.signal)) {
    throw new ToolInputProjectionError('stale');
  }
  assertProjectionSignal(record.signal);
}

/** Stage guards can inspect a catalog containing this projection. Keep them out of assertProjected. */
export function assertPreparationCurrent(state: ToolRegistryProjectionState, record: CapturedProjection): void {
  assertProjectionSignal(record.preparationSignal);
  assertCaptured(state, record, true);
  try { for (const guard of record.preparationGuards.callbacks) assertProjectionCurrent(guard); }
  catch (error) { if (record.registration.projector) throw new ToolInputProjectionError('stale'); throw error; }
  assertCaptured(state, record, false);
  assertProjectionSignal(record.preparationSignal);
}

export function repairPort(record: CapturedProjection, ids: string[], inner?: JudgmentPort): JudgmentPort {
  // Native repairs do not borrow a supplied transport's metadata or recorder.
  // With no decision model in use repair's no-model path never asks this port, so nothing is looked up;
  // an ask made after the operation moved to no decision model ends the phase before any request.
  // Preserve the installed recorder without requiring a port for calls needing no repair.
  let captured = inner;
  if (!captured && !isClassicOperation()) {
    try { captured = judgmentPort('tools.input-projection.repair'); } catch { /* Lazily fail if a reading is needed. */ }
  }
  const port = () => captured ??= judgmentPort('tools.input-projection.repair');
  return {
    get model() { return port().model; },
    ...(captured?.recorder ? { recorder: captured.recorder } : {}),
    async ask(request) {
      const prior = request.beforeAttempt;
      assertProjectionSignal(record.preparationSignal);
      // An operation that moved to no decision model ends repair's reading phase: the no-model repair path finishes the call.
      endDecisionPhaseWithoutModel('tool argument repair');
      // The call is verified once its preparation ends; here only its signal stops a request for a cancelled call.
      const result = await port().ask({
        ...request,
        beforeAttempt() {
          assertSynchronousJudgmentGuard(() => prior?.());
          assertProjectionSignal(record.preparationSignal);
          endDecisionPhaseWithoutModel('tool argument repair');
        },
      });
      if (inner && !result.decisionId) throw new JudgmentError('unrecorded', 'argument repair has no recorded provenance');
      if (result.decisionId) ids.push(result.decisionId);
      return result;
    },
  };
}

export function repairProjection(record: CapturedProjection, effective: Record<string, unknown>): void {
  if (record.registration.projector) {
    if (record.assertRepairedArgs) {
      try { assertProjectionCurrent(record.assertRepairedArgs, effective); } catch { throw new ToolInputProjectionError('binding-changed'); }
    } else if (!isDeepStrictEqual(captureOwnedJson(effective), captureOwnedJson(record.call.args))) {
      throw new ToolInputProjectionError('binding-changed');
    }
  }
}

/**
 * Patterns in tool schemas the product did not write (MCP and plugin tools)
 * run in one isolated worker kept for this registry, never on this thread
 * and never in a worker started per call.
 */
function schemaPatternTester(state: ToolRegistryProjectionState): SharedRegexTester {
  return state.patternTester ??= createSharedRegexTester({
    operation: 'tool schema pattern',
    timeoutMs: TOOL_SCHEMA_PATTERN_DEADLINE_MS,
  });
}

/** Own and repair before permission; no repair is permitted after admission. */
export async function prepareCall(
  state: ToolRegistryProjectionState,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  opts?: ToolInputProjectionOptions & { readonly port?: JudgmentPort },
): Promise<PreparedToolCall> {
  const projection = await projectCall(state, callId, name, args, opts);
  const record = state.projections.get(projection)!;
  const stageGuard = opts === undefined ? undefined : projectionFunction<() => void>(projectionProperty(opts, 'assertCurrent'));
  if (stageGuard && stageGuard !== record.captureCurrent && !record.preparationGuards.callbacks.has(stageGuard)) {
    record.preparationGuards.callbacks.add(stageGuard);
    record.preparationGuards.revision++;
  }
  const signal = combineProjectionSignals(
    record.signal,
    record.preparationSignal,
    opts === undefined ? undefined : projectionSignal(projectionProperty(opts, 'signal')),
  );
  record.preparationSignal = signal;
  try {
    record.preparation ??= prepareProjection(
      state,
      record,
      signal,
      opts === undefined ? undefined : projectionProperty(opts, 'port') as JudgmentPort | undefined,
    );
    const prepared = await record.preparation;
    assertProjectionSignal(signal);
    assertPreparationCurrent(state, record);
    return prepared;
  } catch (error) {
    await releaseCapture(record);
    throw error;
  }
}

async function prepareProjection(
  state: ToolRegistryProjectionState,
  record: CapturedProjection,
  signal: AbortSignal | undefined,
  port: JudgmentPort | undefined,
): Promise<PreparedToolCall> {
  const projection = record.call;
  const { callId, name } = projection;
  const ids: string[] = [];
  try {
    const repair = await repairToolCall(name, projection.args, record.definition, signal, repairPort(record, ids, port));
    assertProjectionSignal(signal);
    const effective = captureProjectionArgs(repair.repaired ? repair.fixed : projection.args, name);
    repairProjection(record, effective);
    const schemaArgs = record.nativeSchemaArgs ? record.nativeSchemaArgs(effective) : effective;
    const schemaFailure = await firstJsonSchemaFailureAsync(record.definition.parameters, schemaArgs, {
      signal,
      isolatedTester: schemaPatternTester(state),
    });
    const repairObservations = consumeRepairTruthObservations(repair);
    if (repairObservations.length > 0) {
      for (const obs of repairObservations) {
        const failedThisKey = schemaFailure !== undefined
          && (schemaFailure.path === `$.${obs.key}` || schemaFailure.path.startsWith(`$.${obs.key}.`) || schemaFailure.path.startsWith(`$.${obs.key}[`));
        if (schemaFailure === undefined || failedThisKey) {
          recordDecisionTruth(obs.decisionId, {
            source: 'outcome',
            checks: [{
              fixture: obs.fixture,
              aspect: obs.aspect,
              expected: failedThisKey ? 'invalid' : obs.got,
              got: obs.got,
              correct: !failedThisKey,
              signal: obs.signal,
              outcome: obs.outcome,
              answers: obs.answers,
            }],
          }, { ...(port ? { port } : {}), site: obs.site });
        }
      }
    }
    // The model is told the field, what it sent and what is accepted; the value itself only
    // for a word outside a fixed list, where the type alone does not say what was wrong.
    if (schemaFailure) {
      throw new ToolInputError(
        name,
        schemaFailure,
        /^(?:one of |")/.test(schemaFailure.expected) ? valueAtSchemaPath(schemaArgs, schemaFailure.path) : undefined,
        repair.repaired ? repair.repairs : [],
      );
    }
    const call = Object.freeze({
      callId,
      name,
      args: effective,
      schemaRevision: record.definitionRevision,
      judgmentDecisionIds: Object.freeze(ids),
    });
    state.prepared.set(call, {
      tool: record.tool,
      executor: record.executor,
      definitionRevision: record.definitionRevision,
      warnings: [...(repair.warnings ?? [])],
      repairs: repair.repaired ? [...repair.repairs] : [],
      unknownParameters: [...(repair.unknownParameters ?? [])],
      projection: record,
      claimed: false,
    });
    assertPrepared(state, call);
    return call;
  } catch (error) {
    await releaseCapture(record);
    throw error;
  }
}

/** Synchronous registration/snapshot check, suitable for the last admission boundary. */
export function assertPrepared(state: ToolRegistryProjectionState, call: PreparedToolCall): void {
  const record = state.prepared.get(call);
  if (!record || record.claimed || state.tools.get(call.name) !== record.tool) {
    throw new ToolError('Prepared tool registration is stale or already claimed', call.name);
  }
  assertCaptured(state, record.projection, false);
  assertProjectionSignal(record.projection.preparationSignal);
}

/** Authenticate the exact prepared handle before exposing registration-owned facts. */
export function readPreparedAdmissionEvidence(
  state: ToolRegistryProjectionState,
  call: PreparedToolCall,
): ToolAdmissionEvidence | undefined {
  assertPrepared(state, call);
  const evidence = state.prepared.get(call)!.projection.admissionEvidence;
  return evidence?.kind === 'agent-read' ? evidence : undefined;
}

/** The common owner reads both closed backend fact variants without changing the legacy READ accessor. */
export function readPreparedOwnedAdmissionEvidence(
  state: ToolRegistryProjectionState,
  call: PreparedToolCall,
): ToolOwnedAdmissionEvidence | undefined {
  assertPrepared(state, call);
  return state.prepared.get(call)!.projection.admissionEvidence;
}

/** Read-only status belongs to the captured registration, never to caller arguments. */
export function isPreparedReadOnly(state: ToolRegistryProjectionState, call: PreparedToolCall): boolean {
  assertPrepared(state, call);
  return state.prepared.get(call)!.projection.resultPublication === 'read-only';
}

/** The captured registration's definition: the facts the gate classifies a call by. */
export function readPreparedDefinition(state: ToolRegistryProjectionState, call: PreparedToolCall): ToolDefinition {
  assertPrepared(state, call);
  return state.prepared.get(call)!.tool.definition;
}

/** Opaque backend binding, never part of the serializable permission evidence. */
export function readPreparedSettingsMutation(
  state: ToolRegistryProjectionState,
  call: PreparedToolCall,
): ToolPreparedSettingsMutation | undefined {
  assertPrepared(state, call);
  return state.prepared.get(call)!.projection.settingsMutation;
}

export function assertExecuting(
  state: ToolRegistryProjectionState,
  call: PreparedToolCall,
  record: PreparedExecution,
): void {
  if (state.prepared.get(call) !== record || !record.claimed || !record.projection.claimed
    || !record.projection.executionStarted) {
    throw new ToolInputProjectionError('stale');
  }
  assertCapturedIdentity(state, record.projection);
  assertProjectionSignal(record.projection.preparationSignal);
}

/** The scalar the model sent at a `$`-rooted validator path, quoted and shortened; undefined for anything else. */
function valueAtSchemaPath(args: Record<string, unknown>, path: string): string | undefined {
  let value: unknown = args;
  for (const step of path.replace(/^\$/, '').match(/\.[^.[]+|\[\d+\]/g) ?? []) {
    if (value === null || typeof value !== 'object') return undefined;
    const key = step.startsWith('[') ? Number(step.slice(1, -1)) : step.slice(1);
    value = (value as Record<string | number, unknown>)[key];
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return undefined;
  return JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value);
}
