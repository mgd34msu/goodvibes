import { existsSync, lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  goingOn,
  unrefTimer,
  type CheckpointRecord,
  type Happened,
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
import type { ReplyPart } from '@goodvibes/kernel';
import { hasNetworkIsolationBackend, realPath, sessionFolder } from '@goodvibes/sandbox';
import {
  createPythonPtcTool,
  createRequestUserSecretTool,
  describeCall,
  PythonPtcKernelManager,
  SecretPrompts,
} from '@goodvibes/tools-core';
import {
  cleanupSessionManagedWorktrees,
  createHiddenCheckpoint,
  createMultiRepoCheckpointGroup,
  describeUnsavedWork,
  inspectWorktreeRemoval,
  inspectWorktreeSafety,
  isMarkedProductWorktree,
  listWorktrees,
  pruneHiddenCheckpoints,
  resolveCheckpointFolders,
  resolveGitRepoRoot,
  resolveSessionGitFolders,
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
  type FolderNotHeld,
  type FoldersOfChat,
  type MultiRepoCheckpointTarget,
  type SessionManagedWorktreeTarget,
} from '@goodvibes/vcs-git';
import { reclampSessionCeilingForLiveGlobal } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { McpUpstreamGateway } from './mcp-gateway.ts';
import { mcpServersOfValue } from './mcp-manager.ts';
import { checkpointsMadeWith, foldersNotHeld, keepInSession, sayWithoutCheckpoint } from './safety-checkpoints.ts';

// ---------------------------------------------------------------------------
// Core Execution Runtime Services & Reserved HTTP Route Guard
// (Multi-Repo Workspaces, Durable Suspension/PTC/Trees, ACP/CredPool,
//  MCP Gateway/Apps, Secret Prompts, External Protocols)
// ---------------------------------------------------------------------------

const EXECUTION_RESERVED_EXACT_PATHS = new Set<string>([
  '/v1',
  '/a2a',
  '/.well-known/agent-card.json',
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
    return realPath(abs);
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
  /** What would be lost with it and its branch, a line for each kind. Empty when all of it is somewhere else as well. */
  readonly lost: readonly string[];
  /** Why it stays when nothing in it would be lost, as a sentence. */
  readonly why?: string | undefined;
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

/** What became of the files when they were to go back to where they were before a turn. */
export interface TurnFilesBack {
  readonly workspaceRestored: boolean;
  /** The folders that went back, when there are several. */
  readonly restoredRepos?: readonly string[] | undefined;
  /** The folders that stay as they are since Git no longer has their checkpoint. */
  readonly gone?: readonly string[] | undefined;
  /** The folders of the chat that stay as they are since no checkpoint holds them. */
  readonly notHeld?: readonly string[] | undefined;
  /** The folders that stay as they are since the chat doesn't work in them any more. */
  readonly notOfChat?: readonly string[] | undefined;
  /** What the restore left alone because it is, or belongs to, another repository inside the project. */
  readonly leftAlone?: readonly string[] | undefined;
  /** What stays since it can have been there at the checkpoint, which does not hold it. */
  readonly notRemoved?: readonly string[] | undefined;
  /** What was left as it is since it can't be read. */
  readonly unreadable?: readonly string[] | undefined;
}

export interface DaemonExecutionRuntime {
  readonly acpRegistry: DynamicAcpRegistry;
  readonly secretPrompts: SecretPrompts;
  readonly pythonPtc: PythonPtcKernelManager;
  readonly mcpGateway: McpUpstreamGateway;
  readonly getAllSecretValues: () => readonly string[];
  readonly registerExecutionTools: () => void;
  readonly syncAcpRegistryFromSink: () => void;
  readonly getSessionWorkspaceContext: (sessionId: string) => SessionWorkspaceResolution | null;
  readonly createTurnCheckpoints: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    /** Set when the reply of that turn goes on in this message, and doesn't begin. */
    readonly messageId?: string | undefined;
    readonly signal: AbortSignal;
  }) => Promise<readonly CheckpointRecord[]>;
  /** The folders that go into a checkpoint of this chat, and those of it that can't. */
  readonly checkpointFoldersOf: (sessionId: string) => FoldersOfChat;
  /** Takes the names of old checkpoints, and of those of deleted chats, out of the repository of this folder. */
  readonly clearUpCheckpoints: (folder: string) => Promise<void>;
  /** Keeps how the files are now that a reply goes on in a further message. The reply doesn't wait for that. */
  readonly keepFilesOf: (part: ReplyPart) => void;
  /** Over when what `keepFilesOf` keeps for this session is kept, however that ended. Nothing when it is at none. */
  readonly keepingFiles: (sessionId: string) => Promise<unknown> | undefined;
  /** Puts the files back to how they were when this turn began, or when its reply went on in `messageId`. */
  readonly restoreTurnCheckpoints: (input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly messageId?: string | undefined;
  }) => Promise<TurnFilesBack>;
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
      readonly alreadyMarkedResumed?: boolean | undefined;
    },
  ) => Promise<{ readonly resumed: boolean; readonly turnTriggered: boolean }>;
  readonly startSuspensionWakeupMonitor: () => void;
  readonly dispose: () => Promise<void>;
}

