import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  unrefTimer,
  type CheckpointRecord,
  type PermissionMode,
  type SessionRecord,
  type SessionWorkspaceRoot,
  type TurnSuspensionRecord,
} from '@goodvibes/contracts';
import { DynamicAcpRegistry } from '@goodvibes/driver-acp';
import {
  detectUnverifiableCommand,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  resolveEffectiveHarnessRiskClass,
} from '@goodvibes/driver-core';
import { CredentialPoolManager } from '@goodvibes/driver-native';
import { extractOutgoingTaintSpecForTool } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  createPythonPtcTool,
  createRequestUserSecretTool,
  mcpOAuthSecretKey,
  OneUseSecretRefStore,
  PythonPtcKernelManager,
} from '@goodvibes/tools-core';
import {
  cleanupSessionManagedWorktrees,
  createHiddenCheckpoint,
  createMultiRepoCheckpointGroup,
  inspectWorktreeSafety,
  isMarkedProductWorktree,
  listWorktrees,
  pruneHiddenCheckpoints,
  resolveGitRepoRoot,
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
  type SessionManagedWorktreeTarget,
} from '@goodvibes/vcs-git';
import { reclampSessionCeilingForLiveGlobal } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { McpUpstreamGateway } from './mcp-gateway.ts';

// ---------------------------------------------------------------------------
// Core Execution Runtime Services & Reserved HTTP Route Guard
// (Multi-Repo Workspaces, Durable Suspension/PTC/Trees, ACP/CredPool,
//  MCP Gateway/Apps/OneUseSecretRef, External Protocols)
// ---------------------------------------------------------------------------

const EXECUTION_RESERVED_EXACT_PATHS = new Set<string>([
  '/v1',
  '/a2a',
  '/.well-known/agent.json',
  '/mcp/up',
  '/api/mcp/apps',
]);

const EXECUTION_RESERVED_PREFIXES = [
  '/v1/',
  '/a2a/',
  '/mcp/up/',
  '/api/mcp/apps/',
] as const;

