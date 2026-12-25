import { lstatSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  defineModule,
  PermissionModeSchema,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import type { NativeAgentDriver, NativeDriverSession } from '@goodvibes/driver-native';
import { createFleetModule, type FleetCoordinator } from '@goodvibes/fleet';
import { createForgeGitHubModule, type GitHubForgeService } from '@goodvibes/forge-github';
import type { SqliteDecisionLog } from '@goodvibes/judgment';
import type { EventSink, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { ContractWorktreeProvisioner } from '@goodvibes/mod-contracts';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { RelayReachabilityController, RemoteAccessService } from '@goodvibes/mod-remote-access';
import {
  stripCalibratedBands,
  type ExposureTracker,
  type ManagedPolicy,
  type PolicyGate,
} from '@goodvibes/policy';
import { createPreviewModule, type PreviewRegistry } from '@goodvibes/preview';
import { createPtyModule, type PtyAccessContext, type PtyManager } from '@goodvibes/pty';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import { createSecretsModule, type EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  createVcsGitModule,
  createWorktree,
  DEFAULT_CHECKPOINT_ROLLBACK_TURNS,
  diffWorktree,
  execHardenedGit,
  folderInRepository,
  getGitStatus,
  isMarkedProductWorktree,
  listWorktrees,
  mergeWorktreeBranch,
  removeManagedWorktree,
  resolveCheckpointFolders,
  resolveSessionGitFolders,
  restoreMultiRepoCheckpointGroup,
  type RollbackSyncResult,
} from '@goodvibes/vcs-git';
import {
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  deleteSessionCeiling,
  getPrincipalAllowedSessionIds,
  isAdminPrincipal,
  isPrincipalAllowedProject,
  isRestrictedDevicePrincipal,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestTransportStorage,
  sanitizeGitRpcOutputForPrincipal,
  toPrincipalKey,
  withKeyedLock,
  type DaemonAuthManager,
  type SessionScopeLookup,
  type WorkspaceContainmentTools,
} from './auth-principals.ts';
import type { DaemonAuthoritySync } from './daemon-authority-sync.ts';
import { canonicalizeWorktreePath } from './daemon-boot.ts';
import { createContractAttemptSessions } from './contract-sessions.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
  OptInModuleEntry,
} from './daemon-context.ts';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import { extractManagedAllowedPlugins, isPluginAllowedByAllowlist } from './rpc-plugin-admin.ts';
import { registerExecutionRpcs } from './execution-rpcs.ts';
import { registerProviderRpcs } from './rpc-providers.ts';
import { registerSessionRpcs } from './rpc-sessions.ts';
import { registerSystemRpcs } from './rpc-system.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';
import { createProjectResolver } from './work-project.ts';

export const REMOTE_ACCESS_OPT_IN_MODULES: ReadonlySet<string> = new Set([
  'mod-remote-access',
  'mod-cloudflare',
  'mod-tailscale',
  'mod-peer-links',
]);

export function assertManagedPolicyAllowsOptInModule(
  moduleId: string,
  managedPolicy: ManagedPolicy | null,
  allowThirdPartyPlugins: boolean,
  thirdPartyOptInIds: ReadonlySet<string>,
): void {
  if (moduleId === 'mod-browser' && managedPolicy?.limits?.allowLocalBrowser === false) {
    throw new Error(
      `Managed policy (${managedPolicy.organization}) prohibits local browser automation; cannot enable "${moduleId}".`,
    );
  }
  if (REMOTE_ACCESS_OPT_IN_MODULES.has(moduleId) && managedPolicy?.limits?.allowRemoteAccess === false) {
    throw new Error(
      `Managed policy (${managedPolicy.organization}) prohibits remote access; cannot enable "${moduleId}".`,
    );
  }
  if (thirdPartyOptInIds.has(moduleId)) {
    if (!allowThirdPartyPlugins) {
      throw new Error(
        `Managed policy (${managedPolicy!.organization}) prohibits third-party plugins; cannot enable "${moduleId}".`,
      );
    }
    const allowedPlugins = extractManagedAllowedPlugins(managedPolicy);
    if (!isPluginAllowedByAllowlist(moduleId, allowedPlugins)) {
      throw new Error(
        `Managed policy (${managedPolicy!.organization}) plugins.allowed allowlist prohibits "${moduleId}".`,
      );
    }
  }
}

export function createContractWorktreeTools(deps: {
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly requireGitOsContainment: () => boolean;
}): {
  readonly getProtectedContractWorktreePaths: () => Set<string>;
  readonly contractWorktreeProvisioner: ContractWorktreeProvisioner;
} {
  const { dataDir, sink, live, requireGitOsContainment } = deps;

  const getProtectedContractWorktreePaths = (): Set<string> => {
    const out = new Set<string>();
    if (live.daemonStopped || sink.isClosed()) return out;
    try {
      const attemptsTable = sink.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_contract_attempts'",
        )
        .get();
      if (!attemptsTable) return out;
      const contractsTable = sink.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_contracts'",
        )
        .get();
      const rows = contractsTable
        ? sink.db
            .query<{ worktree_path: string }, []>(
              `SELECT a.worktree_path
               FROM mod_contract_attempts a
               LEFT JOIN mod_contracts c ON c.id = a.contract_id
               WHERE a.worktree_path IS NOT NULL
                 AND TRIM(a.worktree_path) != ''
                 AND (c.status IS NULL OR c.status NOT IN ('completed', 'cancelled'))`,
            )
            .all()
        : sink.db
            .query<{ worktree_path: string }, []>(
              `SELECT worktree_path FROM mod_contract_attempts
               WHERE worktree_path IS NOT NULL AND TRIM(worktree_path) != ''`,
            )
            .all();
      for (const r of rows) {
        const trimmed = r.worktree_path.trim();
        if (!trimmed) continue;
        out.add(resolve(trimmed));
        out.add(canonicalizeWorktreePath(trimmed));
      }
    } catch {
      // Fail-safe: table may not have worktree_path column yet or DB closing
    }
    return out;
  };

  const findProjectFolder = async (projectPath: string): Promise<string | undefined> => {
    const folder = await folderInRepository(projectPath, { requireOsContainment: requireGitOsContainment });
    return folder.replace(/\/$/, '') || undefined;
  };

  const contractWorktreeProvisioner: ContractWorktreeProvisioner = {
    findProjectFolder,
    createWorktree: async (input) => {
      const projectFolder = await findProjectFolder(input.projectPath);
      const safeContractSlug = input.contractId.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32);
      const safeAttemptSlug = input.attemptId.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32);
      const branchName = `gv/contract-${safeContractSlug}-${safeAttemptSlug}`;
      const worktreePath = join(dataDir, 'worktrees', `${safeContractSlug}-${safeAttemptSlug}`);
      const wt = await createWorktree({
        repoRoot: input.projectPath,
        branchName,
        worktreePath,
        ownership: 'contract',
        requireOsContainment: requireGitOsContainment,
      });
      // A project's folder that is not in the last commit yet is missing in the worktree.
      if (projectFolder) mkdirSync(join(wt.path, projectFolder), { recursive: true });
      return {
        worktreePath: wt.path,
        projectFolder,
        branchName: wt.branch,
        ...(wt.headSha ? { baseRef: wt.headSha } : {}),
      };
    },
    diffWorktree: async (input) => {
      const res = await diffWorktree(input.projectPath, input.worktreePath, {
        requireOsContainment: requireGitOsContainment,
      });
      return {
        diffStat: res.diffStat,
        unifiedDiff: res.unifiedDiff,
        touchedPaths: res.changedFiles,
      };
    },
    mergeWorktree: async (input) => {
      if (input.expectedHeadSha !== undefined) {
        const expectedSha = input.expectedHeadSha.trim().toLowerCase();
        if (!/^[0-9a-f]{7,64}$/.test(expectedSha)) {
          return {
            ok: false,
            conflicted: false,
            conflictFiles: [],
            error: `Invalid expectedHeadSha for branch "${input.branchName}"`,
          };
        }
        const revRes = await execHardenedGit(input.projectPath, ['rev-parse', '--verify', `${input.branchName}^{commit}`], {
          requireOsContainment: requireGitOsContainment,
        });
        const actualSha = revRes.ok ? revRes.stdout.trim().toLowerCase() : '';
        if (!actualSha || actualSha !== expectedSha) {
          return {
            ok: false,
            conflicted: false,
            conflictFiles: [],
            error: `Branch "${input.branchName}" HEAD SHA mismatch before merge (expected ${expectedSha}, got ${actualSha || 'unresolvable'})`,
          };
        }
      }
      const res = await mergeWorktreeBranch(input.projectPath, input.branchName, {
        strategy: 'merge',
        commitMessage: `Merge contract ${input.contractId} winner (${input.attemptId})`,
        requireOsContainment: requireGitOsContainment,
      });
      if (res.ok) {
        return { ok: true, mergeCommitSha: res.mergedCommit };
      }
      return {
        ok: false,
        conflicted: res.conflictFiles.length > 0,
        conflictFiles: res.conflictFiles,
        error: res.error,
      };
    },
    removeWorktree: async (input) => {
      await removeManagedWorktree(input.projectPath, input.worktreePath, {
        deleteBranch: true,
        branchName: input.branchName,
        force: input.force ?? true,
        requireOsContainment: requireGitOsContainment,
      });
    },
    verifyWorktree: async (input) => {
      try {
        const safeProjectPath = assertSafeWorkspaceDir(input.projectPath, 'projectPath');
        const safeWorktreePath = assertSafeWorkspaceDir(input.worktreePath, 'worktreePath');
        if (safeWorktreePath === safeProjectPath) {
          return { valid: false, reason: 'Worktree path cannot be the main repository root' };
        }
        let expectedCommonGitDir: string | undefined;
        try {
          const dotGit = join(safeProjectPath, '.git');
          const dotGitSt = lstatSync(dotGit);
          if (!dotGitSt.isSymbolicLink() && dotGitSt.isDirectory()) {
            expectedCommonGitDir = dotGit;
          }
        } catch {
          // Fall back to `listWorktrees(safeProjectPath)` verification below when projectPath is a subdirectory/linked worktree
        }
        if (!isMarkedProductWorktree(safeWorktreePath, expectedCommonGitDir)) {
          return { valid: false, reason: 'Worktree is missing the GoodVibes ownership marker' };
        }
        const worktrees = await listWorktrees(safeProjectPath, {
          requireOsContainment: requireGitOsContainment,
        });
        const matched = worktrees.find((wt) => {
          if (wt.isMain) return false;
          try {
            return assertSafeWorkspaceDir(wt.path, 'worktreePath') === safeWorktreePath;
          } catch {
            return false;
          }
        });
        if (!matched || !matched.markedByProduct) {
          return { valid: false, reason: 'Worktree is not a registered GoodVibes-managed worktree of the project' };
        }
        const wtStatus = await getGitStatus(safeWorktreePath, {
          requireOsContainment: requireGitOsContainment,
        });
        const clean = !wtStatus.dirty;
        const headSha = (wtStatus.headSha || matched.headSha).trim() || undefined;
        const branchMatches = Boolean(
          matched.branch
          && matched.branch !== 'detached'
          && matched.branch === input.branchName
          && (!wtStatus.branch || wtStatus.branch === input.branchName),
        );
        const shaMatches = !matched.headSha || !wtStatus.headSha || matched.headSha.trim() === wtStatus.headSha.trim();
        const valid = branchMatches && shaMatches && Boolean(headSha);
        return {
          valid,
          branch: matched.branch,
          ...(headSha ? { headSha } : {}),
          clean,
          ...(!valid
            ? {
                reason: !branchMatches
                  ? `Branch mismatch: expected "${matched.branch}", got "${input.branchName}"`
                  : !shaMatches
                    ? `Worktree HEAD SHA mismatch between list (${matched.headSha}) and status (${wtStatus.headSha})`
                    : 'Worktree has no committed HEAD SHA',
              }
            : {}),
        };
      } catch (err) {
        return {
          valid: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  return {
    getProtectedContractWorktreePaths,
    contractWorktreeProvisioner,
  };
}

export function createContainedOptInModuleFactory(
  containment: WorkspaceContainmentTools,
): (entry: OptInModuleEntry) => GoodVibesModule {
  return (entry: OptInModuleEntry): GoodVibesModule => {
    const wrapped = containment.wrapModuleWithWorkspaceContainment(entry.create(), () => true);
    let disposedOnFailedSetup = false;
    return {
      manifest: wrapped.manifest,
      setup: async (ctx) => {
        try {
          await wrapped.setup(ctx);
        } catch (err) {
          if (!disposedOnFailedSetup) {
            disposedOnFailedSetup = true;
            try {
              await wrapped.dispose?.();
            } catch {
              // Best-effort cleanup of partially initialized module handles/timers
            }
          }
          throw err;
        }
      },
      ...(wrapped.dispose
        ? {
            dispose: async () => {
              if (disposedOnFailedSetup) return;
              await wrapped.dispose!();
            },
          }
        : {}),
    };
  };
}

export function populateOptInCatalog(deps: {
  readonly daemonCtx: DaemonContext;
  readonly host: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly options: DaemonOptions;
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  readonly engine: SessionEngine;
  readonly policy: PolicyGate;
  readonly exposure: ExposureTracker;
  readonly fleet: FleetCoordinator;
  readonly github: GitHubForgeService;
  readonly pluginHost: DaemonPluginHost;
  readonly decisionLog: SqliteDecisionLog;
  readonly nativeDriver: NativeAgentDriver | undefined;
  readonly sharedCardRedactor: CardMaterialRedactor;
  readonly managedPolicy: ManagedPolicy | null;
  readonly live: DaemonLiveServices;
  readonly auth: DaemonAuthManager;
  readonly turnPipeline: DaemonTurnPipeline;
  readonly authoritySync: DaemonAuthoritySync;
  readonly channelBridge: DaemonChannelBridge;
  readonly contractWorktreeProvisioner: ContractWorktreeProvisioner;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly builtinOptInIds: Set<string>;
  readonly thirdPartyOptInIds: Set<string>;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly pausedFleetSessions: Set<string>;
  readonly pendingContextEdits: Map<string, unknown[]>;
  readonly delegatedChildSessions: Set<string>;
  readonly delegationDepth: Map<string, number>;
  readonly triggerOriginSessions: Set<string>;
  readonly skillsDeltaTrackers: Map<string, unknown>;
  readonly skillsTurnOneRendered: Set<string>;
  readonly skillsTurnOneIndex: Map<string, string>;
  readonly activeTurnPowerReasons: Map<string, string>;
  readonly activeRemotePowerIds: Map<string, string>;
  readonly activeClusterPowerIds: Map<string, string>;
  readonly activeSchedulePowerIds: Map<string, string>;
  readonly getBoundPort: () => number;
  readonly isServerBound: () => boolean;
  readonly isDaemonIdle: () => boolean;
  readonly isSurfaceLeader: (surface: string) => boolean;
  readonly secretValuesProvider: () => readonly string[];
  readonly resolvePrimaryWorkspaceRoot: () => string;
  readonly resolveEmbeddingProvider: () => import('@goodvibes/tools-core').EmbeddingProvider;
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
  readonly ensurePersistentTurnInjectionHistory: () => void;
  readonly readConfiguredRelayUrl: () => string | null;
  readonly createRelayReachabilityForService: (svc: RemoteAccessService) => RelayReachabilityController;
  readonly setRelayReachabilityController: (next: RelayReachabilityController | null) => void;
  readonly reconcileRelayReachability: () => Promise<void>;
  readonly subscribeSetting: (key: string, cb: (newValue: unknown) => void) => () => void;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly clearTriggerSlots: () => void;
}): void {
  const {
    daemonCtx,
    host,
    dataDir,
    dbPath,
    options,
    sink,
    secrets,
    engine,
    policy,
    exposure,
    fleet,
    github,
    pluginHost,
    decisionLog,
    nativeDriver,
    sharedCardRedactor,
    managedPolicy,
    live,
    auth,
    turnPipeline,
    authoritySync,
    channelBridge,
    contractWorktreeProvisioner,
    optInMap,
    builtinOptInIds,
    thirdPartyOptInIds,
    activeDriverSessions,
    sessionMutationLocks,
    pausedFleetSessions,
    pendingContextEdits,
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    skillsDeltaTrackers,
    skillsTurnOneRendered,
    skillsTurnOneIndex,
    activeTurnPowerReasons,
    activeRemotePowerIds,
    activeClusterPowerIds,
    activeSchedulePowerIds,
    getBoundPort,
    isServerBound,
    isDaemonIdle,
    isSurfaceLeader,
    secretValuesProvider,
    resolvePrimaryWorkspaceRoot,
    resolveEmbeddingProvider,
    refreshJudgmentAndCalibration,
    refreshEmbeddingProvidersAsync,
    ensurePersistentTurnInjectionHistory,
    readConfiguredRelayUrl,
    createRelayReachabilityForService,
    setRelayReachabilityController,
    reconcileRelayReachability,
    subscribeSetting,
    releaseDelegatedChild,
    deleteSessionProvenance,
    clearTriggerSlots,
  } = deps;

  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    dataDir,
    exposure,
    requireOsContainment: () => policy.requiresOsContainment(),
    isNonOwnerSession: (sid) => engine.getSessionOverrides(sid)?.turnInputParty?.party === 'other',
    hasAnyNonOwnerSession: () => sink.listSessions().some((s) => engine.getSessionOverrides(s.id)?.turnInputParty?.party === 'other'),
    isKnownSession: (sid) => {
      const s = sink.getSession(sid);
      return Boolean(s && s.status !== 'closed');
    },
    resolveCallerSessionId: () => requestPrincipalStorage.getStore()?.sessionId,
    getSessionProjectId: (sid) => sink.getSession(sid)?.projectId,
    githubForge: github,
    taintLedger: policy.taintLedger,
    judgmentPort: () => live.currentJudgmentPort,
    secretResolver: (k) => secrets.resolveRef(k),
    secretResolverAsync: (k) => secrets.resolveRefAsync(k),
    screenUntrustedContent: channelBridge.screenUntrustedContent,
    secretPort: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v, 'daemon-needed'); },
      delete: (k) => secrets.delete(k),
      has: (k) => secrets.has(k),
    },
    secretsStore: secrets,
    onOnePasswordReady: () => {
      void refreshJudgmentAndCalibration().then(() => refreshEmbeddingProvidersAsync()).catch(() => {});
    },
    onTriggerBusEvent: channelBridge.handleTriggerBusEvent,
    onClusterStateMutated: (method) => {
      authoritySync.applyClusterStateToLocal();
      // NEVER push local neverRun rules on `cluster.group.join` (when `!synced`): doing so would
      // queue a held edit with `[]` that replays post-sync and wipes all owner neverRun rules cluster-wide!
      // Only seed local neverRun rules when creating a brand-new cluster group.
      if (method === 'cluster.group.create') {
        if (policy.listNeverRunPatterns().length > 0) {
          authoritySync.syncClusterNeverRunRules();
        }
        authoritySync.syncClusterDevices();
      } else if (method === 'cluster.group.join') {
        authoritySync.syncClusterDevices();
      }
    },
    getHostCeiling: () => {
      const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      return policy.clampPermissionMode(parsed.success ? parsed.data : 'ask');
    },
    getExtraSecrets: () => secretValuesProvider(),
    sharedCardRedactor,
    optInRuntimes: live.optInRuntimes,
    onBrowserReady: (ctrl) => { live.activeBrowserHandle = ctrl; },
    onPaymentsReady: (handle) => { live.activePaymentsHandle = handle; },
    onScheduleDue: channelBridge.handleScheduleDue,
    getTimeZone: () => live.ownerProfileStore?.get()?.timezone,
    onWatcherChanges: channelBridge.handleWatcherChanges,
    launchContractAttempt: async (req) => {
      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const spawned = await turnPipeline.spawnDelegatedSession({
        ...req,
        ...(req.worktree !== undefined ? { worktree: req.worktree } : {}),
      });
      return { sessionId: spawned.sessionId };
    },
    cancelContractSession: async (sessionId) => {
      if (live.daemonStopped || sink.isClosed()) return;
      const trimmed = sessionId.trim();
      if (!trimmed) return;
      await withKeyedLock(sessionMutationLocks, trimmed, async () => {
        if (live.daemonStopped || sink.isClosed()) return;
        pausedFleetSessions.delete(trimmed);
        try {
          engine.cancelTurn(trimmed);
        } catch {
          // Session may already be idle or deleted
        }
        const ds = activeDriverSessions.get(trimmed);
        if (ds) {
          activeDriverSessions.delete(trimmed);
          await ds.session.interrupt().catch(() => {});
          await ds.session.stop().catch(() => {});
        }
        await nativeDriver?.evictSession(trimmed).catch(() => {});
        releaseDelegatedChild(trimmed);
        try {
          fleet.finishNode(`sub_${trimmed}`, 'error', { allowOverwritePaused: true });
        } catch {
          // Best-effort fleet update
        }
        if (!sink.isClosed() && sink.getSession(trimmed)) {
          try {
            engine.deleteSession(trimmed);
          } catch {
            // Best-effort cleanup of orphaned contract session
          }
        }
        deleteSessionCeiling(sink, trimmed);
        delegatedChildSessions.delete(trimmed);
        delegationDepth.delete(trimmed);
        triggerOriginSessions.delete(trimmed);
        deleteSessionProvenance(trimmed);
        pendingContextEdits.delete(trimmed);
      });
    },
    contractAttemptSessions: createContractAttemptSessions({
      sink,
      engine,
      fleet,
      daemonCtx,
      activeDriverSessions,
      isStopped: () => live.daemonStopped || sink.isClosed(),
    }),
    contractWorktreeProvisioner,
    resolveProjectPath: (projectId) => {
      const caller = requestPrincipalStorage.getStore();
      if (!isPrincipalAllowedProject(caller, projectId)) return undefined;
      return sink.listProjects().find((p) => p.id === projectId)?.path;
    },
    listProjects: () => sink.listProjects(),
    resolveProject: createProjectResolver({
      listProjects: () => sink.listProjects(),
      listSessions: () => sink.listSessions(),
      getSession: (sessionId) => sink.getSession(sessionId),
      resolveTargetProject: daemonCtx.resolveTargetProject,
    }),
    defaultTriggerCwd: resolvePrimaryWorkspaceRoot,
    hasDecisionId: (id) => Boolean(decisionLog.get(id)),
    onContractsReady: (eng) => { live.contractsEngine = eng; },
    workflowStepRunner: (step, priorOutputs, signal, context) =>
      turnPipeline.runWorkflowStepInDaemon(
        step,
        priorOutputs,
        signal,
        context,
        step.timeoutMs ?? context?.timeoutMs,
      ),
    workflowToolRunner: turnPipeline.runWorkflowToolInDaemon,
    workflowRemoteStepExecutor: daemonCtx.clusterBridges?.createWorkflowRemoteStepExecutor(),
    onWorkflowsReady: (eng) => {
      live.workflowsEngine = eng;
      daemonCtx.clusterBridges?.onWorkflowsReady(eng);
    },
    whenToolsReady: (toolNames) => daemonCtx.whenToolsReady(toolNames),
    resolveWorkflowParentRunId: (sessionId) => {
      if (live.daemonStopped || sink.isClosed()) return undefined;
      const trimmed = sessionId.trim();
      if (!trimmed) return undefined;
      try {
        const row = sink.db.query<{ run_id: string }, [string]>(
          'SELECT run_id FROM daemon_workflow_run_sessions WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
        ).get(trimmed);
        return row?.run_id?.trim() || undefined;
      } catch {
        return undefined;
      }
    },
    autoResumeInterruptedWorkflows: true,
    getEmbeddingProvider: resolveEmbeddingProvider,
    getProjectRoot: () => {
      const caller = requestPrincipalStorage.getStore();
      const projects = sink.listProjects().filter((p) => isPrincipalAllowedProject(caller, p.id));
      return projects.length === 1 ? projects[0]!.path : undefined;
    },
    getProjectRoots: () => {
      const caller = requestPrincipalStorage.getStore();
      const projects = sink.listProjects().filter((p) => isPrincipalAllowedProject(caller, p.id));
      return [...new Set(projects.map((p) => resolve(p.path)))].sort((a, b) => a.localeCompare(b));
    },
    onSkillsReady: (reg) => {
      live.skillsRegistry = reg;
      if (!reg) {
        skillsDeltaTrackers.clear();
        skillsTurnOneRendered.clear();
        skillsTurnOneIndex.clear();
      } else {
        reg.setWorkspaceTrustChecker((rootPath) => sink.isWorkspaceTrusted(rootPath));
        pluginHost.syncActivatedSkillBundles();
      }
    },
    onCloudflareReady: (svc) => {
      live.cloudflareService = svc;
      auth.invalidateAuthCache();
      if (
        svc
        && managedPolicy?.limits?.allowRemoteAccess !== false
        && sink.getSetting<boolean>('cloudflare.autoStart', false) === true
      ) {
        void svc.manager.startConnector().catch(() => {});
      }
    },
    onChannelsReady: (mgr) => { live.channelManager = mgr; },
    onWatchersReady: (reg) => { live.watchersRegistry = reg; },
    onHooksReady: (eng) => { live.hooksEngine = eng; },
    onMemoryReady: (h) => {
      live.memoryHandle = h;
      daemonCtx.clusterBridges?.onMemoryReady(h);
      if (h) ensurePersistentTurnInjectionHistory();
    },
    onKnowledgeReady: (st) => {
      live.knowledgeStore = st;
      if (st) ensurePersistentTurnInjectionHistory();
    },
    isIdle: isDaemonIdle,
    onObserveReady: (svc) => { live.observeService = svc; },
    onRemoteAccessReady: (svc) => {
      live.remoteAccessService = svc;
      if (live.relayReachabilityController) {
        try { live.relayReachabilityController.dispose(); } catch { /* ignore */ }
        setRelayReachabilityController(null);
      }
      if (!svc) {
        auth.revokeBrowserSessions(undefined, 'device');
        auth.disconnectWsDevice(undefined, 'device');
        auth.disconnectSseDevice(undefined, 'device');
        auth.severRevokedRelayPipes('module-disabled');
      } else {
        setRelayReachabilityController(createRelayReachabilityForService(svc));
        authoritySync.applyClusterStateToLocal();
        authoritySync.syncClusterDevices();
        if (isServerBound()) {
          void reconcileRelayReachability();
        }
      }
    },
    defaultRelayUrl: () => {
      const configured = readConfiguredRelayUrl();
      return configured || undefined;
    },
    isRelayedCaller: () => requestRelayedStorage.getStore() === true,
    getRelayReachabilitySnapshot: () => live.relayReachabilityController?.snapshot() ?? null,
    onRelayCodeRevoked: () => {
      auth.severRevokedRelayPipes('relay-code-revoked');
    },
    onRelayIdentityRotated: () => {
      auth.invalidateAuthCache();
      if (live.relayReachabilityController) {
        live.relayReachabilityController.stop();
        void reconcileRelayReachability();
      }
    },
    resolveWebAuthnPolicy: () => {
      const boundPort = getBoundPort();
      const validatedOrigin = requestOriginStorage.getStore() ?? null;
      const exp = auth.resolveStepUpWebAuthnExpectations(boundPort, validatedOrigin);
      return { rpId: exp.expectedRpId, expectedOrigins: exp.expectedOrigins };
    },
    isStepUpRequired: () => sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true,
    onClusterReady: (svc: ClusterService | null) => {
      authoritySync.detachClusterTransportBridge();
      live.clusterService = svc;
      daemonCtx.clusterBridges?.onClusterReady(svc);
      if (svc) {
        authoritySync.attachClusterTransportBridge(svc);
        authoritySync.applyClusterStateToLocal();
        // NEVER push local neverRun rules on boot (`onClusterReady`): node may not be synced yet,
        // and pushing stale/empty local rules would overwrite cluster owner rules after sync completes.
        authoritySync.syncClusterDevices();
      }
      if (live.powerManager) {
        if (svc) {
          const activeJobs = svc.coordinator.listNodes().filter((n) => n.online).length;
          void live.powerManager.setWorkSignal({
            signal: 'activeClusterWork',
            action: 'set',
            count: activeClusterPowerIds.size + (activeJobs > 1 ? 1 : 0),
          }).catch(() => {});
        } else {
          activeClusterPowerIds.clear();
          void live.powerManager.setWorkSignal({
            signal: 'activeClusterWork',
            action: 'set',
            count: 0,
          }).catch(() => {});
        }
      }
    },
    getClusterRoutes: () => {
      const boundPort = getBoundPort();
      const connectableHost = host === '0.0.0.0'
        ? '127.0.0.1'
        : host === '::' || host === '[::]'
          ? '[::1]'
          : host.includes(':') && !host.startsWith('[')
            ? `[${host}]`
            : host;
      const localUrl = `http://${connectableHost}:${boundPort}`;
      const localWsUrl = `ws://${connectableHost}:${boundPort}/ws`;
      const clusterStatus = live.clusterService?.group.getStatus() ?? null;
      const powerStatus = live.powerManager ? live.powerManager.status() : null;
      const routes: Array<{
        readonly id: string;
        readonly label: string;
        readonly url: string;
        readonly wsUrl?: string | undefined;
        readonly kind: 'local' | 'cluster-node' | 'peer-link';
        readonly online: boolean;
        readonly draining: boolean;
        readonly capabilities: readonly string[];
      }> = [{
        id: live.clusterService?.group.nodeId ?? 'local',
        label: 'Local Daemon',
        url: localUrl,
        wsUrl: localWsUrl,
        kind: 'local',
        online: true,
        draining: false,
        capabilities: ['daemon', 'rpc', 'ws'],
      }];
      const seenUrls = new Set<string>([localUrl]);
      if (live.clusterService) {
        for (const node of live.clusterService.coordinator.listNodes()) {
          if (seenUrls.has(node.endpoint)) continue;
          seenUrls.add(node.endpoint);
          routes.push({
            id: node.id,
            label: node.label,
            url: node.endpoint,
            kind: 'cluster-node',
            online: node.online,
            draining: node.draining,
            capabilities: node.capabilities,
          });
        }
      }
      if (live.peerLinksStore) {
        for (const link of live.peerLinksStore.listLinks(500, { includeRevoked: false })) {
          if (!link.enabled || link.revokedAt !== undefined) continue;
          if (seenUrls.has(link.url)) continue;
          seenUrls.add(link.url);
          routes.push({
            id: link.id,
            label: link.label,
            url: link.url,
            kind: 'peer-link',
            online: true,
            draining: false,
            capabilities: ['peer-link'],
          });
        }
      }
      return {
        nodeId: live.clusterService?.group.nodeId ?? 'local',
        routes,
        members: live.clusterService?.group.listMembers() ?? [],
        elections: clusterStatus?.elections ?? [],
        roles: clusterStatus?.roles ?? null,
        power: powerStatus,
      };
    },
    onPeerLinksReady: (st) => {
      live.peerLinksStore = st;
      if (!st) {
        auth.revokeBrowserSessions(undefined, 'peer');
        auth.disconnectWsDevice(undefined, 'peer');
        auth.disconnectSseDevice(undefined, 'peer');
      }
    },
    onDevicePaired: () => {
      authoritySync.syncClusterDevices();
    },
    onDeviceRevoked: (deviceId, authKind) => {
      auth.revokeBrowserSessions(deviceId, authKind);
      auth.disconnectWsDevice(deviceId, authKind);
      auth.disconnectSseDevice(deviceId, authKind);
      if (authKind !== 'peer') {
        auth.severRevokedRelayPipes('device-revoked');
        authoritySync.syncClusterDevices(deviceId);
      }
    },
    getCallerPrincipal: () => {
      const p = requestPrincipalStorage.getStore();
      if (!p) return undefined;
      const authSource = p.authSource === 'continuation' ? ('continuation' as const) : ('token' as const);
      if (p.kind === 'owner') {
        return {
          kind: 'owner',
          authSource,
          ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
        };
      }
      if (p.kind === 'device') {
        return {
          kind: 'device',
          deviceId: p.deviceId,
          scopes: p.scopes,
          authSource,
          ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
        };
      }
      // Map guest & OIDC/SSO user principals to a non-owner device descriptor with isolated key
      // so passkeys (`stepup.credentials.*`) and module guards NEVER share `'owner'` identity!
      return {
        kind: 'device',
        deviceId: toPrincipalKey(p),
        scopes: p.kind === 'user' && p.role === 'admin' && p.workspaceIds === undefined ? ['admin'] : ['session:read'],
        authSource,
        ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
      };
    },
    onTriggersReady: (eng) => {
      clearTriggerSlots();
      live.triggersEngine = eng;
    },
    onCiWatchReady: (svc) => { live.ciWatchService = svc; },
    decisionLog: () => decisionLog,
    onOwnerProfileReady: (st) => { live.ownerProfileStore = st; },
    readSetting: (key) => sink.getSetting<unknown>(key, undefined),
    writeSetting: (key, value) => { sink.setSetting(key, value); },
    subscribeSetting,
    onPowerReady: (mgr) => {
      live.powerManager = mgr;
      daemonCtx.clusterBridges?.onPowerReady(mgr);
      if (mgr) {
        for (const [turnId, reason] of activeTurnPowerReasons) {
          void mgr.setWorkSignal({
            signal: 'activeTurns',
            action: 'increment',
            id: turnId,
            reason,
          }).catch(() => {});
        }
        for (const [remoteId, reason] of activeRemotePowerIds) {
          void mgr.setWorkSignal({
            signal: 'activeRemoteSessions',
            action: 'increment',
            id: remoteId,
            reason,
          }).catch(() => {});
        }
        for (const [clusterId, reason] of activeClusterPowerIds) {
          void mgr.setWorkSignal({
            signal: 'activeClusterWork',
            action: 'increment',
            id: clusterId,
            reason,
          }).catch(() => {});
        }
        for (const [schedId, reason] of activeSchedulePowerIds) {
          void mgr.setWorkSignal({
            signal: 'activeSchedules',
            action: 'increment',
            id: schedId,
            reason,
          }).catch(() => {});
        }
      }
    },
    onPowerBeforeSleep: () => {
      if (live.daemonStopped || sink.isClosed()) return;
      daemonCtx.clusterBridges?.syncLocalPowerState('sleeping');
      try {
        sink.flushStreamingDeltas();
      } catch {
        // best-effort delta flush before OS sleep
      }
      try {
        if (dbPath !== ':memory:') {
          sink.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        }
      } catch {
        // best-effort SQLite WAL checkpoint before OS sleep
      }
    },
    onPowerWake: (ev) => {
      if (live.daemonStopped || sink.isClosed()) return;
      daemonCtx.clusterBridges?.syncLocalPowerState('awake');
      if (live.clusterService) {
        try {
          live.clusterService.group.onWakeFromSuspend(ev.jumpMs ?? 0);
        } catch {
          // ignore cluster wake notification error
        }
      }
      if (live.relayReachabilityController) {
        void live.relayReachabilityController.onPowerWake().catch(() => {});
      }
    },
    ...(options.powerManagerOptions ? { powerManagerOptions: options.powerManagerOptions } : {}),
    onCiFailure: channelBridge.handleCiFailure,
    onPromptTrigger: channelBridge.handlePromptTrigger,
    onConsolidationReceipt: (receipt, formatted) => {
      if (live.daemonStopped || sink.isClosed()) return;
      channelBridge.dispatchScopedPush({
        title: 'Memory consolidation completed',
        body: (formatted || `Merged ${receipt.merged}, archived ${receipt.archived}, proposed ${receipt.proposalsCreated}`).slice(0, 180),
        requiredAnyScopes: ['admin'],
      });
    },
    onEmailTriageNotice: (notice) => {
      if (live.daemonStopped || sink.isClosed()) return;
      if (!isSurfaceLeader('email')) return;
      channelBridge.dispatchScopedPush({
        title: `Expected email arrived: ${notice.subject.slice(0, 100)}`,
        body: `From ${notice.fromAddr} (${notice.matchedExpectationIds.length} expectation${notice.matchedExpectationIds.length === 1 ? '' : 's'} matched)`.slice(0, 180),
        data: {
          kind: 'email-triage',
          emailId: notice.emailId,
          accountId: notice.accountId,
        },
        requiredAnyScopes: ['admin'],
      });
    },
    onOccasionDue: (due) => {
      if (live.daemonStopped || sink.isClosed() || due.length === 0) return;
      const first = due[0]!;
      const title = due.length === 1
        ? `Upcoming occasion: ${first.title}`
        : `${due.length} upcoming occasions (${first.title} + ${due.length - 1} more)`;
      const body = due
        .slice(0, 3)
        .map((o) => `${o.title} (${o.month}/${o.day}, ${o.daysUntil === 0 ? 'today' : `in ${o.daysUntil}d`}, ${o.cadenceStage})`)
        .join('; ')
        .slice(0, 180);
      channelBridge.dispatchScopedPush({
        title: title.slice(0, 120),
        body,
        data: {
          kind: 'occasion-due',
          occasionIds: due.map((o) => o.id),
        },
        requiredAnyScopes: ['admin'],
      });
    },
    resolveEntryTransport: () => {
      const currentTransport = requestTransportStorage.getStore();
      if (currentTransport) {
        if (requestRelayedStorage.getStore() === true && (currentTransport === 'local-cli' || currentTransport === 'local-webui')) {
          return 'remote-unpaired';
        }
        return currentTransport;
      }
      const principal = requestPrincipalStorage.getStore();
      if (principal?.kind === 'device') return 'paired-channel';
      return 'remote-unpaired';
    },
    onHomeAssistantTurn: channelBridge.handleHomeAssistantTurn,
    onVolumeAlert: (alert) => {
      if (live.daemonStopped || sink.isClosed()) return;
      if (alert.kind === 'budget-exceeded') {
        const detail = alert.breaches
          .map((b) => `${b.budget} (${b.kind}) ${b.actual}/${b.maximum}`)
          .join('; ');
        channelBridge.dispatchScopedPush({
          title: `Judgment volume budget exceeded (${alert.breaches.length})`,
          body: (detail || 'Judgment volume budget exceeded').slice(0, 180),
          requiredAnyScopes: ['admin'],
        });
      } else if (alert.kind === 'incomplete-window') {
        channelBridge.dispatchScopedPush({
          title: 'Judgment volume window truncated',
          body: `Decision log query hit limit (${alert.limit}); volume counts may be incomplete.`,
          requiredAnyScopes: ['admin'],
        });
      } else if (alert.kind === 'unavailable') {
        channelBridge.dispatchScopedPush({
          title: 'Judgment volume monitor unavailable',
          body: alert.reason.slice(0, 180),
          requiredAnyScopes: ['admin'],
        });
      } else {
        channelBridge.dispatchScopedPush({
          title: 'Judgment volume monitor recovered',
          body: 'Judgment call volume returned within configured budgets.',
          requiredAnyScopes: ['admin'],
        });
      }
    },
    onChannelInbound: (msg) => channelBridge.handleChannelInbound(msg, { allowAdminImplicitBind: true }),
    isNeverRun: (cmd, wsRoot) => policy.checkNeverRun(cmd, wsRoot),
    runsWithoutAsking: (sessionId) => policy.runsLikeMax(engine.permissionModeOf(sessionId))
      && !(sessionId && engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other'),
  })) {
    builtinOptInIds.add(entry.manifest.id);
    optInMap.set(entry.manifest.id, entry);
  }
  for (const entry of options.optInCatalog ?? []) {
    if (!builtinOptInIds.has(entry.manifest.id)) {
      thirdPartyOptInIds.add(entry.manifest.id);
    }
    optInMap.set(entry.manifest.id, entry);
  }
}

