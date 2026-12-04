import { judgmentPort } from '@goodvibes/engine/errors';
import { JudgmentError, type JudgmentPort } from '@goodvibes/judgment';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import type { PreparedConfigMutationTransition } from '../config/manager.js';
import { classifyCall, hostDecidesCall, outsideFolderCall, ownerOnlyCause } from '../gate/classify.js';
import { currentExecutionModeOwner } from '../gate/execution-context.js';
import { captureJsonEntry, captureOwnedJson } from '../gate/judgment-input.js';
import { callShellTexts } from '../gate/never-run.js';
import { effectivePermissionMode, presetForMode } from '../gate/presets.js';
import { effectPermittedForProvenance } from '../gate/surface-authority.js';
import { getProcessUntrustedContentLedger } from '../security/untrusted-content.js';
import { assertProjectionCurrent, projectionFunction, projectionProperty, ToolInputProjectionError, type ToolPreparedSettingsMutation } from '../tools/input-projection.js';
import type { PreparedToolCall, ToolExecutionEffect, ToolRegistry } from '../tools/registry.js';
import { analyzePermissionRequest } from './analysis.js';
import type { AutonomousChoiceProjection } from './autonomous-input-projection.js';
import { assertAutonomousData, captureCurrentAutonomousChoices, captureCurrentAutonomousSourceFrame, type AutonomousToolChoices, type AutonomousToolSource } from './autonomous.js';
import { projectOfDecision } from './call-project.js';
import { assertPermissionActive, awaitPermission } from './cancellation.js';
import { readExternalRequestEvidence } from './external-request-evidence.js';
import {
  assertSelectedModeCurrent,
  capturePermissionConfiguration,
  decisionModelWorks,
  failureAware,
  ownerMode,
  permissionConfigOwners,
  steady,
} from './manager-config.js';
import {
  askedByOwnerRule,
  autonomousWorkspaceConstraint,
  buildCallFacts,
  callSubjects,
  capabilityCommandsOf,
  directoryHere,
  getCategory,
  ownerOnlyFacts,
  policyResultOf,
  sameSource,
  sourceFingerprint,
  withOwnerAsk,
} from './manager-facts.js';
import { neverRunMatch, neverRunResult, refusedSinceAsked, ruleFactOf } from './manager-rules.js';
import { assessExecutionSafety, noteJevDecision } from './manager-safety.js';
import {
  RETIRED_CLAIM_RETENTION,
  sessionOfCheck,
  type AuthorityRevisions,
  type AutonomousPermissionAdmission,
  type AutonomousPermissionOptions,
  type AutonomousPermissionOwner,
  type ManagerDependencies,
  type ManagerSharedState,
  type PermissionConfigSnapshot,
} from './manager-types.js';

export interface RawAutonomousNestedOwner {
  readonly manager: object;
  readonly source: AutonomousToolSource;
  readonly decoratePort: AutonomousPermissionOptions['decoratePort'];
  readonly sessionId: string | undefined;
}

interface AuthenticAutonomousAdmission {
  readonly issuer: object;
  readonly registry?: ToolRegistry | undefined;
  readonly call?: PreparedToolCall | undefined;
  readonly claim: () => void;
  readonly assertCurrent: () => void;
  readonly assertWorkspace: () => void;
  readonly assertEffect: (effect: ToolExecutionEffect) => void;
  /** The owner approved this call in person on a channel request's card: it runs as the owner's own call (`isOwnerDirectedAdmission`). */
  readonly ownerDirected?: true | undefined;
  readonly nestedOwner: RawAutonomousNestedOwner;
  readonly settingsBinding?: ToolPreparedSettingsMutation | undefined;
  readonly nestedSettingsBindings: Set<ToolPreparedSettingsMutation>;
  readonly parents: Set<AuthenticAutonomousAdmission>;
  readonly assertConfigTransition?: ((binding: ToolPreparedSettingsMutation, transition: PreparedConfigMutationTransition) => void) | undefined;
  readonly completeConfigTransition: (binding: ToolPreparedSettingsMutation, transition: PreparedConfigMutationTransition) => void;
  readonly settingsPresentation?: Readonly<{ previous: unknown; current: unknown }> | undefined;
  consumed: boolean;
  externalPhase?: 'claiming' | 'active' | 'closed';
  externalChecking?: boolean;
}

// Only this manager can issue a current, single-use tool execution admission.
// Public admission objects and claim callbacks are not themselves capabilities.
const authenticAutonomousAdmissions = new WeakMap<AutonomousPermissionAdmission, AuthenticAutonomousAdmission>();
const authenticConfigTransitions = new WeakMap<() => void, NonNullable<AuthenticAutonomousAdmission['assertConfigTransition']>>();
const consumedAdmissionRecords = new WeakMap<() => void, AuthenticAutonomousAdmission>();
const workspaceConstraints = new WeakMap<() => void, () => void>();
const effectConstraints = new WeakMap<() => void, (effect: ToolExecutionEffect) => void>();
const ownerDirectedGuards = new WeakSet<() => void>();
const nestedOwners = new WeakMap<() => void, RawAutonomousNestedOwner>();
const settingsPresentations = new WeakMap<() => void, Readonly<{ previous: unknown; current: unknown }>>();

