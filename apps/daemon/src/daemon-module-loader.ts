import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import {
  defineModule,
  PermissionModeSchema,
  RECORDINGS_CHANGED,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import { SSH_RUNS_CHANGED } from '@goodvibes/contracts/ssh-runs';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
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
import { commandFolder } from './command-folder.ts';
import type { DaemonAuthoritySync } from './daemon-authority-sync.ts';
import { canonicalizeWorktreePath } from './daemon-boot.ts';
import type { ChannelReplies } from './channel-replies.ts';
import { createContractAttemptSessions } from './contract-sessions.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
  OptInModuleEntry,
} from './daemon-context.ts';
import { firstPromptOfLastTurns, turnsToTakeBack } from './driver-reopen.ts';
import { createRepositoryFinder, forgeAddresses, serverOfToken } from './forge-addresses.ts';
import { MailNotices } from './mail-notices.ts';
import { isOutside, ModuleStartError, thrownText } from './module-start.ts';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import { passkeyHolder } from './passkey-gate.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import { folderInWorktree } from './project-places.ts';
import { createPurchaseHost } from './purchase-host.ts';
import { extractManagedAllowedPlugins, isPluginAllowedByAllowlist } from './rpc-plugin-admin.ts';
import { registerExecutionRpcs } from './execution-rpcs.ts';
import { registerConnectionRpcs } from './rpc-connections.ts';
import { registerDecisionModelRpcs } from './rpc-decision-model.ts';
import { registerConversationRpcs } from './rpc-conversations.ts';
import { registerProgramAccountRpcs } from './rpc-program-accounts.ts';
import { registerProgramSignInRpcs } from './rpc-program-sign-ins.ts';
import { registerProviderRpcs } from './rpc-providers.ts';
import { registerSessionRpcs } from './rpc-sessions.ts';
import { registerSystemRpcs } from './rpc-system.ts';
import { registerUsageRpcs } from './rpc-usage.ts';
import { keepInSession } from './safety-checkpoints.ts';
import { noteWhatKeysAreFor } from './save-with-keys.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';
import { createProjectResolver, projectFolderFor, projectFolderOf } from './work-project.ts';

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
      try {
        if (projectFolder) folderInWorktree(wt.path, projectFolder);
      } catch (err) {
        await removeManagedWorktree(input.projectPath, wt.path, {
          deleteBranch: true, branchName: wt.branch, force: true, requireOsContainment: requireGitOsContainment,
        }).catch(() => {});
        throw err;
      }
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
        // Whether it is one of this project is seen in the list below.
        if (!isMarkedProductWorktree(safeWorktreePath)) {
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
  readonly channelReplies: ChannelReplies;
  readonly contractWorktreeProvisioner: ContractWorktreeProvisioner;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly builtinOptInIds: Set<string>;
  readonly thirdPartyOptInIds: Set<string>;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly pausedFleetSessions: Set<string>;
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
    channelReplies,
    contractWorktreeProvisioner,
    optInMap,
    builtinOptInIds,
    thirdPartyOptInIds,
    activeDriverSessions,
    sessionMutationLocks,
    pausedFleetSessions,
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
  } = deps;

  /** The run of a workflow whose step a session works on. */
  const workflowRunOf = (sessionId: string): string | undefined => {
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
  };

  const messageSharing = daemonCtx.clusterBridges?.messages;
  const mailNotices = new MailNotices(sink, channelBridge, () => messageSharing);
  messageSharing?.addTaker(() => live.channelManager);
  messageSharing?.addTaker(() => mailNotices);

  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    writeLarge: (write) => sink.writeLarge(write),
    writeInSteps: (writes) => sink.writeInSteps(writes),
    readApart: (sql, params, signal) => sink.readApart(sql, params, signal),
    dataDir,
    exposure,
    requireOsContainment: () => policy.requiresOsContainment(),
    commandFolder: (sid) => commandFolder({ engine, sink, policy, dataDir }, sid),
    isNonOwnerSession: (sid) => engine.getSessionOverrides(sid)?.turnInputParty?.party === 'other',
    isKnownSession: (sid) => {
      const s = sink.getSession(sid);
      return Boolean(s && s.status !== 'closed');
    },
    resolveCallerSessionId: () => requestPrincipalStorage.getStore()?.sessionId,
    getSessionProjectId: (sid) => sink.getSession(sid)?.projectId,
    githubForge: github,
    findRepository: createRepositoryFinder(secrets, { requireOsContainment: () => policy.requiresOsContainment() }),
    forgeAddresses: () => forgeAddresses(secrets),
    serverOfToken: (key) => serverOfToken(secrets, key),
    taintLedger: policy.taintLedger,
    judgmentPort: () => live.currentJudgmentPort,
    secretResolver: (k) => secrets.resolveRef(k),
    secretResolverAsync: (k) => secrets.resolveRefAsync(k),
    screenUntrustedContent: channelBridge.screenUntrustedContent,
    secretPort: {
      get: (k) => secrets.get(k),
      set: (k, v, isFor) => { secrets.setAll({ [k]: v }, isFor); },
      setAll: (changes) => { secrets.setAll(changes); },
      savedFor: (k) => secrets.savedFor(k),
      noteFor: (places) => { noteWhatKeysAreFor(secrets, places); },
      delete: (k) => secrets.delete(k),
      has: (k) => secrets.has(k),
    },
    secretsStore: secrets,
    onOnePasswordReady: () => {
      void refreshJudgmentAndCalibration().then(() => refreshEmbeddingProvidersAsync()).catch(() => {});
    },
    onTriggerBusEvent: channelBridge.handleTriggerBusEvent,
    onClusterStateMutated: (method) => {
      // Before the group's list takes the place of the one here. The rules of this machine alone would wipe the group's.
      if (method === 'cluster.group.join') authoritySync.bringNeverRunRules();
      authoritySync.applyClusterStateToLocal();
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
    purchaseHost: createPurchaseHost({
      engine,
      sink,
      live,
      channelReplies,
      cutOffWork: daemonCtx.cutOffWork,
      isTriggerOrigin: daemonCtx.isTriggerOrigin,
      worksByItself: daemonCtx.worksByItself,
      subscribeSetting,
      started: () => daemonCtx.whenToolsReady([]),
      isOtherMachineWaiting: async () => await messageSharing?.isReplyAwaitedElsewhere() === true,
      changed: () => { auth.broadcastCustomEvent({ type: 'purchases.updated' }, { adminOnly: true }); },
    }),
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
        await activeDriverSessions.get(trimmed)?.session.interrupt().catch(() => {});
        await daemonCtx.idleDriverSessions.closeOf(trimmed);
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
      });
    },
    contractAttemptSessions: createContractAttemptSessions({
      sink,
      engine,
      fleet,
      daemonCtx,
      activeDriverSessions,
      pausedSessions: pausedFleetSessions,
      delegationDepth,
      workflowCallerOf: (sessionId) => {
        const runId = live.workflowsEngine ? workflowRunOf(sessionId) : undefined;
        return runId === undefined ? undefined : live.workflowsEngine?.callerOf(runId);
      },
      isStopped: () => live.daemonStopped || sink.isClosed(),
    }),
    contractWorktreeProvisioner,
    resolveProjectPath: (projectId) => {
      const caller = requestPrincipalStorage.getStore();
      if (!isPrincipalAllowedProject(caller, projectId)) return undefined;
      return sink.listProjects().find((p) => p.id === projectId)?.path;
    },
    listProjects: () => sink.listProjects(),
    projectFolderOf: (sessionId) => projectFolderOf(sink, sessionId),
    projectFolderFor: (folder) => projectFolderFor(sink, folder),
    resolveProject: createProjectResolver({
      listProjects: () => sink.listProjects(),
      listSessions: () => sink.listSessions(),
      getSession: (sessionId) => sink.getSession(sessionId),
      resolveTargetProject: daemonCtx.resolveTargetProject,
    }),
    defaultTriggerCwd: resolvePrimaryWorkspaceRoot,
    hasDecisionId: (id) => Boolean(decisionLog.get(id)),
    onContractsReady: (eng) => {
      live.contractsEngine = eng;
      if (!eng) return;
      eng.onChanged = (contractId) => { auth.broadcastCustomEvent({ type: 'contract.updated', contractId }, { adminOnly: true }); };
      eng.onRefused = ({ sessionId, note }) => {
        if (!sink.isClosed() && sink.getSession(sessionId)) engine.addNote({ sessionId, id: `refused_${randomUUID()}`, text: note, tone: 'error' });
      };
    },
    onBoardChanged: (projectId) => { auth.broadcastCustomEvent({ type: 'board.updated', projectId }, { adminOnly: true }); },
    onSkillProposalsChanged: () => { auth.broadcastCustomEvent({ type: 'skill-proposals.updated' }, { adminOnly: true }); },
    workflowStepRunner: (step, priorOutputs, signal, context) =>
      turnPipeline.runWorkflowStepInDaemon(
        step,
        priorOutputs,
        signal,
        context,
        step.timeoutMs ?? context?.timeoutMs,
      ),
    workflowToolRunner: turnPipeline.runWorkflowToolInDaemon,
    onWorkflowRunRead: turnPipeline.noteRunRead,
    isReplyInterrupted: (sessionId) => engine.isTurnInterrupted(sessionId),
    whileOthersWork: (sessionId, wait) => daemonCtx.sessionWaits.whileWorkflowRuns(sessionId, () => engine.whileOthersWork(sessionId, wait)),
    workflowRemoteStepExecutor: daemonCtx.clusterBridges?.createWorkflowRemoteStepExecutor(),
    onWorkflowsReady: (eng) => {
      live.workflowsEngine = eng;
      daemonCtx.clusterBridges?.onWorkflowsReady(eng);
    },
    whenToolsReady: (toolNames) => daemonCtx.whenToolsReady(toolNames),
    resolveWorkflowParentRunId: workflowRunOf,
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
    onChannelsReady: (mgr) => {
      live.channelManager = mgr;
      if (!mgr) return;
      mgr.onChanged = () => { auth.broadcastCustomEvent({ type: 'channels.updated' }, { adminOnly: true }); };
      channelReplies.sendWaiting();
    },
    onWatchersReady: (reg) => { live.watchersRegistry = reg; },
    onHooksReady: (eng) => { live.hooksEngine = eng; },
    onHookWarning: (sessionId, warning) => {
      if (!live.daemonStopped && !sink.isClosed() && sink.getSession(sessionId)) engine.addRuleNote(sessionId, warning);
    },
    onHookRun: daemonCtx.runningHooks.watch,
    onRecordings: () => {
      if (live.daemonStopped) return;
      // A device that may only chat dictates too, and gets what is its own
      auth.broadcastCustomEvent((principal) => ({
        type: RECORDINGS_CHANGED,
        recordings: live.voice?.recordings.listOf(isRestrictedDevicePrincipal(principal) ? passkeyHolder(principal) : undefined) ?? [],
      }));
    },
    onVoiceReady: (voice) => { live.voice = voice; },
    onSshRuns: (areRunning) => {
      live.areSshCommandsRunning = areRunning;
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: SSH_RUNS_CHANGED }, { adminOnly: true });
    },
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
    noticeHooks: daemonCtx.deviceNotices,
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
        // Only then it can be said whether what a notification tells about is still so.
        void daemonCtx.whenToolsReady([]).then(() => svc.resumeNotices()).catch(() => {});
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
        if (!svc) activeClusterPowerIds.clear();
        void live.powerManager.setWorkSignal({
          signal: 'activeClusterWork',
          action: 'set',
          count: activeClusterPowerIds.size,
        }).catch(() => {});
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
        label: clusterStatus?.label ?? hostname(),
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
          // The address of its service is only known when it was entered by hand.
          if (!node.endpoint || seenUrls.has(node.endpoint)) continue;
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
        for (const link of live.peerLinksStore.listLinks({ includeRevoked: false })) {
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
        if (daemonCtx.lentDevices.takeBack(deviceId)) daemonCtx.deviceRequests.takenBack(deviceId);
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
    onTriggersReady: (eng) => { live.triggersEngine = eng; },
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
    ciRepairSessions: {
      ready: () => daemonCtx.whenToolsReady([]),
      isAtWork: (sessionId) => !sink.isClosed() && (
        Boolean(sink.getSession(sessionId)?.activeTurnId)
        || engine.isCutOffByPause(sessionId)
        || daemonCtx.clusterBridges?.worksElsewhere(sessionId) === true
      ),
      onStopped: (branch) => daemonCtx.clusterBridges?.tellCiRepairStopped(branch),
    },
    onPromptTrigger: channelBridge.handlePromptTrigger,
    onConsolidationReceipt: (_receipt, formatted) => {
      if (live.daemonStopped || sink.isClosed()) return;
      channelBridge.dispatchScopedPush({
        title: 'Memories put in order',
        body: formatted,
        about: 'memories',
        requiredAnyScopes: ['admin'],
      });
    },
    onEmailTriageNotice: (notice) => {
      if (live.daemonStopped || sink.isClosed()) return;
      return mailNotices.arrived(notice);
    },
    onEmailAccounts: (accounts) => mailNotices.accountsChanged(accounts),
    onMailsChanged: () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'mail.updated' }, { adminOnly: true });
    },
    onMailFilesReady: (openings) => { live.mailFiles = openings; },
    onCalendarChanged: () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'calendar.updated' }, { adminOnly: true });
    },
    onOccasionsChanged: () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'occasions.updated' }, { adminOnly: true });
    },
    whenStarted: () => daemonCtx.whenToolsReady([]),
    isServiceStarting: () => !daemonCtx.cutOffWork.hasStarted,
    isEnding: () => live.daemonStopped,
    onSecretChanged: (listener) => {
      live.secretListeners.add(listener);
      return () => live.secretListeners.delete(listener);
    },
    messageSharing,
    onOccasionDue: (due) => {
      if (live.daemonStopped || sink.isClosed() || due.length === 0) return;
      const lines = due.map(({ title, month, day, daysUntil, cadenceStage }) => {
        const date = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(Date.UTC(2024, month - 1, day));
        const when = daysUntil === 0 ? 'today' : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days, on ${date}`;
        const gift = cadenceStage === 'plan_gift' ? ' Time to think of a gift.' : cadenceStage === 'order_gift' ? ' Time to get the gift.' : '';
        return `${title} is ${when}.${gift}`;
      });
      channelBridge.dispatchScopedPush({
        title: due.length === 1 ? 'A date is coming up' : `${due.length} dates are coming up`,
        body: lines.join(' '),
        data: { kind: 'occasion-due' },
        about: `dates:${due.map(({ id }) => id).join(',')}`,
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
        channelBridge.dispatchScopedPush({
          title: 'The decision model is asked more often than you set',
          body: alert.breaches.map((b) => `${b.budget}: ${b.actual} instead of at most ${b.maximum}`).join('; '),
          about: 'decisions',
          requiredAnyScopes: ['admin'],
        });
      } else if (alert.kind === 'incomplete-window') {
        channelBridge.dispatchScopedPush({
          title: 'Not all decisions could be counted',
          body: `There were more than ${alert.limit}, so it can't be said whether they are more than you set.`,
          about: 'decisions',
          requiredAnyScopes: ['admin'],
        });
      } else if (alert.kind === 'unavailable') {
        channelBridge.dispatchScopedPush({
          title: 'The decisions could not be counted',
          body: `The record of them can't be read (${alert.reason}).`,
          about: 'decisions',
          requiredAnyScopes: ['admin'],
        });
      } else {
        channelBridge.dispatchScopedPush({
          title: 'The decision model is asked less again',
          body: 'It is back within what you set.',
          about: 'decisions',
          requiredAnyScopes: ['admin'],
        });
      }
    },
    onChannelInbound: async (msg, mayGoElsewhere) => {
      // What had arrived before the last end comes while the modules still begin.
      await daemonCtx.whenToolsReady([]);
      return channelBridge.handleChannelInbound(msg, { allowAdminImplicitBind: true, mayGoElsewhere });
    },
    onChannelMessagesLeftOut: (channelId, text) => channelBridge.noteInChannelSession(channelId, text),
    isMessageInSession: (messageId) => channelBridge.isInSession(messageId),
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
  readonly sessionScopeLookup: SessionScopeLookup;
  readonly getLatestCalibrationEndpoint: () => string | undefined;
  readonly buildJevEvaluator: DaemonContext['buildJevEvaluator'];
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly refreshEmbeddingProviders: () => void;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
  readonly requireGitOsContainment: () => boolean;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly resolvePtyCallerContext: () => PtyAccessContext | undefined;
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
    sessionScopeLookup,
    getLatestCalibrationEndpoint,
    buildJevEvaluator,
    refreshJudgmentAndCalibration,
    refreshEmbeddingProviders,
    refreshEmbeddingProvidersAsync,
    requireGitOsContainment,
    resolveSessionCwd,
    resolvePtyCallerContext,
    syncObservedFleetProcesses,
  } = deps;

  // Core kernel RPC module composed from cohesive domain submodules
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'Chats and Projects',
      version: '4.4.0',
      kind: 'core',
      description: 'Your projects and chats, the programs and models that work in them, approvals and settings',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      const monitoredCtx = daemonCtx.rpcBudgetMonitor.wrapModuleContext(ctx);
      registerSessionRpcs(monitoredCtx, daemonCtx);
      registerProviderRpcs(monitoredCtx, daemonCtx);
      registerConnectionRpcs(monitoredCtx, daemonCtx.connections);
      registerDecisionModelRpcs(monitoredCtx, daemonCtx);
      registerConversationRpcs(monitoredCtx, daemonCtx);
      registerProgramSignInRpcs(monitoredCtx, daemonCtx);
      registerProgramAccountRpcs(monitoredCtx, daemonCtx);
      registerSystemRpcs(monitoredCtx, daemonCtx);
      registerUsageRpcs(monitoredCtx, daemonCtx);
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
      for (const listener of live.secretListeners) listener(changedKey);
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
  const rollbackDriverForSession = async (sessionId: string, turns: number): Promise<boolean> => {
    const ds = activeDriverSessions.get(sessionId);
    if (!ds?.session.rollback) return false;
    return ds.session.rollback(turns, firstPromptOfLastTurns(sink.listMessages(sessionId), turns));
  };
  const rawVcsGitModule = createVcsGitModule({
    requireOsContainment: requireGitOsContainment,
    rollbackDriverForSession,
    trustOf: (cwd) => {
      const folder = sink.getWorkspaceTrust(cwd) === 'unknown' ? projectFolderFor(sink, cwd) : cwd;
      return { folder, isTrusted: sink.isWorkspaceTrusted(folder) };
    },
    isSandboxOff: daemonCtx.isSandboxOff,
    forgeAddresses: () => forgeAddresses(secrets),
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
              const sanitizeGitResult = <T>(res: T): Promise<T> =>
                sanitizeGitRpcOutputForPrincipal(
                  reg.method,
                  res,
                  requestPrincipalStorage.getStore(),
                  buildDefaultExportRedactionContext({
                    profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
                  }),
                );
              if (reg.method !== 'git.checkpoint.restore') {
                ctx.registerRpc({
                  ...reg,
                  handler: async (input, call) => sanitizeGitResult(await reg.handler(input, call)),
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
                    const sessionFolders = resolveSessionGitFolders([
                      ...(expectedCwd ? [expectedCwd] : []),
                      ...(sessionWsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path),
                    ]);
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
                    const takenBack = forceFsOnly
                      ? undefined
                      : turnsToTakeBack(sink.listMessages(sessionId), explicitRollbackTurns === undefined ? trackedCp : { turns: explicitRollbackTurns });
                    const foundTurns = takenBack?.turns ?? explicitRollbackTurns;
                    // Undefined when only the files go back.
                    const rollbackTurns = forceFsOnly || foundTurns === undefined ? undefined : Math.min(100, foundTurns);
                    const forwardedInput = rec
                      ? {
                          ...rec,
                          cwd: restoreDirs[0]!,
                          ...(rollbackTurns === undefined ? { forceFilesystemOnly: true } : { rollbackTurns }),
                        }
                      : input;
                    // A checkpoint of 4.3.0 can cover several folders of the session: they are put back together or not at all.
                    const restoreTogether = async (): Promise<RollbackSyncResult> => {
                      const group = await restoreMultiRepoCheckpointGroup({
                        ...gitOptions,
                        groupId: trackedCp.groupId ?? trackedCp.id,
                        entries: restoreDirs.map((cwd) => ({ cwd, checkpoint: trackedCp })),
                        ...(rollbackTurns === undefined
                          ? {}
                          : { rollbackDriver: () => rollbackDriverForSession(sessionId, rollbackTurns) }),
                        keepSafetyCheckpoints: keepInSession({ sink, live }, sessionId),
                      });
                      const safetyCheckpoint = group.safetyCheckpoints[0];
                      return {
                        checkpointId,
                        restoredCommitSha: trackedCp.commitSha,
                        driverRolledBack: group.driverRolledBack,
                        safetyCheckpointId: safetyCheckpoint?.id,
                        safetyCheckpoint,
                        leftAlone: group.leftAlone,
                        notRemoved: group.notRemoved,
                        unreadable: group.unreadable,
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
                    const shouldEvictDriverSession = rollbackTurns !== undefined && !res?.driverRolledBack;
                    const liveDs = activeDriverSessions.get(sessionId);
                    const closing = shouldEvictDriverSession
                      ? deps.daemonCtx.idleDriverSessions.closeOf(sessionId)
                      : undefined;
                    if (takenBack) {
                      sink.rewindSessionMessages(sessionId, takenBack.keepUpTo);
                      if (res?.driverRolledBack && liveDs) {
                        liveDs.seenThrough = sink.lastMessage(sessionId)?.id;
                        deps.daemonCtx.idleDriverSessions.remember(sessionId, liveDs);
                      }
                    }
                    if (shouldEvictDriverSession) {
                      await closing;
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
                handler: async (input, call) => {
                  await secrets.warmExternalRefsAsync(undefined, process.env).catch(() => {});
                  return reg.handler(input, call);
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
              handler: async (input, call) => {
                const caller = requestPrincipalStorage.getStore();
                if (!isRestrictedDevicePrincipal(caller)) {
                  await syncObservedFleetProcesses();
                }
                return reg.handler(input, call);
              },
            });
            return;
          }
          if (reg.method === 'fleet.inspect') {
            ctx.registerRpc({
              ...reg,
              handler: async (input, call) => {
                const caller = requestPrincipalStorage.getStore();
                if (!isRestrictedDevicePrincipal(caller)) {
                  await syncObservedFleetProcesses();
                }
                return reg.handler(input, call);
              },
            });
            return;
          }
          if (reg.method === 'fleet.archive') {
            ctx.registerRpc(reg);
            return;
          }
          ctx.registerRpc({
            ...reg,
            handler: async (input, call) => {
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
                  return withKeyedLock(sessionMutationLocks, targetSessionId, () => Promise.resolve(reg.handler(input, call)));
                }
              }
              return reg.handler(input, call);
            },
          });
        },
      }),
  });
}