/** What the user reads of `promptOfSignal`. */
export const lineOfSignal = (signalName: string): string => `The signal "${signalName}" has come, and the agent goes on`;

/** What is sent after a signal when whoever waited for it left no message of their own. */
export function promptOfSignal(signalName: string, payload: unknown): string {
  const hasData = payload !== undefined && payload !== null && JSON.stringify(payload) !== '{}';
  return `The signal "${signalName}" has come. Go on.${hasData ? `\n\n${typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)}` : ''}`;
}

const SUSPENSION_WAKEUP_OUTBOX_KIND = 'turn.suspension.wakeup';
const SUSPENSION_POLL_CAP_MS = 30_000;

export function createDaemonExecutionRuntime(daemon: DaemonContext): DaemonExecutionRuntime {
  const acpRegistry = new DynamicAcpRegistry({
    policy: () => daemon.managedPolicy,
    requireOsContainment: () => daemon.policy.requiresOsContainment(),
    stateDir: daemon.dataDir,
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
        // Ignore persisted entries now blocked by ManagedPolicy
      }
    }
  };
  syncAcpRegistryFromSink();

  const secretPrompts = new SecretPrompts({
    clock: daemon.clockNow,
    onPromptRequested: (prompt) => {
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
      try {
        const userSessionId = daemon.engine.userSessionOf(prompt.sessionId);
        daemon.sink.commit([
          {
            sessionId: prompt.sessionId,
            event: {
              type: 'secret_prompt.requested',
              prompt: userSessionId === prompt.sessionId ? prompt : { ...prompt, userSessionId },
            },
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

  const pythonPtc = new PythonPtcKernelManager({
    registry: daemon.tools,
    memory: daemon.sink.toolMemory,
    folderOf: (sessionId) => sessionFolder(sessionId, daemon.dataDir),
    permissionMode: (sessionId) => {
      reclampSessionCeilingForLiveGlobal(
        daemon.sink,
        daemon.engine,
        daemon.policy,
        sessionId,
      );
      const ov = daemon.engine.getSessionOverrides(sessionId);
      return daemon.policy.clampPermissionMode(
        ov?.permissionMode ?? daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
      );
    },
    policyCheck: async (req, cardTurn) => {
      reclampSessionCeilingForLiveGlobal(
        daemon.sink,
        daemon.engine,
        daemon.policy,
        req.sessionId,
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
        ownsItsInput: req.ownsItsInput,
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
        ownsItsInput: req.ownsItsInput,
      });
      const ptcParty = daemon.engine.getSessionOverrides(req.sessionId)?.turnInputParty;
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
        temporaryFolders: req.temporaryFolders,
        lookAhead: req.lookAhead,
        ...(rawInputObj !== undefined ? { rawInput: rawInputObj } : {}),
        describe: (input) => {
          const tool = daemon.tools.get(req.toolName, req.sessionId);
          return tool && describeCall(tool, input, req);
        },
        ownsItsInput: req.ownsItsInput,
        ...(ptcUnverifiable !== undefined ? { rawCommandUnverifiable: ptcUnverifiable } : {}),
        ...(ptcParty ? { turnInputParty: ptcParty } : {}),
        goodvibesHomes: [daemon.dataDir],
        sandboxed: await daemon.hasOsContainment() && !daemon.isSandboxOff(),
        canIsolateNetwork: await daemon.hasOsContainment() && hasNetworkIsolationBackend(),
        autonomous: daemon.isUnattended(req.sessionId),
        signal: req.signal,
        cardTurn,
      });
      if (!gate.allowed) {
        return {
          action: 'deny',
          reason: gate.reason,
          decidedBy: 'rule',
          ...(gate.deniedByUser ? { deniedByUser: true, deniedWhy: gate.deniedWhy } : {}),
          ...(gate.cannotWork ? { cannotWork: true } : {}),
        };
      }
      return {
        action: 'allow',
        reason: gate.reason,
        decidedBy: 'rule',
        ...(gate.isolateNetwork === true ? { isolateNetwork: true } : gate.allowNetworkOnce ? { isolateNetwork: false } : {}),
        ...(gate.updatedInput !== undefined ? { updatedInput: gate.updatedInput } : {}),
        confirmedByUser: gate.confirmedByUser,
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

  /** The folders in Git that a chat works in and may change: these go into its checkpoints. */
  const gitFoldersOf = (
    sessionId: string,
    onFailed: (dir: string, error: unknown) => void,
    onOutside?: (dir: string) => void,
  ): readonly MultiRepoCheckpointTarget[] => {
    const wsCtx = getSessionWorkspaceContext(sessionId);
    if (!wsCtx) return [];
    const sess = daemon.sink.getSession(sessionId);
    if (!sess) return [];
    const candidates = [
      { dir: wsCtx.primaryCwd, projectId: sess.projectId },
      ...wsCtx.attachedRoots
        .filter((r) => r.readOnly !== true)
        .map((r) => ({ dir: r.worktreePath ?? r.path, projectId: r.projectId })),
    ];
    return resolveSessionGitFolders(candidates.map((c) => c.dir), onFailed, onOutside).map((folder) => {
      const projectId = candidates.find((c) => c.dir === folder.dir)?.projectId;
      return { cwd: folder.path, ...(projectId ? { projectId } : {}) };
    });
  };

  const checkpointFoldersOf: DaemonExecutionRuntime['checkpointFoldersOf'] = (sessionId) => {
    const others: FolderNotHeld[] = [];
    const inGit = gitFoldersOf(
      sessionId,
      (folder, error) => others.push({ folder, why: (error instanceof Error ? error.message : String(error)).trim() }),
      (folder) => others.push({ folder, why: existsSync(folder) ? 'it is in no Git repository' : 'it is not there' }),
    );
    return { inGit, others };
  };

  const clearUpCheckpoints: DaemonExecutionRuntime['clearUpCheckpoints'] = async (folder) => {
    const { sink, live, policy } = daemon;
    const { brokenRefs } = await pruneHiddenCheckpoints(folder, {
      requireOsContainment: () => policy.requiresOsContainment(),
      whenMade: (refNames) => (sink.isClosed() ? [] : sink.checkpointsNamed(refNames)),
      deletedChats: (ids) => (sink.isClosed() ? [] : sink.missingSessions(ids).deleted),
    });
    if (brokenRefs.length > 0 && !live.daemonStopped && !sink.isClosed()) sink.noteBrokenCheckpoints(brokenRefs);
  };

  const createTurnCheckpoints: DaemonExecutionRuntime['createTurnCheckpoints'] = async ({
    sessionId,
    turnId,
    messageId,
    signal,
  }) => {
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();
    const onFailed = (dir: string, error: unknown): void => sayWithoutCheckpoint(daemon, { sessionId, dir, error, signal });
    const gitRepos = gitFoldersOf(sessionId, onFailed);
    if (gitRepos.length === 0) return [];
    const turnNumber = daemon.sink.nextCheckpointNumber(sessionId);

    if (gitRepos.length === 1) {
      const single = gitRepos[0]!;
      const cp = await createHiddenCheckpoint({
        cwd: single.cwd,
        sessionId,
        turnNumber,
        turnId,
        messageId,
        requireOsContainment: requireOs,
        signal,
      }).catch((err: unknown) => {
        onFailed(single.cwd, err);
        return undefined;
      });
      if (!cp) return [];
      if (!daemon.live.daemonStopped && !daemon.sink.isClosed() && !signal.aborted && daemon.sink.getSession(sessionId)) {
        daemon.sink.recordCheckpoint({
          ...cp,
          repoPath: single.cwd,
          ...(single.projectId ? { projectId: single.projectId } : {}),
        });
        void clearUpCheckpoints(single.cwd).catch(() => {});
      }
      return [cp];
    }

    const group = await createMultiRepoCheckpointGroup({
      sessionId,
      turnNumber,
      turnId,
      messageId,
      repos: gitRepos,
      requireOsContainment: requireOs,
      signal,
      onFailed,
    });
    if (!daemon.live.daemonStopped && !daemon.sink.isClosed() && !signal.aborted && daemon.sink.getSession(sessionId)) {
      for (const cp of group.checkpoints) {
        daemon.sink.recordCheckpoint(cp);
        if (cp.repoPath) {
          void clearUpCheckpoints(cp.repoPath).catch(() => {});
        }
      }
    }
    return group.checkpoints;
  };

  const beingKept = new Map<string, Promise<unknown>>();
  const keepFilesOf: DaemonExecutionRuntime['keepFilesOf'] = (part) => {
    const { sessionId } = part;
    // One after the other, so that each goes on from the one before. A reply that is stopped meanwhile can be gone back in too.
    const kept = (beingKept.get(sessionId) ?? Promise.resolve())
      .then(() => createTurnCheckpoints({ ...part, signal: daemon.daemonShutdownAbort.signal }))
      // What can't be saved in Git stands in the chat already.
      .catch(() => {})
      .finally(() => { if (beingKept.get(sessionId) === kept) beingKept.delete(sessionId); });
    beingKept.set(sessionId, kept);
  };

  const restoreTurnCheckpoints: DaemonExecutionRuntime['restoreTurnCheckpoints'] = async ({
    sessionId,
    turnId,
    messageId,
  }) => {
    await beingKept.get(sessionId);
    const sess = daemon.sink.getSession(sessionId);
    if (!sess) return { workspaceRestored: false };
    await daemon.checkpointLists.look(sessionId);
    const ofTurn = daemon.sink.listAllCheckpoints(sessionId).filter(({ checkpoint }) => checkpoint.turnId === turnId && checkpoint.messageId === messageId);
    const matchingTurnCps = ofTurn.flatMap(({ checkpoint, gone }) => (gone ? [] : [checkpoint]));
    if (matchingTurnCps.length === 0) {
      return { workspaceRestored: false, gone: ofTurn.flatMap(({ checkpoint }) => checkpoint.repoPath ?? []) };
    }
    const primaryCwd = daemon.resolveSessionCwd(sessionId);
    const requireOs = (): boolean => daemon.policy.requiresOsContainment();

    const wsCtx = getSessionWorkspaceContext(sessionId);
    const folders = resolveSessionGitFolders([
      ...(primaryCwd ? [primaryCwd] : []),
      ...(wsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path),
    ]);

    // If this turn produced a multi-repo checkpoint group, perform atomic two-phase restore across ALL repos
    const target = matchingTurnCps.find((c) => Boolean(c.groupId)) ?? matchingTurnCps[0]!;
    const { checkpoints, gone } = checkpointsMadeWith(daemon.sink, target);
    const entries: Array<{ readonly cwd: string; readonly checkpoint: CheckpointRecord }> = [];
    const notOfChat: string[] = [];
    for (const checkpoint of checkpoints) {
      const folder = checkpoint.repoPath ?? primaryCwd;
      if (!folder) continue;
      const found = await resolveCheckpointFolders(folder, folders, { requireOsContainment: requireOs });
      if (found.length === 0) notOfChat.push(folder);
      entries.push(...found.map((cwd) => ({ cwd, checkpoint })));
    }
    if (entries.length === 0) return { workspaceRestored: false, notOfChat };
    const options = { keepSafetyCheckpoints: keepInSession(daemon, sessionId), requireOsContainment: requireOs };
    const restoring = entries.length > 1 || checkpoints.length > 1
      ? restoreMultiRepoCheckpointGroup({ ...options, groupId: target.groupId ?? target.id, entries })
      : restoreHiddenCheckpoint({ ...options, ...entries[0]! });
    const restored = await restoring.finally(() => daemon.registry.listChanged('git'));
    return {
      workspaceRestored: true,
      ...(entries.length > 1 ? { restoredRepos: entries.map(({ cwd }) => cwd) } : {}),
      gone,
      notHeld: foldersNotHeld(checkpointFoldersOf(sessionId), entries, gone),
      notOfChat,
      leftAlone: restored.leftAlone,
      notRemoved: restored.notRemoved,
      unreadable: restored.unreadable,
    };
  };

  const cleanupSessionResources: DaemonExecutionRuntime['cleanupSessionResources'] = async (
    sessionId,
    existingBeforeDelete,
    existingWorkspacesBeforeDelete,
    options,
  ) => {
    mcpGateway.revokeBySession(sessionId);
    secretPrompts.clearSession(sessionId);
    await pythonPtc.teardownSession(sessionId).catch(() => {});

    // Collect all daemon-managed worktrees (primary + attached multi-repo workspaces) to clean up safely
    const managedRoot = canonicalizePathSafe(join(daemon.dataDir, 'worktrees'));
    const protectedContractWorktrees = daemon.getProtectedContractWorktreePaths();
    const activeSessions = daemon.sink.isClosed() ? [] : daemon.sink.listSessions();
    const projectsById = new Map((daemon.sink.isClosed() ? [] : daemon.sink.allProjects()).map((p) => [p.id, p]));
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

    /** The repository of a worktree: that of the project, unless its chat was moved there from another one since. */
    const repositoryOf = async (worktree: string, projectRepo: string): Promise<string> => {
      const isIn = (all: readonly { readonly path: string }[]): boolean => all.some(({ path }) => canonicalizePathSafe(path) === worktree);
      if (isIn(await listWorktrees(projectRepo, { requireOsContainment: requireOs }).catch(() => []))) return projectRepo;
      const itsOwn = await listWorktrees(worktree, { requireOsContainment: requireOs }).catch(() => []);
      return (isIn(itsOwn) ? itsOwn.find(({ isMain }) => isMain)?.path : undefined) ?? projectRepo;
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
      const canonWt = canonicalizePathSafe(resolvedWtRoot);
      const projectRepo = (await resolveGitRepoRoot(repoRootCandidate, { requireOsContainment: requireOs })) ?? repoRootCandidate;
      const resolvedRepoRoot = await repositoryOf(canonWt, projectRepo);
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
    const stays = ({ worktreePath }: SessionManagedWorktreeTarget, why: string, branchName?: string): void => {
      preservedWorktrees.push({ worktreePath, ...(branchName ? { branchName } : {}), dirtyFilesCount: 0, unmergedCommitsCount: 0, reason: why, lost: [], why });
    };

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
            const effectiveBranch = safety.branchName ?? target.branchName;
            const reason = describeUnsavedWork(safety);
            const loss = await inspectWorktreeRemoval(target.repoRoot, target.worktreePath, { requireOsContainment: requireOs, branchGoesToo: true }).catch(() => undefined);
            preservedWorktrees.push({
              worktreePath: target.worktreePath,
              ...(effectiveBranch ? { branchName: effectiveBranch } : {}),
              dirtyFilesCount: safety.dirtyFilesCount,
              unmergedCommitsCount: safety.unmergedCommitsCount,
              reason,
              lost: loss?.lost ?? [reason],
            });
            continue;
          }
          const branchNow = target.branchName === undefined ? undefined
            : (await listWorktrees(target.repoRoot, { requireOsContainment: requireOs }).catch(() => []))
              .find(({ path }) => canonicalizePathSafe(path) === target.worktreePath)?.branch;
          if (branchNow !== undefined && branchNow !== target.branchName) {
            stays(target, `${branchNow === 'detached' ? 'No branch' : `The branch "${branchNow}"`} is checked out in it, and not "${target.branchName}", which was made for it.`, branchNow);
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
        });
        for (const r of cleanupRes.removed) {
          removedWorktreePaths.push(r.removedWorktreePath);
        }
        if (cleanupRes.removed.length > 0) void daemon.codeIndexes.removeGone().catch(() => {});
        if (forceDelete && cleanupRes.skipped.length > 0) {
          const detail = cleanupRes.skipped.map((s) => `${s.worktreePath}: ${s.reason}`).join('; ');
          throw new Error(`Failed to remove managed worktree(s): ${detail}`);
        }
        for (const { worktreePath, reason } of cleanupRes.skipped) {
          const target = removableTargets.find((one) => one.worktreePath === worktreePath);
          if (target && existsSync(worktreePath)) stays(target, reason.replace(/[^.!?]$/, '$&.'), target.branchName);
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
    await pythonPtc.teardownSession(sessionId, { why: 'rewound' }).catch(() => {});
  };

  const onSecretChanged: DaemonExecutionRuntime['onSecretChanged'] = (rawKey) => {
    daemon.live.channelManager?.secretChanged(rawKey.trim());
    const affectedServers = mcpServersOfValue(daemon, rawKey.trim());
    if (affectedServers.length === 0) return;

    // Immediately revoke affected `/mcp/up/:name` gateway tokens BEFORE any async work. A program that runs keeps
    // its access: it is closed below when it has nothing to do, and at work it goes on over the new connection.
    for (const serverId of affectedServers) {
      mcpGateway.bumpSecretEpoch(serverId, (sessionId) => daemon.activeDriverSessions.has(sessionId));
    }

    // Evict affected external driver sessions and reconnect affected persisted MCP clients
    void daemon.evictExternalDriverSessionsForMcpChange().catch(() => {});
    for (const serverId of affectedServers) {
      void daemon.reconnectMcpServer(serverId, 'change').catch(() => {});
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
      let happened: Happened | undefined;
      if (!resumePrompt && opts?.signalName) {
        resumePrompt = promptOfSignal(opts.signalName, opts.signalPayload);
        happened = goingOn(lineOfSignal(opts.signalName));
      } else if (!resumePrompt && opts?.resumedBy === 'timer') {
        resumePrompt = `The time to wait is over. Go on.\n\nYou waited for this: ${suspension.reason}`;
        happened = goingOn('The time to wait is over, and the agent goes on');
      }
      if (!resumePrompt) return { resumed: true, turnTriggered: false };
      // In a session that is paused the message waits in the queue.
      const explicitOwnerTurn = daemon.engine.getSessionOverrides(sess.id)?.turnInputParty?.party !== 'other';
      const sent = daemon.externalProtocols?.sendAfterWait(suspension, resumePrompt, explicitOwnerTurn, happened)
        ?? daemon.engine.sendMessage(sess.id, resumePrompt, { explicitOwnerTurn, beganByItself: daemon.worksByItself(sess.id), happened });
      return { resumed: true, turnTriggered: sent.turnId !== undefined };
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
      daemon.tools.register(createRequestUserSecretTool(secretPrompts));
    }
    if (!daemon.tools.get('python_ptc')) {
      daemon.tools.register(createPythonPtcTool(pythonPtc));
    }
  };

  const getAllSecretValues = (): readonly string[] => [
    ...secretPrompts.getActiveSecretValues(),
    ...mcpGateway.getActiveTokenValues(),
  ];

  const dispose = async (): Promise<void> => {
    monitorDisposed = true;
    for (const timer of scheduledWakeTimers.values()) {
      clearTimeout(timer);
    }
    scheduledWakeTimers.clear();
    mcpGateway.revokeAll();
    secretPrompts.dispose();
    daemon.externalProtocols?.dispose();
    await pythonPtc.teardownAll().catch(() => {});
  };

  return {
    acpRegistry,
    secretPrompts,
    pythonPtc,
    mcpGateway,
    getAllSecretValues,
    registerExecutionTools,
    syncAcpRegistryFromSink,
    getSessionWorkspaceContext,
    createTurnCheckpoints,
    checkpointFoldersOf,
    clearUpCheckpoints,
    keepFilesOf,
    keepingFiles: (sessionId) => beingKept.get(sessionId),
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