/** @internal Whether the consumed admission behind this call's guard was the owner's approval of a channel request, given in person. */
export function isOwnerDirectedAdmission(guard: (() => void) | undefined): boolean {
  return guard !== undefined && ownerDirectedGuards.has(guard);
}

/** Consume a recorded native protocol act once, without creating a tool-body capability. */
export function claimExternalAdmissionInternal(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: object,
  effect: ToolExecutionEffect | 'read' = 'write',
): void {
  const record = authenticAutonomousAdmissions.get(admission);
  if (!record || record.issuer !== expectedIssuer || record.registry || record.call || record.consumed) throw new ToolInputProjectionError('held');
  record.consumed = true; record.externalPhase = 'claiming';
  try {
    record.claim(); record.assertCurrent();
    if (effect !== 'read') record.assertEffect(effect);
    if (record.externalPhase !== 'claiming') throw new ToolInputProjectionError('stale');
    record.externalPhase = 'active';
  } catch (error) { record.externalPhase = 'closed'; throw error; }
}

/** Only the authentic consumed external act retains its original live authority. */
export function assertCurrentExternalAdmissionInternal(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: object,
  effect: ToolExecutionEffect | 'read' = 'write',
): void {
  const record = authenticAutonomousAdmissions.get(admission);
  if (!record || record.issuer !== expectedIssuer || record.registry || record.call
    || !record.consumed || record.externalPhase !== 'active') throw new ToolInputProjectionError('held');
  if (record.externalChecking) { record.externalPhase = 'closed'; throw new ToolInputProjectionError('stale'); }
  record.externalChecking = true;
  try {
    record.assertCurrent(); if (effect !== 'read') record.assertEffect(effect);
    if (record.externalPhase !== 'active') throw new ToolInputProjectionError('stale');
  } catch (error) { record.externalPhase = 'closed'; throw error; }
  finally { record.externalChecking = false; }
}

/** Closing an authentic native act is irreversible and cannot retire a registered tool admission. */
export function closeExternalAdmissionInternal(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: object,
): void {
  const record = authenticAutonomousAdmissions.get(admission);
  if (!record || record.issuer !== expectedIssuer || record.registry || record.call) throw new ToolInputProjectionError('held');
  record.consumed = true; record.externalPhase = 'closed';
}

export function readAutonomousNestedOwnerInternal(guard: () => void): RawAutonomousNestedOwner | undefined {
  return nestedOwners.get(guard);
}

/** @internal Restriction-only capability for captured jobs with a separate owner lifetime. */
export function readAutonomousWorkspaceConstraint(guard: () => void): (() => void) | undefined {
  return workspaceConstraints.get(guard);
}

/** @internal Only an exact consumed admission carries these owner-held effect restrictions. */
export function readAutonomousEffectConstraint(guard: () => void): ((effect: ToolExecutionEffect) => void) | undefined {
  return effectConstraints.get(guard);
}

/** @internal Data-only display result from the same recorded pre-admission observations. */
export function readAutonomousSettingsPresentation(guard: () => void): Readonly<{ previous: unknown; current: unknown }> | undefined {
  return settingsPresentations.get(guard);
}

/** @internal Only the consumed, exact invocation guard can validate its own owner transition. */
export function assertAutonomousConfigTransition(
  assertCurrent: () => void,
  binding: ToolPreparedSettingsMutation,
  transition: PreparedConfigMutationTransition,
): void {
  const check = authenticConfigTransitions.get(assertCurrent);
  if (!check) throw new Error('Autonomous settings transition has no authentic execution owner');
  // The exact mutation transition may fence several companion effects; the
  // effect owner and registry each consume their handles once. No generation waiver.
  check(binding, transition);
}

/** @internal Registry-only bridge: the admitted child is the sole new effect owner. */
export function bindAutonomousNestedAdmission(parentGuard: () => void, child: AutonomousPermissionAdmission): void {
  const parent = consumedAdmissionRecords.get(parentGuard), nested = authenticAutonomousAdmissions.get(child);
  if (!parent || !nested || nested.consumed || parent.issuer !== nested.issuer || parent.registry !== nested.registry) {
    throw new ToolInputProjectionError('held');
  }
  parent.assertCurrent();
  if (nested.settingsBinding) {
    parent.assertEffect('write');
    const bind = (owner: AuthenticAutonomousAdmission) => {
      owner.nestedSettingsBindings.add(nested.settingsBinding!);
      for (const ancestor of owner.parents) bind(ancestor);
    };
    bind(parent);
  }
  nested.parents.add(parent);
}

/** @internal A completed exact native transaction alone may advance retained authority. */
export function completeAutonomousConfigTransition(
  guard: () => void,
  binding: ToolPreparedSettingsMutation,
  transition: PreparedConfigMutationTransition,
): void {
  const record = consumedAdmissionRecords.get(guard);
  if (!record) throw new ToolInputProjectionError('held');
  record.completeConfigTransition(binding, transition);
}

/** @internal Identity-only compatibility query. Never validates, consumes or creates authority. */
export function isAuthenticAutonomousAdmission(admission: unknown): boolean {
  // Retain the brand after consumption or revocation: a stale genuine admission
  // must still take strict object validation, never the legacy callback path.
  return admission !== null && typeof admission === 'object'
    && authenticAutonomousAdmissions.has(admission as AutonomousPermissionAdmission);
}

