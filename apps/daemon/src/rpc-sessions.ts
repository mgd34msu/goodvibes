import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { z } from 'zod';
import {
  acpSelection,
  ApprovalAnswerSchema,
  ApprovalScopeSchema,
  AttachmentRecordSchema,
  AutonomyLevelSchema,
  autonomyLevelToPermissionMode,
  DriverIdSchema,
  HandoffSecurityStateSchema,
  PermissionModeSchema,
  holdsOnlyStarted,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  sameValues,
  THINKING_OPTION,
  withValue,
  type AttachmentRecord,
  type DriverId,
  type MessageRecord,
  type ModuleContext,
  type PermissionMode,
  type QueuedMessageRecord,
  type SessionEvent,
  type SessionRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import {
  COMPACT_COMMAND,
  programCommand,
  SteerNotPossibleError,
  SteerNotSentError,
  withAttachmentPaths,
  type DriverCommand,
} from '@goodvibes/driver-core';
import {
  applyContextEdits,
  CompactionManager,
  CompactionQualityError,
  compactConversationHistory,
  createContextEdit,
  estimateConversationTokens,
  NothingToCompactError,
  type CompactableMessage,
  type ContextEditEntry,
  type NativeDriverSession,
} from '@goodvibes/driver-native';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertWithinWorkspace,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
} from '@goodvibes/sandbox';
import { expandWorkspaceAtFileMentions } from '@goodvibes/tools-core';
import {
  diffWorktree,
  inspectWorktreeSafety,
  resolveCheckpointFolders,
  resolveGitRepoRoot,
  resolveSessionGitFolders,
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
  SingleRepoRestoreRollbackError,
} from '@goodvibes/vcs-git';
import {
  assertPrincipalCanAccessSession,
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  isAdminPrincipal,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isRestrictedDevicePrincipal,
  linkSessionLimit,
  reclampSessionCeilingForLiveGlobal,
  redactRpcOutputForPrincipal,
  requestPrincipalStorage,
  sanitizeAgentRunsForPrincipal,
  sanitizeSessionDetailForPrincipal,
  sanitizeSessionRecordForPrincipal,
  shouldStripHostPathsForPrincipal,
  toPrincipalKey,
  validateWorkspacePath,
  withKeyedLock,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { saveAttachmentFiles } from './attachment-files.ts';
import { firstPromptOfLastTurns } from './driver-reopen.ts';
import { applyArrivedSecurity, collectSecurityStateForSession } from './handoff-v2.ts';
import { intersectAndWriteNonOwnerSessionCeiling } from './non-owner-posture.ts';
import { peerOutboundTokenCandidateKeys, peerOutboundTokenSecretKey } from './opt-in-catalog.ts';
import { programAsking, resolveTurnDriver } from './turn-driver.ts';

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
    nextMessages,
    modelChoices,
    getTurnInjectionHistory,
    sessionCwdCache,
    pausedFleetSessions,
    pendingContextEdits,
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    sessionMutationLocks,
    secretValuesProvider,
    assertDriverAllowedByManagedPolicy,
    assertSessionTurnDriverAllowed,
    resolveTargetProject,
    resolveSessionCwd,
    runPreSessionHooks,
    runPreTurnHooksForSteer,
    markTriggerOrigin,
    isTriggerOrigin,
    deleteSessionProvenance,
  } = daemon;

  const buildExportRedactionContext = () =>
    buildDefaultExportRedactionContext({
      secretValues: secretValuesProvider(),
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });

  const assertSessionScope = (sessionId: string): void => {
    const caller = requestPrincipalStorage.getStore();
    if (caller?.sessionId && caller.sessionId !== sessionId) {
      throw new Error(`Forbidden: continuation token is scoped to session "${caller.sessionId}" and cannot access session "${sessionId}"`);
    }
    assertPrincipalCanAccessSession(caller, sink.getSession(sessionId));
  };

  const evictCachedDriver = async (sessionId: string): Promise<void> => {
    await idleDriverSessions.closeOf(sessionId);
    await nativeDriver?.evictSession(sessionId).catch(() => {});
  };

  const redactAttachments = (
    attachments: readonly AttachmentRecord[] | undefined,
  ): AttachmentRecord[] | undefined => {
    if (!attachments || attachments.length === 0) return undefined;
    const secretVals = secretValuesProvider();
    return attachments.map((att) => ({
      ...att,
      name: redactLocalText(att.name, secretVals),
      ...(att.path !== undefined ? { path: redactLocalText(att.path, secretVals) } : {}),
    }));
  };

  const extractValidAttachments = (raw: readonly unknown[] | undefined): AttachmentRecord[] | undefined => {
    if (!raw || raw.length === 0) return undefined;
    const valid: AttachmentRecord[] = [];
    for (const item of raw) {
      const parsed = AttachmentRecordSchema.safeParse(item);
      if (parsed.success) valid.push(parsed.data);
    }
    return valid.length > 0 ? valid : undefined;
  };

  const resolveSessionWorktreePath = (projectId: string, rawWorktreePath: string): string => {
    const caller = requestPrincipalStorage.getStore();
    if (caller?.sessionId !== undefined) {
      throw new Error(`Forbidden: continuation token scoped to session "${caller.sessionId}" cannot set or mutate worktreePath`);
    }
    if (shouldStripHostPathsForPrincipal(caller)) {
      throw new Error('Forbidden: restricted principal cannot set or mutate worktreePath');
    }
    if (isRestrictedDevicePrincipal(caller) || (caller?.kind === 'user' && caller.workspaceIds !== undefined)) {
      const proj = sink.listProjects().find((pr) => pr.id === projectId);
      if (!proj) {
        throw new Error(`Project not found: ${projectId}`);
      }
      if (!isPrincipalAllowedProject(caller, proj.id)) {
        throw new Error(`Forbidden: principal cannot access workspace "${projectId}"`);
      }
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
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      if (!isPrincipalAllowedProject(caller, p.projectId)) {
        throw new Error(`Forbidden: principal "${toPrincipalKey(caller!)}" cannot create sessions in workspace "${p.projectId}"`);
      }
      if (isRestrictedDevicePrincipal(caller)) {
        if (shouldStripHostPathsForPrincipal(caller) && p.worktreePath !== undefined) {
          throw new Error('Forbidden: restricted principal cannot set a custom worktreePath');
        }
        if (p.systemPrompt !== undefined) {
          throw new Error('Forbidden: restricted principal cannot set a custom systemPrompt');
        }
        if (p.turnInputParty !== undefined) {
          throw new Error('Forbidden: restricted principal cannot override turnInputParty');
        }
      }
      const requestedDriverId = p.driverId ?? sink.getSetting<DriverId>('drivers.default', 'native');
      assertDriverAllowedByManagedPolicy(requestedDriverId);
      const project = sink.listProjects().find((pr) => pr.id === p.projectId);
      if (!project) {
        throw new Error(`Project not found: ${p.projectId}`);
      }
      const safeWorktreePath = p.worktreePath !== undefined
        ? resolveSessionWorktreePath(p.projectId, p.worktreePath)
        : undefined;
      const safeTitle = p.title !== undefined
        ? redactLocalText(p.title, secretValuesProvider())
        : undefined;
      await runPreSessionHooks({
        projectId: p.projectId,
        title: safeTitle ?? 'New session',
        cwd: safeWorktreePath ?? project.path,
        ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        source: 'rpc',
      });
      const created = engine.createSession({
        projectId: p.projectId,
        ...(p.parentSessionId !== undefined ? { parentSessionId: p.parentSessionId } : {}),
        ...(safeTitle !== undefined ? { title: safeTitle } : {}),
        ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
        ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
        ...(p.acpAgentId !== undefined ? { acpAgentId: p.acpAgentId } : {}),
      });
      if (p.parentSessionId !== undefined) {
        exposure.inherit(p.parentSessionId, created.id);
        policy.taintLedger.inherit(p.parentSessionId, created.id);
        if (isTriggerOrigin(p.parentSessionId)) {
          markTriggerOrigin(created.id, p.parentSessionId);
        }
      }
      const isOutside = created.driverId !== 'native';
      if (isOutside && p.reasoningEffort !== undefined) {
        engine.updateSession(created.id, { options: withValue(created.options, THINKING_OPTION, p.reasoningEffort) });
      }
      daemon.narrowSessionCeiling(created.id, p.parentSessionId, {
        ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
        ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
        ...(p.reasoningEffort !== undefined && !isOutside ? { reasoningEffort: p.reasoningEffort } : {}),
        ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
      });
      daemon.narrowSessionCeiling(created.id, undefined, linkSessionLimit(live.peerLinksStore, caller));
      if (p.acpAgentId !== undefined) {
        const curOv = engine.getSessionOverrides(created.id) ?? {};
        engine.setSessionOverrides(created.id, { ...curOv, acpAgentId: p.acpAgentId });
      }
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
        if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
        if (existing.status === 'closed') {
          throw new Error(`Session "${p.sessionId}" is closed and cannot tighten ceiling`);
        }
        const beforeOverrides = engine.getSessionOverrides(p.sessionId);
        daemon.narrowSessionCeiling(p.sessionId, undefined, {
          ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
          ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
        });
        const afterOverrides = engine.getSessionOverrides(p.sessionId);
        const overridesChanged =
          JSON.stringify(beforeOverrides ?? null) !== JSON.stringify(afterOverrides ?? null);
        // An external program is left running: its next turn applies what changed (turn-pipeline.ts).
        if (overridesChanged) {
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
        const redactedOverrides = safeOverrides
          ? (isRestrictedDevicePrincipal(caller)
              ? redactValue(safeOverrides, 'export', buildExportRedactionContext())
              : redactValue(safeOverrides, 'local', { secretValues: secretValuesProvider() }))
          : null;
        return { ok: true, overrides: redactedOverrides };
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
    description: 'Set owner-only per-session permissionMode, autonomyLevel, reasoningEffort, or systemPrompt overrides (never mutating global daemon settings)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      permissionMode: PermissionModeSchema.optional(),
      autonomyLevel: AutonomyLevelSchema.optional(),
      reasoningEffort: ReasoningEffortSchema.optional(),
      systemPrompt: z.string().optional(),
      acpAgentId: z.string().trim().min(1).max(64).nullable().optional(),
      replace: z.boolean().optional(),
      clear: z.boolean().optional(),
    }),
    handler: async (p) => {
      let evictedDriver: { readonly session: { stop: () => Promise<void> } } | undefined;
      const result = await withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
        assertSessionScope(p.sessionId);
        const existing = sink.getSession(p.sessionId);
        if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
        if (existing.status === 'closed') {
          throw new Error(`Session "${p.sessionId}" is closed and cannot modify overrides`);
        }
        if (
          !p.clear
          && p.permissionMode !== undefined
          && p.autonomyLevel !== undefined
          && autonomyLevelToPermissionMode(p.autonomyLevel) !== p.permissionMode
        ) {
          throw new Error(
            `Conflicting session override: permissionMode="${p.permissionMode}" does not match autonomyLevel="${p.autonomyLevel}"`,
          );
        }
        const previous = engine.getSessionOverrides(p.sessionId);
        const preservedOtherParty =
          previous?.turnInputParty?.party === 'other' ? previous.turnInputParty : undefined;
        const isNonOwnerSession = preservedOtherParty !== undefined;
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
          const baseObj = p.replace ? {} : (previous ?? {});
          const { acpAgentId: _droppedAcp, ...baseWithoutAcp } = baseObj;
          const base = p.acpAgentId === null ? baseWithoutAcp : baseObj;
          const effectiveMode = p.permissionMode !== undefined
            ? policy.clampPermissionMode(p.permissionMode)
            : p.autonomyLevel !== undefined
              ? policy.clampPermissionMode(autonomyLevelToPermissionMode(p.autonomyLevel))
              : undefined;
          const effectiveAutonomy = p.autonomyLevel !== undefined
            ? policy.clampAutonomyLevel(p.autonomyLevel)
            : p.permissionMode !== undefined
              ? policy.clampAutonomyLevel(permissionModeToAutonomyLevel(p.permissionMode))
              : undefined;
          const next = {
            ...base,
            ...(preservedOtherParty ? { turnInputParty: preservedOtherParty } : {}),
            ...(effectiveMode !== undefined ? { permissionMode: effectiveMode } : {}),
            ...(effectiveAutonomy !== undefined ? { autonomyLevel: effectiveAutonomy } : {}),
            ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
            ...(typeof p.acpAgentId === 'string' ? { acpAgentId: p.acpAgentId } : {}),
          };
          engine.setSessionOverrides(p.sessionId, Object.keys(next).length > 0 ? next : undefined);
          // Owner explicit permissionMode/autonomyLevel overrides replace the ceiling, except on a
          // channel session, whose ceiling they only intersect downward (never deleting or widening).
          if ((effectiveMode !== undefined || effectiveAutonomy !== undefined) && !isNonOwnerSession) {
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
        // Evict any cached DriverSession synchronously inside the lock, then await slow stop() + nativeDriver
        // eviction outside the lock so concurrent `turn.send` calls see persisted overrides immediately.
        // An external program is left running: its next turn applies what changed (turn-pipeline.ts).
        const active = activeDriverSessions.get(p.sessionId);
        if (active?.session.driverId === 'native') {
          activeDriverSessions.delete(p.sessionId);
          evictedDriver = active;
        }
        return { ok: true, previous: previous ?? null };
      });
      if (evictedDriver) {
        await evictedDriver.session.stop().catch(() => {});
      }
      await nativeDriver?.evictSession(p.sessionId).catch(() => {});
      return result;
    },
  });

  ctx.registerRpc({
    method: 'session.update',
    riskClass: 'write',
    description: 'Update session title, driver, model with its options, or worktree',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      title: z.string().optional(),
      driverId: DriverIdSchema.optional(),
      model: z.string().nullable().optional(),
      /** What changes for the model, by the ids `drivers.models` gives; `null` leaves it to the program. */
      options: z.array(z.object({
        id: z.string().min(1).max(300),
        value: z.union([z.string().max(300), z.boolean(), z.null()]),
      })).max(32).optional(),
      acpAgentId: z.string().trim().min(1).max(64).nullable().optional(),
      worktreePath: z.string().optional(),
      branchName: z.string().optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const existing = sink.getSession(p.sessionId);
      if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
      if (existing.status === 'closed') {
        throw new Error(`Session "${p.sessionId}" is closed and cannot be updated`);
      }
      const caller = requestPrincipalStorage.getStore();
      if (p.worktreePath !== undefined && caller?.sessionId !== undefined) {
        throw new Error(`Forbidden: continuation token scoped to session "${caller.sessionId}" cannot mutate session worktreePath`);
      }
      if (p.worktreePath !== undefined && shouldStripHostPathsForPrincipal(caller)) {
        throw new Error('Forbidden: restricted principal cannot set a custom worktreePath');
      }
      // An outside program ends its reply as it began it; another program or model starts with the next message.
      const atWork = activeDriverSessions.get(p.sessionId)?.session.driverId ?? existing.driverId;
      if (
        (p.worktreePath !== undefined
          || (atWork === 'native' && (p.driverId !== undefined || p.model !== undefined || p.acpAgentId !== undefined)))
        && (existing.status !== 'idle' || Boolean(existing.activeTurnId))
      ) {
        throw new Error(
          `Cannot mutate worktreePath, driverId, model, or acpAgentId while session "${p.sessionId}" has an active turn (status: "${existing.status}")`,
        );
      }
      if (p.driverId !== undefined) {
        assertDriverAllowedByManagedPolicy(p.driverId);
      }
      let safeWorktreePath: string | undefined;
      if (p.worktreePath !== undefined) {
        safeWorktreePath = resolveSessionWorktreePath(existing.projectId, p.worktreePath);
      }
      const safeTitle = p.title !== undefined
        ? redactLocalText(p.title, secretValuesProvider())
        : undefined;
      // Another program or ACP agent has models of its own: it starts with the one last picked for it.
      const nextDriverId = p.driverId ?? existing.driverId;
      const programChanges = nextDriverId !== existing.driverId || (nextDriverId === 'acp' && p.acpAgentId !== undefined);
      const nextModel = programChanges && p.model === undefined
        ? engine.rememberedModel(nextDriverId, p.acpAgentId ?? undefined) ?? null
        : p.model;
      const moved = programChanges || nextModel !== undefined
        ? modelChoices.move(existing, {
            driverId: nextDriverId,
            model: (nextModel === undefined ? existing.model : nextModel) ?? undefined,
            acpAgentId: p.acpAgentId ?? (programChanges ? undefined : modelChoices.programOf(existing).acpAgentId),
          })
        : undefined;
      const updated = engine.updateSession(p.sessionId, {
        ...p,
        options: moved && !sameValues(moved.options, existing.options) ? moved.options : undefined,
        ...(nextModel !== undefined ? { model: nextModel } : {}),
        ...(safeTitle !== undefined ? { title: safeTitle } : {}),
        ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
      });
      if (safeTitle !== undefined && updated.title !== existing.title) {
        // One that does not run, or cannot be told, gets the title with its next start or message.
        void activeDriverSessions.get(p.sessionId)?.session.setTitle?.(updated.title).catch(() => {});
      }
      const acpAgentId = p.acpAgentId === undefined && programChanges ? null : p.acpAgentId;
      if (acpAgentId !== undefined) {
        const prevOv = engine.getSessionOverrides(p.sessionId) ?? {};
        const { acpAgentId: _prevAcp, ...restOv } = prevOv;
        const nextOv = acpAgentId === null ? restOv : { ...restOv, acpAgentId };
        engine.setSessionOverrides(p.sessionId, Object.keys(nextOv).length > 0 ? nextOv : undefined);
      }
      // An outside program is left as it is: the next message starts what the session needs then.
      if (
        (p.worktreePath !== undefined || p.driverId !== undefined || p.model === null || p.acpAgentId !== undefined)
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
        ...(moved?.notice ? { notice: moved.notice } : {}),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.search',
    riskClass: 'read',
    description: 'Search sessions and message transcripts across the workspace',
    inputSchema: z.object({ query: z.string(), limit: z.number().int().min(1).max(200).optional() }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const rawResults = await sink.searchSessionsAndMessagesAsync(p.query, p.limit ?? 50);
      const exportCtx = buildExportRedactionContext();
      const filteredSessions = rawResults.sessions
        .filter((s) => isPrincipalAllowedSession(caller, s))
        .map((s) => sanitizeSessionRecordForPrincipal(s, caller, exportCtx));
      const allowedSids = new Set(sink.listSessions().filter((s) => isPrincipalAllowedSession(caller, s)).map((s) => s.id));
      const scopedResults = {
        sessions: filteredSessions,
        messages: rawResults.messages.filter((m) => allowedSids.has(m.sessionId)),
      };
      if (isRestrictedDevicePrincipal(caller)) {
        const redacted = redactValue(scopedResults, 'export', buildExportRedactionContext()) as typeof scopedResults;
        const tokens = p.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (tokens.length === 0) return redacted;
        const matchesAllTokens = (text: string): boolean => {
          const lower = text.toLowerCase();
          return tokens.every((tok) => lower.includes(tok));
        };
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
      return redactValue(scopedResults, 'local', { secretValues: secretValuesProvider() }) as typeof scopedResults;
    },
  });

  ctx.registerRpc({
    method: 'session.fork',
    riskClass: 'write',
    description: 'Fork an existing session into a new branch session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      title: z.string().optional(),
      upToMessageId: z.string().optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const source = sink.getSession(p.sessionId);
      if (!source) throw new Error(`Session not found: ${p.sessionId}`);
      const safeForkTitle = p.title !== undefined
        ? redactLocalText(p.title, secretValuesProvider())
        : undefined;
      await runPreSessionHooks({
        projectId: source.projectId,
        title: safeForkTitle ?? redactLocalText(`${source.title} (fork)`, secretValuesProvider()),
        cwd: resolveSessionCwd(p.sessionId),
        driverId: source.driverId,
        ...(source.model !== undefined ? { model: source.model } : {}),
        source: 'fork',
      });
      const forked = engine.forkSession(p.sessionId, {
        ...(safeForkTitle !== undefined ? { title: safeForkTitle } : {}),
        ...(p.upToMessageId !== undefined ? { upToMessageId: p.upToMessageId } : {}),
      });
      exposure.inherit(p.sessionId, forked.id);
      policy.taintLedger.inherit(p.sessionId, forked.id);
      if (isTriggerOrigin(p.sessionId)) {
        markTriggerOrigin(forked.id, p.sessionId);
      }
      const caller = requestPrincipalStorage.getStore();
      daemon.narrowSessionCeiling(forked.id, p.sessionId, linkSessionLimit(live.peerLinksStore, caller));
      return sanitizeSessionRecordForPrincipal(forked, caller, buildExportRedactionContext());
    }),
  });

  ctx.registerRpc({
    method: 'session.rewind',
    riskClass: 'write',
    description: 'Rewind conversation messages back to a chosen message anchor or clear all messages (optionally restoring its workspace checkpoint)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      upToMessageId: z.string().min(1).optional(),
      clearAll: z.boolean().optional(),
      restoreWorkspace: z.boolean().optional(),
    }).refine(
      (val) => Boolean(val.upToMessageId) !== Boolean(val.clearAll === true),
      { message: 'Provide exactly one of upToMessageId or clearAll: true' },
    ),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      if (p.restoreWorkspace === true && caller && !isAdminPrincipal(caller)) {
        throw new Error('Forbidden: restoring workspace checkpoints via session.rewind requires owner or admin authorization');
      }
      const targetSession = sink.getSession(p.sessionId);
      if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
      if (targetSession.status !== 'idle' || targetSession.activeTurnId) {
        throw new Error(`Cannot rewind session while status is "${targetSession.status}"`);
      }
      const priorMsgs = sink.listMessages(p.sessionId);
      let firstRemovedTurnId: string | undefined;
      let expectedRemovedCount = 0;
      if (p.clearAll === true) {
        firstRemovedTurnId = priorMsgs.find((m) => m.turnId)?.turnId;
        expectedRemovedCount = priorMsgs.length;
      } else {
        const anchorIdx = priorMsgs.findIndex((m) => m.id === p.upToMessageId);
        if (anchorIdx < 0) {
          throw new Error(`Message not found in session ${p.sessionId}: ${p.upToMessageId}`);
        }
        // Auto-checkpoints capture workspace state BEFORE each turn starts; only restore the first REMOVED turn's pre-turn checkpoint
        const removedSlice = priorMsgs.slice(anchorIdx + 1);
        firstRemovedTurnId = removedSlice.find((m) => m.turnId)?.turnId;
        expectedRemovedCount = removedSlice.length;
      }
      let workspaceRestored = false;
      let leftAlone: readonly string[] = [];
      let safetyCheckpointsToRecord: readonly import('@goodvibes/contracts').CheckpointRecord[] = [];
      if (p.restoreWorkspace && expectedRemovedCount > 0 && firstRemovedTurnId) {
        const restored = await daemon.execution?.restoreTurnCheckpoints({ sessionId: p.sessionId, firstRemovedTurnId });
        if (restored) {
          workspaceRestored = restored.workspaceRestored;
          safetyCheckpointsToRecord = restored.safetyCheckpoints;
          leftAlone = restored.leftAlone ?? [];
        }
      }
      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('Daemon is shutting down');
      }
      const liveSess = sink.getSession(p.sessionId);
      if (!liveSess) {
        throw new Error(`Session "${p.sessionId}" was deleted during rewind`);
      }
      for (const safetyCp of safetyCheckpointsToRecord) {
        sink.recordCheckpoint(safetyCp);
      }
      if (liveSess.status !== 'idle' || liveSess.activeTurnId) {
        throw new Error(`Cannot commit rewind for session "${p.sessionId}": status changed to "${liveSess.status}"`);
      }
      const removed = sink.rewindSessionMessages(
        p.sessionId,
        p.clearAll === true ? null : p.upToMessageId!,
        secretValuesProvider(),
      );
      pendingContextEdits.delete(p.sessionId);
      await daemon.execution?.onSessionRewind(p.sessionId);
      await evictCachedDriver(p.sessionId);
      return {
        ok: true,
        removedMessages: removed,
        workspaceRestored,
        ...(leftAlone.length > 0 ? { leftAlone } : {}),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.export',
    riskClass: 'read',
    description: 'Export a session as Markdown or export-tier redacted JSON',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      format: z.enum(['markdown', 'json']).optional(),
      redactForExport: z.boolean().optional(),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const principal = requestPrincipalStorage.getStore();
      const detail = await sink.getSessionDetailAsync(p.sessionId);
      if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
      const forceExportRedaction = isRestrictedDevicePrincipal(principal) || principal?.kind === 'device' || p.redactForExport !== false;
      const exportCtx = buildExportRedactionContext();
      const secretVals = exportCtx.secretValues;
      if ((p.format ?? 'markdown') === 'json') {
        return {
          format: 'json',
          content: JSON.stringify(sanitizeSessionDetailForPrincipal(detail, principal, exportCtx, forceExportRedaction), null, 2),
        };
      }
      const sanitize = (text: string): string =>
        forceExportRedaction ? redactExportText(text, exportCtx) : redactLocalText(text, secretVals);
      const lines = [`# ${sanitize(detail.session.title)}`, ''];
      for (const m of detail.messages) {
        if (holdsOnlyStarted(m)) continue;
        lines.push(`## ${m.role.toUpperCase()}`, '');
        if (m.thinking) {
          lines.push('<details><summary>Thinking</summary>', '', sanitize(m.thinking), '', '</details>', '');
        }
        lines.push(sanitize(m.content), '');
        if (m.tools && m.tools.length > 0) {
          for (const t of m.tools) {
            lines.push(`- **${sanitize(t.toolName)}** (${t.status}): ${sanitize(t.label)}`);
          }
          lines.push('');
        }
      }
      return { format: 'markdown', content: lines.join('\n') };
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
      if (p.worktreePath && caller && !isAdminPrincipal(caller)) {
        throw new Error(`Forbidden: principal "${toPrincipalKey(caller)}" requires admin scope to force-discard a preserved worktree path`);
      }
      const existingBeforeDelete = sink.getSession(p.sessionId);
      if (p.forceDeleteWorktree === true && !existingBeforeDelete && !p.worktreePath) {
        throw new Error(
          `Cannot discard preserved worktree: session "${p.sessionId}" no longer exists and no worktreePath was provided`,
        );
      }
      const existingWorkspacesBeforeDelete = sink.listSessionWorkspaces(p.sessionId);
      const existingProject = existingBeforeDelete
        ? sink.listProjects().find((pr) => pr.id === existingBeforeDelete.projectId)
        : undefined;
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
      pendingContextEdits.delete(p.sessionId);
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
        const extraNote = extraCount > 0 ? ` (and ${extraCount} additional managed worktree(s))` : '';
        const branchNote = primary.branchName ? ` on branch "${primary.branchName}"` : '';
        const warning = `Preserved managed worktree "${primary.worktreePath}"${branchNote}${extraNote} because it has ${primary.reason}. Merge or remove it manually, or pass forceDeleteWorktree: true to force deletion.`;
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
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      const detail = await sink.getSessionDetailAsync(
        p.sessionId,
        p.maxChars !== undefined ? { maxChars: p.maxChars, before: p.before } : undefined,
      );
      if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
      const suggestion = nextMessages.after(p.sessionId, detail.messages.at(-1)?.id);
      const activity = programActivities.of(p.sessionId);
      return sanitizeSessionDetailForPrincipal(
        { ...detail, ...(suggestion ? { suggestion } : {}), ...(activity ? { activity } : {}) },
        caller,
        buildExportRedactionContext(),
      );
    },
  });

  /** The outside program that answers the session and its commands; `undefined` for GoodVibes' own agent. */
  const outsideProgram = async (session: SessionRecord): Promise<{
    readonly program: string;
    readonly commands: readonly DriverCommand[] | undefined;
    /** Only an ACP agent may be without a way to shorten its conversation. */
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
      if (!session) throw new Error(`Session not found: ${p.sessionId}`);
      const outside = await outsideProgram(session);
      return outside ? { program: outside.program, commands: outside.commands ?? [] } : { commands: [] };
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
      return redactRpcOutputForPrincipal(
        { outputs: sink.getToolOutputs(p.sessionId, p.turnId, p.callIds) },
        requestPrincipalStorage.getStore(),
        buildExportRedactionContext(),
      );
    },
  });

  ctx.registerRpc({
    method: 'session.agentRuns',
    riskClass: 'read',
    description: 'Fetch the work of agents and workflow steps the replies of a session started',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      agentIds: z.array(z.string().min(1)).min(1).max(64),
    }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      const runs = sink.getAgentRuns(p.sessionId, p.agentIds);
      return { agents: sanitizeAgentRunsForPrincipal(runs, requestPrincipalStorage.getStore(), buildExportRedactionContext()) };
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
      if (!sink.getSession(p.sessionId)) throw new Error(`Session not found: ${p.sessionId}`);
      engine.addNote(p);
      return { ok: true };
    },
  });

  ctx.registerRpc({
    method: 'turn.send',
    riskClass: 'write',
    description: 'Send a prompt with optional multimodal attachments (starts turn if idle, or enqueues visible follow-up if running)',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      content: z.string().min(1),
      attachments: z.array(AttachmentRecordSchema).max(16).optional(),
    }),
    // Serialize admission + active-turn registration only; `engine.sendMessage` returns synchronously
    // without awaiting LLM turn completion, so `turn.cancel` and `turn.steer` can never deadlock.
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const targetSession = sink.getSession(p.sessionId);
      if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
      if (targetSession.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
      if (!p.content.trim()) throw new Error('Message content cannot be empty');
      await assertSessionTurnDriverAllowed(targetSession, p.content);
      const caller = requestPrincipalStorage.getStore();
      const isPeerCaller = isPeerPrincipal(caller);
      const isNonAdminCaller = isRestrictedDevicePrincipal(caller);
      const isContinuationCaller = caller?.sessionId !== undefined;
      reclampSessionCeilingForLiveGlobal(sink, engine, policy, p.sessionId);
      let effectiveContent = p.content;
      const sessionOv = engine.getSessionOverrides(p.sessionId);
      const skipAtFileExpansion =
        isPeerCaller
        || isNonAdminCaller
        || isContinuationCaller
        || sessionOv?.turnInputParty?.party === 'other';
      if (!skipAtFileExpansion && /@[A-Za-z0-9_./-]/.test(p.content) && !p.content.includes('<file path="')) {
        const proj = sink.listProjects().find((pr) => pr.id === targetSession.projectId);
        const sessionCwd = targetSession.worktreePath ?? proj?.path;
        if (sessionCwd && existsSync(sessionCwd)) {
          const effectiveMode = policy.clampPermissionMode(
            sessionOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const candidateRe = /(?:^|(?<=[\s(\["']))@([A-Za-z0-9_./-]{1,200})/g;
          const seenCandidates = new Set<string>();
          const allowedAtPaths = new Set<string>();
          let match: RegExpExecArray | null;
          while ((match = candidateRe.exec(p.content)) !== null && seenCandidates.size < 32) {
            const rawRel = match[1]!;
            if (seenCandidates.has(rawRel)) continue;
            seenCandidates.add(rawRel);
            let containedFull: string;
            try {
              containedFull = assertWithinWorkspace(sessionCwd, rawRel);
            } catch {
              continue;
            }
            const evalInput = {
              sessionId: p.sessionId,
              workspaceRoot: sessionCwd,
              riskClass: 'read' as const,
              summary: `Expand @${rawRel} mention in prompt`,
              targetPaths: [rawRel, containedFull],
              rawInput: { path: rawRel },
              goodvibesHomes: [dataDir],
              mode: effectiveMode,
              ...(sessionOv?.turnInputParty ? { turnInputParty: sessionOv.turnInputParty } : {}),
            };
            const readDecision = await policy.evaluate({
              ...evalInput,
              toolName: 'read',
            });
            if (readDecision.action === 'allow') {
              const legacyReadFileDecision = await policy.evaluate({
                ...evalInput,
                toolName: 'read_file',
              });
              if (legacyReadFileDecision.action === 'allow') {
                allowedAtPaths.add(rawRel);
              }
            }
          }
          if (allowedAtPaths.size > 0) {
            effectiveContent = expandWorkspaceAtFileMentions(
              p.content,
              sessionCwd,
              secretValuesProvider(),
              64 * 1024,
              8,
              (relPath) => allowedAtPaths.has(relPath),
            ).expanded;
          }
        }
      }
      const safeEffectiveContent = redactLocalText(effectiveContent, secretValuesProvider());
      const safeAttachments = redactAttachments(p.attachments);
      if (pausedFleetSessions.has(p.sessionId)) {
        const now = Date.now();
        const existingQueue = sink.listQueued(p.sessionId);
        const item: QueuedMessageRecord = {
          id: `q_${randomUUID().slice(0, 12)}`,
          sessionId: p.sessionId,
          content: safeEffectiveContent,
          position: existingQueue.length > 0 ? existingQueue.at(-1)!.position + 1 : 0,
          ...(safeAttachments && safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
          createdAt: now,
        };
        sink.enqueueQueuedMessage(item, safeAttachments);
        return { queued: true as const, paused: true as const, messageId: item.id, queuedItem: item };
      }
      fleet.clearSessionTerminated(p.sessionId);
      return nextMessages.typedBy(engine.sendMessage(p.sessionId, safeEffectiveContent, {
        attachments: safeAttachments,
        explicitOwnerTurn: true,
      }));
    }),
  });

  ctx.registerRpc({
    method: 'turn.cancel',
    riskClass: 'write',
    description: 'Cancel the active turn in a session',
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async (p) => {
      assertSessionScope(p.sessionId);
      // A program can take some seconds to end; the session shows it until then.
      return { ok: true, cancelled: programActivities.stop(p.sessionId).cancelled };
    },
  });

  ctx.registerRpc({
    method: 'turn.steer',
    riskClass: 'write',
    description: 'Interrupt/steer the active turn with a new prompt and optional attachments',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      content: z.string().min(1),
      attachments: z.array(AttachmentRecordSchema).max(16).optional(),
    }),
    handler: async (p) => {
     // Counted from before any wait: a Stop from here on also holds for this steer.
     const stops = engine.stopCount(p.sessionId);
     const assertNotStopped = (): void => {
       if (engine.stopCount(p.sessionId) !== stops) throw new SteerNotSentError();
     };
     return withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const session = sink.getSession(p.sessionId);
      if (!session) throw new Error(`Session not found: ${p.sessionId}`);
      if (session.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
      if (pausedFleetSessions.has(p.sessionId)) {
        throw new Error(`Session "${p.sessionId}" is paused via fleet.pause; call fleet.resume to continue`);
      }
      if (!p.content.trim()) throw new Error('Steer content cannot be empty');
      await assertSessionTurnDriverAllowed(session, p.content);
      assertNotStopped();
      reclampSessionCeilingForLiveGlobal(sink, engine, policy, p.sessionId);
      const ds = activeDriverSessions.get(p.sessionId);
      const sessionOv = engine.getSessionOverrides(p.sessionId);
      const effectivePermMode = policy.clampPermissionMode(
        sessionOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
      );
      const nowNonOwner = sessionOv?.turnInputParty?.party === 'other';
      const safeContent = redactLocalText(p.content, secretValuesProvider());
      const safeAttachments = redactAttachments(p.attachments);
      const steerOpts = { explicitOwnerTurn: true };
      // One of a program's own commands needs a turn to itself, so it comes after this one.
      const typed = ds && ds.session.driverId !== 'native' ? programCommand(safeContent) : undefined;
      if (typed && session.status !== 'idle' && ds?.session.commands?.()?.some(({ name }) => name === typed.name)) {
        const { messageId } = nextMessages.typedBy(engine.sendMessage(p.sessionId, safeContent, {
          ...steerOpts,
          ...(safeAttachments ? { attachments: safeAttachments } : {}),
        }));
        return { steeredInPlace: false, steered: false, messageId };
      }
      // A changed level restarts only GoodVibes' own agent. The message goes into the running reply of
      // another program, and its next turn applies the level.
      if (
        ds?.session.driverId === 'native'
        && (
          ds.permissionMode !== effectivePermMode
          || nowNonOwner
        )
      ) {
        activeDriverSessions.delete(p.sessionId);
        if (session.status === 'idle') {
          await ds.session.stop().catch(() => {});
          if (live.daemonStopped || sink.isClosed()) {
            throw new Error('Daemon shutting down');
          }
          const liveAfterStop = sink.getSession(p.sessionId);
          if (!liveAfterStop) throw new Error(`Session not found: ${p.sessionId}`);
          if (liveAfterStop.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
          if (pausedFleetSessions.has(p.sessionId)) {
            throw new Error(`Session "${p.sessionId}" is paused via fleet.pause; call fleet.resume to continue`);
          }
          fleet.clearSessionTerminated(p.sessionId);
          const res = engine.steerMessage(p.sessionId, safeContent, safeAttachments, steerOpts);
          return { steeredInPlace: false, ...res };
        }
        let res: ReturnType<typeof engine.steerMessage>;
        try {
          fleet.clearSessionTerminated(p.sessionId);
          res = engine.steerMessage(p.sessionId, safeContent, safeAttachments, steerOpts);
        } catch (err) {
          await ds.session.stop().catch(() => {});
          throw err;
        }
        await ds.session.stop().catch(() => {});
        return { steeredInPlace: false, ...res };
      }
      const takesAttachments = ds !== undefined && ds.session.driverId !== 'native';
      if (session?.status === 'running' && ds?.session.steer && (takesAttachments || !safeAttachments || safeAttachments.length === 0)) {
        const files = safeAttachments ? await saveAttachmentFiles(dataDir, p.sessionId, safeAttachments) : [];
        const preSteerHook = await runPreTurnHooksForSteer({
          sessionId: p.sessionId,
          cwd: resolveSessionCwd(p.sessionId),
          prompt: safeContent,
        });
        if (!preSteerHook.allowed) {
          throw new Error(preSteerHook.reason ?? 'Steer blocked by pre-turn hook');
        }
        assertNotStopped();
        const hookedContent = redactLocalText(preSteerHook.prompt, secretValuesProvider());
        const liveSessAfterHook = sink.getSession(p.sessionId);
        if (!liveSessAfterHook) {
          throw new Error(`Session not found: ${p.sessionId}`);
        }
        if (liveSessAfterHook.status === 'closed') {
          throw new Error(`Session "${p.sessionId}" is closed`);
        }
        if (pausedFleetSessions.has(p.sessionId)) {
          throw new Error(`Session "${p.sessionId}" is paused via fleet.pause; call fleet.resume to continue`);
        }
        // Re-verify live security boundaries after awaiting pre-turn hooks so a concurrent
        // non-owner transition or permission-mode change cannot bypass boundary checks.
        const postHookOv = engine.getSessionOverrides(p.sessionId);
        const postHookPermMode = policy.clampPermissionMode(
          postHookOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
        );
        const postHookNonOwner = postHookOv?.turnInputParty?.party === 'other';
        const liveDsAfterHook = activeDriverSessions.get(p.sessionId);
        const boundaryChangedDuringHook = Boolean(
          liveDsAfterHook?.session.driverId === 'native'
          && (
            liveDsAfterHook.permissionMode !== postHookPermMode
            || postHookNonOwner
          ),
        );
        let inPlaceSteerDelivered = false;
        if (boundaryChangedDuringHook && liveDsAfterHook) {
          if (activeDriverSessions.get(p.sessionId) === liveDsAfterHook) {
            activeDriverSessions.delete(p.sessionId);
          }
          await liveDsAfterHook.session.stop().catch(() => {});
        } else if (liveSessAfterHook.status === 'running' && liveDsAfterHook?.session.steer) {
          try {
            await liveDsAfterHook.session.steer(
              withAttachmentPaths(hookedContent, files),
              files,
              true,
              // What is set for another model waits for the message that runs on it.
              liveSessAfterHook.model === liveDsAfterHook.model ? liveSessAfterHook.options : undefined,
            );
            inPlaceSteerDelivered = true;
          } catch (err) {
            // Only a steer that cannot join the running turn becomes a message of its own.
            if (!(err instanceof SteerNotPossibleError)) throw err;
          }
        }
        if (inPlaceSteerDelivered) {
          const freshSess = sink.isClosed() ? undefined : sink.getSession(p.sessionId);
          if (live.daemonStopped || sink.isClosed() || !freshSess) {
            throw new Error(`Session not found: ${p.sessionId}`);
          }
          const now = Date.now();
          const steerMessageId = randomUUID();
          sink.commit([
            {
              event: {
                type: 'message.upserted',
                message: {
                  id: steerMessageId,
                  sessionId: p.sessionId,
                  ...(freshSess.activeTurnId ? { turnId: freshSess.activeTurnId } : {}),
                  role: 'user',
                  content: hookedContent,
                  ...(safeAttachments && safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
                  driverId: freshSess.driverId,
                  deliveryState: 'sent',
                  createdAt: now,
                  updatedAt: now,
                },
              },
              sessionId: p.sessionId,
            },
          ]);
          if (liveDsAfterHook) liveDsAfterHook.seenThrough = steerMessageId;
          return { steeredInPlace: true, messageId: steerMessageId };
        }
        if (live.daemonStopped || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        const liveAfterFallback = sink.getSession(p.sessionId);
        if (!liveAfterFallback) {
          throw new Error(`Session not found: ${p.sessionId}`);
        }
        if (liveAfterFallback.status === 'closed') {
          throw new Error(`Session "${p.sessionId}" is closed`);
        }
        if (pausedFleetSessions.has(p.sessionId)) {
          throw new Error(`Session "${p.sessionId}" is paused via fleet.pause; call fleet.resume to continue`);
        }
        // Pass unhooked `safeContent` on fallback because SessionEngine runs `onPreTurn` hooks
        // when dispatching the event-sourced turn (avoids double hook execution on `hookedContent`).
        assertNotStopped();
        fleet.clearSessionTerminated(p.sessionId);
        const res = nextMessages.typedBy(engine.steerMessage(p.sessionId, safeContent, safeAttachments, steerOpts));
        return { steeredInPlace: false, ...res };
      }
      fleet.clearSessionTerminated(p.sessionId);
      const res = nextMessages.typedBy(engine.steerMessage(p.sessionId, safeContent, safeAttachments, steerOpts));
      return { steeredInPlace: false, ...res };
     });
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
      if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
      if (targetSession.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
      if (!p.content.trim()) throw new Error('Queued message content cannot be empty');
      const queuedExists = sink.listQueued(p.sessionId).some((q) => q.id === p.itemId);
      if (!queuedExists) throw new Error(`Queued message not found: ${p.itemId}`);
      const safeQueuedContent = redactLocalText(p.content, secretValuesProvider());
      engine.editQueuedMessage(p.sessionId, p.itemId, safeQueuedContent);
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
      if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
      if (targetSession.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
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
    }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const approval = sink.getApproval(p.approvalId);
      if (caller?.sessionId) {
        if (!approval || approval.sessionId !== caller.sessionId) {
          throw new Error(
            `Forbidden: continuation token is scoped to session "${caller.sessionId}" and cannot resolve approval "${p.approvalId}"`,
          );
        }
        if (p.scope === 'always' || p.scope === 'workspace') {
          throw new Error(
            `Forbidden: single-session continuation token scoped to session "${caller.sessionId}" cannot widen approval scope to "${p.scope}" (only "once" or "session" is permitted)`,
          );
        }
      }
      if (!approval) {
        throw new Error(`Approval not found: ${p.approvalId}`);
      }
      if (caller?.kind === 'user' && caller.workspaceIds !== undefined) {
        const approvalSess = sink.getSession(approval.sessionId);
        if (!approvalSess || !isPrincipalAllowedSession(caller, approvalSess)) {
          throw new Error(`Forbidden: principal "${toPrincipalKey(caller)}" cannot resolve approval "${p.approvalId}"`);
        }
        if (p.scope === 'always' || p.scope === 'workspace') {
          throw new Error(
            `Forbidden: workspace-scoped principal "${toPrincipalKey(caller)}" cannot widen approval scope to "${p.scope}" (only "once" or "session" is permitted)`,
          );
        }
      }
      if (p.sessionId !== undefined && p.sessionId.trim() !== approval.sessionId) {
        throw new Error(
          `Forbidden: approval "${p.approvalId}" belongs to session "${approval.sessionId}", not "${p.sessionId.trim()}"`,
        );
      }
      if (approval.status !== 'pending') {
        throw new Error(`Approval "${p.approvalId}" is not pending (status: ${approval.status})`);
      }
      const resolved = engine.resolveApproval(p.approvalId, p.approved, {
        ...(p.allowNetworkOnce ? { scope: 'once' as const, allowNetworkOnce: true } : p.scope !== undefined ? { scope: p.scope } : {}),
        ...(p.reason !== undefined ? { reason: p.reason } : {}),
        ...(p.answers !== undefined ? { answers: p.answers } : {}),
      });
      if (!resolved) {
        throw new Error(`Approval "${p.approvalId}" could not be resolved (not pending)`);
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
      if (isRestrictedDevicePrincipal(caller)) {
        return redactValue(payload, 'export', buildExportRedactionContext()) as typeof payload;
      }
      return redactValue(payload, 'local', { secretValues: secretValuesProvider() }) as typeof payload;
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
      if (isRestrictedDevicePrincipal(caller)) {
        return redactValue(payload, 'export', buildExportRedactionContext()) as typeof payload;
      }
      return redactValue(payload, 'local', { secretValues: secretValuesProvider() }) as typeof payload;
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
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status !== 'idle' || sess.activeTurnId) {
        throw new Error(`Cannot restore checkpoint while session "${p.sessionId}" is ${sess.status}`);
      }
      const primaryCwd = resolveSessionCwd(p.sessionId);
      if (!primaryCwd) throw new Error(`Session "${p.sessionId}" has no workspace directory`);
      const checkpoints = sink.listCheckpoints(p.sessionId);
      const cpIdx = checkpoints.findIndex((c) => c.id === p.checkpointId);
      if (cpIdx < 0) throw new Error(`Checkpoint not found: ${p.checkpointId}`);
      const checkpoint = checkpoints[cpIdx]!;
      const requireOs = (): boolean => policy.requiresOsContainment();

      const wsCtx = daemon.execution?.getSessionWorkspaceContext(p.sessionId);
      const sessionFolders = await resolveSessionGitFolders(
        [primaryCwd, ...(wsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path)],
        { requireOsContainment: requireOs },
      );

      const groupCheckpoints = checkpoint.groupId && p.singleRepoOnly !== true
        ? sink.listCheckpointsByGroup(p.sessionId, checkpoint.groupId)
        : [];

      const resolvedEntries: Array<{ readonly cwd: string; readonly checkpoint: import('@goodvibes/contracts').CheckpointRecord }> = [];
      for (const cp of groupCheckpoints.length > 1 ? groupCheckpoints : [checkpoint]) {
        const dirs = await resolveCheckpointFolders(cp.repoPath ?? primaryCwd, sessionFolders, { requireOsContainment: requireOs });
        if (dirs.length === 0) {
          throw new Error(`Forbidden: checkpoint "${cp.id}" repository is not a writable workspace of session "${p.sessionId}"`);
        }
        resolvedEntries.push(...dirs.map((dir) => ({ cwd: dir, checkpoint: cp })));
      }
      const cwd = resolvedEntries[0]!.cwd;

      const priorMsgs = sink.listMessages(p.sessionId);
      const inferredTurns = Math.max(1, checkpoints.length - cpIdx);
      let turns = p.rollbackTurns ?? inferredTurns;
      let rewindAnchorMessageId: string | null | undefined;
      if (p.forceFilesystemOnly !== true && priorMsgs.length > 0) {
        if (p.rollbackTurns === undefined && checkpoint.turnId) {
          const firstTurnMsgIdx = priorMsgs.findIndex((m) => m.turnId === checkpoint.turnId);
          if (firstTurnMsgIdx >= 0) {
            rewindAnchorMessageId = firstTurnMsgIdx === 0 ? null : (priorMsgs[firstTurnMsgIdx - 1]?.id ?? null);
            let rewoundUserTurns = 0;
            for (let i = firstTurnMsgIdx; i < priorMsgs.length; i += 1) {
              if (priorMsgs[i]?.role === 'user') rewoundUserTurns += 1;
            }
            if (rewoundUserTurns > 0) {
              turns = Math.min(100, rewoundUserTurns);
            }
          }
        }
        if (rewindAnchorMessageId === undefined) {
          const userIndices: number[] = [];
          for (let i = 0; i < priorMsgs.length; i += 1) {
            if (priorMsgs[i]?.role === 'user') userIndices.push(i);
          }
          if (userIndices.length > 0) {
            const cutUserIdx = userIndices[Math.max(0, userIndices.length - turns)] ?? 0;
            rewindAnchorMessageId = cutUserIdx === 0 ? null : (priorMsgs[cutUserIdx - 1]?.id ?? null);
          }
        }
      }

      const ds = activeDriverSessions.get(p.sessionId);
      const rollbackDriverFn = p.forceFilesystemOnly !== true && ds?.session.rollback
        ? () => ds.session.rollback!(turns, firstPromptOfLastTurns(priorMsgs, turns))
        : undefined;

      let driverRolledBack = false;
      let safetyCheckpointsToCommit: readonly import('@goodvibes/contracts').CheckpointRecord[] = [];
      let responsePayload: Record<string, unknown>;

      if (resolvedEntries.length > 1) {
        const multiRes = await restoreMultiRepoCheckpointGroup({
          groupId: checkpoint.groupId ?? checkpoint.id,
          entries: resolvedEntries,
          rollbackDriver: rollbackDriverFn,
          requireOsContainment: requireOs,
        });
        driverRolledBack = multiRes.driverRolledBack;
        safetyCheckpointsToCommit = multiRes.safetyCheckpoints;
        const primaryEntry = multiRes.restored.find((r) => r.checkpoint.id === checkpoint.id) ?? multiRes.restored[0]!;
        const primarySafety = multiRes.safetyCheckpoints[0];
        responsePayload = {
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
          leftAlone: multiRes.leftAlone,
        };
      } else {
        let result: Awaited<ReturnType<typeof restoreHiddenCheckpoint>>;
        try {
          result = await restoreHiddenCheckpoint({
            cwd,
            checkpoint,
            rollbackDriver: rollbackDriverFn,
            requireOsContainment: requireOs,
          });
        } catch (err) {
          if (
            err instanceof SingleRepoRestoreRollbackError
            && !err.rolledBack
            && err.safetyCheckpoint
            && !live.daemonStopped
            && !sink.isClosed()
          ) {
            try {
              sink.commit([
                {
                  event: { type: 'checkpoint.created' as const, checkpoint: err.safetyCheckpoint },
                  sessionId: p.sessionId,
                },
              ]);
            } catch {
              // Best-effort safety checkpoint recording so manual recovery remains possible
            }
          }
          throw err;
        }
        driverRolledBack = result.driverRolledBack;
        if (result.safetyCheckpoint) {
          safetyCheckpointsToCommit = [result.safetyCheckpoint];
        }
        responsePayload = { ok: true, ...result };
      }

      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('Daemon is shutting down');
      }
      const liveSess = sink.getSession(p.sessionId);
      if (!liveSess) {
        throw new Error(`Session "${p.sessionId}" was deleted during checkpoint restore`);
      }
      if (safetyCheckpointsToCommit.length > 0) {
        sink.commit(
          safetyCheckpointsToCommit.map((safetyCp) => ({
            event: { type: 'checkpoint.created' as const, checkpoint: safetyCp },
            sessionId: p.sessionId,
          })),
        );
      }
      if (liveSess.status !== 'idle' || Boolean(liveSess.activeTurnId)) {
        throw new Error(`Cannot commit checkpoint restore for session "${p.sessionId}": status changed to "${liveSess.status}"`);
      }
      const shouldEvictDriverSession = p.forceFilesystemOnly !== true && !driverRolledBack;
      const liveDs = activeDriverSessions.get(p.sessionId);
      const closing = shouldEvictDriverSession ? idleDriverSessions.closeOf(p.sessionId) : undefined;
      if (p.forceFilesystemOnly !== true && rewindAnchorMessageId !== undefined) {
        sink.rewindSessionMessages(p.sessionId, rewindAnchorMessageId, secretValuesProvider());
        if (driverRolledBack && liveDs) {
          liveDs.seenThrough = sink.listMessages(p.sessionId).at(-1)?.id;
          idleDriverSessions.remember(p.sessionId, liveDs);
        }
      }
      pendingContextEdits.delete(p.sessionId);
      try {
        nativeDriver?.clearContextEdits(p.sessionId);
      } catch {
        // Best-effort in-memory cleanup; SQLite rewind already succeeded
      }
      try {
        (liveDs?.session as NativeDriverSession | undefined)?.clearContextEdits?.();
      } catch {
        // Ignore concurrently stopped native driver session
      }
      if (ds && ds !== liveDs) {
        try {
          (ds.session as NativeDriverSession | undefined)?.clearContextEdits?.();
        } catch {
          // Ignore concurrently stopped native driver session
        }
      }
      if (shouldEvictDriverSession) {
        await closing;
        await nativeDriver?.evictSession(p.sessionId).catch(() => {});
      }
      return responsePayload;
    }),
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
      targetNodeId: z.string().trim().min(1).max(128).optional(),
      placement: z.object({
        nodeId: z.string().trim().min(1).max(128).optional(),
        requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
        fallbackLocal: z.boolean().optional(),
      }).optional(),
    }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const isNonAdminOrPeer = isRestrictedDevicePrincipal(caller);
      const hideTopology = isNonAdminOrPeer || shouldStripHostPathsForPrincipal(caller);
      if (isNonAdminOrPeer && p.worktree === true) {
        throw new Error('Forbidden: non-admin paired devices and peer links cannot create host Git worktrees via delegate.spawn');
      }
      if (hideTopology && (p.targetNodeId !== undefined || p.placement !== undefined)) {
        throw new Error('Forbidden: restricted or workspace-scoped principals cannot specify remote cluster placement in delegate.spawn');
      }
      const sanitizedReq = hideTopology
        ? { ...p, worktree: false, targetNodeId: undefined, placement: undefined }
        : p;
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
        ...(!hideTopology && spawned.hostNodeId ? { hostNodeId: spawned.hostNodeId } : {}),
        ...(!hideTopology && spawned.remoteSessionId ? { remoteSessionId: spawned.remoteSessionId } : {}),
        ...(!hideTopology && spawned.fencingToken !== undefined ? { fencingToken: spawned.fencingToken } : {}),
      };
    },
  });

  ctx.registerRpc({
    method: 'session.compact',
    riskClass: 'write',
    description: 'Manually compact an idle session transcript and save a pre-compaction snapshot',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      maxChars: z.number().int().min(200).max(500_000).optional(),
      focus: z.string().max(4000).optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status !== 'idle' || sess.activeTurnId) {
        throw new Error(`Cannot compact session "${p.sessionId}" while status is ${sess.status}`);
      }
      // An outside program keeps its own conversation and shortens that; the transcript stays as it is.
      const outside = await outsideProgram(sess);
      if (outside?.canCompact) {
        if (pausedFleetSessions.has(p.sessionId)) {
          throw new Error(`Session "${p.sessionId}" is paused via fleet.pause; call fleet.resume to continue`);
        }
        const focus = p.focus?.trim();
        const content = redactLocalText(`/${COMPACT_COMMAND.name}${focus ? ` ${focus}` : ''}`, secretValuesProvider());
        await assertSessionTurnDriverAllowed(sess, content);
        const count = sink.listMessages(p.sessionId).length;
        engine.sendMessage(p.sessionId, content, { explicitOwnerTurn: true });
        return { ok: true, messagesBefore: count, messagesAfter: count, compacted: true, strategy: 'program' };
      }
      sink.flushStreamingDeltas();
      const stored = sink.listMessages(p.sessionId);
      const cwd = resolveSessionCwd(p.sessionId);
      if (live.hooksEngine) {
        const preRes = await live.hooksEngine.dispatchAsync('pre-compact', 'manual', {
          cwd,
          sessionId: p.sessionId,
          summary: `Manual compaction requested (${stored.length} messages)`,
          input: { strategy: 'manual', trigger: 'manual', messageCount: stored.length },
          eventPath: 'pre:compact:manual',
          signal: daemon.daemonShutdownAbort.signal,
        });
        if (!preRes.allowed) {
          throw new Error(
            `Compaction denied by hook${preRes.deniedBy ? ` "${preRes.deniedBy}"` : ''}: ${preRes.reason ?? 'blocked by pre-compact hook'}`,
          );
        }
      }
      const pluginPreCompact = await pluginHost.runHooks('pre-compact', {
        target: 'manual',
        cwd,
        sessionId: p.sessionId,
        strategy: 'manual',
        trigger: 'manual',
        messageCount: stored.length,
      });
      if (!pluginPreCompact.allowed) {
        throw new Error(
          `Compaction denied by plugin hook: ${pluginPreCompact.reason ?? 'blocked by pre-compact hook'}`,
        );
      }
      // Capture the original unexpanded non-system messages BEFORE expanding `m.tools` into
      // extra `role: 'tool'` entries so future-indexed `pendingContextEdits` never collide with expanded tool rows.
      const unexpandedNonSystem = stored.filter(
        (m) =>
          m.role !== 'system'
          && (
            m.content.trim().length > 0
            || (m.tools !== undefined && m.tools.length > 0)
            || (m.attachments !== undefined && m.attachments.length > 0)
          ),
      );
      // Preserve full conversation + attachments + tool-call/tool-result history when compacting manually
      const sourceMsgs: Array<{
        id?: string | undefined;
        turnMessageId?: string | undefined;
        role: 'system' | 'user' | 'assistant' | 'tool';
        content: string;
        isError?: boolean | undefined;
        toolCallId?: string | undefined;
        toolName?: string | undefined;
        toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined;
        attachments?: readonly AttachmentRecord[] | undefined;
      }> = [];
      for (const m of stored) {
        const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
        const toolCalls = role === 'assistant' && m.tools && m.tools.length > 0
          ? m.tools.map((t) => ({ id: t.callId, name: t.toolName, arguments: '{}' }))
          : undefined;
        sourceMsgs.push({
          id: m.id,
          ...(role === 'assistant' ? { turnMessageId: m.id } : {}),
          role,
          content: m.content,
          ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
          ...(toolCalls ? { toolCalls } : {}),
        });
        if (role === 'assistant' && m.tools && m.tools.length > 0) {
          for (const t of m.tools) {
            const isErr = t.status === 'error' || t.status === 'cancelled' || Boolean(t.error);
            sourceMsgs.push({
              turnMessageId: m.id,
              role: 'tool',
              toolCallId: t.callId,
              toolName: t.toolName,
              content: t.error ? `Error: ${t.error}` : (t.detail ?? t.label),
              ...(isErr ? { isError: true } : {}),
            });
          }
        }
      }
      const maxChars = p.maxChars ?? 16_000;
      const now = Date.now();
      const activeNative = activeDriverSessions.get(p.sessionId)?.session as NativeDriverSession | undefined;
      const pendingForSession = pendingContextEdits.get(p.sessionId) ?? [];
      const pendingByEditId = new Map(pendingForSession.map((pe) => [pe.editId, pe] as const));
      const existingEdits: readonly ContextEditEntry[] = [
        ...(activeNative?.getContextEdits?.() ?? pendingForSession),
      ];
      const liveNonSystemHistory = activeNative?.getHistoryMessageIds?.().filter((m) => m.role !== 'system');
      const resolvedEdits: ContextEditEntry[] = [];
      for (const edit of existingEdits) {
        if (edit.targetMessageId !== undefined) {
          resolvedEdits.push(edit);
          continue;
        }
        if (edit.targetIndex === undefined) {
          continue;
        }
        const pendingMatch = pendingByEditId.get(edit.editId);
        if (!activeNative || pendingMatch?.targetIndex !== undefined) {
          const unexpandedIdx = pendingMatch?.targetIndex ?? edit.targetIndex;
          if (unexpandedIdx < 0 || unexpandedIdx >= unexpandedNonSystem.length) {
            // Unresolved future targetIndex — do NOT apply against expanded `sourceMsgs`
            continue;
          }
          const matchedMsg = unexpandedNonSystem[unexpandedIdx];
          if (!matchedMsg) continue;
          const { targetIndex: _omittedIdx, ...restEdit } = edit;
          resolvedEdits.push({
            ...restEdit,
            targetMessageId: matchedMsg.id,
          });
          continue;
        }
        if (liveNonSystemHistory) {
          if (edit.targetIndex < 0 || edit.targetIndex >= liveNonSystemHistory.length) {
            continue;
          }
          const liveMsg = liveNonSystemHistory[edit.targetIndex];
          if (liveMsg?.id) {
            const { targetIndex: _omittedIdx, ...restEdit } = edit;
            resolvedEdits.push({
              ...restEdit,
              targetMessageId: liveMsg.id,
            });
            continue;
          }
        }
        if (edit.targetIndex >= 0 && edit.targetIndex < unexpandedNonSystem.length) {
          const matchedMsg = unexpandedNonSystem[edit.targetIndex];
          if (matchedMsg) {
            const { targetIndex: _omittedIdx, ...restEdit } = edit;
            resolvedEdits.push({
              ...restEdit,
              targetMessageId: matchedMsg.id,
            });
          }
        }
      }
      const projected = resolvedEdits.length > 0
        ? applyContextEdits(sourceMsgs, resolvedEdits)
        : sourceMsgs;
      const focusText = p.focus?.trim() || undefined;
      const focusNote = focusText ? `[Compaction Focus]: ${focusText}` : undefined;
      let compacted: CompactableMessage[] = projected;
      let snapshotId: string | undefined;
      let strategyUsed = 'manual';
      let focusApplied = false;
      if (nativeDriver && sess.driverId === 'native') {
        const targetWindow = p.maxChars !== undefined
          ? Math.max(2_048, Math.floor(p.maxChars / 4))
          : nativeDriver.contextWindows.resolve(sess.model ?? 'default').tokens;
        const cm = new CompactionManager({
          sessionId: p.sessionId,
          contextWindow: targetWindow,
          snapshotStore: nativeDriver.compactionSnapshots,
          secretValuesProvider,
        });
        for (const edit of resolvedEdits) {
          cm.recordContextEdit(edit);
        }
        const effectiveModel = sess.model ?? sink.getSetting<string | null>('model.default', null) ?? undefined;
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
                    try {
                      const res = await tempSession.sendTurn(
                        distillReq.transcript,
                        {
                          onDelta: () => {},
                          onToolCall: () => {},
                          onToolResult: () => {},
                          onApproval: async () => false,
                        },
                        distillReq.signal ?? new AbortController().signal,
                      );
                      return res.content;
                    } finally {
                      await tempSession.stop().catch(() => {});
                    }
                  },
                }
              : {}),
          });
          compacted = outcome.messages;
          snapshotId = outcome.snapshot?.snapshotId;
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
            compacted = compactConversationHistory(cm.projectMessages(sourceMsgs), maxChars);
            strategyUsed = 'manual';
          } else {
            throw err;
          }
        } finally {
          cm.dispose();
        }
      } else {
        compacted = compactConversationHistory(projected, maxChars);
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
      if (didCompact) {
        if (nativeDriver && !snapshotId) {
          const snap = nativeDriver.compactionSnapshots.save({
            sessionId: p.sessionId,
            timestamp: now,
            trigger: 'manual',
            strategy: 'autocompact',
            messagesBefore: sourceMsgs.length,
            messagesAfter: compacted.length,
            tokensBeforeEstimate: projectedTokens,
            tokensAfterEstimate: compactedTokens,
            before: sourceMsgs,
            lineage: {
              originalTask: sourceMsgs.find((m) => m.role === 'user')?.content.slice(0, 200) ?? null,
              entries: [],
            },
          });
          snapshotId = snap.snapshotId;
        }
        const secretVals = secretValuesProvider();
        const storedToolsByCallId = new Map<string, ToolActivitySummary>();
        for (const orig of stored) {
          for (const t of orig.tools ?? []) {
            storedToolsByCallId.set(t.callId, t);
          }
        }
        const compactedRecords: MessageRecord[] = [];
        let lastAssistantTools: ToolActivitySummary[] | undefined;
        let msgSeq = 0;
        for (const m of compacted) {
          if (m.role === 'tool') {
            const safeToolText = redactLocalText(m.content, secretVals);
            const matchedOrig = m.toolCallId ? storedToolsByCallId.get(m.toolCallId) : undefined;
            const summary: ToolActivitySummary = matchedOrig
              ? (() => {
                  const isCancelled = matchedOrig.status === 'cancelled';
                  const isErr = isCancelled || matchedOrig.status === 'error' || Boolean(m.isError) || matchedOrig.error !== undefined;
                  const base: ToolActivitySummary = {
                    callId: matchedOrig.callId,
                    toolName: matchedOrig.toolName,
                    status: isCancelled ? 'cancelled' : isErr ? 'error' : matchedOrig.status,
                    label: matchedOrig.label,
                    startedAt: matchedOrig.startedAt,
                    ...(matchedOrig.finishedAt !== undefined ? { finishedAt: matchedOrig.finishedAt } : {}),
                  };
                  return isErr
                    ? { ...base, error: safeToolText }
                    : { ...base, detail: safeToolText };
                })()
              : {
                  callId: m.toolCallId ?? `cmp_tool_${now}_${msgSeq}`,
                  toolName: m.toolName ?? 'tool',
                  status: m.isError ? 'error' : 'done',
                  label: m.toolName ?? 'tool',
                  ...(m.isError ? { error: safeToolText } : { detail: safeToolText }),
                  startedAt: now + msgSeq,
                  finishedAt: now + msgSeq,
                };
            if (lastAssistantTools) {
              lastAssistantTools.push(summary);
            } else {
              // Orphaned tool result without a preceding assistant message: keep as system tool-result note, never a fake user message
              compactedRecords.push({
                id: `cmp_${now}_${msgSeq}`,
                sessionId: p.sessionId,
                role: 'system',
                content: `[Tool result (${summary.toolName})]: ${safeToolText}`,
                deliveryState: 'sent',
                createdAt: now + msgSeq,
                updatedAt: now + msgSeq,
              });
              msgSeq += 1;
            }
            continue;
          }
          const recRole: 'user' | 'assistant' | 'system' =
            m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
          const toolsArr: ToolActivitySummary[] | undefined = recRole === 'assistant' ? [] : undefined;
          const preservedAttachments = extractValidAttachments(m.attachments);
          const record: MessageRecord = {
            id: `cmp_${now}_${msgSeq}`,
            sessionId: p.sessionId,
            role: recRole,
            content: redactLocalText(m.content, secretVals),
            ...(preservedAttachments ? { attachments: preservedAttachments } : {}),
            ...(toolsArr ? { tools: toolsArr } : {}),
            deliveryState: 'sent',
            createdAt: now + msgSeq,
            updatedAt: now + msgSeq,
          };
          compactedRecords.push(record);
          lastAssistantTools = toolsArr;
          msgSeq += 1;
        }
        // Strip empty `tools: []` arrays from assistant messages that had no attached tool results
        const normalizedRecords: MessageRecord[] = compactedRecords.map((rec) => {
          if (rec.tools && rec.tools.length === 0) {
            const { tools: _unusedTools, ...rest } = rec;
            return rest;
          }
          return rec;
        });
        if (live.daemonStopped || sink.isClosed()) {
          throw new Error('Daemon is shutting down');
        }
        // Re-check session existence, idle state, and transcript version before committing to SQLite
        // so async compaction never resurrects deleted sessions or wipes concurrent active turns.
        const liveSess = sink.getSession(p.sessionId);
        if (!liveSess) {
          throw new Error(`Cannot commit compaction: session "${p.sessionId}" was deleted concurrently`);
        }
        if (liveSess.status !== 'idle' || liveSess.activeTurnId) {
          throw new Error(`Cannot commit compaction: session "${p.sessionId}" is no longer idle (status: ${liveSess.status})`);
        }
        const currentStored = sink.listMessages(p.sessionId);
        if (
          currentStored.length !== stored.length
          || currentStored.some((m, i) => m.id !== stored[i]?.id || m.updatedAt !== stored[i]?.updatedAt)
        ) {
          throw new Error(`Cannot commit compaction: session "${p.sessionId}" transcript changed concurrently`);
        }
        const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [
          {
            sessionId: p.sessionId,
            event: {
              type: 'session.rewound',
              sessionId: p.sessionId,
              clearAll: true,
              removedCount: stored.length,
            },
          },
          ...normalizedRecords.map((message) => ({
            sessionId: p.sessionId,
            event: { type: 'message.upserted' as const, message },
          })),
          {
            sessionId: p.sessionId,
            event: {
              type: 'session.updated',
              session: { ...liveSess, updatedAt: now },
            },
          },
        ];
        sink.commit(batch);
        pendingContextEdits.delete(p.sessionId);
        await evictCachedDriver(p.sessionId);
        if (live.hooksEngine) {
          await live.hooksEngine.dispatchAsync('post-compact', 'manual', {
            cwd,
            sessionId: p.sessionId,
            summary: `Manual compaction finished (${sourceMsgs.length} -> ${compacted.length} messages)`,
            input: {
              strategy: strategyUsed,
              trigger: 'manual',
              messagesBefore: sourceMsgs.length,
              messagesAfter: compacted.length,
              ...(snapshotId ? { snapshotId } : {}),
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
          messagesBefore: sourceMsgs.length,
          messagesAfter: compacted.length,
          ...(snapshotId ? { snapshotId } : {}),
        }).catch(() => {});
      }
      return {
        ok: true,
        messagesBefore: sourceMsgs.length,
        messagesAfter: didCompact ? compacted.length : sourceMsgs.length,
        compacted: didCompact,
        strategy: strategyUsed,
        ...(snapshotId ? { snapshotId } : {}),
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.contextEdit',
    riskClass: 'write',
    description: 'Record or inspect non-destructive append-only context edits (`rewrite` / `omit`) on a native session',
    inputSchema: z.object({
      sessionId: z.string().min(1),
      action: z.enum(['add', 'list']).optional(),
      operation: z.enum(['rewrite', 'omit']).optional(),
      targetMessageId: z.string().min(1).optional(),
      targetIndex: z.number().int().min(0).optional(),
      replacementContent: z.string().optional(),
      reason: z.string().max(400).optional(),
    }),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      const activeNative = activeDriverSessions.get(p.sessionId)?.session as NativeDriverSession | undefined;
      const mode = p.action ?? (p.operation !== undefined ? 'add' : 'list');
      const caller = requestPrincipalStorage.getStore();
      if (mode === 'list') {
        const edits = activeNative?.getContextEdits?.() ?? pendingContextEdits.get(p.sessionId) ?? [];
        const payload = { ok: true, sessionId: p.sessionId, edits };
        if (isRestrictedDevicePrincipal(caller)) {
          return redactValue(payload, 'export', buildExportRedactionContext()) as typeof payload;
        }
        return redactValue(payload, 'local', { secretValues: secretValuesProvider() }) as typeof payload;
      }
      if (sess.status === 'closed') {
        throw new Error(`Session "${p.sessionId}" is closed and cannot accept context edits`);
      }
      if (sess.status !== 'idle' || Boolean(sess.activeTurnId)) {
        throw new Error(`Cannot edit context while session "${p.sessionId}" is ${sess.status}`);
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
      const liveNative = activeDriverSessions.get(p.sessionId)?.session as NativeDriverSession | undefined;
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
        const matchesStoredSystem = storedMessages.some(
          (m) => m.id === trimmedTargetId && m.role === 'system',
        );
        const matchesLiveSystem = Boolean(
          liveNative?.getHistoryMessageIds?.().some(
            (m) => m.id === trimmedTargetId && m.role === 'system',
          ),
        );
        if (isSyntheticSystemId || matchesStoredSystem || matchesLiveSystem) {
          throw new Error('Forbidden: session.contextEdit cannot omit or rewrite system messages');
        }
      }
      const hydratedNonSystemMessages = storedMessages.filter(
        (m) =>
          m.role !== 'system'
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
      const safeReplacement = p.replacementContent !== undefined
        ? redactLocalText(p.replacementContent, secretValuesProvider())
        : undefined;
      const safeReason = p.reason !== undefined
        ? redactLocalText(p.reason, secretValuesProvider())
        : undefined;
      const editInput = {
        operation: p.operation,
        ...(resolvedTargetMessageId !== undefined ? { targetMessageId: resolvedTargetMessageId } : {}),
        ...(resolvedTargetIndex !== undefined ? { targetIndex: resolvedTargetIndex } : {}),
        ...(safeReplacement !== undefined ? { replacementContent: safeReplacement } : {}),
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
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
      const edits = liveNative?.getContextEdits?.() ?? existing;
      const addPayload = { ok: true, sessionId: p.sessionId, edit: entry, edits };
      if (isRestrictedDevicePrincipal(caller)) {
        return redactValue(addPayload, 'export', buildExportRedactionContext()) as typeof addPayload;
      }
      return redactValue(addPayload, 'local', { secretValues: secretValuesProvider() }) as typeof addPayload;
    }),
  });

  ctx.registerRpc({
    method: 'session.handoff',
    riskClass: 'admin',
    description: 'Bundle session transcript, checkpoints, branch/worktree state, and git diff, transfer to a linked peer daemon (resolving peer URL and vault credential server-side when peerId/linkId is supplied), and mark source session read-only',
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
      scrubOnSecretFallback: z.boolean().optional(),
      markReadOnly: z.boolean().optional(),
      version: z.union([z.literal(1), z.literal(2)]).optional(),
    }).refine(
      (data) => Boolean(data.peerId || data.linkId || data.targetUrl),
      { message: 'session.handoff requires peerId, linkId, or targetUrl' },
    ),
    handler: async (p) => withKeyedLock(sessionMutationLocks, p.sessionId, async () => {
      assertSessionScope(p.sessionId);
      const caller = requestPrincipalStorage.getStore();
      if (caller?.sessionId) {
        throw new Error('Forbidden: single-session continuation tokens cannot invoke session.handoff');
      }
      if (caller && !isAdminPrincipal(caller)) {
        throw new Error(`Forbidden: principal "${toPrincipalKey(caller)}" requires admin scope for session.handoff`);
      }
      if (p.peerId && p.linkId && p.peerId !== p.linkId) {
        throw new Error('session.handoff received conflicting peerId and linkId values');
      }
      const resolvedPeerRef = p.peerId ?? p.linkId;
      if (resolvedPeerRef && p.targetUrl) {
        throw new Error('session.handoff cannot combine peerId/linkId with an explicit targetUrl');
      }
      if (resolvedPeerRef && !live.peerLinksStore) {
        throw new Error('mod-peer-links must be enabled to hand off a session via peerId/linkId');
      }
      if (p.targetBearerToken !== undefined && !p.targetBearerToken.trim()) {
        throw new Error('session.handoff targetBearerToken cannot be empty');
      }
      if (p.bearerToken !== undefined && !p.bearerToken.trim()) {
        throw new Error('session.handoff bearerToken cannot be empty');
      }
      const detail = sink.getSessionDetail(p.sessionId);
      if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
      if (detail.session.status !== 'idle' || detail.session.activeTurnId) {
        throw new Error(`Cannot hand off session "${p.sessionId}" while status is "${detail.session.status}"`);
      }

      // Resolve target peer link & outbound credential server-side BEFORE building/sending the bundle
      let resolvedLinkId: string | undefined;
      let resolvedToken: string | undefined = (p.targetBearerToken ?? p.bearerToken)?.trim() || undefined;
      if (resolvedPeerRef) {
        const directLink = live.peerLinksStore!.getLinkById(resolvedPeerRef);
        const activeLinks = live.peerLinksStore!.listLinks(500, { includeRevoked: false });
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
          throw new Error(`Active peer link not found: ${resolvedPeerRef}`);
        }
        resolvedLinkId = matchedLink.id;
        if (!resolvedToken) {
          for (const candidateKey of peerOutboundTokenCandidateKeys({ id: matchedLink.id })) {
            const val = (await secrets.resolveRefAsync(candidateKey, {}).catch(() => undefined))?.trim();
            if (val) {
              resolvedToken = val;
              break;
            }
          }
          if (!resolvedToken) {
            throw new Error(
              `No stored outbound credential found in vault for peer link "${matchedLink.id}". Store it via secrets.set ("${peerOutboundTokenSecretKey(matchedLink.id)}") or peers.setOutboundToken, or provide bearerToken explicitly.`,
            );
          }
        }
      }

      const lockdownSourceSession = async (opts?: { readonly preserveManagedWorktree?: boolean | undefined }): Promise<void> => {
        if (p.markReadOnly === false || live.daemonStopped || sink.isClosed()) return;
        const latestSession = sink.getSession(detail.session.id);
        if (latestSession) {
          if (latestSession.status === 'running' || latestSession.status === 'waiting_approval' || latestSession.activeTurnId) {
            engine.cancelTurn(detail.session.id);
          }
          const afterCancel = sink.getSession(detail.session.id);
          // When a v1 (truncated-diff) handoff runs on a session with uncommitted changes in a
          // managed worktree, do NOT mark the session 'closed' (which would expose its worktree
          // to orphan GC) — lock it down to read-only 'plan' mode while preserving the worktree.
          if (afterCancel && afterCancel.status !== 'closed' && !opts?.preserveManagedWorktree) {
            sink.commit([{
              sessionId: detail.session.id,
              event: { type: 'session.updated', session: { ...afterCancel, activeTurnId: null, status: 'closed', updatedAt: Date.now() } },
            }]);
          }
          daemon.narrowSessionCeiling(detail.session.id, undefined, { permissionMode: 'plan' });
        }
        daemon.execution?.mcpGateway.revokeBySession(detail.session.id);
        await daemon.execution?.pythonPtc.teardownSession(detail.session.id).catch(() => {});
        await evictCachedDriver(detail.session.id);
      };

      if (p.version === 2 && daemon.handoffV2) {
        if (p.targetUrl && !resolvedLinkId && !resolvedToken) {
          throw new Error(
            'session.handoff with targetUrl requires a non-empty targetBearerToken (or bearerToken) to authenticate against the target daemon',
          );
        }
        const effectiveIncludeGit = p.includeGit ?? p.includeDiff !== false;
        const v2Res = await daemon.handoffV2.sendChunkedHandoffV2({
          sessionId: detail.session.id,
          ...(resolvedLinkId ? { linkId: resolvedLinkId } : {}),
          ...(p.targetUrl ? { targetUrl: p.targetUrl } : {}),
          bearerToken: resolvedToken!,
          ...(p.targetProjectId ? { targetProjectId: p.targetProjectId } : {}),
          includeGit: effectiveIncludeGit,
          ...(p.scrubOnSecretFallback !== undefined ? { scrubOnSecretFallback: p.scrubOnSecretFallback } : {}),
        });
        await lockdownSourceSession();
        return { ok: true, version: 2, sourceSessionId: detail.session.id, ...(resolvedLinkId ? { peerId: resolvedLinkId } : {}), handedOff: true, readOnly: p.markReadOnly !== false, ...v2Res };
      }
      const proj = sink.listProjects().find((pr) => pr.id === detail.session.projectId);
      const secretVals = secretValuesProvider();
      const handoffSecrets = resolvedToken ? [...secretVals, resolvedToken] : secretVals;
      let currentUser: string | undefined;
      try { currentUser = userInfo().username; } catch { /* ignore */ }
      const handoffExportCtx = {
        secretValues: handoffSecrets,
        profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
        homeDirectory: homedir(),
        ...(currentUser ? { userName: currentUser } : {}),
      };
      const requireOs = (): boolean => policy.requiresOsContainment();
      const handoffRepoRoot = proj
        ? await resolveGitRepoRoot(proj.path, { requireOsContainment: requireOs })
        : null;
      let gitDiff: { readonly diffStat: string; readonly unifiedDiff: string; readonly changedFiles: readonly string[] } | undefined;
      if (p.includeDiff !== false && handoffRepoRoot) {
        const targetPath = detail.session.worktreePath ?? handoffRepoRoot;
        try {
          const d = await diffWorktree(handoffRepoRoot, targetPath, {
            requireOsContainment: requireOs,
          });
          gitDiff = {
            diffStat: redactExportText(d.diffStat, handoffExportCtx),
            unifiedDiff: redactExportText(d.unifiedDiff.slice(0, 64 * 1024), handoffExportCtx),
            changedFiles: d.changedFiles,
          };
        } catch {
          // Best-effort git diff capture
        }
      }
      const bundle = {
        sourceSessionId: detail.session.id,
        title: redactExportText(detail.session.title, handoffExportCtx),
        driverId: detail.session.driverId,
        ...(detail.session.model ? { model: detail.session.model } : {}),
        ...(detail.session.branchName ? { branchName: detail.session.branchName } : {}),
        ...(p.targetProjectId ? { targetProjectId: p.targetProjectId } : {}),
        messages: detail.messages.slice(-200).map((m) => ({
          role: m.role,
          content: redactExportText(m.content, handoffExportCtx),
          createdAt: m.createdAt,
        })),
        checkpoints: detail.checkpoints.slice(-100).map((c) => ({
          id: c.id,
          label: redactExportText(c.label, handoffExportCtx),
          refName: c.refName,
          commitSha: c.commitSha,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          createdAt: c.createdAt,
        })),
        ...(gitDiff ? { gitDiff } : {}),
        security: collectSecurityStateForSession(daemon, detail.session.id),
      };

      let rawRemoteResult: unknown;
      try {
        if (resolvedLinkId) {
          rawRemoteResult = await live.peerLinksStore!.forwardRpc({
            linkId: resolvedLinkId,
            method: 'session.receiveHandoff',
            params: bundle,
            bearerToken: resolvedToken!,
          });
        } else {
          const dest = await resolveSafeServiceDestination(p.targetUrl!, 'session handoff target URL');
          const rpcUrl = new URL('/api/rpc', dest.url);
          const reqHeaders: Record<string, string> = {
            'content-type': 'application/json',
            ...(resolvedToken ? { authorization: `Bearer ${resolvedToken}` } : {}),
          };
          // Enforce DNS-pinned socket connection to prevent DNS-rebinding TOCTOU
          const resp = await pinnedHttpRequestAnyAddress(rpcUrl, dest.addresses, {
            method: 'POST',
            headers: reqHeaders,
            signal: AbortSignal.timeout(20_000),
            body: JSON.stringify({ method: 'session.receiveHandoff', params: bundle }),
          });
          if (!resp.ok) {
            throw new Error(`Peer RPC "session.receiveHandoff" failed: HTTP ${resp.status}`);
          }
          rawRemoteResult = await readBoundedJsonStrict(resp, 1024 * 1024, 'Session handoff response');
        }
      } catch (err) {
        const safeErrMsg = redactLocalText(err instanceof Error ? err.message : String(err), handoffSecrets);
        throw new Error(safeErrMsg);
      }
      const remoteResult = redactValue(rawRemoteResult, 'local', { secretValues: handoffSecrets });
      let preserveManagedWorktree = false;
      let preservedDirtyFilesCount: number | undefined;
      let preservedUnmergedCommitsCount: number | undefined;
      if (detail.session.worktreePath && existsSync(detail.session.worktreePath)) {
        try {
          const wtRoot = (await resolveGitRepoRoot(detail.session.worktreePath, { requireOsContainment: requireOs }))
            ?? detail.session.worktreePath;
          const safety = await inspectWorktreeSafety(
            handoffRepoRoot ?? proj?.path ?? wtRoot,
            wtRoot,
            detail.session.branchName,
            { requireOsContainment: requireOs },
          );
          if (!safety.safeToDelete) {
            preserveManagedWorktree = true;
            preservedDirtyFilesCount = safety.dirtyFilesCount;
            preservedUnmergedCommitsCount = safety.unmergedCommitsCount;
          }
        } catch {
          // Fail safe: if we cannot prove a managed worktree is clean and merged on v1 handoff, preserve it
          preserveManagedWorktree = true;
        }
      }
      await lockdownSourceSession({ preserveManagedWorktree });
      return {
        ok: true,
        sourceSessionId: detail.session.id,
        ...(resolvedLinkId ? { peerId: resolvedLinkId } : {}),
        handedOff: true,
        readOnly: p.markReadOnly !== false,
        ...(preserveManagedWorktree ? { worktreePreserved: true } : {}),
        ...(preservedDirtyFilesCount !== undefined ? { dirtyFilesCount: preservedDirtyFilesCount } : {}),
        ...(preservedUnmergedCommitsCount !== undefined ? { unmergedCommitsCount: preservedUnmergedCommitsCount } : {}),
        messageCount: bundle.messages.length,
        checkpointCount: bundle.checkpoints.length,
        hasDiff: Boolean(gitDiff),
        remote: remoteResult,
      };
    }),
  });

  ctx.registerRpc({
    method: 'session.receiveHandoff',
    riskClass: 'write',
    description: 'Receive a handed-off session bundle from a peer daemon and materialize a local session with its transcript and handoff metadata',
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
      })).max(200),
      checkpoints: z.array(z.object({
        id: z.string(),
        label: z.string().optional(),
        refName: z.string(),
        commitSha: z.string(),
        turnId: z.string().optional(),
        createdAt: z.number().optional(),
      })).max(100).optional(),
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
      const secretVals = secretValuesProvider();
      const safeHandoffTitle = redactLocalText(`${p.title} (handoff)`, secretVals);
      await runPreSessionHooks({
        projectId: project.id,
        title: safeHandoffTitle,
        cwd: project.path,
        ...(requestedDriver ? { driverId: requestedDriver } : {}),
        ...(p.model ? { model: p.model } : {}),
        source: 'handoff',
      });
      const created = engine.createSession({
        projectId: project.id,
        title: safeHandoffTitle,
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
        const rawContent = m.role === 'system' ? `[Transferred system note] ${m.content}` : m.content;
        batch.push({
          sessionId: created.id,
          event: {
            type: 'message.upserted',
            message: {
              id: `ho_${now}_${idx}`,
              sessionId: created.id,
              role: safeRole,
              content: redactLocalText(rawContent, secretVals),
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
        const checkpointSummaryLines = checkpointMetaList.slice(0, 20).map(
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
            ? `Unified diff:\n\`\`\`diff\n${p.gitDiff.unifiedDiff.slice(0, 32 * 1024)}\n\`\`\``
            : '',
        ].filter(Boolean).join('\n');
        batch.push({
          sessionId: created.id,
          event: {
            type: 'message.upserted',
            message: {
              id: `ho_meta_${now}`,
              sessionId: created.id,
              // Never plant `role: 'system'` from remote handoff metadata (blocks non-peer device prompt injection too)
              role: 'user',
              content: redactLocalText(diffSummary, secretVals),
              deliveryState: 'sent',
              createdAt: now + idx + persistedCheckpointCount,
              updatedAt: now + idx + persistedCheckpointCount,
            },
          },
        });
      }
      if (batch.length > 0) {
        sink.commit(batch);
      }
      applyArrivedSecurity(daemon, created.id, p.security, requestPrincipalStorage.getStore());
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
      const rawSnapshots = (nativeDriver?.compactionSnapshots.list(effectiveSessionId) ?? []).filter((s) => {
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
      if (isRestrictedDevicePrincipal(caller)) {
        return redactValue(payload, 'export', buildExportRedactionContext()) as typeof payload;
      }
      return redactValue(payload, 'local', { secretValues: secretValuesProvider() }) as typeof payload;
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
        throw new Error('Daemon is shutting down');
      }
      if (!nativeDriver) throw new Error('Native driver is not active');
      const sess = sink.getSession(p.sessionId);
      if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
      if (sess.status !== 'idle' || Boolean(sess.activeTurnId)) {
        throw new Error(`Cannot restore compaction snapshot while session "${p.sessionId}" is ${sess.status}`);
      }
      const snap = nativeDriver.compactionSnapshots.get(p.snapshotRef, p.sessionId);
      if (!snap) throw new Error(`Compaction snapshot not found: ${p.snapshotRef}`);
      sink.flushStreamingDeltas();
      const prevMessages = sink.listMessages(p.sessionId);
      const prevCount = prevMessages.length;
      const existingToolsByCallId = new Map<string, ToolActivitySummary>();
      for (const prevMsg of prevMessages) {
        for (const t of prevMsg.tools ?? []) {
          existingToolsByCallId.set(t.callId, t);
        }
      }
      const resolveRestoredToolStatus = (
        callId: string,
        isToolError: boolean,
        text: string | undefined,
      ): 'done' | 'error' | 'cancelled' => {
        const existingStatus = existingToolsByCallId.get(callId)?.status;
        if (isToolError) {
          if (
            existingStatus === 'cancelled'
            || (text !== undefined && /^(?:Error:\s*)?(?:Denied:|Turn aborted(?:\b|$))/i.test(text.trim()))
          ) {
            return 'cancelled';
          }
          return 'error';
        }
        if (existingStatus === 'cancelled' || existingStatus === 'error') {
          return existingStatus;
        }
        return 'done';
      };
      const secretVals = secretValuesProvider();
      const now = Date.now();
      let restoredCount = 0;
      // Index tool results by toolCallId so assistant toolCalls reconstruct tools faithfully (including `isError`)
      // AND preserve standalone/unmatched `role: 'tool'` messages instead of silently dropping them.
      const toolResultsByCallId = new Map<
        string,
        { readonly content: string; readonly isError: boolean; readonly toolName?: string | undefined }
      >();
      const matchedToolCallIds = new Set<string>();
      for (const m of snap.before) {
        if (m.role === 'tool' && m.toolCallId) {
          toolResultsByCallId.set(m.toolCallId, {
            content: m.content,
            isError: Boolean(m.isError),
            ...(m.toolName ? { toolName: m.toolName } : {}),
          });
        }
      }
      for (const m of snap.before) {
        if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
          for (const tc of m.toolCalls) {
            matchedToolCallIds.add(tc.id);
          }
        }
      }
      const restoredMessages: MessageRecord[] = [];
      for (const m of snap.before) {
        if (m.role === 'system') continue;
        if (m.role === 'tool') {
          if (m.toolCallId && matchedToolCallIds.has(m.toolCallId)) {
            // Already folded cleanly into the owning assistant message's `tools[]` summary
            continue;
          }
          // Standalone `role: 'tool'` message with no matching assistant `toolCalls`: preserve it!
          const ts = now + restoredCount;
          const safeToolContent = redactLocalText(m.content, secretVals);
          const callId = m.toolCallId ?? `tool_${restoredCount}`;
          const restoredStatus = resolveRestoredToolStatus(callId, Boolean(m.isError), safeToolContent);
          const storeAsError = restoredStatus === 'error' || restoredStatus === 'cancelled';
          restoredMessages.push({
            id: `restored_${snap.snapshotId}_${restoredCount}`,
            sessionId: p.sessionId,
            role: 'system',
            content: safeToolContent,
            deliveryState: 'sent',
            tools: [{
              callId,
              toolName: m.toolName ?? 'tool_result',
              status: restoredStatus,
              label: m.toolName ? redactLocalText(m.toolName, secretVals) : `Tool result (${callId})`,
              ...(storeAsError
                ? { error: safeToolContent.slice(0, 2000) }
                : { detail: safeToolContent.slice(0, 2000) }),
              startedAt: ts,
              finishedAt: ts,
            }],
            createdAt: ts,
            updatedAt: ts,
          });
          restoredCount += 1;
          continue;
        }
        const ts = now + restoredCount;
        const toolsList: ToolActivitySummary[] | undefined = m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
          ? m.toolCalls.map((tc) => {
              const out = toolResultsByCallId.get(tc.id);
              const safeText = out !== undefined ? redactLocalText(out.content, secretVals).slice(0, 2000) : undefined;
              const restoredStatus = resolveRestoredToolStatus(tc.id, Boolean(out?.isError), safeText);
              const storeAsError = restoredStatus === 'error' || restoredStatus === 'cancelled';
              return {
                callId: tc.id,
                toolName: tc.name,
                status: restoredStatus,
                label: redactLocalText(tc.name, secretVals),
                ...(safeText !== undefined
                  ? (storeAsError ? { error: safeText } : { detail: safeText })
                  : {}),
                startedAt: ts,
                finishedAt: ts,
              };
            })
          : undefined;
        const preservedAttachments = extractValidAttachments(m.attachments);
        restoredMessages.push({
          id: `restored_${snap.snapshotId}_${restoredCount}`,
          sessionId: p.sessionId,
          role: m.role,
          content: redactLocalText(m.content, secretVals),
          deliveryState: 'sent',
          ...(preservedAttachments ? { attachments: preservedAttachments } : {}),
          ...(toolsList ? { tools: toolsList } : {}),
          createdAt: ts,
          updatedAt: ts,
        });
        restoredCount += 1;
      }
      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('Daemon is shutting down');
      }
      const liveSess = sink.getSession(p.sessionId);
      if (!liveSess) {
        throw new Error(`Session "${p.sessionId}" was deleted during compaction restore`);
      }
      if (liveSess.status !== 'idle' || Boolean(liveSess.activeTurnId)) {
        throw new Error(`Cannot commit compaction restore for session "${p.sessionId}": status changed to "${liveSess.status}"`);
      }
      const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [
        {
          sessionId: p.sessionId,
          event: {
            type: 'session.rewound',
            sessionId: p.sessionId,
            clearAll: true,
            removedCount: prevCount,
          },
        },
        ...restoredMessages.map((message) => ({
          sessionId: p.sessionId,
          event: {
            type: 'message.upserted' as const,
            message,
          },
        })),
        {
          sessionId: p.sessionId,
          event: {
            type: 'session.updated',
            session: { ...liveSess, updatedAt: now },
          },
        },
      ];
      const closing = idleDriverSessions.closeOf(p.sessionId);
      sink.commit(batch);
      pendingContextEdits.delete(p.sessionId);
      await closing;
      await nativeDriver.evictSession(p.sessionId).catch(() => {});
      return { ok: true, snapshotId: snap.snapshotId, restoredMessages: restoredCount };
    }),
  });
}
