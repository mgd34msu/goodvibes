import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import {
  acpModel,
  acpSelection,
  ApprovalAnswerSchema,
  ApprovalScopeSchema,
  asOneMessage,
  ASSISTANT_CHAT_ID,
  AttachmentRecordSchema,
  AutonomyLevelSchema,
  autonomyLevelToPermissionMode,
  CHAT_IS_CLOSED,
  DriverIdSchema,
  foldedSearchTerms,
  foldSearchText,
  goingOn,
  HandoffSecurityStateSchema,
  isAskedFor,
  isInConversation,
  isWaitRow,
  isWrittenByUser,
  LEAST_CHARS_TO_KEEP,
  MessageMarksSchema,
  NO_LONGER_WAITS,
  noSuchChat,
  noSuchMessage,
  notAllowed,
  notAskedNow,
  PDF_QUESTION,
  PermissionModeSchema,
  holdsEveryTerm,
  permissionModeToAutonomyLevel,
  programKey,
  ReasoningEffortSchema,
  RefusedError,
  ReplyMarksSchema,
  sameValues,
  sentParts,
  startedSessions,
  STREAM_FILES_CHARS,
  switchedOffText,
  THINKING_OPTION,
  whyNotIdle,
  withFilesUpTo,
  withValue,
  type AttachmentRecord,
  type HasFiles,
  type CheckpointRecord,
  type DriverId,
  type MessageRecord,
  type ModuleContext,
  type PermissionMode,
  type RpcCall,
  type SessionEvent,
  type SessionRecord,
} from '@goodvibes/contracts';
import { SaidInCallSchema } from '@goodvibes/contracts/call-notes';
import { answerAboutPdf } from '@goodvibes/documents/pdf';
import {
  COMPACT_COMMAND,
  orAborted,
  programCommand,
  SteerNotSentError,
  type DriverCommand,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import {
  applyContextEdits,
  CompactionManager,
  CompactionQualityError,
  compactConversationHistory,
  createContextEdit,
  describeSummary,
  estimateConversationTokens,
  messageCount,
  NothingToCompactError,
  withoutStopped,
  type CompactableMessage,
  type CompactionSnapshot,
  type ContextEditEntry,
  type NativeDriverSession,
} from '@goodvibes/driver-native';
import { redactExportInSteps } from '@goodvibes/redaction';
import { assertWithinWorkspace, doInSteps, resolveSafeServiceDestination, rest } from '@goodvibes/sandbox';
import { toolTextForPeople } from '@goodvibes/tools-core';
import {
  resolveCheckpointFolders,
  resolveSessionGitFolders,
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
} from '@goodvibes/vcs-git';
import {
  assertPrincipalCanAccessSession,
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  getPrincipalAllowedSessionIds,
  isAdminPrincipal,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  linkSessionLimit,
  reclampSessionCeilingForLiveGlobal,
  cleanRpcOutputForPrincipal,
  requestPrincipalStorage,
  sanitizeAgentRunsForPrincipal,
  sanitizeCheckpointsForPrincipal,
  sanitizeReplyForPrincipal,
  sanitizeSessionDetailForPrincipal,
  sanitizeSessionRecordForPrincipal,
  shouldStripHostPathsForPrincipal,
  validateWorkspacePath,
  whyNot,
  whyNotThat,
  withKeyedLock,
} from './auth-principals.ts';
import { waitForAgent } from './agent-wait.ts';
import { AssistantAbility } from './assistant-availability.ts';
import { looksIn } from './assistant-check-sessions.ts';
import type { DaemonContext } from './daemon-context.ts';
import { addPiece, attachFromDisk, FilePieceSchema, readPiece, storedFiles } from './file-upload-chunks.ts';
import { assertStillHere, noteStored, whereItIs } from './assistant-chat-calls.ts';
import { pictureToShow, shownFile } from './attachment-files.ts';
import { chatAsJson, chatAsMarkdown } from './chat-export.ts';
import { isIdle, untilIdle } from './chat-idle.ts';
import { changeLevelOf } from './chat-autonomy-level.ts';
import { turnsElsewhere } from './cluster-agent-replies.ts';
import { goBackInChat, whyOnlyFiles, type PutBackOptions } from './checkpoint-chat-restore.ts';
import { cleanValue } from './export-redaction.ts';
import { NOT_KEPT, stateOf, storeSummary, summariesOf, summaryCalled, undoSummaries } from './conversation-summary.ts';
import { checkpointAfter } from './driver-reopen.ts';
import type { TurnFilesBack } from './execution-runtime.ts';
import { findCleanedChats } from './redacted-chat-search.ts';
import { goneChats } from './deleted-chat-lookup.ts';
import { handoffTree } from './handoff-folders.ts';
import { beginLike } from './chat-begun-for-chat.ts';
import { applyArrivedSecurity } from './handoff-security.ts';
import { withMentionedFiles, type MentionedFilesOptions, type MessageToSend } from './file-mentions.ts';
import { isEditInSummary, storedConversation, withFileTexts } from './model-conversation.ts';
import { linkSeenFiles, withContent, withContents } from './tool-output-files.ts';
import { intersectAndWriteNonOwnerSessionCeiling } from './non-owner-session-ceiling.ts';
import { storedPeerToken } from './opt-in-catalog.ts';
import type { PlaceOfComputer } from './remote-computer-client.ts';
import { canAnswer } from './pending-model-messages.ts';
import { noteChosenModel } from './pinned-models.ts';
import { ProjectMoves } from './project-moves.ts';
import { RunIdSchema } from './run-loans.ts';
import { refusedByHook, refusedByPlugin } from './hook-refusal.ts';
import { checkpointOf, checkpointsMadeWith } from './safety-checkpoints.ts';
import { stopInChat } from './chat-stop.ts';
import { roomForTexts } from './file-text-budget.ts';
import { withoutHeld, withoutHeldTexts } from './text-delta-dedup.ts';
import { CHAT_IS_PAUSED, programAsking, resolveTurnDriver, sessionOrDefaultModel } from './turn-driver.ts';
import { turnOutcome } from './turn-outcome.ts';
import { bookUsage } from './usage-booking.ts';
import { workLeftInWorktrees, type WorkLeft } from './work-left-in-worktrees.ts';
import { copyWorkingCopies, removeWorkingCopies } from './working-copies.ts';

/** Up to here nobody has to look for the model that would be chosen. */
const ALWAYS_FITS_BYTES = 64 * 1024;
/** What GoodVibes sends of a session by `session.receiveHandoff`, in the versions that do so. */
const SENT_BY_OLDER_MESSAGES = 200;
const SENT_BY_OLDER_DIFF_CHARS = 64 * 1024;
const ONLY_FOR_THE_CHAT = 'From here you can allow this once or for this chat, but not for more.';
const LINKS_ARE_OFF = switchedOffText({ name: 'Linked Computers' });
/** What a session hears when the user has a reply that failed tried again, and it had done something already. */
const GO_ON_AFTER_ERROR = 'Your last reply ended with an error. Go on from where it stopped: what you had done by then stands above with its results, so do not do it again. '
  + 'If I wrote something meanwhile that has no answer yet, answer that too.';

export function registerSessionRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const {
    dataDir,
    secrets,
    sink,
    policy,
    engine,
    fleet,
    nativeDriver,
    pluginHost,
    exposure,
    live,
    activeDriverSessions,
    idleDriverSessions,
    programActivities,
    programServers,
    programAccounts,
    programAdditions,
    leftCalls,
    checkpointLists,
    nextMessages,
    modelChoices,
    answersInCalls,
    answersAhead,
    getTurnInjectionHistory,
    sessionCwdCache,
    pausedFleetSessions,
    pendingContextEdits,
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    sessionMutationLocks,
    assertDriverAllowedByManagedPolicy,
    assertSessionTurnDriverAllowed,
    resolveTargetProject,
    resolveSessionCwd,
    runPreSessionHooks,
    intoReplies,
    markTriggerOrigin,
    isTriggerOrigin,
    deleteSessionProvenance,
    auth,
  } = daemon;

  const buildExportRedactionContext = () =>
    buildDefaultExportRedactionContext({
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });

  /** What the user writes may answer a purchase that waits in the session. Others who write there don't answer it. */
  const offerToPurchase = (sessionId: string, text: string): void => {
    if (isAdminPrincipal(requestPrincipalStorage.getStore())) live.activePaymentsHandle?.userWrote(sessionId, text);
  };
  /** The same for a change of a message that waits, and for what the user writes in answer to a question of the agent. */
  const noteForBank = (sessionId: string, text: string | undefined): void => {
    if (text && isAdminPrincipal(requestPrincipalStorage.getStore())) live.activePaymentsHandle?.wroteForBank(sessionId, text);
  };
  /** The same for a message to an agent that works on another machine. */
  const noteByUser = (sessionId: string, messageId: string): void => {
    if (isAdminPrincipal(requestPrincipalStorage.getStore())) daemon.clusterBridges?.chats.noteByUser(sessionId, messageId);
  };

  const assertSessionScope = (sessionId: string): void => {
    const caller = requestPrincipalStorage.getStore();
    if (caller?.sessionId && caller.sessionId !== sessionId) throw notAllowed(whyNot(caller));
    assertPrincipalCanAccessSession(caller, sink.getSession(sessionId));
  };

  /** Messages with the contents of their files that the client wants with them: without a wish, of all. */
  const withFiles = async <T extends HasFiles>(
    sessionId: string,
    messages: readonly T[],
    { filesLater, filesUpTo = filesLater ? STREAM_FILES_CHARS : undefined }: { readonly filesLater?: boolean | undefined; readonly filesUpTo?: number | undefined },
  ): Promise<T[]> => {
    const shown: T[] = [];
    for (const message of messages) {
      const whole = await withContents(dataDir, sessionId, message, filesUpTo);
      shown.push(filesUpTo === undefined ? whole : withFilesUpTo(whole, filesUpTo));
    }
    return shown;
  };

  /** How much a model of GoodVibes' own agent takes, in tokens. */
  const windowOf = (model: string | undefined): number | undefined => nativeDriver?.contextWindows.resolve(model ?? 'default').tokens;

  /** What the user writes, with the files that it names with an `@`. Those who don't have the folder themselves get nothing out of it. */
  const withFilesNamed = async (session: SessionRecord, content: string, attachments: readonly AttachmentRecord[] = []): Promise<MessageToSend> => {
    const message = { content, attachments };
    const caller = requestPrincipalStorage.getStore();
    const overrides = engine.getSessionOverrides(session.id);
    const isByOther = isPeerPrincipal(caller) || isRestrictedDevicePrincipal(caller) || caller?.sessionId !== undefined
      || overrides?.turnInputParty?.party === 'other';
    const isOwnAgent = session.driverId === 'native';
    // A program takes one of its own commands only as it was typed.
    if (isByOther || (!isOwnAgent && programCommand(content))) return message;
    // An agent on another machine has other files, and reads those itself.
    if (daemon.clusterBridges?.chats.goesOnElsewhere(session.id)) return message;
    const folder = resolveSessionCwd(session.id);
    if (!folder || !existsSync(folder)) return message;

    // The user has named the file, so nothing is asked about it, whatever is in it. Only what is ruled out stays out.
    const level = policy.clampPermissionMode(overrides?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'));
    const mode: PermissionMode = level === 'yolo' ? level : 'just-vibes';
    const mayRead = async (name: string): Promise<boolean> => {
      const request = {
        sessionId: session.id,
        workspaceRoot: folder,
        riskClass: 'read' as const,
        summary: `Expand @${name} mention in prompt`,
        targetPaths: [name, assertWithinWorkspace(folder, name)],
        rawInput: { path: name },
        goodvibesHomes: [dataDir],
        mode,
        turnInputParty: { party: 'owner' as const },
      };
      for (const toolName of ['read', 'read_file']) {
        if ((await policy.evaluate({ ...request, toolName })).action === 'deny') return false;
      }
      return true;
    };
    const roomFor = async (bytes: number): Promise<number> => {
      if (!isOwnAgent) return roomForTexts(modelChoices.contextWindowOf(session));
      const model = sessionOrDefaultModel(sink, session)
        ?? (bytes > ALWAYS_FITS_BYTES ? await nativeDriver?.automaticModel().catch(() => undefined) : undefined);
      return roomForTexts(windowOf(model));
    };
    const attach: MentionedFilesOptions['attach'] = (file, path, others) => attachFromDisk(dataDir, session.id, file, path, others);
    return withMentionedFiles(message, { folder, mayRead, roomFor, attach, isOwnAgent });
  };

  const evictCachedDriver = async (sessionId: string): Promise<void> => {
    await idleDriverSessions.closeOf(sessionId);
    await nativeDriver?.evictSession(sessionId).catch(() => {});
  };
  // What a program or the agent still has of the conversation is not what stands there from now on. The turn begins at once.
  engine.setBranchListener((sessionId) => {
    void daemon.execution?.onSessionRewind(sessionId).catch(() => {});
    void idleDriverSessions.closeOf(sessionId).catch(() => {});
  });

  const projectMoves = new ProjectMoves(daemon);

  const resolveSessionWorktreePath = (projectId: string, rawWorktreePath: string): string => {
    const caller = requestPrincipalStorage.getStore();
    if (caller?.sessionId !== undefined || shouldStripHostPathsForPrincipal(caller)) throw notAllowed(whyNot(caller));
    if (isRestrictedDevicePrincipal(caller) || (caller?.kind === 'user' && caller.workspaceIds !== undefined)) {
      const proj = sink.getProject(projectId);
      if (!proj) {
        throw new Error(`Project not found: ${projectId}`);
      }
      if (!isPrincipalAllowedProject(caller, proj.id)) throw notAllowed(whyNotThat(caller));
      const contained = assertWithinWorkspace(proj.path, rawWorktreePath.trim());
      return validateWorkspacePath(contained);
    }
    return validateWorkspacePath(rawWorktreePath);
  };

  ctx.registerRpc({
    method: 'session.create',
    riskClass: 'write',
    description: 'Create a new chat session',
    inputSchema: z.object({
      projectId: z.string().min(1),
      parentSessionId: z.string().min(1).optional(),
      title: z.string().optional(),
      driverId: DriverIdSchema.optional(),
      model: z.string().optional(),
      acpAgentId: z.string().trim().min(1).max(64).optional(),
      worktreePath: z.string().optional(),
      branchName: z.string().optional(),
      permissionMode: PermissionModeSchema.optional(),
      turnInputParty: z.object({
        party: z.enum(['owner', 'other']),
        who: z.string().max(200).optional(),
      }).optional(),
      reasoningEffort: ReasoningEffortSchema.optional(),
      systemPrompt: z.string().optional(),
    }),
    handler: async (p, call) => {
      const caller = requestPrincipalStorage.getStore();
      if (!isPrincipalAllowedProject(caller, p.projectId)) throw notAllowed(whyNotThat(caller));
      if (
        isRestrictedDevicePrincipal(caller)
        && (p.systemPrompt !== undefined || p.turnInputParty !== undefined || (p.worktreePath !== undefined && shouldStripHostPathsForPrincipal(caller)))
      ) {
        throw notAllowed(whyNot(caller));
      }
      const requestedDriverId = p.driverId ?? sink.getSetting<DriverId>('drivers.default', 'native');
      assertDriverAllowedByManagedPolicy(requestedDriverId);
      const project = sink.listProjects().find((pr) => pr.id === p.projectId);
      if (!project) {
        if (sink.getProject(p.projectId)?.assistant) {
          throw new RefusedError('NO_PROJECT', 'This folder belongs to the assistant, which has one chat of its own. Write to it in that chat, or choose a project for the new one.');
        }
        throw new Error(`Project not found: ${p.projectId}`);
      }
      const safeWorktreePath = p.worktreePath !== undefined
        ? resolveSessionWorktreePath(p.projectId, p.worktreePath)
        : undefined;
      const tellWarnings = await runPreSessionHooks({
        projectId: p.projectId,
        title: p.title ?? 'New session',
        cwd: safeWorktreePath ?? project.path,
        ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        source: 'rpc',
      }, call?.signal);
      const created = engine.createSession({
        projectId: p.projectId,
        ...(p.parentSessionId !== undefined ? { parentSessionId: p.parentSessionId } : {}),
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
        ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
        ...(p.acpAgentId !== undefined ? { acpAgentId: p.acpAgentId } : {}),
      });
      // Another branch stands in for a parent that was deleted.
      const parentSessionId = created.parentSessionId ?? p.parentSessionId;
      if (parentSessionId !== undefined) {
        exposure.inherit(parentSessionId, created.id);
        policy.taintLedger.inherit(parentSessionId, created.id);
        if (isTriggerOrigin(parentSessionId)) {
          markTriggerOrigin(created.id, parentSessionId);
        }
      }
      const isOutside = created.driverId !== 'native';
      if (isOutside && p.reasoningEffort !== undefined) {
        engine.updateSession(created.id, { options: withValue(created.options, THINKING_OPTION, p.reasoningEffort) });
      }
      daemon.narrowSessionCeiling(created.id, parentSessionId, {
        ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
        ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
        ...(p.reasoningEffort !== undefined && !isOutside ? { reasoningEffort: p.reasoningEffort } : {}),
        ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
      });
      if (parentSessionId !== undefined) beginLike(daemon, created.id, parentSessionId);
      daemon.narrowSessionCeiling(created.id, undefined, linkSessionLimit(live.peerLinksStore, caller));
      if (p.acpAgentId !== undefined) {
        const curOv = engine.getSessionOverrides(created.id) ?? {};
        engine.setSessionOverrides(created.id, { ...curOv, acpAgentId: p.acpAgentId });
      }
      tellWarnings(created.id);
      return sanitizeSessionRecordForPrincipal(sink.getSession(created.id) ?? created, caller, buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'session.tightenCeiling',
    riskClass: 'write',
    description: 'Monotonically tighten a session permission ceiling and/or pin non-owner turnInputParty (never widens)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      permissionMode: PermissionModeSchema.optional(),
      turnInputParty: z.object({
        party: z.enum(['owner', 'other']),
        who: z.string().max(200).optional(),
      }).optional(),
    }),
    handler: async (p) => {
      if (p.permissionMode === undefined && p.turnInputParty === undefined) {
        throw new Error('session.tightenCeiling requires at least one of permissionMode or turnInputParty');
      }
      let evictedDriver: { readonly session: { stop: () => Promise<void> } } | undefined;
      const result = await withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
        assertSessionScope(p.sessionId);
        const existing = sink.getSession(p.sessionId);
        if (!existing) throw noSuchChat();
        if (existing.status === 'closed') {
          throw new Error(CHAT_IS_CLOSED);
        }
        const beforeOverrides = engine.getSessionOverrides(p.sessionId);
        changeLevelOf(daemon, p.sessionId, () => {
          daemon.narrowSessionCeiling(p.sessionId, undefined, {
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
          });
        });
        const afterOverrides = engine.getSessionOverrides(p.sessionId);
        // A running reply goes on at the new level. Only one that was written by the user ends when somebody else
        // writes in the session; an external program is left running, and its next turn applies that.
        if (afterOverrides?.turnInputParty?.party !== beforeOverrides?.turnInputParty?.party) {
          const active = activeDriverSessions.get(p.sessionId);
          if (active?.session.driverId === 'native') {
            activeDriverSessions.delete(p.sessionId);
            evictedDriver = active;
          }
        }
        const safeOverrides = afterOverrides
          ? {
              ...(afterOverrides.permissionMode !== undefined ? { permissionMode: afterOverrides.permissionMode } : {}),
              ...(afterOverrides.autonomyLevel !== undefined ? { autonomyLevel: afterOverrides.autonomyLevel } : {}),
              ...(afterOverrides.turnInputParty !== undefined ? { turnInputParty: afterOverrides.turnInputParty } : {}),
            }
          : null;
        const caller = requestPrincipalStorage.getStore();
        return { ok: true, overrides: await cleanRpcOutputForPrincipal(safeOverrides, caller, buildExportRedactionContext()) };
      });
      if (evictedDriver) {
        await evictedDriver.session.stop().catch(() => {});
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'session.setOverrides',
    riskClass: 'admin',
    description: 'Set owner-only per-session permissionMode, autonomyLevel, reasoningEffort, or systemPrompt overrides (never mutating global daemon settings); null takes one away',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      permissionMode: PermissionModeSchema.optional(),
      /** With null the general level counts again, and the permission mode of the chat goes along. */
      autonomyLevel: AutonomyLevelSchema.nullable().optional(),
      reasoningEffort: ReasoningEffortSchema.nullable().optional(),
      systemPrompt: z.string().nullable().optional(),
      acpAgentId: z.string().trim().min(1).max(64).nullable().optional(),
      replace: z.boolean().optional(),
      clear: z.boolean().optional(),
      forRun: RunIdSchema.optional(),
    }),
    // Neither a running reply nor an external program is stopped: a level counts from the agent's next action, the
    // rest from the next turn (turn-pipeline.ts).
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => daemon.runLoans.lend(p.forRun, [
      ...(p.permissionMode !== undefined || p.autonomyLevel !== undefined ? ['level'] : []),
      ...(['reasoningEffort', 'systemPrompt'] as const).filter((name) => p[name] !== undefined),
    ].map((name) => ({ sessionId: p.sessionId, name })), async () => {
      assertSessionScope(p.sessionId);
      const existing = sink.getSession(p.sessionId);
      if (!existing) throw noSuchChat();
      if (existing.status === 'closed') {
        throw new Error(CHAT_IS_CLOSED);
      }
      if (
        !p.clear
        && p.permissionMode !== undefined
        && p.autonomyLevel !== undefined
        && (p.autonomyLevel === null || autonomyLevelToPermissionMode(p.autonomyLevel) !== p.permissionMode)
      ) {
        throw new Error(
          `Conflicting session override: permissionMode="${p.permissionMode}" does not match autonomyLevel="${p.autonomyLevel}"`,
        );
      }
      const previous = engine.getSessionOverrides(p.sessionId);
      const preservedOtherParty =
        previous?.turnInputParty?.party === 'other' ? previous.turnInputParty : undefined;
      const isNonOwnerSession = preservedOtherParty !== undefined;
      changeLevelOf(daemon, p.sessionId, () => {
        let deletedCeiling = false;
        if (p.clear) {
          if (isNonOwnerSession) {
            intersectAndWriteNonOwnerSessionCeiling(sink, p.sessionId, {
              previousMode: previous?.permissionMode,
              previousAutonomy: previous?.autonomyLevel,
            });
          } else {
            deleteSessionCeiling(sink, p.sessionId);
            deletedCeiling = true;
          }
          engine.setSessionOverrides(
            p.sessionId,
            preservedOtherParty ? { turnInputParty: preservedOtherParty } : undefined,
          );
        } else {
          const { permissionMode, autonomyLevel, reasoningEffort, systemPrompt, acpAgentId, ...rest } = (p.replace ? undefined : previous) ?? {};
          const level = p.autonomyLevel ?? undefined;
          const effectiveMode = p.permissionMode !== undefined
            ? policy.clampPermissionMode(p.permissionMode)
            : level && policy.clampPermissionMode(autonomyLevelToPermissionMode(level));
          const effectiveAutonomy = level
            ? policy.clampAutonomyLevel(level)
            : p.permissionMode && policy.clampAutonomyLevel(permissionModeToAutonomyLevel(p.permissionMode));
          // null takes away what was chosen before.
          const chosen = <T,>(asked: T | null | undefined, before: T | undefined): T | undefined => (asked === undefined ? before : asked ?? undefined);
          const nextMode = p.autonomyLevel === null ? undefined : effectiveMode ?? permissionMode;
          const nextLevel = p.autonomyLevel === null ? undefined : effectiveAutonomy ?? autonomyLevel;
          const nextEffort = chosen<string>(p.reasoningEffort, reasoningEffort);
          const nextPrompt = chosen(p.systemPrompt, systemPrompt);
          const nextAgent = chosen(p.acpAgentId, acpAgentId);
          const next = {
            ...rest,
            ...(preservedOtherParty ? { turnInputParty: preservedOtherParty } : {}),
            ...(nextMode !== undefined ? { permissionMode: nextMode } : {}),
            ...(nextLevel !== undefined ? { autonomyLevel: nextLevel } : {}),
            ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
            ...(nextPrompt !== undefined ? { systemPrompt: nextPrompt } : {}),
            ...(nextAgent !== undefined ? { acpAgentId: nextAgent } : {}),
          };
          engine.setSessionOverrides(p.sessionId, Object.keys(next).length > 0 ? next : undefined);
          // Owner explicit permissionMode/autonomyLevel overrides replace the ceiling, except on a
          // channel session, whose ceiling they only intersect downward (never deleting or widening).
          if ((effectiveMode !== undefined || p.autonomyLevel === null) && !isNonOwnerSession) {
            deleteSessionCeiling(sink, p.sessionId);
            deletedCeiling = true;
          } else if (isNonOwnerSession) {
            intersectAndWriteNonOwnerSessionCeiling(sink, p.sessionId, {
              effectiveMode,
              effectiveAutonomy,
              previousMode: previous?.permissionMode,
              previousAutonomy: previous?.autonomyLevel,
            });
          }
        }
        if (!deletedCeiling) {
          reclampSessionCeilingForLiveGlobal(sink, engine, policy, p.sessionId);
        }
      });
      return { ok: true, previous: previous ?? null, now: engine.getSessionOverrides(p.sessionId) ?? null };
    })),
  });

  ctx.registerRpc({
    method: 'session.update',
    riskClass: 'write',
    description: 'Update session title, place in the list (pinned, archived), project, driver, model with its options, or worktree',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      title: z.string().trim().min(1, 'A chat needs a title, which can\'t be empty').optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
      /** Moves the chat to another project, whose folder it works in from then on. One at work moves when that is done, as `notice` says. */
      projectId: z.string().min(1).optional(),
      driverId: DriverIdSchema.optional(),
      model: z.string().nullable().optional(),
      /** Gives the chat the model that new chats begin with, in place of `model`. */
      defaultModel: z.literal(true).optional(),
      /** What changes for the model, by the ids `drivers.models` gives; `null` leaves it to the program. */
      options: z.array(z.object({
        id: z.string().min(1),
        value: z.union([z.string(), z.boolean(), z.null()]),
      })).optional(),
      acpAgentId: z.string().trim().min(1).max(64).nullable().optional(),
      worktreePath: z.string().optional(),
      branchName: z.string().optional(),
    }),
    handler: async ({ pinned, archived, projectId, ...p }) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      if (projectId !== undefined) {
        if (caller?.sessionId !== undefined) throw notAllowed(whyNot(caller));
        if (!isPrincipalAllowedProject(caller, projectId)) throw notAllowed(whyNotThat(caller));
      }
      if (pinned !== undefined || archived !== undefined) engine.placeSession(p.sessionId, { pinned, archived });
      const aboutMove = projectId === undefined ? undefined : await projectMoves.move(p.sessionId, projectId);
      const existing = sink.getSession(p.sessionId);
      if (!existing) throw noSuchChat();
      const isPlacedOnly = (pinned ?? archived ?? projectId) !== undefined && Object.values(p).filter((value) => value !== undefined).length === 1;
      if (isPlacedOnly) {
        return { ...sanitizeSessionRecordForPrincipal(existing, caller, buildExportRedactionContext()), ...(aboutMove ? { notice: aboutMove } : {}) };
      }
      if (existing.status === 'closed') {
        throw new Error(CHAT_IS_CLOSED);
      }
      if (p.worktreePath !== undefined && (caller?.sessionId !== undefined || shouldStripHostPathsForPrincipal(caller))) {
        throw notAllowed(whyNot(caller));
      }
      // A reply ends as it began; another program or model starts with the next message.
      const isAnswering = existing.status !== 'idle' || Boolean(existing.activeTurnId);
      if (p.worktreePath !== undefined && isAnswering) {
        throw new Error('This chat works in its folder right now. Choose another one when the reply is over.');
      }
      if (p.driverId !== undefined) {
        assertDriverAllowedByManagedPolicy(p.driverId);
      }
      let safeWorktreePath: string | undefined;
      if (p.worktreePath !== undefined) {
        safeWorktreePath = resolveSessionWorktreePath(existing.projectId, p.worktreePath);
      }
      // Another program or ACP agent has models of its own: it starts with the one last picked for it.
      const nextDriverId = p.driverId ?? existing.driverId;
      const before = modelChoices.programOf(existing);
      // The name of an ACP agent's model can hold the agent, which then answers. Without one it is a model of the agent the chat has.
      const named = nextDriverId === 'acp' && p.acpAgentId === undefined ? acpSelection(p.model ?? undefined) : {};
      const programChanges = nextDriverId !== existing.driverId
        || (nextDriverId === 'acp' && (p.acpAgentId !== undefined || (named.acpAgentId !== undefined && named.acpAgentId !== before.acpAgentId)));
      const nextAgentId = p.acpAgentId ?? named.acpAgentId ?? (programChanges ? undefined : before.acpAgentId);
      const nextModel = p.defaultModel || (programChanges && (p.model === undefined || (named.acpAgentId !== undefined && !named.model)))
        ? engine.rememberedModel(nextDriverId, nextAgentId) ?? null
        : p.model !== undefined && p.acpAgentId === undefined && nextDriverId === 'acp' && nextAgentId && !named.acpAgentId
          ? acpModel(nextAgentId, p.model ?? undefined)
          : p.model;
      const moved = programChanges || nextModel !== undefined
        ? modelChoices.move(existing, {
            driverId: nextDriverId,
            model: (nextModel === undefined ? existing.model : nextModel) ?? undefined,
            acpAgentId: nextAgentId,
          })
        : undefined;
      const updated = engine.updateSession(p.sessionId, {
        ...p,
        options: moved && !sameValues(moved.options, existing.options) ? moved.options : undefined,
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
      });
      const chosen = p.model?.trim();
      // A sign-in for one chat doesn't see which models were chosen, so what it chooses doesn't count either.
      if (chosen && chosen.toLowerCase() !== 'auto' && nextDriverId === 'native' && !isSessionScopedPrincipal(caller)) noteChosenModel(daemon, chosen);
      if (p.title !== undefined && updated.title !== existing.title) {
        // One that does not run, or cannot be told, gets the title with its next start or message.
        void activeDriverSessions.get(p.sessionId)?.session.setTitle?.(updated.title).catch(() => {});
      }
      const acpAgentId = p.acpAgentId === undefined && (programChanges || named.acpAgentId !== undefined) ? null : p.acpAgentId;
      if (acpAgentId !== undefined) {
        const prevOv = engine.getSessionOverrides(p.sessionId) ?? {};
        const { acpAgentId: _prevAcp, ...restOv } = prevOv;
        const nextOv = acpAgentId === null ? restOv : { ...restOv, acpAgentId };
        engine.setSessionOverrides(p.sessionId, Object.keys(nextOv).length > 0 ? nextOv : undefined);
      }
      // An outside program is left as it is: the next message starts what the session needs then.
      if (
        !isAnswering
        && (p.worktreePath !== undefined || p.driverId !== undefined || nextModel === null || p.acpAgentId !== undefined)
        && activeDriverSessions.get(p.sessionId)?.session.driverId === 'native'
      ) {
        await idleDriverSessions.closeOf(p.sessionId);
      }
      let result = updated;
      if (p.options) {
        result = engine.updateSession(p.sessionId, { options: modelChoices.choose(updated, p.options) });
        const { reasoningEffort, ...restOv } = engine.getSessionOverrides(p.sessionId) ?? {};
        if (reasoningEffort !== undefined && p.options.some(({ id }) => id === THINKING_OPTION)) {
          engine.setSessionOverrides(p.sessionId, Object.keys(restOv).length > 0 ? restOv : undefined);
        }
      }
      return {
        ...sanitizeSessionRecordForPrincipal(result, caller, buildExportRedactionContext()),
        ...(aboutMove ?? moved?.notice ? { notice: [aboutMove, moved?.notice].filter(Boolean).join(' ') } : {}),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.search',
    riskClass: 'read',
    description: 'Search sessions and message transcripts across the workspace',
    inputSchema: z.object({
      query: z.string(),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
      /** One entry for each chat with the number of its messages that match. Apps up to 4.4.0 ask for messages. */
      byChat: z.literal(true).optional(),
    }),
    handler: async (p, call) => {
      const caller = requestPrincipalStorage.getStore();
      const leftOut = looksIn(sink.db);
      if (p.byChat) {
        const search = { query: p.query, limit: p.limit ?? 50, offset: p.offset ?? 0, sessionIds: getPrincipalAllowedSessionIds(caller, sink), leftOut };
        if (!isRestrictedDevicePrincipal(caller)) return sink.searchChats(search, call?.signal);
        const exportCtx = buildExportRedactionContext();
        return findCleanedChats(sink, search, (text) => cleanValue(text, exportCtx), call?.signal);
      }
      const rawResults = await sink.searchSessionsAndMessagesAsync(p.query, p.limit ?? 50);
      const exportCtx = buildExportRedactionContext();
      const looks = new Set(leftOut);
      const counts = (s: SessionRecord): boolean => !looks.has(s.id) && isPrincipalAllowedSession(caller, s);
      const filteredSessions = rawResults.sessions
        .filter(counts)
        .map((s) => sanitizeSessionRecordForPrincipal(s, caller, exportCtx));
      const allowedSids = new Set(sink.listSessions().filter(counts).map((s) => s.id));
      const scopedResults = {
        sessions: filteredSessions,
        messages: rawResults.messages.filter((m) => allowedSids.has(m.sessionId)),
      };
      if (isRestrictedDevicePrincipal(caller)) {
        const redacted = await cleanRpcOutputForPrincipal(scopedResults, caller, exportCtx);
        const tokens = foldedSearchTerms(p.query);
        if (tokens.length === 0) return redacted;
        const matchesAllTokens = (text: string): boolean => holdsEveryTerm(foldSearchText(text), tokens);
        return {
          sessions: redacted.sessions.filter((s) => matchesAllTokens(s.title)),
          messages: redacted.messages.filter(
            (m) =>
              matchesAllTokens(m.sessionTitle)
              || matchesAllTokens(m.message.content)
              || (m.message.thinking ? matchesAllTokens(m.message.thinking) : false),
          ),
        };
      }
      return scopedResults;
    },
  });

  /** Copies a session up to a message, with null none of them. `call` can be stopped until the copy is there. */
  const forkSession = async (
    source: SessionRecord,
    copy: { readonly title?: string | undefined; readonly upToMessageId?: string | null | undefined },
    call: RpcCall | undefined,
  ): Promise<SessionRecord> => {
    const stop = call?.signal;
    stop?.throwIfAborted();
    const tellWarnings = await runPreSessionHooks({
      projectId: source.projectId,
      title: copy.title ?? `${source.title} (fork)`,
      cwd: resolveSessionCwd(source.id),
      driverId: source.driverId,
      ...(source.model !== undefined ? { model: source.model } : {}),
      source: 'fork',
    }, stop);
    const make = async (): Promise<SessionRecord> => {
      let copyId: string | undefined;
      const furnish = (sessionId: string) => {
        copyId = sessionId;
        return copyWorkingCopies(dataDir, source.id, sessionId, stop);
      };
      try {
        return await engine.forkSession(source.id, { ...copy, stop, furnish });
      } catch (err) {
        if (copyId !== undefined) await removeWorkingCopies(dataDir, copyId).catch(() => {});
        throw err;
      }
    };
    const forked = await orAborted(leftCalls.copied(source.id, make), stop);
    call?.goesThrough();
    // At once, before anything can happen in the copy.
    exposure.inherit(source.id, forked.id);
    policy.taintLedger.inherit(source.id, forked.id);
    if (isTriggerOrigin(source.id)) {
      markTriggerOrigin(forked.id, source.id);
    }
    daemon.narrowSessionCeiling(forked.id, source.id, linkSessionLimit(live.peerLinksStore, requestPrincipalStorage.getStore()));
    await linkSeenFiles(dataDir, source.id, forked.id);
    tellWarnings(forked.id);
    return forked;
  };

  ctx.registerRpc({
    method: 'session.fork',
    riskClass: 'write',
    description: 'Fork an existing session into a new branch session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      title: z.string().optional(),
      upToMessageId: z.string().optional(),
    }),
    handler: async (p, call) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const source = sink.getSession(p.sessionId);
      if (!source) throw noSuchChat();
      const forked = await forkSession(source, p, call);
      return sanitizeSessionRecordForPrincipal(forked, requestPrincipalStorage.getStore(), buildExportRedactionContext());
    }, call?.signal),
  });

  /**
   * Makes a session ready to lose everything after a message, with null all of it, which the caller then does without a wait.
   * No turn may begin in it until then. Gives what became of the files that were to be restored.
   */
  const readyToRewind = async (
    { sessionId, upToMessageId, restoreWorkspace }: { readonly sessionId: string; readonly upToMessageId: string | null; readonly restoreWorkspace?: boolean | undefined },
  ): Promise<(TurnFilesBack & { readonly onlyFiles?: string }) | undefined> => {
    const caller = requestPrincipalStorage.getStore();
    if (restoreWorkspace === true && caller && !isAdminPrincipal(caller)) throw notAllowed(whyNot(caller));
    const targetSession = sink.getSession(sessionId);
    if (!targetSession) throw noSuchChat();
    if (targetSession.status !== 'idle' || targetSession.activeTurnId) {
      throw new Error(whyNotIdle(targetSession));
    }
    const priorMsgs = sink.listMessages(sessionId);
    const anchorIdx = upToMessageId === null ? -1 : priorMsgs.findIndex((m) => m.id === upToMessageId);
    if (upToMessageId !== null && anchorIdx < 0) throw noSuchMessage();
    // What an agent did on another machine has changed nothing here.
    const files = restoreWorkspace ? checkpointAfter(priorMsgs, anchorIdx + 1, turnsElsewhere(priorMsgs)) : undefined;
    const restored = files && await daemon.execution?.restoreTurnCheckpoints({ sessionId, ...files });
    // What a program or the agent still has of the conversation is not what stands there from now on
    await daemon.execution?.onSessionRewind(sessionId);
    await evictCachedDriver(sessionId);
    const isEnding = live.daemonStopped || sink.isClosed();
    const onlyFiles = whyOnlyFiles(sink, sessionId, isEnding);
    if (onlyFiles && restored?.workspaceRestored) return { ...restored, onlyFiles };
    if (isEnding) throw new Error('GoodVibes is stopping.');
    if (onlyFiles) throw new Error(`${onlyFiles}.`);
    return restored;
  };

  ctx.registerRpc({
    method: 'session.rewind',
    riskClass: 'write',
    description: 'Take a chat back to one of its messages, or with clearAll to before its first one, optionally with the files as they were then. '
      + 'The messages it shows after that are removed, except those that another of its branches goes through: keptMessages says how many. Other branches stay as they are',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      upToMessageId: z.string().min(1).optional(),
      clearAll: z.boolean().optional(),
      restoreWorkspace: z.boolean().optional(),
    }).refine(
      (val) => Boolean(val.upToMessageId) !== Boolean(val.clearAll === true),
      { message: 'Provide exactly one of upToMessageId or clearAll: true' },
    ),
    handler: async (p, call) => whereItIs(daemon, 'session.rewind', p, call?.signal, () => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const { sessionId, upToMessageId = null, restoreWorkspace } = p;
      assertStillHere(daemon, sessionId);
      return engine.whileNoTurnBegins(sessionId, () => readyToRewind({ sessionId, upToMessageId, restoreWorkspace }), (restored) => {
        assertStillHere(daemon, sessionId);
        const shown = sink.listMessages(sessionId).length;
        const removedMessages = restored?.onlyFiles ? 0 : engine.takeBackTo(sessionId, upToMessageId);
        const keptMessages = shown - sink.listMessages(sessionId).length - removedMessages;
        return {
          ok: true,
          removedMessages,
          ...(keptMessages > 0 ? { keptMessages } : {}),
          workspaceRestored: false,
          ...restored,
        };
      });
    })),
  });

  ctx.registerRpc({
    method: 'session.export',
    riskClass: 'read',
    description: "Export a session as Markdown or JSON, without the owner's home folder, user name and profile unless redactForExport is false",
    inputSchema: z.object({
      sessionId: z.string().min(1),
      format: z.enum(['markdown', 'json']).optional(),
      redactForExport: z.boolean().optional(),
    }),
    handler: async (p, call) => {
      const stop = call?.signal;
      assertSessionScope(p.sessionId);
      const principal = requestPrincipalStorage.getStore();
      const detail = await sink.getSessionDetailAsync(p.sessionId, undefined, stop);
      if (!detail) throw noSuchChat();
      const forceExportRedaction = isRestrictedDevicePrincipal(principal) || principal?.kind === 'device' || p.redactForExport !== false;
      const exportCtx = buildExportRedactionContext();
      if ((p.format ?? 'markdown') === 'json') {
        const clean = await doInSteps(sanitizeSessionDetailForPrincipal(detail, principal, exportCtx, forceExportRedaction), stop);
        return { format: 'json', content: await doInSteps(chatAsJson(clean), stop) };
      }
      const sanitize = function* (text: string): Generator<void, string> {
        return forceExportRedaction ? yield* redactExportInSteps(text, exportCtx) : text;
      };
      return { format: 'markdown', content: await doInSteps(chatAsMarkdown(detail, sanitize), stop) };
    },
  });

  ctx.registerRpc({
    method: 'session.delete',
    riskClass: 'write',
    description: 'Delete a session (preserving managed worktrees with uncommitted changes or unmerged commits unless forceDeleteWorktree is true)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      forceDeleteWorktree: z.boolean().optional(),
      worktreePath: z.string().trim().min(1).optional(),
      branchName: z.string().trim().min(1).optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      if ((p.worktreePath || p.forceDeleteWorktree) && caller && !isAdminPrincipal(caller)) {
        throw notAllowed(`A worktree with unmerged work can't be thrown away from here. ${whyNot(caller)}`);
      }
      const existingBeforeDelete = sink.getSession(p.sessionId);
      // A worktree can be left of a chat that is deleted already.
      if (!existingBeforeDelete && !p.worktreePath) throw noSuchChat();
      const existingWorkspacesBeforeDelete = sink.listSessionWorkspaces(p.sessionId);
      const existingProject = existingBeforeDelete && sink.getProject(existingBeforeDelete.projectId);
      const preDeleteCwd = existingBeforeDelete?.worktreePath ?? existingProject?.path;
      if (preDeleteCwd) {
        sessionCwdCache.set(p.sessionId, preDeleteCwd);
      }
      engine.deleteSession(p.sessionId);
      deleteSessionCeiling(sink, p.sessionId);
      delegatedChildSessions.delete(p.sessionId);
      delegationDepth.delete(p.sessionId);
      triggerOriginSessions.delete(p.sessionId);
      deleteSessionProvenance(p.sessionId);
      pausedFleetSessions.delete(p.sessionId);
      await evictCachedDriver(p.sessionId);
      const cleanup = await daemon.execution?.cleanupSessionResources(
        p.sessionId,
        existingBeforeDelete,
        existingWorkspacesBeforeDelete,
        {
          forceDeleteWorktree: p.forceDeleteWorktree,
          ...(p.worktreePath ? { worktreePath: p.worktreePath } : {}),
          ...(p.branchName ? { branchName: p.branchName } : {}),
        },
      );
      if (cleanup && cleanup.preservedWorktrees.length > 0) {
        const primary = cleanup.preservedWorktrees[0]!;
        const extraCount = cleanup.preservedWorktrees.length - 1;
        const extraNote = extraCount === 0 ? '' : extraCount === 1 ? ' Another worktree of the chat stays as well.' : ` ${extraCount} other worktrees of the chat stay as well.`;
        const branchNote = primary.branchName ? ` on the branch "${primary.branchName}"` : '';
        const why = primary.lost.length > 0 ? `this is only there: ${primary.lost.join('; ')}` : `it has ${primary.reason}`;
        const warning = `The chat is deleted. Its worktree ${primary.worktreePath}${primary.why ? ` stays. ${primary.why}` : `${branchNote} stays, because ${why}.`}${extraNote}`;
        return {
          ok: true,
          deleted: true,
          worktreePreserved: true,
          worktreeRemoved: false,
          worktreePath: primary.worktreePath,
          ...(primary.branchName ? { branchName: primary.branchName } : {}),
          dirtyFilesCount: primary.dirtyFilesCount,
          unmergedCommitsCount: primary.unmergedCommitsCount,
          preservedWorktrees: cleanup.preservedWorktrees,
          warning,
        };
      }
      const removedPaths = cleanup?.removedWorktreePaths ?? [];
      return {
        ok: true,
        deleted: true,
        ...(removedPaths.length > 0 ? { worktreeRemoved: true, removedWorktreePaths: removedPaths } : {}),
      };
    }),
  });

  /** Of these agents that a chat has started, those whose session isn't here, while the assistant can have them on another machine. */
  const agentsElsewhere = (sessionId: string, agentIds: readonly string[]): string[] => (
    !live.assistantAgents || live.assistant?.isChat(sessionId) !== true || isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())
      ? [] : [...new Set(agentIds)].filter((id) => !sink.getSession(id)));

  ctx.registerRpc({
    method: 'session.detail',
    riskClass: 'read',
    description: 'Fetch session messages, queued follow-ups, and checkpoints',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      /** Only the newest messages, up to about this many characters. */
      maxChars: z.number().int().positive().optional(),
      /** With `maxChars`: only messages before this one, without queue and checkpoints. */
      before: z.string().min(1).optional(),
      /** Without the contents of large files, which `session.file` has. */
      filesLater: z.boolean().optional(),
      /** The same, with a size of its own: how much of the files of each message comes along, in characters of base64. */
      filesUpTo: z.number().int().nonnegative().optional(),
      /** What the app has of the texts already. Of one that begins like that it gets the rest. */
      held: z.array(MessageMarksSchema).optional(),
      /** The app keeps the answer, and has given its events this name. They bring none of these texts once more. */
      stream: z.string().min(1).optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const detail = await sink.getSessionDetailAsync(
        p.sessionId,
        p.maxChars !== undefined ? { maxChars: p.maxChars, before: p.before } : undefined,
      );
      if (!detail) throw noSuchChat();
      if (p.before === undefined) {
        programAdditions.lookLater(p.sessionId);
        leftCalls.lookLater(p.sessionId);
        checkpointLists.lookLater(p.sessionId);
        if (p.stream && caller) auth.eventStreams.loads(caller, p.stream, detail);
      }
      const suggestion = nextMessages.after(p.sessionId, detail.messages.at(-1)?.id);
      const activity = programActivities.of(p.sessionId);
      const wait = detail.session.status === 'suspended' ? sink.getActiveSuspension(p.sessionId) : undefined;
      const elsewhere = agentsElsewhere(p.sessionId, detail.messages.flatMap(startedSessions));
      const shown = await doInSteps(sanitizeSessionDetailForPrincipal(
        {
          ...detail,
          ...(elsewhere.length > 0 ? { agents: [...detail.agents ?? [], ...live.assistantAgents!.runsElsewhere(elsewhere)] } : {}),
          messages: await withFiles(p.sessionId, detail.messages, p),
          queued: await withFiles(p.sessionId, detail.queued, p),
          ...(suggestion ? { suggestion } : {}),
          ...(activity ? { activity } : {}),
          ...(wait ? {
            wait: {
              suspensionId: wait.id,
              reason: wait.reason,
              ...(wait.wakeAt !== undefined ? { wakeAt: wait.wakeAt } : {}),
              ...(wait.signalName !== undefined ? { signalName: wait.signalName } : {}),
              suspendedAt: wait.createdAt,
            },
          } : {}),
          // Part of the settings, which these callers do not see.
          ...(isRestrictedDevicePrincipal(caller) ? {} : {
            programServers: [...programServers.list()],
            programAccounts: [...programAccounts.list()],
          }),
        },
        caller,
        buildExportRedactionContext(),
      ));
      return p.held?.length ? withoutHeldTexts(shown, p.held) : shown;
    },
  });

  ctx.registerRpc({
    method: 'session.checkpoints',
    riskClass: 'read',
    description: 'List the checkpoints of a session that Git still has, the newest first',
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async ({ sessionId }) => {
      assertSessionScope(sessionId);
      if (!sink.getSession(sessionId)) throw noSuchChat();
      await checkpointLists.look(sessionId);
      return { checkpoints: sanitizeCheckpointsForPrincipal(sink.listCheckpoints(sessionId), requestPrincipalStorage.getStore(), buildExportRedactionContext()) };
    },
  });

  ctx.registerRpc({
    method: 'session.reply',
    riskClass: 'read',
    description: 'Fetch one reply as it is now, for an app that lacks some of its text',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      messageId: z.string().min(1),
      /** What the app has of its texts. Of one that begins like that it gets the rest. */
      held: ReplyMarksSchema.optional(),
      /** As in `session.detail`. */
      filesLater: z.boolean().optional(),
      filesUpTo: z.number().int().nonnegative().optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const message = sink.getMessage(p.messageId);
      if (message?.sessionId !== p.sessionId) throw new Error(`This session has no such message: ${p.messageId}`);
      const cursor = sink.getCurrentSeq();
      const [whole = message] = await withFiles(p.sessionId, [message], p);
      const reply = { cursor, message: whole };
      const shown = await doInSteps(sanitizeReplyForPrincipal(reply, requestPrincipalStorage.getStore(), buildExportRedactionContext()));
      return p.held ? withoutHeld(shown, p.held) : shown;
    },
  });

  ctx.registerRpc({
    method: 'session.gone',
    riskClass: 'read',
    description: 'Say which of these sessions were deleted here',
    inputSchema: z.object({ sessionIds: z.array(z.string().min(1)).max(500) }),
    handler: async ({ sessionIds }) => goneChats(daemon, sessionIds),
  });

  ctx.registerRpc({
    method: 'session.file',
    riskClass: 'read',
    description: 'Fetch the contents of a file in a message that came without them',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      messageId: z.string().min(1),
      fileId: z.string().min(1),
      /** Where to go on, as `nextOffset` said, in a file that comes in pieces (`storedAs`). */
      offset: z.number().int().nonnegative().optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const message = sink.getMessage(p.messageId);
      const file = message?.sessionId === p.sessionId ? message.attachments?.find((a) => a.id === p.fileId) : undefined;
      if (file === undefined || (file.dataBase64 === undefined && file.storedAs === undefined)) throw new Error(`This message has no such file: ${p.fileId}`);
      // As it is, for everybody: a file with something cut out of its bytes is broken.
      const { dataBase64 } = p.offset ? file : await withContent(dataDir, p.sessionId, file);
      if (dataBase64 !== undefined) return { dataBase64 };
      if (p.sessionId === ASSISTANT_CHAT_ID) daemon.live.assistantPlace?.files.assertHere(file);
      return readPiece(dataDir, p.sessionId, file, p.offset ?? 0);
    },
  });

  ctx.registerRpc({
    method: 'session.addFile',
    riskClass: 'write',
    description: 'Send one piece of a file that is too large to stand in a message; the answer to the last one names it for `attachments`',
    inputSchema: FilePieceSchema.extend({ sessionId: z.string().min(1) }),
    handler: async ({ sessionId, ...piece }) => {
      assertSessionScope(sessionId);
      const session = sink.getSession(sessionId);
      if (!session) throw noSuchChat();
      if (session.status === 'closed') throw new Error(CHAT_IS_CLOSED);
      return addPiece(dataDir, sessionId, piece);
    },
  });

  /** The outside program that answers the session and its commands; `undefined` for GoodVibes' own agent. */
  const outsideProgram = async (session: SessionRecord): Promise<{
    readonly driverId: DriverId;
    readonly acpAgentId: string | undefined;
    readonly program: string;
    readonly commands: readonly DriverCommand[] | undefined;
    /** Only an ACP agent or Antigravity may be without a way to shorten its conversation, or not known to have one. */
    readonly canCompact: boolean;
  } | undefined> => {
    const cwd = resolveSessionCwd(session.id) ?? process.cwd();
    const { driver } = await resolveTurnDriver(daemon, {
      sessionDriverId: session.driverId,
      model: session.model,
      prompt: '',
      sessionId: session.id,
      cwd,
    });
    if (driver.id === 'native') return undefined;
    const acpAgentId = driver.id === 'acp'
      ? engine.getSessionOverrides(session.id)?.acpAgentId ?? acpSelection(session.model).acpAgentId
      : undefined;
    const commands = idleDriverSessions.commandsOf(session.id, cwd, driver.id, acpAgentId);
    return {
      driverId: driver.id,
      acpAgentId,
      program: programAsking(driver.id),
      commands,
      canCompact: commands?.some(({ name }) => name === COMPACT_COMMAND.name) ?? (driver.id !== 'acp' && driver.id !== 'antigravity'),
    };
  };

  ctx.registerRpc({
    method: 'session.commands',
    riskClass: 'read',
    description: 'List the commands of the outside program that answers a session, which it takes as `/name` at the start of a message',
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const session = sink.getSession(p.sessionId);
      if (!session) throw noSuchChat();
      const outside = await outsideProgram(session);
      return outside ? { program: outside.program, commands: outside.commands ?? [], shortensItself: outside.canCompact } : { commands: [] };
    },
  });

  ctx.registerRpc({
    method: 'session.toolOutputs',
    riskClass: 'read',
    description: 'Fetch what the tool calls of one turn gave back, such as command output, file text and diffs',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      turnId: z.string().min(1),
      callIds: z.array(z.string().min(1)).min(1).max(64),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const outputs = await daemon.clusterBridges?.toolOutputs(p.sessionId, p.turnId, p.callIds) ?? sink.getToolOutputs(p.sessionId, p.turnId, p.callIds);
      return cleanRpcOutputForPrincipal(
        {
          outputs: outputs.map(({ callId, text }) => ({
            callId,
            text: toolTextForPeople(text),
          })),
        },
        requestPrincipalStorage.getStore(),
        buildExportRedactionContext(),
      );
    },
  });

  const attachmentInput = z.object({
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    attachmentId: z.string().min(1),
  });
  const attachmentOf = (p: z.infer<typeof attachmentInput>): AttachmentRecord => {
    const message = sink.getMessage(p.messageId);
    const file = message?.sessionId === p.sessionId ? message.attachments?.find(({ id }) => id === p.attachmentId) : undefined;
    if (!file?.dataBase64 && !file?.storedAs) throw new Error('This file is no longer attached to the message.');
    return file;
  };

  ctx.registerRpc({
    method: 'session.attachedPicture',
    riskClass: 'read',
    description: 'Fetch one page of a picture attached to a message as PNG or JPEG, for clients that cannot show its kind',
    inputSchema: attachmentInput.extend({ page: z.number().int().positive().optional() }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      return pictureToShow(dataDir, p.sessionId, attachmentOf(p), p.page ?? 1);
    },
  });

  ctx.registerRpc({
    method: 'session.attachedPdf',
    riskClass: 'read',
    description: 'Say how large the pages of a PDF attached to a message are, or draw one of them, or fetch the words on some with their places',
    inputSchema: attachmentInput.extend(PDF_QUESTION),
    handler: async (p, call) => {
      assertSessionScope(p.sessionId);
      return answerAboutPdf(await shownFile(dataDir, p.sessionId, `${p.messageId}\n${p.attachmentId}`, () => attachmentOf(p)), p, call?.signal);
    },
  });

  ctx.registerRpc({
    method: 'session.agentRuns',
    riskClass: 'read',
    description: 'Fetch the work of agents and workflow steps the replies of a session started',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      agentIds: z.array(z.string().min(1)).min(1).max(64),
      onlyElsewhere: z.literal(true).optional().describe('Only how those stand that work on another computer, as it is known here, without what they have done'),
    }),
    handler: async (p, call) => {
      assertSessionScope(p.sessionId);
      const elsewhere = agentsElsewhere(p.sessionId, p.agentIds);
      if (p.onlyElsewhere) return { agents: elsewhere.length > 0 ? live.assistantAgents!.runsElsewhere(elsewhere) : [] };
      const runs = p.agentIds.length > elsewhere.length ? sink.getAgentRuns(p.sessionId, p.agentIds) : [];
      if (elsewhere.length > 0) runs.push(...await live.assistantAgents!.workElsewhere(elsewhere, call?.signal));
      return { agents: await sanitizeAgentRunsForPrincipal(runs, requestPrincipalStorage.getStore(), buildExportRedactionContext()) };
    },
  });

  ctx.registerRpc({
    method: 'session.note',
    riskClass: 'write',
    description: 'Keep text the app showed in a session, such as a notice, an error or the output of a ! command',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      id: z.string().min(1).max(128),
      text: z.string().min(1),
      tone: z.enum(['plain', 'error']),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      if (!sink.getSession(p.sessionId)) throw noSuchChat();
      engine.addNote(p);
      return { ok: true };
    },
  });

  /** The files of a new message. One sent again in a branch can have files that only the session it came from has. */
  const filesOf = (p: { readonly sessionId: string; readonly attachments?: readonly AttachmentRecord[] | undefined }): Promise<AttachmentRecord[] | undefined> => {
    const caller = requestPrincipalStorage.getStore();
    return storedFiles(dataDir, p.sessionId, p.attachments, !isRestrictedDevicePrincipal(caller) && caller?.sessionId === undefined);
  };

  /** One of the own commands of an outside program needs a turn to itself, so it comes after the running one. */
  const isOwnCommand = (sessionId: string, content: string): boolean => {
    const program = activeDriverSessions.get(sessionId)?.session;
    const typed = program && program.driverId !== 'native' ? programCommand(content) : undefined;
    return typed !== undefined && program?.commands?.()?.some(({ name }) => name === typed.name) === true;
  };

  /**
   * Refuses a message that can't be sent, and makes the others ready. `send` then sends it without a wait: there or in a
   * copy of the session, and with a place in the place of all that comes after that message.
   */
  const readyToSend = async (
    session: SessionRecord,
    message: {
      readonly content: string;
      readonly attachments?: readonly AttachmentRecord[] | undefined;
      readonly messageId?: string | undefined;
      readonly happened?: MessageRecord['happened'];
    },
  ) => {
    if (!/\S/.test(message.content)) throw new Error('Message content cannot be empty');
    await assertSessionTurnDriverAllowed(session, message.content);
    const files = await filesOf({ sessionId: session.id, attachments: message.attachments });
    reclampSessionCeilingForLiveGlobal(sink, engine, policy, session.id);
    const { content, attachments } = await withFilesNamed(session, message.content, files);
    // For who sends it without seeing the message afterwards, as `goodvibes run` does.
    const filesNotWhole = sentParts(content).files
      .flatMap(({ name, isCut, missing }) => (isCut || missing !== undefined ? [{ name, isCut, missing }] : []));
    const send = (sessionId: string, place: Pick<NonNullable<Parameters<typeof engine.sendMessage>[2]>, 'after' | 'beginsBranch'> = {}) => {
      if (!message.happened) offerToPurchase(sessionId, message.content);
      const paused = pausedFleetSessions.has(sessionId);
      if (!paused) fleet.clearSessionTerminated(sessionId);
      const { happened, messageId = randomUUID() } = message;
      if (!happened) noteByUser(sessionId, messageId);
      const sent = nextMessages.typedBy(engine.sendMessage(sessionId, content, {
        attachments, explicitOwnerTurn: happened === undefined || happened.goesOn === true, happened, messageId, ...place,
      }));
      return { ...sent, ...(paused ? { paused } : {}), ...(filesNotWhole.length > 0 ? { filesNotWhole } : {}) };
    };
    return { content, attachments, send };
  };

  /** The message with this id when the chat has it: it was sent before, and nobody heard of it. */
  const sentBefore = (sessionId: string, messageId: string | undefined) => {
    if (messageId === undefined) return undefined;
    const sent = sink.getMessage(messageId);
    if (sent) return { queued: false, messageId, ...(sent.turnId ? { turnId: sent.turnId } : {}) };
    return sink.listQueued(sessionId).some(({ id }) => id === messageId) ? { queued: true, messageId } : undefined;
  };

  /** Stops the reply that runs, if one does, and waits until it has ended. */
  const stopReply = async (sessionId: string): Promise<void> => {
    if (isIdle(sink, sessionId)) return;
    programActivities.stop(sessionId);
    await untilIdle(sink, sessionId);
  };

  const TurnSendSchema = z.object({
    sessionId: z.string().min(1),
    content: z.string().min(1),
    attachments: z.array(AttachmentRecordSchema).optional(),
    /** Its id. When the chat has a message with it already, that one was sent before, and nothing is sent again. */
    messageId: z.string().min(1).max(128).optional(),
    intoReply: z.boolean().optional(),
  });
  // Serialize admission + active-turn registration only; `engine.sendMessage` returns synchronously
  // without awaiting LLM turn completion, so `turn.cancel` and `turn.steer` can never deadlock.
  const sendTyped = (p: z.output<typeof TurnSendSchema>) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
    assertSessionScope(p.sessionId);
    const targetSession = sink.getSession(p.sessionId);
    if (!targetSession) throw noSuchChat();
    const { messageId } = p;
    const known = sentBefore(p.sessionId, messageId);
    if (known) return known;
    if (targetSession.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const { content, attachments, send } = await readyToSend(targetSession, p);
    if (p.intoReply && !isOwnCommand(p.sessionId, p.content)) {
      const into = await intoReplies.put({
        sessionId: p.sessionId, content, attachments, messageId: messageId ?? randomUUID(), assertNotStopped: () => {},
      }).catch((err: unknown) => {
        // Stopped meanwhile, the reply takes nothing in, and the message goes out by itself.
        if (err instanceof SteerNotSentError) return 'not-possible' as const;
        throw err;
      });
      if (typeof into === 'object') {
        offerToPurchase(p.sessionId, p.content);
        const turnId = sink.getMessage(into.messageId)?.turnId;
        return { queued: false, ...into, ...(turnId ? { turnId } : {}), steeredInPlace: true };
      }
    }
    return send(p.sessionId);
  });

  ctx.registerRpc({
    method: 'turn.send',
    riskClass: 'write',
    description: 'Send a message with optional attachments. It starts a reply, or waits until the running one is over. With intoReply the running one takes it in '
      + 'and goes on with its work, if it can',
    inputSchema: TurnSendSchema,
    handler: sendTyped,
  });

  ctx.registerRpc({
    method: 'turn.resend',
    riskClass: 'write',
    description: 'Send a message in the place of an earlier one, in one step: that one and all after it are taken out of the session, '
      + 'with restoreWorkspace together with what was changed in the project since. With inCopy all of that stays, and the message goes out in a copy of the '
      + 'session that ends before it. The assistant has only one chat, so there it goes out on a branch of that chat, and a running reply is stopped for it. '
      + 'That also happens without inCopy when the assistant has written something by itself since. Without attachments it takes the files of the earlier one '
      + 'along. Without content the earlier one goes out again, as one message with those that were sent into its reply. With goOn, for a reply that failed, '
      + 'nothing is taken out when that had done something already: the agent goes on from there',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      messageId: z.string().min(1),
      content: z.string().min(1).optional(),
      attachments: z.array(AttachmentRecordSchema).optional(),
      inCopy: z.boolean().optional(),
      restoreWorkspace: z.boolean().optional(),
      goOn: z.literal(true).optional(),
      /** The id of the message that takes its place. */
      newMessageId: z.string().min(1).max(128).optional(),
      /** The end of it was said in a call that another machine of the group has. */
      inCall: SaidInCallSchema.optional(),
    }),
    handler: async (p, call) => whereItIs(daemon, 'turn.resend', p, call?.signal, () => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const session = sink.getSession(p.sessionId);
      if (!session) throw noSuchChat();
      const known = p.inCopy && !session.assistant ? undefined : sentBefore(p.sessionId, p.newMessageId);
      if (known) return known;
      const messages = sink.listMessages(p.sessionId);
      const named = messages.find(({ id }) => id === p.messageId);
      if (!named) throw noSuchMessage();
      if (p.goOn && named.turnId !== undefined) {
        // It was tried again in another window already.
        const next = messages.slice(messages.indexOf(named) + 1).find((message) => isAskedFor(message) && message.turnId !== named.turnId);
        if (next) return { queued: false, messageId: next.id, ...(next.turnId ? { turnId: next.turnId } : {}), goesOn: true };
        const reply = messages.filter(({ role, turnId, unasked }) => role === 'assistant' && !unasked && turnId === named.turnId);
        const hasDone = reply.length > 1 || reply.some(({ tools }) => tools?.some((tool) => !isWaitRow(tool)));
        if (hasDone && reply.at(-1)?.deliveryState === 'failed') {
          const { send } = await readyToSend(session, { content: GO_ON_AFTER_ERROR, messageId: p.newMessageId, happened: goingOn('Tried again, and the reply goes on from there') });
          assertStillHere(daemon, p.sessionId);
          return { ...send(p.sessionId), goesOn: true };
        }
      }
      // What the assistant has written by itself since then is not taken out with a reply that failed.
      const isBranch = session.assistant === true && (p.inCopy === true || messages.slice(messages.indexOf(named)).some(({ unasked }) => unasked));
      if (p.inCopy && !isBranch && caller?.sessionId !== undefined) throw notAllowed(whyNot(caller));
      const asked = p.content === undefined && named.turnId !== undefined
        ? messages.filter((message) => isWrittenByUser(message) && message.turnId === named.turnId)
        : [];
      const earlier = asked[0] ?? named;
      const { content, attachments } = asked.length > 1 ? asOneMessage(asked) : earlier;
      const hasBranches = session.activeLeafId !== undefined || messages.some(({ branchId }) => branchId !== undefined);
      // What was sent into a reply that only went on stands after the message that has it go on.
      const goesOn = asked.length > 0 ? messages.find(({ turnId, happened }) => turnId === named.turnId && happened?.goesOn) : undefined;
      const before = goesOn
        ?? (hasBranches ? messages.find(({ id }) => id === earlier.parentId) : undefined)
        ?? messages[messages.indexOf(earlier) - 1];
      const upToMessageId = before?.id ?? null;
      if (p.inCall && p.newMessageId !== undefined) answersInCalls.isSaidElsewhere(p.newMessageId, p.inCall);
      const { send } = await readyToSend(session, {
        content: p.content ?? content,
        attachments: p.attachments ?? attachments,
        messageId: p.newMessageId,
        // Sent again as it is, it is still nobody's message.
        ...(p.content === undefined && earlier.happened ? { happened: earlier.happened } : {}),
      });
      if (p.inCopy && !isBranch) {
        const copy = await forkSession(session, { title: `${session.title} (branch)`, upToMessageId }, call);
        return { ...send(copy.id), session: sanitizeSessionRecordForPrincipal(copy, caller, buildExportRedactionContext()) };
      }
      const { sessionId, restoreWorkspace } = p;
      const place = isBranch ? { beginsBranch: upToMessageId === null ? {} : { after: upToMessageId } } : { after: upToMessageId };
      assertStillHere(daemon, sessionId);
      return engine.whileNoTurnBegins(sessionId, async () => {
        // The reply that runs belongs to what the chat leaves with this message.
        if (isBranch) await stopReply(sessionId);
        return readyToRewind({ sessionId, upToMessageId, restoreWorkspace });
      }, (restored) => {
        assertStillHere(daemon, sessionId);
        // The message did not go out, so this is one that failed, unlike a chat that only goes back.
        if (restored?.onlyFiles) {
          throw new Error(`The files are back as they were before this message, but it was not sent. ${live.daemonStopped || sink.isClosed()
            ? 'GoodVibes is stopping. Send it once more when it runs again.' : 'This chat was deleted meanwhile.'}`);
        }
        const sent = send(sessionId, place);
        if (named.turnId !== undefined && live.assistant?.isChat(sessionId)) {
          live.assistant.tellAgain(sent.messageId, messages.filter((message) =>
            message.turnId === named.turnId && message !== earlier && message.happened && !message.happened.goesOn));
        }
        return { ...sent, ...(restored ? { restored } : {}) };
      });
    }, p.inCopy ? call?.signal : undefined)),
  });

  ctx.registerRpc({
    method: 'models.canAnswer',
    riskClass: 'read',
    description: 'Say whether anything is set up that answers in a chat, or in a new one with that program. A message the chat ends with because nothing was is sent once something is. With a model, whether its provider is set up for GoodVibes\' own agent',
    inputSchema: z.object({ sessionId: z.string().min(1).optional(), driverId: DriverIdSchema.optional(), model: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      if (p?.model !== undefined) {
        const why = await new AssistantAbility(daemon).whyNot(p.model);
        return { canAnswer: why === undefined, ...(why === undefined ? {} : { why }) };
      }
      if (p?.sessionId !== undefined) assertSessionScope(p.sessionId);
      const session = p?.sessionId === undefined ? undefined : sink.getSession(p.sessionId);
      if (session) live.pendingModelMessages?.note(session.id);
      const driverId = p?.driverId ?? session?.driverId ?? sink.getSetting<DriverId>('drivers.default', 'native');
      if (await canAnswer(daemon, { driverId, model: driverId === session?.driverId ? session.model : undefined })) return { canAnswer: true };
      const why = await nativeDriver?.modelCatalog.whyNoModel();
      return { canAnswer: false, ...(why === undefined ? {} : { why }) };
    },
  });

  ctx.registerRpc({
    method: 'turn.ahead',
    riskClass: 'write',
    description: 'Begin the answer to what was said in a call on another machine, which is perhaps not over yet. Nothing of it is shown, stored or done until that '
      + 'message is sent. Without a content the one that was begun is dropped',
    inputSchema: z.object({ sessionId: z.string().min(1), content: z.string().min(1).optional(), inCall: SaidInCallSchema.optional() }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      if (p.inCall) answersInCalls.isSaidElsewhere(p.sessionId, p.inCall);
      if (p.content === undefined) answersAhead.drop(p.sessionId);
      else answersAhead.begin(p.sessionId, p.content);
      return { ok: true };
    },
  });

  ctx.registerRpc({
    method: 'turn.outcome',
    riskClass: 'read',
    description: 'Say how the reply to a message stands and what is written of it, with the replies that went on with it after a restart, a pause or an instruction',
    inputSchema: z.object({ sessionId: z.string().min(1), messageId: z.string().min(1) }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      if (!sink.getSession(p.sessionId)) throw noSuchChat();
      return cleanRpcOutputForPrincipal(await turnOutcome(daemon, p.sessionId, p.messageId), requestPrincipalStorage.getStore(), buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'turn.cancel',
    riskClass: 'write',
    description: 'Cancel the active turn in a session; with a turnId only when it is that one',
    inputSchema: z.object({ sessionId: z.string().min(1), turnId: z.string().min(1).optional() }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const isStopped = await stopInChat(daemon, p.sessionId, p.turnId);
      // Two machines that were apart can both be at work in the chat of the assistant. It is one chat, so it has one Stop.
      const isStoppedThere = p.sessionId === ASSISTANT_CHAT_ID && await daemon.assistantMachines.stopOthers(isStopped ? undefined : p.turnId);
      return { ok: true, cancelled: isStopped || isStoppedThere };
    },
  });

  ctx.registerRpc({
    method: 'turn.steer',
    riskClass: 'write',
    description: 'Send a message with optional attachments into the running reply, which goes on with its work. A program that can take nothing in is stopped for it. '
      + 'With goesOnWith it is the rest of that message: the running reply takes it in and both become one message, or nothing is sent when it can\'t',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      content: z.string().min(1),
      attachments: z.array(AttachmentRecordSchema).optional(),
      goesOnWith: z.string().min(1).optional(),
      messageId: z.string().min(1).max(128).optional(),
      /** It was said in a call that another machine of the group has. */
      inCall: SaidInCallSchema.optional(),
    }),
    handler: async (p) => {
     const messageId = p.messageId ?? randomUUID();
     if (p.inCall) answersInCalls.isSaidElsewhere(messageId, p.inCall);
     // Counted from before any wait: a Stop from here on also holds for this steer.
     const stops = engine.stopCount(p.sessionId);
     const assertNotStopped = (): void => {
       if (engine.stopCount(p.sessionId) !== stops) throw new SteerNotSentError();
     };
     const steered = await withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const session = sink.getSession(p.sessionId);
      if (!session) throw noSuchChat();
      const known = p.goesOnWith === undefined ? sentBefore(p.sessionId, p.messageId) : undefined;
      if (known) return known.queued ? { steeredInPlace: false, steered: false, messageId } : { steeredInPlace: true, messageId };
      if (session.status === 'closed') throw new Error(CHAT_IS_CLOSED);
      if (pausedFleetSessions.has(p.sessionId)) {
        throw new Error(CHAT_IS_PAUSED);
      }
      if (!p.content.trim()) throw new Error('Steer content cannot be empty');
      await assertSessionTurnDriverAllowed(session, p.content);
      const files = await filesOf(p);
      assertNotStopped();
      reclampSessionCeilingForLiveGlobal(sink, engine, policy, p.sessionId);
      const steerOpts = { explicitOwnerTurn: true, messageId };
      noteByUser(p.sessionId, messageId);
      if (session.status !== 'idle' && isOwnCommand(p.sessionId, p.content)) {
        const { messageId } = nextMessages.typedBy(engine.sendMessage(p.sessionId, p.content, {
          ...steerOpts,
          ...(files ? { attachments: files } : {}),
        }));
        return { steeredInPlace: false, steered: false, messageId };
      }
      const { content, attachments } = await withFilesNamed(session, p.content, files);
      assertNotStopped();
      const into = await intoReplies.put({ sessionId: p.sessionId, content, attachments, messageId, goesOnWith: p.goesOnWith, assertNotStopped });
      if (typeof into === 'object') return { steeredInPlace: true, ...into };
      if (p.goesOnWith !== undefined) return { steeredInPlace: false, steered: false };
      if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
      if (pausedFleetSessions.has(p.sessionId)) throw new Error(CHAT_IS_PAUSED);
      // The message as it was written: the hooks for it run once more when its own turn begins.
      assertNotStopped();
      fleet.clearSessionTerminated(p.sessionId);
      if (into === 'ends') {
        const { messageId } = nextMessages.typedBy(engine.sendMessage(p.sessionId, content, { ...steerOpts, attachments }));
        return { steeredInPlace: false, steered: false, messageId };
      }
      const res = nextMessages.typedBy(engine.steerMessage(p.sessionId, content, attachments, steerOpts));
      return { steeredInPlace: false, ...res };
     }).catch((err: unknown) => {
      answersInCalls.isAnswered(messageId);
      throw err;
     });
     // It has gone into the running reply, or not at all.
     if (steered.steeredInPlace || steered.messageId !== messageId) answersInCalls.isAnswered(messageId);
     // After it, because it may have ended the reply that waited for the answer.
     offerToPurchase(p.sessionId, p.content);
     return steered;
    },
  });

  ctx.registerRpc({
    method: 'queue.edit',
    riskClass: 'write',
    description: 'Edit a queued follow-up prompt',
    inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1), content: z.string().min(1) }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const targetSession = sink.getSession(p.sessionId);
      if (!targetSession) throw noSuchChat();
      if (targetSession.status === 'closed') throw new Error(CHAT_IS_CLOSED);
      if (!p.content.trim()) throw new Error('Queued message content cannot be empty');
      const item = sink.listQueued(p.sessionId).find((q) => q.id === p.itemId);
      if (!item) throw new Error(NO_LONGER_WAITS);
      reclampSessionCeilingForLiveGlobal(sink, engine, policy, p.sessionId);
      const { attachments: before = [] } = item;
      const { content, attachments } = await withFilesNamed(targetSession, p.content, before);
      const hasOthers = attachments.length !== before.length || attachments.some((file, i) => file !== before[i]);
      // Its turn can have come meanwhile.
      if (!engine.editQueuedMessage(p.sessionId, p.itemId, content, hasOthers ? attachments : undefined)) throw new Error(NO_LONGER_WAITS);
      noteForBank(p.sessionId, p.content);
      return { ok: true };
    }),
  });

  ctx.registerRpc({
    method: 'queue.delete',
    riskClass: 'write',
    description: 'Remove a queued follow-up prompt',
    inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1) }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const targetSession = sink.getSession(p.sessionId);
      if (!targetSession) throw noSuchChat();
      if (targetSession.status === 'closed') throw new Error(CHAT_IS_CLOSED);
      const deleted = engine.deleteQueuedMessage(p.sessionId, p.itemId);
      return { ok: true, deleted };
    }),
  });

  ctx.registerRpc({
    method: 'approval.resolve',
    riskClass: 'admin',
    description: 'Approve or deny a pending policy approval',
    inputSchema: z.object({
      approvalId: z.string().min(1),
      sessionId: z.string().min(1).optional(),
      approved: z.boolean(),
      scope: ApprovalScopeSchema.optional(),
      allowNetworkOnce: z.boolean().optional(),
      reason: z.string().optional(),
      answers: z.array(ApprovalAnswerSchema).optional(),
      /** The answer was there before the card, so nobody has looked at this call. */
      inAdvance: z.boolean().optional(),
    }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const approval = sink.getApproval(p.approvalId);
      const isBeyondTheChat = p.scope === 'always' || p.scope === 'workspace';
      if (caller?.sessionId) {
        if (!approval || approval.sessionId !== caller.sessionId) throw notAllowed(whyNot(caller));
        if (isBeyondTheChat) throw notAllowed(ONLY_FOR_THE_CHAT);
      }
      if (!approval) throw notAskedNow();
      if (caller?.kind === 'user' && caller.workspaceIds !== undefined) {
        const approvalSess = sink.getSession(approval.sessionId);
        if (!approvalSess || !isPrincipalAllowedSession(caller, approvalSess)) throw notAllowed(whyNotThat(caller));
        if (isBeyondTheChat) throw notAllowed(ONLY_FOR_THE_CHAT);
      }
      if (p.sessionId !== undefined && p.sessionId.trim() !== approval.sessionId) throw notAllowed('This question belongs to another chat.');
      if (approval.status !== 'pending') throw notAskedNow();
      for (const { text } of p.answers ?? []) noteForBank(approval.sessionId, text);
      const resolved = engine.resolveApproval(p.approvalId, p.approved, {
        ...(p.allowNetworkOnce ? { scope: 'once' as const, allowNetworkOnce: true } : p.scope !== undefined ? { scope: p.scope } : {}),
        ...(p.reason !== undefined ? { reason: p.reason } : {}),
        ...(p.answers !== undefined ? { answers: p.answers } : {}),
        inAdvance: p.inAdvance,
      });
      if (!resolved) throw notAskedNow();
      const why = p.reason?.trim();
      if (why && resolved.status === 'denied' && !p.inAdvance && approval.takesWhy === 'as-message') {
        await sendTyped({ sessionId: approval.sessionId, content: `I denied "${approval.summary}". ${why}`, intoReply: true }).catch((err: unknown) => {
          throw new Error(`It was denied, but the reason didn't arrive: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return { ok: true, scope: resolved.scope };
    },
  });

  ctx.registerRpc({
    method: 'knowledge.turnInjections',
    riskClass: 'read',
    description: 'Return recent turn knowledge and memory provenance injection receipts for a session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      limit: z.number().int().min(1).max(64).optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const all = (await getTurnInjectionHistory()).list(p.sessionId);
      const cap = p.limit ?? 32;
      const payload = {
        sessionId: p.sessionId,
        injections: all.slice(-cap),
      };
      return cleanRpcOutputForPrincipal(payload, caller, buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'memory.turnInjections',
    riskClass: 'read',
    description: 'Return recent turn memory and knowledge provenance injection receipts for a session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      limit: z.number().int().min(1).max(64).optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const all = (await getTurnInjectionHistory()).list(p.sessionId);
      const cap = p.limit ?? 32;
      const payload = {
        sessionId: p.sessionId,
        injections: all.slice(-cap),
      };
      return cleanRpcOutputForPrincipal(payload, caller, buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'session.restoreCheckpoint',
    riskClass: 'admin',
    description: 'Restore a session hidden-ref Git checkpoint (or full multi-repo checkpoint group) coordinated with provider conversation rollback',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      checkpointId: z.string().min(1),
      rollbackTurns: z.number().int().positive().max(100).optional(),
      forceFilesystemOnly: z.boolean().optional(),
      singleRepoOnly: z.boolean().optional(),
    }),
    handler: async (p, call) => whereItIs(daemon, 'session.restoreCheckpoint', p, call?.signal, () => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      return goBackInChat(daemon, p.sessionId, p, async () => {
        const primaryCwd = resolveSessionCwd(p.sessionId);
        if (!primaryCwd) throw new Error('The project of this chat is no longer in GoodVibes.');
        await checkpointLists.look(p.sessionId);
        const checkpoint = checkpointOf(sink, p.sessionId, ({ id }) => id === p.checkpointId);

        const wsCtx = daemon.execution?.getSessionWorkspaceContext(p.sessionId);
        const sessionFolders = resolveSessionGitFolders(
          [primaryCwd, ...(wsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path)],
        );

        const entries: Array<{ readonly cwd: string; readonly checkpoint: CheckpointRecord }> = [];
        const { checkpoints, gone } = p.singleRepoOnly === true ? { checkpoints: [checkpoint], gone: [] } : checkpointsMadeWith(sink, checkpoint);
        for (const cp of checkpoints) {
          const dirs = await resolveCheckpointFolders(cp.repoPath ?? primaryCwd, sessionFolders, { requireOsContainment: () => policy.requiresOsContainment() });
          if (dirs.length === 0) {
            throw notAllowed(`This checkpoint is of a folder that the chat doesn't work in any more: ${cp.repoPath ?? primaryCwd}`);
          }
          entries.push(...dirs.map((dir) => ({ cwd: dir, checkpoint: cp })));
        }

        const putBack = async (options: PutBackOptions) => {
          if (entries.length === 1) return { ok: true, gone, ...await restoreHiddenCheckpoint({ ...options, cwd: entries[0]!.cwd, checkpoint }) };
          const multiRes = await restoreMultiRepoCheckpointGroup({ ...options, groupId: checkpoint.groupId ?? checkpoint.id, entries });
          const primaryEntry = multiRes.restored.find((r) => r.checkpoint.id === checkpoint.id) ?? multiRes.restored[0]!;
          const primarySafety = multiRes.safetyCheckpoints[0];
          return {
            ok: true,
            ...primaryEntry.result,
            driverRolledBack: multiRes.driverRolledBack,
            ...(primarySafety ? { safetyCheckpointId: primarySafety.id, safetyCheckpoint: primarySafety } : {}),
            groupId: multiRes.groupId,
            restoredRepos: multiRes.restored.map((r) => r.cwd),
            restoredCheckpoints: multiRes.restored.map((r) => ({
              checkpointId: r.checkpoint.id,
              repoPath: r.cwd,
              restoredCommitSha: r.result.restoredCommitSha,
            })),
            safetyCheckpoints: multiRes.safetyCheckpoints,
            gone,
            leftAlone: multiRes.leftAlone,
            notRemoved: multiRes.notRemoved,
            unreadable: multiRes.unreadable,
          };
        };
        return { checkpoint, putBack };
      });
    })),
  });

  ctx.registerRpc({
    method: 'delegate.spawn',
    riskClass: 'write',
    description: 'Spawn a parallel subagent task on a child session tracked in Fleet (with optional Git worktree isolation or remote cluster placement)',
    inputSchema: z.object({
      projectId: z.string().min(1),
      parentSessionId: z.string().optional(),
      title: z.string().trim().min(1),
      prompt: z.string().trim().min(1),
      driverId: DriverIdSchema.optional(),
      model: z.string().optional(),
      worktree: z.boolean().optional(),
      /** The folder it is started from, when it isn't the project's own. */
      startIn: z.string().min(1).optional(),
      /** The level the user has named for it. Without it the general one counts, or that of the chat that starts it. */
      permissionMode: PermissionModeSchema.optional(),
      targetNodeId: z.string().trim().min(1).max(128).optional(),
      placement: z.object({
        nodeId: z.string().trim().min(1).max(128).optional(),
        requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
        fallbackLocal: z.boolean().optional(),
      }).optional(),
    }),
    handler: async ({ permissionMode: ownLevel, startIn, ...p }) => {
      const caller = requestPrincipalStorage.getStore();
      const isNonAdminOrPeer = isRestrictedDevicePrincipal(caller);
      const hideTopology = isNonAdminOrPeer || shouldStripHostPathsForPrincipal(caller);
      if (
        (isNonAdminOrPeer && p.worktree === true)
        || (hideTopology && (p.targetNodeId !== undefined || p.placement !== undefined || startIn !== undefined))
        // A connection with less than all rights gets no agent with more.
        || (ownLevel !== undefined && (hideTopology || caller?.sessionId !== undefined))
      ) {
        throw notAllowed(whyNot(caller));
      }
      const sanitizedReq = hideTopology
        ? { ...p, worktree: false, targetNodeId: undefined, placement: undefined }
        : { ...p, ...(startIn === undefined ? {} : { startIn: resolveSessionWorktreePath(p.projectId, startIn) }), ownLevel };
      const spawned = await daemon.spawnDelegatedSession(sanitizedReq);
      const rawWarning = Object.getOwnPropertyDescriptor(spawned, 'warning')?.value;
      const spawnedWarning = typeof rawWarning === 'string' && rawWarning.trim().length > 0
        ? (hideTopology
          ? 'Worktree isolation was requested, but the project is not inside a git repository; subagent is sharing the workspace folder.'
          : rawWarning)
        : undefined;
      return {
        sessionId: spawned.sessionId,
        turnId: spawned.turnId,
        ...(!hideTopology && spawned.worktreePath ? { worktreePath: spawned.worktreePath } : {}),
        ...(spawned.branchName ? { branchName: spawned.branchName } : {}),
        ...(spawnedWarning ? { warning: spawnedWarning } : {}),
        ...(hideTopology ? {} : { summary: spawned.summary }),
        ...(!hideTopology && spawned.hostNodeId ? { hostNodeId: spawned.hostNodeId, hostName: spawned.hostName } : {}),
        ...(!hideTopology && spawned.whyHere ? { whyHere: spawned.whyHere } : {}),
        ...(!hideTopology && spawned.remoteSessionId ? { remoteSessionId: spawned.remoteSessionId } : {}),
        ...(!hideTopology && spawned.fencingToken !== undefined ? { fencingToken: spawned.fencingToken } : {}),
      };
    },
  });

  ctx.registerRpc({
    method: 'delegate.wait',
    riskClass: 'read',
    description: 'Wait until an agent that was started with delegate.spawn is done, and give its answer; the agent goes on when the call is stopped',
    inputSchema: z.object({ sessionId: z.string().min(1), timeoutMs: z.number().int().positive().optional() }),
    handler: async (p, call) => {
      assertSessionScope(p.sessionId);
      if (!sink.getSession(p.sessionId)) throw noSuchChat();
      const answer = await waitForAgent(daemon, {
        childSessionId: p.sessionId,
        ...(p.timeoutMs === undefined ? {} : { timeoutMs: p.timeoutMs }),
        signal: call?.signal,
      });
      // The agent goes on once GoodVibes has started again, and whoever waits can ask again then.
      if (answer.status === 'cancelled' && daemon.daemonShutdownAbort.signal.aborted) throw new RefusedError('CUT_OFF_BY_END', 'GoodVibes is stopping.');
      return cleanRpcOutputForPrincipal(answer, requestPrincipalStorage.getStore(), buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'session.compact',
    riskClass: 'write',
    description: 'Manually compact an idle session transcript and save a pre-compaction snapshot',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      maxChars: z.number().int().min(200).max(500_000).optional(),
      focus: z.string().optional(),
    }),
    handler: async (p, call) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      const stop = call?.signal;
      const hookStop = stop ? AbortSignal.any([daemon.daemonShutdownAbort.signal, stop]) : daemon.daemonShutdownAbort.signal;
      assertSessionScope(p.sessionId);
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw noSuchChat();
      if (sess.status !== 'idle' || sess.activeTurnId) {
        throw new Error(whyNotIdle(sess));
      }
      // An outside program keeps its own conversation and shortens that; the transcript stays as it is.
      const outside = await outsideProgram(sess);
      if (outside?.canCompact) {
        if (pausedFleetSessions.has(p.sessionId)) {
          throw new Error(CHAT_IS_PAUSED);
        }
        const focus = p.focus?.trim();
        const content = `/${COMPACT_COMMAND.name}${focus ? ` ${focus}` : ''}`;
        await assertSessionTurnDriverAllowed(sess, content);
        stop?.throwIfAborted();
        const count = sink.listMessages(p.sessionId).length;
        engine.sendMessage(p.sessionId, content, { explicitOwnerTurn: true });
        return { ok: true, messagesBefore: count, messagesAfter: count, compacted: true, strategy: 'program' };
      }
      sink.flushStreamingDeltas();
      const stored = sink.listMessages(p.sessionId);
      const stateBefore = stateOf(sink, p.sessionId);
      const cwd = resolveSessionCwd(p.sessionId);
      if (live.hooksEngine) {
        const preRes = await live.hooksEngine.dispatchAsync('pre-compact', 'manual', {
          cwd,
          sessionId: p.sessionId,
          summary: `Manual compaction requested (${stored.length} messages)`,
          input: { strategy: 'manual', trigger: 'manual', messageCount: stored.length },
          eventPath: 'pre:compact:manual',
          signal: hookStop,
        });
        stop?.throwIfAborted();
        if (!preRes.allowed) throw refusedByHook(preRes);
      }
      const pluginPreCompact = await pluginHost.runHooks('pre-compact', {
        target: 'manual',
        cwd,
        sessionId: p.sessionId,
        strategy: 'manual',
        trigger: 'manual',
        messageCount: stored.length,
      }, hookStop);
      stop?.throwIfAborted();
      if (!pluginPreCompact.allowed) throw refusedByPlugin(pluginPreCompact);
      const effectiveModel = sessionOrDefaultModel(sink, sess) ?? (sess.driverId === 'native' ? await nativeDriver?.automaticModel() : undefined);
      const sourceMsgs = withoutStopped(
        await withFileTexts(dataDir, p.sessionId, await storedConversation(sink, dataDir, p.sessionId), windowOf(effectiveModel)),
        effectiveModel ?? '',
      );
      await rest();
      const maxChars = p.maxChars ?? 16_000;
      // An edit that names its message by position counts the messages on screen, and can be about one still to come.
      const counted = stored.filter((m) => isInConversation(m) && (m.content.trim() || m.tools?.length || m.attachments?.length));
      const resolvedEdits = (pendingContextEdits.get(p.sessionId) ?? []).flatMap((edit): ContextEditEntry[] => {
        if (edit.targetMessageId !== undefined) return [edit];
        const target = edit.targetIndex === undefined ? undefined : counted[edit.targetIndex];
        return target ? [{ ...edit, targetMessageId: target.id, targetIndex: undefined }] : [];
      });
      const projected = resolvedEdits.length > 0
        ? applyContextEdits(sourceMsgs, resolvedEdits)
        : [...sourceMsgs];
      const focusText = p.focus?.trim() || undefined;
      const focusNote = focusText ? `[Compaction Focus]: ${focusText}` : undefined;
      let compacted: CompactableMessage[] = projected;
      let made: CompactionSnapshot | undefined;
      let strategyUsed = 'manual';
      let focusApplied = false;
      if (nativeDriver && sess.driverId === 'native') {
        const modelWindow = nativeDriver.contextWindows.resolve(effectiveModel ?? 'default').tokens;
        const cm = new CompactionManager({
          sessionId: p.sessionId,
          ...(p.maxChars === undefined
            ? { contextWindow: modelWindow }
            : { contextWindow: Math.floor(Math.max(LEAST_CHARS_TO_KEEP, p.maxChars) / 4), readWindow: modelWindow }),
        });
        for (const edit of resolvedEdits) {
          cm.recordContextEdit(edit);
        }
        const canRunLiveDistiller = Boolean(
          effectiveModel
          && process.env['GOODVIBES_TEST_ISOLATED'] !== '1'
          && nativeDriver.listProviders().some((pr) => pr.configured),
        );
        try {
          const outcome = await cm.run({
            messages: sourceMsgs,
            trigger: 'manual',
            strategy: 'autocompact',
            preferDistiller: true,
            judgmentPort: live.currentJudgmentPort,
            ...(stop ? { signal: stop } : {}),
            ...(focusNote ? { reinjectedInstructions: focusNote } : {}),
            ...(canRunLiveDistiller && effectiveModel
              ? {
                  callDistiller: async (distillReq) => {
                    const tempSession = await nativeDriver.startSession({
                      sessionId: `distill_${p.sessionId}_${Date.now().toString(36)}`,
                      cwd: cwd ?? process.cwd(),
                      model: effectiveModel,
                      permissionMode: 'plan',
                      systemPrompt: focusNote
                        ? `${distillReq.systemPrompt}\n\nPrioritize preserving details relevant to the following compaction focus:\n${focusNote}`
                        : distillReq.systemPrompt,
                    });
                    let used: DriverTurnUsage | undefined;
                    try {
                      const res = await tempSession.sendTurn(
                        distillReq.transcript,
                        {
                          onDelta: () => {},
                          onToolCall: () => {},
                          onToolResult: () => {},
                          onApproval: async () => false,
                          onUsage: (usage) => { used = usage; },
                        },
                        distillReq.signal ?? new AbortController().signal,
                      );
                      used = res.usage ?? used;
                      return res.content;
                    } finally {
                      // Also what a summary has used that was stopped or came to nothing.
                      if (used) bookUsage(daemon, p.sessionId, 'native', used.model ?? effectiveModel, used);
                      await tempSession.stop().catch(() => {});
                    }
                  },
                }
              : {}),
          });
          compacted = outcome.messages;
          made = outcome.snapshot;
          strategyUsed = outcome.strategy;
          if (focusNote) {
            focusApplied = true;
          }
        } catch (err) {
          if (err instanceof CompactionQualityError) {
            throw err;
          }
          if (err instanceof NothingToCompactError) {
            // Fall back to mechanical char-budget trim on PROJECTED messages (preserving context_edit omissions/rewrites)
            compacted = compactConversationHistory(cm.projectMessages(sourceMsgs), maxChars, true);
            strategyUsed = 'manual';
          } else {
            throw err;
          }
        } finally {
          cm.dispose();
        }
      } else {
        compacted = compactConversationHistory(projected, maxChars, true);
      }
      const projectedTokens = estimateConversationTokens(projected);
      let compactedTokens = estimateConversationTokens(compacted);
      const didCompact = compactedTokens < projectedTokens || compacted.length < projected.length;
      if (didCompact && focusNote && !focusApplied) {
        const summaryIdx = compacted.findIndex((m) => m.role !== 'system');
        if (summaryIdx >= 0) {
          const targetMsg = compacted[summaryIdx]!;
          compacted = compacted.map((m, idx) =>
            idx === summaryIdx ? { ...m, content: `${targetMsg.content}\n\n${focusNote}` } : m,
          );
          compactedTokens = estimateConversationTokens(compacted);
        }
      }
      const messagesBefore = messageCount(sourceMsgs);
      const messagesAfter = didCompact ? messageCount(compacted) : messagesBefore;
      if (didCompact) {
        made ??= describeSummary({
          sessionId: p.sessionId,
          timestamp: Date.now(),
          trigger: 'manual',
          strategy: 'autocompact',
          messagesAfter,
          tokensBeforeEstimate: projectedTokens,
          tokensAfterEstimate: compactedTokens,
        }, sourceMsgs);
        const { snapshotId } = made;
        if (live.daemonStopped || sink.isClosed()) {
          throw new Error('GoodVibes is stopping.');
        }
        stop?.throwIfAborted();
        const summaryId = await storeSummary(sink, dataDir, made, stored, stateBefore, { source: sourceMsgs, compacted }, stop);
        call?.goesThrough();
        const gone = evictCachedDriver(p.sessionId);
        // Opened again, the program's own conversation would be as long as before. The next one begins with the summary.
        if (outside && summaryId) {
          idleDriverSessions.conversations.shortenedWithout(p.sessionId, programKey(outside.driverId, outside.acpAgentId), summaryId);
        }
        await gone;
        if (live.hooksEngine) {
          await live.hooksEngine.dispatchAsync('post-compact', 'manual', {
            cwd,
            sessionId: p.sessionId,
            summary: `Manual compaction finished (${messagesBefore} -> ${messagesAfter} messages)`,
            input: {
              strategy: strategyUsed,
              trigger: 'manual',
              messagesBefore,
              messagesAfter,
              snapshotId,
            },
            eventPath: 'post:compact:manual',
            signal: daemon.daemonShutdownAbort.signal,
          }).catch(() => {});
        }
        await pluginHost.runHooks('post-compact', {
          target: strategyUsed,
          cwd,
          sessionId: p.sessionId,
          strategy: strategyUsed,
          trigger: 'manual',
          messagesBefore,
          messagesAfter,
          snapshotId,
        }, daemon.daemonShutdownAbort.signal).catch(() => {});
      }
      return {
        ok: true,
        messagesBefore,
        messagesAfter,
        compacted: didCompact,
        strategy: strategyUsed,
        ...(made ? { snapshotId: made.snapshotId } : {}),
      };
    }, call?.signal),
  });

  ctx.registerRpc({
    method: 'session.contextUse',
    riskClass: 'read',
    description: "How much of its model's window a conversation with GoodVibes' own agent takes; nothing for another program",
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const session = sink.getSession(p.sessionId);
      if (!session) throw noSuchChat();
      if (!nativeDriver || session.driverId !== 'native') return {};
      const model = sessionOrDefaultModel(sink, session);
      return nativeDriver.contextUse(
        { id: session.id, model },
        async () => withFileTexts(dataDir, session.id, await storedConversation(sink, dataDir, session.id), windowOf(model)),
      );
    },
  });

  ctx.registerRpc({
    method: 'session.contextEdit',
    riskClass: 'write',
    description: "Leave a message of a chat with GoodVibes' own agent out of what the model gets (`add` with `omit`), give the model another text in its place (`add` with `rewrite`), `list` what was left out or replaced, or take one of these back (`remove` with its `editId`). The chat itself keeps every message",
    inputSchema: z.object({
      sessionId: z.string().min(1),
      action: z.enum(['add', 'list', 'remove']).optional(),
      editId: z.string().min(1).optional(),
      operation: z.enum(['rewrite', 'omit']).optional(),
      targetMessageId: z.string().min(1).optional(),
      targetIndex: z.number().int().min(0).optional(),
      replacementContent: z.string().optional(),
      reason: z.string().optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw noSuchChat();
      const mode = p.action ?? (p.operation !== undefined ? 'add' : 'list');
      const caller = requestPrincipalStorage.getStore();
      if (mode === 'list') {
        const edits = pendingContextEdits.get(p.sessionId) ?? [];
        const payload = { ok: true, sessionId: p.sessionId, edits };
        return cleanRpcOutputForPrincipal(payload, caller, buildExportRedactionContext());
      }
      if (sess.status !== 'idle' || sess.activeTurnId) {
        throw new Error(whyNotIdle(sess));
      }
      const liveNative = activeDriverSessions.get(p.sessionId)?.session as NativeDriverSession | undefined;
      if (mode === 'remove') {
        if (p.editId === undefined) throw new Error('session.contextEdit requires editId when action is "remove"');
        const all = pendingContextEdits.get(p.sessionId) ?? [];
        const removed = all.find((edit) => edit.editId === p.editId);
        const edits = all.filter((edit) => edit !== removed);
        if (removed) {
          liveNative?.removeContextEdit?.(removed.editId);
          pendingContextEdits.set(p.sessionId, edits);
          noteStored(sink, p.sessionId);
        }
        const isInSummary = removed !== undefined && await isEditInSummary(sink, dataDir, p.sessionId, removed);
        return cleanRpcOutputForPrincipal({ ok: true, sessionId: p.sessionId, removed, isInSummary, edits }, caller, buildExportRedactionContext());
      }
      if (!p.operation) {
        throw new Error('session.contextEdit requires operation ("rewrite" | "omit") when action is "add"');
      }
      if (p.targetMessageId === undefined && p.targetIndex === undefined) {
        throw new Error('session.contextEdit requires targetMessageId or targetIndex');
      }
      if (p.operation === 'rewrite' && p.replacementContent === undefined) {
        throw new Error('session.contextEdit operation="rewrite" requires replacementContent');
      }
      // Resolve 0-based non-system conversation `targetIndex` against the exact hydrated non-system
      // conversation list (matching `turn-pipeline.ts` cold hydration filter) to a stable `targetMessageId`
      // so live multi-round tool turns, `.slice(-40)` cold hydration, and manual `session.compact` all target the exact same message.
      let resolvedTargetMessageId = p.targetMessageId;
      let resolvedTargetIndex = p.targetIndex;
      const storedMessages = sink.listMessages(p.sessionId);
      if (resolvedTargetMessageId !== undefined) {
        const trimmedTargetId = resolvedTargetMessageId.trim();
        if (!trimmedTargetId) {
          throw new Error('session.contextEdit targetMessageId cannot be empty');
        }
        resolvedTargetMessageId = trimmedTargetId;
        const isSyntheticSystemId = /^sys_\d+$/i.test(trimmedTargetId);
        const matchesStoredSystem = storedMessages.some((m) => m.id === trimmedTargetId && !isInConversation(m));
        const live = liveNative?.getHistoryMessageIds?.().find((m) => m.id === trimmedTargetId);
        if (isSyntheticSystemId || matchesStoredSystem || live?.role === 'system') {
          throw notAllowed('The instructions of GoodVibes itself can\'t be left out or changed.');
        }
        if (!live && !storedMessages.some((m) => m.id === trimmedTargetId)) throw noSuchMessage();
      }
      const hydratedNonSystemMessages = storedMessages.filter(
        (m) =>
          isInConversation(m)
          && (
            m.content.trim().length > 0
            || (m.tools !== undefined && m.tools.length > 0)
            || (m.attachments !== undefined && m.attachments.length > 0)
          ),
      );
      if (resolvedTargetMessageId === undefined && resolvedTargetIndex !== undefined) {
        const matchedMsg = hydratedNonSystemMessages[resolvedTargetIndex];
        if (matchedMsg) {
          resolvedTargetMessageId = matchedMsg.id;
          resolvedTargetIndex = undefined;
        }
      }
      const editInput = {
        operation: p.operation,
        ...(resolvedTargetMessageId !== undefined ? { targetMessageId: resolvedTargetMessageId } : {}),
        ...(resolvedTargetIndex !== undefined ? { targetIndex: resolvedTargetIndex } : {}),
        ...(p.replacementContent !== undefined ? { replacementContent: p.replacementContent } : {}),
        ...(p.reason !== undefined ? { reason: p.reason } : {}),
      };
      let entry: ContextEditEntry;
      if (liveNative?.addContextEdit) {
        let nativeEditInput = editInput;
        if (resolvedTargetMessageId === undefined && resolvedTargetIndex !== undefined) {
          const liveNonSystemCount = liveNative.getHistoryMessageIds?.().filter((m) => m.role !== 'system').length;
          if (liveNonSystemCount !== undefined) {
            const futureOffset = Math.max(0, resolvedTargetIndex - hydratedNonSystemMessages.length);
            nativeEditInput = {
              ...editInput,
              targetIndex: liveNonSystemCount + futureOffset,
            };
          }
        }
        entry = liveNative.addContextEdit(nativeEditInput);
      } else {
        entry = createContextEdit(editInput);
      }
      const pendingEntry: ContextEditEntry = resolvedTargetMessageId === undefined && resolvedTargetIndex !== undefined
        ? { ...entry, targetIndex: resolvedTargetIndex }
        : entry;
      const existing = pendingContextEdits.get(p.sessionId) ?? [];
      existing.push(pendingEntry);
      pendingContextEdits.set(p.sessionId, existing);
      noteStored(sink, p.sessionId);
      const isInSummary = await isEditInSummary(sink, dataDir, p.sessionId, pendingEntry);
      const addPayload = { ok: true, sessionId: p.sessionId, edit: pendingEntry, isInSummary, edits: existing };
      return cleanRpcOutputForPrincipal(addPayload, caller, buildExportRedactionContext());
    }),
  });

  ctx.registerRpc({
    method: 'session.handoff',
    riskClass: 'admin',
    description: 'Move a session with its agents, files, checkpoints and the state of its folders to another computer as soon as the work in it is finished, and close it here. The address and token of a linked one are known here (peerId/linkId)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      peerId: z.string().trim().min(1).optional(),
      linkId: z.string().trim().min(1).optional(),
      targetUrl: z.string().trim().min(1).optional(),
      bearerToken: z.string().optional(),
      targetBearerToken: z.string().optional(),
      targetProjectId: z.string().min(1).optional(),
      includeDiff: z.boolean().optional(),
      includeGit: z.boolean().optional(),
      markReadOnly: z.boolean().optional(),
      /** Changes nothing any more: every session moves as a whole. */
      version: z.union([z.literal(1), z.literal(2)]).optional(),
      /** Leaves a session here that waits to be moved or is on its way. */
      stay: z.literal(true).optional(),
    }).refine(
      (data) => Boolean(data.peerId || data.linkId || data.targetUrl || data.stay),
      { message: 'session.handoff requires peerId, linkId, or targetUrl' },
    ),
    handler: async (p, call) => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      if (caller && (caller.sessionId || !isAdminPrincipal(caller))) throw notAllowed(whyNot(caller));
      const { moves } = daemon.handoffV2!;
      if (p.stay) return { ok: moves.cancel(p.sessionId), handedOff: false };
      if (p.peerId && p.linkId && p.peerId !== p.linkId) {
        throw new Error('session.handoff received conflicting peerId and linkId values');
      }
      const resolvedPeerRef = p.peerId ?? p.linkId;
      if (resolvedPeerRef && p.targetUrl) {
        throw new Error('session.handoff cannot combine peerId/linkId with an explicit targetUrl');
      }
      if (resolvedPeerRef && !live.peerLinksStore) throw new Error(LINKS_ARE_OFF);
      if (p.targetBearerToken !== undefined && !p.targetBearerToken.trim()) {
        throw new Error('session.handoff targetBearerToken cannot be empty');
      }
      if (p.bearerToken !== undefined && !p.bearerToken.trim()) {
        throw new Error('session.handoff bearerToken cannot be empty');
      }

      let peerLabel: string | undefined;
      let resolvedLinkId: string | undefined;
      let resolvedToken: string | undefined = (p.targetBearerToken ?? p.bearerToken)?.trim() || undefined;
      if (resolvedPeerRef) {
        const directLink = live.peerLinksStore!.getLinkById(resolvedPeerRef);
        const activeLinks = live.peerLinksStore!.listLinks({ includeRevoked: false });
        let matchedLink =
          directLink && directLink.enabled && directLink.revokedAt === undefined
            ? directLink
            : activeLinks.find((l) => l.id === resolvedPeerRef);
        if (!matchedLink) {
          const originMatches = activeLinks.filter((l) => l.linkOrigin === resolvedPeerRef);
          if (originMatches.length === 1) {
            matchedLink = originMatches[0];
          }
        }
        if (!matchedLink) {
          throw new Error(`No linked computer fits "${resolvedPeerRef}".`);
        }
        resolvedLinkId = matchedLink.id;
        peerLabel = matchedLink.label;
        resolvedToken ??= await storedPeerToken(
          matchedLink,
          {
            read: (key) => secrets.resolveRefAsync(key, {}),
            has: (key) => secrets.has(key),
            outsideKey: (key) => secrets.outsideKey(key, {}),
          },
          `No token for "${matchedLink.label}" is stored here. Give the one that computer made for this one.`,
        );
      }

      if (!resolvedToken) {
        throw new Error('The other computer needs a token of its own to take this chat (targetBearerToken).');
      }
      const find = async (signal?: AbortSignal): Promise<PlaceOfComputer> => {
        if (!resolvedLinkId) return resolveSafeServiceDestination(p.targetUrl!, 'the address of the other computer', { signal });
        if (!live.peerLinksStore) throw new Error(LINKS_ARE_OFF);
        return live.peerLinksStore.placeOf({ linkId: resolvedLinkId, signal });
      };

      /** The chat and its agents go on there, so they can only be read here. A worktree with work that is nowhere else stays. */
      const close = async (sessions: readonly SessionRecord[]): Promise<void> => {
        if (p.markReadOnly === false) return;
        for (const { id, status, activeTurnId } of sessions) {
          if (status === 'running' || status === 'waiting_approval' || activeTurnId) engine.cancelTurn(id);
          const session = sink.getSession(id);
          if (!session) continue;
          if (session.status !== 'closed') {
            sink.commit([{
              sessionId: id,
              event: { type: 'session.updated', session: { ...session, activeTurnId: null, status: 'closed', updatedAt: Date.now() } },
            }]);
          }
          daemon.narrowSessionCeiling(id, undefined, { permissionMode: 'plan' });
        }
        for (const { id } of sessions) {
          daemon.execution?.mcpGateway.revokeBySession(id);
          await daemon.execution?.pythonPtc.teardownSession(id, { why: 'moved' }).catch(() => {});
          await evictCachedDriver(id);
        }
      };

      const { url } = await find(call?.signal);
      let left: WorkLeft[] = [];
      const { waits, moved } = moves.move({
        sessionId: p.sessionId,
        to: peerLabel ?? url.host,
        find,
        token: resolvedToken,
        targetProjectId: p.targetProjectId,
        includeGit: p.includeGit ?? p.includeDiff !== false,
        afterwards: async ({ worktreesWent }) => {
          if (live.daemonStopped || sink.isClosed()) return [];
          const sessions = handoffTree(sink.listSessions(), p.sessionId);
          await close(sessions);
          left = await workLeftInWorktrees(daemon, sessions, worktreesWent);
          return left.map(({ said }) => said);
        },
      }, call);
      if (waits) {
        // The session says how it ends.
        moved.catch(() => {});
        return { ok: true, sourceSessionId: p.sessionId, handedOff: false, waiting: true };
      }
      const { worktreesWent: _went, warnings, ...result } = await moved;
      const own = left.find(({ sessionId }) => sessionId === p.sessionId);
      return {
        ok: true,
        sourceSessionId: p.sessionId,
        ...(resolvedLinkId ? { peerId: resolvedLinkId } : {}),
        handedOff: true,
        readOnly: p.markReadOnly !== false,
        ...(own ? { worktreePreserved: true, dirtyFilesCount: own.dirtyFilesCount, unmergedCommitsCount: own.unmergedCommitsCount } : {}),
        ...result,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  });

  ctx.registerRpc({
    method: 'session.receiveHandoff',
    riskClass: 'write',
    description: 'Take in a session as a version of GoodVibes sends it that moves only its last messages: with its text and what is said of its branch and changes',
    inputSchema: z.object({
      sourceSessionId: z.string().min(1),
      title: z.string().min(1),
      driverId: DriverIdSchema.optional(),
      model: z.string().optional(),
      branchName: z.string().optional(),
      targetProjectId: z.string().min(1).optional(),
      messages: z.array(z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
        createdAt: z.number().optional(),
      })),
      checkpoints: z.array(z.object({
        id: z.string(),
        label: z.string().optional(),
        refName: z.string(),
        commitSha: z.string(),
        turnId: z.string().optional(),
        createdAt: z.number().optional(),
      })).optional(),
      gitDiff: z.object({
        diffStat: z.string(),
        unifiedDiff: z.string(),
        changedFiles: z.array(z.string()),
      }).optional(),
      security: HandoffSecurityStateSchema.optional(),
    }),
    handler: async (p) => {
      const project = resolveTargetProject(p.targetProjectId, 'receive handed-off session');
      const requestedDriver = p.driverId;
      const effectiveDriver = requestedDriver ?? sink.getSetting<DriverId>('drivers.default', 'native');
      assertDriverAllowedByManagedPolicy(effectiveDriver);
      const { title } = p;
      const tellWarnings = await runPreSessionHooks({
        projectId: project.id,
        title,
        cwd: project.path,
        ...(requestedDriver ? { driverId: requestedDriver } : {}),
        ...(p.model ? { model: p.model } : {}),
        source: 'handoff',
      });
      const created = engine.createSession({
        projectId: project.id,
        title,
        ...(requestedDriver ? { driverId: requestedDriver } : {}),
        ...(p.model ? { model: p.model } : {}),
        ...(p.branchName ? { branchName: p.branchName } : {}),
      });
      const now = Date.now();
      const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [];
      let idx = 0;
      for (const m of p.messages) {
        // Never allow remote handoff payloads to plant `role: 'system'` transcript messages
        const safeRole: 'user' | 'assistant' = m.role === 'assistant' ? 'assistant' : 'user';
        batch.push({
          sessionId: created.id,
          event: {
            type: 'message.upserted',
            message: {
              id: `ho_${created.id}_${idx}`,
              sessionId: created.id,
              role: safeRole,
              content: m.role === 'system' ? `[Transferred system note] ${m.content}` : m.content,
              deliveryState: 'sent',
              createdAt: m.createdAt ?? (now + idx),
              updatedAt: m.createdAt ?? (now + idx),
            },
          },
        });
        idx += 1;
      }
      // Remote checkpoints reference the SOURCE host's git history; NEVER commit them as local
      // `checkpoint.created` rows trusted by `hasSessionCheckpoint` / `git.checkpoint.restore`.
      const checkpointMetaList = p.checkpoints ?? [];
      const persistedCheckpointCount = checkpointMetaList.length;
      const hasGitDiff = Boolean(
        p.gitDiff
        && (p.gitDiff.diffStat.trim() || p.gitDiff.unifiedDiff.trim() || p.gitDiff.changedFiles.length > 0),
      );
      if (hasGitDiff || persistedCheckpointCount > 0 || p.branchName) {
        const checkpointSummaryLines = checkpointMetaList.map(
          (cp) => `- ${cp.label?.trim() || cp.refName} (${cp.commitSha.slice(0, 12)})`,
        );
        const diffSummary = [
          `[Handoff Metadata from ${p.sourceSessionId}]`,
          p.branchName ? `Branch: ${p.branchName}` : '',
          persistedCheckpointCount > 0
            ? `Source checkpoints (metadata only, not local git refs): ${persistedCheckpointCount}\n${checkpointSummaryLines.join('\n')}`
            : '',
          p.gitDiff && p.gitDiff.changedFiles.length > 0 ? `Changed files: ${p.gitDiff.changedFiles.join(', ')}` : '',
          p.gitDiff && p.gitDiff.diffStat.trim() ? `Diff stat:\n${p.gitDiff.diffStat.trim()}` : '',
          p.gitDiff && p.gitDiff.unifiedDiff.trim()
            ? `Unified diff:\n\`\`\`diff\n${p.gitDiff.unifiedDiff}\n\`\`\``
            : '',
        ].filter(Boolean).join('\n');
        // The clock of the machine it comes from can be ahead.
        const createdAt = Math.max(now + idx + persistedCheckpointCount, ...p.messages.slice(-1).map((m) => m.createdAt ?? 0));
        batch.push({
          sessionId: created.id,
          event: {
            type: 'message.upserted',
            message: {
              id: `ho_meta_${created.id}`,
              sessionId: created.id,
              // Never plant `role: 'system'` from remote handoff metadata (blocks non-peer device prompt injection too)
              role: 'user',
              content: diffSummary,
              deliveryState: 'sent',
              createdAt,
              updatedAt: createdAt,
            },
          },
        });
      }
      if (batch.length > 0) {
        sink.commit(batch);
      }
      applyArrivedSecurity(daemon, created.id, p.security, requestPrincipalStorage.getStore());
      if (p.messages.length === SENT_BY_OLDER_MESSAGES || (p.gitDiff?.unifiedDiff.length ?? 0) >= SENT_BY_OLDER_DIFF_CHARS) {
        engine.addNote({
          sessionId: created.id,
          id: `handoff_${created.id}`,
          text: 'This chat comes from an older GoodVibes, which sends the last 200 messages and the first 64 KB of a diff. If there was more, it stayed on the other computer. With the same version on both, all of it goes along.',
          tone: 'plain',
        });
      }
      tellWarnings(created.id);
      return {
        ok: true,
        sessionId: created.id,
        projectId: project.id,
        importedMessages: p.messages.length,
        checkpointMetadataCount: persistedCheckpointCount,
      };
    },
  });

  ctx.registerRpc({
    method: 'compaction.snapshots',
    riskClass: 'read',
    description: 'List pre-compaction conversation snapshots (optionally filtered by sessionId)',
    inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      if (p?.sessionId !== undefined) {
        assertSessionScope(p.sessionId);
      }
      const effectiveSessionId = p?.sessionId ?? caller?.sessionId;
      await daemon.formerSummaries.takeOver();
      const rawSnapshots = summariesOf(sink, effectiveSessionId).filter((s) => {
        if (!caller || (caller.kind === 'owner' && !caller.sessionId)) return true;
        const sess = sink.getSession(s.sessionId);
        return Boolean(sess && isPrincipalAllowedSession(caller, sess));
      });
      const payload = {
        snapshots: rawSnapshots.map((s) => ({
          snapshotId: s.snapshotId,
          sessionId: s.sessionId,
          timestamp: s.timestamp,
          trigger: s.trigger,
          strategy: s.strategy,
          messagesBefore: s.messagesBefore,
          messagesAfter: s.messagesAfter,
          tokensBeforeEstimate: s.tokensBeforeEstimate,
          tokensAfterEstimate: s.tokensAfterEstimate,
          lineage: s.lineage,
        })),
      };
      return cleanRpcOutputForPrincipal(payload, caller, buildExportRedactionContext());
    },
  });

  ctx.registerRpc({
    method: 'compaction.restore',
    riskClass: 'write',
    description: 'Inspect and restore a saved pre-compaction snapshot back into a session transcript',
    inputSchema: z.object({ sessionId: z.string().min(1), snapshotRef: z.string().min(1) }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('GoodVibes is stopping.');
      }
      await daemon.formerSummaries.takeOver();
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw noSuchChat();
      if (sess.status !== 'idle' || sess.activeTurnId) {
        throw new Error(whyNotIdle(sess));
      }
      const all = summariesOf(sink, p.sessionId);
      const snap = summaryCalled(p.snapshotRef, all);
      if (!snap) throw new Error(daemon.formerSummaries.whyNotAll() ?? NOT_KEPT);
      sink.flushStreamingDeltas();
      const restoredMessages = await undoSummaries(sink, dataDir, p.sessionId, all.slice(all.indexOf(snap)));
      await evictCachedDriver(p.sessionId);
      return { ok: true, snapshotId: snap.snapshotId, restoredMessages };
    }),
  });
}