export function consumeAutonomousAdmissionInternal(
  admission: AutonomousPermissionAdmission,
  registry: ToolRegistry,
  call: PreparedToolCall,
  expectedIssuer?: object,
): () => void {
  const record = authenticAutonomousAdmissions.get(admission);
  if (!record || record.consumed || record.registry !== registry || record.call !== call
    || (expectedIssuer !== undefined && record.issuer !== expectedIssuer)) {
    throw new Error('Autonomous admission does not authenticate this prepared tool call');
  }
  record.consumed = true;
  record.claim();
  consumedAdmissionRecords.set(record.assertCurrent, record);
  workspaceConstraints.set(record.assertCurrent, record.assertWorkspace);
  effectConstraints.set(record.assertCurrent, record.assertEffect);
  if (record.ownerDirected === true) ownerDirectedGuards.add(record.assertCurrent);
  nestedOwners.set(record.assertCurrent, record.nestedOwner);
  if (record.assertConfigTransition) authenticConfigTransitions.set(record.assertCurrent, record.assertConfigTransition);
  if (record.settingsPresentation) settingsPresentations.set(record.assertCurrent, record.settingsPresentation);
  return record.assertCurrent;
}

/** Settle the existing rule/config owners before taking a new authority snapshot. */
export async function prepareAutonomousOwner(
  deps: Pick<ManagerDependencies, 'userRuleStore' | 'configReader'>,
  signal?: AbortSignal,
): Promise<void> {
  assertPermissionActive(signal);
  const owner = deps.userRuleStore;
  // Production stores distinguish load failure from their legacy empty-rule
  // fallback. Older embedding stores retain their existing init contract.
  // Yolo consults no remembered rule but does keep the owner's never-run
  // rules, so the file is read in every mode and an unreadable one refuses.
  const ready = owner?.awaitReady ?? owner?.init;
  if (ready) await awaitPermission(() => ready.call(owner), signal);
  assertPermissionActive(signal);
  deps.configReader.flushPendingChanges?.();
  assertPermissionActive(signal);
}

function autonomousAuthority(
  deps: Pick<ManagerDependencies, 'gate' | 'userRuleStore' | 'policyRuntimeState' | 'featureFlags' | 'configReader'>,
  state: Pick<ManagerSharedState, 'autonomousChoiceProjections' | 'assumeAnswering'>,
  sourceId: string,
  sourceOf: () => AutonomousToolSource,
  choiceProjection?: AutonomousChoiceProjection,
  _purpose: 'admission' | 'currentness' = 'admission',
) {
  // Stage host callbacks first. The subsequent source/config/store copies are
  // owned data reads, not a sequence interleaving observers with sampled fields.
  const choices = deps.gate.autonomousChoices?.(sourceId) ?? {};
  const surface = deps.gate.surfaceOf?.();
  const source = sourceOf();
  // Another process's rule write is taken in first (committedRevision), so the publication is current.
  const rulePublication = deps.userRuleStore?.committedRevision?.() ?? deps.userRuleStore?.getPublicationRevision?.() ?? 0;
  const policyPublication = deps.policyRuntimeState.getRegistry().getPublicationRevision?.() ?? 0;
  const policyEnabled = deps.featureFlags?.isEnabled('permissions-policy-engine') === true;
  const ledger = deps.gate.ledger ?? getProcessUntrustedContentLedger();
  const exposure = ledger.ingestedThisTurn();
  const coverage = ledger.captureTaintEvidence('turn');
  const scope = deps.configReader.getAutonomousSnapshot?.();
  if (!scope) throw new Error('Autonomous execution requires a coherent permission owner snapshot');
  assertAutonomousData(scope);
  const executionOwner = currentExecutionModeOwner();
  // The frame is compared whole across one call's projection and admission, so it holds the mode
  // a decision-model failure cannot move; the decision applies the failure itself (failureAware).
  const mode = steady(state, () => executionOwner ? ownerMode(deps.configReader, state, executionOwner)
    : effectivePermissionMode(scope.permissions.mode, scope.autoApprove, decisionModelWorks(deps.configReader, state)));
  // The folder of the project this decision is for (call-project.ts), else the settings owner's.
  const frame = {
    ...scope,
    directory: projectOfDecision() ?? scope.directory,
    permissions: { ...scope.permissions, mode },
    autoApprove: false,
    executionOwnerRevision: executionOwner?.getRevision(),
    source,
    surface,
    rulePublication,
    policyPublication,
    policyEnabled,
    exposure,
    exposureCoverage: { complete: coverage.complete, revision: coverage.revision },
  };
  assertAutonomousData(choices);
  assertAutonomousData(frame);
  const { source: capturedSource, evidence: sourceEvidence } = captureCurrentAutonomousSourceFrame(source);
  const normalizedFrame = { ...frame, source: sourceEvidence };
  // Local structural identity preserves revocation without sending tool input to Jev.
  const ownedFrame = captureOwnedJson(normalizedFrame) as Record<string, unknown>;
  const captured = Object.freeze({ ...ownedFrame, source: capturedSource, autonomousChoices: captureCurrentAutonomousChoices(choices) });
  return choiceProjection === undefined ? captured : Object.freeze({
    ...captured,
    autonomousChoices: state.autonomousChoiceProjections.choices(choiceProjection, sourceId, captured),
  });
}