export function isExecutionReservedHttpPath(rawPath: string): boolean {
  const normalized = rawPath.trim().toLowerCase();
  if (EXECUTION_RESERVED_EXACT_PATHS.has(normalized)) return true;
  return EXECUTION_RESERVED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function canonicalizePathSafe(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export interface PreservedWorktreeInfo {
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly dirtyFilesCount: number;
  readonly unmergedCommitsCount: number;
  readonly reason: string;
}

export interface SessionWorktreeCleanupSummary {
  readonly removedWorktreePaths: readonly string[];
  readonly preservedWorktrees: readonly PreservedWorktreeInfo[];
}

export interface SessionWorkspaceResolution {
  readonly primaryCwd: string;
  readonly additionalWorkspaceRoots: readonly string[];
  readonly readOnlyWorkspaceRoots: readonly string[];
  readonly attachedRoots: readonly SessionWorkspaceRoot[];
}

export interface DaemonExecutionRuntime {
  readonly credentialPool: CredentialPoolManager;
  readonly acpRegistry: DynamicAcpRegistry;
  readonly secretRefStore: OneUseSecretRefStore;
  readonly pythonPtc: PythonPtcKernelManager;
  readonly mcpGateway: McpUpstreamGateway;
  readonly getAllSecretValues: () => readonly string[];
  readonly registerExecutionTools: () => void;
  readonly syncAcpRegistryFromSink: () => void;
  readonly getSessionWorkspaceContext: (sessionId: string) => SessionWorkspaceResolution | null;
  readonly createTurnCheckpoints: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly signal: AbortSignal;
  }) => Promise<readonly CheckpointRecord[]>;
  readonly restoreTurnCheckpoints: (input: {
    readonly sessionId: string;
    readonly firstRemovedTurnId: string;
  }) => Promise<{ readonly workspaceRestored: boolean; readonly safetyCheckpoints: readonly CheckpointRecord[] }>;
  readonly cleanupSessionResources: (
    sessionId: string,
    existingBeforeDelete: SessionRecord | undefined,
    existingWorkspacesBeforeDelete?: readonly SessionWorkspaceRoot[] | undefined,
    options?: {
      readonly forceDeleteWorktree?: boolean | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ) => Promise<SessionWorktreeCleanupSummary>;
  readonly onSessionRewind: (sessionId: string) => Promise<void>;
  readonly onSecretChanged: (key: string) => void;
  readonly suspendSessionTurn: (input: {
    readonly sessionId: string;
    readonly turnId?: string | undefined;
    readonly reason: string;
    readonly wakeAt?: number | undefined;
    readonly signalName?: string | undefined;
    readonly payload?: unknown;
  }) => TurnSuspensionRecord;
  readonly resumeSuspendedTurn: (
    suspension: TurnSuspensionRecord,
    opts?: {
      readonly resumedBy?: 'timer' | 'signal' | 'manual' | undefined;
      readonly signalName?: string | undefined;
      readonly signalPayload?: unknown;
      readonly explicitOwnerTurn?: boolean | undefined;
      readonly alreadyMarkedResumed?: boolean | undefined;
    },
  ) => Promise<{ readonly resumed: boolean; readonly turnTriggered: boolean }>;
  readonly startSuspensionWakeupMonitor: () => void;
  readonly dispose: () => Promise<void>;
}

const SUSPENSION_WAKEUP_OUTBOX_KIND = 'turn.suspension.wakeup';
const SUSPENSION_POLL_CAP_MS = 30_000;

export function createDaemonExecutionRuntime(
  daemon: DaemonContext,
  existingCredentialPool?: CredentialPoolManager | undefined,
): DaemonExecutionRuntime {
  const credentialPool =
    existingCredentialPool
    ?? new CredentialPoolManager({
      secretStore: daemon.secrets,
      ...(daemon.dbPath !== ':memory:' ? { metadataPath: join(daemon.dataDir, 'credential-pool.json') } : {}),
      now: daemon.clockNow,
    });

  const acpRegistry = new DynamicAcpRegistry({
    policy: () => daemon.managedPolicy,
    requireOsContainment: () => daemon.policy.requiresOsContainment(),
    includeFirstPartyAdapters: true,
  });

  const syncAcpRegistryFromSink = (): void => {
    if (daemon.sink.isClosed()) return;
    for (const rec of daemon.sink.listAcpAgents(false)) {
      if (!rec.enabled) continue;
      try {
        acpRegistry.registerAgent({
          id: rec.id,
          displayName: rec.name,
          binary: rec.command,
          args: rec.args,
          source: rec.sourceUrl ? 'registry' : 'custom',
        });
      } catch {
        // Ignore persisted entries now blocked by ManagedPolicy or Antigravity blocklist
      }
    }
  };
  syncAcpRegistryFromSink();

  const secretRefStore = new OneUseSecretRefStore({
    clock: daemon.clockNow,
    onPromptRequested: (prompt) => {
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
      try {
        daemon.sink.commit([
          {
            sessionId: prompt.sessionId,
            event: { type: 'secret_prompt.requested', prompt },
          },
        ]);
      } catch {
        // Ignore shutdown commit races
      }
    },
    onPromptResolved: (ev) => {
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
      try {
        daemon.sink.commit([
          {
            sessionId: ev.sessionId,
            event: {
              type: 'secret_prompt.resolved',
              promptId: ev.promptId,
              sessionId: ev.sessionId,
              status: ev.status,
              resolvedAt: ev.resolvedAt,
            },
          },
        ]);
      } catch {
        // Ignore shutdown commit races
      }
    },
  });

  const isAutonomousSession = (sid: string): boolean =>
    (daemon.triggerOriginSessions.has(sid) || daemon.isTriggerOrigin(sid))
    && !daemon.engine.isSessionInteractiveOwner(sid);

  const effectiveGateTurnInputParty = (sid: string) => {
    const ovParty = daemon.engine.getSessionOverrides(sid)?.turnInputParty;
    if (ovParty?.party === 'other') return ovParty;
    if (daemon.isPeerExposed(sid)) return { party: 'other' as const, who: 'peer' };
    return ovParty;
  };

  const pythonPtc = new PythonPtcKernelManager({
    registry: daemon.tools,
    permissionMode: (sessionId) => {
      reclampSessionCeilingForLiveGlobal(
        daemon.sink,
        daemon.engine,
        daemon.policy,
        sessionId,
        daemon.isPeerExposed(sessionId),
      );
      const ov = daemon.engine.getSessionOverrides(sessionId);
      return daemon.policy.clampPermissionMode(
        ov?.permissionMode ?? daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
      );
    },
    policyCheck: async (req) => {
      reclampSessionCeilingForLiveGlobal(
        daemon.sink,
        daemon.engine,
        daemon.policy,
        req.sessionId,
        daemon.isPeerExposed(req.sessionId),
      );
      const sess = daemon.sink.getSession(req.sessionId);
      const rawInputObj = req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)
        ? req.rawInput
        : undefined;
      const ptcHasCommands = Boolean(req.command?.trim()) || extractHarnessApprovalTargets({
        toolName: req.toolName,
        riskClass: req.riskClass,
        command: req.command,
        rawInput: rawInputObj,
      }).commands.length > 0;
      const ptcRiskClass = resolveEffectiveHarnessRiskClass(
        req.riskClass,
        ptcHasCommands,
        hasHarnessWritePayload(rawInputObj),
      );
      const ptcUnverifiable = detectUnverifiableCommand({
        toolName: req.toolName,
        riskClass: ptcRiskClass,
        command: req.command,
        rawInput: rawInputObj,
      });
      const taintSpec = rawInputObj ? extractOutgoingTaintSpecForTool(req.toolName, rawInputObj) : undefined;
      const ownerEmail = daemon.live.ownerProfileStore?.get()?.email?.trim();
      const ptcParty = effectiveGateTurnInputParty(req.sessionId);
      const gate = await daemon.engine.gateToolAction({
        sessionId: req.sessionId,
        turnId: sess?.activeTurnId ?? 'python_ptc',
        callId: `ptc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        workspaceRoot: req.workspaceRoot,
        toolName: req.toolName,
        riskClass: ptcRiskClass,
        summary: req.summary,
        ...(req.command !== undefined ? { command: req.command } : {}),
        ...(req.targetPaths !== undefined ? { targetPaths: req.targetPaths } : {}),
        ...(rawInputObj !== undefined ? { rawInput: rawInputObj } : {}),
        ...(ptcUnverifiable !== undefined ? { rawCommandUnverifiable: ptcUnverifiable } : {}),
        ...(ptcParty ? { turnInputParty: ptcParty } : {}),
        ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
        ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
        ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
        ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
        goodvibesHomes: [daemon.dataDir],
        sandboxed: daemon.hasOsContainment(),
        canIsolateNetwork: daemon.hasOsContainment(),
        autonomous: isAutonomousSession(req.sessionId),
        signal: req.signal,
      });
      if (!gate.allowed) {
        return {
          action: 'deny',
          reason: gate.reason,
          decidedBy: 'rule',
        };
      }
      return {
        action: 'allow',
        reason: gate.reason,
        decidedBy: 'rule',
        ...(gate.isolateNetwork === true ? { isolateNetwork: true } : gate.allowNetworkOnce ? { isolateNetwork: false } : {}),
        ...(gate.updatedInput !== undefined ? { updatedInput: gate.updatedInput } : {}),
      };
    },
    requireOsContainment: () => daemon.policy.requiresOsContainment(),
  });

  const mcpGateway = new McpUpstreamGateway(daemon);

  // Suspension wakeup timer tracking
  const scheduledWakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const resumingSuspensions = new Set<string>();
  let monitorDisposed = false;

  const clearWakeTimer = (suspensionId: string): void => {
    const existing = scheduledWakeTimers.get(suspensionId);
    if (existing !== undefined) {
      clearTimeout(existing);
      scheduledWakeTimers.delete(suspensionId);
    }
  };

  const getSessionWorkspaceContext = (sessionId: string): SessionWorkspaceResolution | null => {
    const primaryCwd = daemon.resolveSessionCwd(sessionId);
    if (!primaryCwd) return null;
    const primaryCanon = canonicalizePathSafe(primaryCwd);
    const attachedRoots = daemon.sink.listSessionWorkspaces(sessionId);
    const additionalWorkspaceRoots: string[] = [];
    const readOnlyWorkspaceRoots: string[] = [];
    const seen = new Set<string>([primaryCanon]);
    for (const r of attachedRoots) {
      const raw = r.worktreePath ?? r.path;
      const canon = canonicalizePathSafe(raw);
      if (seen.has(canon)) continue;
      seen.add(canon);
      additionalWorkspaceRoots.push(raw);
      if (r.readOnly === true) {
        readOnlyWorkspaceRoots.push(raw);
      }
    }
    return {
      primaryCwd,
      additionalWorkspaceRoots,
      readOnlyWorkspaceRoots,
      attachedRoots,
    };
  };

  const createTurnCheckpoints: DaemonExecutionRuntime['createTurnCheckpoints'] = async ({
    sessionId,
    turnId,
    signal,
  }) => {
    const wsCtx = getSessionWorkspaceContext(sessionId);
    if (!wsCtx) return [];
    const sess = daemon.sink.getSession(sessionId);
    if (!sess) return [];

    const gitRepos: Array<{ readonly cwd: string; readonly projectId?: string | undefined }> = [];
    const seenCanon = new Set<string>();
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();
    const addCandidate = async (dir: string, projectId?: string): Promise<void> => {
      const repoRoot = await resolveGitRepoRoot(dir, { requireOsContainment: requireOs });
      if (!repoRoot) return;
      const canon = canonicalizePathSafe(repoRoot);
      if (seenCanon.has(canon)) return;
      seenCanon.add(canon);
      gitRepos.push({ cwd: repoRoot, ...(projectId ? { projectId } : {}) });
    };

    await addCandidate(wsCtx.primaryCwd, sess.projectId);
    for (const r of wsCtx.attachedRoots) {
      if (r.readOnly === true) continue;
      await addCandidate(r.worktreePath ?? r.path, r.projectId);
    }

    if (gitRepos.length === 0) return [];
    const turnNumber = daemon.sink.listCheckpoints(sessionId).length + 1;

    if (gitRepos.length === 1) {
      const single = gitRepos[0]!;
      const cp = await createHiddenCheckpoint({
        cwd: single.cwd,
        sessionId,
        turnNumber,
        turnId,
        requireOsContainment: requireOs,
      });
      if (!daemon.live.daemonStopped && !daemon.sink.isClosed() && !signal.aborted && daemon.sink.getSession(sessionId)) {
        daemon.sink.recordCheckpoint({
          ...cp,
          repoPath: single.cwd,
          ...(single.projectId ? { projectId: single.projectId } : {}),
        });
        void pruneHiddenCheckpoints(single.cwd, { requireOsContainment: requireOs }).catch(() => {});
      }
      return [cp];
    }

    const group = await createMultiRepoCheckpointGroup({
      sessionId,
      turnNumber,
      turnId,
      repos: gitRepos,
      requireOsContainment: requireOs,
    });
    if (!daemon.live.daemonStopped && !daemon.sink.isClosed() && !signal.aborted && daemon.sink.getSession(sessionId)) {
      for (const cp of group.checkpoints) {
        daemon.sink.recordCheckpoint(cp);
        if (cp.repoPath) {
          void pruneHiddenCheckpoints(cp.repoPath, { requireOsContainment: requireOs }).catch(() => {});
        }
      }
    }
    return group.checkpoints;
  };

  const restoreTurnCheckpoints: DaemonExecutionRuntime['restoreTurnCheckpoints'] = async ({
    sessionId,
    firstRemovedTurnId,
  }) => {
    const sess = daemon.sink.getSession(sessionId);
    if (!sess) return { workspaceRestored: false, safetyCheckpoints: [] };
    const allCps = daemon.sink.listCheckpoints(sessionId);
    const matchingTurnCps = allCps.filter((c) => c.turnId === firstRemovedTurnId);
    if (matchingTurnCps.length === 0) {
      return { workspaceRestored: false, safetyCheckpoints: [] };
    }
    const primaryCwd = daemon.resolveSessionCwd(sessionId);
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();

    const allowedWritable = new Set<string>();
    const registerWritableDir = async (dir: string): Promise<void> => {
      allowedWritable.add(canonicalizePathSafe(dir));
      const root = await resolveGitRepoRoot(dir, { requireOsContainment: requireOs });
      if (root) {
        allowedWritable.add(canonicalizePathSafe(root));
      }
    };
    if (primaryCwd) {
      await registerWritableDir(primaryCwd);
    }
    const wsCtx = getSessionWorkspaceContext(sessionId);
    if (wsCtx) {
      for (const attached of wsCtx.attachedRoots) {
        if (attached.readOnly === true) continue;
        await registerWritableDir(attached.worktreePath ?? attached.path);
      }
    }

    const resolveAllowedCheckpointCwd = async (cp: CheckpointRecord): Promise<string | null> => {
      const candidate = cp.repoPath ?? primaryCwd;
      if (!candidate) return null;
      const repoRoot = await resolveGitRepoRoot(candidate, { requireOsContainment: requireOs });
      const effective = repoRoot ?? candidate;
      const canonCandidate = canonicalizePathSafe(candidate);
      const canonEffective = canonicalizePathSafe(effective);
      if (allowedWritable.size > 0 && !allowedWritable.has(canonCandidate) && !allowedWritable.has(canonEffective)) {
        return null;
      }
      return effective;
    };

    // If this turn produced a multi-repo checkpoint group, perform atomic two-phase restore across ALL repos
    const firstWithGroup = matchingTurnCps.find((c) => Boolean(c.groupId));
    if (firstWithGroup?.groupId) {
      const groupCps = daemon.sink.listCheckpointsByGroup(sessionId, firstWithGroup.groupId);
      if (groupCps.length > 1) {
        const entries: Array<{ readonly cwd: string; readonly checkpoint: CheckpointRecord }> = [];
        for (const cp of groupCps) {
          const cwd = await resolveAllowedCheckpointCwd(cp);
          if (cwd) entries.push({ cwd, checkpoint: cp });
        }
        if (entries.length > 0) {
          const restored = await restoreMultiRepoCheckpointGroup({
            groupId: firstWithGroup.groupId,
            entries,
            forceFilesystemOnly: true,
            requireOsContainment: requireOs,
          });
          return {
            workspaceRestored: true,
            safetyCheckpoints: restored.safetyCheckpoints,
          };
        }
      }
    }

    const targetCp = matchingTurnCps[0]!;
    const targetCwd = await resolveAllowedCheckpointCwd(targetCp);
    if (!targetCwd) {
      return { workspaceRestored: false, safetyCheckpoints: [] };
    }
    const restoreRes = await restoreHiddenCheckpoint({
      cwd: targetCwd,
      checkpoint: targetCp,
      forceFilesystemOnly: true,
      requireOsContainment: requireOs,
    });
    return {
      workspaceRestored: true,
      safetyCheckpoints: restoreRes.safetyCheckpoint ? [restoreRes.safetyCheckpoint] : [],
    };
  };

  const cleanupSessionResources: DaemonExecutionRuntime['cleanupSessionResources'] = async (
    sessionId,
    existingBeforeDelete,
    existingWorkspacesBeforeDelete,
    options,
  ) => {
    mcpGateway.revokeBySession(sessionId);
    secretRefStore.clearSession(sessionId);
    credentialPool.clearSessionAffinity(sessionId);
    await pythonPtc.teardownSession(sessionId).catch(() => {});

    // Collect all daemon-managed worktrees (primary + attached multi-repo workspaces) to clean up safely
    const managedRoot = canonicalizePathSafe(join(daemon.dataDir, 'worktrees'));
    const protectedContractWorktrees = daemon.getProtectedContractWorktreePaths();
    const activeSessions = daemon.sink.isClosed() ? [] : daemon.sink.listSessions();
    const projectsById = new Map((daemon.sink.isClosed() ? [] : daemon.sink.listProjects()).map((p) => [p.id, p]));
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();

    const isPathWithinOrEqual = (candidate: string, root: string): boolean =>
      candidate === root || candidate.startsWith(`${root}${sep}`);

    const isWorktreeSafeToRemove = (wtRoot: string): boolean => {
      const resolvedWt = canonicalizePathSafe(wtRoot);
      if (!resolvedWt.startsWith(`${managedRoot}${sep}`)) return false;
      if (protectedContractWorktrees.has(resolvedWt)) return false;
      for (const s of activeSessions) {
        if (s.id === sessionId || s.status === 'closed') continue;
        if (s.worktreePath && isPathWithinOrEqual(canonicalizePathSafe(s.worktreePath), resolvedWt)) return false;
        const otherRoots = daemon.sink.listSessionWorkspaces(s.id);
        if (otherRoots.some((r) => r.worktreePath && isPathWithinOrEqual(canonicalizePathSafe(r.worktreePath), resolvedWt))) {
          return false;
        }
      }
      return true;
    };

    const targets: SessionManagedWorktreeTarget[] = [];
    const seenWt = new Set<string>();
    const addTarget = async (repoRootCandidate: string | undefined, wtPath: string | undefined, branchName?: string): Promise<void> => {
      if (!repoRootCandidate || !wtPath) return;
      const canonRawWt = canonicalizePathSafe(wtPath);
      if (!canonRawWt.startsWith(`${managedRoot}${sep}`)) return;
      // Resolve the worktree's top-level root (handles subdirectory projects inside managed worktrees)
      // and the enclosing git repository root of the project.
      const resolvedWtRoot = (await resolveGitRepoRoot(wtPath, { requireOsContainment: requireOs })) ?? canonRawWt;
      const resolvedRepoRoot = (await resolveGitRepoRoot(repoRootCandidate, { requireOsContainment: requireOs })) ?? repoRootCandidate;
      const canonWt = canonicalizePathSafe(resolvedWtRoot);
      if (seenWt.has(canonWt) || !isWorktreeSafeToRemove(canonWt)) return;
      seenWt.add(canonWt);
      targets.push({
        repoRoot: resolvedRepoRoot,
        worktreePath: canonWt,
        ...(branchName ? { branchName } : {}),
      });
    };

    if (existingBeforeDelete?.worktreePath) {
      const proj = projectsById.get(existingBeforeDelete.projectId);
      await addTarget(proj?.path, existingBeforeDelete.worktreePath, existingBeforeDelete.branchName);
    }
    for (const root of existingWorkspacesBeforeDelete ?? []) {
      if (root.worktreePath) {
        const repoRoot = root.projectId ? projectsById.get(root.projectId)?.path ?? root.path : root.path;
        await addTarget(repoRoot, root.worktreePath, root.branchName);
      }
    }

    // Support discarding an already-preserved managed worktree after the session row has been deleted
    // (when caller passes `forceDeleteWorktree: true` with an explicit `worktreePath`).
    const explicitWorktreePath = options?.worktreePath?.trim();
    let explicitCanonicalWt: string | undefined;
    if (explicitWorktreePath) {
      if (options?.forceDeleteWorktree !== true) {
        throw new Error('Explicit worktreePath removal requires forceDeleteWorktree: true');
      }
      const rawAbs = resolve(explicitWorktreePath);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(rawAbs);
      } catch {
        throw new Error(`Preserved worktree not found on disk: "${explicitWorktreePath}"`);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refused to remove non-directory or symlink worktree path: "${explicitWorktreePath}"`);
      }
      const canonWt = canonicalizePathSafe(rawAbs);
      if (!canonWt.startsWith(`${managedRoot}${sep}`)) {
        throw new Error(`Refused to remove worktree outside managed worktrees directory: "${explicitWorktreePath}"`);
      }
      if (!isWorktreeSafeToRemove(canonWt)) {
        throw new Error(`Refused to remove worktree "${explicitWorktreePath}": still in use by an active session or protected contract`);
      }
      const resolvedWtRoot = await resolveGitRepoRoot(canonWt, { requireOsContainment: requireOs });
      if (!resolvedWtRoot || canonicalizePathSafe(resolvedWtRoot) !== canonWt) {
        throw new Error(`Refused to remove path "${explicitWorktreePath}": not a valid Git worktree root`);
      }
      if (!isMarkedProductWorktree(canonWt)) {
        throw new Error(`Refused to remove unmanaged worktree "${explicitWorktreePath}": missing GoodVibes ownership marker`);
      }
      const worktrees = await listWorktrees(canonWt, { requireOsContainment: requireOs });
      const mainWt = worktrees.find((wt) => wt.isMain);
      const matchedWt = worktrees.find((wt) => !wt.isMain && canonicalizePathSafe(wt.path) === canonWt);
      if (!mainWt || !matchedWt) {
        throw new Error(`Worktree "${explicitWorktreePath}" is not registered as a linked worktree of a Git repository`);
      }
      const resolvedRepoRoot = canonicalizePathSafe(mainWt.path);
      explicitCanonicalWt = canonWt;
      if (!seenWt.has(canonWt)) {
        seenWt.add(canonWt);
        targets.push({
          repoRoot: resolvedRepoRoot,
          worktreePath: canonWt,
          ...(options.branchName?.trim() ? { branchName: options.branchName.trim() } : {}),
        });
      }
    }

    const removedWorktreePaths: string[] = [];
    const preservedWorktrees: PreservedWorktreeInfo[] = [];

    if (targets.length > 0) {
      const forceDelete = options?.forceDeleteWorktree === true;
      const removableTargets: SessionManagedWorktreeTarget[] = [];
      if (forceDelete) {
        removableTargets.push(...targets);
      } else {
        for (const target of targets) {
          const safety = await inspectWorktreeSafety(
            target.repoRoot,
            target.worktreePath,
            target.branchName,
            { requireOsContainment: requireOs },
          );
          if (!safety.safeToDelete) {
            const parts: string[] = [];
            if (safety.dirtyFilesCount > 0) parts.push(`${safety.dirtyFilesCount} uncommitted/untracked file(s)`);
            if (safety.unmergedCommitsCount > 0) parts.push(`${safety.unmergedCommitsCount} unmerged commit(s)`);
            const reason = safety.error
              ? `unable to verify worktree is clean (${safety.error})`
              : (parts.join(' and ') || 'unmerged work detected');
            const effectiveBranch = safety.branchName ?? target.branchName;
            preservedWorktrees.push({
              worktreePath: target.worktreePath,
              ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
              dirtyFilesCount: safety.dirtyFilesCount,
              unmergedCommitsCount: safety.unmergedCommitsCount,
              reason,
            });
            continue;
          }
          removableTargets.push(target);
        }
      }

      if (removableTargets.length > 0) {
        const cleanupRes = await cleanupSessionManagedWorktrees({
          worktrees: removableTargets,
          deleteBranches: true,
          force: true,
          requireOsContainment: requireOs,
        }).catch((err: unknown) => {
          if (forceDelete) throw err;
          return undefined;
        });
        if (cleanupRes) {
          for (const r of cleanupRes.removed) {
            removedWorktreePaths.push(r.removedWorktreePath);
          }
          if (forceDelete && cleanupRes.skipped.length > 0) {
            const detail = cleanupRes.skipped.map((s) => `${s.worktreePath}: ${s.reason}`).join('; ');
            throw new Error(`Failed to remove managed worktree(s): ${detail}`);
          }
        }
      }
    }

    if (explicitCanonicalWt && (!removedWorktreePaths.some((p) => canonicalizePathSafe(p) === explicitCanonicalWt) || existsSync(explicitCanonicalWt))) {
      throw new Error(`Failed to discard preserved worktree "${explicitCanonicalWt}": directory was not removed`);
    }

    return { removedWorktreePaths, preservedWorktrees };
  };

  const onSessionRewind: DaemonExecutionRuntime['onSessionRewind'] = async (sessionId) => {
    mcpGateway.revokeBySession(sessionId);
    await pythonPtc.teardownSession(sessionId).catch(() => {});
  };

  const reconnectPersistedMcpServer = async (serverId: string): Promise<void> => {
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    const row = daemon.sink.db.query<
      {
        id: string;
        transport: string;
        command_json: string | null;
        url: string | null;
        cwd: string;
        use_bubblewrap: number;
        boundary: string | null;
        isolate_network: number;
        expected_digest: string | null;
        explicit_tools_pin: number;
      },
      [string]
    >(
      'SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin FROM mcp_servers WHERE id = ?',
    ).get(serverId);
    if (!row) return;
    const encHeaders = daemon.secrets.get(`mcp.${row.id}.headers`);
    const encEnv = daemon.secrets.get(`mcp.${row.id}.env`);
    const boundary: 'host-allowed' | 'required' | undefined =
      row.boundary === 'required' || row.boundary === 'host-allowed' ? row.boundary : undefined;
    await daemon.connectAndPersistMcpServer({
      id: row.id,
      transport: row.transport === 'sse' ? 'sse' : row.transport === 'http' ? 'http' : 'stdio',
      command: row.command_json ? (JSON.parse(row.command_json) as string[]) : undefined,
      url: row.url ?? undefined,
      headers: encHeaders ? (JSON.parse(encHeaders) as Record<string, string>) : undefined,
      env: encEnv ? (JSON.parse(encEnv) as Record<string, string>) : undefined,
      cwd: row.cwd,
      useBubblewrap: row.use_bubblewrap !== 0,
      boundary,
      isolateNetwork: row.isolate_network === 1,
      expectedToolsDigest: row.expected_digest ?? undefined,
      hasExplicitToolsPin: row.explicit_tools_pin === 1,
      persist: false,
      isPersistedServer: true,
      replace: true,
    });
  };

  const onSecretChanged: DaemonExecutionRuntime['onSecretChanged'] = (rawKey) => {
    const key = rawKey.trim();
    if (!key) return;
    const normalized = key.toLowerCase();
    const affectedServers = new Set<string>();

    // 1. Direct `mcp.<serverId>.*` key
    if (normalized.startsWith('mcp.')) {
      const rest = key.slice('mcp.'.length);
      const dotIdx = rest.lastIndexOf('.');
      const candidateServer = dotIdx > 0 ? rest.slice(0, dotIdx) : rest;
      if (daemon.mcpClients.has(candidateServer)) {
        affectedServers.add(candidateServer);
      } else {
        for (const id of daemon.mcpClients.keys()) affectedServers.add(id);
      }
    }

    // 2. Direct `GOODVIBES_MCP_OAUTH_*` key
    if (key.startsWith('GOODVIBES_MCP_OAUTH_')) {
      let matchedAny = false;
      for (const id of daemon.mcpClients.keys()) {
        if (mcpOAuthSecretKey(id) === key) {
          affectedServers.add(id);
          matchedAny = true;
        }
      }
      if (!matchedAny) {
        for (const id of daemon.mcpClients.keys()) affectedServers.add(id);
      }
    }

    // 3. Any vault secret key referenced by an active MCP client's headers/env (`secret://`, `goodvibes://secrets/`)
    for (const [serverId, entry] of daemon.mcpClients.entries()) {
      const refs = entry.referencedSecretKeys;
      if (refs && (refs.has(key) || refs.has(normalized))) {
        affectedServers.add(serverId);
      }
    }

    if (affectedServers.size === 0) return;

    // Immediately revoke affected `/mcp/up/:name` gateway tokens BEFORE any async work
    for (const serverId of affectedServers) {
      mcpGateway.bumpSecretEpoch(serverId);
    }

    // Evict affected external driver sessions and reconnect affected persisted MCP clients
    void daemon.evictExternalDriverSessionsForMcpChange().catch(() => {});
    for (const serverId of affectedServers) {
      void reconnectPersistedMcpServer(serverId).catch(() => {});
    }
  };

  const resumeSuspendedTurn: DaemonExecutionRuntime['resumeSuspendedTurn'] = async (suspension, opts) => {
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) {
      return { resumed: false, turnTriggered: false };
    }
    if (resumingSuspensions.has(suspension.id)) {
      return { resumed: false, turnTriggered: false };
    }
    resumingSuspensions.add(suspension.id);
    clearWakeTimer(suspension.id);
    try {
      let resumedRecord: TurnSuspensionRecord | undefined = suspension;
      if (!opts?.alreadyMarkedResumed) {
        resumedRecord = daemon.sink.resumeSuspension(suspension.id, {
          resumedAt: daemon.clockNow(),
          resumedBy: opts?.resumedBy ?? 'timer',
          ...(opts?.signalName ? { signalName: opts.signalName } : {}),
        });
        if (!resumedRecord) {
          return { resumed: false, turnTriggered: false };
        }
      }
      const sess = daemon.sink.getSession(suspension.sessionId);
      if (!sess || sess.status === 'closed') {
        return { resumed: true, turnTriggered: false };
      }
      let resumePrompt: string | undefined;
      if (suspension.payloadJson) {
        try {
          const parsed = JSON.parse(suspension.payloadJson) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const p = (parsed as Record<string, unknown>)['resumePrompt'];
            if (typeof p === 'string' && p.trim().length > 0) {
              resumePrompt = p.trim();
            }
          }
        } catch {
          // ignore malformed payloadJson
        }
      }
      if (!resumePrompt && opts?.signalName) {
        const payloadSnippet =
          opts.signalPayload !== undefined
            ? redactLocalText(JSON.stringify(opts.signalPayload), daemon.secretValuesProvider()).slice(0, 2_000)
            : '{}';
        resumePrompt = `[Resumed from signal "${opts.signalName}"] Payload: ${payloadSnippet}`;
      } else if (!resumePrompt && opts?.resumedBy === 'timer') {
        resumePrompt = `[Resumed after durable suspension "${suspension.reason}"]`;
      }
      let turnTriggered = false;
      if (resumePrompt && sess.status === 'idle' && !daemon.pausedFleetSessions.has(sess.id)) {
        const safePrompt = redactLocalText(resumePrompt, daemon.secretValuesProvider());
        const ov = daemon.engine.getSessionOverrides(sess.id);
        const isNonOwner = ov?.turnInputParty?.party === 'other' || daemon.isPeerExposed(sess.id);
        const explicitOwnerTurn = opts?.explicitOwnerTurn === false ? false : !isNonOwner;
        daemon.engine.sendMessage(sess.id, safePrompt, { explicitOwnerTurn });
        turnTriggered = true;
      }
      return { resumed: true, turnTriggered };
    } finally {
      resumingSuspensions.delete(suspension.id);
    }
  };

  const scheduleWakeTimerForSuspension = (suspension: TurnSuspensionRecord): void => {
    if (monitorDisposed || daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    if (suspension.status !== 'suspended' || suspension.wakeAt === undefined) return;
    clearWakeTimer(suspension.id);
    const delayMs = Math.max(0, suspension.wakeAt - daemon.clockNow());
    const clampedDelay = Math.min(delayMs, SUSPENSION_POLL_CAP_MS);
    const timer = setTimeout(() => {
      scheduledWakeTimers.delete(suspension.id);
      if (monitorDisposed || daemon.live.daemonStopped || daemon.sink.isClosed()) return;
      const latest = daemon.sink.getActiveSuspension(suspension.sessionId);
      if (!latest || latest.id !== suspension.id || latest.status !== 'suspended') return;
      if (latest.wakeAt !== undefined && latest.wakeAt > daemon.clockNow()) {
        scheduleWakeTimerForSuspension(latest);
        return;
      }
      void resumeSuspendedTurn(latest, { resumedBy: 'timer' }).catch(() => {});
    }, clampedDelay);
    unrefTimer(timer);
    scheduledWakeTimers.set(suspension.id, timer);
  };

  const suspendSessionTurn: DaemonExecutionRuntime['suspendSessionTurn'] = (input) => {
    const suspension = daemon.sink.suspendTurn({
      sessionId: input.sessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      reason: input.reason,
      ...(input.wakeAt !== undefined ? { wakeAt: input.wakeAt } : {}),
      ...(input.signalName ? { signalName: input.signalName } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      createdAt: daemon.clockNow(),
    });
    mcpGateway.revokeBySession(input.sessionId);
    if (suspension.wakeAt !== undefined) {
      daemon.engine.enqueueOutboxEffect(
        SUSPENSION_WAKEUP_OUTBOX_KIND,
        { suspensionId: suspension.id, sessionId: suspension.sessionId, wakeAt: suspension.wakeAt },
        { sessionId: suspension.sessionId, replayClass: 'replay_safe', maxAttempts: 5 },
      );
      scheduleWakeTimerForSuspension(suspension);
    }
    return suspension;
  };

  const startSuspensionWakeupMonitor = (): void => {
    daemon.engine.registerOutboxHandler(
      SUSPENSION_WAKEUP_OUTBOX_KIND,
      async (row) => {
        const suspensionId = typeof row.payload['suspensionId'] === 'string' ? row.payload['suspensionId'] : '';
        const sessionId = typeof row.payload['sessionId'] === 'string' ? row.payload['sessionId'] : (row.sessionId ?? '');
        if (!sessionId) return;
        const active = daemon.sink.getActiveSuspension(sessionId);
        if (!active || (suspensionId && active.id !== suspensionId)) return;
        if (active.wakeAt !== undefined && active.wakeAt > daemon.clockNow()) {
          scheduleWakeTimerForSuspension(active);
          return;
        }
        await resumeSuspendedTurn(active, { resumedBy: 'timer' });
      },
      { replayClass: 'replay_safe' },
    );

    if (daemon.sink.isClosed()) return;
    // Crash-safe resumption on daemon boot: immediately resume due suspensions & schedule future ones
    const now = daemon.clockNow();
    const due = daemon.sink.listDueSuspensions(now);
    for (const susp of due) {
      void resumeSuspendedTurn(susp, { resumedBy: 'timer' }).catch(() => {});
    }
    const futureRows = daemon.sink.db.query<
      { id: string; session_id: string },
      [number]
    >(
      "SELECT id, session_id FROM turn_suspensions WHERE status = 'suspended' AND wake_at IS NOT NULL AND wake_at > ?",
    ).all(now);
    for (const row of futureRows) {
      const active = daemon.sink.getActiveSuspension(row.session_id);
      if (active && active.id === row.id) {
        scheduleWakeTimerForSuspension(active);
      }
    }
  };

  const registerExecutionTools = (): void => {
    if (!daemon.tools.get('request_user_secret')) {
      daemon.tools.register(createRequestUserSecretTool(secretRefStore));
    }
    if (!daemon.tools.get('python_ptc')) {
      daemon.tools.register(createPythonPtcTool(pythonPtc));
    }
  };

  const getAllSecretValues = (): readonly string[] => [
    ...credentialPool.getAllPoolSecretValues(),
    ...secretRefStore.getActiveSecretValues(),
    ...mcpGateway.getActiveTokenValues(),
  ];

  const dispose = async (): Promise<void> => {
    monitorDisposed = true;
    for (const timer of scheduledWakeTimers.values()) {
      clearTimeout(timer);
    }
    scheduledWakeTimers.clear();
    mcpGateway.revokeAll();
    secretRefStore.dispose();
    daemon.externalProtocols?.dispose();
    await pythonPtc.teardownAll().catch(() => {});
  };

  return {
    credentialPool,
    acpRegistry,
    secretRefStore,
    pythonPtc,
    mcpGateway,
    getAllSecretValues,
    registerExecutionTools,
    syncAcpRegistryFromSink,
    getSessionWorkspaceContext,
    createTurnCheckpoints,
    restoreTurnCheckpoints,
    cleanupSessionResources,
    onSessionRewind,
    onSecretChanged,
    suspendSessionTurn,
    resumeSuspendedTurn,
    startSuspensionWakeupMonitor,
    dispose,
  };
}
