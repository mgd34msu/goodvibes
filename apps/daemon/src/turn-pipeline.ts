import { randomBytes, randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import {
  acpSelection,
  addCosts,
  agentRowId,
  autonomyLevelToPermissionMode,
  COPY_BRANCH,
  DriverIdSchema,
  effortSettingKey,
  firstChars,
  getAutonomyLevelSpec,
  isInConversation,
  isWrittenByUser,
  MAY_ONLY,
  notAllowed,
  permissionModeToAutonomyLevel,
  programKey,
  type AttachmentRecord,
  type AutonomyLevel,
  type Cost,
  type DriverId,
  type MessageRecord,
  type OptionValue,
  type PermissionMode,
  type ProjectRecord,
  type RiskClass,
  type SessionRecord,
  type ToolActivitySummary,
  type TurnUsage,
  MAY_HAVE_BEEN_DONE,
  nameProgramWork,
  PROGRAM_NAMES,
  RefusedError,
  sameValues,
  unrefTimer,
  waitRowId,
} from '@goodvibes/contracts';
import { RECALL_HEADING, UNDELIVERED_HEADING, withNotes } from '@goodvibes/contracts/message-notes';
import {
  DELETE_BY_FULL_PATH,
  deniedByUser,
  deniedByYou,
  assertDriverModelCompatible,
  detectUnverifiableCommand,
  doneOrAborted,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  hasRawInputCommandPayload,
  noteMessage,
  orAborted,
  programCommand,
  resolveEffectiveHarnessRiskClass,
  sameProgramMode,
  workForSession,
  type DriverSession,
  type DriverSessionOptions,
  type DriverShellCommand,
  type DriverTurnUsage,
  type ProgramAccount,
  type RanCommand,
} from '@goodvibes/driver-core';
import type { DecisionRouterTier, NativeDriverSession, NativeDriverTurnCallbacks } from '@goodvibes/driver-native';
import type { PreHookOutcome, TurnExecutionContext } from '@goodvibes/kernel';
import type { LongText } from '@goodvibes/mod-contracts';
import type { WorkflowStepDef, WorkflowStepRunContext, WorkflowToolRunner } from '@goodvibes/mod-workflows';
import {
  CoreToolSessionState,
  createBuiltinCoreTools,
  createCodebaseTools,
  createCodemodeTools,
  describeCall,
  readToolInput,
  toolAttachments,
  toolFailureText,
  type DelegateManageRequest,
  type EndedCommand,
  type ScriptCall,
  type ToolExecutionContext,
  type ToolRunOutput,
} from '@goodvibes/tools-core';
import {
  askGitBeforehand, assertLeadsWhereAdded, escapesRelative, hasNetworkIsolationBackend, notesOnChanges, removeOldSessionFolders, removeSessionFolder, resolvePathThroughSymlinks, rest, sessionFolder, shareSessionFolder,
  untilSandboxIsKnown,
} from '@goodvibes/sandbox';
import {
  createWorktreeCopy,
  findGitRepoRoot,
  hasFirstCommit,
  isIgnoredFolder,
  NEEDS_FIRST_COMMIT,
  removeManagedWorktree,
} from '@goodvibes/vcs-git';
import {
  intersectAutonomyLevels,
  intersectPermissionModes,
  isPeerPrincipal,
  readSessionCeiling,
  reclampSessionCeilingForLiveGlobal,
  requestPrincipalStorage,
  stepCallStorage,
  writeSessionCeiling,
} from './auth-principals.ts';
import { GO_ON_AFTER_RESTART, lastReplyText, leftOff, WORK_GOES_ON } from './resume-message-text.ts';
import { waitForAgent } from './agent-wait.ts';
import { manageAgents } from './agent-control.ts';
import { TOLD } from './cluster-outgoing-jobs.ts';
import { aboutCopy, isAgentAtWorkIn } from './agent-copies.ts';
import { beginLike } from './chat-begun-for-chat.ts';
import { keepFileAt, keepToolFile } from './file-upload-chunks.ts';
import { replyAsAsked } from './v1-reply-constraints.ts';
import { MAX_IN_A_ROW } from './interrupted-work-resume.ts';
import { holdToStartedFrom, StartedFromSchema } from './cluster-job-origin.ts';
import { isReadOnlySession } from './session-command-cwd.ts';
import { CallsOfReply } from './reply-skill-usage.ts';
import type { CallsOfTurn } from './program-mcp-calls.ts';
import { addSummary } from './conversation-summary.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  NarrowSessionCeilingOverrides,
  SpawnDelegatedSessionRequest,
  SpawnDelegatedSessionResult,
} from './daemon-context.ts';
import { ensureTurnPipelineSchema } from './daemon-migrations.ts';
import { messageAfterHooks } from './hook-answers.ts';
import { fetchKeys, READ_AT_ONCE } from './key-prefetch.ts';
import { makePictures } from './image-generation.ts';
import { MCP_RESTART_WAIT_MS } from './mcp-manager.ts';
import { PagesOfTurn } from './mcp-pages.ts';
import type { BegunAhead, Recalled } from './call-speculative-answers.ts';
import type { AnsweredTurn } from './call-answers.ts';
import { MAY_BE_READ } from './mid-reply-messages.ts';
import { asDriverChoice } from './model-choices.ts';
import { keepConversation, storedConversation, withFileTexts } from './model-conversation.ts';
import { folderInWorktree, sayWhenFolderIsGone } from './moved-project-folders.ts';
import { removeUnheldFiles } from './tool-output-files.ts';
import type { SessionWaits } from './session-waits.ts';
import { noteSignOfLife, TURN_HUNG, watchForHang } from './turn-hang.ts';
import { projectInstructions } from './project-instructions.ts';
import { isSameFolder, projectFolderOf, projectOfFolder, realFolder } from './folder-project-lookup.ts';
import { instructionsHash, knownPosition, resumeFor, sharedPart, type ReopenableConversation } from './driver-reopen.ts';
import { aboutOwnTools, isForOwnTool, labelOfOwnCall, type UseOwnTool } from './native-tool-server.ts';
import { asHistory, isWrittenElsewhere } from './unprompted-turns.ts';
import { CHAT_IS_PAUSED, conversationTitle, programAsking, resolveTurnDriver, sessionOrDefaultModel } from './turn-driver.ts';
import { agentModelTools, toldOfAgentModels } from './rpc-agent-models.ts';
import { connectionTools } from './rpc-connections.ts';
import {
  attachmentFilesDir, earlierMessages, fileOfConversation, keepNotesFile, readAttachment, removeAttachmentFiles, tidyAttachmentFiles, withAttachedFiles,
  withAttachedTexts, withLongTexts,
} from './attachment-files.ts';
import { UndeliveredMessages } from './undelivered-messages.ts';
import { bookUsage } from './usage-booking.ts';
import { noteReadOutside, readableOutputs, workflowSources } from './workflow-sources.ts';
import { removeOldWorkingCopies, removeWorkingCopies, workingCopiesDir } from './working-copies.ts';

const MAX_DELEGATE_DEPTH = 3;
const SHARES_THE_FOLDER = 'Worktree isolation was requested, but the subagent is sharing the workspace folder:';
/** A program that starts faster is not worth a line in the chat. */
const SHOW_START_AFTER_MS = 3_000;
/** Everything else has its turn between the steps that end a longer reply. */
const LONG_REPLY_CHARS = 100_000;

export interface PausableTimerClock<THandle = unknown> {
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => THandle;
  readonly clearTimeout: (handle: THandle) => void;
}

export interface PausableStepTimeout {
  readonly pause: () => void;
  readonly resume: () => void;
  readonly cancel: () => void;
  readonly isPaused: () => boolean;
  readonly getRemainingMs: () => number;
}

export function createPausableStepTimeout<THandle = ReturnType<typeof setTimeout>>(
  budgetMs: number,
  onTimeout: () => void,
  clock?: PausableTimerClock<THandle>,
): PausableStepTimeout {
  const effectiveClock: PausableTimerClock<unknown> = clock
    ? {
        now: clock.now,
        setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
        clearTimeout: (handle) => clock.clearTimeout(handle as THandle),
      }
    : {
        now: () => Date.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      };
  let remainingMs = Math.max(1, Math.floor(budgetMs));
  let paused = false;
  let disposed = false;
  let startedAt = effectiveClock.now();
  let timer: unknown = null;

  const arm = (delayMs: number): void => {
    if (disposed || paused) return;
    startedAt = effectiveClock.now();
    timer = effectiveClock.setTimeout(() => {
      if (disposed || paused) return;
      timer = null;
      remainingMs = 0;
      disposed = true;
      onTimeout();
    }, delayMs);
    unrefTimer(timer);
  };

  arm(remainingMs);

  return {
    pause(): void {
      if (disposed || paused) return;
      const elapsed = Math.max(0, effectiveClock.now() - startedAt);
      remainingMs = Math.max(1, remainingMs - elapsed);
      if (timer !== null) {
        effectiveClock.clearTimeout(timer);
        timer = null;
      }
      paused = true;
    },
    resume(): void {
      if (disposed || !paused) return;
      paused = false;
      arm(remainingMs);
    },
    cancel(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        effectiveClock.clearTimeout(timer);
        timer = null;
      }
    },
    isPaused(): boolean {
      return paused;
    },
    getRemainingMs(): number {
      if (disposed) return 0;
      if (paused) return remainingMs;
      return Math.max(0, remainingMs - Math.max(0, effectiveClock.now() - startedAt));
    },
  };
}

export interface ApprovalAwareStepTimeout {
  readonly cancel: () => void;
  readonly isPaused: () => boolean;
  readonly getRemainingMs: () => number;
}

/** A step's own time limit. It stands still while the step waits for the user, for a place, or for something that does. */
export function createApprovalAwareStepTimeout<THandle = ReturnType<typeof setTimeout>>(options: {
  readonly waits: Pick<SessionWaits, 'of' | 'onChange'>;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly onTimeout: () => void;
  readonly clock?: PausableTimerClock<THandle> | undefined;
}): ApprovalAwareStepTimeout {
  const stepTimeout = createPausableStepTimeout(
    options.timeoutMs,
    () => {
      stopFollowing();
      options.onTimeout();
    },
    options.clock,
  );
  const follow = (): void => {
    if (options.waits.of(options.sessionId)) stepTimeout.pause();
    else stepTimeout.resume();
  };
  const stopFollowing = options.waits.onChange(follow);
  follow();

  return {
    cancel(): void {
      stopFollowing();
      stepTimeout.cancel();
    },
    isPaused: () => stepTimeout.isPaused(),
    getRemainingMs: () => stepTimeout.getRemainingMs(),
  };
}

/** What GoodVibes itself delegates with can have more than a request from outside. */
export interface DelegateRequest extends SpawnDelegatedSessionRequest {
  readonly onSessionCreated?: ((sessionId: string) => void) | undefined;
  /** Texts the prompt only names. */
  readonly longTexts?: readonly LongText[] | undefined;
  /** The id the project has on the machine with `targetNodeId`, when that is known already. */
  readonly projectIdThere?: string | undefined;
  /** Its id, where it has to be found again, and what it is set to where that isn't as for a new chat. */
  readonly session?: {
    readonly id: string;
    readonly options: SessionRecord['options'];
    readonly acpAgentId: string | undefined;
  } | undefined;
}

export interface DaemonTurnPipeline {
  readonly narrowSessionCeiling: (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: NarrowSessionCeilingOverrides,
  ) => void;
  readonly spawnDelegatedSession: (req: DelegateRequest) => Promise<SpawnDelegatedSessionResult>;
  readonly getActiveTurnSignal: (sessionId: string) => AbortSignal | undefined;
  readonly clearCoreToolSession: (sessionId: string) => void;
  readonly clearAllCoreToolState: () => void;
  readonly wireLifecycleHooks: () => void;
  readonly registerCoreTools: () => void;
  readonly wireTurnExecutor: () => void;
  readonly runWorkflowStepInDaemon: (
    step: WorkflowStepDef,
    priorOutputs: Readonly<Record<string, string>>,
    signal?: AbortSignal,
    context?: WorkflowStepRunContext,
    timeoutMs?: number,
    timerClock?: PausableTimerClock,
  ) => Promise<string>;
  readonly runWorkflowToolInDaemon: WorkflowToolRunner;
  /** An agent gets to read what the steps of a run said: what they have read from outside, it has too. */
  readonly noteRunRead: (sessionId: string, runId: string, text: string) => void;
  readonly useOwnTool: UseOwnTool;
}

