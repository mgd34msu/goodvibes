import type { JudgmentPort } from '@goodvibes/judgment';
import { classifyCall, hostDecidesCall, outsideFolderCall, ownerOnlyCause, recognizeOwnerOnly, type CallClass } from '../gate/classify.js';
import { currentExecutionModeOwner, isInvocationAdmitted, withExecutionMode } from '../gate/execution-context.js';
import { captureJsonEntry, captureOwnedJson } from '../gate/judgment-input.js';
import { callShellTexts } from '../gate/never-run.js';
import type { GatePreset, GatePresetName } from '../gate/presets.js';
import type { HookDispatcher } from '../hooks/index.js';
import type { TurnHookOwner } from '../hooks/turn-ownership.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/index.js';
import type { PolicyRuntimeState } from '../runtime/permissions/policy-runtime.js';
import { currentTurnAuthoritySurface } from '../security/turn-boundary.js';
import { getProcessUntrustedContentLedger } from '../security/untrusted-content.js';
import type { PreparedToolCall, ToolExecutionEffect, ToolRegistry } from '../tools/registry.js';
import type { ToolDefinition } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { analyzePermissionRequest } from './analysis.js';
import { AutonomousChoiceProjectionOwner, type AutonomousChoiceProjection } from './autonomous-input-projection.js';
import type { AutonomousToolSource } from './autonomous.js';
import { projectOfDecision } from './call-project.js';
import { assertPermissionActive, awaitPermission } from './cancellation.js';
import type { CapabilityCommandsResolver } from './capability-commands.js';
import type { PermissionModeInForce } from './decision-model-readiness.js';
import type { HeldForOwnerCall } from './held-for-owner.js';
import {
  admitAutonomous as runAdmitAutonomous,
  assertCurrentExternalAdmissionInternal,
  autonomousPreparation as runAutonomousPreparation,
  claimExternalAdmissionInternal,
  closeExternalAdmissionInternal,
  consumeAutonomousAdmissionInternal,
  prepareAutonomousOwner as runPrepareAutonomousOwner,
  projectAutonomousChoices as runProjectAutonomousChoices,
  readAutonomousNestedOwnerInternal,
  releaseAutonomousChoices as runReleaseAutonomousChoices,
  retireAutonomousSource as runRetireAutonomousSource,
} from './manager-admissions.js';
import {
  assertSelectedModeCurrent,
  captureExecutionMode as runCaptureExecutionMode,
  capturePermissionConfiguration,
  describeModeInForce as runDescribeModeInForce,
  getMode as runGetMode,
  getPreset as runGetPreset,
  modeInForce as runModeInForce,
  sameModeInForce,
} from './manager-config.js';
import {
  askedByOwnerRule,
  autonomousWorkspaceConstraint,
  buildCallFacts,
  callSubjects,
  capabilityCommandsOf,
  directoryHere,
  getCategory as resolveCategory,
  ownerOnlyFacts,
  policyResultOf,
  surfaceAllows,
  withOwnerAsk,
} from './manager-facts.js';
import {
  askDelegation as runAskDelegation,
  askEnableGoogleApis as runAskEnableGoogleApis,
  askModelPriceChange as runAskModelPriceChange,
  checkHookChange as runCheckHookChange,
  emitAndReturn,
  firePermissionHook,
  postToolHooks as runPostToolHooks,
  preToolHooks as runPreToolHooks,
} from './manager-prompts.js';
import { neverRunMatch, neverRunResult, readAccess as runReadAccess, refusedSinceAsked, ruleFactOf } from './manager-rules.js';
import { assessExecutionSafety, heldForOwnerLedger, noteJevDecision } from './manager-safety.js';
import {
  buildPermissionResult,
  sessionOfCheck,
  type AutonomousPermissionAdmission,
  type AutonomousPermissionOptions,
  type GateOptions,
  type ManagerDependencies,
  type ManagerSharedState,
  type PermissionConfigReader,
  type PermissionRuleStoreAccess,
} from './manager-types.js';
import type { PermissionAttribution, PermissionExecutionOptions, PermissionRequestHandler } from './prompt.js';
import type { PermissionCategory, PermissionCheckResult } from './types.js';