interface EnabledModulesDeps {
  readonly managedPolicy: ManagedPolicy | null;
  readonly allowThirdPartyPlugins: boolean;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly thirdPartyOptInIds: ReadonlySet<string>;
  readonly getEnabledModules: () => string[];
}

/** The modules the user has enabled, without those an active OS-native ManagedPolicy prohibits. */
function enabledOptInEntries(deps: EnabledModulesDeps): OptInModuleEntry[] {
  const { managedPolicy, allowThirdPartyPlugins, optInMap, thirdPartyOptInIds, getEnabledModules } = deps;
  const allowedPlugins = extractManagedAllowedPlugins(managedPolicy);
  return getEnabledModules().flatMap((modId) => {
    if (modId === 'mod-browser' && managedPolicy?.limits?.allowLocalBrowser === false) return [];
    if (REMOTE_ACCESS_OPT_IN_MODULES.has(modId) && managedPolicy?.limits?.allowRemoteAccess === false) return [];
    if (thirdPartyOptInIds.has(modId) && (!allowThirdPartyPlugins || !isPluginAllowedByAllowlist(modId, allowedPlugins))) return [];
    return optInMap.get(modId) ?? [];
  });
}

/** The enabled opt-in modules that run. */
export function runningOptInModules(deps: EnabledModulesDeps, registry: ModuleRegistry): string[] {
  return enabledOptInEntries(deps).map(({ manifest }) => manifest.id).filter((id) => registry.has(id));
}