/**
 * The revisions of every owner one decision reads, captured once. The
 * checks compare integers and identities and look at the host source's own
 * fields; the source's last message and selected diff are serialised once at
 * capture and, while the host keeps those objects, never again, so a check
 * costs the same with 0 or 500 remembered rules and any transcript or diff size.
 * `assertSettings` is apart because a settings change the call itself makes
 * moves that revision on purpose.
 */
function authorityRevisions(
  deps: Pick<ManagerDependencies, 'userRuleStore' | 'policyRuntimeState' | 'featureFlags' | 'gate' | 'configReader'>,
  sourceOf: () => AutonomousToolSource,
): AuthorityRevisions {
  const store = deps.userRuleStore;
  const registry = deps.policyRuntimeState.getRegistry();
  const rulesRevision = () => store?.committedRevision?.() ?? store?.getPublicationRevision?.() ?? 0;
  const policyRevision = () => registry.getPublicationRevision?.() ?? 0;
  const policyEnabled = () => deps.featureFlags?.isEnabled('permissions-policy-engine') === true;
  const rules = rulesRevision(), policy = policyRevision(), enabled = policyEnabled();
  const executionOwner = currentExecutionModeOwner();
  const ownerRevision = executionOwner?.getRevision();
  const surface = deps.gate.surfaceOf?.();
  // The settings owner's folder (a workspace move changes it); the project a decision is for is held by its frame.
  const directory = deps.configReader.getWorkingDirectory();
  const choices = deps.gate.autonomousChoices;
  const exposure = (deps.gate.ledger ?? getProcessUntrustedContentLedger()).captureTaintEvidence('turn');
  const source = sourceFingerprint(sourceOf());
  const read = () => deps.configReader.getAutonomousSnapshot?.() ?? {
    permissions: deps.configReader.getSnapshot().permissions,
    autoApprove: deps.configReader.isAutoApproveEnabled(),
    directory: deps.configReader.getWorkingDirectory(),
  };
  const assertSettings = capturePermissionConfiguration(deps.configReader, read, read());
  return Object.freeze({
    assertSettings,
    assertOwners: () => {
      if (rulesRevision() !== rules || policyRevision() !== policy || policyEnabled() !== enabled
        || currentExecutionModeOwner() !== executionOwner || executionOwner?.getRevision() !== ownerRevision
        || deps.gate.surfaceOf?.() !== surface || deps.configReader.getWorkingDirectory() !== directory
        || deps.gate.autonomousChoices !== choices) {
        throw new Error('Autonomous admission authority, source or scope changed');
      }
      exposure.assertCurrent();
      if (!sameSource(sourceOf(), source)) throw new Error('Autonomous admission authority, source or scope changed');
    },
  });
}

/** Project the complete host catalog before initial preparation or admission. */
export async function projectAutonomousChoices(
  deps: Pick<ManagerDependencies, 'gate' | 'userRuleStore' | 'policyRuntimeState' | 'featureFlags' | 'configReader'>,
  state: Pick<ManagerSharedState, 'autonomousClaims' | 'autonomousChoiceProjections' | 'assumeAnswering'>,
  sourceId: string,
  callId: string,
  sourceOf: () => AutonomousToolSource,
  registry: ToolRegistry,
  signal?: AbortSignal,
): Promise<AutonomousChoiceProjection> {
  assertPermissionActive(signal);
  if (state.autonomousClaims.has(sourceId)) throw new Error('Autonomous tool source was already claimed');
  let captured = false;
  return state.autonomousChoiceProjections.project(sourceId, callId, registry, () => {
    // The owner asks once for its baseline, then only for complete equality
    // checks against the same host-owned frame.
    const authority = autonomousAuthority(deps, state, sourceId, sourceOf, undefined, captured ? 'currentness' : 'admission');
    captured = true;
    return authority;
  }, signal);
}

/** Release every alternative after the entire logical call, including unused alternatives. */
export function releaseAutonomousChoices(
  state: Pick<ManagerSharedState, 'autonomousChoiceProjections'>,
  projection: AutonomousChoiceProjection,
): Promise<void> {
  return state.autonomousChoiceProjections.release(projection);
}

/**
 * A call that has settled keeps no live admission epoch and no pending owner
 * edit. Its claim stays, so a replay of the same call is still refused, but
 * only for the retention window above; the per-call bookkeeping would
 * otherwise grow with every tool call of the session.
 */
export function retireAutonomousSource(
  deps: Pick<ManagerDependencies, 'gate'>,
  state: Pick<ManagerSharedState, 'autonomousPending' | 'autonomousEpochs' | 'ownerRevisions' | 'ownerAnsweredRevisions' | 'autonomousClaims' | 'retiredClaims'>,
  sourceId: string,
): void {
  if (state.autonomousPending.has(sourceId)) return;
  state.autonomousEpochs.delete(sourceId);
  state.ownerRevisions.delete(sourceId);
  state.ownerAnsweredRevisions.delete(sourceId);
  if (!state.autonomousClaims.has(sourceId)) return;
  state.retiredClaims.delete(sourceId);
  state.retiredClaims.add(sourceId);
  const retention = deps.gate.bookkeepingLimits?.retiredClaims ?? RETIRED_CLAIM_RETENTION;
  while (state.retiredClaims.size > retention) {
    const oldest = state.retiredClaims.values().next();
    if (oldest.done) break;
    state.retiredClaims.delete(oldest.value);
    state.autonomousClaims.delete(oldest.value);
  }
}