export type { PermissionMode } from '../config/schema.js';
export type {
  PermissionCategory,
  PermissionRiskLevel,
  PermissionDecisionSource,
  PermissionDecisionReasonCode,
  PermissionRequestAnalysis,
  PermissionCheckResult,
} from './types.js';
export type {
  PermissionConfigReader,
  GateOptions,
  AutonomousPermissionAdmission,
  AutonomousPermissionOptions,
} from './manager-types.js';
export { sessionOfPermissionDecision } from './manager-types.js';
export { createPermissionConfigReader } from './manager-config.js';
export {
  isOwnerDirectedAdmission,
  readAutonomousWorkspaceConstraint,
  readAutonomousEffectConstraint,
  readAutonomousSettingsPresentation,
  assertAutonomousConfigTransition,
  bindAutonomousNestedAdmission,
  completeAutonomousConfigTransition,
  isAuthenticAutonomousAdmission,
} from './manager-admissions.js';

/** @internal Original recorded source retained only by consumed execution guards. */
export interface AutonomousNestedOwner {
  readonly manager: PermissionManager;
  readonly source: AutonomousToolSource;
  readonly decoratePort: AutonomousPermissionOptions['decoratePort'];
  /** The session of the admitted call; a call it runs inside is admitted under the same session. */
  readonly sessionId: string | undefined;
}

/** Consume a recorded native protocol act once, without creating a tool-body capability. */
export function claimExternalAdmission(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: Pick<PermissionManager, 'admitAutonomous'>,
  effect: ToolExecutionEffect | 'read' = 'write',
): void {
  claimExternalAdmissionInternal(admission, expectedIssuer, effect);
}

/** Only the authentic consumed external act retains its original live authority. */
export function assertCurrentExternalAdmission(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: Pick<PermissionManager, 'admitAutonomous'>,
  effect: ToolExecutionEffect | 'read' = 'write',
): void {
  assertCurrentExternalAdmissionInternal(admission, expectedIssuer, effect);
}

/** Closing an authentic native act is irreversible and cannot retire a registered tool admission. */
export function closeExternalAdmission(
  admission: AutonomousPermissionAdmission,
  expectedIssuer: Pick<PermissionManager, 'admitAutonomous'>,
): void {
  closeExternalAdmissionInternal(admission, expectedIssuer);
}

/** @internal Exact consumed guard required; caller data never selects a source. */
export function readAutonomousNestedOwner(guard: () => void): AutonomousNestedOwner | undefined {
  return readAutonomousNestedOwnerInternal(guard) as AutonomousNestedOwner | undefined;
}

/** @internal Consume-only bridge for the registry; deliberately no token factory. */
export function consumeAutonomousAdmission(
  admission: AutonomousPermissionAdmission,
  registry: ToolRegistry,
  call: PreparedToolCall,
  expectedIssuer?: PermissionManager,
): () => void {
  return consumeAutonomousAdmissionInternal(admission, registry, call, expectedIssuer);
}

export class PermissionManager {
  private readonly deps: ManagerDependencies;
  private readonly state: ManagerSharedState;

  constructor(
    requestPermission: PermissionRequestHandler = async () => ({ approved: false, remember: false }),
    configReader: PermissionConfigReader,
    policyRuntimeState: Pick<PolicyRuntimeState, 'recordPermissionRequest' | 'recordPermissionDecision' | 'getRegistry'>,
    hookDispatcher: Pick<HookDispatcher, 'fire'> | null = null,
    featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null = null,
    userRuleStore: PermissionRuleStoreAccess | null = null,
    gate: GateOptions = {},
  ) {
    this.deps = {
      requestPermission,
      configReader,
      policyRuntimeState,
      hookDispatcher,
      featureFlags,
      userRuleStore,
      // A guest's turn reads as the guest form of its surface: the guest is the turn's actor (turn-boundary.ts).
      gate: { surfaceOf: () => currentTurnAuthoritySurface(), ...gate },
    };
    this.state = {
      capabilityCommands: null,
      autonomousChoiceProjections: new AutonomousChoiceProjectionOwner(),
      autonomousPending: new Set<string>(),
      autonomousEpochs: new Map<string, number>(),
      autonomousClaims: new Set<string>(),
      ownerAnsweredRevisions: new Map(),
      retiredClaims: new Set<string>(),
      ownerRevisions: new Map(),
      ownerRevisionSequence: 0,
      sessionApprovals: new Map<string, boolean>(),
      sessionApprovalRevision: 0,
      allowedRecipients: new Set<string>(),
      answeredDelegations: new Map(),
      assumeAnswering: false,
    };
  }