/** Throws when one of these modules cannot be loaded. Starts none of them. */
export async function expectModulesLoad(deps: EnabledModulesDeps, moduleIds: readonly string[]): Promise<void> {
  for (const { manifest, load } of enabledOptInEntries(deps)) {
    if (!moduleIds.includes(manifest.id)) continue;
    try {
      await load?.();
    } catch (err) {
      throw new Error(`the module "${manifest.name}" cannot be loaded: ${thrownText(err)}`);
    }
  }
}

/** Throws a `ModuleStartError` when one of `modulesBefore` does not start, unless something outside GoodVibes is the reason. */
export async function autoLoadEnabledOptInModules(deps: EnabledModulesDeps & {
  readonly registry: ModuleRegistry;
  readonly failedBootModules: Map<string, string>;
  readonly createContainedOptInModule: (entry: OptInModuleEntry) => GoodVibesModule;
  readonly secretValuesProvider: () => readonly string[];
  readonly modulesBefore: readonly string[];
}): Promise<void> {
  const { registry, failedBootModules, createContainedOptInModule, secretValuesProvider, modulesBefore } = deps;

  // What a schedule missed runs as soon as its module starts. It needs the user's time zone and what the other modules
  // can do, so that module comes last.
  const isLast = ({ manifest }: OptInModuleEntry): number => Number(manifest.id === 'mod-schedules');
  // Auto-load previously enabled opt-in modules (wrapped with workspace containment for non-admin devices;
  // per-module fault boundary prevents a single broken module from aborting daemon boot or blocking sibling modules)
  for (const entry of enabledOptInEntries(deps).sort((a, b) => isLast(a) - isLast(b))) {
    const modId = entry.manifest.id;
    if (!registry.has(modId)) {
      const mod = createContainedOptInModule(entry);
      try {
        await registry.register(mod);
        failedBootModules.delete(modId);
      } catch (err) {
        const safeErr = redactLocalText(thrownText(err), secretValuesProvider());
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
        if (modulesBefore.includes(modId) && !isOutside(err)) throw new ModuleStartError(entry.manifest.name, safeErr);
      }
    }
  }
}