/** The same live authority owns pre-admission argument-repair judgment. */
export function autonomousPreparation(
  deps: Pick<ManagerDependencies, 'userRuleStore' | 'policyRuntimeState' | 'featureFlags' | 'gate' | 'configReader'>,
  state: Pick<ManagerSharedState, 'autonomousClaims' | 'ownerAnsweredRevisions' | 'assumeAnswering'>,
  sourceId: string,
  sourceOf: () => AutonomousToolSource,
  signal?: AbortSignal,
  decoratePort?: (port: JudgmentPort) => JudgmentPort,
  _choiceProjection?: AutonomousChoiceProjection,
): { readonly port: JudgmentPort; assertCurrent(): void } {
  assertPermissionActive(signal);
  assertSelectedModeCurrent(deps.configReader, state);
  const revisions = authorityRevisions(deps, sourceOf);
  const assertCurrent = () => {
    assertPermissionActive(signal);
    if (state.autonomousClaims.has(sourceId)) throw new Error('Autonomous preparation authority changed or source was claimed');
    // Once the owner answered this source's call in person, the settings in force when they answered are the ones held to.
    const held = state.ownerAnsweredRevisions.get(sourceId) ?? revisions;
    held.assertOwners(); held.assertSettings();
  };
  let installed: JudgmentPort | undefined;
  const owner = () => {
    if (!installed) {
      const base = judgmentPort('engine.gate.autonomous-preparation');
      installed = decoratePort?.(base) ?? base;
    }
    return installed;
  };
  const port: JudgmentPort = {
    get model() { return owner().model; },
    // The recorder facade is lazy too: ordinary YOLO preparation never acquires Jev.
    recorder: {
      recordReadings(id, readings) {
        const recorder = owner().recorder;
        if (!recorder) throw new JudgmentError('unrecorded', 'judgment requires recorded provenance');
        recorder.recordReadings(id, readings);
      },
      recordAction(id, action) {
        const recorder = owner().recorder;
        if (!recorder) throw new JudgmentError('unrecorded', 'judgment requires recorded provenance');
        recorder.recordAction(id, action);
      },
    },
    ask(request) {
      assertCurrent();
      const prior = request.beforeAttempt;
      return awaitPermission(() => owner().ask({ ...request, beforeAttempt() { assertCurrent(); assertSynchronousJudgmentGuard(() => prior?.()); } }), signal);
    },
  };
  return { port, assertCurrent };
}