export async function registerCoreAndBuiltinModules(deps: {
  readonly daemonCtx: DaemonContext;
  readonly registry: ModuleRegistry;
  readonly secrets: EncryptedSecretsStore;
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  readonly live: DaemonLiveServices;
  readonly containment: WorkspaceContainmentTools;
  readonly nativeDriver: NativeAgentDriver | undefined;
  readonly github: GitHubForgeService;
  readonly pty: PtyManager;
  readonly preview: PreviewRegistry;
  readonly fleet: FleetCoordinator;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly pendingContextEdits: Map<string, unknown[]>;
  readonly sessionScopeLookup: SessionScopeLookup;
  readonly getLatestCalibrationEndpoint: () => string | undefined;
  readonly buildJevEvaluator: DaemonContext['buildJevEvaluator'];
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly refreshEmbeddingProviders: () => void;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
  readonly requireGitOsContainment: () => boolean;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly resolvePtyCallerContext: () => PtyAccessContext | undefined;
  readonly secretValuesProvider: () => readonly string[];
  readonly syncObservedFleetProcesses: () => Promise<void>;
}): Promise<void> {
  const {
    daemonCtx,
    registry,
    secrets,
    sink,
    policy,
    live,
    containment,
    nativeDriver,
    github,
    pty,
    preview,
    fleet,
    activeDriverSessions,
    sessionMutationLocks,
    pendingContextEdits,
    sessionScopeLookup,
    getLatestCalibrationEndpoint,
    buildJevEvaluator,
    refreshJudgmentAndCalibration,
    refreshEmbeddingProviders,
    refreshEmbeddingProvidersAsync,
    requireGitOsContainment,
    resolveSessionCwd,
    resolvePtyCallerContext,
    secretValuesProvider,
    syncObservedFleetProcesses,
  } = deps;

  // Core kernel RPC module composed from cohesive domain submodules
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'GoodVibes Kernel Core',
      version: '4.3.0',
      kind: 'core',
      description: 'Projects, sessions, turns, queues, approvals, drivers, settings, and module control',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      const monitoredCtx = daemonCtx.rpcBudgetMonitor.wrapModuleContext(ctx);
      registerSessionRpcs(monitoredCtx, daemonCtx);
      registerProviderRpcs(monitoredCtx, daemonCtx);
      registerSystemRpcs(monitoredCtx, daemonCtx);
      daemonCtx.handoffV2?.registerRpcs(monitoredCtx);
      daemonCtx.shareAndRooms?.registerRpcs(monitoredCtx);
      daemonCtx.oidcAuth?.registerRpcs(monitoredCtx);
      registerExecutionRpcs(monitoredCtx, daemonCtx);
      daemonCtx.execution?.startSuspensionWakeupMonitor();
    },
  });

  await registry.register(coreModule);
  await registry.register(createSecretsModule(secrets, {
    onChange: (changedKey) => {
      daemonCtx.execution?.onSecretChanged(changedKey);
      const syncEval = buildJevEvaluator();
      policy.setJevEvaluator(syncEval);
      const rawTaintPort = live.currentJudgmentPort ? stripCalibratedBands(live.currentJudgmentPort) : undefined;
      policy.setTaintPort(rawTaintPort, { endpoint: getLatestCalibrationEndpoint() });
      nativeDriver?.providerHealth.clearAll();
      refreshEmbeddingProviders();
      void secrets.warmExternalRefsAsync(undefined, process.env, { bypassCache: true })
        .then(async () => {
          await refreshJudgmentAndCalibration();
          await refreshEmbeddingProvidersAsync();
        })
        .catch(() => {});
    },
  }));
  const rawVcsGitModule = createVcsGitModule({
    requireOsContainment: requireGitOsContainment,
    rollbackDriverForSession: async (sessionId, turns) => {
      const ds = activeDriverSessions.get(sessionId);
      if (!ds?.session.rollback) return false;
      return ds.session.rollback(turns);
    },
  });
  await registry.register(
    containment.wrapModuleWithWorkspaceContainment(
      {
        manifest: rawVcsGitModule.manifest,
        ...(rawVcsGitModule.dispose ? { dispose: () => rawVcsGitModule.dispose!() } : {}),
        setup: (ctx) =>
          rawVcsGitModule.setup({
            ...ctx,
            registerRpc: (reg) => {
              const sanitizeGitResult = <T>(res: T): T =>
                sanitizeGitRpcOutputForPrincipal(
                  reg.method,
                  res,
                  requestPrincipalStorage.getStore(),
                  buildDefaultExportRedactionContext({
                    secretValues: secretValuesProvider(),
                    profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
                  }),
                );
              if (reg.method !== 'git.checkpoint.restore') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input) => sanitizeGitResult(await reg.handler(input)),
                });
                return;
              }
              ctx.registerRpc({
                ...reg,
                riskClass: 'admin',
                handler: async (input) => {
                  const caller = requestPrincipalStorage.getStore();
                  if (caller && !isAdminPrincipal(caller)) {
                    throw new Error(`Forbidden: principal "${toPrincipalKey(caller)}" requires admin scope for git.checkpoint.restore`);
                  }
                  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
                  const cp = rec?.['checkpoint'] && typeof rec['checkpoint'] === 'object'
                    ? (rec['checkpoint'] as Record<string, unknown>)
                    : undefined;
                  const sessionId = typeof cp?.['sessionId'] === 'string' ? cp['sessionId'].trim() : '';
                  const checkpointId = typeof cp?.['id'] === 'string' ? cp['id'].trim() : '';
                  const commitSha = typeof cp?.['commitSha'] === 'string' ? cp['commitSha'].trim().toLowerCase() : '';
                  const rawCwd = typeof rec?.['cwd'] === 'string' ? rec['cwd'].trim() : '';
                  if (!sessionId || !checkpointId || !commitSha) {
                    throw new Error('git.checkpoint.restore requires valid checkpoint sessionId, id, and commitSha');
                  }
                  return withKeyedLock(sessionMutationLocks, sessionId, async () => {
                    const sess = sink.getSession(sessionId);
                    if (!sess) {
                      throw new Error(`Session not found: ${sessionId}`);
                    }
                    if (sess.status !== 'idle' || sess.activeTurnId) {
                      throw new Error(`Cannot restore checkpoint while session "${sessionId}" is ${sess.status}`);
                    }
                    const expectedCwd = resolveSessionCwd(sessionId);
                    const gitOptions = { requireOsContainment: (): boolean => policy.requiresOsContainment() };
                    const sessionWsCtx = daemonCtx.execution?.getSessionWorkspaceContext(sessionId);
                    const sessionFolders = await resolveSessionGitFolders(
                      [
                        ...(expectedCwd ? [expectedCwd] : []),
                        ...(sessionWsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path),
                      ],
                      gitOptions,
                    );
                    const requestedDirs = rawCwd ? await resolveCheckpointFolders(rawCwd, sessionFolders, gitOptions) : [];
                    if (requestedDirs.length === 0) {
                      throw new Error(`Forbidden: git.checkpoint.restore cwd must match session "${sessionId}" workspace or an attached writable repository`);
                    }
                    const trackedCp = sink.listCheckpoints(sessionId).find(
                      (c) => c.id === checkpointId && c.sessionId === sessionId && c.commitSha.toLowerCase() === commitSha,
                    );
                    if (!trackedCp) {
                      throw new Error(`Checkpoint "${checkpointId}" is not a verified checkpoint for session "${sessionId}"`);
                    }
                    const checkpointDirs = trackedCp.repoPath
                      ? await resolveCheckpointFolders(trackedCp.repoPath, sessionFolders, gitOptions)
                      : requestedDirs;
                    if (checkpointDirs.length === 0) {
                      throw new Error(`Forbidden: checkpoint "${checkpointId}" repository is not a writable workspace of session "${sessionId}"`);
                    }
                    const restoreDirs = checkpointDirs.filter((dir) => requestedDirs.some(
                      (asked) => asked === dir || asked.startsWith(`${dir}/`) || dir.startsWith(`${asked}/`),
                    ));
                    if (restoreDirs.length === 0) {
                      throw new Error(`Forbidden: git.checkpoint.restore cwd does not match checkpoint "${checkpointId}" repository`);
                    }
                    const forceFsOnly = rec?.['forceFilesystemOnly'] === true;
                    const explicitRollbackTurns =
                      typeof rec?.['rollbackTurns'] === 'number'
                      && Number.isInteger(rec['rollbackTurns'])
                      && rec['rollbackTurns'] > 0
                        ? rec['rollbackTurns']
                        : undefined;
                    const priorMsgs = sink.listMessages(sessionId);
                    let effectiveRollbackTurns = explicitRollbackTurns ?? DEFAULT_CHECKPOINT_ROLLBACK_TURNS;
                    let rewindAnchorMessageId: string | null | undefined;
                    if (!forceFsOnly && priorMsgs.length > 0) {
                      if (explicitRollbackTurns === undefined && trackedCp.turnId) {
                        const firstTurnMsgIdx = priorMsgs.findIndex((m) => m.turnId === trackedCp.turnId);
                        if (firstTurnMsgIdx >= 0) {
                          rewindAnchorMessageId = firstTurnMsgIdx === 0 ? null : (priorMsgs[firstTurnMsgIdx - 1]?.id ?? null);
                          let rewoundUserTurns = 0;
                          for (let i = firstTurnMsgIdx; i < priorMsgs.length; i += 1) {
                            if (priorMsgs[i]?.role === 'user') rewoundUserTurns += 1;
                          }
                          effectiveRollbackTurns = Math.max(
                            DEFAULT_CHECKPOINT_ROLLBACK_TURNS,
                            Math.min(100, rewoundUserTurns),
                          );
                        }
                      }
                      if (rewindAnchorMessageId === undefined) {
                        const userIndices: number[] = [];
                        for (let i = 0; i < priorMsgs.length; i += 1) {
                          if (priorMsgs[i]?.role === 'user') userIndices.push(i);
                        }
                        if (userIndices.length > 0) {
                          const cutUserIdx = userIndices[Math.max(0, userIndices.length - effectiveRollbackTurns)] ?? 0;
                          rewindAnchorMessageId = cutUserIdx === 0 ? null : (priorMsgs[cutUserIdx - 1]?.id ?? null);
                        }
                      }
                    }
                    // When no live driver session (or rollback-capable driver) is attached—such as after a
                    // daemon restart or rewind—complete file + stored-timeline restore cleanly instead of failing.
                    const dsBeforeRestore = activeDriverSessions.get(sessionId);
                    const hasLiveDriverRollback = Boolean(dsBeforeRestore?.session.rollback);
                    const forwardedInput = rec
                      ? {
                          ...rec,
                          cwd: restoreDirs[0]!,
                          ...(forceFsOnly || !hasLiveDriverRollback ? { forceFilesystemOnly: true } : {}),
                          ...(!forceFsOnly ? { rollbackTurns: effectiveRollbackTurns } : {}),
                        }
                      : input;
                    // A checkpoint of 4.3.0 can cover several folders of the session: they are put back together or not at all.
                    const restoreTogether = async (): Promise<RollbackSyncResult> => {
                      const group = await restoreMultiRepoCheckpointGroup({
                        ...gitOptions,
                        groupId: trackedCp.groupId ?? trackedCp.id,
                        entries: restoreDirs.map((cwd) => ({ cwd, checkpoint: trackedCp })),
                        ...(forceFsOnly || !hasLiveDriverRollback
                          ? { forceFilesystemOnly: true }
                          : { rollbackDriver: async () => (await dsBeforeRestore?.session.rollback?.(effectiveRollbackTurns)) ?? false }),
                      });
                      for (const checkpoint of group.safetyCheckpoints) {
                        ctx.publishEvent({ type: 'checkpoint.created', checkpoint }, sessionId);
                      }
                      const safetyCheckpoint = group.safetyCheckpoints[0];
                      return {
                        checkpointId,
                        restoredCommitSha: trackedCp.commitSha,
                        driverRolledBack: group.driverRolledBack,
                        safetyCheckpointId: safetyCheckpoint?.id,
                        safetyCheckpoint,
                        leftAlone: group.leftAlone,
                      };
                    };
                    const innerHandler = reg.handler as (args: unknown) => Promise<RollbackSyncResult>;
                    const res = restoreDirs.length > 1 ? await restoreTogether() : await innerHandler(forwardedInput);
                    if (live.daemonStopped || sink.isClosed()) {
                      throw new Error('Daemon is shutting down');
                    }
                    const liveSess = sink.getSession(sessionId);
                    if (!liveSess) {
                      throw new Error(`Session "${sessionId}" was deleted during checkpoint restore`);
                    }
                    if (liveSess.status !== 'idle' || Boolean(liveSess.activeTurnId)) {
                      throw new Error(`Cannot commit checkpoint restore for session "${sessionId}": status changed to "${liveSess.status}"`);
                    }
                    const shouldEvictDriverSession = !forceFsOnly && !res?.driverRolledBack;
                    const liveDs = activeDriverSessions.get(sessionId);
                    if (shouldEvictDriverSession && liveDs) {
                      activeDriverSessions.delete(sessionId);
                    }
                    if (!forceFsOnly && rewindAnchorMessageId !== undefined) {
                      sink.rewindSessionMessages(sessionId, rewindAnchorMessageId, secretValuesProvider());
                    }
                    pendingContextEdits.delete(sessionId);
                    try {
                      nativeDriver?.clearContextEdits(sessionId);
                    } catch {
                      // Best-effort in-memory cleanup; SQLite rewind already succeeded
                    }
                    try {
                      (liveDs?.session as NativeDriverSession | undefined)?.clearContextEdits?.();
                    } catch {
                      // Ignore concurrently stopped native driver session
                    }
                    if (shouldEvictDriverSession) {
                      if (liveDs) {
                        await liveDs.session.stop().catch(() => {});
                      }
                      await nativeDriver?.evictSession(sessionId).catch(() => {});
                    }
                    return sanitizeGitResult(res);
                  });
                },
              });
            },
          }),
      },
      (method) => method.startsWith('git.'),
    ),
  );
  const rawGithubModule = createForgeGitHubModule(github);
  await registry.register(
    containment.wrapModuleWithWorkspaceContainment(
      {
        manifest: rawGithubModule.manifest,
        ...(rawGithubModule.dispose ? { dispose: () => rawGithubModule.dispose!() } : {}),
        setup: (ctx) =>
          rawGithubModule.setup({
            ...ctx,
            registerRpc: (reg) => {
              ctx.registerRpc({
                ...reg,
                handler: async (input) => {
                  await secrets.warmExternalRefsAsync(undefined, process.env).catch(() => {});
                  return reg.handler(input);
                },
              });
            },
            registerTool: (tool) => {
              ctx.registerTool?.({
                ...tool,
                execute: async (input, toolCtx) => {
                  await secrets.warmExternalRefsAsync(undefined, process.env).catch(() => {});
                  return tool.execute(input, toolCtx);
                },
              });
            },
          }),
      },
      (method) => method === 'github.commit' || method === 'github.push',
    ),
  );
  await registry.register(
    containment.wrapModuleWithWorkspaceContainment(
      createPtyModule(pty, { resolveCallerContext: resolvePtyCallerContext }),
      () => true,
    ),
  );
  await registry.register(createPreviewModule(preview));
  const rawFleetModule = createFleetModule(fleet, {
    resolveReadFilter: () => {
      const caller = requestPrincipalStorage.getStore();
      return buildFleetReadFilterForPrincipal(
        caller,
        buildDefaultExportRedactionContext({
          secretValues: secretValuesProvider(),
          profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
        }),
        getPrincipalAllowedSessionIds(caller, sink),
      );
    },
  });
  await registry.register({
    manifest: rawFleetModule.manifest,
    ...(rawFleetModule.dispose ? { dispose: () => rawFleetModule.dispose!() } : {}),
    setup: (ctx) =>
      rawFleetModule.setup({
        ...ctx,
        registerRpc: (reg) => {
          if (reg.method === 'fleet.list') {
            ctx.registerRpc({
              ...reg,
              handler: async (input) => {
                const caller = requestPrincipalStorage.getStore();
                if (!isRestrictedDevicePrincipal(caller)) {
                  await syncObservedFleetProcesses();
                }
                return reg.handler(input);
              },
            });
            return;
          }
          if (reg.method === 'fleet.inspect') {
            ctx.registerRpc({
              ...reg,
              handler: async (input) => {
                const caller = requestPrincipalStorage.getStore();
                if (!isRestrictedDevicePrincipal(caller)) {
                  await syncObservedFleetProcesses();
                }
                return reg.handler(input);
              },
            });
            return;
          }
          if (reg.method === 'fleet.archive') {
            ctx.registerRpc({
              ...reg,
              handler: async (input) => reg.handler(input),
            });
            return;
          }
          ctx.registerRpc({
            ...reg,
            handler: async (input) => {
              const denied = authorizePrincipalSessionScope(
                requestPrincipalStorage.getStore(),
                reg.method,
                input,
                sessionScopeLookup,
              );
              if (denied) {
                throw new Error(denied);
              }
              // Note: `fleet.steer` acquires `sessionMutationLocks` inside `onSteerNode` (avoids nested non-reentrant self-deadlock).
              if (reg.method === 'fleet.resume') {
                const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined;
                const nodeId = typeof rec?.['nodeId'] === 'string' ? rec['nodeId'].trim() : '';
                const targetSessionId = nodeId ? fleet.getProcessNode(nodeId)?.sessionId : undefined;
                if (targetSessionId) {
                  return withKeyedLock(sessionMutationLocks, targetSessionId, () => Promise.resolve(reg.handler(input)));
                }
              }
              return reg.handler(input);
            },
          });
        },
      }),
  });
}