  /** Settle the existing rule/config owners before taking a new authority snapshot. */
  async prepareAutonomousOwner(signal?: AbortSignal): Promise<void> {
    return runPrepareAutonomousOwner(this.deps, signal);
  }

  /** Project the complete host catalog before initial preparation or admission. */
  async projectAutonomousChoices(
    sourceId: string,
    callId: string,
    sourceOf: () => AutonomousToolSource,
    registry: ToolRegistry,
    signal?: AbortSignal,
  ): Promise<AutonomousChoiceProjection> {
    return runProjectAutonomousChoices(this.deps, this.state, sourceId, callId, sourceOf, registry, signal);
  }

  /** Release every alternative after the entire logical call, including unused alternatives. */
  releaseAutonomousChoices(projection: AutonomousChoiceProjection): Promise<void> {
    return runReleaseAutonomousChoices(this.state, projection);
  }

  /**
   * A call that has settled keeps no live admission epoch and no pending owner
   * edit. Its claim stays, so a replay of the same call is still refused, but
   * only for the retention window; the per-call bookkeeping would otherwise
   * grow with every tool call of the session.
   */
  retireAutonomousSource(sourceId: string): void {
    runRetireAutonomousSource(this.deps, this.state, sourceId);
  }

  /** The same live authority owns pre-admission argument-repair judgment. */
  autonomousPreparation(
    sourceId: string,
    sourceOf: () => AutonomousToolSource,
    signal?: AbortSignal,
    decoratePort?: (port: JudgmentPort) => JudgmentPort,
    _choiceProjection?: AutonomousChoiceProjection,
  ): { readonly port: JudgmentPort; assertCurrent(): void } {
    return runAutonomousPreparation(this.deps, this.state, sourceId, sourceOf, signal, decoratePort, _choiceProjection);
  }

  /**
   * Bind a tool invocation to the selected execution mode and its exact prepared body.
   */
  async admitAutonomous(
    sourceId: string,
    toolName: string,
    preparedArgs: Record<string, unknown>,
    options: AutonomousPermissionOptions,
  ): Promise<AutonomousPermissionAdmission> {
    try {
      return await runAdmitAutonomous(this, this.deps, this.state, sourceId, toolName, preparedArgs, options);
    } catch (error) {
      void firePermissionHook(this.deps, 'Fail:permission:request', 'Fail', 'permission', 'request', {
        callId: sourceId,
        toolName,
        category: this.getCategory(toolName, preparedArgs),
        error: summarizeError(error),
      }, options.hookOwner);
      throw error;
    }
  }