async function decideAutonomous(
  issuer: object,
  deps: ManagerDependencies,
  state: ManagerSharedState,
  sourceId: string,
  toolName: string,
  preparedArgs: Record<string, unknown>,
  options: AutonomousPermissionOptions,
  epoch: number,
): Promise<AutonomousPermissionAdmission> {
  const signal = options.signal;
  assertPermissionActive(signal);
  let args = captureOwnedJson(preparedArgs) as Record<string, unknown>;
  const sourceOf = options.sourceOf;
  const choiceProjection = options.choiceProjection;
  const schemaRevision = options.schemaRevision;
  const externalRequestToken = projectionProperty(options, 'externalRequestEvidence');
  readExternalRequestEvidence(externalRequestToken);
  const suppliedPrepared = projectionProperty(options, 'preparedCall');
  if (suppliedPrepared !== undefined && (!suppliedPrepared || typeof suppliedPrepared !== 'object')) {
    throw new Error('Autonomous admission requires a registry-owned prepared call');
  }
  const preparedCall = suppliedPrepared === undefined ? undefined : Object.freeze({
    registry: projectionProperty(suppliedPrepared as object, 'registry') as ToolRegistry,
    call: projectionProperty(suppliedPrepared as object, 'call') as PreparedToolCall,
  });
  if (preparedCall) {
    preparedCall.registry.assertPrepared(preparedCall.call);
    if (preparedCall.call.name !== toolName || preparedCall.call.args !== preparedArgs
      || preparedCall.call.schemaRevision !== schemaRevision) throw new Error('Autonomous admission prepared call binding changed');
  }
  const admissionEvidence = preparedCall?.registry.readPreparedOwnedAdmissionEvidence(preparedCall.call);
  let definition = preparedCall?.registry.readPreparedDefinition(preparedCall.call);
  // A model's code.test or worktree.setup is decided as the commands it runs (useCapabilityCommands): the exec
  // classifier, rules and mode decide it, once; the call that runs stays the one prepared.
  const asCommands = await capabilityCommandsOf(deps.configReader, state, toolName, args, signal);
  if (asCommands !== undefined) { toolName = 'exec'; args = { commands: asCommands }; definition = undefined; }
  const category = admissionEvidence?.kind === 'agent-settings' ? 'write'
    : asCommands === undefined && preparedCall?.registry.isPreparedReadOnly(preparedCall.call) ? 'read' : getCategory(toolName, args, definition);
  // A call the daemon it is sent to decides (`hostDecides`), or one that acts on what the daemon holds
  // (`outsideFolder`: a daemon capability), does not act in this folder: its trust does not hold it.
  const assertWorkspace = await autonomousWorkspaceConstraint(deps.gate, hostDecidesCall(args, definition) || outsideFolderCall(args, definition) ? 'read' : category, signal);
  const settingsMutation = preparedCall?.registry.readPreparedSettingsMutation(preparedCall.call);
  // The one deep capture: what the decision reads and records. Currentness
  // afterwards is the owners' revisions, compared as integers.
  const rawAuthority = autonomousAuthority(deps, state, sourceId, sourceOf);
  let revisions = authorityRevisions(deps, sourceOf);
  const capturedAuthority = (choiceProjection === undefined ? rawAuthority : Object.freeze({
    ...rawAuthority,
    autonomousChoices: state.autonomousChoiceProjections.choices(choiceProjection, sourceId, rawAuthority),
  })) as AutonomousPermissionOwner & {
    source: AutonomousToolSource;
    autonomousChoices: AutonomousToolChoices;
    directory: string | null;
    permissions: PermissionConfigSnapshot['permissions'];
    autoApprove: boolean;
    surface?: string | undefined;
  };
  const source = capturedAuthority.source;
  const authoritySnapshot = captureJsonEntry(capturedAuthority);
  const authorityRevision = `admission-${epoch.toString(36)}`;
  const assertPrepared = projectionFunction<() => void>(projectionProperty(options, 'assertPrepared'));
  const assertCurrent = () => {
    assertPermissionActive(signal); assertWorkspace();
    if (state.autonomousEpochs.get(sourceId) !== epoch) throw new Error('Autonomous admission was superseded');
    // Stage the compatibility callback before the final owner snapshot: it
    // may publish a revocation even when it returns normally.
    assertProjectionCurrent(assertPrepared);
    revisions.assertOwners(); revisions.assertSettings();
    if (preparedCall) preparedCall.registry.assertPrepared(preparedCall.call);
    if (state.autonomousClaims.has(sourceId)) throw new Error('Autonomous tool source was already claimed');
    assertWorkspace();
  };
  assertCurrent();
  const projectedAsk = projectionProperty(options, 'ownerAsk');
  const ownerAsk = typeof projectedAsk === 'string' ? projectedAsk : undefined;
  const baseAnalysis = analyzePermissionRequest(toolName, args, category);
  deps.policyRuntimeState.recordPermissionRequest({ callId: sourceId, tool: toolName, category, analysis: withOwnerAsk(baseAnalysis, ownerAsk, { kind: 'judgment' }), project: directoryHere(deps.configReader) ?? undefined });
  const permissions = capturedAuthority.permissions;
  // The frame holds the mode in force with the model taken as answering (owner choice and calibration applied).
  const mode = failureAware(deps.configReader, state, effectivePermissionMode(permissions?.mode, capturedAuthority.autoApprove === true));
  const preset = presetForMode(mode);
  // Plan mode's read-only effect guard restricts the model, not the person: an act the owner confirmed in person writes.
  const effectReadOnly = preset.readOnly && options.ownerConfirmed !== true;
  // Plan mode admits a call whose category is a read (gate/classify.ts): its own request out (a `fetch` reads a page
  // with one GET, its effect `send`) is that read, never a change, so the guard holds only what writes. Before, plan mode
  // admitted the fetch and its guard then held it, answering "Tool input projection held" for a read the mode allows.
  const sendIsTheRead = category === 'read';
  const effectSurface = capturedAuthority.surface;
  const effectWriteDenied = mode !== 'yolo' && permissions.tools?.write === 'deny';
  const owner = { frame: capturedAuthority, assertCurrent };
  // The owner's never-run rules decide first, in every mode: nothing below may run what they forbid.
  const neverRun = await neverRunMatch(deps, callShellTexts(toolName, args, definition), capturedAuthority.directory ?? undefined, signal);
  if (neverRun) {
    const refused = neverRunResult(neverRun, withOwnerAsk(baseAnalysis, ownerAsk, { kind: 'judgment' }));
    deps.policyRuntimeState.recordPermissionDecision({ callId: sourceId, tool: toolName, category, result: refused, project: directoryHere(deps.configReader) ?? undefined });
    assertCurrent();
    return Object.freeze({ result: refused, revisionIds: Object.freeze([]), claim: () => { throw new Error('Owner policy denied this tool call'); } });
  }
  const ownerFacts = ownerOnlyFacts(deps.configReader, state, toolName, args, definition, category, capturedAuthority.directory ?? undefined, admissionEvidence);
  const cause = ownerOnlyCause(toolName, args, definition, ownerFacts, capturedAuthority.directory ?? undefined);
  const ownerOnly = cause?.kind;
  const rule = await ruleFactOf(deps, state, {
    toolName, args, category, mode, tools: permissions.tools, ownerOnly, subjects: callSubjects(args, definition),
    policyEnabled: capturedAuthority.policyEnabled, options: { signal, assertCurrent }, owner,
  });
  const exposure = (rawAuthority as Readonly<Record<string, unknown>>)['exposure'];
  const decided = askedByOwnerRule(classifyCall(mode, buildCallFacts(deps, {
    toolName, args, category, mode, surface: effectSurface, definition, ownerOnly, ownerOnlyBecause: cause?.because,
    directory: capturedAuthority.directory, rule,
    // Turn-scoped untrusted read (v3.5.0 contract): outward calls skip allow rules and go to Jev/mode judgment.
    untrustedRead: (Array.isArray(exposure) && exposure.length > 0)
      || (rawAuthority as { readonly exposureCoverage?: { readonly complete?: unknown } }).exposureCoverage?.complete === false,
    declaredReadOnly: asCommands === undefined && preparedCall?.registry.isPreparedReadOnly(preparedCall.call) === true,
    ...(options.ownerConfirmed === true ? { ownerConfirmed: true } : {}),
  })), ownerAsk);
  const analysis = withOwnerAsk(baseAnalysis, ownerAsk, decided);
  const policyResult = policyResultOf(decided, analysis);
  const safety = await assessExecutionSafety(deps, state, {
    callId: sourceId, toolName, args, category, policyResult, decided, mode, signal, assertCurrent,
    workingDirectory: capturedAuthority.directory ?? undefined, source,
    sourceId, actionRevision: `action-${epoch.toString(36)}`, authorityRevision, authoritySnapshot,
    supportingIds: options.preparationDecisionIds ?? [], decoratePort: options.decoratePort, recipients: ownerFacts.recipients,
    outsideFolder: hostDecidesCall(args, definition) || outsideFolderCall(args, definition),
    choices: capturedAuthority.autonomousChoices,
    ...(options.ownerConfirmed === true ? { ownerConfirmed: true } : {}),
  });
  // The owner's yes is to the call as they saw it, under the rules then: a rule put in force while the question waited that
  // refuses it (a never-run rule, a deny rule, the tool set to refuse) still refuses it.
  const answeredYes = safety.result.approved && safety.result.sourceLayer === 'user_prompt';
  const result = (answeredYes ? await refusedSinceAsked(deps, state, {
    toolName, args, definition, category, mode, ownerOnly,
    directory: capturedAuthority.directory ?? undefined, analysis, signal,
  }) : undefined) ?? safety.result;
  // The owner answered this call in person: a question waits as long as they take, and a setting written meanwhile (a
  // call they approved elsewhere, a change made anywhere) is not a reason to fail their answer. Their answer is the decision;
  // the settings it holds against from here on are the ones in force when they gave it.
  if (result.sourceLayer === 'user_prompt') {
    revisions = authorityRevisions(deps, sourceOf);
    state.ownerAnsweredRevisions.set(sourceId, revisions);
  }
  // The owner answered a channel's request in person: their approval is the authority the channel lacked.
  const ownerDirected = decided.kind === 'owner-only' && decided.item === 'channel-request' && result.approved && result.sourceLayer === 'user_prompt';
  deps.policyRuntimeState.recordPermissionDecision({ callId: sourceId, tool: toolName, category, result, project: directoryHere(deps.configReader) ?? undefined });
  noteJevDecision(deps, toolName, args, category, result);
  assertCurrent();
  const admission: AutonomousPermissionAdmission = Object.freeze({
    result,
    revisionIds: Object.freeze(safety.revision ? [safety.revision.ref.id] : []),
    ...(safety.revision ? { revision: safety.revision } : {}),
    claim: () => {
      if (!result.approved) throw new Error('Owner policy denied this tool call');
      // A Jev decision's claim runs this same check once, then records the claim.
      if (safety.recordClaim) safety.recordClaim(); else assertCurrent();
      state.autonomousClaims.add(sourceId);
    },
  });
  if (result.approved) {
    let acceptedIncarnation = (rawAuthority as Readonly<Record<string, unknown>>)['incarnation'];
    // The settings as stored (the admitted mode may come from the execution owner
    // instead). The snapshot is kept by reference and serialised only when the
    // call starts a settings change; most calls never do.
    const admittedPermissions = deps.configReader.getAutonomousSnapshot?.()?.permissions;
    let acceptedPermissions: string | undefined;
    let settingsCurrent = revisions.assertSettings;
    const currentIncarnation = () => (deps.configReader.getAutonomousSnapshot?.() as Readonly<Record<string, unknown>> | undefined)?.['incarnation'];
    let activeTransition: { readonly binding: ToolPreparedSettingsMutation; readonly transition: PreparedConfigMutationTransition } | undefined;
    const nestedSettingsBindings = new Set<ToolPreparedSettingsMutation>();
    const parents = new Set<AuthenticAutonomousAdmission>();
    const assertOwnedLifetime = () => {
      assertPermissionActive(signal); assertWorkspace();
      if (state.autonomousEpochs.get(sourceId) !== epoch || !state.autonomousClaims.has(sourceId)) {
        throw new Error('Autonomous execution admission is stale');
      }
    };
    const assertTransitionBinding = (actual: ToolPreparedSettingsMutation) => {
      assertOwnedLifetime();
      if (!actual.mutation || (actual !== settingsMutation && !nestedSettingsBindings.has(actual))
        || permissionConfigOwners.get(deps.configReader) !== actual.owner) throw new Error('Autonomous settings owner or invocation changed');
      return actual.mutation;
    };
    const assertAuthority = () => {
      // Native protocol producers retain their original request/target lease
      // through publication. Registry preparation guards are consumed at claim.
      if (!preparedCall) assertProjectionCurrent(assertPrepared);
      assertOwnedLifetime();
      revisions.assertOwners();
      if (activeTransition) {
        // The settings change this call is making moves the settings revision by exactly one.
        const { binding, transition } = activeTransition;
        const mutation = assertTransitionBinding(binding);
        const facts = binding.owner.inspectPreparedMutationTransition(mutation, transition);
        if (facts.beforeIncarnation !== acceptedIncarnation || facts.afterIncarnation !== facts.beforeIncarnation + 1
          || currentIncarnation() !== facts.afterIncarnation) {
          throw new Error('Autonomous settings transition changed');
        }
      } else {
        settingsCurrent();
      }
      assertWorkspace();
    };
    const record: AuthenticAutonomousAdmission = {
      issuer,
      registry: preparedCall?.registry,
      call: preparedCall?.call,
      claim: admission.claim,
      consumed: false,
      assertWorkspace,
      settingsBinding: settingsMutation,
      nestedSettingsBindings,
      parents,
      ...(ownerDirected ? { ownerDirected: true as const } : {}),
      nestedOwner: Object.freeze({ manager: issuer, source, decoratePort: options.decoratePort, sessionId: options.sessionId }),
      assertEffect: (effect) => {
        if ((effect !== 'write' && effect !== 'send') || (effectReadOnly && !(effect === 'send' && sendIsTheRead)) || effectWriteDenied
          || (effectSurface !== undefined && !ownerDirected && !effectPermittedForProvenance(effect, { surfaceId: effectSurface }).allowed)) {
          throw new ToolInputProjectionError('held');
        }
      },
      ...(admissionEvidence?.kind === 'agent-settings' ? { settingsPresentation: Object.freeze({ previous: admissionEvidence.effect['previous'], current: admissionEvidence.effect['value'] }) } : {}),
      assertConfigTransition: (actual, transition) => {
        const mutation = assertTransitionBinding(actual);
        const facts = actual.owner.inspectPreparedMutationTransition(mutation, transition);
        if (facts.beforeIncarnation !== acceptedIncarnation || facts.afterIncarnation !== facts.beforeIncarnation + 1
          || (activeTransition && (activeTransition.binding !== actual || activeTransition.transition !== transition))) {
          throw new Error('Autonomous settings transition changed');
        }
        for (const parent of parents) parent.assertConfigTransition?.(actual, transition);
        acceptedPermissions ??= JSON.stringify(admittedPermissions);
        activeTransition = { binding: actual, transition };
        assertAuthority();
      },
      completeConfigTransition: (actual, transition) => {
        const mutation = assertTransitionBinding(actual);
        if (activeTransition?.binding !== actual || activeTransition.transition !== transition) throw new Error('Autonomous settings completion changed');
        const facts = actual.owner.inspectCompletedMutation(mutation);
        if (facts.beforeIncarnation !== acceptedIncarnation || facts.afterIncarnation !== facts.beforeIncarnation + 1) throw new Error('Autonomous settings completion changed');
        // Ancestors adopt this exact child's result before the child's private
        // source callback samples its retained parent guard.
        for (const parent of parents) parent.completeConfigTransition(actual, transition);
        assertOwnedLifetime(); actual.owner.assertCompletedMutation(mutation);
        revisions.assertOwners();
        const current = deps.configReader.getAutonomousSnapshot?.();
        // The change may not touch the permission settings the call was admitted under.
        if (!current || current.incarnation !== facts.afterIncarnation || JSON.stringify(current.permissions) !== acceptedPermissions) {
          throw new Error('Autonomous settings completion authority changed');
        }
        acceptedIncarnation = facts.afterIncarnation;
        acceptedPermissions = JSON.stringify(current.permissions);
        settingsCurrent = capturePermissionConfiguration(deps.configReader, () => deps.configReader.getAutonomousSnapshot?.(), current);
        activeTransition = undefined;
        assertOwnedLifetime();
      },
      assertCurrent: assertAuthority,
    };
    authenticAutonomousAdmissions.set(admission, record);
  }
  return admission;
}