export async function autoLoadEnabledOptInModules(deps: {
  readonly registry: ModuleRegistry;
  readonly managedPolicy: ManagedPolicy | null;
  readonly allowThirdPartyPlugins: boolean;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly thirdPartyOptInIds: ReadonlySet<string>;
  readonly failedBootModules: Map<string, string>;
  readonly getEnabledModules: () => string[];
  readonly createContainedOptInModule: (entry: OptInModuleEntry) => GoodVibesModule;
  readonly secretValuesProvider: () => readonly string[];
}): Promise<void> {
  const {
    registry,
    managedPolicy,
    allowThirdPartyPlugins,
    optInMap,
    thirdPartyOptInIds,
    failedBootModules,
    getEnabledModules,
    createContainedOptInModule,
    secretValuesProvider,
  } = deps;

  const allowedPlugins = extractManagedAllowedPlugins(managedPolicy);
  // Auto-load previously enabled opt-in modules (wrapped with workspace containment for non-admin devices,
  // skipping any module prohibited by active OS-native ManagedPolicy; per-module fault boundary prevents a
  // single broken module from aborting daemon boot or blocking sibling modules)
  for (const modId of getEnabledModules()) {
    if (modId === 'mod-browser' && managedPolicy?.limits?.allowLocalBrowser === false) continue;
    if (REMOTE_ACCESS_OPT_IN_MODULES.has(modId) && managedPolicy?.limits?.allowRemoteAccess === false) continue;
    if (thirdPartyOptInIds.has(modId) && (!allowThirdPartyPlugins || !isPluginAllowedByAllowlist(modId, allowedPlugins))) continue;
    const entry = optInMap.get(modId);
    if (entry && !registry.has(modId)) {
      const mod = createContainedOptInModule(entry);
      try {
        await registry.register(mod);
        failedBootModules.delete(modId);
      } catch (err) {
        const safeErr = redactLocalText(
          err instanceof Error ? err.message : String(err),
          secretValuesProvider(),
        );
        failedBootModules.set(modId, safeErr);
        console.warn(`[goodvibes-daemon] Failed to auto-load opt-in module "${modId}" at boot: ${safeErr}`);
        try {
          await registry.unregister(modId);
        } catch {
          // best-effort cleanup if module partially registered before throwing
        }
        try {
          await mod.dispose?.();
        } catch {
          // best-effort cleanup of partially initialized module handles/services
        }
      }
    }
  }
}