  /** Resolves to true when the gate approves the call. */
  async check(toolName: string, args: Record<string, unknown>, attribution?: PermissionAttribution, options?: PermissionExecutionOptions): Promise<boolean> {
    const signal = options?.signal;
    const result = await this.checkDetailed(toolName, args, attribution, options);
    assertPermissionActive(signal);
    return result.approved;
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
  async checkHookChange(request: import('../tools/state/index.js').HookChangeRequest, options?: PermissionExecutionOptions): Promise<{ approved: boolean; reason?: string }> {
    return runCheckHookChange(this.deps, this.state, request, options);
  }

  /**
   * Puts a delegation to the owner when nothing they said settles it and the
   * decision model could not read it (agents/delegation-authority.ts): which
   * agents, how many, to do what, yes or no. yolo and just-vibes run without
   * asking, so they start it; plan mode starts nothing; ask-me and jev-decides
   * ask, in the ordinary approval prompt. Nothing is offered to remember here:
   * the agent tool keeps the answer for the rest of the conversation.
   */
  async askDelegation(question: { readonly tasks: readonly string[]; readonly reason: string }, options?: { readonly signal?: AbortSignal | undefined }): Promise<{ approved: boolean; asked: boolean; reason?: string }> {
    return runAskDelegation(this.deps, this.state, question, options);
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
  async askModelPriceChange(
    question: { readonly registryKey: string; readonly name: string; readonly provider: string; readonly price?: string | undefined },
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<'keep' | 'refuse' | 'choose-model'> {
    return runAskModelPriceChange(this.deps, question, options);
  }

  /**
   * Puts enabling a Google API on the owner's Cloud project to them, in the
   * ordinary approval prompt on its normal default, when their mode has them
   * decide (google/connection-repair.ts decideGoogleApiEnable routes the other
   * modes). A request of theirs was refused because the API is off; a yes runs
   * `gcloud services enable` as the signed-in gcloud account and the request
   * is sent again. With no one to answer it is refused, as every such ask is.
   */
  async askEnableGoogleApis(
    question: { readonly services: readonly string[]; readonly project: string; readonly account: string },
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<boolean> {
    return runAskEnableGoogleApis(this.deps, question, options);
  }

  /**
   * Decide a model's call of a capability that runs the project's own commands (`code.test`, `worktree.setup`) as an
   * `exec` of exactly those commands: the same classifier, rules and mode, one decision for the call.
   */
  useCapabilityCommands(resolver: CapabilityCommandsResolver | null): void {
    this.state.capabilityCommands = resolver;
  }

  /**
   * Runs one call through the gate.
   *
   * @param attribution When present, rides on the brokered ask so a surface can
   * render which background agent (or server, or sandbox) is asking.
   */
  async checkDetailed(toolName: string, args: Record<string, unknown>, attribution?: PermissionAttribution, options?: PermissionExecutionOptions): Promise<PermissionCheckResult> {
    assertSelectedModeCurrent(this.deps.configReader, this.state);
    // A model's capability call that runs the project's commands is decided as those commands, once. A caller the daemon
    // put to the owner (`outside-caller`) is decided as the capability, as every other act of theirs.
    const asCommands = attribution?.kind === 'outside-caller' ? undefined : await capabilityCommandsOf(this.deps.configReader, this.state, toolName, args, options?.signal);
    if (asCommands !== undefined) return this.checkDetailed('exec', { commands: asCommands }, attribution, { ...(options ?? {}), definition: undefined });
    const signal = options?.signal;
    const owner = options?.hookOwner;
    const definition = options?.definition;
    const ownerAsk = options?.ownerAsk;
    const check = () => sessionOfCheck.run(owner?.sessionId, () => withExecutionMode(this.getMode(), () => this.checkActive(toolName, args, attribution, signal, owner, definition, ownerAsk)));
    // The cancellation race may release the permission caller, but the owning
    // turn still joins the actual check and any admitted hook/approval cleanup.
    return awaitPermission(() => owner ? owner.admit(check) : check(), signal);
  }

  private async checkActive(
    toolName: string,
    borrowedArgs: Record<string, unknown>,
    attribution: PermissionAttribution | undefined,
    signal?: AbortSignal,
    hookOwner?: TurnHookOwner,
    definition?: ToolDefinition,
    ownerAsk?: string,
  ): Promise<PermissionCheckResult> {
    assertPermissionActive(signal);
    const duplicate = isInvocationAdmitted(toolName, borrowedArgs);
    const args = captureOwnedJson(borrowedArgs) as Record<string, unknown>;
    const category = this.getCategory(toolName, args, definition);
    const baseAnalysis = analyzePermissionRequest(toolName, args, category);
    // Until the call is classified, with the outside ask among its reasons; after, said once (withOwnerAsk).
    const analysis = withOwnerAsk(baseAnalysis, ownerAsk, { kind: 'judgment' });
    const callId = crypto.randomUUID();
    const mode = this.getMode();
    // isInvocationAdmitted already revalidates the exact private invocation's
    // source, policy, mode owner and lifetime; this is not a new mode approval.
    if (duplicate) return buildPermissionResult(true, false, 'invocation_admission', 'invocation_already_admitted', analysis);
    const owner = currentExecutionModeOwner();
    const ownerRevision = owner?.getRevision();
    const surface = this.deps.gate.surfaceOf?.();
    // A call the daemon it is sent to decides (`hostDecides`: a daemon method on what the daemon keeps, a schedule or a
    // channel route), or one that acts on what the daemon holds (`outsideFolder`: a daemon capability), does not act in
    // this program's folder, so the folder's trust does not hold it: it is held as a read.
    const assertWorkspace = await autonomousWorkspaceConstraint(this.deps.gate, hostDecidesCall(args, definition) || outsideFolderCall(args, definition) ? 'read' : category, signal);
    const exposure = (this.deps.gate.ledger ?? getProcessUntrustedContentLedger()).captureTaintEvidence('turn');
    const authoritySnapshot = () => this.deps.configReader.getAutonomousSnapshot?.() ?? {
      permissions: this.deps.configReader.getSnapshot().permissions,
      autoApprove: this.deps.configReader.isAutoApproveEnabled(),
      directory: this.deps.configReader.getWorkingDirectory(),
    };
    const config = authoritySnapshot();
    const assertConfiguration = capturePermissionConfiguration(this.deps.configReader, authoritySnapshot, config);
    // The project this call was asked about (call-project.ts), else the settings owner's folder.
    const directory = projectOfDecision() ?? config.directory;
    // The call names its owned immutable capture; owner revisions enforce freshness.
    const authorityRevision = callId;
    const assertCurrent = () => {
      assertPermissionActive(signal);
      exposure.assertCurrent(); assertWorkspace();
      if (this.deps.gate.surfaceOf?.() !== surface) throw new Error('Execution source authority changed while deciding');
      assertConfiguration();
      if (!sameModeInForce(this.state, mode, () => this.getMode()) || owner?.getRevision() !== ownerRevision) throw new Error('Execution mode or owner changed while deciding');
    };
    await firePermissionHook(this.deps, 'Pre:permission:request', 'Pre', 'permission', 'request', { callId, toolName, category, analysis }, hookOwner);
    try {
      assertCurrent();
      this.deps.policyRuntimeState.recordPermissionRequest({ callId, tool: toolName, category, analysis, project: directoryHere(this.deps.configReader) ?? undefined });
      // The owner's never-run rules decide first, in every mode: nothing below may run what they forbid.
      const neverRun = await neverRunMatch(this.deps, callShellTexts(toolName, args, definition), directory ?? undefined, signal);
      if (neverRun) {
        assertCurrent();
        return emitAndReturn(this.deps, callId, toolName, category, neverRunResult(neverRun, analysis), hookOwner);
      }
      const ownerFacts = ownerOnlyFacts(this.deps.configReader, this.state, toolName, args, definition, category, directory ?? undefined);
      const cause = ownerOnlyCause(toolName, args, definition, ownerFacts, directory ?? undefined);
      const ownerOnly = cause?.kind;
      const rule = await ruleFactOf(this.deps, this.state, {
        toolName, args, category, mode, tools: config.permissions?.tools, ownerOnly, subjects: callSubjects(args, definition),
        policyEnabled: this.deps.featureFlags?.isEnabled('permissions-policy-engine') === true, options: { signal, assertCurrent },
      });
      const decided = askedByOwnerRule(classifyCall(mode, buildCallFacts(this.deps, {
        toolName, args, category, mode, surface, definition, ownerOnly, ownerOnlyBecause: cause?.because,
        directory, rule,
        untrustedRead: (this.deps.gate.ledger ?? getProcessUntrustedContentLedger()).hasIngestedThisTurn(),
      })), ownerAsk);
      const policyResult = policyResultOf(decided, withOwnerAsk(baseAnalysis, ownerAsk, decided));
      const safety = await assessExecutionSafety(this.deps, this.state, {
        callId, sourceId: callId, toolName, args, category, policyResult, decided, mode, signal, assertCurrent,
        workingDirectory: directory ?? undefined, authorityRevision, authoritySnapshot: captureJsonEntry({ ...config, directory }),
        actionRevision: callId, attribution, recipients: ownerFacts.recipients,
        outsideFolder: hostDecidesCall(args, definition) || outsideFolderCall(args, definition),
      });
      assertCurrent();
      // The owner's yes, after a wait, never outweighs a refusal put in force meanwhile (refusedSinceAsked).
      const answeredYes = safety.result.approved && safety.result.sourceLayer === 'user_prompt';
      const result = (answeredYes ? await refusedSinceAsked(this.deps, this.state, {
        toolName, args, definition, category, mode, ownerOnly,
        directory: directory ?? undefined, analysis: policyResult.analysis, signal,
      }) : undefined) ?? safety.result;
      noteJevDecision(this.deps, toolName, args, category, result);
      return emitAndReturn(this.deps, callId, toolName, category, result, hookOwner);
    } catch (error) {
      void firePermissionHook(this.deps, 'Fail:permission:request', 'Fail', 'permission', 'request', {
        callId,
        toolName,
        category,
        error: summarizeError(error),
      }, hookOwner);
      throw error;
    }
  }

  /**
   * The owner's `Pre:tool:<tool>` hooks on a call one tool makes inside
   * another (the registry's nested and ordinary on-behalf calls): the same
   * point a model's own call fires, in every permission mode. A deny or a
   * failing hook refuses the call; an ask is handed to the gate (`ownerAsk`)
   * so the owner decides; a rewrite is what is admitted and run. Nothing is
   * fired when no hook dispatcher is wired.
   */
  async preToolHooks(callId: string, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{
    readonly args: Record<string, unknown>;
    readonly refusal?: string;
    readonly ask?: string;
    readonly additionalContext?: string | undefined;
  }> {
    return runPreToolHooks(this.deps, callId, toolName, args, signal);
  }

  /**
   * Run Post:tool:<name> or Fail:tool:<name> hooks after a nested tool call settles.
   * Mirrors top-level tool hook coverage so nested calls (e.g. from codemode) never
   * bypass Post/Fail hook observability, opt-in output transforms, or taint tracking.
   */
  async postToolHooks(
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
    result: { readonly success: boolean; readonly output?: string | undefined; readonly error?: string | undefined },
  ): Promise<{
    readonly success?: boolean | undefined;
    readonly output?: string | undefined;
    readonly error?: string | undefined;
  }> {
    return runPostToolHooks(this.deps, callId, toolName, args, result);
  }

  /** Surface restrictions are declared by the host; Jev does not grant tool access. */
  async passesBoundary(toolName: string, args: Record<string, unknown>, options?: PermissionExecutionOptions): Promise<boolean> {
    assertSelectedModeCurrent(this.deps.configReader, this.state);
    assertPermissionActive(options?.signal);
    const captured = captureOwnedJson(args) as Record<string, unknown>;
    const assertWorkspace = await autonomousWorkspaceConstraint(this.deps.gate, this.getCategory(toolName, captured), options?.signal);
    assertWorkspace();
    return surfaceAllows(this.deps.gate, this.getCategory(toolName, captured));
  }

  /**
   * How the gate would classify this exact call now, without running it: the
   * mode, the category, the session answers and saved rules, the owner-only
   * list and the surface, through the same classifier `check` uses. No hook,
   * prompt or model request; a `judgment` result means a live call would ask
   * the decision model (or, without one, the owner).
   */
  async previewDecision(toolName: string, args: Record<string, unknown>, definition?: ToolDefinition, signal?: AbortSignal): Promise<{
    readonly mode: GatePresetName; readonly category: PermissionCategory; readonly decided: CallClass;
  }> {
    const captured = captureOwnedJson(args) as Record<string, unknown>;
    const mode = this.getMode();
    const category = this.getCategory(toolName, captured, definition);
    const config = this.deps.configReader.getSnapshot();
    const neverRun = await neverRunMatch(this.deps, callShellTexts(toolName, captured, definition), directoryHere(this.deps.configReader) ?? undefined, signal);
    if (neverRun) {
      const description = `your never-run rule "${neverRun.rule}" (${neverRun.why})`;
      return {
        mode,
        category,
        decided: {
          kind: 'fact',
          allow: false,
          basis: 'owner-rule',
          rule: { effect: 'deny', source: 'user-rule', description },
          decision: {
            state: 'refused',
            decidedBy: 'rule',
            reason: `refused by ${description}`,
            limit: description,
            next: ['carry on without this call and report that it was not run', 'only the owner can remove the rule'],
          },
        },
      };
    }
    const directory = directoryHere(this.deps.configReader) ?? undefined;
    const ownerOnly = recognizeOwnerOnly(toolName, captured, definition, ownerOnlyFacts(this.deps.configReader, this.state, toolName, captured, definition, category, directory), directory);
    const rule = await ruleFactOf(this.deps, this.state, {
      toolName, args: captured, category, mode, tools: config.permissions?.tools, ownerOnly, subjects: callSubjects(captured, definition),
      policyEnabled: this.deps.featureFlags?.isEnabled('permissions-policy-engine') === true, options: signal ? { signal } : {},
    });
    const decided = classifyCall(mode, buildCallFacts(this.deps, {
      toolName, args: captured, category, mode, surface: this.deps.gate.surfaceOf?.(), definition, ownerOnly,
      directory: directoryHere(this.deps.configReader), rule,
      untrustedRead: (this.deps.gate.ledger ?? getProcessUntrustedContentLedger()).hasIngestedThisTurn(),
    }));
    return { mode, category, decided };
  }

  /**
   * Search, map and read tools share explicit owner rules without per-path Jev calls.
   * `sessionId` is the hosted session asking; a session's own "deny for this
   * session" answer to a read then holds for the files those tools surface.
   */
  async readAccess(rawPath: string, sessionId?: string): Promise<'allow' | 'restricted'> {
    return runReadAccess(this.deps, this.state, rawPath, sessionId);
  }

  /**
   * getMode, Returns the active session permission mode from config.
   * Surfaces (mode pill) and the orchestrator's standing plan-mode instruction
   * read this to reflect the current mode. Defaults to jev-decides (ask-me with no working decision model).
   */
  getMode(): GatePresetName {
    return runGetMode(this.deps.configReader, this.state);
  }

  /** Capture the live host mode and its generation before entering an invocation scope. */
  captureExecutionMode(): { readonly mode: GatePresetName; assertCurrent(): void } {
    return runCaptureExecutionMode(this.deps.configReader, this.state);
  }

  /** The gate preset the current `permissions.mode` selects. */
  getPreset(): GatePreset {
    return runGetPreset(this.deps.configReader, this.state);
  }

  /**
   * The permission category of one call: the tool's declared category
   * (toolCategoryOf its registered definition), narrowed by what these
   * arguments do. A tool that declares none is 'delegate'.
   */
  getCategory(toolName: string, args: Record<string, unknown> = {}, definition?: Pick<ToolDefinition, 'category' | 'readModes' | 'tightens' | 'ownWorkingState'>): PermissionCategory {
    return resolveCategory(toolName, args, definition);
  }

  /**
   * The mode in force for a mode a session or surface chose: jev-decides is
   * ask-me while no decision model works, the same rule the configured mode
   * follows, so judgments go to the owner rather than to a model that cannot
   * answer. Read per call: setting up a decision model takes effect at once.
   * `explicitlyChosen`: the mode was chosen for this session or channel (a
   * Shift+Tab, a hosted session's mode, a channel profile), which counts as the
   * owner's choice like a saved one. Otherwise whether the saved setting is
   * the owner's or the shipped default decides, as for the configured mode.
   */
  modeInForce(chosen: unknown, explicitlyChosen = false): GatePresetName {
    return runModeInForce(this.deps.configReader, this.state, chosen, explicitlyChosen);
  }

  /**
   * The mode in force for a chosen mode, as {@link modeInForce} decides it,
   * with the chosen mode and why they differ, for the surfaces that report it
   * (sessions.permissionMode.get). A few settings reads; no request.
   */
  describeModeInForce(chosen: unknown, explicitlyChosen = false): PermissionModeInForce {
    return runDescribeModeInForce(this.deps.configReader, this.state, chosen, explicitlyChosen);
  }

  /** The calls just-vibes holds for the owner, oldest first. */
  listHeldForOwner(): readonly HeldForOwnerCall[] {
    return heldForOwnerLedger(this.deps.gate).list();
  }
}
