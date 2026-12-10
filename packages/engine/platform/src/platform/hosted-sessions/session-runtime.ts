import { effectivePermissionMode, isSettableGatePresetName, type GatePresetName } from '../gate/presets.js';
import { currentExecutionModeOwner, withExecutionModeOwner, type ExecutionModeOwner } from '../gate/execution-context.js';
import { emitPresetChanged } from '../runtime/emitters/gate.js';
import { readNativeConversationTurnPermit, type NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import type { ContentPart } from '../providers/interface.js';
import { readNativeConversationTurnStatus } from '../core/native-turn-admission.js';
/**
 * Each hosted session owns its conversation, orchestrator, tool registry and
 * execution-mode revision. Model providers, permissions and workspace services
 * stay on the shared floor. A session-owned dynamic context selects policy for
 * its turns without mutating daemon configuration or another session's mode.
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { ConversationManager } from '../core/conversation.js';
import { Orchestrator, type OrchestratorUserInputOptions } from '../core/orchestrator.js';
import { ToolRegistry } from '../tools/registry.js';
import { composeTurnTools } from '../agents/turn-composition.js';
import { registerDevicePhoneTool } from '../devices/device-phone-tool.js';
import { ContextAccountingHolder } from '../tools/context-accounting/index.js';
import { bindSessionContextAccounting } from '../tools/context-accounting/session-source.js';
import { FeatureAnnouncementStore, featureAnnouncementsPath } from '../runtime/feature-announcements.js';
import { createApprovalDerivedHandlers } from '../runtime/permissions/permission-composition.js';
import { readSessionContextUsage, type SessionLiveTurnControls } from '../control-plane/routes/session-runtime.js';
import { estimateConversationTokens } from '../core/context-compaction.js';
import { getCompactionSnapshot } from '../core/compaction-snapshots.js';
import type { ModelDefinition } from '../providers/registry.js';
import { withHostedSessionModel } from './model-route.js';
import { combinePreInputHookText, firePreInputHook } from '../hooks/dispatch-helpers.js';
import { MediaProviderRegistry, ensureBuiltinMediaProviders } from '../media/index.js';
import { createCodemodeImageGenerator } from '../tools/codemode/index.js';
import { HostedSessionBusyError, HostedSessionUnavailableError } from './errors.js';
import type { HostedWorkspaceFloor } from './workspace-floor.js';
import { createContractIntake } from '../contract/intake-route.js';
import { observeSessionContracts } from './session-contracts.js';
import { registerSessionFollowUps } from '../runtime/bootstrap-runtime-events.js';
import type { HostedDaemonRequestPath, HostedSurfaceTools, HostedSurfaceTurn } from './surface-turn.js';
import { askingQuestions, type QuestionAsker } from '../agents/agent-owner-questions.js';
import type { AgentWorkerSurface } from '../agents/orchestrator.js';
import type { ConfigRoutingOptions } from '../tools/goodvibes-runtime/config-routing.js';
import { projectSettingsInForce } from '../config/project-view.js';
import { watchSessionAnswers, type SessionAnswerWatch } from '../agents/agent-inlets.js';
import { callingAgentId } from '../agents/calling-agent.js';
import type { OwnerInbox } from '../control-plane/owner-inbox.js';
import type { QuestionInbox } from '../tools/query/index.js';
import { resolveSurfaceDirectory } from '../runtime/surface-root.js';
import { getProcessUntrustedContentLedger, withUntrustedContentScope } from '../security/untrusted-content.js';
import { currentTurn } from '../security/turn-boundary.js';
import {
  withOtherPartyInput,
  withOwnerInput,
  type TurnInputParty,
} from '../security/turn-input-party.js';
import { TURN_EXEC_CONTAINMENT } from '../tools/exec/containment.js';
import {
  resolveHarnessForProvider,
  type HostedHarnessManager,
  type HostedHarnessSelectionId,
  type ProviderHarnessRoutingMap,
} from '../harnesses/index.js';
import { HostedSessionHarnessBridge } from './harness-turn-bridge.js';

/**
 * Where a hosted session's client-owned settings live, when the session belongs
 * to a surface other than the host.
 *
 * Returns null when the session IS the host's own, the host's ConfigManager is
 * then already the right answer, and null when the host has no home directory
 * to resolve a sibling surface against, which is the honest outcome rather than
 * inventing a path. A hosted session on a host with no home keeps the host's
 * store, exactly as it did before, instead of writing somewhere nobody reads.
 *
 * Deliberately a PATH and not a ConfigManager: constructing a manager for
 * another surface runs that surface's load migrations and shared-config
 * bootstrap. That is a non-owner rewriting a store it does not own, the very
 * class of defect this is here to close, and it would be self-defeating to
 * reintroduce it while fixing it.
 */
function resolveClientOwnedStore(
  services: HostedWorkspaceFloor['services'],
  originSurface: string,
): { readonly surface: string; readonly settingsPath: string } | null {
  if (originSurface === services.surfaceRoot) return null;
  const home = services.configManager.getHomeDirectory();
  if (!home) return null;
  return {
    surface: originSurface,
    settingsPath: resolveSurfaceDirectory(home, originSurface, 'settings.json'),
  };
}

/** What a hosted session's loop is composed with. */
export interface HostedSessionRuntimeOptions {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly floor: HostedWorkspaceFloor;
  readonly permissionMode?: GatePresetName | undefined;
  /**
   * Whether `permissionMode` was chosen for the session (by its creator, or
   * changed since) rather than copied from the saved setting when it was made.
   * Absent: chosen when `permissionMode` is given.
   */
  readonly permissionModeChosen?: boolean | undefined;
  /**
   * Whether the host still holds the session behind a keyed tool-state file
   * (by file-name token). Omitted, those files are never reclaimed.
   */
  readonly isSessionResumable?: ((sessionToken: string) => boolean) | undefined;
  readonly permissionModeChanged?: ((mode: GatePresetName) => Promise<void>) | undefined;
  /**
   * The base system prompt for this session's turns. The orchestrator appends
   * the runtime-awareness block itself, so this is the product's own operator
   * policy and nothing more.
   */
  readonly systemPrompt: string;
  /**
   * This session's model, already resolved against the live registry (see
   * model-route.ts). Omitted ⇒ the session follows the shared registry's
   * current selection, exactly as a terminal does.
   */
  readonly model?: ModelDefinition | undefined;
  /**
   * The surface this session was created FOR, `agent`, `tui`, `webui`.
   *
   * A hosted session is composed inside the host, and it used to take the host's
   * identity with it. That is wrong in a way that is invisible until it costs a
   * session: an agent conversation hosted by a `tui`-rooted floor resolved every
   * client-owned setting against the TUI's store, so enabling the wake word
   * changed the TUI and reported success to a user who was talking to the agent.
   *
   * Omitted ⇒ the host's own surface, which is right only when the host created
   * the session for itself.
   */
  readonly originSurface?: string | undefined;
  /** The daemon's bearer token, read live; the context tool's Cloudflare status counts it as the Worker operator token. */
  readonly cloudflareAuthToken?: (() => string | null) | undefined;
  /**
   * The owner inbox: the session's `query` tool asks there and the answer comes back into this conversation on
   * its next model request; answered while the session is closed, it is taken when the session is next opened.
   * Absent: no `query`.
   */
  readonly ownerQuestions?: HostedOwnerQuestions | undefined;
  /** The daemon's trigger supervisor; the session's `trigger` tool creates and manages triggers on it. Absent: no `trigger` tool. */
  readonly triggers?: import('../triggers/manager.js').TriggerManager | undefined;
  /**
   * The daemon's project work plan. A session in that project keeps and reads it
   * with `work_plan`; a session in another workspace is told where the plan
   * lives. A surface turn that brings its own plan tool (the Agent's
   * `agent_work_plan`) decides for itself. Absent: no `work_plan` tool.
   */
  readonly workPlan?: (import('../tools/work-plan/index.js').WorkPlanToolStore & { readonly projectRoot: string }) | undefined;
  /**
   * What the engine keeps about the contracts this session starts
   * (session-contracts.ts): the record's list, and a notice when the session
   * says a contract's question or outcome. Omitted, the session still says
   * them in its conversation and lists nothing.
   */
  readonly contracts?: HostedSessionContractSink | undefined;
  /**
   * The origin surface's own turn (surface-turn.ts): its tools join the
   * platform's in this session's registry, and each model request's system
   * prompt is composed by it, with `systemPrompt` as its base. Omitted ⇒ the
   * platform tools and `systemPrompt` as it is.
   */
  readonly surfaceTurn?: HostedSurfaceTurn | undefined;
  /** The daemon's own request path, handed to the surface turn's tools. */
  readonly daemonRequests?: HostedDaemonRequestPath | undefined;
  /**
   * Whether a client is attached to this session now, read when a turn's
   * command stops on a terminal prompt or fetches localhost: attached, the
   * person there is asked. Omitted ⇒ no one is attached.
   */
  readonly attended?: (() => boolean) | undefined;
  /**
   * Called when something that held the session busy has let go: a submitted
   * message's turn settled (answered, failed or refused) or a queued message
   * was deleted. The host rechecks whether the session is free on it instead
   * of polling.
   */
  readonly busyEnded?: (() => void) | undefined;
  /** Optional hosted CLI harness selection for this session (`'native'` by default). */
  readonly harness?: HostedHarnessSelectionId | undefined;
  /** Unified hosted CLI harness manager for non-native session turns. */
  readonly hostedHarnesses?: HostedHarnessManager | undefined;
}

/** The engine's side of a session's contracts. */
export interface HostedSessionContractSink {
  /** The contracts the session's record lists now. */
  contractIds(): readonly string[];
  /** A contract was created under this session. */
  started(contractId: string): void;
  /** The session said a contract's question or outcome in its conversation. */
  said(line: string): void;
}

/** How a message reached a hosted session (see `HostedSessionRuntime.submit`). */
export interface HostedSubmitOptions {
  readonly operatorInput?: boolean | undefined;
  readonly answersContractQuestion?: string | undefined;
  readonly ownerTyped?: boolean | undefined;
  /** True when `Pre:input:submit` already ran at the ingress surface before broker submission. */
  readonly preInputChecked?: boolean | undefined;
}

/** What a hosted session's message carries into its turn, submitted or sent into the running one. */
function hostedInputOptions(ownerTyped: boolean, correlationId: string | undefined, submitOptions: HostedSubmitOptions | undefined): OrchestratorUserInputOptions {
  return {
    // An operator's message is the owner's request for its own turn (and only that turn).
    ...(submitOptions?.operatorInput === true ? { ownerRequest: true } : {}),
    ...(submitOptions?.answersContractQuestion !== undefined ? { answersContractQuestion: submitOptions.answersContractQuestion } : {}),
    origin: {
      source: 'hosted-session',
      surface: 'service',
      ...(ownerTyped ? { ownerDirect: true } : {}),
      // Carry only the broker's correlation identity. It associates this
      // actual turn with its submitting input; it conveys no authority.
      ...(correlationId === undefined ? {} : { metadata: { correlationId } }),
    },
  };
}

const PRE_INPUT_HOOK_BLOCKED_PREFIX = 'Pre:input:submit blocked: ';

function formatPreInputHookBlockedMessage(reason?: string): string {
  const detail = reason?.trim() || 'Input blocked by Pre:input:submit hook.';
  return /^Pre:input:submit\b/i.test(detail) ? detail : `${PRE_INPUT_HOOK_BLOCKED_PREFIX}${detail}`;
}

/** Deterministic terminal refusal when a Pre:input:submit hook blocks or empties a hosted submission or steer. */
export class PreInputHookBlockedError extends Error {
  readonly code = 'PRE_INPUT_HOOK_BLOCKED';
  readonly retryable = false;
  constructor(reason?: string) {
    super(formatPreInputHookBlockedMessage(reason));
    this.name = 'PreInputHookBlockedError';
  }
}

/**
 * A composed hosted session. Everything a caller needs to drive one turn, read
 * its history, and take it apart again.
 */
export interface HostedSessionRuntime {
  readonly sessionId: string;
  readonly conversation: ConversationManager;
  readonly toolRegistry: ToolRegistry;
  readonly orchestrator: Orchestrator;
  /** The per-call cancel / queued-message surface the session verbs act on. */
  readonly liveTurnControls: SessionLiveTurnControls & {
    getPermissionMode(): GatePresetName;
    setPermissionMode(mode: GatePresetName): Promise<void>;
  };
  /** True while a turn is in flight. */
  isRunning(): boolean;
  /**
   * Submit a user message. Resolves when this message's own turn has ended,
   * including a message queued behind a running turn. Rejects when the session
   * is shut down before the message is delivered, so the caller never records
   * an unanswered message as consumed. `operatorInput` says an authenticated
   * operator sent it (not a channel, schedule or other automation), which is
   * what starts a new untrusted-content turn for this session.
   * `answersContractQuestion` (an open escalation id of this session's
   * contracts) sends the message to that contract as the owner's answer.
   * `ownerTyped`: the daemon established that the owner typed it into their own
   * program attached to this session (a person's credential, the program's
   * label and a person's claim, checked where the request entered; never the
   * caller's word). Their turn then edits and runs commands in this session's
   * project under their mode, exactly as a conversation in a terminal there.
   */
  submit(text: string, correlationId?: string, options?: HostedSubmitOptions): Promise<void>;
  /**
   * Put a message into the turn running now (`sessions.steer` while one runs): it joins that turn before its next
   * request to the model. False when no turn runs: the caller submits it instead, which starts one.
   * Throws {@link PreInputHookBlockedError} when `Pre:input:submit` blocks or empties the steer.
   */
  steer(text: string, correlationId?: string, options?: HostedSubmitOptions): Promise<boolean>;
  /** Dedicated native delivery; refuses queue acceptance and requires actual completion. */
  /** `content`: what the model receives when the request carried files (the text with them); its text alone otherwise. */
  submitNative(permit: NativeConversationTurnPermit, inputId: string, correlationId: string, content?: ContentPart[]): Promise<void>;
  /** Interrupt the in-flight turn. Returns whether one was running. */
  cancel(): boolean;
  cancelNative(permit: NativeConversationTurnPermit): boolean;
  /** Currently selected execution harness (`'native'` or a hosted CLI harness id). */
  getHarness(): HostedHarnessSelectionId;
  /** Switch the session's execution harness (`'native'` clears any active CLI harness subprocess). */
  setHarness(harness: HostedHarnessSelectionId): Promise<void>;
  dispose(): void | Promise<void>;
}

/** Compose one hosted session's loop over an already-acquired workspace floor. */
export function createHostedSessionRuntime(options: HostedSessionRuntimeOptions): HostedSessionRuntime {
  const services = options.floor.services;
  // The mode this session chose. The permission manager reads it through
  // modeInForce, so jev-decides asks the owner while no decision model works
  // and hands decisions to Jev as soon as one does, without a mode change.
  let permissionMode = options.permissionMode ?? effectivePermissionMode(services.configManager.get('permissions.mode'), services.configManager.get('behavior.autoApprove') === true);
  // A mode copied from the saved setting is the setting's: the shipped default
  // still waits for a measured decision model. One chosen for the session, by
  // its creator or later, is the owner's choice, like a saved one.
  let permissionModeChosen = options.permissionMode !== undefined && options.permissionModeChosen !== false;
  let modeRevision = 0;
  let permissionModePersisted = true;
  let pendingModeWrite: Promise<void> | undefined;
  let disposed = false;
  const assertModeLive = (): void => { if (disposed) throw new Error('Hosted execution mode owner is disposed'); };
  const modeOwner: ExecutionModeOwner = {
    getMode() { assertModeLive(); return permissionMode; },
    getRevision() { assertModeLive(); return modeRevision; },
    isChosen() { assertModeLive(); return permissionModeChosen; },
  };
  const originSurface = options.originSurface?.trim() || services.surfaceRoot;
  const clientOwnedStore = resolveClientOwnedStore(services, originSurface);
  const configRouting: ConfigRoutingOptions = { hostsDaemon: true, ...(clientOwnedStore ? { clientOwnedStore } : {}) };
  const sessionId = options.sessionId;
  // This session's own untrusted-content window. Every turn runs inside it, so
  // what its tools read is recorded under it and its outward actions are judged
  // against it alone: another session's pages never count against this one's
  // sends. The window opens empty when the loop is composed.
  const contentScope = hostedSessionContentScope(sessionId);
  const ledger = getProcessUntrustedContentLedger();
  withUntrustedContentScope(contentScope, () => ledger.startTurn());
  const conversation = new ConversationManager();
  const toolRegistry = new ToolRegistry();
  const contextAccountingHolder = new ContextAccountingHolder();

  // Per-session selection over the ONE shared registry (model-route.ts): every
  // mutation still lands on the shared instance; only `getCurrentModel` differs.
  const providerRegistry = options.model
    ? withHostedSessionModel(services.providerRegistry, options.model)
    : services.providerRegistry;

  const promptLifetime = new AbortController();
  const autonomousHost = { port: services.judgment.port, permissionManager: services.permissionManager,
    config: services.configManager, signal: promptLifetime.signal, workspaceTrust: services.workspaceTrust };
  const announcementStore = new FeatureAnnouncementStore(featureAnnouncementsPath(services.configManager));
  const approvalHandlers = createApprovalDerivedHandlers({
    autonomousHost,
    requestApproval: services.requestApproval,
    configManager: services.configManager,
    featureFlags: services.featureFlags,
    announcementStore,
    attended: options.attended,
    // The mode in force, not only the one chosen: with no working decision
    // model, jev-decides asks the owner here as it does for tool calls.
    permissionMode: () => services.permissionManager.modeInForce(permissionMode, permissionModeChosen),
  });

  const inbox = options.ownerQuestions;
  // The owner's answer to this session's question rides its next model request; one given while the
  // session was closed waited in the store and is read once here, as the session is opened again.
  const answers = inbox ? watchSessionAnswers(conversation, () => sessionId) : null;
  answers?.open(sessionId);
  // An agent one of this session's turns starts runs under this session's mode owner; its questions come back here once it stops.
  hostedTurnSessions.set(modeOwner, sessionId);
  // A worker this session's turns spawn is built for this session's surface, as
  // that surface's own process builds its workers, with this session's routing.
  const decorateWorkerRegistry = options.surfaceTurn?.decorateWorkerRegistry;
  if (decorateWorkerRegistry) {
    hostedWorkerSurfaces.set(modeOwner, Object.freeze({
      id: originSurface,
      surfaceRoot: originSurface,
      configRouting,
      ...(options.surfaceTurn?.platformToolAdmission ?? {}),
      decorateRegistry: decorateWorkerRegistry,
    }));
  }
  if (answers) hostedSessionWatches.set(sessionId, answers);
  const ownerQuestions = inbox && answers
    ? askingQuestions(inbox, () => ({ session: sessionId, host: 'hosted', sessionWatch: answers }))
    : undefined;

  // The project's own facilities, the ones every other turn of the host in this project uses (workspace-floor.ts
  // `project`): its tool servers, its checklist, its changed-files record, its long-output folder.
  const project = options.floor.project;
  const sessionHookDispatcher = project?.hookDispatcher ?? services.hookDispatcher;
  const existingMediaProviders = (services as { readonly mediaProviders?: MediaProviderRegistry | undefined }).mediaProviders;
  const sessionMediaProviders = existingMediaProviders ?? (() => {
    const registry = new MediaProviderRegistry();
    ensureBuiltinMediaProviders(registry, services.artifactStore, providerRegistry, {
      secrets: services.secretsManager,
      visionFallbackModel: () => services.configManager.get('provider.visionFallbackModel').trim() || undefined,
    });
    return registry;
  })();
  const workPlanProject = options.workPlan && !options.surfaceTurn ? options.workPlan : undefined;
  const workPlanHere = workPlanProject && resolve(workPlanProject.projectRoot) === resolve(options.workspaceRoot) ? workPlanProject : undefined;
  if (!project && workPlanProject && !workPlanHere) {
    toolRegistry.declareElsewhere(['work_plan'], {
      reason: `The work plan the daemon keeps is for its own project (${workPlanProject.projectRoot}), not this session's workspace (${options.workspaceRoot}).`,
      next: "Use work_plan from a GoodVibes session opened in that project, or start the hosted session in the daemon's project.",
    });
  }
  // The one composition every turn has (agents/turn-composition.ts): this session's host facts, the project's
  // environment, and the session's program (its surface, admission and settings routing; a surface turn that brings
  // its own plan tool is not offered the project's checklist as `work_plan`).
  const registeredTools = composeTurnTools(toolRegistry, {
    ...(project ? { project } : {}),
    program: {
      // The session's OWN surface, not the host's. Everything keyed on this,
      // per-surface tool state under `.goodvibes/<surface>/`, and the store that
      // answers client-owned settings, follows the surface the session belongs to.
      surfaceRoot: originSurface,
      // This process IS the daemon, so daemon-owned keys are already local. What
      // must NOT be local is a client-owned key belonging to another surface, and
      // that is what `clientOwnedStore` redirects: to the originating surface's
      // own settings file, which the live surface is already watching.
      configRouting,
      // The surface's own admission for read and settings, as its own process builds them.
      ...(options.surfaceTurn?.platformToolAdmission ?? {}),
      ownPlanTool: options.surfaceTurn !== undefined,
    },
    host: {
    ...(ownerQuestions ? { ownerQuestions } : {}),
    ...(workPlanHere ? { workPlan: workPlanHere } : {}),
    ...(options.triggers ? { triggers: options.triggers } : {}),
    // A terminal-app session finds and runs GoodVibes' own capabilities; the Agent's turn brings its own pair.
    ...(options.floor.capabilityTools && !options.surfaceTurn ? { capabilityTools: options.floor.capabilityTools } : {}),
    // Shared per WORKSPACE, deliberately: two sessions editing one tree must
    // agree about the file they both just wrote (see workspace-floor.ts).
    fileCache: services.fileCache,
    projectIndex: services.projectIndex,
    fileUndoManager: services.fileUndoManager,
    modeManager: services.modeManager,
    runtimeBus: services.runtimeBus,
    processManager: services.processManager,
    agentManager: services.agentManager,
    agentMessageBus: services.agentMessageBus,
    webSearchService: services.webSearchService,
    workflowServices: services.workflow,
    // `state mode=memory` reads and writes the workspace's one memory store.
    ...(services.memoryAccess ? { memoryAccess: services.memoryAccess } : {}),
    // The person's remote runners and owner profile, as every other turn of the host has them. A surface turn that
    // brings its own `profile` (the Agent's, over the same daemon methods) keeps it: two tools cannot hold one name, and
    // the session could not be made at all (every Agent message to the daemon failed before reaching the model).
    ...(options.floor.hostTools?.remoteRunnerRegistry ? { remoteRunnerRegistry: options.floor.hostTools.remoteRunnerRegistry } : {}),
    ...(options.floor.hostTools?.personalCapture && !options.surfaceTurn ? { personalCapture: options.floor.hostTools.personalCapture } : {}),
    sessionOrchestration: services.sessionOrchestration,
    // Per SESSION: without it every task-tool ref lands in the unowned legacy
    // namespace and owner-existence reaping cannot run.
    resolveSessionId: () => sessionId,
    resolveConversation: () => conversation,
    generateImage: createCodemodeImageGenerator(sessionMediaProviders),
    ...(options.isSessionResumable ? { isSessionResumable: options.isSessionResumable } : {}),
    // A model changing a hook is always put to the owner, whatever the mode or earlier answers.
    hookDispatcher: services.hookDispatcher,
    hookChangeGate: (request, { signal }) => services.permissionManager.checkHookChange(request, { signal }),
    // A delegation nothing the owner said settles, and the decision model could not read, is put to the owner in the ordinary approval prompt.
    delegationAsk: (question, { signal }) => services.permissionManager.askDelegation(question, { signal }),
    contractRunner: options.floor.contractRunner,
    projectRoot: options.workspaceRoot,
    sandboxSessionRegistry: services.sandboxSessionRegistry,
    workingDirectory: options.workspaceRoot,
    archetypeLoader: services.archetypeLoader,
    ...(options.cloudflareAuthToken ? { cloudflareAuthToken: options.cloudflareAuthToken } : {}),
    configManager: services.configManager,
    providerRegistry,
    toolLLM: services.toolLLM,
    featureFlags: services.featureFlags,
    serviceRegistry: services.serviceRegistry,
    secretsManager: services.secretsManager,
    overflowHandler: services.overflowHandler,
    contextAccountingHolder,
    // A file the read tool would gate must not leak its content through a
    // search, the same filter a terminal composition installs.
    readAccessFilter: async (path: string) => (await services.permissionManager.readAccess(path, sessionId)) === 'allow',
    sandboxEscalationHandler: approvalHandlers.sandboxEscalationHandler,
    execPromptAnswerHandler: approvalHandlers.execPromptAnswerHandler,
    localhostFetchApproval: approvalHandlers.localhostFetchApproval,
    onSandboxedRun: approvalHandlers.onSandboxedRun,
    // The one rule every door's turn runs its commands under (tools/exec/containment.ts): the shared sandbox
    // setting decides the boundary and the gate under the owner's mode decides the command; a hosted turn is not
    // refused a command a terminal turn in the same folder would run. Nothing here reads the wire.
    execContainment: TURN_EXEC_CONTAINMENT,
    },
  });

  if (options.floor.devicePosture) registerDevicePhoneTool(toolRegistry, options.floor.devicePosture);

  // What the current turn answers, and whether an authenticated operator sent
  // it, live in the turn's own record (security/turn-boundary.ts currentTurn),
  // opened by the orchestrator per turn: a message queued behind a running
  // turn cannot change what that turn's prompt or tools read.
  // The surface's own tools go in after the platform's, once per composed session.
  const surfaceTurn = options.surfaceTurn;
  let surfaceTools: HostedSurfaceTools | undefined;
  try {
    surfaceTools = surfaceTurn?.registerTools({ registry: toolRegistry, sessionId, workspaceRoot: options.workspaceRoot, floor: options.floor, providerRegistry,
      ...(options.daemonRequests ? { daemonRequests: options.daemonRequests } : {}) });
  } catch (error) {
    // Nothing else holds this session yet: release what was composed so far.
    answers?.dispose();
    if (answers && hostedSessionWatches.get(sessionId) === answers) hostedSessionWatches.delete(sessionId);
    hostedTurnSessions.delete(modeOwner);
    hostedWorkerSurfaces.delete(modeOwner);
    promptLifetime.abort();
    void registeredTools.dispose().catch((disposeError: unknown) => {
      logger.debug('[hosted-sessions] tool state disposal raised', { sessionId, error: summarizeError(disposeError) });
    });
    throw error;
  }
  // The host's own decoration (mail and calendar, the paired phone), after the session's own tools: a surface turn
  // that brings its own `google` keeps it.
  try { options.floor.hostTools?.decorateRegistry?.(toolRegistry); }
  catch (error) { logger.warn('[hosted-sessions] the host\'s own tools were not added to a session; it runs without them', { sessionId, error: summarizeError(error) }); }
  // One composition per model-request signal: a turn's retries and tool rounds share it.
  const surfacePromptBySignal = new WeakMap<AbortSignal, Promise<{ readonly staticSystemPrompt: string; readonly dynamicSystemSuffix?: string | undefined }>>();
  const resolveSurfacePrompt = (signal?: AbortSignal) => {
    const existing = signal ? surfacePromptBySignal.get(signal) : undefined;
    if (existing) return existing;
    const promptInput = {
      sessionId, workspaceRoot: options.workspaceRoot, basePrompt: options.systemPrompt, providerRegistry,
      turnText: currentTurn()?.requestText ?? null, signal,
    };
    const composed = surfaceTurn?.splitSystemPrompt
      ? Promise.resolve(surfaceTurn.splitSystemPrompt(promptInput))
      : Promise.resolve(surfaceTurn!.systemPrompt(promptInput)).then((staticSystemPrompt) => ({
        staticSystemPrompt,
        dynamicSystemSuffix: undefined as string | undefined,
      }));
    if (signal) surfacePromptBySignal.set(signal, composed);
    return composed;
  };
  const getSystemPrompt = surfaceTurn
    ? (signal?: AbortSignal): string | Promise<string> => resolveSurfacePrompt(signal).then((p) => p.staticSystemPrompt)
    : (): string => options.systemPrompt;
  const getDynamicSystemPrompt = surfaceTurn?.splitSystemPrompt
    ? (signal?: AbortSignal): Promise<string | undefined> => resolveSurfacePrompt(signal).then((p) => p.dynamicSystemSuffix?.trim() || undefined)
    : undefined;

  const orchestrator = new Orchestrator({
    conversation,
    // A hosted session has no viewport. The scroll seam is the renderer's, and
    // reporting a fixed height is honest here rather than pretending to measure
    // a terminal that is not attached.
    getViewportHeight: () => 0,
    scrollToEnd: () => {},
    toolRegistry,
    permissionManager: services.permissionManager,
    getSystemPrompt,
    ...(getDynamicSystemPrompt ? { getDynamicSystemPrompt } : {}),
    // The project's dispatcher (its hooks file, its hook trace), the one every turn of the host in the project fires.
    hookDispatcher: sessionHookDispatcher,
    flagManager: services.featureFlags,
    runtimeBus: services.runtimeBus,
    sessionId,
    services: {
      agentManager: services.agentManager,
      contractRunner: options.floor.contractRunner,
      contractIntake: createContractIntake({ runner: options.floor.contractRunner, projectRoot: options.workspaceRoot, getSelectedModel: () => providerRegistry.getCurrentModel() }),
    },
  });
  // The project's code index, opened when its keeping is on (absent otherwise).
  const projectCode = project?.codeIndex?.();
  orchestrator.setCoreServices({
    // The turn's folder is this session's project, not the folder of the settings the daemon lends its floor (the
    // daemon's own folder): the environment line, "this project" memory and verification records follow it.
    configManager: project?.configManager ?? projectSettingsInForce(services.configManager, options.workspaceRoot),
    providerRegistry,
    // A session-mode contract's unit is this session's own turns.
    contractHooks: options.floor.contractRunner.hooks(),
    // Tasks another session handed to this one are said at the start of each turn until accepted.
    sessionOrchestration: services.sessionOrchestration,
    // The owner's memory for this project and their own, and the project's code context while its index is kept, given
    // to each turn as the host's other turns in the project are given them.
    ...(options.floor.hostTools?.memoryRegistry ? { memoryRegistry: options.floor.hostTools.memoryRegistry } : {}),
    ...(projectCode ? { codeIndex: projectCode.source, isCodeInjectionSettingEnabled: () => true } : {}),
  });

  // context_accounting answers for this session: its injections, token use and compaction.
  const unbindContextAccounting = bindSessionContextAccounting(contextAccountingHolder, {
    orchestrator,
    getSessionId: () => sessionId,
    getContextWindow: () => {
      const known = providerRegistry.getKnownContextWindowForModel(providerRegistry.getCurrentModel());
      return known !== null && known > 0 ? known : null;
    },
    runtimeBus: services.runtimeBus,
  });

  // The agents and contracts this session started, and only those, come back to
  // its next turn when they end, as they do in the terminal apps.
  const stopFollowUps = registerSessionFollowUps({
    runtimeBus: services.runtimeBus,
    agentManager: services.agentManager,
    contractRunner: options.floor.contractRunner,
    sessionId,
    queueConversationFollowUp: (item) => orchestrator.enqueueConversationFollowUp(item),
  });

  // The contracts this session starts talk back to it: their questions for the
  // owner and their outcomes are the session's replies.
  const contracts = options.contracts;
  const listed = new Set<string>();
  const stopContracts = observeSessionContracts({
    sessionId,
    runner: options.floor.contractRunner,
    contractIds: () => contracts?.contractIds() ?? [...listed],
    started: (contractId) => {
      listed.add(contractId);
      contracts?.started(contractId);
    },
    say: (line) => {
      conversation.addNotice(line, { level: 'info', kind: 'contract' });
      contracts?.said(line);
    },
  });

  // After the turn's own settling steps in this tick, so the host's recheck reads the orchestrator at rest.
  const busyEnded = (): void => { if (options.busyEnded) queueMicrotask(options.busyEnded); };
  const harnessBridge = new HostedSessionHarnessBridge({
    sessionId,
    workspaceRoot: options.workspaceRoot,
    conversation,
    runtimeBus: services.runtimeBus,
    permissionManager: services.permissionManager,
    requestApproval: services.requestApproval,
    userRuleStore: services.userPermissionRuleStore,
    getPermissionMode: () => services.permissionManager.modeInForce(permissionMode, permissionModeChosen),
    sandboxEnabled: () => services.configManager.get('sandbox.enabled'),
    resolveProviderHarness: (explicitHarness) => {
      let currentModel: ReturnType<typeof providerRegistry.getCurrentModel> | undefined;
      try {
        currentModel = providerRegistry.getCurrentModel();
      } catch {
        currentModel = undefined;
      }
      const modelRef = currentModel?.registryKey ?? (services.configManager.get('provider.model') as string | undefined);
      const providerId = currentModel?.provider;
      const providerHarnesses = services.configManager.get('provider.harnesses') as ProviderHarnessRoutingMap | undefined;
      const legacySessionHarness = services.configManager.get('provider.harness') as string | undefined;
      const harness = resolveHarnessForProvider({
        ...(explicitHarness !== undefined ? { explicitHarness } : {}),
        ...(providerId !== undefined ? { provider: providerId } : {}),
        ...(modelRef !== undefined ? { model: modelRef } : {}),
        ...(providerHarnesses !== undefined ? { providerHarnesses } : {}),
        ...(legacySessionHarness !== undefined ? { legacySessionHarness } : {}),
      });
      return {
        harness,
        ...(providerId !== undefined ? { provider: providerId } : {}),
        ...(modelRef !== undefined ? { model: modelRef } : {}),
      };
    },
    ...(options.hostedHarnesses !== undefined ? { hostedHarnesses: options.hostedHarnesses } : {}),
    ...(options.harness !== undefined ? { initialHarness: options.harness } : {}),
    isSessionBusy: () => orchestrator.isTurnInFlight || orchestrator.isBusy,
  });
  const runtime: HostedSessionRuntime = {
    sessionId,
    conversation,
    toolRegistry,
    orchestrator,
    liveTurnControls: {
      getPermissionMode: () => modeOwner.getMode(),
      isPermissionModeChosen: () => permissionModeChosen,
      setPermissionMode: async mode => {
        assertModeLive();
        if (!isSettableGatePresetName(mode)) throw new Error('Invalid hosted execution mode');
        const previousMode = permissionMode;
        // Choosing the mode the session already copied from the setting makes it the owner's choice.
        const newlyChosen = !permissionModeChosen;
        permissionModeChosen = true;
        if (previousMode === mode && !newlyChosen && pendingModeWrite) return pendingModeWrite;
        if (previousMode === mode && !newlyChosen && permissionModePersisted) return;
        const changed = previousMode !== mode;
        if (changed || newlyChosen) {
          permissionMode = mode;
          modeRevision++;
          // An admission belongs to its captured mode. Retire the pending turn
          // before persistence can await, including a return to the prior mode.
          if (orchestrator.isTurnInFlight) orchestrator.abort();
          if (harnessBridge.isRunning()) harnessBridge.cancel();
        }
        const revision = modeRevision;
        permissionModePersisted = false;
        const write = Promise.resolve().then(() => options.permissionModeChanged?.(mode)).then(() => {
          assertModeLive();
          if (modeRevision === revision) permissionModePersisted = true;
        });
        pendingModeWrite = write;
        try { await write; }
        finally {
          if (pendingModeWrite === write) pendingModeWrite = undefined;
          // A failed durable write rejects the operator request. The in-memory
          // selection remains real and observable; a same-mode retry saves it.
          if (changed && !disposed) emitPresetChanged(services.runtimeBus, { sessionId, traceId: randomUUID(), source: 'hosted-session-mode' }, {
            mode, previousMode, preset: mode, previousPreset: previousMode,
          });
        }
      },
      // The last request's input tokens once a turn has run; before that, the
      // estimate of what the next request would send.
      getContextUsage: () => readSessionContextUsage(
        orchestrator.lastInputTokens > 0 ? orchestrator.lastInputTokens : estimateConversationTokens(conversation.getMessagesForLLM()),
        providerRegistry,
      ),
      cancelTurn: (expectedTurnId: string) => harnessBridge.isRunning()
        ? (harnessBridge.cancel(expectedTurnId) ? { status: 'cancellation-requested' as const, turnId: expectedTurnId } : { status: 'turn-not-found' as const })
        : orchestrator.cancelTurn(expectedTurnId),
      cancelToolCall: (callId: string) => orchestrator.cancelToolCall(callId),
      listQueuedMessages: () => orchestrator.listQueuedMessages(),
      editQueuedMessage: async (id: string, text: string): Promise<boolean> => {
        if (disposed || !text.trim()) return false;
        const exists = orchestrator.listQueuedMessages().some((m) => m.id === id);
        if (!exists) return false;
        if (!sessionHookDispatcher) return orchestrator.editQueuedMessage(id, text);
        const inputHook = await firePreInputHook(sessionHookDispatcher, sessionId, {
          text,
          surface: 'daemon',
          delivery: 'follow-up',
        });
        if (disposed) return false;
        if (!inputHook.allowed) {
          conversation.addInputNotice(inputHook.reason ?? 'Queued message edit blocked by Pre:input:submit hook.');
          return false;
        }
        const finalText = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
        if (!finalText.trim()) {
          conversation.addInputNotice('Queued message edit rewritten to empty text by Pre:input:submit hook.');
          return false;
        }
        return orchestrator.editQueuedMessage(id, finalText);
      },
      deleteQueuedMessage: (id: string) => {
        const deleted = orchestrator.deleteQueuedMessage(id);
        busyEnded();
        return deleted;
      },
      restoreCompactionSnapshot: (snapshotRef: string) => {
        if (disposed) {
          return { restored: false, reason: 'This hosted session is no longer running.' };
        }
        if (orchestrator.isTurnInFlight || orchestrator.isCompacting || orchestrator.isBusy || harnessBridge.isRunning()) {
          return { restored: false, reason: 'A turn or compaction is still running, or queued messages are pending; wait for it to finish, then try again.' };
        }
        const ref = snapshotRef.trim() || 'latest';
        const snapshot = getCompactionSnapshot(ref, sessionId);
        if (!snapshot) {
          return { restored: false, reason: `No pre-compaction snapshot matched "${ref}".` };
        }
        conversation.fromJSON(snapshot.before as Parameters<typeof conversation.fromJSON>[0]);
        return {
          restored: true,
          snapshotId: snapshot.snapshotId,
          messagesBefore: snapshot.messagesBefore,
          tokensBeforeEstimate: snapshot.tokensBeforeEstimate,
        };
      },
    },
    isRunning: () => orchestrator.isTurnInFlight || harnessBridge.isRunning(),
    submit: async (text: string, correlationId?: string, submitOptions?: HostedSubmitOptions): Promise<void> => {
      if (disposed) throw new HostedSessionUnavailableError(sessionId, 'its loop was shut down before this message was delivered');
      // `ownerDirect` decides the gate's surface authority, so it is set only
      // when the daemon established that the owner typed this into their own
      // program attached to the session (`ownerTyped`, operator input only):
      // then the turn is theirs at work in this session's project, like their own
      // terminal conversation there. Any other verb call carrying an operator
      // token stays a service-surface instruction. The window is this
      // session's own, and an operator's input starts its next turn here. Only
      // when no turn is in flight: a message queued behind a running turn must
      // not erase the evidence that turn's pending send is judged against.
      // Channel and automation input never starts one, so their exposure accumulates.
      const ownerTyped = submitOptions?.operatorInput === true && submitOptions.ownerTyped === true;
      let finalText = text;
      if (submitOptions?.preInputChecked !== true) {
        const inputHook = await firePreInputHook(sessionHookDispatcher, sessionId, {
          text,
          surface: 'daemon',
          delivery: orchestrator.isTurnInFlight || orchestrator.isThinking || harnessBridge.isRunning() ? 'follow-up' : 'turn',
        });
        if (disposed) {
          busyEnded();
          throw new HostedSessionUnavailableError(sessionId, 'its loop was shut down before this message was delivered');
        }
        if (!inputHook.allowed) {
          busyEnded();
          throw new PreInputHookBlockedError(inputHook.reason);
        }
        finalText = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
        if (!finalText.trim()) {
          busyEnded();
          throw new PreInputHookBlockedError('Input rewritten to empty text by Pre:input:submit hook.');
        }
      }
      try {
        if (harnessBridge.isRunning()) {
          throw new HostedSessionBusyError(sessionId);
        }
        if (harnessBridge.effectiveHarness() !== 'native') {
          if (orchestrator.isTurnInFlight || orchestrator.isThinking || orchestrator.isBusy || harnessBridge.isRunning()) {
            throw new HostedSessionBusyError(sessionId);
          }
          const turnParty: TurnInputParty = ownerTyped
            ? { party: 'owner' }
            : { party: 'other', who: 'input an outside caller sent' };
          await withUntrustedContentScope(contentScope, async () => {
            if (submitOptions?.operatorInput === true && !harnessBridge.isRunning()) ledger.startTurn();
            const runHarnessTurn = (): Promise<void> =>
              harnessBridge.runTurn(finalText, correlationId, { party: turnParty, modeOwner });
            await withExecutionModeOwner(modeOwner, () => (
              ownerTyped
                ? withOwnerInput(runHarnessTurn)
                : withOtherPartyInput('input an outside caller sent', runHarnessTurn)
            ));
          });
          return;
        }
        await harnessBridge.releaseIfActive();
        if (disposed) {
          throw new HostedSessionUnavailableError(sessionId, 'its loop was shut down before this message was delivered');
        }
        if (harnessBridge.isRunning() || harnessBridge.effectiveHarness() !== 'native') {
          throw new HostedSessionBusyError(sessionId);
        }
        await withUntrustedContentScope(contentScope, async () => {
          if (submitOptions?.operatorInput === true && !orchestrator.isTurnInFlight && !orchestrator.isThinking) ledger.startTurn();
          const runNativeTurn = (): Promise<void> => orchestrator.handleUserInput(finalText, undefined, {
            awaitQueuedTurn: true,
            ...hostedInputOptions(ownerTyped, correlationId, submitOptions),
          });
          await withExecutionModeOwner(modeOwner, () => (
            ownerTyped
              ? withOwnerInput(runNativeTurn)
              : withOtherPartyInput('input an outside caller sent', runNativeTurn)
          ));
        });
      } finally { busyEnded(); }
    },
    steer: async (text: string, correlationId?: string, submitOptions?: HostedSubmitOptions): Promise<boolean> => {
      if (disposed || !text.trim()) return false;
      if (!harnessBridge.isRunning() && !orchestrator.isTurnInFlight) return false;
      // Run Pre:input:submit hook BEFORE delegating to either a hosted CLI
      // harness or the native orchestrator so input hooks cannot be bypassed.
      let finalText = text;
      if (sessionHookDispatcher && submitOptions?.preInputChecked !== true) {
        const inputHook = await firePreInputHook(sessionHookDispatcher, sessionId, {
          text,
          surface: 'daemon',
          delivery: 'steer',
        });
        if (disposed) return false;
        if (!inputHook.allowed) {
          const error = new PreInputHookBlockedError(inputHook.reason ?? 'Steer blocked by Pre:input:submit hook.');
          conversation.addInputNotice(error.message);
          throw error;
        }
        finalText = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
        if (!finalText.trim()) {
          const error = new PreInputHookBlockedError('Steer rewritten to empty text by Pre:input:submit hook.');
          conversation.addInputNotice(error.message);
          throw error;
        }
      }
      const ownerTyped = submitOptions?.operatorInput === true && submitOptions.ownerTyped === true;
      if (harnessBridge.isRunning()) {
        const steerParty: TurnInputParty = ownerTyped
          ? { party: 'owner' }
          : { party: 'other', who: 'input an outside caller sent' };
        return harnessBridge.steer(finalText, steerParty);
      }
      if (!orchestrator.isTurnInFlight) return false;
      // Into the turn running now; if that turn makes no further request it runs as the next turn, with the
      // options a submitted message would have had.
      const inputOpts = hostedInputOptions(ownerTyped, correlationId, submitOptions);
      const runNativeSteer = (): boolean => orchestrator.steerRunningTurn(finalText, inputOpts);
      return ownerTyped
        ? withOwnerInput(runNativeSteer)
        : withOtherPartyInput('input an outside caller sent', runNativeSteer);
    },
    submitNative: async (permit, inputId, correlationId, content): Promise<void> => {
      if (disposed) throw new HostedSessionUnavailableError(sessionId, 'its loop was shut down before this message was delivered');
      const source = readNativeConversationTurnPermit(permit);
      const before = readNativeConversationTurnStatus(permit);
      // `retryable` is a turn that failed before any effect; it may run again.
      if (orchestrator.isTurnInFlight || orchestrator.isThinking || harnessBridge.isRunning()
        || (before !== 'unclaimed' && before !== 'retryable')) throw new Error(`Native turn cannot be queued or replayed: it is ${before}`);
      const inputHook = await firePreInputHook(sessionHookDispatcher, sessionId, {
        text: source.text,
        surface: 'daemon',
        delivery: 'turn',
      });
      if (disposed) {
        busyEnded();
        throw new HostedSessionUnavailableError(sessionId, 'its loop was shut down before this message was delivered');
      }
      const afterHookStatus = readNativeConversationTurnStatus(permit);
      if (orchestrator.isTurnInFlight || orchestrator.isThinking || harnessBridge.isRunning()
        || (afterHookStatus !== 'unclaimed' && afterHookStatus !== 'retryable')) {
        busyEnded();
        throw new Error(`Native turn cannot be queued or replayed: it is ${afterHookStatus}`);
      }
      if (!inputHook.allowed) {
        busyEnded();
        throw new PreInputHookBlockedError(inputHook.reason);
      }
      const effectiveHookText = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
      if (!effectiveHookText.trim()) {
        busyEnded();
        throw new PreInputHookBlockedError('Input rewritten to empty text by Pre:input:submit hook.');
      }
      const nativeHookNotes: string[] = [];
      if (inputHook.text !== source.text) {
        nativeHookNotes.push(`[Pre:input:submit hook rewrite] Treat the user prompt as rewritten to:\n${inputHook.text}`);
      }
      const trimmedCtx = inputHook.additionalContext?.trim();
      if (trimmedCtx) {
        nativeHookNotes.push(`[Pre:input:submit hook] ${trimmedCtx}`);
      }
      const nativeHookNote = nativeHookNotes.length > 0 ? nativeHookNotes.join('\n\n') : undefined;
      let nativeHookPlaced = false;
      let nativeHookDelivered = false;
      const stopNativeHookRequest = nativeHookNote !== undefined
        ? conversation.onRequest(() => {
            if (nativeHookPlaced || nativeHookDelivered) return;
            // Keep `source.text` intact for native permit identity validation while delivering
            // the hook rewrite/context via the non-turn-cleared `replay` host instruction slot.
            conversation.hostInstructions.set('replay', nativeHookNote, { once: true, append: true });
            nativeHookPlaced = true;
          })
        : undefined;
      const stopNativeHookAccepted = nativeHookNote !== undefined
        ? conversation.onRequestAccepted(() => {
            if (nativeHookPlaced) nativeHookDelivered = true;
          })
        : undefined;
      // The permit proves the owner's own app sent this input and no turn is in
      // flight (checked above), so it starts this session's next
      // untrusted-content turn, as an operator's input does in `submit`. For
      // the same reason the turn is the owner's own (`ownerDirect`): the gate
      // asks the owner about its edits and commands instead of refusing them as
      // input from a surface anyone can write to.
      try {
        orchestrator.bindNativeConversationProject(source.projectId);
        await withUntrustedContentScope(contentScope, () => {
          ledger.startTurn();
          return withExecutionModeOwner(modeOwner, () => orchestrator.handleUserInput(source.text, content, { nativeConversationTurnPermit: permit, requireImmediateNativeTurn: true,
            origin: { source: 'native-hosted-conversation', surface: 'service', ownerDirect: true, metadata: { inputId, correlationId } } }));
        });
      } finally {
        stopNativeHookRequest?.();
        stopNativeHookAccepted?.();
        if (nativeHookPlaced && !nativeHookDelivered) {
          conversation.hostInstructions.clear('replay');
        }
        busyEnded();
      }
      const after = readNativeConversationTurnStatus(permit);
      if (after !== 'settled') throw new Error(after === 'retryable'
        ? 'The model provider failed before the turn changed anything; the same message can be sent again.'
        : `Native hosted turn did not complete: it is ${after.replace('_', ' ')}`);
    },
    cancelNative: permit => orchestrator.cancelNativeConversationTurn(permit),
    cancel: (): boolean => {
      if (harnessBridge.isRunning()) {
        return harnessBridge.cancel();
      }
      if (!orchestrator.isTurnInFlight) return false;
      orchestrator.abort();
      return true;
    },
    getHarness: (): HostedHarnessSelectionId => harnessBridge.getHarness(),
    setHarness: async (harness: HostedHarnessSelectionId): Promise<void> => {
      assertModeLive();
      if (orchestrator.isTurnInFlight || orchestrator.isBusy || harnessBridge.isRunning()) {
        throw new HostedSessionBusyError(sessionId);
      }
      await harnessBridge.setHarness(harness);
      assertModeLive();
    },
    dispose: (): Promise<void> => {
      disposed = true;
      modeRevision++;
      const harnessDispose = harnessBridge.dispose();
      // An answer that arrives from here on waits in the store for the next time the session is opened.
      answers?.dispose();
      if (answers && hostedSessionWatches.get(sessionId) === answers) hostedSessionWatches.delete(sessionId);
      promptLifetime.abort();
      stopFollowUps();
      stopContracts();
      unbindContextAccounting();
      try {
        orchestrator.dispose();
      } catch (error) {
        logger.debug('[hosted-sessions] orchestrator disposal raised', {
          sessionId,
          error: summarizeError(error),
        });
      }
      // The session's key-value state is saved when its tools shut down; a session that ends here would otherwise lose it.
      void registeredTools.dispose().catch((error: unknown) => {
        logger.debug('[hosted-sessions] tool state disposal raised', { sessionId, error: summarizeError(error) });
      });
      void Promise.resolve().then(() => surfaceTools?.dispose?.()).catch((error: unknown) => {
        logger.debug('[hosted-sessions] surface tool disposal raised', { sessionId, error: summarizeError(error) });
      });
      return harnessDispose;
    },
  };
  return runtime;
}

/** The owner inbox as a hosted session uses it: asks and reads there, and settles a session that ended. */
export type HostedOwnerQuestions = QuestionInbox & Pick<OwnerInbox, 'take' | 'confirmDelivered' | 'settleSession'>;

/** The hosted session whose turn runs under each mode owner (an agent a turn started inherits it). */
const hostedTurnSessions = new WeakMap<ExecutionModeOwner, string>();
/** The answer watch of each hosted session whose loop is composed in this process. */
const hostedSessionWatches = new Map<string, SessionAnswerWatch>();
/**
 * The worker surface of each hosted session whose surface states one, by the
 * mode owner its turns run under. Kept for the owner's life, not the
 * session's: an agent a turn spawned that is woken after the session closed
 * is still built for that surface.
 */
const hostedWorkerSurfaces = new WeakMap<ExecutionModeOwner, AgentWorkerSurface>();

/**
 * The surface a worker being started on a hosted workspace floor was spawned
 * for: that of the hosted session whose turn spawned it, read from the mode
 * owner the agent runs under. Undefined for a worker of any other session, or
 * outside one, which then gets the floor's own worker registry. One lookup.
 */
export function hostedWorkerSurface(): AgentWorkerSurface | undefined {
  const owner = currentExecutionModeOwner();
  return owner ? hostedWorkerSurfaces.get(owner) : undefined;
}

/**
 * The asker of a question an agent on a hosted workspace floor posts: that
 * agent, which takes the answer on its next model request while it runs, and
 * the hosted session whose turn started it, whose conversation takes the answer
 * once the agent stops (now when the session is open, otherwise when it is next
 * opened). Undefined outside an agent's tool call.
 */
export function hostedAgentAsker(): QuestionAsker | undefined {
  const agent = callingAgentId();
  if (agent === undefined) return undefined;
  const owner = currentExecutionModeOwner();
  const session = owner ? hostedTurnSessions.get(owner) : undefined;
  if (session === undefined) return { agent, host: 'hosted' };
  const sessionWatch = hostedSessionWatches.get(session);
  return { agent, session, host: 'hosted', ...(sessionWatch ? { sessionWatch } : {}) };
}

/** The untrusted-content scope a hosted session's turns run in. */
export function hostedSessionContentScope(sessionId: string): string {
  return `session:${sessionId}`;
}

/** A stable id for a new hosted session. */
export function newHostedSessionId(): string {
  return `hosted-${randomUUID()}`;
}