/**
 * Bind a tool invocation to the selected execution mode and its exact prepared body.
 */
export async function admitAutonomous(
  issuer: object,
  deps: ManagerDependencies,
  state: ManagerSharedState,
  sourceId: string,
  toolName: string,
  preparedArgs: Record<string, unknown>,
  options: AutonomousPermissionOptions,
): Promise<AutonomousPermissionAdmission> {
  assertPermissionActive(options.signal);
  assertSelectedModeCurrent(deps.configReader, state);
  if (state.autonomousClaims.has(sourceId)) throw new Error('Autonomous tool source was already claimed');
  if (state.autonomousPending.has(sourceId)) throw new Error('Autonomous admission is already pending for this source');
  const epoch = (state.autonomousEpochs.get(sourceId) ?? 0) + 1;
  state.autonomousEpochs.set(sourceId, epoch);
  state.autonomousPending.add(sourceId);
  try {
    await prepareAutonomousOwner(deps, options.signal);
    // One key space for the whole decision: rule facts, remembered answers,
    // queued asks, owner-only keys and recipients all read the call's session.
    return await sessionOfCheck.run(options.sessionId, () => decideAutonomous(issuer, deps, state, sourceId, toolName, preparedArgs, options, epoch));
  } finally {
    state.autonomousPending.delete(sourceId);
  }
}