export function createDaemonTurnPipeline(daemon: DaemonContext): DaemonTurnPipeline {
  const {
    dataDir,
    daemonShutdownAbort,
    secrets,
    sink,
    policy,
    engine,
    tools,
    harnessProviderService,
    programSetups,
    programServers,
    programAccounts,
    usageHistory,
    fleet,
    pluginHost,
    exposure,
    live,
    activeDriverSessions,
    idleDriverSessions,
    programActivities,
    cutOffWork,
    ownTurns,
    programAdditions,
    leftCalls,
    nextMessages,
    modelChoices,
    answersInCalls,
    answersAhead,
    activeTurnPowerReasons,
    turnVirtualModelOverridesStorage,
    skillsDeltaTrackers,
    skillsTurnOneRendered,
    skillsTurnOneIndex,
    getTurnInjectionHistory,
    pausedFleetSessions,
    pendingContextEdits,
    textsForNextMessage,
    delegatedChildSessions,
    delegationDepth,
    codeIndexes,
    hasOsContainment,
    isSandboxOff,
    assertDriverAllowedByManagedPolicy,
    resolveTargetProject,
    resolveSessionCwd,
    runPreSessionHooks,
    markTriggerOrigin,
    isTriggerOrigin,
    markAnsweredByUser,
    isUnattended,
    markDelegatedChild,
    releaseDelegatedChild,
    deleteSessionProvenance,
  } = daemon;

  ensureTurnPipelineSchema(sink.db);
  const undelivered = new UndeliveredMessages(sink);
  sink.subscribe(({ event }) => {
    if (event.type === 'session.deleted') {
      daemon.pageContexts.forget(event.sessionId);
      textsForNextMessage.clear(event.sessionId);
      void removeAttachmentFiles(dataDir, event.sessionId).then(() => removeUnheldFiles(dataDir)).catch(() => {});
      void removeSessionFolder(event.sessionId, dataDir).catch(() => {});
      void removeWorkingCopies(dataDir, event.sessionId).catch(() => {});
    } else if (event.type === 'session.created' && event.agent && event.session.parentSessionId) {
      shareSessionFolder(event.session.parentSessionId, event.session.id, dataDir);
    }
  });
  const allSessionIds = (): ReadonlySet<string> => new Set(sink.db.query<{ id: string }, []>('SELECT id FROM sessions').all().map((row) => row.id));
  void removeOldSessionFolders(allSessionIds, dataDir).catch(() => {});
  void removeOldWorkingCopies(dataDir, allSessionIds).catch(() => {});
  void tidyAttachmentFiles(dataDir, () => sink.isClosed()).catch(() => {});

  /** How much a model of GoodVibes' own agent takes, in tokens. */
  const windowOf = (model: string | undefined): number | undefined => daemon.nativeDriver?.contextWindows.resolve(model ?? 'default').tokens;

  const narrowSessionCeiling = (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: NarrowSessionCeilingOverrides,
  ): void => {
    if (!sink.getSession(sessionId)) return;
    // The chat of the assistant lasts, and has the level the user has chosen in it, also when an agent began at a lower one.
    if (sourceSessionId !== undefined && live.assistant?.isChat(sessionId)) return;
    const existing = engine.getSessionOverrides(sessionId);
    const sourceOverride = sourceSessionId ? engine.getSessionOverrides(sourceSessionId) : undefined;
    const existingCeiling = readSessionCeiling(sink, sessionId);
    const sourceCeiling = sourceSessionId ? readSessionCeiling(sink, sourceSessionId) : undefined;
    const hostMode = policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'));
    const hostAutonomy = policy.clampAutonomyLevel(sink.getAutonomyLevel());

    // Compute the dynamic upper-bound ceiling without pinning transient global `hostMode`/`hostAutonomy`,
    // then materialize `intersect(liveGlobal, ceiling)` so subsequent global daemon lockdowns always win.
    const permCeilingCandidates = [
      existingCeiling?.permissionCeiling ?? existing?.permissionMode,
      sourceCeiling?.permissionCeiling ?? sourceOverride?.permissionMode,
      extraOverrides?.permissionMode,
    ].filter((m): m is PermissionMode => m !== undefined);
    let nextPermCeiling: PermissionMode | undefined;
    if (permCeilingCandidates.length > 0) {
      nextPermCeiling = permCeilingCandidates.reduce((tightest, cur) => intersectPermissionModes(tightest, cur));
    }

    const autonomyCeilingCandidates = [
      existingCeiling?.autonomyCeiling ?? existing?.autonomyLevel,
      sourceCeiling?.autonomyCeiling ?? sourceOverride?.autonomyLevel,
      extraOverrides?.autonomyLevel,
    ].filter((lvl): lvl is AutonomyLevel => lvl !== undefined);
    let nextAutonomyCeiling: AutonomyLevel | undefined;
    if (autonomyCeilingCandidates.length > 0 || nextPermCeiling !== undefined) {
      if (autonomyCeilingCandidates.length === 0 && nextPermCeiling !== undefined) {
        autonomyCeilingCandidates.push(permissionModeToAutonomyLevel(nextPermCeiling));
      }
      nextAutonomyCeiling = autonomyCeilingCandidates.reduce((tightest, cur) =>
        intersectAutonomyLevels(tightest, cur),
      );
      if (
        nextPermCeiling !== undefined
        && autonomyLevelToPermissionMode(nextAutonomyCeiling) !== nextPermCeiling
      ) {
        const modeAutonomy = permissionModeToAutonomyLevel(nextPermCeiling);
        if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(nextAutonomyCeiling).index) {
          nextAutonomyCeiling = modeAutonomy;
        }
      }
    }

    if (nextPermCeiling !== undefined || nextAutonomyCeiling !== undefined) {
      writeSessionCeiling(sink, sessionId, {
        ...(nextPermCeiling !== undefined ? { permissionCeiling: nextPermCeiling } : {}),
        ...(nextAutonomyCeiling !== undefined ? { autonomyCeiling: nextAutonomyCeiling } : {}),
      });
    }

    const narrowedPermission: PermissionMode | undefined =
      nextPermCeiling !== undefined ? intersectPermissionModes(hostMode, nextPermCeiling) : undefined;
    let narrowedAutonomy: AutonomyLevel | undefined;
    if (nextAutonomyCeiling !== undefined) {
      narrowedAutonomy = intersectAutonomyLevels(hostAutonomy, nextAutonomyCeiling);
      if (
        narrowedPermission !== undefined
        && autonomyLevelToPermissionMode(narrowedAutonomy) !== narrowedPermission
      ) {
        const modeAutonomy = permissionModeToAutonomyLevel(narrowedPermission);
        if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(narrowedAutonomy).index) {
          narrowedAutonomy = modeAutonomy;
        }
      }
    }
    const mergedParty =
      existing?.turnInputParty?.party === 'other'
        ? existing.turnInputParty
        : sourceOverride?.turnInputParty?.party === 'other'
          ? sourceOverride.turnInputParty
          : extraOverrides?.turnInputParty?.party === 'other'
            ? extraOverrides.turnInputParty
            : extraOverrides?.turnInputParty
              ?? existing?.turnInputParty
              ?? sourceOverride?.turnInputParty;
    const mergedReasoning = extraOverrides?.reasoningEffort ?? existing?.reasoningEffort;
    const mergedPrompt = extraOverrides?.systemPrompt ?? existing?.systemPrompt;
    if (
      narrowedPermission !== undefined
      || narrowedAutonomy !== undefined
      || mergedParty !== undefined
      || mergedReasoning !== undefined
      || mergedPrompt !== undefined
    ) {
      engine.setSessionOverrides(sessionId, {
        // Only what is narrowed here changes; the rest, like the chosen ACP agent, stays.
        ...(existing ?? {}),
        ...(narrowedPermission !== undefined ? { permissionMode: narrowedPermission } : {}),
        ...(narrowedAutonomy !== undefined ? { autonomyLevel: narrowedAutonomy } : {}),
        ...(mergedParty !== undefined ? { turnInputParty: mergedParty } : {}),
        ...(mergedReasoning !== undefined ? { reasoningEffort: mergedReasoning } : {}),
        ...(mergedPrompt !== undefined ? { systemPrompt: mergedPrompt } : {}),
      });
    }
  };

  /** The folders in which agents begin that are not at work yet, by a key for each. */
  const beginningIn = new Map<string, string>();
  const coreToolState = new CoreToolSessionState({ memory: sink.toolMemory, folderOf: (sessionId) => sessionFolder(sessionId, dataDir) });
  const activeTurnSignalsByTurnId = new Map<string, AbortSignal>();
  const activeTurnSignalsBySessionId = new Map<string, { readonly turnId: string; readonly signal: AbortSignal }>();

  const resolveHookSignal = (turnId?: string, explicitSignal?: AbortSignal, sessionId?: string): AbortSignal => {
    const signals: AbortSignal[] = [daemonShutdownAbort.signal];
    // The signal of the session can be that of the turn before, which was stopped for this one.
    const turnSig = turnId
      ? activeTurnSignalsByTurnId.get(turnId)
      : sessionId ? activeTurnSignalsBySessionId.get(sessionId)?.signal : undefined;
    if (turnSig) signals.push(turnSig);
    if (explicitSignal) signals.push(explicitSignal);
    const unique = [...new Set(signals)];
    return unique.length === 1 ? unique[0]! : AbortSignal.any(unique);
  };

  /**
   * Where the work that a chat starts in `project` is done: in the worktree that the chat has of it, or else in the
   * project's folder, and with the folders attached to the chat.
   */
  const placeOfWork = (starterId: string | undefined, project: ProjectRecord): {
    readonly folder: string;
    readonly shared: Pick<SessionRecord, 'worktreePath' | 'branchName' | 'workspaceRoots'>;
  } => {
    const starter = starterId ? sink.getSession(starterId) : undefined;
    const attached = starter ? sink.listSessionWorkspaces(starter.id).filter(({ role }) => role === 'attached') : [];
    const from = starter?.projectId === project.id ? starter : attached.find(({ projectId }) => projectId === project.id);
    return {
      folder: from?.worktreePath ?? project.path,
      shared: {
        ...(from?.worktreePath ? { worktreePath: from.worktreePath, ...(from.branchName ? { branchName: from.branchName } : {}) } : {}),
        ...(attached.length > 0 ? { workspaceRoots: attached } : {}),
      },
    };
  };

  // Unified subagent delegation helper shared by the `delegate` tool, `mod-contracts`, and `delegate.spawn` RPC
  const spawnDelegatedSession = async (asked: DelegateRequest): Promise<SpawnDelegatedSessionResult> => {
    const req = asked.model && !asked.driverId ? { ...asked, driverId: daemon.agentModels.programFor(asked.model) } : asked;
    const parentDepth = req.parentSessionId ? (delegationDepth.get(req.parentSessionId) ?? 0) : 0;
    if (parentDepth >= MAX_DELEGATE_DEPTH) {
      throw new Error(`Delegation depth limit (${MAX_DELEGATE_DEPTH}) reached; cannot spawn nested subagent`);
    }
    // A chat in which the assistant looks at something changes no project, and is no agent the user or another agent has started.
    const isForLook = req.session !== undefined && live.assistant?.isLook(req.session.id) === true;
    const beginning = randomUUID();
    try {
      const elsewhere = req.targetNodeId || req.placement ? await daemon.clusterBridges?.trySpawnRemoteDelegatedSession(req) : undefined;
      if (elsewhere && 'sessionId' in elsewhere) return elsewhere;
      const whyHere = elsewhere?.whyHere;
      const parent = req.parentSessionId ? sink.getSession(req.parentSessionId) : undefined;
      const project = resolveTargetProject(req.projectId ?? parent?.projectId, 'spawn delegated subagent');
      const projectId = project.id;
      const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
      if (parsedDriver && !parsedDriver.success) {
        throw new Error(`Invalid driverId for delegate: "${req.driverId}"`);
      }
      // A look goes on with what the assistant's chat has.
      const { driverId, model, whyDefault } = isForLook ? { driverId: parsedDriver?.data, model: req.model, whyDefault: undefined }
        : await daemon.agentModels.forAgent({ driverId: parsedDriver?.data, model: req.model || undefined });
      const effectiveDelegateDriver = driverId ?? sink.getSetting<DriverId>('drivers.default', 'native');
      assertDriverAllowedByManagedPolicy(effectiveDelegateDriver);
      assertDriverModelCompatible(effectiveDelegateDriver, model);

      const callerIsPeer = isPeerPrincipal(requestPrincipalStorage.getStore());
      if (callerIsPeer && req.worktree === true) {
        throw notAllowed(MAY_ONLY.ofOtherComputer);
      }

      const { folder: startFolder, shared } = req.startIn ? { folder: req.startIn, shared: { worktreePath: req.startIn } } : placeOfWork(parent?.id, project);
      /** The worktree it has for itself. */
      let effectiveWorktreePath = req.worktreePath;
      let effectiveBranchName = req.branchName;
      let provisionedWorktree = false;
      let provisionedRepoRoot: string | undefined;
      let provisionedWorktreeRoot: string | undefined;
      let folderInRepository: string | undefined;
      let worktreeWarning: string | undefined;
      // Both at once, or two that are started together would each find the folder free.
      const isFolderTaken = isAgentAtWorkIn(daemon, startFolder, parent?.id) || [...beginningIn.values()].some((folder) => isSameFolder(folder, startFolder));
      if (!isForLook && !effectiveWorktreePath) beginningIn.set(beginning, startFolder);
      const wantsWorktree =
        !callerIsPeer
        && !effectiveWorktreePath
        && (req.worktree === true || (req.worktree !== false && isFolderTaken));
      if (wantsWorktree) {
        let whyNoWorktree = `"${startFolder}" is not inside a git repository.`;
        const resolvedRepoRoot = await findGitRepoRoot(startFolder, {
          requireOsContainment: () => policy.requiresOsContainment(),
        }).catch((err: unknown) => {
          whyNoWorktree = err instanceof Error ? err.message : String(err);
          return null;
        });
        // When Git can't be asked, making the worktree says why.
        const hasFiles = resolvedRepoRoot !== null
          && await hasFirstCommit(resolvedRepoRoot, { requireOsContainment: () => policy.requiresOsContainment() }).catch(() => true);
        const relSubdir = resolvedRepoRoot === null ? '' : relative(realFolder(resolvedRepoRoot), realFolder(startFolder));
        const hasSubdir = relSubdir !== '' && !escapesRelative(relSubdir);
        if (resolvedRepoRoot && !hasFiles) {
          // One that nobody asked for shares the folder it is started from, so that the agent finds the files.
          if (req.worktree === true) throw new Error(NEEDS_FIRST_COMMIT);
        } else if (resolvedRepoRoot && hasSubdir && await isIgnoredFolder(resolvedRepoRoot, relSubdir, { requireOsContainment: () => policy.requiresOsContainment() }).catch(() => false)) {
          // A project in a folder that the repository around it ignores. A copy would have nothing of it.
          if (req.worktree === true) worktreeWarning = `${SHARES_THE_FOLDER} the Git repository "${resolvedRepoRoot}" ignores "${startFolder}", so a worktree would have none of its files.`;
        } else if (resolvedRepoRoot) {
          const slug = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
          const branch = `${COPY_BRANCH}${slug}`;
          const targetPath = join(dataDir, 'worktrees', `subagent-${slug}`);
          try {
            const wt = await createWorktreeCopy({
              repoRoot: resolvedRepoRoot,
              branchName: branch,
              worktreePath: targetPath,
              ownership: 'subagent',
              requireOsContainment: () => policy.requiresOsContainment(),
            });
            beginningIn.delete(beginning);
            provisionedRepoRoot = resolvedRepoRoot;
            provisionedWorktreeRoot = wt.path;
            effectiveWorktreePath = wt.path;
            folderInRepository = hasSubdir ? relSubdir : undefined;
            effectiveBranchName = wt.branch;
            provisionedWorktree = true;
          } catch (err) {
            if (req.worktree === true) {
              throw err;
            }
            // One that nobody asked for shares the folder it is started from then.
          }
        } else if (req.worktree === true) {
          worktreeWarning = `${SHARES_THE_FOLDER} ${whyNoWorktree}`;
        }
      }

      let createdChildId: string | undefined;
      try {
        if (provisionedWorktreeRoot && folderInRepository) effectiveWorktreePath = folderInWorktree(provisionedWorktreeRoot, folderInRepository);
        const tellWarnings = await runPreSessionHooks({
          projectId,
          title: req.title,
          cwd: effectiveWorktreePath ?? startFolder,
          driverId: effectiveDelegateDriver,
          ...(model ? { model } : {}),
          source: 'delegate',
        }, req.signal);
        const child = engine.createSession({
          projectId,
          ...(req.parentSessionId ? { parentSessionId: req.parentSessionId, agent: true, isAside: isForLook } : {}),
          title: req.title,
          ...(driverId ? { driverId } : {}),
          ...(model ? { model } : {}),
          ...req.session,
          ...shared,
          ...(effectiveWorktreePath ? { worktreePath: effectiveWorktreePath, branchName: effectiveBranchName } : {}),
        });
        createdChildId = child.id;
        const acpAgentId = req.session?.acpAgentId;
        if (acpAgentId) engine.setSessionOverrides(child.id, { ...engine.getSessionOverrides(child.id), acpAgentId });
        tellWarnings(child.id);
        req.onSessionCreated?.(child.id);
        if (req.parentSessionId) {
          exposure.inherit(req.parentSessionId, child.id);
          policy.taintLedger.inherit(req.parentSessionId, child.id);
          if (isTriggerOrigin(req.parentSessionId)) {
            markTriggerOrigin(child.id, req.parentSessionId);
          }
          beginLike(daemon, child.id, req.parentSessionId);
        }
        narrowSessionCeiling(child.id, req.parentSessionId);
        if (req.ownLevel) {
          engine.setSessionOverrides(child.id, {
            ...engine.getSessionOverrides(child.id),
            permissionMode: policy.clampPermissionMode(req.ownLevel),
            autonomyLevel: policy.clampAutonomyLevel(permissionModeToAutonomyLevel(req.ownLevel)),
          });
        }
        markDelegatedChild(child.id, isForLook ? parentDepth : parentDepth + 1);
        fleet.upsertNode({
          id: `sub_${child.id}`,
          ...(child.parentSessionId ? { parentId: `session:${child.parentSessionId}` } : {}),
          sessionId: child.id,
          kind: 'subagent',
          driverId: child.driverId,
          label: req.title,
          status: 'running',
          isBackgroundService: false,
        });
        const prompt = req.longTexts?.length ? await withLongTexts(dataDir, child, req.prompt, req.longTexts) : req.prompt;
        const sent = engine.sendMessage(child.id, prompt, { explicitOwnerTurn: false });
        const madeWith = [PROGRAM_NAMES[child.driverId], child.model].filter(Boolean).join(', ');
        const resultSummary = [req.title, madeWith, worktreeWarning && `Warning: ${worktreeWarning}`, whyHere, whyDefault].filter(Boolean).join(' — ');
        const delegateResult: SpawnDelegatedSessionResult & { readonly warning?: string | undefined } = {
          sessionId: child.id,
          turnId: sent.turnId,
          status: 'running',
          summary: resultSummary,
          ...(effectiveWorktreePath ? { worktreePath: effectiveWorktreePath } : {}),
          ...(effectiveBranchName ? { branchName: effectiveBranchName } : {}),
          ...(worktreeWarning ? { warning: worktreeWarning } : {}),
          ...(whyHere ? { whyHere } : {}),
        };
        return delegateResult;
      } catch (err) {
        if (createdChildId) {
          delegatedChildSessions.delete(createdChildId);
          delegationDepth.delete(createdChildId);
          deleteSessionProvenance(createdChildId);
          try {
            fleet.finishNode(`sub_${createdChildId}`, 'error', { allowOverwritePaused: true });
            fleet.pruneBySessionId(createdChildId);
          } catch { /* ignore */ }
          try {
            if (!sink.isClosed() && sink.getSession(createdChildId)) {
              engine.deleteSession(createdChildId);
            }
          } catch { /* ignore */ }
        }
        if (provisionedWorktree && (provisionedWorktreeRoot ?? effectiveWorktreePath)) {
          await removeManagedWorktree(
            provisionedRepoRoot ?? project.path,
            provisionedWorktreeRoot ?? effectiveWorktreePath!,
            {
              deleteBranch: true,
              ...(effectiveBranchName ? { branchName: effectiveBranchName } : {}),
              force: true,
              requireOsContainment: () => policy.requiresOsContainment(),
            },
          ).catch(() => {});
        }
        throw err;
      }
    } finally {
      beginningIn.delete(beginning);
    }
  };

  /** Has the checks watched of what a command of a session has pushed. */
  const watchPushes = ({ sessionId, ...command }: EndedCommand & Pick<DriverShellCommand, 'output'> & {
    readonly ran?: readonly (RanCommand & { readonly folder: string })[] | undefined;
  }): void => {
    if (!live.ciWatchService) return;
    const folders = command.pushes ? null : daemon.execution?.getSessionWorkspaceContext(sessionId);
    const otherFolders = folders ? [folders.primaryCwd, ...folders.additionalWorkspaceRoots] : [];
    void live.ciWatchService.pushes.after({ ...command, session: sessionId, otherFolders }, {
      /** A pushed folder belongs to its own project; outside every project it counts for the session that pushed it. */
      projectOf: (pushedFolder) =>
        projectOfFolder(pushedFolder, sink.listProjects(), sink.listSessions())?.id ?? sink.getSession(sessionId)?.projectId,
      watchedElsewhere: daemon.clusterBridges?.branchWatchedElsewhere(sessionId),
      requireOsContainment: () => policy.requiresOsContainment(),
    }).catch(() => {});
  };

  /** Says in the chat what a turn waits for, as long as that takes or until the turn is stopped. */
  const showWait = async (
    { sessionId, turnId, signal }: { readonly sessionId: string; readonly turnId: string; readonly signal: AbortSignal },
    what: string,
    label: string,
    wait: Promise<unknown>,
    labelAfter: () => string = () => label,
  ): Promise<void> => {
    const row: ToolActivitySummary = { callId: waitRowId(turnId, what), toolName: 'wait', label, status: 'running', startedAt: Date.now() };
    engine.emitToolCall(sessionId, turnId, row);
    await doneOrAborted(wait, signal);
    if (sink.isClosed()) return;
    engine.emitToolCall(sessionId, turnId, {
      ...row,
      label: signal.aborted ? label : labelAfter(),
      status: signal.aborted ? 'cancelled' : 'done',
      finishedAt: Date.now(),
    });
  };

  /** Everything a turn starts may need the sandbox, and it isn't known yet right after the start whether there is one. */
  const waitForSandbox = async (turn: Parameters<typeof showWait>[0]): Promise<void> => {
    const known = untilSandboxIsKnown();
    if (known) await showWait(turn, 'sandbox', 'Waits for the sandbox', known);
  };

  /** Runs the hooks after a tool, and after an error the ones for errors. Gives what they tell the model. */
  const runHooksAfterTool = async ({ toolName, cwd, sessionId, status, summary, error, input, effectClass, signal }: {
    readonly toolName: string;
    readonly cwd: string | undefined;
    readonly sessionId: string;
    readonly status: 'done' | 'error' | 'cancelled';
    readonly summary?: string | undefined;
    readonly error?: string | undefined;
    readonly input?: Readonly<Record<string, unknown>> | undefined;
    readonly effectClass?: RiskClass | undefined;
    readonly signal: AbortSignal;
  }): Promise<string | undefined> => {
    const run = async (stage: 'post-tool' | 'on-error', said: string | undefined): Promise<string> => {
      const about = { cwd, sessionId, summary: said, input, error };
      const own = await live.hooksEngine?.dispatchAsync(stage, toolName, {
        ...about,
        effectClass,
        eventPath: `${stage === 'post-tool' ? 'post' : 'error'}:tool:${toolName}`,
        signal,
      }).catch(() => undefined);
      const ofPlugins = await pluginHost.runHooks(stage, { ...about, target: toolName, toolName, status }, signal).catch(() => undefined);
      return [...own?.additionalContext ?? [], ofPlugins?.additionalContext].filter(Boolean).join('\n');
    };
    const told = [await run('post-tool', summary)];
    if (status === 'error') told.push(await run('on-error', firstChars(error ?? summary ?? 'Tool execution error', 300)));
    return told.filter(Boolean).join('\n') || undefined;
  };

  /** By session: the servers it has already gone on without, because they had not answered yet since the start. */
  const goneOnWithout = new Map<string, ReadonlySet<string>>();

  /**
   * Right after the start the servers of a project may still be being connected. A message of the user waits a little
   * for them; work that goes on by itself waits until each has come up or failed, unless one hangs.
   */
  const waitForServersAfterStart = async (ctx: TurnExecutionContext): Promise<void> => {
    const { id: sessionId, parentSessionId } = ctx.session;
    const connecting = daemon.mcpServersInFirstTry({ sessionId });
    if (connecting.length === 0) {
      goneOnWithout.delete(sessionId);
      return;
    }
    const doneWithout = new Set([...goneOnWithout.get(sessionId) ?? [], ...(parentSessionId ? goneOnWithout.get(parentSessionId) ?? [] : [])]);
    const awaited = connecting.filter((id) => !doneWithout.has(id));
    if (awaited.length > 0) {
      const isAskedByUser = ctx.explicitOwnerTurn && !ctx.continuation;
      const named = (ids: readonly string[]): string => `the MCP server${ids.length === 1 ? '' : 's'} ${ids.join(', ')}`;
      const left = (): string[] => daemon.mcpServersInFirstTry({ sessionId }).filter((id) => awaited.includes(id));
      await showWait(
        { sessionId, turnId: ctx.turnId, signal: ctx.signal },
        'mcp-servers',
        `Waits for ${named(awaited)}`,
        daemon.whenFirstTriesAreOver(awaited, ctx.signal, isAskedByUser ? MCP_RESTART_WAIT_MS : undefined),
        () => (left().length > 0 ? `Goes on without ${named(left())}: no answer yet` : `Waited for ${named(awaited)}`),
      );
      for (const id of left()) doneWithout.add(id);
    }
    if (doneWithout.size > 0) goneOnWithout.set(sessionId, doneWithout);
  };

  /** The hook whose question before a reply was answered with yes. A reply that begins again after an error doesn't ask it again. */
  const approvedBeforeReply = new Map<string, string | undefined>();

  /** Whether you wrote the message that a reply begins for. One that has waited in the queue doesn't say so itself. */
  const hasUserWrittenLast = (sessionId: string): boolean => {
    if (sink.hasBegunByItself(sessionId)) return false;
    const message = sink.lastMessage(sessionId, ({ role }) => role === 'user');
    return message !== undefined && isWrittenByUser(message) && !message.id.startsWith(TOLD);
  };

  /** A hook asks before a reply, so you get a card. Gives back what ends the reply, and nothing when you approve. */
  const askBeforeReply = async (
    { sessionId, turnId, prompt, explicitOwnerTurn }: {
      readonly sessionId: string; readonly turnId: string; readonly prompt: string; readonly explicitOwnerTurn: boolean;
    },
    { deniedBy, reason }: { readonly deniedBy?: string | undefined; readonly reason?: string | undefined },
    signal: AbortSignal,
  ): Promise<PreHookOutcome | undefined> => {
    if (approvedBeforeReply.has(turnId) && approvedBeforeReply.get(turnId) === deniedBy) return undefined;
    const hook = deniedBy ? `Your hook "${deniedBy}"` : 'One of your hooks';
    if (isUnattended(sessionId) && !explicitOwnerTurn && !hasUserWrittenLast(sessionId)) {
      const why = `${hook} asks you before a reply, and you can't be asked when GoodVibes works by itself.`;
      return { allow: false, decision: 'deny', reason: reason ? `${why} What it says: ${reason}` : why };
    }
    const answer = await engine.askOwner({
      sessionId,
      turnId,
      callId: `hook_${turnId}`,
      toolName: 'message',
      riskClass: 'read',
      summary: `Reply to: ${firstChars(prompt, 200)}`,
      reason,
      askedBy: hook,
      scopes: ['once'],
      isBeforeReply: true,
      signal,
    });
    if (!answer.allowed) return { allow: false, decision: 'deny', ...(answer.answered ? { deniedByUser: true as const } : answer.reason ? { reason: answer.reason } : {}) };
    approvedBeforeReply.set(turnId, deniedBy);
    return undefined;
  };

  const wireLifecycleHooks = (): void => {
    // Wire SessionEngine lifecycle hooks to live `mod-hooks` (async pattern, command, HTTP, and prompt runners)
    engine.setLifecycleHooks({
      onPreTurn: async (hctx) => {
        await waitForSandbox(hctx);
        if (hctx.signal.aborted) return { allow: true };
        const ofTurns = ['register.tool', 'register.hook', 'register.provider'] as const;
        if (pluginHost.isLoading(ofTurns)) {
          await showWait(hctx, 'plugins', 'Waits until the plugins are loaded', pluginHost.whenLoaded(ofTurns));
          if (hctx.signal.aborted) return { allow: true };
        }
        const signal = resolveHookSignal(hctx.turnId, hctx.signal, hctx.sessionId);
        const res = live.hooksEngine
          ? await live.hooksEngine.dispatchAsync('pre-turn', 'turn', {
              cwd: hctx.cwd,
              sessionId: hctx.sessionId,
              summary: firstChars(hctx.prompt, 200),
              input: { prompt: hctx.prompt },
              eventPath: 'pre:turn:start',
              signal,
            })
          : undefined;
        // What a hook asks comes last, as another one may refuse it.
        const asks = res?.decision === 'ask' ? res : undefined;
        if (res && !res.allowed && !asks) return { allow: false, decision: 'deny', ...(res.reason ? { reason: res.reason } : {}) };
        const pluginRes = await pluginHost.runHooks('pre-turn', {
          target: 'turn',
          cwd: hctx.cwd,
          sessionId: hctx.sessionId,
          prompt: messageAfterHooks(res, hctx.prompt),
        }, signal);
        const preTurnContextParts: string[] = [];
        // The agent of a contract's attempt reads in its own chat why its last result was refused.
        const refused = live.contractsEngine?.refusedResultOf(hctx.sessionId);
        if (refused) preTurnContextParts.push(refused.prompt);
        preTurnContextParts.push(...textsForNextMessage.of(hctx.sessionId));
        if (res?.additionalContext && res.additionalContext.length > 0) {
          preTurnContextParts.push(res.additionalContext.join('\n'));
        }
        if (pluginRes.additionalContext) {
          preTurnContextParts.push(pluginRes.additionalContext);
        }
        const preTurnUpdatedInput =
          res?.updatedInput || pluginRes.updatedInput
            ? { ...(res?.updatedInput ?? {}), ...(pluginRes.updatedInput ?? {}) }
            : undefined;
        if (!pluginRes.allowed) {
          return {
            allow: false,
            decision: 'deny',
            ...(pluginRes.reason ? { reason: pluginRes.reason } : {}),
            ...(preTurnUpdatedInput ? { updatedInput: preTurnUpdatedInput } : {}),
            ...(preTurnContextParts.length > 0 ? { additionalContext: preTurnContextParts.join('\n') } : {}),
          };
        }
        const no = asks && await askBeforeReply(hctx, asks, signal);
        if (no) return no;
        return {
          allow: true,
          ...(preTurnUpdatedInput ? { updatedInput: preTurnUpdatedInput } : {}),
          ...(preTurnContextParts.length > 0 ? { additionalContext: preTurnContextParts.join('\n') } : {}),
        };
      },
      onPostTurn: async (hctx) => {
        approvedBeforeReply.delete(hctx.turnId);
        daemon.deviceRequests.endOf(hctx.sessionId);
        if (hctx.status === 'completed') {
          daemon.workflowCalls.replied(hctx.sessionId);
          textsForNextMessage.clear(hctx.sessionId);
        }
        const postCwd = resolveSessionCwd(hctx.sessionId);
        const { signal } = daemonShutdownAbort;
        await live.hooksEngine?.dispatchAsync('post-turn', hctx.status, {
          cwd: postCwd,
          sessionId: hctx.sessionId,
          summary: firstChars(hctx.content, 200),
          input: { content: hctx.content },
          eventPath: `post:turn:${hctx.status}`,
          signal,
        }).catch(() => {});
        await pluginHost.runHooks('post-turn', {
          target: hctx.status,
          cwd: postCwd,
          sessionId: hctx.sessionId,
          status: hctx.status,
          summary: firstChars(hctx.content, 200),
          content: hctx.content,
        }, signal).catch(() => {});
        if (hctx.status === 'failed') {
          const own = await live.hooksEngine?.dispatchAsync('on-error', 'turn', {
            cwd: postCwd,
            sessionId: hctx.sessionId,
            summary: firstChars(hctx.content, 300),
            error: hctx.content,
            eventPath: 'error:turn:failed',
            signal,
          }).catch(() => undefined);
          const ofPlugins = await pluginHost.runHooks('on-error', {
            target: 'turn',
            cwd: postCwd,
            sessionId: hctx.sessionId,
            summary: firstChars(hctx.content, 300),
            error: hctx.content,
          }, signal).catch(() => undefined);
          if (!sink.isClosed() && sink.getSession(hctx.sessionId)) textsForNextMessage.add(hctx.sessionId, [...own?.additionalContext ?? [], ofPlugins?.additionalContext]);
        }
        if (live.memoryHandle) {
          if (hctx.status === 'completed') {
            void live.memoryHandle.usageTracker.onTurnCompleted(hctx.turnId, hctx.content).catch(() => {});
          } else {
            live.memoryHandle.usageTracker.onTurnAborted(hctx.turnId);
          }
        }
        // A turn that ends for a message is not the end of an attempt: the message comes next.
        if (live.contractsEngine && hctx.cutOffFor !== 'message') {
          await live.contractsEngine.onPostTurn({
            sessionId: hctx.sessionId,
            status: hctx.cutOffFor === 'pause' ? 'paused' : hctx.status,
            content: hctx.status === 'completed' && live.contractsEngine.isAtWork(hctx.sessionId) ? lastReplyText(sink, hctx.sessionId) : hctx.content,
            projectPath: resolveSessionCwd(hctx.sessionId),
          }).catch(() => {});
        }
        // Neither is a pause the end of a repair, or a message to it.
        if (!hctx.cutOffFor) live.ciWatchService?.sessionEnded(hctx.sessionId, hctx.status === 'cancelled' ? 'stopped' : hctx.status);
      },
      onPausedTurnDropped: ({ sessionId }) => {
        live.contractsEngine?.stoppedWhilePaused(sessionId);
        live.ciWatchService?.sessionEnded(sessionId, 'stopped');
      },
      onReplyGoesOn: (part) => daemon.execution?.keepFilesOf(part),
      onPreTool: async (hctx) => {
        const toolDef = tools.get(hctx.toolName);
        const withheld = toolDef?.whyWithheld?.(hctx.sessionId, hctx.rawInput);
        if (withheld !== undefined) return { allow: false, decision: 'deny', reason: withheld };
        const effectiveRiskClass = hctx.riskClass ?? toolDef?.riskClass;
        const signal = resolveHookSignal(hctx.turnId, undefined, hctx.sessionId);
        // The files are kept as they were when the reply went on, so what changes them comes after that.
        const keeping = effectiveRiskClass === 'read' ? undefined : daemon.execution?.keepingFiles(hctx.sessionId);
        if (keeping) await doneOrAborted(keeping, signal);
        const res = live.hooksEngine
          ? await live.hooksEngine.dispatchAsync('pre-tool', hctx.toolName, {
              cwd: hctx.workspaceRoot,
              sessionId: hctx.sessionId,
              summary: hctx.summary,
              ...(effectiveRiskClass ? { effectClass: effectiveRiskClass } : {}),
              ...(hctx.rawInput ? { input: hctx.rawInput } : {}),
              eventPath: `pre:tool:${hctx.toolName}`,
              signal,
              takesNoChange: hctx.takesNoChange,
            })
          : undefined;
        // Only short-circuit early on hard deny; when `decision === 'ask'`, still run plugin
        // `pre-tool` hooks so plugin `deny` overrides `ask` and `updatedInput`/`additionalContext`
        // from both hooks are preserved.
        if (res && !res.allowed && res.decision !== 'ask') {
          return {
            allow: false,
            ...(res.decision ? { decision: res.decision } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
            ...(res.updatedInput ? { updatedInput: res.updatedInput } : {}),
            ...(res.additionalContext && res.additionalContext.length > 0 ? { additionalContext: res.additionalContext.join('\n') } : {}),
          };
        }
        const effectiveHookInput = res?.updatedInput
          ? { ...(hctx.rawInput ?? {}), ...res.updatedInput }
          : hctx.rawInput;
        const pluginRes = await pluginHost.runHooks('pre-tool', {
          target: hctx.toolName,
          cwd: hctx.workspaceRoot,
          sessionId: hctx.sessionId,
          toolName: hctx.toolName,
          summary: hctx.summary,
          ...(effectiveHookInput ? { input: effectiveHookInput } : {}),
        }, signal, hctx.takesNoChange);
        const preToolContextParts: string[] = [];
        if (res?.additionalContext && res.additionalContext.length > 0) {
          preToolContextParts.push(res.additionalContext.join('\n'));
        }
        if (pluginRes.additionalContext) {
          preToolContextParts.push(pluginRes.additionalContext);
        }
        const mergedUpdatedInput =
          res?.updatedInput || pluginRes.updatedInput
            ? { ...(res?.updatedInput ?? {}), ...(pluginRes.updatedInput ?? {}) }
            : undefined;
        if (!pluginRes.allowed) {
          return {
            allow: false,
            decision: 'deny',
            ...(pluginRes.reason ? { reason: pluginRes.reason } : {}),
            ...(mergedUpdatedInput ? { updatedInput: mergedUpdatedInput } : {}),
            ...(preToolContextParts.length > 0 ? { additionalContext: preToolContextParts.join('\n') } : {}),
          };
        }
        if (res?.decision === 'ask') {
          return {
            allow: false,
            decision: 'ask',
            ...(res.reason ? { reason: res.reason } : {}),
            ...(mergedUpdatedInput ? { updatedInput: mergedUpdatedInput } : {}),
            ...(preToolContextParts.length > 0 ? { additionalContext: preToolContextParts.join('\n') } : {}),
          };
        }
        return {
          allow: true,
          ...(res?.decision ? { decision: res.decision } : {}),
          ...(res?.reason ? { reason: res.reason } : {}),
          ...(mergedUpdatedInput ? { updatedInput: mergedUpdatedInput } : {}),
          ...(preToolContextParts.length > 0 ? { additionalContext: preToolContextParts.join('\n') } : {}),
        };
      },
      onPostTool: async (hctx) => {
        const toolEndMs = Date.now();
        const cwd = resolveSessionCwd(hctx.sessionId);
        const effectiveDetail = hctx.callDetail ?? hctx.detail;
        const toolDef = tools.get(hctx.toolName);
        const effectiveRiskClass = hctx.riskClass ?? toolDef?.riskClass;
        const writePath = hctx.toolName === 'undo_edit'
          ? (hctx.detail ?? hctx.callDetail)
          : (hctx.callDetail ?? hctx.detail);
        if (
          hctx.status === 'done'
          && cwd
          && (hctx.toolName === 'write' || hctx.toolName === 'edit' || hctx.toolName === 'multi_edit' || hctx.toolName === 'undo_edit' || toolDef?.writesPath)
          && writePath
        ) {
          codeIndexes.noteWrite({ ...daemon.execution?.getSessionWorkspaceContext(hctx.sessionId), workspaceRoot: cwd }, { path: writePath });
          live.watchersRegistry?.noteOwnWrite(resolve(cwd, writePath));
        }
        const additionalContext = await runHooksAfterTool({
          toolName: hctx.toolName,
          cwd,
          sessionId: hctx.sessionId,
          status: hctx.status,
          summary: effectiveDetail,
          error: hctx.error,
          input: hctx.rawInput,
          effectClass: effectiveRiskClass,
          signal: resolveHookSignal(hctx.turnId, undefined, hctx.sessionId),
        });
        if (live.observeService) {
          live.observeService.recordSpan({
            name: `tool.${hctx.toolName}`,
            kind: 'tool',
            startTimeMs: hctx.startedAt ?? toolEndMs,
            endTimeMs: toolEndMs,
            status: hctx.status === 'done' ? 'ok' : 'error',
            attributes: {
              'session.id': hctx.sessionId,
              'tool.name': hctx.toolName,
              'duration.ms': Math.max(0, toolEndMs - (hctx.startedAt ?? toolEndMs)),
            },
          });
        }
        return { additionalContext };
      },
    });
  };

  /**
   * Runs a tool that a script, or an outside program that works as the assistant, asks for, through the full
   * `engine.gateToolAction` (hooks, turnInputParty, goodvibesHomes, PolicyGate). `more` is what hooks add for the model.
   */
  const useToolFor = async (
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    call: ScriptCall,
    { callId, what }: { readonly callId: string; readonly what: string },
  ): Promise<{ readonly out: ToolRunOutput; readonly more: string }> => {
    const tool = tools.get(toolName, ctx.sessionId);
    if (!tool) throw new Error(`Unknown tool "${toolName}"`);
    const repaired = await tools.prepareArguments(toolName, args, { judgmentPort: ctx.judgmentPort, signal: ctx.signal, sessionId: ctx.sessionId });
    const parsed = readToolInput(tool.inputSchema, repaired.args);
    const { additionalWorkspaceRoots } = ctx;
    const desc = await call.begin(tool, () =>
      tool.describeActivity(parsed, { ...ctx, additionalWorkspaceRoots }));
    const sess = sink.getSession(ctx.sessionId);
    const rawInputObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
    const hasCommands = Boolean(desc.command?.trim()) || extractHarnessApprovalTargets({
      toolName: tool.name,
      riskClass: tool.riskClass,
      command: desc.command,
      rawInput: rawInputObj,
      ownsItsInput: tool.ownsItsInput,
    }).commands.length > 0;
    const riskClass = resolveEffectiveHarnessRiskClass(tool.riskClass, hasCommands, hasHarnessWritePayload(rawInputObj));
    const unverifiable = detectUnverifiableCommand({
      toolName: tool.name,
      riskClass,
      command: desc.command,
      rawInput: rawInputObj,
      ownsItsInput: tool.ownsItsInput,
    });
    reclampSessionCeilingForLiveGlobal(sink, engine, policy, ctx.sessionId);
    const party = engine.getSessionOverrides(ctx.sessionId)?.turnInputParty;
    const asked: Parameters<typeof engine.gateToolAction>[0] = {
      sessionId: ctx.sessionId,
      turnId: sess?.activeTurnId ?? 'codemode',
      callId,
      workspaceRoot: ctx.workspaceRoot,
      toolName: tool.name,
      riskClass,
      summary: desc.label,
      ...(desc.command !== undefined ? { command: desc.command } : {}),
      ...(desc.targetPaths !== undefined ? { targetPaths: desc.targetPaths } : {}),
      placesThere: desc.placesThere,
      temporaryFolders: desc.temporaryFolders,
      lookAhead: desc.lookAhead,
      rawInput: rawInputObj,
      describe: (input) => describeCall(tool, input, { ...ctx, additionalWorkspaceRoots }),
      ownsItsInput: tool.ownsItsInput,
      rawCommandUnverifiable: unverifiable,
      ...(party ? { turnInputParty: party } : {}),
      goodvibesHomes: [dataDir],
      sandboxed: await hasOsContainment() && !isSandboxOff(),
      canIsolateNetwork: await hasOsContainment() && hasNetworkIsolationBackend(),
      autonomous: isUnattended(ctx.sessionId),
      signal: ctx.signal,
    };
    const gate = await call.judged((cardTurn) => engine.gateToolAction({ ...asked, cardTurn }));
    if (!gate.allowed) {
      throw new Error(gate.deniedByUser ? deniedByUser(`"${tool.name}"`, gate.deniedWhy)
        : gate.cannotWork ? gate.reason : `${what} "${tool.name}" blocked by policy: ${gate.reason}`);
    }
    const effectiveArgs = gate.updatedInput
      ? readToolInput(tool.inputSchema, gate.updatedInput)
      : parsed;
    const requireOsContainment = ctx.requireOsContainment || policy.requiresOsContainment();
    const allowNetworkOnce = gate.allowNetworkOnce === true && gate.isolateNetwork === false && ctx.isolateNetwork !== true;
    const mustIsolateNetwork = !allowNetworkOnce && (ctx.isolateNetwork === true || gate.isolateNetwork === true);
    const { isolateNetwork: _ignoredIsolateNetwork, ...baseCtx } = ctx;
    const startedAt = Date.now();
    const called = {
      toolName: tool.name,
      cwd: ctx.workspaceRoot,
      sessionId: ctx.sessionId,
      input: gate.updatedInput ?? rawInputObj,
      effectClass: tool.riskClass,
      signal: resolveHookSignal(sess?.activeTurnId ?? undefined, ctx.signal, ctx.sessionId),
    };
    const recordSpan = (status: 'ok' | 'error', endedAt: number): void => {
      live.observeService?.recordSpan({
        name: `tool.${tool.name}`,
        kind: 'tool',
        startTimeMs: startedAt,
        endTimeMs: endedAt,
        status,
        attributes: {
          'session.id': ctx.sessionId,
          'tool.name': tool.name,
          'duration.ms': Math.max(0, endedAt - startedAt),
        },
      });
    };
    const moreFromHooks = (told: string | undefined): string => {
      const added = [gate.additionalContext, told].filter(Boolean);
      return added.length > 0 ? `\n\n[Hook context]\n${added.join('\n')}` : '';
    };
    let out: ToolRunOutput;
    try {
      out = await tool.execute(effectiveArgs, {
        ...baseCtx,
        judged: {
          targetPaths: desc.targetPaths ?? [],
          again: ({ label, ...found }) => call.judged(
            (cardTurn) => engine.gateToolAction({ ...asked, rawInput: called.input, describe: undefined, lookAhead: undefined, summary: label, ...found, cardTurn }),
          ),
        },
        ...(requireOsContainment ? { requireOsContainment: true } : {}),
        ...(allowNetworkOnce ? { isolateNetwork: false } : mustIsolateNetwork ? { isolateNetwork: true } : {}),
        confirmedByUser: gate.confirmedByUser,
      });
    } catch (execErr) {
      const endedAt = Date.now();
      const thrownMsg = execErr instanceof Error ? execErr.message : String(execErr);
      const told = await runHooksAfterTool({ ...called, status: 'error', summary: firstChars(thrownMsg, 300), error: thrownMsg });
      recordSpan('error', endedAt);
      throw new Error(`${thrownMsg}${moreFromHooks(told)}`);
    }
    const endedAt = Date.now();
    if (out.ok && (tool.name === 'write' || tool.name === 'edit' || tool.name === 'multi_edit' || tool.name === 'undo_edit' || tool.writesPath)) {
      const reindexInput = tool.name === 'undo_edit' && out.summary ? { path: out.summary } : effectiveArgs;
      codeIndexes.noteWrite(ctx, reindexInput);
      const argPath = effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs)
        && typeof (effectiveArgs as Record<string, unknown>)['path'] === 'string'
        ? (effectiveArgs as Record<string, unknown>)['path'] as string
        : undefined;
      const writtenRel = tool.name === 'undo_edit' ? (out.summary ?? argPath) : (argPath ?? out.summary);
      if (writtenRel) live.watchersRegistry?.noteOwnWrite(resolve(ctx.workspaceRoot, writtenRel));
    }
    const told = await runHooksAfterTool({
      ...called,
      status: out.ok ? 'done' : 'error',
      summary: out.summary ?? desc.detail ?? desc.label,
      error: out.ok ? undefined : out.error || out.output || `Tool "${tool.name}" failed`,
    });
    recordSpan(out.ok ? 'ok' : 'error', endedAt);
    return { out, more: moreFromHooks(told) };
  };

  const useOwnTool: UseOwnTool = async ({ sessionId, toolName, input, callId, signal, onProgress }) => {
    const folders = daemon.execution?.getSessionWorkspaceContext(sessionId);
    const { out, more } = await useToolFor(toolName, input, {
      sessionId,
      workspaceRoot: folders?.primaryCwd ?? dataDir,
      ...(folders?.additionalWorkspaceRoots.length ? { additionalWorkspaceRoots: folders.additionalWorkspaceRoots } : {}),
      ...(folders?.readOnlyWorkspaceRoots.length ? { readOnlyWorkspaceRoots: folders.readOnlyWorkspaceRoots } : {}),
      ...(isReadOnlySession({ engine, sink, policy }, sessionId) ? { isReadOnlySession: true } : {}),
      workingCopiesDir: workingCopiesDir(dataDir, sessionId),
      signal,
      ...(onProgress ? { onProgress } : {}),
      keepFile: (name, bytes) => keepToolFile(dataDir, sessionId, name, bytes),
      exposure,
      taintLedger: policy.taintLedger,
      judgmentPort: live.currentJudgmentPort,
      ...(isSandboxOff() ? { isSandboxOff: true } : {}),
    }, {
      // A program makes its calls when it wants them: none waits for another one, and neither do their cards.
      begin: async (_tool, describe) => describe(),
      judged: (judge) => judge(async () => false),
    }, { callId: callId ?? `own_${randomUUID()}`, what: 'Tool' });
    return more ? { ...out, output: `${out.output}${more}` } : out;
  };

  const registerCoreTools = (): void => {
    tools.sessionFiles = {
      contextOf: (sessionId) => {
        const roots = daemon.execution?.getSessionWorkspaceContext(sessionId);
        return {
          ...(roots ? { additionalWorkspaceRoots: roots.additionalWorkspaceRoots, readOnlyWorkspaceRoots: roots.readOnlyWorkspaceRoots } : {}),
          isSandboxOff: isSandboxOff(),
        };
      },
      attached: (sessionId, idAndName) => fileOfConversation(sink, dataDir, sessionId, idAndName),
      keep: (sessionId, name, path) => keepFileAt(dataDir, sessionId, name, path),
    };
    const lookAfterAgents = (req: DelegateManageRequest): Promise<string> => live.assistantAgents?.manage(req) ?? manageAgents(daemon, req);
    // Register built-in core tools with live secretResolver (+ async op:// warming for web_search) + bounded `delegate` & `delegate_wait` subagent tools
    const builtinCoreTools = createBuiltinCoreTools({
      secretResolver: (k) => secrets.resolveRef(k),
      sessionState: coreToolState,
      whoWatches: () => (live.ciWatchService ? watchPushes : undefined),
      toolsOf: (sessionId) => tools.list(sessionId),
      readAttachment: (sessionId, idAndName, signal) => readAttachment(sink, dataDir, sessionId, idAndName, signal),
      titleOfAgent: (sessionId) => (sink.isAgentSession(sessionId) ? sink.getSession(sessionId)?.title : live.assistantAgents?.titleOf(sessionId)),
      handsOffAs: (sessionId) => live.assistantHandoff?.whoAsks(sessionId),
      modelsForAgents: () => toldOfAgentModels(daemon.agentModels.all()),
      onDelegate: async (named) => {
        const model = named.model ?? (named.driverId === undefined ? undefined : daemon.agentModels.modelFor(named.driverId));
        const req = { ...named, model };
        if (live.assistantHandoff?.whoAsks(req.parentSessionId)) return live.assistantHandoff.handOff(req);
        if (sink.getSession(req.parentSessionId)) return spawnDelegatedSession(req);
        // A program that the user has connected is no chat here. The agent works in the folder that it works in.
        const { folder, parentSessionId: _program, ...asked } = req;
        const project = projectOfFolder(folder, sink.listProjects(), sink.listSessions());
        return spawnDelegatedSession({ ...asked, ...(project ? { projectId: project.id, ...(isSameFolder(folder, project.path) ? {} : { startIn: folder }) } : {}) });
      },
      // Those of the assistant can be on any machine.
      onDelegateWait: (req) => live.assistantAgents?.wait(req) ?? waitForAgent(daemon, req),
      onDelegateManage: lookAfterAgents,
      onDelegateBring: (req) => lookAfterAgents({ ...req, action: 'bring' }),
    });
    tools.registerAll(
      builtinCoreTools.map((tool) =>
        tool.name === 'web_search'
          ? {
              ...tool,
              execute: async (input, ctx) => {
                await fetchKeys(secrets, READ_AT_ONCE.search);
                return tool.execute(input, ctx);
              },
            }
          : tool,
      ),
    );

    tools.registerAll(createCodebaseTools((folder) => codeIndexes.of(folder)));
    if (daemon.connections) tools.registerAll(connectionTools(daemon.connections));
    tools.registerAll(agentModelTools(daemon.agentModels));

    // QuickJS-WASM codemode tools
    tools.registerAll(
      createCodemodeTools({
        registry: tools,
        journal: sink,
        memory: sink.toolMemory,
        invokeTool: async (toolName, args, ctx, call) => {
          const callId = `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
          const { out, more } = await useToolFor(toolName, args, ctx, call, { callId, what: 'Codemode sub-tool' });
          if (!out.ok) throw new Error(`${toolFailureText(toolName, out)}${more}`);
          return `${out.output}${more}`;
        },
        generateImages: (wish, ctx) => makePictures(daemon, wish, ctx, (model, usage) => { bookUsage(daemon, ctx.sessionId, 'native', model, usage); }),
      }),
    );
    daemon.execution?.registerExecutionTools();
  };

  /** A session is told about the skills of its project and those for every project. */
  const skillProject = (sessionId: string | undefined): string =>
    (sessionId ? projectFolderOf(sink, sessionId) : undefined) ?? '';

  /** `window` is how much the model reads at once, in tokens, where that is known. */
  const buildSystemPromptForSession = async (cwd: string, driverId: DriverId, sessionId?: string, window?: number): Promise<string> => {
    // An outside program has its own instructions and its own tools, and those of GoodVibes where it gets any servers.
    const asAssistant = sessionId === undefined ? undefined : live.assistant?.instructionsFor(sessionId);
    const isNonOwner = Boolean(sessionId && engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other');
    const parts: string[] = [asAssistant ?? '', ...(driverId !== 'native' ? [sessionId && !isNonOwner ? aboutOwnTools(daemon, sessionId) : ''] : [
      [
        asAssistant === undefined
          ? `You are GoodVibes, an autonomous coding and operations assistant running on ${process.platform}/${process.arch}.`
          : `You work in GoodVibes, on ${process.platform}/${process.arch}.`,
        `Workspace root: ${cwd}`,
        'Tool guidance: inspect files with `read` (use startLine/endLine for large files) or `grep`/`glob` before editing; prefer targeted `edit`/`multi_edit` over full rewrites; verify changes with `exec` tests/builds; use `delegate` + `delegate_wait` for parallel sub-tasks, `delegate_manage` to see how far they are, to tell them something or to stop them, and `delegate_bring` to bring in the work of an agent that has a copy of the project.',
        'The user can write to you while you work. What you have running then, such as a command or the wait for an agent, goes on beside the conversation, and you get its result once it is there. '
          + 'So don\'t put off long work for the sake of the conversation, or the conversation for the sake of the work: say in a sentence what you begin, answer when the user writes, and tell them when something turns out that matters to them.',
        DELETE_BY_FULL_PATH,
      ].join('\n'),
    ])];
    const session = sessionId === undefined ? undefined : sink.getSession(sessionId);
    if (session) parts.push(aboutCopy(session));
    if (driverId === 'native' && !isNonOwner) {
      const attached = sessionId ? daemon.execution?.getSessionWorkspaceContext(sessionId)?.additionalWorkspaceRoots ?? [] : [];
      parts.push(await projectInstructions(sink, [cwd, ...attached], window));
    }
    const disclosure = 'open';
    const profile = isNonOwner ? undefined : live.ownerProfileStore;
    // Never bulk-inject closed-tier identity/contact PII (displayName, email, phone) into turn system prompts.
    const told = { disclosure, includeIdentity: false, includeClosedNotes: false } as const;
    const noteBytes = profile?.bytesToldTo(window);
    // An outside program doesn't have the tool for the notes that have no room in its instructions, and reads them in a file.
    const allNotes = driverId !== 'native' && profile?.hasRoomForAll(noteBytes) === false ? profile.buildOwnerContextBlock(told) : undefined;
    const notesFile = sessionId ? keepNotesFile(dataDir, sessionId, allNotes) : undefined;
    if (profile) parts.push(profile.buildOwnerContextBlock({ ...told, noteBytes, notesFile }).trim());
    if (!isNonOwner) {
      const profileMd = sink.getSetting<string | null>('owner.profileMarkdown', null);
      if (profileMd && profileMd.trim()) {
        let sanitizedProfileMd = '';
        if (live.ownerProfileStore) {
          sanitizedProfileMd = live.ownerProfileStore.sanitizeLegacyProfileMarkdownForSession(profileMd, sessionId, {
            disclosure,
            includeIdentity: false,
          });
        } else {
          let ownerProfileRt = live.optInRuntimes.ownerProfile;
          if (!ownerProfileRt) {
            const mod = await import('@goodvibes/mod-owner-profile');
            ownerProfileRt = { sanitizeLegacyProfileMarkdown: mod.sanitizeLegacyProfileMarkdown };
            live.optInRuntimes.ownerProfile = ownerProfileRt;
          }
          sanitizedProfileMd = ownerProfileRt.sanitizeLegacyProfileMarkdown(profileMd, disclosure, {
            includeIdentity: false,
          });
        }
        parts.push(sanitizedProfileMd.trim());
      }
    }
    // Pure read-only skills index rendering (NEVER mutates `skillsTurnOneRendered` or `skillsDeltaTrackers`
    // during speculative `readLiveSessionSecurity()` probes; Turn-1 state commits only on actual driver delivery).
    if (live.skillsRegistry && !isNonOwner) {
      if (sessionId && skillsTurnOneRendered.has(sessionId)) {
        const pinnedTurnOne = skillsTurnOneIndex.get(sessionId);
        if (pinnedTurnOne) {
          parts.push(pinnedTurnOne);
        }
      } else if (live.optInRuntimes.skills) {
        const activeSkills = live.skillsRegistry.list({ onlyEnabled: true, project: skillProject(sessionId) });
        const indexText = live.optInRuntimes.skills.buildAvailableSkillsIndex(activeSkills);
        if (indexText) parts.push(indexText);
      }
    }
    return parts.filter(Boolean).join('\n\n');
  };

  /**
   * Run provenance-tagged, token-budgeted recall on EVERY turn (1..N) so follow-up turns
   * receive fresh query-relevant memories/knowledge, track usage per session, and record taint.
   */
  const recallForTurn = async (turnCtx: {
    readonly sessionId: string;
    readonly projectId?: string | undefined;
    readonly queryHint: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Recalled | undefined> => {
    if (turnCtx.signal?.aborted || turnCtx.queryHint.trim().length < 3 || (!live.memoryHandle && !live.knowledgeStore)) return undefined;
    try {
      const isNonOwner = engine.getSessionOverrides(turnCtx.sessionId)?.turnInputParty?.party === 'other';
      const memHandle = live.memoryHandle;
      let knowledgeRt = live.optInRuntimes.knowledge;
      if (!knowledgeRt) {
        const mod = await import('@goodvibes/mod-knowledge');
        knowledgeRt = {
          TurnInjectionHistory: mod.TurnInjectionHistory,
          buildTurnKnowledgeInjection: mod.buildTurnKnowledgeInjection,
        };
        live.optInRuntimes.knowledge = knowledgeRt;
      }
      const history = await getTurnInjectionHistory();
      const injected = await knowledgeRt.buildTurnKnowledgeInjection({
        sessionId: turnCtx.sessionId,
        query: turnCtx.queryHint,
        projectId: turnCtx.projectId,
        ownerPrivateAllowed: !isNonOwner,
        searchMemories: memHandle
          ? (q, opts) => memHandle.store.hybridSearch(q, { scope: opts.scope, scopeId: opts.scopeId, limit: opts.limit })
          : undefined,
        knowledgeStore: live.knowledgeStore,
        judgmentPort: live.currentJudgmentPort,
        history: {
          record: () => {},
          getCachedRelevance: (key) => history.getCachedRelevance(key),
          setCachedRelevance: (key, relevance) => history.setCachedRelevance(key, relevance),
        },
        ...(turnCtx.signal ? { signal: turnCtx.signal } : {}),
      });
      return {
        block: injected.promptBlock,
        told: (turnId) => {
          history.record({ ...injected.record, turnId });
          if (memHandle && injected.record.memoryIds.length > 0) {
            memHandle.usageTracker.onComposed(turnId, injected.record.memoryIds, Date.now(), turnCtx.sessionId);
          }
          for (const origin of injected.record.untrustedOrigins) {
            exposure.record(turnCtx.sessionId, 'mcp', origin);
            // Pass full recalled text so UntrustedContentLedger tracks 40KB truncation & `incomplete` accurately
            policy.taintLedger.recordRead(turnCtx.sessionId, 'mcp', origin, injected.promptBlock);
          }
        },
      };
    } catch {
      return undefined;
    }
  };

  const wireTurnExecutor = (): void => {
    /**
     * No program has the message yet, and it goes to another one: a program or folder was chosen before the one for this
     * reply had started, or the program that was running has ended.
     */
    class BegunAnew extends Error {}
    /** What a reply has before its program starts, and does not get a second time when another one starts in its place. */
    interface Prepared {
      recall?: string;
      checkpointOf?: string;
      notesOnFiles: number;
      /** Says what has ended with the program that ran before, until the reply says it. */
      endedWork?: string | undefined;
      /** Something of the answer is there. */
      hasAnswered?: boolean;
      /** The answer to this message that was begun in a pause. */
      readonly ahead?: BegunAhead | undefined;
      /** The model that was to answer in the call, and why it doesn't. */
      without?: { readonly session: SessionRecord; readonly why: string };
    }
    // Wire SessionEngine's TurnExecutor to the unified AgentDriver pipeline
    engine.setTurnExecutor((asked) => workForSession(asked.session.id, async () => {
      const ahead = await answersAhead.takeFor(asked);
      const prepared: Prepared = { notesOnFiles: 0, ahead };
      for (let ctx = asked; ;) {
        const inCall = prepared.without ? undefined : answersInCalls.forTurn(ctx);
        try {
          await answer(inCall ?? ctx, prepared);
          if (ahead) void answersAhead.end(ahead);
          answersInCalls.isAnswered(asked.userMessageId);
          return;
        } catch (err) {
          const session = err instanceof BegunAnew ? sink.getSession(ctx.session.id) : undefined;
          if (session) {
            ctx = { ...asked, session, options: session.options };
            continue;
          }
          const isOver = prepared.hasAnswered || ctx.signal.aborted || live.daemonStopped || sink.isClosed();
          if (isOver || !inCall || inCall.session.model === ctx.session.model) {
            if (ahead) void answersAhead.end(ahead);
            answersInCalls.isAnswered(asked.userMessageId);
            throw err;
          }
          // The model for calls can't answer right now, so that of the chat does.
          prepared.without = { session: inCall.session, why: err instanceof Error ? err.message : String(err) };
        }
      }
    }));
    answersAhead.turns = {
      begin: (turn, one) => answer(answersInCalls.withChosen(turn) ?? turn, { notesOnFiles: 0 }, one),
      hasHooks: () => live.hooksEngine?.hasRules('pre-turn', 'turn', 'pre:turn:start') === true || pluginHost.hasHooks('pre-turn', 'turn'),
      bookUsage: ({ session, model }, usage) => { bookUsage(daemon, session.id, 'native', model ?? 'native', usage); },
    };
    /** @param into only as far as its model is asked, and nothing of it is shown or stored */
    const answer = async (ctx: AnsweredTurn, prepared: Prepared, into?: BegunAhead): Promise<void> => {
      live.activeTurnCount += 1;
      activeTurnSignalsByTurnId.set(ctx.turnId, ctx.signal);
      activeTurnSignalsBySessionId.set(ctx.session.id, { turnId: ctx.turnId, signal: ctx.signal });
      const turnPowerReason = `Works on "${ctx.session.title}"`;
      activeTurnPowerReasons.set(ctx.turnId, turnPowerReason);
      if (live.powerManager) {
        void live.powerManager.setWorkSignal({
          signal: 'activeTurns',
          action: 'increment',
          id: ctx.turnId,
          reason: turnPowerReason,
        }).catch(() => {});
      }
      let resolvedDriverId: DriverId = ctx.session.driverId;
      let recordedModel: string | undefined = ctx.session.model;
      let callsToServers: CallsOfTurn | undefined;
      let latestUsage: DriverTurnUsage | undefined;
      let usageRecordId: string | undefined;
      /** The thinking level it is given at, once its program is asked. */
      let thinking: string | undefined;
      const callsMade = new CallsOfReply(daemon, ctx.session.id);
      let isWhole = false;
      const turnStartedAt = Date.now();
      /** None when the reply is about to start once more. */
      let turnSpanStatus: 'ok' | 'error' | undefined = into ? undefined : 'error';
      /** The program already does this turn and is sent nothing. */
      const isHeld = ctx.ownTurn?.isHeld === true;
      // Taken off again once a program has it, however far this turn gets.
      if (!isHeld && !into) undelivered.add(ctx.session.id, { id: ctx.userMessageId, text: ctx.prompt, attachments: ctx.attachments ?? [] });
      try {
        if (!into) await waitForSandbox({ sessionId: ctx.session.id, turnId: ctx.turnId, signal: ctx.signal });
        if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
          throw new Error(`Daemon stopped or turn aborted before start: ${ctx.session.id}`);
        }
        if (pausedFleetSessions.has(ctx.session.id)) {
          throw new Error(CHAT_IS_PAUSED);
        }
        const project = sink.getProject(ctx.session.projectId);
        const cwd = ctx.session.worktreePath ?? project?.path;
        if (!cwd) {
          throw new Error(`Cannot execute turn: session "${ctx.session.id}" references unregistered project "${ctx.session.projectId}"`);
        }
        if (!into) sayWhenFolderIsGone(daemon, ctx.session, cwd);
        recordedModel = sessionOrDefaultModel(sink, ctx.session);
        const virtualRouteCtx = {
          sessionId: ctx.session.id,
          prompt: ctx.prompt,
          cwd,
        };
        // It goes on with the model and settings it has. What the user has picked since is for the next message.
        const goesOn = ownTurns.programOf(ctx);
        const ownDriver = goesOn && daemon.drivers.get(goesOn.session.driverId);
        if (!goesOn && !isHeld && !into) await waitForServersAfterStart(ctx);
        const { driver, model: effectiveModel } = goesOn && ownDriver
          ? { driver: ownDriver, model: goesOn.model }
          : await resolveTurnDriver(daemon, {
              sessionDriverId: ctx.session.driverId,
              model: ctx.session.model,
              ...virtualRouteCtx,
            }, ctx.signal);
        // An outside program can't take a message back
        if (into && driver.id !== 'native') return;
        recordedModel = effectiveModel;
        resolvedDriverId = driver.id;
        if (!ctx.ownTurn) {
          for (const folder of [cwd, ...(daemon.execution?.getSessionWorkspaceContext(ctx.session.id)?.additionalWorkspaceRoots ?? [])]) {
            // Other programs are always in a sandbox where there is one.
            assertLeadsWhereAdded(folder, resolvePathThroughSymlinks(folder), driver.id === 'native' ? undefined : await hasOsContainment());
          }
        }
        const written = !goesOn && driver.id !== 'native' && driver.id === ctx.session.driverId ? ctx.options ?? [] : [];
        const lost = written.length > 0 ? modelChoices.lost(ctx.session, ctx.session.model, written) : [];
        /** What the user has set for the program's model, without what it no longer has. */
        const chosen = asDriverChoice(written.filter(({ id }) => !lost.some((value) => value.id === id)));
        // GoodVibes' own agent reads the transcript itself.
        if (driver.id === 'native') undelivered.clear(ctx.session.id);
        assertDriverAllowedByManagedPolicy(ctx.session.driverId);
        assertDriverAllowedByManagedPolicy(driver.id);
        // Pre-resolve any virtual models configured in `model.fallbackChain` or `routing.tierModels` for this turn
        let turnVirtualFallbackModels: string[] | undefined;
        let turnVirtualTierModels: Partial<Record<DecisionRouterTier, string>> | undefined;
        if (driver.id === 'native' && pluginHost.listVirtualModels().length > 0) {
          const rawFallbacks = sink.getSetting<unknown>('model.fallbackChain', []);
          if (Array.isArray(rawFallbacks) && rawFallbacks.length > 0) {
            const resolvedList: string[] = [];
            for (const entry of rawFallbacks) {
              if (typeof entry !== 'string' || !entry.trim()) continue;
              const routedFb = await pluginHost.routeVirtualModel(entry.trim(), virtualRouteCtx, ctx.signal).catch(() => null);
              resolvedList.push(routedFb ? routedFb.targetModel : entry.trim());
            }
            turnVirtualFallbackModels = resolvedList;
          }
          const rawTiers = sink.getSetting<unknown>('routing.tierModels', null);
          if (rawTiers && typeof rawTiers === 'object' && !Array.isArray(rawTiers)) {
            const rec = rawTiers as Record<string, unknown>;
            const nextTiers: Partial<Record<DecisionRouterTier, string>> = {};
            for (const tier of ['fast', 'standard', 'deep'] as const) {
              if (typeof rec[tier] === 'string' && rec[tier].trim()) {
                const routedTier = await pluginHost.routeVirtualModel(rec[tier].trim(), virtualRouteCtx, ctx.signal).catch(() => null);
                nextTiers[tier] = routedTier ? routedTier.targetModel : rec[tier].trim();
              }
            }
            if (Object.keys(nextTiers).length > 0) {
              turnVirtualTierModels = nextTiers;
            }
          }
        }

        // Automatic hidden-ref git checkpoint(s) anchored to this turn (atomic multi-repo group when >1 git repo attached)
        try {
          if (ctx.ownTurn) await ownTurns.checkpoint(ctx.session.id, ctx.turnId);
          else if (!into && prepared.checkpointOf !== cwd) {
            await daemon.execution?.createTurnCheckpoints({ sessionId: ctx.session.id, turnId: ctx.turnId, signal: ctx.signal });
          }
          prepared.checkpointOf = cwd;
        } catch {
          // The reply comes without one too. What can't be saved in Git stands in the chat already.
        }

        // Run turn recall BEFORE evaluating overrides or starting the driver session so
        // concurrent override narrowing is observed cleanly.
        if (prepared.recall === undefined) {
          const recalled = prepared.ahead?.recalled ?? (ctx.ownTurn ? undefined : await recallForTurn({
            sessionId: ctx.session.id,
            projectId: ctx.session.projectId,
            queryHint: ctx.prompt,
            signal: ctx.signal,
          }));
          if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted || !sink.getSession(ctx.session.id)) {
            throw new Error(`Daemon stopped, session deleted, or turn aborted during recall: ${ctx.session.id}`);
          }
          if (into) into.recalled = recalled;
          else recalled?.told(ctx.turnId);
          prepared.recall = recalled?.block ?? '';
        }
        const turnRecallBlock = prepared.recall;
        // Only then is another program in a sandbox, and it starts in one go.
        if (driver.id !== 'native' && policy.requiresOsContainment()) {
          const folders = daemon.execution?.getSessionWorkspaceContext(ctx.session.id);
          await askGitBeforehand({
            cwd,
            extraRwBinds: folders?.additionalWorkspaceRoots,
            extraRoBinds: folders?.readOnlyWorkspaceRoots,
            sessionFolder: sessionFolder(ctx.session.id, dataDir),
          }, ctx.signal);
        }
        if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted || !sink.getSession(ctx.session.id)) {
          throw new Error(`Daemon stopped, session deleted, or turn aborted before driver start: ${ctx.session.id}`);
        }
        const readLiveSessionSecurity = async () => {
          reclampSessionCeilingForLiveGlobal(sink, engine, policy, ctx.session.id);
          const ov = engine.getSessionOverrides(ctx.session.id);
          const effPermMode = policy.clampPermissionMode(
            ov?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const autonomyLevel = engine.effectiveAutonomyLevel(ctx.session.id);
          const nonOwner = ov?.turnInputParty?.party === 'other';
          const named = driver.id === 'acp' ? acpSelection(effectiveModel) : { model: effectiveModel };
          const acpAgentId = driver.id === 'acp' ? ov?.acpAgentId?.trim() || named.acpAgentId : undefined;
          const program = { driverId: driver.id, acpAgentId };
          // What the program has already done by itself is shown in any case.
          const refusal = isHeld ? undefined : programAccounts.refusal(program, ctx.session.projectId);
          if (refusal) throw new Error(refusal);
          const accountSettings = programAccounts.startNow(program)?.fingerprint;
          // A program that asks for the reply can say how much thinking it wants for it.
          const reasoning = daemon.askedReplies.get(ctx.userMessageId)?.wishes.effort
            ?? ctx.effort
            ?? ov?.reasoningEffort
            ?? chosen.reasoningEffort
            ?? sink.getSetting<string | undefined>(effortSettingKey(driver.id, acpAgentId), undefined)
            ?? sink.getSetting<string | undefined>('model.reasoningEffort', undefined);
          const window = driver.id === 'native' ? windowOf(effectiveModel) : undefined;
          const baseSystemPrompt = await buildSystemPromptForSession(cwd, driver.id, ctx.session.id, window);
          const systemPrompt = [baseSystemPrompt, ov?.systemPrompt]
            .filter((s): s is string => Boolean(s && s.trim()))
            .join('\n\n') || undefined;
          return { ov, effPermMode, autonomyLevel, nonOwner, reasoning, accountSettings, systemPrompt, acpAgentId, driverModel: named.model };
        };
        let liveSec = await readLiveSessionSecurity();
        let cached = activeDriverSessions.get(ctx.session.id);
        if (cached) idleDriverSessions.cancelRelease(cached);
        /** The message this turn goes on from. */
        const previousMessageId = into ? into.after : sink.aboutMessage(ctx.userMessageId)?.parentId;
        const canGoOn = (entry: ActiveDriverSessionEntry, sec: Awaited<ReturnType<typeof readLiveSessionSecurity>>): boolean => {
          if (entry.session.isAlive?.() === false) return false;
          // GoodVibes' own agent is opened from what is stored when that is not where its conversation ends.
          if (entry.session.driverId === 'native') return (entry.isNonOwner || !sec.nonOwner) && entry.seenThrough === previousMessageId;
          // A program is started read-only for a session a channel writes in.
          return entry.isNonOwner === sec.nonOwner;
        };
        /** What the user has picked in place of the program that runs. */
        const pickedInstead = (entry: ActiveDriverSessionEntry, sec: Awaited<ReturnType<typeof readLiveSessionSecurity>>): string | undefined => {
          if (entry.session.driverId !== driver.id) return programAsking(driver.id);
          return driver.id === 'acp' && entry.acpAgentId !== sec.acpAgentId ? 'another agent' : undefined;
        };
        /** What the user has changed that the program only takes over by starting again; it goes on with its conversation. */
        const changedForNewStart = (entry: ActiveDriverSessionEntry, sec: Awaited<ReturnType<typeof readLiveSessionSecurity>>): string | undefined => {
          const hasSameMode = driver.id === 'native'
            ? entry.permissionMode === sec.effPermMode
            : sameProgramMode(entry.autonomyLevel, sec.autonomyLevel);
          if (!hasSameMode) return 'autonomy level';
          if (entry.accountSettings !== sec.accountSettings) return 'setting of the account';
          if (driver.id !== 'native' && entry.mcpGeneration !== live.mcpConfigGeneration) return 'list of MCP servers';
          if (entry.cwd !== cwd) return 'folder';
          if (entry.model !== effectiveModel && (!sec.driverModel || !entry.session.setModel)) return 'model';
          if (entry.session.setOptions) return undefined;
          if (entry.reasoningEffort !== sec.reasoning && !entry.session.setReasoningEffort) return 'thinking level';
          return sameValues(entry.options, chosen.options) ? undefined : 'setting of the model';
        };
        const canReuseCached = async (
          entry: typeof cached,
          sec: Awaited<ReturnType<typeof readLiveSessionSecurity>>,
        ): Promise<boolean> => {
          if (!entry || !canGoOn(entry, sec)) return false;
          const picked = pickedInstead(entry, sec);
          const changed = picked ? undefined : changedForNewStart(entry, sec);
          const hasOldStart = entry.systemPrompt !== sec.systemPrompt || entry.hasOldFolders === true;
          if (!picked && !changed && !hasOldStart) return true;
          // Another program or a new start would end what this one still works on. A server is never done, so nothing waits for it.
          const work = entry.session.driverId === 'native' ? undefined : await idleDriverSessions.unfinishedWork(ctx.session.id, entry);
          if (work && (picked || changed)) {
            const program = programAsking(entry.session.driverId);
            const reason = picked
              ? `switching to ${picked} would end that.`
              : `the new ${changed} would end that, because ${program} has to start again for it.`;
            throw new Error(
              `${program} is working in the background${work.length > 0 ? ` (${nameProgramWork(work)})` : ''}, and ${reason} `
              + 'Wait until the work is done, or stop it. This message then goes along with your next one.',
            );
          }
          // Other instructions and additional folders wait for the next start.
          return !picked && work !== undefined;
        };
        /** A program does not start on an account that a sign-in is changing. */
        const signInOver = async (account: ProgramAccount): Promise<void> => {
          if (!harnessProviderService.isSigningIn(driver.id, account)) return;
          await showWait(
            { sessionId: ctx.session.id, turnId: ctx.turnId, signal: ctx.signal },
            'sign-in',
            `Waits until the sign-in to ${programAsking(driver.id)} is over`,
            harnessProviderService.accountReady(driver.id, account),
          );
        };
        let startRows = 0;
        /** Shows what the message waits for in the program when it takes longer than usual. It has all the time it needs. */
        const showStart = (started: Promise<unknown>, label = `Starting ${programAsking(driver.id)}`): void => {
          const row: ToolActivitySummary = {
            callId: `start-${ctx.turnId}-${++startRows}`,
            toolName: 'start_program',
            label,
            status: 'running',
            startedAt: Date.now(),
          };
          let isShown = false;
          const timer = setTimeout(() => {
            if (ctx.signal.aborted || live.daemonStopped) return;
            isShown = true;
            engine.showRow(ctx.session.id, ctx.turnId, row);
          }, SHOW_START_AFTER_MS);
          unrefTimer(timer);
          const end = (status: ToolActivitySummary['status']): void => {
            clearTimeout(timer);
            if (isShown && !live.daemonStopped) engine.showRow(ctx.session.id, ctx.turnId, { ...row, status, finishedAt: Date.now() });
          };
          orAborted(started, ctx.signal).then((hasStarted) => end(hasStarted === false ? 'error' : 'done'), () => end(ctx.signal.aborted ? 'cancelled' : 'error'));
        };
        /** The same for the text of a large Office file. */
        const readingFiles = <T>(files: Promise<T>): Promise<T> => {
          showStart(files, 'Reading the attached files');
          return files;
        };
        /** Stop also ends a program that does not answer to a change; the next message starts it as it is set then. */
        const changeRunning = async (entry: ActiveDriverSessionEntry, change: Promise<void> | void): Promise<void> => {
          let isOver = false;
          await doneOrAborted(Promise.resolve(change).finally(() => { isOver = true; }), ctx.signal);
          if (!isOver) void idleDriverSessions.close(ctx.session.id, entry);
        };
        /** One that was closed or has ended meanwhile is no reason to fail: another one starts, as everything is set now. */
        const isStillThere = (entry: ActiveDriverSessionEntry): boolean =>
          activeDriverSessions.get(ctx.session.id) === entry && entry.session.isAlive?.() !== false;
        const entryAtStart = cached;
        const wantsSuggestion = driver.id === 'native' ? undefined : nextMessages.wantedAfter(ctx);
        let reusedCached = goesOn !== undefined && cached === goesOn;
        if (isHeld && !reusedCached) throw new Error(`${programAsking(driver.id)} ended before the reply it had begun by itself could be shown.`);
        if (cached && !reusedCached && await canReuseCached(cached, liveSec)) {
          const candidate = cached;
          let awaitedUpdate = false;
          let updateFailedWhileEvicted = false;
          if (effectiveModel && effectiveModel !== candidate.model) {
            awaitedUpdate = true;
            const { reasoning } = liveSec;
            try {
              // An ACP agent is sent its own model name; `candidate.model` stays the full one.
              await changeRunning(
                candidate,
                candidate.session.setModel?.(liveSec.driverModel ?? effectiveModel, { reasoningEffort: reasoning, options: chosen.options }),
              );
              candidate.model = effectiveModel;
              if (candidate.session.setOptions) {
                candidate.reasoningEffort = reasoning;
                candidate.options = chosen.options;
              }
            } catch (err) {
              if (isStillThere(candidate)) throw err;
              updateFailedWhileEvicted = true;
            }
          }
          if (awaitedUpdate) {
            if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
              throw new Error(`Daemon stopped or turn aborted during driver update: ${ctx.session.id}`);
            }
            if (!sink.getSession(ctx.session.id)) {
              throw new Error(`Session deleted during driver update: ${ctx.session.id}`);
            }
            liveSec = await readLiveSessionSecurity();
          }
          const stillValidAfterModel =
            !updateFailedWhileEvicted
            && activeDriverSessions.get(ctx.session.id) === candidate
            && await canReuseCached(candidate, liveSec);
          if (stillValidAfterModel) {
            let awaitedReasoning = false;
            const { reasoning } = liveSec;
            const hasOldOptions = candidate.reasoningEffort !== reasoning || !sameValues(candidate.options, chosen.options);
            if (hasOldOptions && (candidate.session.setOptions || candidate.session.setReasoningEffort)) {
              awaitedReasoning = true;
              try {
                await changeRunning(candidate, candidate.session.setOptions
                  ? candidate.session.setOptions({ reasoningEffort: reasoning, options: chosen.options })
                  : candidate.session.setReasoningEffort?.(reasoning));
                candidate.reasoningEffort = reasoning;
                candidate.options = chosen.options;
              } catch (err) {
                if (isStillThere(candidate)) throw err;
                updateFailedWhileEvicted = true;
              }
            }
            if (awaitedReasoning) {
              if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
                throw new Error(`Daemon stopped or turn aborted during driver update: ${ctx.session.id}`);
              }
              if (!sink.getSession(ctx.session.id)) {
                throw new Error(`Session deleted during driver update: ${ctx.session.id}`);
              }
              liveSec = await readLiveSessionSecurity();
            }
            if (
              !updateFailedWhileEvicted
              && activeDriverSessions.get(ctx.session.id) === candidate
              && await canReuseCached(candidate, liveSec)
              && candidate.reasoningEffort === liveSec.reasoning
              && (!effectiveModel || candidate.model === effectiveModel)
            ) {
              reusedCached = true;
            }
          }
          if (!reusedCached) cached = activeDriverSessions.get(ctx.session.id);
        }
        if (!reusedCached) {
          if (cached) {
            const { driverId } = cached.session;
            const ended = driverId === 'native' ? [] : await idleDriverSessions.endsWith(ctx.session.id, cached);
            if (ended.length > 0) {
              const program = programAsking(driverId);
              const why = driverId === driver.id ? `${program} had to start again` : `${program} was closed`;
              prepared.endedWork = `${why}, and that ended what it had left running: ${nameProgramWork(ended)}.`;
            }
            // A replaced program's conversation is kept like that of one closed for being idle. Its end is waited for below,
            // with every other program of the session that is still ending.
            void idleDriverSessions.close(ctx.session.id, cached);
          }
          // A program left running through an MCP change starts again with the servers as they are now.
          if (entryAtStart && driver.id !== 'native' && entryAtStart.mcpGeneration !== live.mcpConfigGeneration) {
            daemon.execution?.mcpGateway.revokeBySession(ctx.session.id);
          }
          const storedMessages = sink.listMessages(ctx.session.id);
          // A message no program has got goes with the next prompt, so it is not also part of the history.
          const isOutstanding = (id: string): boolean => id === ctx.userMessageId || undelivered.has(ctx.session.id, id);
          const priorRecords = storedMessages
            .filter(
              (m) =>
                m.id !== ctx.assistantMessageId
                && !isOutstanding(m.id)
                && (
                  m.content.trim().length > 0
                  || isWrittenElsewhere(m, ctx.turnId)
                  || (m.tools !== undefined && m.tools.length > 0)
                  || (m.attachments !== undefined && m.attachments.length > 0)
                ),
            );
          const before: Pick<DriverSessionOptions, 'history' | 'historyTokens'> = driver.id === 'native'
            ? { history: await readingFiles(withFileTexts(dataDir, ctx.session.id, await storedConversation(sink, dataDir, ctx.session.id, ctx.turnId), windowOf(effectiveModel), ctx.signal)) }
            : await readingFiles(earlierMessages(dataDir, ctx.session.id, priorRecords.map((m) => asHistory(m, ctx.turnId)), modelChoices.historyTokens(ctx.session), ctx.signal));
          const MAX_STARTUP_SECURITY_RETRIES = 2;
          let startedSession: DriverSession | undefined;
          let startedPlace: string | undefined;
          let reopened: ReopenableConversation | undefined;
          let startedMcpGeneration = live.mcpConfigGeneration;
          for (let attempt = 0; attempt <= MAX_STARTUP_SECURITY_RETRIES; attempt += 1) {
            // An earlier process of this program that is still ending, closed or stopped while it was
            // starting, holds the conversation until it is gone. Another program's holds nothing of it.
            await doneOrAborted(idleDriverSessions.ended(ctx.session.id, driver.id, liveSec.acpAgentId), ctx.signal);
            const updated = programSetups.busy(driver.id);
            if (updated) await doneOrAborted(updated, ctx.signal);
            await signInOver(liveSec);
            if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
              throw new Error(`Daemon stopped or turn aborted before driver start: ${ctx.session.id}`);
            }
            if (pausedFleetSessions.has(ctx.session.id)) {
              throw new Error(CHAT_IS_PAUSED);
            }
            const attemptMcpGen = live.mcpConfigGeneration;
            const problem = await programAccounts.problem({ driverId: driver.id, acpAgentId: liveSec.acpAgentId });
            if (problem) throw new Error(problem);
            liveSec = await readLiveSessionSecurity();
            const {
              ov: attemptOv,
              effPermMode: attemptPermMode,
              autonomyLevel: attemptLevel,
              nonOwner: attemptNonOwner,
              reasoning: attemptReasoning,
              accountSettings: attemptAccountSettings,
              systemPrompt: attemptSystemPrompt,
              acpAgentId: attemptAcpAgentId,
              driverModel: attemptDriverModel,
            } = liveSec;
            const place = programAccounts.conversationPlace({ driverId: driver.id, acpAgentId: attemptAcpAgentId });
            if (driver.id === 'acp' && attemptAcpAgentId) {
              daemon.execution?.syncAcpRegistryFromSink();
            }
            const mcpServers =
              // Other programs keep the user's MCP servers at Off: their plan mode asks before using one.
              attemptNonOwner || (driver.id === 'native' && attemptPermMode === 'plan')
                ? []
                : daemon.collectDriverMcpSpecs(driver.id, ctx.session.id);
            const leftOutServers = programServers.leftOut(driver.id);
            const sessionWsCtx = daemon.execution?.getSessionWorkspaceContext(ctx.session.id);
            const effectiveTurnInputParty = attemptOv?.turnInputParty;
            // The conversation is no longer that of the transcript once a rewind or another branch has
            // taken away the last message the program has.
            const earlier = driver.id === 'native'
              ? undefined
              : idleDriverSessions.earlierConversation(ctx.session.id, driver.id, attemptAcpAgentId);
            const shared = earlier && sharedPart(earlier, storedMessages);
            const resume = shared
              ? resumeFor(earlier, { place, cwd, isNonOwner: attemptNonOwner })
              : undefined;
            reopened = resume && shared ? { ...earlier!, lastMessageId: shared.lastMessageId } : undefined;
            const startSessionPromise = driver.startSession({
              sessionId: ctx.session.id,
              cwd,
              isGoneOnWith: () => !ctx.session.agent && !isUnattended(ctx.session.id),
              onUsageOutsideTurn: (usage) => {
                const model = usage.model ?? activeDriverSessions.get(ctx.session.id)?.model ?? effectiveModel ?? driver.id;
                bookUsage(daemon, ctx.session.id, driver.id, model, usage);
              },
              ...(resume ? { resumeSessionId: resume.sessionId } : {}),
              ...(resume?.totalCostUsd !== undefined ? { resumeTotalCostUsd: resume.totalCostUsd } : {}),
              ...(resume?.turns ? { resumeTurns: resume.turns } : {}),
              ...(resume?.headId ? { resumeHeadId: resume.headId } : {}),
              ...(resume?.title ? { resumeTitle: resume.title } : {}),
              ...(resume?.mode ? { resumeMode: resume.mode } : {}),
              ...(resume?.hasModel ? { resumeHasModel: true } : {}),
              ...(resume?.attached ? { resumeAttached: resume.attached } : {}),
              ...(resume ? { resumeKnown: knownPosition(resume, storedMessages.find((m) => m.id === shared?.lastMessageId)) } : {}),
              ...(resume?.backgroundWork ? { resumeBackgroundWork: resume.backgroundWork } : {}),
              ...(resume?.stoppedOnFailure ? { resumeStoppedOnFailure: true } : {}),
              ...(resume?.openCalls ? { resumeOpenCalls: resume.openCalls } : {}),
              ...(driver.id === 'native'
                ? { spentUsd: usageHistory.spentIn(ctx.session.id) }
                : {
                    promptSuggestions: wantsSuggestion === true,
                    // A daemon that ends in the middle of this reply goes on with it in the same conversation.
                    onConversationNamed: () => { idleDriverSessions.rememberCurrent(ctx.session.id, driver.id); },
                    onBackgroundWork: () => {
                      idleDriverSessions.rememberCurrent(ctx.session.id, driver.id);
                      void programActivities.refresh(ctx.session.id);
                    },
                    onProgramGone: () => {
                      const seenThrough = idleDriverSessions.rememberCurrent(ctx.session.id, driver.id);
                      void programActivities.refresh(ctx.session.id);
                      if (seenThrough !== undefined && !live.daemonStopped) cutOffWork.continueBackgroundWork(ctx.session.id, seenThrough);
                    },
                    onLateResult: (result) => {
                      if (live.daemonStopped) return;
                      leftCalls.tell(ctx.session.id, programKey(driver.id, attemptAcpAgentId), [result], () => {
                        idleDriverSessions.rememberCurrent(ctx.session.id, driver.id);
                      });
                    },
                    onOwnTurn: (turn) => ownTurns.begin(ctx.session.id, driver.id, turn),
                    onShellCommand: ({ folder = '.', ran, ...command }) => {
                      const from = resolve(cwd, folder);
                      watchPushes({
                        ...command,
                        sessionId: ctx.session.id,
                        folder: from,
                        ran: ran?.map((one) => ({ ...one, folder: resolve(from, one.folder ?? '.') })),
                      });
                    },
                  }),
              ...(sessionWsCtx && sessionWsCtx.additionalWorkspaceRoots.length > 0
                ? { additionalWorkspaceRoots: sessionWsCtx.additionalWorkspaceRoots }
                : {}),
              ...(sessionWsCtx && sessionWsCtx.readOnlyWorkspaceRoots.length > 0
                ? { readOnlyWorkspaceRoots: sessionWsCtx.readOnlyWorkspaceRoots }
                : {}),
              ...(driver.id === 'native' ? {} : { attachmentsDir: attachmentFilesDir(dataDir, ctx.session.id) }),
              workingCopiesDir: workingCopiesDir(dataDir, ctx.session.id),
              ...(attemptAcpAgentId ? { acpAgentId: attemptAcpAgentId } : {}),
              model: attemptDriverModel,
              permissionMode: attemptPermMode,
              autonomyLevel: attemptLevel,
              ...(effectiveTurnInputParty ? { turnInputParty: effectiveTurnInputParty } : {}),
              ...(attemptReasoning ? { reasoningEffort: attemptReasoning } : {}),
              ...(chosen.options?.length ? { options: chosen.options } : {}),
              ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
              ...(mcpServers.length > 0 ? { mcpServers } : {}),
              ...(leftOutServers.length > 0 ? { leftOutServers } : {}),
              ...(before.history?.length ? before : {}),
              startSignal: ctx.signal,
            });
            if (driver.id !== 'native') showStart(startSessionPromise);
            const started = await new Promise<DriverSession>((resolveStart, rejectStart) => {
              let settled = false;
              const onAbort = (): void => {
                if (settled) return;
                settled = true;
                // The start goes on: the program it gives is stopped, and the next one waits for that.
                void idleDriverSessions.end(ctx.session.id, startSessionPromise, driver.id, attemptAcpAgentId);
                rejectStart(new Error(`Daemon stopped or turn aborted during driver startup: ${ctx.session.id}`));
              };
              if (ctx.signal.aborted) {
                onAbort();
                return;
              }
              ctx.signal.addEventListener('abort', onAbort, { once: true });
              startSessionPromise.then(
                (sess) => {
                  ctx.signal.removeEventListener('abort', onAbort);
                  if (settled) return;
                  settled = true;
                  resolveStart(sess);
                },
                (err) => {
                  ctx.signal.removeEventListener('abort', onAbort);
                  if (settled) return;
                  settled = true;
                  rejectStart(err);
                },
              );
            });
            let keepStarted = false;
            try {
              if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
                throw new Error(`Daemon stopped or turn aborted during driver startup: ${ctx.session.id}`);
              }
              if (pausedFleetSessions.has(ctx.session.id)) {
                throw new Error(CHAT_IS_PAUSED);
              }
              const liveSessAfterStart = sink.getSession(ctx.session.id);
              if (!liveSessAfterStart || liveSessAfterStart.status === 'closed') {
                throw new Error(`Session deleted or closed during driver startup: ${ctx.session.id}`);
              }
              // Another model chosen meanwhile is for the next message, and so is another program once an outside one has started.
              if (
                liveSessAfterStart.worktreePath !== ctx.session.worktreePath
                || (driver.id === 'native' && liveSessAfterStart.driverId !== ctx.session.driverId)
              ) {
                turnSpanStatus = undefined;
                throw new BegunAnew();
              }
              const latest = await readLiveSessionSecurity();
              const boundaryChanged =
                (driver.id === 'native' ? latest.effPermMode !== attemptPermMode : !sameProgramMode(latest.autonomyLevel, attemptLevel))
                || (!attemptNonOwner && latest.nonOwner)
                || latest.accountSettings !== attemptAccountSettings
                || latest.systemPrompt !== attemptSystemPrompt
                || latest.reasoning !== attemptReasoning
                || latest.acpAgentId !== attemptAcpAgentId
                // Servers that keep changing don't keep the message waiting: with the next one the program gets them as they are then.
                || (driver.id !== 'native' && live.mcpConfigGeneration !== attemptMcpGen && attempt < MAX_STARTUP_SECURITY_RETRIES)
                || harnessProviderService.isSigningIn(driver.id, latest);
              if (boundaryChanged) {
                if (attempt >= MAX_STARTUP_SECURITY_RETRIES) {
                  throw new Error('The settings of this chat kept changing while the reply was starting. Try again once they are as you want them.');
                }
                void idleDriverSessions.end(ctx.session.id, started, driver.id, attemptAcpAgentId);
                continue;
              }
              // The conversation is longer than what the transcript still shows of it.
              const goingBack = resume && shared?.rewindTo !== undefined
                ? Promise.resolve(started.rollback?.(1, shared.rewindTo))
                : undefined;
              if (goingBack) showStart(goingBack, `Taking messages back in ${programAsking(driver.id)}`);
              if (goingBack && !(await orAborted(goingBack, ctx.signal))) {
                idleDriverSessions.forget(ctx.session.id, driver.id, attemptAcpAgentId);
                void idleDriverSessions.end(ctx.session.id, started, driver.id, attemptAcpAgentId);
                // Once more, for a new conversation from the transcript.
                attempt -= 1;
                continue;
              }
              // This conversation takes the place of the earlier one, which is where one would have asked.
              if (earlier && !resume) leftCalls.lost(ctx.session.id, programKey(driver.id, attemptAcpAgentId), earlier);
              keepStarted = true;
              startedSession = started;
              startedPlace = place;
              startedMcpGeneration = attemptMcpGen;
              liveSec = {
                ov: attemptOv,
                effPermMode: attemptPermMode,
                autonomyLevel: attemptLevel,
                nonOwner: attemptNonOwner,
                reasoning: attemptReasoning,
                accountSettings: attemptAccountSettings,
                systemPrompt: attemptSystemPrompt,
                acpAgentId: attemptAcpAgentId,
                driverModel: attemptDriverModel,
              };
            } catch (err) {
              if (!keepStarted) void idleDriverSessions.end(ctx.session.id, started, driver.id, attemptAcpAgentId);
              throw err;
            }
            break;
          }
          if (!startedSession) {
            throw new Error(`Failed to start driver session for ${ctx.session.id}`);
          }
          cached = {
            session: startedSession,
            model: effectiveModel,
            accountSettings: liveSec.accountSettings,
            place: startedPlace,
            cwd,
            reasoningEffort: liveSec.reasoning,
            options: chosen.options,
            systemPrompt: liveSec.systemPrompt,
            permissionMode: liveSec.effPermMode,
            autonomyLevel: liveSec.autonomyLevel,
            isNonOwner: liveSec.nonOwner,
            mcpGeneration: startedMcpGeneration,
            ...(driver.id === 'acp' ? { acpAgentId: liveSec.acpAgentId } : {}),
            seenThrough: driver.id === 'native' ? previousMessageId : reopened?.lastMessageId,
            // The history a new conversation begins with doesn't have what the assistant wrote by itself while the program started.
            untold: reopened || driver.id === 'native' ? reopened?.untold
              : sink.newestMessages(ctx.session.id, ({ id }) => id === ctx.userMessageId)
                .flatMap(({ id, unasked }) => (unasked && !storedMessages.some((m) => m.id === id) ? [id] : [])),
            begunWith: reopened ? reopened.begunWith : storedMessages.flatMap(({ id, isSummary }) => (isSummary ? [id] : [])),
            isWorkStopped: reopened?.isWorkStopped,
            instructionsHash: (startedSession.hasInstructions ? undefined : reopened?.instructionsHash)
              ?? instructionsHash(liveSec.systemPrompt),
          };
          activeDriverSessions.set(ctx.session.id, cached);
          // What the user left out of the conversation, or gave the model in other words, holds for this session too.
          // One that names its message by position counts the messages on screen, and can be about one still to come.
          const nativeSess = startedSession as NativeDriverSession;
          for (const edit of (nativeSess.addContextEdit && pendingContextEdits.get(ctx.session.id)) || []) {
            if (edit.targetMessageId !== undefined || edit.targetIndex === undefined) {
              nativeSess.addContextEdit?.(edit);
              continue;
            }
            const counted = priorRecords.filter(isInConversation);
            const target = counted[edit.targetIndex];
            const given = nativeSess.getHistoryMessageIds?.().filter((m) => m.role !== 'system').length ?? 0;
            nativeSess.addContextEdit?.(target
              ? { ...edit, targetMessageId: target.id, targetIndex: undefined }
              : { ...edit, targetIndex: given + edit.targetIndex - counted.length });
          }
          // Commit Turn-1 skills baseline ONLY once the system prompt is actually delivered to driver.startSession
          if (live.skillsRegistry && live.optInRuntimes.skills && !liveSec.nonOwner && !skillsTurnOneRendered.has(ctx.session.id)) {
            const activeSkills = live.skillsRegistry.list({ onlyEnabled: true, project: skillProject(ctx.session.id) });
            const tracker = new live.optInRuntimes.skills.SkillsIndexDeltaTracker();
            const snap = tracker.snapshot(activeSkills);
            skillsDeltaTrackers.set(ctx.session.id, tracker);
            skillsTurnOneIndex.set(ctx.session.id, snap.renderedIndex);
            skillsTurnOneRendered.add(ctx.session.id);
          }
        }
        if (live.daemonStopped || sink.isClosed() || ctx.signal.aborted) {
          throw new Error(`Daemon stopped or turn aborted before sendTurn: ${ctx.session.id}`);
        }
        const dSession = cached!.session;

        const activeFleetNodeId = delegatedChildSessions.has(ctx.session.id)
          ? agentRowId(ctx.session.id)
          : driver.id !== 'native' ? `session:${ctx.session.id}` : undefined;

        const isTurnOpen = (): boolean => {
          if (sink.isClosed()) return false;
          const current = sink.getSession(ctx.session.id);
          return Boolean(current && current.status !== 'closed' && current.activeTurnId === ctx.turnId);
        };
        const isCurrentTurnActive = (): boolean => !live.daemonStopped && isTurnOpen();

        /** What the program said of the cost after it had said the tokens. */
        let lateCost: Cost | undefined;
        const usageForReply = (u: DriverTurnUsage): TurnUsage => ({
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
          ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
          ...addCosts(u),
          model: u.model ?? recordedModel ?? driver.id,
        });
        const emitUsageIfChanged = (said: DriverTurnUsage): void => {
          // What a reply has used that the end of the service cuts off counts too.
          if (!isTurnOpen()) return;
          const hasSameTokens = latestUsage !== undefined
            && latestUsage.inputTokens === said.inputTokens
            && latestUsage.outputTokens === said.outputTokens
            && latestUsage.cacheReadTokens === said.cacheReadTokens
            && latestUsage.cacheWriteTokens === said.cacheWriteTokens
            && latestUsage.thinkingTokens === said.thinkingTokens;
          const { costUsd: _saidUsd, costIs: _saidKind, withoutCost: _saidLater, ...tokens } = said;
          const u: DriverTurnUsage = { ...tokens, ...(hasSameTokens && lateCost ? lateCost : usageHistory.costOf(said)) };
          const isCounted = hasSameTokens && latestUsage?.costUsd === u.costUsd && latestUsage?.costIs === u.costIs;
          if (isCounted && latestUsage?.model === u.model) return;
          const prevUsage = latestUsage;
          latestUsage = u;
          engine.emitUsage(ctx.session.id, ctx.turnId, usageForReply(u));
          if (activeFleetNodeId && !isCounted) {
            const deltaInput = Math.max(0, u.inputTokens - (prevUsage?.inputTokens ?? 0));
            const deltaOutput = Math.max(0, u.outputTokens - (prevUsage?.outputTokens ?? 0));
            const deltaCacheRead = Math.max(0, (u.cacheReadTokens ?? 0) - (prevUsage?.cacheReadTokens ?? 0));
            const deltaCost = u.costUsd !== undefined
              ? Math.max(prevUsage?.costIs ? -Infinity : 0, u.costUsd - (prevUsage?.costUsd ?? 0))
              : undefined;
            fleet.recordUsage(activeFleetNodeId, {
              inputTokens: deltaInput,
              outputTokens: deltaOutput,
              cacheReadTokens: deltaCacheRead,
              llmCallCount: 1,
              ...(deltaCost !== undefined ? { costUsd: deltaCost, costSource: 'provider' } : {}),
            });
          }
        };

        try {
          const isTurnAutonomous = isUnattended(ctx.session.id);
          const evaluateTurnApproval = async (
            req: Parameters<NonNullable<Parameters<DriverSession['sendTurn']>[1]['onApprovalDetailed']>>[0],
            reqSignal?: AbortSignal,
          ) => {
            // An external program decides what needs asking: its request goes to the user as it is
            // and the answer goes back. Turns started from a channel go through the gate below.
            const asksOwner = driver.id !== 'native' && engine.getSessionOverrides(ctx.session.id)?.turnInputParty?.party !== 'other';
            // Some programs go on working after their reply. Such a request needs the session, not the turn.
            const outlivesTurn = asksOwner && req.outlivesTurn === true;
            const stillAsked = (): boolean => {
              if (!outlivesTurn) return isCurrentTurnActive();
              const current = sink.getSession(ctx.session.id);
              return Boolean(current && current.status !== 'closed');
            };
            const signals = [outlivesTurn ? undefined : ctx.signal, req.signal, reqSignal]
              .filter((s): s is AbortSignal => Boolean(s));
            const uniqueSignals = [...new Set(signals)];
            const effectiveSignal = uniqueSignals.length <= 1 ? uniqueSignals[0] : AbortSignal.any(uniqueSignals);
            // Claude Code and OpenCode take a reason along with the refusal, and the others a yes or a no alone.
            const takesWhy = driver.id === 'native' || driver.id === 'claude-code' || driver.id === 'opencode' ? 'with-answer' as const : 'as-message' as const;
            const whyNot = await live.assistant?.beforeStep(ctx.session.id)?.then(() => undefined, (err: unknown) => (err instanceof Error ? err.message : String(err)));
            if (whyNot !== undefined) return { approved: false, scope: 'once' as const, reason: whyNot };
            // The model needn't be told of a step that isn't taken any more, and be asked for the next one.
            await engine.untilLeftReplyIsOver(ctx.turnId);
            if (live.daemonStopped || sink.isClosed() || effectiveSignal?.aborted || !stillAsked()) {
              return { approved: false, scope: 'once' as const };
            }
            if (asksOwner) {
              if (isForOwnTool(daemon, ctx.session.id, req)) return { approved: true, scope: 'once' as const };
              const command = req.command ?? extractHarnessApprovalTargets(req).primaryCommand;
              const detail = req.detail ?? command;
              const detailKind = req.detailKind ?? (req.detail === undefined && command !== undefined ? 'command' as const : undefined);
              const answer = await engine.askOwner({
                sessionId: ctx.session.id,
                turnId: ctx.turnId,
                callId: req.callId,
                toolName: req.toolName,
                riskClass: req.riskClass,
                summary: req.summary,
                detail,
                detailKind,
                change: req.change,
                folder: req.folder,
                reason: req.reason,
                ...(req.questions ? {} : { takesWhy }),
                askedBy: req.askedBy ?? programAsking(driver.id),
                scopes: req.scopes ?? ['once'],
                questions: req.questions,
                outlivesTurn,
                signal: effectiveSignal,
              });
              if (live.daemonStopped || sink.isClosed() || effectiveSignal?.aborted || !stillAsked()) {
                return { approved: false, scope: 'once' as const };
              }
              return {
                approved: answer.allowed,
                scope: answer.scope,
                ...(answer.reason ? { reason: answer.reason } : {}),
                ...(answer.deniedWhy ? { deniedByUser: true as const, deniedWhy: answer.deniedWhy } : {}),
                ...(answer.answers !== undefined ? { answers: answer.answers } : {}),
              };
            }
            const extractedTargets = extractHarnessApprovalTargets({ ...req, isOwnAgent: driver.id === 'native' });
            const hasCommands =
              Boolean(req.command?.trim())
              || extractedTargets.commands.length > 0
              || hasRawInputCommandPayload(req.rawInput);
            const effectiveRiskClass = resolveEffectiveHarnessRiskClass(
              req.riskClass,
              hasCommands,
              hasHarnessWritePayload(req.rawInput),
              { kind: req.kind, acpKind: req.acpKind },
            );
            const mergedTargetPaths = [
              ...new Set([
                ...(req.targetPaths ?? []),
                ...extractedTargets.targetPaths,
              ]),
            ];
            const effectiveCommand = req.command ?? extractedTargets.primaryCommand;
            const effectiveRawInput = extractedTargets.normalizedRawInput ?? req.rawInput;
            const unverifiable =
              req.unverifiableReason
              ?? extractedTargets.unverifiableReason
              ?? detectUnverifiableCommand({
                ...req,
                riskClass: effectiveRiskClass,
              });
            const turnGateParty = engine.getSessionOverrides(ctx.session.id)?.turnInputParty;
            const decision = await engine.gateToolAction({
              sessionId: ctx.session.id,
              turnId: ctx.turnId,
              callId: req.callId,
              toolName: req.toolName,
              riskClass: effectiveRiskClass,
              summary: req.summary,
              workspaceRoot: cwd,
              command: effectiveCommand,
              targetPaths: mergedTargetPaths.length > 0 ? mergedTargetPaths : req.targetPaths,
              placesThere: req.placesThere,
              temporaryFolders: req.temporaryFolders,
              lookAhead: req.lookAhead,
              rawInput: effectiveRawInput,
              describe: req.describe && (async (rawInput) => {
                const described = await req.describe?.(rawInput);
                if (!described) return undefined;
                const { command, targetPaths = [] } = described;
                const found = extractHarnessApprovalTargets({ ...req, command, rawInput, isOwnAgent: driver.id === 'native' });
                return { ...described, command: command ?? found.primaryCommand, targetPaths: [...new Set([...targetPaths, ...found.targetPaths])] };
              }),
              ownsItsInput: req.ownsItsInput,
              takesNoChange: driver.id === 'native' || req.takesChange ? undefined : PROGRAM_NAMES[driver.id],
              rawCommandUnverifiable: unverifiable,
              ...(turnGateParty ? { turnInputParty: turnGateParty } : {}),
              goodvibesHomes: [dataDir],
              sandboxed: await hasOsContainment() && !(driver.id === 'native' && isSandboxOff()),
              canIsolateNetwork: driver.id === 'native' && await hasOsContainment() && hasNetworkIsolationBackend(),
              autonomous: isTurnAutonomous,
              signal: effectiveSignal,
              takesWhy,
            });
            if (live.daemonStopped || sink.isClosed() || effectiveSignal?.aborted || !isCurrentTurnActive()) {
              return { approved: false, scope: 'once' as const };
            }
            return {
              approved: decision.allowed,
              // Never forward widened `'session' | 'workspace' | 'always'` scopes into external CLI
              // harnesses: GoodVibes PolicyGate retains persistent allow memory after hard rails,
              // while external CLIs must stay one-shot so they always call back on subsequent actions.
              scope: driver.id === 'native' ? decision.scope : ('once' as const),
              ...(decision.reason ? { reason: decision.reason } : {}),
              ...(decision.deniedByUser ? { deniedByUser: true as const, deniedWhy: decision.deniedWhy } : {}),
              ...(decision.cannotWork ? { cannotWork: true as const } : {}),
              ...(decision.confirmedByUser ? { confirmedByUser: true as const } : {}),
              ...(decision.updatedInput ? { updatedInput: decision.updatedInput } : {}),
              ...(decision.additionalContext ? { additionalContext: decision.additionalContext } : {}),
              ...(decision.allowNetworkOnce === true && decision.isolateNetwork === false
                ? { isolateNetwork: false }
                : decision.isolateNetwork === true
                  ? { isolateNetwork: true }
                  : {}),
            };
          };
          let skillsDeltaBlock = '';
          /** The change of the skills that goes with this message, for when it has got there and for when it has not after all. */
          let skillsChange: { readonly told: () => void; readonly notTold: () => void } | undefined;
          let triggeredSkillsBlock = '';
          if (live.skillsRegistry && !liveSec.nonOwner && !ctx.ownTurn) {
            const tracker = skillsDeltaTrackers.get(ctx.session.id);
            const project = skillProject(ctx.session.id);
            if (tracker && skillsTurnOneRendered.has(ctx.session.id)) {
              const skills = live.skillsRegistry.list({ onlyEnabled: true, project });
              skillsDeltaBlock = tracker.diff(skills, { advance: false }).renderedDelta;
              if (skillsDeltaBlock) skillsChange = { told: () => { tracker.diff(skills); }, notTold: () => { tracker.takeBack(); } };
            }
            triggeredSkillsBlock = await live.skillsRegistry.textForMessage(ctx.prompt, project);
          }
          const promptBlocks: string[] = [];
          if (turnRecallBlock) promptBlocks.push(`${RECALL_HEADING}\n${turnRecallBlock}`);
          if (skillsDeltaBlock) promptBlocks.push(skillsDeltaBlock);
          if (triggeredSkillsBlock) promptBlocks.push(triggeredSkillsBlock);
          const fromPages = isHeld ? new Map<string, string>() : daemon.pageContexts.waiting(ctx.session.id);
          promptBlocks.push(...fromPages.values());
          const ofCall = isHeld ? undefined : answersInCalls.noteFor(ctx, into !== undefined);
          if (ofCall) promptBlocks.push(ofCall);
          if (!isHeld) await programAdditions.beforeMessage(ctx.session.id, cached!, ctx.signal);
          const program = cached!;
          // Messages of turns that were stopped or failed first go to the program with this one, those that
          // a rewind has not taken out of the conversation.
          const isStored = (id: string | undefined): id is string => id !== undefined && sink.aboutMessage(id)?.sessionId === ctx.session.id;
          const waiting = isHeld ? [] : undelivered.list(ctx.session.id).filter((m) => isStored(m.id));
          const untold = new Set(program.untold);
          const sought = new Set([...waiting.map((m) => m.id), program.seenThrough, ...untold].filter(isStored));
          const recent = sink.newestMessages(ctx.session.id, ({ id }) => {
            sought.delete(id);
            return sought.size === 0;
          });
          const handed = waiting.filter((m) => !sought.has(m.id));
          const missed = handed.filter((m) => m.id !== ctx.userMessageId);
          let attachments: readonly AttachmentRecord[] = ctx.attachments ?? [];
          let userRequest = ctx.prompt;
          const currentInstructions = instructionsHash(program.systemPrompt);
          // What was said without the program, with another one or before a restart.
          const seen = recent.findIndex((m) => m.id === program.seenThrough);
          /** Something can stand between the parts of its own reply. It knows all of them. */
          const isOfItsReply = (m: MessageRecord): boolean =>
            m.role === 'assistant' && !m.unasked && m.turnId !== undefined && m.turnId === recent[seen]?.turnId;
          const unseen = recent.filter((m, i) =>
            (untold.has(m.id) || (seen >= 0 && i > seen))
            && m.id !== ctx.assistantMessageId && m.id !== ctx.userMessageId && (m.content.trim() || m.attachments?.length || isWrittenElsewhere(m, ctx.turnId))
            && !isOfItsReply(m) && !handed.some((h) => h.id === m.id));
          const hasMissedMessage = unseen.some((m) => m.unasked || (m.role === 'user' && !m.ownTurn));
          if (driver.id !== 'native' && !isHeld) {
            const catchUp = formatHandoffPrefix({
              // Also instructions that have changed since its conversation began.
              ...(program.instructionsHash === currentInstructions ? {} : { systemPrompt: liveSec.systemPrompt }),
              ...(hasMissedMessage
                ? await readingFiles(earlierMessages(
                  dataDir,
                  ctx.session.id,
                  unseen.map((m) => (untold.has(m.id) && !m.unasked ? { ...m, content: `${MAY_BE_READ}\n\n${m.content}` } : asHistory(m, ctx.turnId))),
                  modelChoices.historyTokens(ctx.session),
                  ctx.signal,
                ))
                : {}),
            }).trimEnd();
            if (catchUp) promptBlocks.unshift(catchUp);
            const [current, earlier] = await readingFiles(Promise.all([
              withAttachedFiles(dataDir, ctx.session.id, ctx.prompt, attachments, ctx.signal),
              Promise.all(missed.map((m) => withAttachedFiles(dataDir, ctx.session.id, m.text, m.attachments, ctx.signal))),
            ]));
            userRequest = current.text;
            attachments = [...earlier.flatMap((m) => m.files), ...current.files];
            if (earlier.length > 0) {
              promptBlocks.push(`${UNDELIVERED_HEADING}\n${earlier.map((m) => m.text).join('\n\n')}`);
            }
          } else if (driver.id === 'native') {
            const message = await readingFiles(withAttachedTexts(dataDir, ctx.session.id, { content: ctx.prompt, attachments }, windowOf(effectiveModel), ctx.signal));
            userRequest = message.content;
            attachments = message.attachments;
          }
          // One of the program's own commands goes alone; what it has missed goes with the message after it.
          const typed = driver.id === 'native' ? undefined : programCommand(ctx.prompt);
          const isOwnCommand = typed !== undefined && (program.session.commands?.()?.some(({ name }) => name === typed.name) ?? true);
          const isHeldBack = isOwnCommand && promptBlocks.length > 0;
          const delivered = isHeldBack ? handed.filter((m) => m.id === ctx.userMessageId) : handed;
          const turnPrompt = withNotes(isOwnCommand ? [] : promptBlocks, userRequest);
          const lastModel = sink.lastMessage(ctx.session.id, (m) => m.role === 'assistant' && m.model !== undefined && m.id !== ctx.assistantMessageId)?.model;
          if (into) {
            into.model = effectiveModel;
            into.answer = await (dSession as NativeDriverSession).answerAhead?.(turnPrompt, { attachments, userText: ctx.prompt, lastModel });
            return;
          }
          thinking = liveSec.reasoning ?? '';
          const pendingToolResultHooks = new Set<Promise<unknown>>();
          // A driver can report a call again once it knows more of it.
          const countedCalls = new Set<string>();
          let seenBefore = program.seenThrough;
          const instructionsBefore = program.instructionsHash;
          let isPromptSent = false;
          /** The newest of this turn that the program knows. */
          let newestKnown = ctx.assistantMessageId;
          const onPromptSent = (): void => {
            // Said once more after the reply, when the program may have had a further message already.
            if (isPromptSent) return;
            isPromptSent = true;
            if (isHeld) {
              // It was sent nothing, so what it had not been told by then still goes with the next message.
              if (!hasMissedMessage) program.seenThrough = newestKnown;
            } else if (!isHeldBack || program.seenThrough === undefined) {
              program.seenThrough = newestKnown;
              program.instructionsHash = currentInstructions;
            }
            if (!isHeldBack) {
              daemon.pageContexts.told(ctx.session.id, fromPages);
              skillsChange?.told();
              if (!isHeld) program.untold = program.untold?.filter((id) => !untold.has(id) && !unseen.some((m) => m.id === id));
            }
            program.turnMessageId = ctx.userMessageId;
            program.isWorkStopped = false;
            noteMessage(ctx.session.id);
            undelivered.delivered(ctx.session.id, delivered);
            idleDriverSessions.remember(ctx.session.id, program);
          };
          /** The message the reply is written in now. It goes on in another one below what it has taken in. */
          let replyId = ctx.assistantMessageId;
          /** What is written there. */
          let written = '';
          let hasWritten = false;
          /** An outside program can say that it has read a message before that is in the chat. Then this was the newest one. */
          let isBelow: string | undefined;
          const goOnBelow = (failure?: { readonly error: unknown }): string | undefined => {
            if (!isCurrentTurnActive()) return undefined;
            const below = (failure ? engine.goOnAfterFailure(ctx.session.id, ctx.turnId, failure.error) : engine.goOnBelow(ctx.session.id, ctx.turnId))?.id;
            isBelow = below === undefined && driver.id !== 'native' ? sink.newestMessageId(ctx.session.id) : undefined;
            if (below === undefined) return undefined;
            replyId = newestKnown = below;
            written = '';
            if (isPromptSent && program.seenThrough !== seenBefore) program.seenThrough = below;
            return below;
          };
          /** The reply says or does something, so it now goes on below what it has read. */
          const goesOn = (): void => {
            hasBegun();
            endRetry('done');
            if (isBelow !== undefined && isBelow !== sink.newestMessageId(ctx.session.id)) goOnBelow();
          };
          let isConversationKept = false;
          /** Keeps what the model was given, so that the session can be opened with it again. */
          const onConversation: NativeDriverTurnCallbacks['onConversation'] = (messages, shortened) => {
            if (sink.isClosed() || !sink.aboutMessage(ctx.userMessageId)) return;
            const summary = shortened?.summary;
            sink.db.transaction(() => {
              keepConversation(sink, dataDir, { sessionId: ctx.session.id, turnId: ctx.turnId }, messages, {
                startsTurn: !isConversationKept,
                summaryId: shortened && (summary?.snapshotId ?? ''),
              });
              if (summary) addSummary(sink, summary);
            })();
            isConversationKept = true;
            skillsChange?.told();
            // One that came right before the end of the reply stands below it, and the model has it with the next message.
            const last = messages.findLast(({ takenIn }) => takenIn !== undefined);
            if (last?.id !== undefined && last.id === sink.newestMessageId(ctx.session.id)) newestKnown = last.id;
            program.seenThrough = newestKnown;
          };
          /** The row that says the program tries a failed request again; it ends when the program goes on. */
          let retryRow: ToolActivitySummary | undefined;
          let retryRows = 0;
          /** The row that says the program shortens its conversation. */
          let compactionRow: ToolActivitySummary | undefined;
          let compactionRows = 0;
          const endRetry = (status: 'done' | 'error'): void => {
            if (!retryRow) return;
            if (isCurrentTurnActive()) {
              engine.emitToolCall(ctx.session.id, ctx.turnId, { ...retryRow, status, finishedAt: Date.now() });
            }
            retryRow = undefined;
          };
          const sayNote = (callId: string, note: string): void => {
            const at = Date.now();
            turnCallbacks.onToolCall({ callId, toolName: 'sandbox_warning', status: 'done', label: note, detail: note, startedAt: at, finishedAt: at });
            void turnCallbacks.onToolResult(callId, 'done', note);
          };
          /** The message goes without what the program does not take, and the conversation says so once. */
          const leaveOut = (refused: readonly OptionValue[], why: 'does not have' | 'did not take'): void => {
            if (live.daemonStopped || sink.isClosed()) return;
            const note = modelChoices.leaveOut(ctx.session.id, ctx.session.model, refused, why);
            if (note) sayNote(`options-refused-${ctx.turnId}-${refused.map(({ id }) => id).join('-')}`, note);
          };
          const hasBegun = (): void => {
            if (prepared.hasAnswered) return;
            prepared.hasAnswered = true;
            if (prepared.without) answersInCalls.tellInstead(ctx, prepared.without.session, prepared.without.why);
          };
          const ofTurn = { sessionId: ctx.session.id, turnId: ctx.turnId };
          const pages = new PagesOfTurn(daemon.mcpClients, sink, ofTurn);
          /** What the calls of a program do with GoodVibes' own tools. */
          const labels = new Map<string, string>();
          // GoodVibes' own agent says itself what its calls brought.
          if (driver.id !== 'native') callsToServers = daemon.execution?.mcpGateway.beginReply(ctx.session.id, ctx.turnId);
          const turnCallbacks: NativeDriverTurnCallbacks = {
            ...(attachments.length > 0 ? { attachments } : {}),
            onNote: (note) => sayNote(`files-${ctx.turnId}-${++prepared.notesOnFiles}`, note),
            userMessageId: ctx.userMessageId,
            assistantMessageId: ctx.assistantMessageId,
            ...(driver.id === 'native' ? {
              asked: daemon.askedReplies.get(ctx.userMessageId),
              userText: sink.getMessage(ctx.userMessageId)?.content ?? ctx.prompt,
              lastModel,
              ahead: prepared.ahead?.answer,
            } : {}),
            title: conversationTitle(sink.getSession(ctx.session.id)?.title ?? ctx.session.title, () => sink.listMessages(ctx.session.id)),
            ...(ctx.continuation?.continuesReply ? { continuesCutOff: true } : {}),
            onPromptSent,
            onTyped: (message) => {
              const id = live.daemonStopped ? undefined : ownTurns.addTyped(ctx.session.id, ctx.turnId, driver.id, message);
              if (id === undefined) return;
              newestKnown = id;
              if (isPromptSent && program.seenThrough !== seenBefore) program.seenThrough = id;
              goOnBelow();
            },
            onTakenIn: (messageIds?: readonly string[]) => {
              if (driver.id !== 'native') daemon.intoReplies.hasRead(ofTurn, program, messageIds);
              return goOnBelow();
            },
            onUnanswered: (error) => {
              endRetry('error');
              return goOnBelow({ error });
            },
            onSpoken: () => {
              if (isCurrentTurnActive()) daemon.channelReplies.hasSpoken(ctx.session.id, ctx.turnId);
            },
            ...(driver.id === 'native' ? { onConversation } : {}),
            onPromptRefused: () => {
              if (isPromptSent && !isHeldBack) skillsChange?.notTold();
              isPromptSent = false;
              if (program.seenThrough === newestKnown) program.seenThrough = seenBefore;
              program.untold = [...new Set([...untold, ...program.untold ?? []])];
              program.instructionsHash = instructionsBefore;
              for (const message of handed) undelivered.add(ctx.session.id, message);
              if (!isHeldBack) daemon.pageContexts.notTold(ctx.session.id, fromPages);
            },
            onStartedAnew: () => {
              // A new conversation holds nothing until the program has its first message.
              isPromptSent = false;
              program.seenThrough = seenBefore = undefined;
              sayNote(
                `sandbox-warning-reopen-${ctx.turnId}`,
                `The earlier conversation with ${programAsking(driver.id)} could not be reopened. A new one was started with the history.`,
              );
            },
            onStarting: showStart,
            onOptionsRefused: (refused) => leaveOut(refused, 'did not take'),
            onRetry: ({ attempt, maxAttempts, delayMs, reason }) => {
              if (!isCurrentTurnActive()) return;
              const wait = delayMs !== undefined && delayMs >= 1_000 ? ` in ${Math.round(delayMs / 1_000)} s` : '';
              const count = attempt === undefined ? '' : ` (${attempt}${maxAttempts === undefined ? '' : ` of ${maxAttempts}`})`;
              const cause = firstChars(reason.replace(/\s+/g, ' ').trim(), 300);
              retryRow = {
                callId: retryRow?.callId ?? `retry-${ctx.turnId}-${++retryRows}`,
                toolName: 'retry',
                label: `${programAsking(driver.id)} tries again${wait}${count}: ${cause}`,
                status: 'running',
                startedAt: retryRow?.startedAt ?? Date.now(),
              };
              engine.emitToolCall(ctx.session.id, ctx.turnId, retryRow);
            },
            onWaiting: (what) => {
              if (!isCurrentTurnActive()) return;
              endRetry('done');
              if (what === undefined) return;
              retryRow = { callId: `waiting-${ctx.turnId}-${++retryRows}`, toolName: 'waiting', label: what, status: 'running', startedAt: Date.now() };
              engine.emitToolCall(ctx.session.id, ctx.turnId, retryRow);
            },
            onModelSwitched: (model) => {
              if (live.daemonStopped || sink.isClosed()) return;
              const session = sink.getSession(ctx.session.id);
              // What the user picked meanwhile counts.
              if (!session || session.status === 'closed' || session.driverId !== driver.id || session.model !== ctx.session.model) return;
              const { options, notice } = modelChoices.move(session, { ...modelChoices.programOf(session), model });
              engine.updateSession(ctx.session.id, { model, options });
              if (notice) sayNote(`options-moved-${ctx.turnId}`, notice);
            },
            onCompaction: (state, reason) => {
              // Instructions that came with a message may be gone from the shortened conversation, so they go with the next one again.
              if (state === 'done' && !program.session.hasInstructions) program.instructionsHash = '';
              if (!isCurrentTurnActive()) return;
              const running = compactionRow?.status === 'running' ? compactionRow : undefined;
              // Reported twice.
              if (compactionRow && Boolean(running) === (state === 'running')) return;
              const now = Date.now();
              const cause = firstChars(reason?.replace(/\s+/g, ' ').trim() ?? '', 300);
              const what = state === 'running' ? 'shortens' : state === 'done' ? 'shortened' : 'could not shorten';
              compactionRow = {
                callId: running?.callId ?? `compaction-${ctx.turnId}-${++compactionRows}`,
                toolName: 'compaction',
                label: `${programAsking(driver.id)} ${what} the conversation${cause ? `: ${cause}` : ''}`,
                status: state === 'failed' ? 'error' : state,
                startedAt: running?.startedAt ?? now,
                ...(state === 'running' ? {} : { finishedAt: now }),
              };
              engine.emitToolCall(ctx.session.id, ctx.turnId, compactionRow);
            },
            onDelta: (said) => {
              if (!isCurrentTurnActive()) return;
              goesOn();
              // A program puts a blank line before what it says after a message.
              const delta = written === '' && replyId !== ctx.assistantMessageId ? said.replace(/^\n+/, '') : said;
              written += delta;
              hasWritten ||= delta !== '';
              engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta);
            },
            onThinkingDelta: (delta) => {
              if (!isCurrentTurnActive()) return;
              goesOn();
              engine.emitThinkingDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta);
            },
            onUsage: (u) => {
              emitUsageIfChanged(u);
            },
            onLateCost: (said) => {
              if (live.daemonStopped || sink.isClosed() || !latestUsage) return;
              const before = latestUsage;
              const cost = usageHistory.costOf(said);
              if (cost.costUsd === undefined) return;
              lateCost = cost;
              latestUsage = { ...before, ...cost, costIs: cost.costIs };
              engine.addLateCost(ctx.session.id, ctx.turnId, usageForReply(before), cost);
              // It takes the place of what was worked out until then.
              if (activeFleetNodeId) fleet.recordUsage(activeFleetNodeId, { costUsd: cost.costUsd - (before.costUsd ?? 0), costSource: 'provider' });
              if (usageRecordId) usageHistory.recordCost(usageRecordId, cost.costUsd);
            },
            onUsageLimitsUpdate: (limits) => {
              if (live.daemonStopped || sink.isClosed()) return;
              harnessProviderService.ingestLiveUsage(driver.id, limits);
            },
            onLateReply: (text) => {
              if (live.daemonStopped) return;
              engine.addLateReply(ctx.session.id, ctx.turnId, text);
            },
            ...(wantsSuggestion === undefined ? {} : { promptSuggestions: wantsSuggestion }),
            onPromptSuggestion: (text) => {
              if (live.daemonStopped) return;
              const suggestion = nextMessages.suggest({ ...ctx, assistantMessageId: replyId }, text);
              if (!suggestion) return;
              const suggested = { type: 'session.suggested', sessionId: ctx.session.id, suggestion } as const;
              daemon.auth?.broadcastCustomEvent(suggested);
              daemon.agentChats.tell(suggested);
            },
            onServerNeedsSignIn: (name) => {
              if (!isCurrentTurnActive()) return;
              const server = { driverId: driver.id, name };
              if (!programServers.noteMissingSignIn(ctx.session.id, server)) return;
              const at = Date.now();
              engine.emitToolCall(ctx.session.id, ctx.turnId, {
                callId: `mcp-sign-in-${randomUUID()}`,
                toolName: 'mcp_sign_in',
                label: `The MCP server "${name}" needs a sign-in, so ${programAsking(driver.id)} works without it.`,
                status: 'done',
                startedAt: at,
                finishedAt: at,
                server,
              });
            },
            onSignOfLife: () => noteSignOfLife(ctx.session.id),
            onMcpCall: (callId, call) => {
              if (!isCurrentTurnActive()) return;
              pages.note(callId, call);
              callsMade.named(callId, call);
              callsToServers?.show(callId, call);
              const label = driver.id === 'native' ? undefined : labelOfOwnCall(daemon, ctx.session.id, call);
              if (label !== undefined) labels.set(callId, label);
            },
            onToolCall: (shown) => {
              if (!isCurrentTurnActive()) return;
              const label = labels.get(shown.callId);
              const tool = label === undefined ? shown : { ...shown, label };
              goesOn();
              callsMade.shown(tool);
              callsToServers?.showRow(tool);
              engine.emitToolCall(ctx.session.id, ctx.turnId, pages.withPage(tool));
              if (activeFleetNodeId) {
                fleet.recordActivity(activeFleetNodeId, {
                  kind: 'tool',
                  text: tool.label,
                  toolName: tool.toolName,
                });
                if (!countedCalls.has(tool.callId)) fleet.recordUsage(activeFleetNodeId, { toolCallCount: 1 });
                countedCalls.add(tool.callId);
              }
            },
            onToolProgress: (callId, progress, since) => {
              if (isCurrentTurnActive()) engine.emitToolProgress(ctx.session.id, ctx.turnId, callId, progress, since);
            },
            onToolResult: (callId, status, detail, error, output) => {
              if (!isCurrentTurnActive()) {
                engine.endLeftCall(ctx.turnId, callId, { status, detail, error, output });
                return undefined;
              }
              const withPage = pages.lateRow(callId);
              if (withPage) engine.emitToolCall(ctx.session.id, ctx.turnId, withPage);
              callsToServers?.end(callId);
              // Not every program waits for it.
              const p = engine.emitToolResultWithHooks(ctx.session.id, ctx.turnId, callId, status, detail, error, output).catch((err: unknown) => {
                daemon.unexpectedErrors.note(err);
                return undefined;
              });
              pendingToolResultHooks.add(p);
              void p.then(() => pendingToolResultHooks.delete(p));
              // The next step is to ask the model what comes after this.
              return live.assistant?.beforeStep(ctx.session.id)?.then(() => p, () => p) ?? p;
            },
            onApproval: async (req, sig) => (await evaluateTurnApproval(req, sig)).approved,
            onApprovalDetailed: evaluateTurnApproval,
          };
          if (lost.length > 0) leaveOut(lost, 'does not have');
          if (prepared.endedWork) sayNote(`ended-${ctx.turnId}`, prepared.endedWork);
          prepared.endedWork = undefined;
          for (const note of [...notesOnChanges(), ...tools.notes.splice(0)]) sayNote(`files-${ctx.turnId}-${++prepared.notesOnFiles}`, note);
          const wanted = driver.id === 'native' ? undefined : daemon.askedReplies.get(ctx.userMessageId);
          // What one of its own commands says has a form of its own.
          const asked = wanted && isOwnCommand ? { ...wanted, wishes: { ...wanted.wishes, form: undefined } } : wanted;
          const sendTurn = () => {
            const reply = dSession.sendTurn(turnPrompt, turnCallbacks, ctx.signal);
            if (driver.id === 'native') daemon.intoReplies.begins({ sessionId: ctx.session.id, turnId: ctx.turnId, userMessageId: ctx.userMessageId }, dSession);
            return reply;
          };
          const runDriverTurn = () =>
            (isHeld && dSession.showOwnTurn
              ? dSession.showOwnTurn(turnCallbacks, ctx.signal)
              : asked
                ? replyAsAsked(asked, turnPrompt, turnCallbacks, ctx.signal, (...turn) => dSession.sendTurn(...turn))
                : sendTurn()
            ).then(
              (ended) => {
                endRetry('done');
                // One that comes to its end has read all it was given.
                if (!ended.cancelled) daemon.intoReplies.hasRead(ofTurn, program);
                if (compactionRow?.status === 'running') turnCallbacks.onCompaction?.(ended.cancelled ? 'failed' : 'done');
                return ended;
              },
              (err: unknown) => {
                endRetry('error');
                if (compactionRow?.status === 'running') turnCallbacks.onCompaction?.('failed');
                // The program of an earlier message ended before it was given this one, for example because that was stopped.
                const hasEnded = reusedCached && !isHeld && !isPromptSent && dSession.isAlive?.() === false;
                throw hasEnded && !ctx.signal.aborted ? new BegunAnew() : err;
              },
            );
          const result =
            turnVirtualFallbackModels !== undefined || turnVirtualTierModels !== undefined
              ? await turnVirtualModelOverridesStorage.run(
                  {
                    ...(turnVirtualFallbackModels !== undefined ? { fallbackModels: turnVirtualFallbackModels } : {}),
                    ...(turnVirtualTierModels !== undefined ? { tierModels: turnVirtualTierModels } : {}),
                  },
                  runDriverTurn,
                )
              : await runDriverTurn();
          // Keeping a very long reply for the model and storing it are two long steps.
          if (result.content.length > LONG_REPLY_CHARS) await rest();
          // A reply that came through shows it too.
          if (!result.cancelled) onPromptSent();
          if (isCurrentTurnActive() && !result.cancelled && !ctx.signal.aborted && pendingToolResultHooks.size > 0) {
            await Promise.allSettled([...pendingToolResultHooks]);
          }
          if (isCurrentTurnActive()) {
            if (result.usage) {
              emitUsageIfChanged(result.usage);
            }
            // A pause that came after the end of the reply cut nothing off, so nothing goes on later.
            const endedBefore = (result.isComplete ?? !result.cancelled) && engine.isCutOffByPause(ctx.session.id, ctx.turnId);
            const content = replyId === ctx.assistantMessageId || !hasWritten ? result.content : written;
            if ((result.cancelled || ctx.signal.aborted) && !endedBefore) {
              engine.settleTurnCancelled(ctx.session.id, ctx.turnId, ctx.assistantMessageId, content);
            } else {
              isWhole = true;
              engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, content);
            }
          }
          turnSpanStatus = 'ok';
        } catch (err) {
          turnSpanStatus = into || err instanceof BegunAnew ? undefined : 'error';
          throw err;
        }
      } finally {
        callsToServers?.close();
        if (!into) void live.ciWatchService?.pushes.replyEnded(ctx.session.id).catch(() => {});
        // GoodVibes' own agent has no program to close.
        const idleEntry = activeDriverSessions.get(ctx.session.id);
        if (idleEntry && idleEntry.session.driverId !== 'native' && !live.daemonStopped) {
          idleDriverSessions.scheduleRelease(ctx.session.id, idleEntry);
          programAdditions.lookLater(ctx.session.id, ctx.turnId);
        }
        const loggedModel = latestUsage?.model ?? recordedModel ?? ctx.session.model ?? resolvedDriverId;
        if (turnSpanStatus && live.observeService && !live.daemonStopped && !sink.isClosed()) {
          try {
            const turnEndMs = Date.now();
            live.observeService.recordSpan({
              kind: 'turn',
              name: `turn:${resolvedDriverId}`,
              startTimeMs: turnStartedAt,
              endTimeMs: turnEndMs,
              status: turnSpanStatus,
              attributes: {
                'session.id': ctx.session.id,
                'turn.id': ctx.turnId,
                'driver.id': resolvedDriverId,
                model: loggedModel,
                'duration.ms': Math.max(0, turnEndMs - turnStartedAt),
                ...(latestUsage ? {
                  'input.tokens': latestUsage.inputTokens,
                  'output.tokens': latestUsage.outputTokens,
                  ...(latestUsage.costUsd !== undefined ? { 'cost.usd': latestUsage.costUsd } : {}),
                } : {}),
              },
            });
          } catch { /* ignore span write failure */ }
        }
        if (latestUsage) usageRecordId = bookUsage(daemon, ctx.session.id, resolvedDriverId, loggedModel, latestUsage);
        if (thinking !== undefined && !sink.isClosed()) {
          try {
            usageHistory.recordReply({ turnId: ctx.turnId, thinking, tookMs: Date.now() - turnStartedAt, isWhole, tools: callsMade.used() });
          } catch { /* the reply is there without it */ }
        }
        activeTurnSignalsByTurnId.delete(ctx.turnId);
        if (activeTurnSignalsBySessionId.get(ctx.session.id)?.turnId === ctx.turnId) {
          activeTurnSignalsBySessionId.delete(ctx.session.id);
        }
        live.activeTurnCount = Math.max(0, live.activeTurnCount - 1);
        activeTurnPowerReasons.delete(ctx.turnId);
        if (live.powerManager) {
          void live.powerManager.setWorkSignal({
            signal: 'activeTurns',
            action: 'decrement',
            id: ctx.turnId,
          }).catch(() => {});
        }
        // One that was paused after its reply had ended has nothing to go on with either.
        const goesOnLater = pausedFleetSessions.has(ctx.session.id) && (sink.isClosed() || engine.isCutOffByPause(ctx.session.id));
        if (!into && delegatedChildSessions.has(ctx.session.id) && !goesOnLater) {
          const liveSess = !live.daemonStopped && !sink.isClosed() ? sink.getSession(ctx.session.id) : undefined;
          const hasNextTurnOrQueued = Boolean(
            liveSess
            && liveSess.status !== 'closed'
            && (
              (Boolean(liveSess.activeTurnId) && liveSess.activeTurnId !== ctx.turnId)
              || sink.listQueued(ctx.session.id).length > 0
            ),
          );
          if (
            !hasNextTurnOrQueued
            && (live.daemonStopped || sink.isClosed() || !liveSess || liveSess.status === 'closed' || liveSess.activeTurnId !== ctx.turnId)
          ) {
            if (!live.daemonStopped && !sink.isClosed()) {
              try { fleet.finishNode(`sub_${ctx.session.id}`); } catch { /* ignore */ }
            }
            releaseDelegatedChild(ctx.session.id);
          }
        }
      }
    };
  };

  // Durably persist sessions and exposure/taint provenance per workflow run in SQLite so
  // restarts and concurrent run volume can NEVER evict or launder exposure/taint across steps.
  const snapshotWorkflowRunExposure = (context: WorkflowStepRunContext | undefined, sessionId: string): void => {
    if (live.daemonStopped || sink.isClosed() || !exposure.isExposed(sessionId)) return;
    noteReadOutside(sink, context?.runId, context);
    context?.onReadOutside?.();
  };

  const noteRunRead: DaemonTurnPipeline['noteRunRead'] = (sessionId, runId, text) => {
    const { stepSessionIds, hasReadOutside } = workflowSources(sink, runId, undefined);
    for (const stepSessionId of stepSessionIds) {
      exposure.inherit(stepSessionId, sessionId);
      policy.taintLedger.inherit(stepSessionId, sessionId);
    }
    if (!hasReadOutside) return;
    if (!exposure.isExposed(sessionId)) exposure.record(sessionId, 'mcp', `workflow:${runId}:steps`);
    policy.taintLedger.recordRead(sessionId, 'mcp', `workflow:${runId}:steps`, text);
  };

  /** Whether the user answers a step. One from another machine brings that along. */
  const isAnsweredStep = (context: WorkflowStepRunContext | undefined): boolean =>
    !context?.startedFrom && !(context?.callerSessionId && isUnattended(context.callerSessionId));

  const registerAndInheritWorkflowSession = (
    lineage: WorkflowStepRunContext | undefined,
    sessionId: string,
    priorOutputs?: Readonly<Record<string, string>>,
  ): void => {
    const runId = lineage?.runId;
    const { runIds: lineageRunIds, stepSessionIds, hasReadOutside } = workflowSources(sink, runId, lineage);
    const callerSid = lineage?.callerSessionId?.trim();
    let inheritedExposure = false;
    if (lineage?.startedFrom) holdToStartedFrom(daemon, sessionId, StartedFromSchema.parse(lineage.startedFrom));

    const inheritFromSession = (prevSid: string): void => {
      if (!prevSid || prevSid === sessionId) return;
      if (exposure.isExposed(prevSid)) inheritedExposure = true;
      exposure.inherit(prevSid, sessionId);
      policy.taintLedger.inherit(prevSid, sessionId);
      beginLike(daemon, sessionId, prevSid);
      narrowSessionCeiling(sessionId, prevSid);
    };

    if (callerSid) {
      inheritFromSession(callerSid);
    }

    if (lineageRunIds.length === 0) {
      narrowSessionCeiling(sessionId);
      if ((inheritedExposure || exposure.isExposed(sessionId)) && lineage?.inputs) {
        const joinedInputs = Object.values(lineage.inputs).filter(Boolean).join('\n');
        if (joinedInputs) {
          policy.taintLedger.recordRead(sessionId, 'mcp', 'workflow:root:inputs', joinedInputs);
        }
      }
      return;
    }

    for (const prevSid of stepSessionIds) {
      inheritFromSession(prevSid);
    }

    const effectiveRunLabel = runId?.trim() || lineageRunIds[lineageRunIds.length - 1] || 'root';
    if (hasReadOutside) {
      if (!exposure.isExposed(sessionId)) {
        exposure.record(sessionId, 'mcp', `workflow:${effectiveRunLabel}:inherited`);
      }
      inheritedExposure = true;
    }
    // Narrow after inheriting all caller & ancestor ceilings
    narrowSessionCeiling(sessionId);
    const isNowExposed = inheritedExposure || exposure.isExposed(sessionId);
    if (isNowExposed && priorOutputs) {
      const joinedPrior = Object.values(priorOutputs).filter(Boolean).join('\n');
      if (joinedPrior) {
        policy.taintLedger.recordRead(sessionId, 'mcp', `workflow:${effectiveRunLabel}:prior-outputs`, joinedPrior);
      }
    }
    if (isNowExposed && lineage?.inputs) {
      const joinedInputs = Object.values(lineage.inputs).filter(Boolean).join('\n');
      if (joinedInputs) {
        policy.taintLedger.recordRead(sessionId, 'mcp', `workflow:${effectiveRunLabel}:inputs`, joinedInputs);
      }
    }
    if (runId?.trim() && !live.daemonStopped && !sink.isClosed()) {
      try {
        sink.db.query(
          'INSERT OR IGNORE INTO daemon_workflow_run_sessions (run_id, session_id, created_at) VALUES (?, ?, ?)',
        ).run(runId.trim(), sessionId, Date.now());
      } catch { /* ignore if sink closed */ }
    }
    if (isNowExposed) noteReadOutside(sink, runId, undefined);
  };

  /** Has a run say what the session of a step waits for, until the step is over. */
  const tellWaits = (context: WorkflowStepRunContext | undefined, sessionId: string): (() => void) => {
    let told: string | undefined;
    const tell = (waitsOn: string | undefined): void => {
      if (waitsOn === told) return;
      told = waitsOn;
      context?.onWaiting?.(waitsOn);
    };
    const look = (): void => tell(daemon.sessionWaits.of(sessionId)?.text);
    const stop = daemon.sessionWaits.onChange(look);
    look();
    return () => {
      stop();
      tell(undefined);
    };
  };

  // Real daemon session step runner for `mod-workflows`
  const runWorkflowStepInDaemon = async (
    step: WorkflowStepDef,
    priorOutputs: Readonly<Record<string, string>>,
    signal?: AbortSignal,
    context?: WorkflowStepRunContext,
    timeoutMs?: number,
    timerClock?: PausableTimerClock,
  ): Promise<string> => {
    const effectiveCallerSignal = signal ?? context?.signal ?? stepCallStorage.getStore()?.signal;
    if (effectiveCallerSignal?.aborted || daemonShutdownAbort.signal.aborted || live.daemonStopped || sink.isClosed()) {
      throw new Error(daemonShutdownAbort.signal.aborted || live.daemonStopped ? 'GoodVibes is stopping.' : 'Workflow step cancelled');
    }
    const rawStepTimeout = timeoutMs ?? step.timeoutMs ?? context?.timeoutMs;
    // Without a limit of its own a step works until it is done, or until it hangs.
    const ownTimeoutMs =
      typeof rawStepTimeout === 'number' && Number.isFinite(rawStepTimeout) && rawStepTimeout > 0
        ? Math.floor(rawStepTimeout)
        : undefined;
    const project = resolveTargetProject(context?.projectId, `run workflow step "${step.name}"`);
    const { folder: startFolder, shared } = placeOfWork(context?.callerSessionId, project);
    const priorSummary = Object.entries(readableOutputs(priorOutputs)).map(([k, v]) => `[${k}]: ${v}`).join('\n');
    const fullPrompt = priorSummary ? `Previous step outputs:\n${priorSummary}\n\nTask (${step.name}):\n${step.prompt}` : step.prompt;
    const earlier = context?.continueIn ? sink.getSession(context.continueIn) : undefined;
    const interrupted = earlier && earlier.status !== 'closed' ? earlier : undefined;
    const tellWarnings = interrupted ? undefined : await runPreSessionHooks({
      projectId: project.id,
      title: `Workflow: ${step.name}`,
      cwd: startFolder,
      source: 'workflow',
    });
    const sess = interrupted ?? engine.createSession({ projectId: project.id, title: `Workflow: ${step.name}`, ...shared });
    // The steps of a run find what the ones before them have put into `/tmp`.
    const sharesWith = context?.callerSessionId ?? context?.runId;
    if (sharesWith) shareSessionFolder(sharesWith, sess.id, dataDir);
    tellWarnings?.(sess.id);
    context?.onSession?.(sess.id);
    stepCallStorage.getStore()?.onSession?.(sess.id);
    // Prevent workflow-generated turns from re-triggering `mod-triggers` in a loop
    markTriggerOrigin(sess.id);
    registerAndInheritWorkflowSession(context, sess.id, priorOutputs);
    if (isAnsweredStep(context)) markAnsweredByUser(sess.id);
    const { stillToCome, lastReply } = interrupted
      ? leftOff(engine, interrupted)
      : { stillToCome: false, lastReply: undefined };
    if (lastReply?.deliveryState === 'sent') {
      snapshotWorkflowRunExposure(context, sess.id);
      return lastReplyText(sink, sess.id);
    }
    const stepClock: PausableTimerClock<unknown> = timerClock ?? {
      now: daemon.clockNow,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    return new Promise<string>((resolveStep, rejectStep) => {
      let settled = false;
      const stopTelling = tellWaits(context, sess.id);
      const cleanup = (): void => {
        stepTimeout.cancel();
        stopTelling();
        unsub();
        effectiveCallerSignal?.removeEventListener('abort', onAbort);
        daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
        snapshotWorkflowRunExposure(context, sess.id);
      };
      const safeCancelTurn = (): void => {
        if (!live.daemonStopped && !sink.isClosed()) {
          try { engine.cancelTurn(sess.id); } catch { /* ignore if sink closed */ }
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectStep(new Error(daemonShutdownAbort.signal.aborted || live.daemonStopped ? 'GoodVibes is stopping.' : 'Workflow step cancelled'));
      };
      const stopStep = (why: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectStep(new Error(`Workflow step "${step.name}" ${why}`));
      };
      const hangWatch = ownTimeoutMs === undefined
        ? watchForHang({
            sessionId: sess.id,
            getSession: (id) => (live.daemonStopped || sink.isClosed() ? undefined : sink.getSession(id)),
            isTurnRunning: (id) => engine.isTurnRunning(id),
            isPaused: (id) => engine.isCutOffByPause(id),
            onHang: () => stopStep(TURN_HUNG),
          })
        : undefined;
      const stepTimeout = hangWatch ?? createApprovalAwareStepTimeout({
        waits: daemon.sessionWaits,
        sessionId: sess.id,
        timeoutMs: ownTimeoutMs!,
        clock: stepClock,
        onTimeout: () => stopStep('timed out'),
      });
      effectiveCallerSignal?.addEventListener('abort', onAbort, { once: true });
      daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
      const unsub = sink.subscribe((envelope) => {
        if (settled) return;
        hangWatch?.onEnvelope(envelope);
        const ev = envelope.event;
        if (envelope.sessionId !== sess.id && !(ev.type === 'session.deleted' && ev.sessionId === sess.id)) return;
        if (ev.type === 'turn.completed') {
          settled = true;
          cleanup();
          resolveStep(lastReplyText(sink, sess.id));
        } else if (ev.type === 'turn.failed') {
          settled = true;
          cleanup();
          rejectStep(new Error(ev.error));
        } else if (ev.type === 'turn.cancelled') {
          // Stopped for an instruction, it goes on with that; paused, it goes on when it is resumed.
          if (ev.isSteered || ev.isPaused) return;
          settled = true;
          cleanup();
          rejectStep(new Error('Workflow step cancelled'));
        } else if (ev.type === 'session.deleted') {
          settled = true;
          cleanup();
          rejectStep(new Error(`Workflow step "${step.name}" session deleted`));
        }
      });
      if (effectiveCallerSignal?.aborted || daemonShutdownAbort.signal.aborted || live.daemonStopped) {
        onAbort();
        return;
      }
      if (stillToCome) return;
      try {
        if (!lastReply) {
          engine.sendMessage(sess.id, fullPrompt, { explicitOwnerTurn: false });
          return;
        }
        const refusal = cutOffWork.takeUp(sess.id, (continuation) => {
          const cutOffCall = daemon.workflowCalls.tellCutOff(sess.id);
          const text = [GO_ON_AFTER_RESTART, cutOffCall].filter(Boolean).join('\n\n');
          engine.sendMessage(sess.id, text, { explicitOwnerTurn: false, continuation, happened: WORK_GOES_ON });
        });
        if (refusal !== undefined) throw new RefusedError('STEP_GIVEN_UP', refusal);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          rejectStep(err);
        }
      }
    });
  };

  const runWorkflowToolInDaemon: WorkflowToolRunner = async (step, context) => {
    let stopTelling = (): void => {};
    const onSession = (sessionId: string): void => {
      context.onSession?.(sessionId);
      stopTelling = tellWaits(context, sessionId);
    };
    try {
      return await callToolOfStep(step, { ...context, onSession });
    } finally {
      stopTelling();
    }
  };

  /**
   * Notes in the session of a step how often in a row its tool has begun: 0 before it does, one more after each end of
   * GoodVibes that was no stop, and -1 when GoodVibes is stopped meanwhile.
   */
  const noteToolBegun = (sessionId: string, times: number): void => {
    sink.db.query('UPDATE daemon_workflow_run_sessions SET tool_begun = ? WHERE session_id = ?').run(times, sessionId);
  };

  /** That the tool of a step begins is on the disk before it does, so that a power cut can't undo it. Ended with the function it gives. */
  const beginToolOfStep = (sessionId: string, times: number): (() => void) => {
    sink.db.exec('PRAGMA synchronous = FULL');
    try {
      noteToolBegun(sessionId, times);
    } finally {
      sink.db.exec(`PRAGMA synchronous = ${sink.synchronousMode}`);
    }
    const onStop = (): void => noteToolBegun(sessionId, -1);
    daemonShutdownAbort.signal.addEventListener('abort', onStop, { once: true });
    return () => daemonShutdownAbort.signal.removeEventListener('abort', onStop);
  };

  const timesBegun = (sessionId: string): number | null | undefined => sink.db.query<{ tool_begun: number | null }, [string]>(
    'SELECT tool_begun FROM daemon_workflow_run_sessions WHERE session_id = ?',
  ).get(sessionId)?.tool_begun;

  /**
   * What is known of the tool of a step that the end of GoodVibes cut off in this session: what came of it when only the
   * step had not ended yet, or nothing when it may have been at work. Undefined when it had not begun, or its card was open.
   */
  const cutOffTool = (sessionId: string): { readonly ok: boolean; readonly output: string; readonly error?: string | undefined } | 'unknown' | undefined => {
    if (!sink.getSession(sessionId)) return 'unknown';
    const message = sink.listMessages(sessionId).find(({ tools: calls }) => calls?.length);
    const call = message?.tools?.[0];
    if (!message || !call) return undefined;
    if (call.status === 'done' || call.status === 'error') {
      const [kept] = message.turnId ? sink.getToolOutputs(sessionId, message.turnId, [call.callId]) : [];
      return { ok: call.status === 'done', output: kept?.text ?? '', error: call.error };
    }
    return timesBegun(sessionId) === 0 || sink.isLastApprovalDenied(sessionId) ? undefined : 'unknown';
  };

  const callToolOfStep: WorkflowToolRunner = async (step, context) => {
    const callerSignal = context.signal ?? stepCallStorage.getStore()?.signal;
    const combinedSignal = callerSignal
      ? AbortSignal.any([callerSignal, daemonShutdownAbort.signal])
      : daemonShutdownAbort.signal;
    if (combinedSignal.aborted || live.daemonStopped || sink.isClosed()) {
      throw new Error(daemonShutdownAbort.signal.aborted || live.daemonStopped ? 'GoodVibes is stopping.' : 'Workflow tool step cancelled');
    }
    const toolName = step.toolName?.trim();
    if (!toolName) {
      throw new Error(`Workflow tool step "${step.name}" is missing toolName`);
    }
    if (!tools.get(toolName)) {
      await pluginHost.whenLoaded(['register.tool'], combinedSignal);
      await daemon.whenFirstTriesAreOver(daemon.mcpServersInFirstTry({ toolName }), combinedSignal);
      if (combinedSignal.aborted) throw new Error(daemonShutdownAbort.signal.aborted ? 'GoodVibes is stopping.' : 'Workflow tool step cancelled');
    }
    const tool = tools.get(toolName);
    if (!tool) {
      throw new Error(`Workflow tool step "${step.name}" references unknown tool "${toolName}"`);
    }
    const project = resolveTargetProject(context.projectId, `run workflow tool step "${step.name}"`);
    if (tool.project !== undefined && tool.project !== project.path) {
      throw new Error(`Workflow tool step "${step.name}" uses "${toolName}", which is only for the project ${tool.project}`);
    }
    const { folder: startFolder, shared } = placeOfWork(context.callerSessionId, project);
    const isRunAgain = tool.riskClass === 'read' || tool.isRepeatable === true;
    const before = context.continueIn === undefined ? undefined : cutOffTool(context.continueIn);
    // How often in a row GoodVibes has ended while the tool was at work, without being stopped.
    let crashes = 0;
    if (context.continueIn !== undefined && isRunAgain && before === 'unknown') {
      crashes = Math.max(0, timesBegun(context.continueIn) ?? 0);
      if (crashes > MAX_IN_A_ROW) {
        throw new RefusedError('STEP_GIVEN_UP', `GoodVibes ended ${crashes} times in a row while this step was at work, so the step does not go on by itself.`);
      }
    } else if (context.continueIn !== undefined && !isRunAgain) {
      if (before === 'unknown') throw new Error(MAY_HAVE_BEEN_DONE);
      if (before) {
        snapshotWorkflowRunExposure(context, context.continueIn);
        if (!before.ok) throw new Error(toolFailureText(toolName, before));
        return before.output;
      }
    }
    const rawArgs = step.toolInput ?? {};
    const repaired = await tools.prepareArguments(tool.name, rawArgs, { judgmentPort: live.currentJudgmentPort, signal: combinedSignal });
    const parsed = readToolInput(tool.inputSchema, repaired.args);
    const tellWarnings = await runPreSessionHooks({
      projectId: project.id,
      title: `Workflow tool: ${step.name}`,
      cwd: startFolder,
      source: 'workflow-tool',
    });
    const sess = engine.createSession({ projectId: project.id, title: `Workflow tool: ${step.name}`, ...shared });
    shareSessionFolder(context.callerSessionId ?? context.runId, sess.id, dataDir);
    tellWarnings(sess.id);
    context.onSession?.(sess.id);
    stepCallStorage.getStore()?.onSession?.(sess.id);
    markTriggerOrigin(sess.id);
    registerAndInheritWorkflowSession(context, sess.id, context.priorOutputs);
    noteToolBegun(sess.id, 0);
    if (isAnsweredStep(context)) markAnsweredByUser(sess.id);
    const wfWsCtx = daemon.execution?.getSessionWorkspaceContext(sess.id);
    const activityContext = {
      sessionId: sess.id,
      workspaceRoot: startFolder,
      additionalWorkspaceRoots: wfWsCtx?.additionalWorkspaceRoots,
      readOnlyWorkspaceRoots: wfWsCtx?.readOnlyWorkspaceRoots,
      isReadOnlySession: isReadOnlySession({ engine, sink, policy }, sess.id),
      judgmentPort: live.currentJudgmentPort,
    };
    const desc = tool.describeActivity(parsed, activityContext);
    const parsedInputObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : rawArgs;
    const wfHasCommands = Boolean(desc.command?.trim()) || extractHarnessApprovalTargets({
      toolName: tool.name,
      riskClass: tool.riskClass,
      command: desc.command,
      rawInput: parsedInputObj,
      ownsItsInput: tool.ownsItsInput,
    }).commands.length > 0;
    const wfRiskClass = resolveEffectiveHarnessRiskClass(
      tool.riskClass,
      wfHasCommands,
      hasHarnessWritePayload(parsedInputObj),
    );
    const wfUnverifiable = detectUnverifiableCommand({
      toolName: tool.name,
      riskClass: wfRiskClass,
      command: desc.command,
      rawInput: parsedInputObj,
      ownsItsInput: tool.ownsItsInput,
    });
    const wfGateParty = engine.getSessionOverrides(sess.id)?.turnInputParty;
    const callId = `wftool_${randomUUID()}`;
    const turnId = `wf_${context.runId}_${step.id}`;
    const settleCall = engine.startLoneToolCall(sess.id, turnId, {
      callId,
      toolName: tool.name,
      label: desc.label,
      ...(desc.detail !== undefined ? { detail: desc.detail } : {}),
    });
    const asked: Parameters<typeof engine.gateToolAction>[0] = {
      sessionId: sess.id,
      turnId,
      callId,
      workspaceRoot: startFolder,
      toolName: tool.name,
      riskClass: wfRiskClass,
      summary: desc.label,
      ...(desc.command !== undefined ? { command: desc.command } : {}),
      ...(desc.targetPaths !== undefined ? { targetPaths: desc.targetPaths } : {}),
      placesThere: desc.placesThere,
      temporaryFolders: desc.temporaryFolders,
      lookAhead: desc.lookAhead,
      rawInput: parsedInputObj,
      describe: (input) => describeCall(tool, input, { ...activityContext, signal: combinedSignal }),
      ownsItsInput: tool.ownsItsInput,
      rawCommandUnverifiable: wfUnverifiable,
      ...(wfGateParty ? { turnInputParty: wfGateParty } : {}),
      goodvibesHomes: [dataDir],
      sandboxed: await hasOsContainment() && !isSandboxOff(),
      canIsolateNetwork: await hasOsContainment() && hasNetworkIsolationBackend(),
      autonomous: isUnattended(sess.id),
      signal: combinedSignal,
    };
    const gate = await engine.gateToolAction(asked).catch((err: unknown) => {
      settleCall(combinedSignal.aborted ? 'cancelled' : 'error', { error: err instanceof Error ? err.message : String(err) });
      throw err;
    });
    if (!gate.allowed) {
      settleCall(combinedSignal.aborted ? 'cancelled' : 'error', { error: gate.deniedByUser ? deniedByYou(gate.deniedWhy) : gate.reason });
      snapshotWorkflowRunExposure(context, sess.id);
      throw new Error(gate.deniedByUser ? deniedByUser(`"${tool.name}"`, gate.deniedWhy)
        : gate.cannotWork ? gate.reason : `Workflow tool "${tool.name}" blocked by policy: ${gate.reason}`);
    }
    const wfToolStartedAt = Date.now();
    const called = {
      toolName: tool.name,
      cwd: startFolder,
      sessionId: sess.id,
      input: gate.updatedInput ?? parsedInputObj,
      effectClass: wfRiskClass,
      signal: combinedSignal,
    };
    let result: Awaited<ReturnType<typeof tool.execute>>;
    let toolEnded = (): void => {};
    try {
      const input = gate.updatedInput ? readToolInput(tool.inputSchema, gate.updatedInput) : parsed;
      toolEnded = beginToolOfStep(sess.id, crashes + 1);
      result = await tool.execute(input, {
        sessionId: sess.id,
        workspaceRoot: startFolder,
        ...(wfWsCtx && wfWsCtx.additionalWorkspaceRoots.length > 0 ? { additionalWorkspaceRoots: wfWsCtx.additionalWorkspaceRoots } : {}),
        ...(wfWsCtx && wfWsCtx.readOnlyWorkspaceRoots.length > 0 ? { readOnlyWorkspaceRoots: wfWsCtx.readOnlyWorkspaceRoots } : {}),
        ...(isReadOnlySession({ engine, sink, policy }, sess.id) ? { isReadOnlySession: true } : {}),
        signal: combinedSignal,
        onProgress: (said, since) => engine.emitToolProgress(sess.id, turnId, callId, said, since),
        judged: {
          targetPaths: desc.targetPaths ?? [],
          again: ({ label, ...found }) => engine.gateToolAction({ ...asked, rawInput: called.input, describe: undefined, lookAhead: undefined, summary: label, ...found }),
        },
        exposure,
        taintLedger: policy.taintLedger,
        judgmentPort: live.currentJudgmentPort,
        requireOsContainment: policy.requiresOsContainment(),
        ...(isSandboxOff() ? { isSandboxOff: true } : {}),
        ...(gate.isolateNetwork === true ? { isolateNetwork: true } : gate.allowNetworkOnce ? { isolateNetwork: false } : {}),
        confirmedByUser: gate.confirmedByUser,
      });
    } catch (execErr) {
      snapshotWorkflowRunExposure(context, sess.id);
      const wfToolEndMs = Date.now();
      const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
      settleCall(combinedSignal.aborted ? 'cancelled' : 'error', { error: errMsg });
      await runHooksAfterTool({ ...called, status: 'error', summary: firstChars(errMsg, 300), error: errMsg });
      if (live.observeService) {
        live.observeService.recordSpan({
          name: `tool.${tool.name}`,
          kind: 'tool',
          startTimeMs: wfToolStartedAt,
          endTimeMs: wfToolEndMs,
          status: 'error',
          attributes: {
            'session.id': sess.id,
            'tool.name': tool.name,
            'duration.ms': Math.max(0, wfToolEndMs - wfToolStartedAt),
          },
        });
      }
      throw new Error(errMsg);
    } finally {
      toolEnded();
    }
    const wfToolEndMs = Date.now();
    settleCall(combinedSignal.aborted ? 'cancelled' : result.ok ? 'done' : 'error', {
      detail: result.summary ?? desc.detail,
      ...(result.error ? { error: result.error } : {}),
      output: { ...(result.shown ?? { kind: 'text', text: result.output }), files: toolAttachments(callId, result.files) },
    });
    snapshotWorkflowRunExposure(context, sess.id);
    const failure = result.ok ? undefined : toolFailureText(tool.name, result);
    await runHooksAfterTool({ ...called, status: result.ok ? 'done' : 'error', summary: result.summary ?? desc.detail ?? desc.label, error: failure });
    if (live.observeService) {
      live.observeService.recordSpan({
        name: `tool.${tool.name}`,
        kind: 'tool',
        startTimeMs: wfToolStartedAt,
        endTimeMs: wfToolEndMs,
        status: result.ok ? 'ok' : 'error',
        attributes: {
          'session.id': sess.id,
          'tool.name': tool.name,
          'duration.ms': Math.max(0, wfToolEndMs - wfToolStartedAt),
        },
      });
    }
    if (failure !== undefined) throw new Error(failure);
    return result.output;
  };

  return {
    narrowSessionCeiling,
    spawnDelegatedSession,
    getActiveTurnSignal: (sessionId: string) => activeTurnSignalsBySessionId.get(sessionId)?.signal,
    clearCoreToolSession: (sessionId: string) => coreToolState.clearSession(sessionId),
    clearAllCoreToolState: () => coreToolState.clearAll(),
    wireLifecycleHooks,
    registerCoreTools,
    wireTurnExecutor,
    runWorkflowStepInDaemon,
    runWorkflowToolInDaemon,
    noteRunRead,
    useOwnTool,
  };
}
