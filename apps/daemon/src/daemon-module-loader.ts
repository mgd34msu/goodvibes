import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { reminderText } from '@goodvibes/client-runtime';
import {
  BANK_ASKS_TITLE,
  CI_WATCH_NODE_PREFIX,
  defineModule,
  notAllowed,
  PermissionModeSchema,
  projectsToWorkIn,
  RECORDINGS_CHANGED,
  SCHEDULE_NODE_PREFIX,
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
import type { ScheduleSwitches } from '@goodvibes/mod-schedules';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { RelayReachabilityController, RemoteAccessService } from '@goodvibes/mod-remote-access';
import {
  notInManagedPolicy,
  pluginsAllowedByManagedPolicy,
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
  restoreHiddenCheckpoint,
  restoreMultiRepoCheckpointGroup,
  type RollbackSyncResult,
  whatWorktreesNeed,
} from '@goodvibes/vcs-git';
import { chosenChannels } from './assistant-channels.ts';
import { assistantOptions } from './assistant-host.ts';
import { assistantTeller, calendarThing, dateThing, mailThing, notRunThing, workflowThing } from './assistant-sources.ts';
import {
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  connectableHost,
  deleteSessionCeiling,
  getPrincipalAllowedSessionIds,
  isAdminPrincipal,
  isPrincipalAllowedProject,
  isRestrictedDevicePrincipal,
  requestLoginStorage,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestTransportStorage,
  sanitizeGitRpcOutputForPrincipal,
  toPrincipalKey,
  whyNot,
  withKeyedLock,
  type DaemonAuthManager,
  type SessionScopeLookup,
  type WorkspaceContainmentTools,
} from './auth-principals.ts';
import { whileAskedInBrowser } from './browser-user-requests.ts';
import { chatsOfCalls } from './voice-call-chat-bridge.ts';
import { commandFolder } from './session-command-cwd.ts';
import type { DaemonAuthoritySync } from './daemon-authority-sync.ts';
import { canonicalizeWorktreePath } from './daemon-boot.ts';
import type { ChannelReplies } from './channel-replies.ts';
import type { CodeIndexes } from './code-indexes.ts';
import { goBackInChat, type PutBackOptions, type WayBack } from './checkpoint-chat-restore.ts';
import { createContractAttemptSessions } from './contract-sessions.ts';
import { channelsOf, checksOf, registerCopiedHomeRpcs, schedulesOf, watchersOf } from './cloned-install.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
  OptInModuleEntry,
} from './daemon-context.ts';
import { registerDeviceAddressRpc } from './device-addresses.ts';
import { createRepositoryFinder, forgeAddresses } from './forge-addresses.ts';
import { resolveEffectiveStepUpScope } from './http/shared.ts';
import { whyNoWebApp } from './http/web-page.ts';
import { afterKeys, fetchKeys, READ_AT_ONCE } from './key-prefetch.ts';
import { namesInEnvironment } from './environment-keys.ts';
import { MailNotices } from './mail-notices.ts';
import { isOutside, ModuleStartError, thrownText } from './module-start-error.ts';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import type { OutsidePrograms } from './external-agent-processes.ts';
import { passkeyHolder } from './passkey-gate.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { PreviewGates } from './preview-gates.ts';
import { folderInWorktree } from './moved-project-folders.ts';
import { PurchaseChats } from './purchase-chats.ts';
import { createPurchaseHost } from './purchase-host.ts';
import { isRemoteAccessOn } from './remote-access-state.ts';
import { assertNobodyAtWork, atWorkOf, chatsIn, goOnInProject } from './removed-worktree-chats.ts';
import { isPluginAllowedByAllowlist } from './rpc-plugin-admin.ts';
import { registerExecutionRpcs } from './execution-rpcs.ts';
import { registerAgentCopyRpcs, registerAgentModelRpcs } from './rpc-agent-models.ts';
import { registerAllowedOriginRpcs } from './rpc-allowed-origins.ts';
import { registerConnectionRpcs } from './rpc-connections.ts';
import { registerDecisionModelRpcs } from './rpc-decision-model.ts';
import { registerConversationRpcs } from './rpc-conversations.ts';
import { registerMachineRpcs } from './rpc-machines.ts';
import { registerProgramAccountRpcs } from './rpc-program-accounts.ts';
import { registerProgramSignInRpcs } from './rpc-program-sign-ins.ts';
import { registerProviderRpcs } from './rpc-providers.ts';
import { registerSessionRpcs } from './rpc-sessions.ts';
import { registerSystemRpcs } from './rpc-system.ts';
import { registerUsageRpcs } from './rpc-usage.ts';
import { checkpointOf } from './safety-checkpoints.ts';
import { sharedKeys } from './credential-replication.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';
import { createProjectResolver, projectFolderFor, projectFolderOf } from './folder-project-lookup.ts';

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
    throw new Error(notInManagedPolicy(managedPolicy, 'the agent to use a browser on it'));
  }
  if (REMOTE_ACCESS_OPT_IN_MODULES.has(moduleId) && managedPolicy?.limits?.allowRemoteAccess === false) {
    throw new Error(notInManagedPolicy(managedPolicy, 'remote access'));
  }
  if (thirdPartyOptInIds.has(moduleId)) {
    if (!allowThirdPartyPlugins) throw new Error(notInManagedPolicy(managedPolicy, 'any plugins'));
    const allowedPlugins = pluginsAllowedByManagedPolicy(managedPolicy);
    if (!isPluginAllowedByAllowlist(moduleId, allowedPlugins)) {
      throw new Error(notInManagedPolicy(managedPolicy, `the plugin "${moduleId}"`));
    }
  }
}

export function createContractWorktreeTools(deps: {
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly requireGitOsContainment: () => boolean;
  readonly codeIndexes: CodeIndexes;
}): {
  readonly getProtectedContractWorktreePaths: () => Set<string>;
  readonly contractWorktreeProvisioner: ContractWorktreeProvisioner;
} {
  const { dataDir, sink, live, requireGitOsContainment, codeIndexes } = deps;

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
    // When Git can't be asked, making the worktree says why.
    whatIsNeeded: (projectPath) =>
      whatWorktreesNeed(projectPath, { requireOsContainment: requireGitOsContainment }).catch(() => undefined),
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
        const revRes = await execHardenedGit(input.projectPath, ['rev-parse', '--verify', `${input.branchName}^{commit}`], {
          requireOsContainment: requireGitOsContainment,
        });
        if (!expectedSha || !revRes.ok || revRes.stdout.trim().toLowerCase() !== expectedSha) {
          return {
            ok: false,
            conflicted: false,
            conflictFiles: [],
            error: `The branch ${input.branchName} changed just now. Take the attempt again: it is checked first then.`,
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
        force: input.force,
        forceDeleteBranch: true,
        requireOsContainment: requireGitOsContainment,
      });
      void codeIndexes.removeGone().catch(() => {});
    },
    verifyWorktree: async (input) => {
      try {
        const safeProjectPath = assertSafeWorkspaceDir(input.projectPath, 'projectPath');
        const safeWorktreePath = assertSafeWorkspaceDir(input.worktreePath, 'worktreePath');
        if (safeWorktreePath === safeProjectPath) {
          return { valid: false, reason: 'That is the folder of the project, not a worktree of it.' };
        }
        // Whether it is one of this project is seen in the list below.
        if (!isMarkedProductWorktree(safeWorktreePath)) {
          return { valid: false, reason: 'GoodVibes didn\'t make this worktree.' };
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
          return { valid: false, reason: 'This is no worktree of the project that GoodVibes made.' };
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
                  ? `Its worktree is not on the branch ${input.branchName} any more.`
                  : !shaMatches
                    ? 'Its worktree changed while it was checked. Check it again.'
                    : 'Its worktree has no commit yet.',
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
  /** Where the service is reached on its own computer. */
  readonly getLocalUrl: () => string;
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
    getLocalUrl,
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
  const { copiedHome } = daemonCtx;

  /** Takes the schedules or watched branches that are gone off the list of what runs in the background. */
  const forgetServices = (prefix: string, isThere: (id: string) => boolean): void => {
    if (live.daemonStopped || sink.isClosed()) return;
    const gone = sink.listFleetNodes().filter(({ id }) => id.startsWith(prefix) && !isThere(id.slice(prefix.length)));
    if (gone.length > 0) sink.commit(gone.map(({ id }) => ({ event: { type: 'fleet.removed', nodeId: id } })));
  };
  let schedulesThere: ScheduleSwitches | null = null;
  const forgetSchedules = (): void => {
    if (!schedulesThere) return;
    const ids = new Set(schedulesThere.list().map(({ id }) => id));
    forgetServices(SCHEDULE_NODE_PREFIX, (id) => ids.has(id));
  };

  /** The run of a workflow whose step a session works on, also as an agent that was started there. */
  const workflowRunOf = (sessionId: string): string | undefined => {
    if (live.daemonStopped || sink.isClosed()) return undefined;
    try {
      const runOf = sink.db.query<{ run_id: string }, [string]>(
        'SELECT run_id FROM daemon_workflow_run_sessions WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
      );
      const seen = new Set<string>();
      let at: string | undefined = sessionId.trim();
      while (at && !seen.has(at)) {
        const runId = runOf.get(at)?.run_id.trim();
        if (runId) return runId;
        seen.add(at);
        // A chat that was branched off names the one it came from too, and doesn't work for it.
        at = delegationDepth.has(at) ? sink.getSession(at)?.parentSessionId : undefined;
      }
    } catch { /* the database is closed, because GoodVibes ends */ }
    return undefined;
  };

  const tellAssistant = assistantTeller(daemonCtx);
  const messageSharing = daemonCtx.clusterBridges?.messages;
  const mailNotices = new MailNotices(sink, channelBridge, () => messageSharing);
  messageSharing?.addTaker(() => live.channelManager);
  messageSharing?.addTaker(() => mailNotices);
  const purchaseChats = new PurchaseChats({
    sink,
    live,
    machines: () => messageSharing?.machines(),
    replies: channelReplies,
    bringIn: channelBridge.handleChannelInbound,
  });
  messageSharing?.answersPurchases(purchaseChats);
  channelReplies.sendOver(purchaseChats);
  const resolveProject = createProjectResolver({
    listProjects: () => sink.listProjects(),
    listSessions: () => sink.listSessions(),
    getSession: (sessionId) => sink.getSession(sessionId),
    resolveTargetProject: daemonCtx.resolveTargetProject,
  });

  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    writeLarge: (write) => sink.writeLarge(write),
    writeInSteps: (writes) => sink.writeInSteps(writes),
    readApart: (query, signal) => sink.readApart(query, signal),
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
    taintLedger: policy.taintLedger,
    judgmentPort: () => live.currentJudgmentPort,
    whyModelFails: () => policy.whyModelFails(),
    secretResolver: (k) => secrets.resolveRef(k),
    secretResolverAsync: (k) => secrets.resolveRefAsync(k),
    secretPort: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v, 'daemon-needed'); },
      setAll: (changes) => { secrets.setAll(changes); },
      delete: (k) => secrets.delete(k),
      has: (k) => secrets.has(k),
    },
    secretsStore: secrets,
    onOnePasswordReady: () => {
      void refreshJudgmentAndCalibration().then(() => refreshEmbeddingProvidersAsync()).catch(() => {});
    },
    onTriggerBusEvent: channelBridge.handleTriggerBusEvent,
    onTriggerFailed: (firingId, rule, why) => tellAssistant([notRunThing(firingId, `Trigger: ${rule.name}`, why)]),
    onClusterStateMutated: (method) => {
      authoritySync.applyClusterStateToLocal();
      if (method === 'cluster.group.join' || method === 'cluster.group.create') authoritySync.syncClusterDevices();
    },
    getHostCeiling: () => {
      const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      return policy.clampPermissionMode(parsed.success ? parsed.data : 'ask');
    },
    getLocalUrl,
    getExtraSecrets: () => secretValuesProvider(),
    getSecretsForLogs: () => secrets.withServersShown(secretValuesProvider()),
    getSecretsBesidesServers: () => secrets.withoutServers(secretValuesProvider()),
    sharedCardRedactor,
    optInRuntimes: live.optInRuntimes,
    onBrowserReady: (ctrl) => { live.activeBrowserHandle = ctrl; },
    onBrowserHandedBack: (sessionId, told) => {
      const chat = sink.isClosed() || live.daemonStopped ? undefined : sink.getSession(sessionId);
      if (!chat) return;
      engine.startOwnTurn(sessionId, {
        messageId: `browser_${randomUUID()}`,
        driverId: chat.driverId,
        reason: { isHeld: false, causes: [{ kind: 'browser', result: 'finished' }] },
        content: told,
      });
    },
    whileAskedInBrowser: (sessionId, request, wait) => whileAskedInBrowser(daemonCtx, channelBridge.dispatchScopedPush, sessionId, request, wait),
    onPaymentsReady: (handle) => {
      live.activePaymentsHandle = handle;
      messageSharing?.purchasesChanged();
    },
    purchaseHost: createPurchaseHost({
      engine,
      sink,
      live,
      channelReplies,
      cutOffWork: daemonCtx.cutOffWork,
      isUnattended: daemonCtx.isUnattended,
      worksByItself: daemonCtx.worksByItself,
      subscribeSetting,
      started: () => daemonCtx.whenToolsReady([]),
      stopped: daemonCtx.daemonShutdownAbort.signal,
      assistantMachines: daemonCtx.assistantMachines,
      purchaseChats,
      changed: () => {
        messageSharing?.purchasesChanged();
        live.assistantPlace?.lookRest();
        auth.broadcastCustomEvent({ type: 'purchases.updated' }, { adminOnly: true });
      },
      tellOfBank: (bankAsks) => {
        auth.broadcastCustomEvent({ type: 'purchases.updated', bankAsks }, { adminOnly: true });
        channelBridge.dispatchScopedPush({
          title: BANK_ASKS_TITLE,
          body: bankAsks.text,
          data: { kind: 'needs-input', sessionId: bankAsks.sessionId },
          about: `bank:${bankAsks.windowId}`,
          requiredAnyScopes: ['admin'],
        });
      },
    }),
    onScheduleDue: channelBridge.handleScheduleDue,
    getTimeZone: () => live.ownerProfileStore?.get()?.timezone,
    onWatcherChanges: channelBridge.handleWatcherChanges,
    launchContractAttempt: async (req) => {
      if (live.daemonStopped || sink.isClosed()) {
        throw new Error('GoodVibes is stopping.');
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
    contractWorktreeProvisioner: {
      ...contractWorktreeProvisioner,
      removeWorktree: async (input) => {
        const chats = chatsIn(sink, input.worktreePath);
        if (!input.force) assertNobodyAtWork(daemonCtx, chats, input.worktreePath);
        try {
          await contractWorktreeProvisioner.removeWorktree(input);
        } finally {
          // The folder can be gone while its branch could not be deleted.
          if (!existsSync(input.worktreePath)) await goOnInProject(daemonCtx, chats, input.because);
        }
      },
    },
    resolveProjectPath: (projectId) => {
      const caller = requestPrincipalStorage.getStore();
      if (!isPrincipalAllowedProject(caller, projectId)) return undefined;
      return sink.getProject(projectId)?.path;
    },
    listProjects: () => sink.listProjects(),
    projectFolderOf: (sessionId) => projectFolderOf(sink, sessionId),
    textOfReply: (sessionId, turnId) => sink.textOfReply(sessionId, turnId),
    projectFolderFor: (folder) => projectFolderFor(sink, folder),
    resolveProject,
    projectOfSchedule: (from) => {
      const madeIn = from.projectId || from.sessionId === undefined ? undefined : sink.getSession(from.sessionId)?.projectId;
      return madeIn !== undefined && sink.getProject(madeIn)?.assistant ? madeIn : resolveProject(from);
    },
    defaultTriggerCwd: resolvePrimaryWorkspaceRoot,
    onContractsReady: (eng) => {
      live.contractsEngine = eng;
      if (!eng) return;
      eng.onChanged = (contractId) => { auth.broadcastCustomEvent({ type: 'contract.updated', contractId }); };
      eng.onNote = (sessionId, note) => {
        if (!sink.isClosed() && sink.getSession(sessionId)) engine.addNote({ sessionId, id: `refused_${randomUUID()}`, text: note, tone: 'error' });
      };
    },
    onBoardChanged: (projectId) => { auth.broadcastCustomEvent({ type: 'board.updated', projectId }); },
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
      // What the user has stopped is no news for them.
      if (eng) eng.onOwnRunOver = (run, workflow) => { if (run.status !== 'cancelled') tellAssistant([workflowThing(daemonCtx, run, workflow)]); };
    },
    whenToolsReady: (toolNames) => daemonCtx.whenToolsReady(toolNames),
    resolveWorkflowParentRunId: workflowRunOf,
    autoResumeInterruptedWorkflows: true,
    getEmbeddingProvider: resolveEmbeddingProvider,
    getProjectRoot: () => {
      const caller = requestPrincipalStorage.getStore();
      const projects = projectsToWorkIn(sink.listProjects().filter((p) => isPrincipalAllowedProject(caller, p.id)));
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
      if (svc && managedPolicy?.limits?.allowRemoteAccess !== false) {
        void svc.manager.openAtStart(sink.getSetting<boolean>('cloudflare.autoStart', false) === true).catch(() => {});
      }
    },
    onChannelsReady: (mgr) => {
      live.channelManager = mgr;
      copiedHome.has('channels', mgr && channelsOf(mgr));
      if (!mgr) {
        messageSharing?.purchasesChanged();
        return;
      }
      mgr.onChanged = () => {
        auth.broadcastCustomEvent({ type: 'channels.updated' }, { adminOnly: true });
        copiedHome.changed();
      };
      channelReplies.sendWaiting();
    },
    writesByItselfTo: () => [...new Set([...chosenChannels(live, false), ...chosenChannels(live, true)])],
    onSchedulesReady: (schedules) => {
      schedulesThere = schedules;
      copiedHome.has('schedules', schedules && schedulesOf(schedules));
      forgetSchedules();
    },
    onSchedulesChanged: () => {
      copiedHome.changed();
      forgetSchedules();
    },
    onWatchersReady: (reg) => {
      live.watchersRegistry = reg;
      copiedHome.has('watchers', reg && watchersOf(reg));
    },
    onHooksReady: (eng) => { live.hooksEngine = eng; },
    onHookWarning: daemonCtx.showHookWarning,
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
    chatsOfCalls: chatsOfCalls(daemonCtx),
    onSshRuns: (areRunning) => {
      live.areSshCommandsRunning = areRunning;
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: SSH_RUNS_CHANGED }, { adminOnly: true });
    },
    onMemoryReady: (h) => {
      live.memoryHandle = h;
      if (h) ensurePersistentTurnInjectionHistory();
    },
    onKnowledgeReady: (st) => {
      live.knowledgeStore = st;
      if (st) ensurePersistentTurnInjectionHistory();
    },
    onFound: (sessionId, found) => {
      const turnId = sink.getSession(sessionId)?.activeTurnId;
      // It only says what stood behind a reply, so a search doesn't fail because of it
      if (turnId) void daemonCtx.getTurnInjectionHistory().then((history) => history.addFound(sessionId, turnId, found)).catch(() => {});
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
    nameOverRelay: () => {
      const name = sink.getSetting<unknown>('remote.relayLabel', null);
      return typeof name === 'string' ? name : undefined;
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
    isStepUpRequired: () => resolveEffectiveStepUpScope(sink) !== 'off',
    onClusterReady: (svc: ClusterService | null) => {
      authoritySync.detachClusterTransportBridge();
      live.clusterService = svc;
      daemonCtx.clusterBridges?.onClusterReady(svc);
      if (svc) {
        authoritySync.attachClusterTransportBridge(svc);
        authoritySync.applyClusterStateToLocal();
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
      const localUrl = `http://${connectableHost(host)}:${boundPort}`;
      const localWsUrl = `ws://${connectableHost(host)}:${boundPort}/ws`;
      const clusterStatus = live.clusterService?.group.getStatus() ?? null;
      const powerStatus = live.powerManager ? live.powerManager.status() : null;
      const routes: Array<{
        readonly id: string;
        readonly label: string;
        readonly url: string;
        readonly wsUrl?: string | undefined;
        readonly kind: 'local' | 'cluster-node' | 'peer-link';
        /** Missing for a linked computer: nobody knows whether it is on until it is called. */
        readonly online?: boolean;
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
    whyNoWebApp: () => whyNoWebApp(options.webDistDir),
    // What they may do can be different now.
    onDevicesOfGroup: () => { auth.invalidateAuthCache(); },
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
      if (p.kind === 'owner') {
        return {
          kind: 'owner',
          ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
        };
      }
      if (p.kind === 'device') {
        return {
          kind: 'device',
          deviceId: p.deviceId,
          scopes: p.scopes,
          ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
        };
      }
      // Map guest & OIDC/SSO user principals to a non-owner device descriptor with isolated key
      // so passkeys (`stepup.credentials.*`) and module guards NEVER share `'owner'` identity!
      return {
        kind: 'device',
        deviceId: toPrincipalKey(p),
        scopes: p.kind === 'user' && p.role === 'admin' && p.workspaceIds === undefined ? ['admin'] : ['session:read'],
        ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
      };
    },
    onTriggersReady: (eng) => { live.triggersEngine = eng; },
    onCiWatchReady: (svc) => {
      live.ciWatchService = svc;
      copiedHome.has('checks', svc && checksOf(svc));
      if (!svc) return;
      const forgetChecks = (): void => forgetServices(CI_WATCH_NODE_PREFIX, (id) => svc.get(id) !== undefined);
      svc.onEnded = () => {
        copiedHome.changed();
        forgetChecks();
      };
      forgetChecks();
    },
    decisionLog: () => decisionLog,
    onOwnerProfileReady: (st) => { live.ownerProfileStore = st; },
    readSetting: (key) => sink.getSetting<unknown>(key, undefined),
    writeSetting: (key, value) => { sink.setSetting(key, value); },
    unsetGone: daemonCtx.unsetGone,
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
    isRemoteAccessOn: () => isRemoteAccessOn(daemonCtx),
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
        title: 'Memories looked through',
        body: formatted,
        about: 'memories',
        requiredAnyScopes: ['admin'],
      });
    },
    onEmailTriageNotice: (notice) => {
      if (live.daemonStopped || sink.isClosed()) return;
      return mailNotices.arrived(notice);
    },
    onEmailAccounts: (accounts, inSettings) => mailNotices.accountsChanged(accounts, inSettings),
    onMailsChanged: () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'mail.updated' }, { adminOnly: true });
    },
    onMailCameIn: (mail) => tellAssistant([mailThing(mail)]),
    onMailFilesReady: (openings) => { live.mailFiles = openings; },
    onCalendarChanged: () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'calendar.updated' }, { adminOnly: true });
    },
    onCalendarNews: (news) => tellAssistant(news.map(calendarThing)),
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
    onOutsideKeys: (listener) => {
      live.outsideKeyListeners.add(listener);
      return () => live.outsideKeyListeners.delete(listener);
    },
    messageSharing,
    onOccasionDue: (due, reminders) => {
      if (live.daemonStopped || sink.isClosed()) return;
      const devices = channelBridge.dispatchScopedPush({
        title: due.length === 1 ? 'A date is coming up' : `${due.length} dates are coming up`,
        body: due.map(reminderText).join(' '),
        data: { kind: 'occasion-due' },
        about: `dates:${reminders}`,
        requiredAnyScopes: ['admin'],
      });
      tellAssistant(due.map((date) => dateThing(date, devices > 0)));
    },
    onDateReminders: (reminders) => { live.dateReminders = reminders; },
    assistant: assistantOptions({ daemon: daemonCtx, begin: turnPipeline.spawnDelegatedSession, tellDevices: channelBridge.dispatchScopedPush, channelReplies }),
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
    shareList: daemonCtx.shareList,
    projectHere: daemonCtx.projectHere,
    isNeverRun: (command, workspaceRoot, stop) => policy.checkNeverRunAside(command, workspaceRoot, stop),
    isProgramNeverRun: (path) => policy.checkNeverRun(path) !== undefined,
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
  readonly previewGates: PreviewGates;
  readonly fleet: FleetCoordinator;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly sessionScopeLookup: SessionScopeLookup;
  readonly buildJevEvaluator: DaemonContext['buildJevEvaluator'];
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly refreshEmbeddingProviders: () => void;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
  readonly requireGitOsContainment: () => boolean;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly resolvePtyCallerContext: () => PtyAccessContext | undefined;
  readonly outsidePrograms: OutsidePrograms;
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
    previewGates,
    fleet,
    sessionMutationLocks,
    sessionScopeLookup,
    buildJevEvaluator,
    refreshJudgmentAndCalibration,
    refreshEmbeddingProviders,
    refreshEmbeddingProvidersAsync,
    requireGitOsContainment,
    resolveSessionCwd,
    resolvePtyCallerContext,
    outsidePrograms,
  } = deps;

  const keysFromEnvironment = () => namesInEnvironment({ nativeDriver, pluginHost: daemonCtx.pluginHost, github, sink });

  // Core kernel RPC module composed from cohesive domain submodules
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'Chats and Projects',
      version: '4.7.1',
      kind: 'core',
      description: 'Your projects and chats, the programs and models that work in them, approvals and settings',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      const monitoredCtx = daemonCtx.rpcBudgetMonitor.wrapModuleContext(ctx);
      registerSessionRpcs(monitoredCtx, daemonCtx);
      registerProviderRpcs(monitoredCtx, daemonCtx, undefined, keysFromEnvironment);
      registerConnectionRpcs(monitoredCtx, daemonCtx.connections);
      registerAgentModelRpcs(monitoredCtx, daemonCtx);
      registerAgentCopyRpcs(monitoredCtx, daemonCtx);
      registerDecisionModelRpcs(monitoredCtx, daemonCtx);
      registerConversationRpcs(monitoredCtx, daemonCtx);
      registerProgramSignInRpcs(monitoredCtx, daemonCtx);
      registerProgramAccountRpcs(monitoredCtx, daemonCtx);
      registerSystemRpcs(monitoredCtx, daemonCtx);
      registerAllowedOriginRpcs(monitoredCtx, daemonCtx);
      registerDeviceAddressRpc(monitoredCtx, daemonCtx);
      registerMachineRpcs(monitoredCtx, daemonCtx);
      registerUsageRpcs(monitoredCtx, daemonCtx);
      registerCopiedHomeRpcs(monitoredCtx, daemonCtx.copiedHome);
      daemonCtx.handoffV2?.registerRpcs(monitoredCtx);
      daemonCtx.shareAndRooms?.registerRpcs(monitoredCtx);
      daemonCtx.oidcAuth?.registerRpcs(monitoredCtx);
      registerExecutionRpcs(monitoredCtx, daemonCtx);
      daemonCtx.execution?.startSuspensionWakeupMonitor();
    },
  });

  await registry.register(coreModule);
  const useChangedKeys = (names: readonly string[]): void => {
    for (const name of names) {
      for (const listener of live.secretListeners) listener(name);
      daemonCtx.execution?.onSecretChanged(name);
    }
    policy.setJevEvaluator(buildJevEvaluator());
    nativeDriver?.providerHealth.clearAll();
    refreshEmbeddingProviders();
    // What it leads to can be another one by now. The others stay as they are.
    void secrets.warmExternalRefsAsync([...names], process.env, { bypassCache: true })
      .then(async () => {
        await refreshJudgmentAndCalibration();
        await refreshEmbeddingProvidersAsync();
      })
      .catch(() => {});
  };
  const shared = daemonCtx.sharedLists.share(sharedKeys(secrets, useChangedKeys, daemonCtx.sharedLists.placeOfKey));
  secrets.onChanged = () => shared.changed();
  await registry.register(createSecretsModule(secrets, {
    onChange: (changedKey) => useChangedKeys([changedKey]),
    namesInEnvironment: keysFromEnvironment,
  }));
  const rawVcsGitModule = createVcsGitModule({
    requireOsContainment: requireGitOsContainment,
    trustOf: (cwd) => {
      const folder = sink.getWorkspaceTrust(cwd) === 'unknown' ? projectFolderFor(sink, cwd) : cwd;
      return { folder, isTrusted: sink.isWorkspaceTrusted(folder) };
    },
    isSandboxOff: daemonCtx.isSandboxOff,
    forgeAddresses: () => forgeAddresses(secrets),
    nextCheckpointNumber: (sessionId) => sink.nextCheckpointNumber(sessionId),
    foldersOfChat: (sessionId) => daemonCtx.execution?.checkpointFoldersOf(sessionId),
    onWorktreeRemoved: () => { void daemonCtx.codeIndexes.removeGone().catch(() => {}); },
    chatsAtWorkIn: (folder) => atWorkOf(daemonCtx, chatsIn(sink, folder)),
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
                  if (caller && !isAdminPrincipal(caller)) throw notAllowed(whyNot(caller));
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
                  const find = async (): Promise<WayBack<RollbackSyncResult>> => {
                    const expectedCwd = resolveSessionCwd(sessionId);
                    const gitOptions = { requireOsContainment: (): boolean => policy.requiresOsContainment() };
                    const sessionWsCtx = daemonCtx.execution?.getSessionWorkspaceContext(sessionId);
                    const sessionFolders = resolveSessionGitFolders([
                      ...(expectedCwd ? [expectedCwd] : []),
                      ...(sessionWsCtx?.attachedRoots ?? []).filter((r) => r.readOnly !== true).map((r) => r.worktreePath ?? r.path),
                    ]);
                    const requestedDirs = rawCwd ? await resolveCheckpointFolders(rawCwd, sessionFolders, gitOptions) : [];
                    if (requestedDirs.length === 0) throw notAllowed('The chat doesn\'t work in that folder.');
                    await daemonCtx.checkpointLists.look(sessionId);
                    const trackedCp = checkpointOf(sink, sessionId, (c) => c.id === checkpointId && c.commitSha.toLowerCase() === commitSha);
                    const checkpointDirs = trackedCp.repoPath
                      ? await resolveCheckpointFolders(trackedCp.repoPath, sessionFolders, gitOptions)
                      : requestedDirs;
                    if (checkpointDirs.length === 0) {
                      throw notAllowed(`This checkpoint is of a folder that the chat doesn't work in any more: ${trackedCp.repoPath ?? rawCwd}`);
                    }
                    const restoreDirs = checkpointDirs.filter((dir) => requestedDirs.some(
                      (asked) => asked === dir || asked.startsWith(`${dir}/`) || dir.startsWith(`${asked}/`),
                    ));
                    if (restoreDirs.length === 0) throw notAllowed('This checkpoint is of another folder.');
                    const putBack = async (options: PutBackOptions): Promise<RollbackSyncResult> => {
                      if (restoreDirs.length === 1) return restoreHiddenCheckpoint({ ...options, cwd: restoreDirs[0]!, checkpoint: trackedCp });
                      // A checkpoint of 4.3.0 can cover several folders of the session: they are put back together or not at all.
                      const group = await restoreMultiRepoCheckpointGroup({
                        ...options,
                        groupId: trackedCp.groupId ?? trackedCp.id,
                        entries: restoreDirs.map((cwd) => ({ cwd, checkpoint: trackedCp })),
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
                    return { checkpoint: trackedCp, putBack };
                  };
                  const askedTurns = rec?.['rollbackTurns'];
                  const asked = {
                    forceFilesystemOnly: rec?.['forceFilesystemOnly'] === true,
                    ...(typeof askedTurns === 'number' && Number.isInteger(askedTurns) && askedTurns > 0 ? { rollbackTurns: askedTurns } : {}),
                  };
                  return sanitizeGitResult(await withKeyedLock(sessionMutationLocks, sessionId, () => goBackInChat(daemonCtx, sessionId, asked, find)));
                },
              });
            },
          }),
      },
      (method) => method.startsWith('git.'),
    ),
  );
  await registry.register(
    containment.wrapModuleWithWorkspaceContainment(
      afterKeys(createForgeGitHubModule(github), () => fetchKeys(secrets, READ_AT_ONCE.github)),
      (method) => method === 'github.commit' || method === 'github.push',
    ),
  );
  await registry.register(
    containment.wrapModuleWithWorkspaceContainment(
      createPtyModule(pty, { resolveCallerContext: resolvePtyCallerContext }),
      () => true,
    ),
  );
  await registry.register(createPreviewModule(preview, {
    open: (asked) => previewGates.open(asked, requestLoginStorage.getStore()),
    openPlace: (asked) => previewGates.openPlace(asked, requestLoginStorage.getStore()),
    openHere: () => previewGates.openHere(),
  }));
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
          if (reg.method === 'fleet.list' || reg.method === 'fleet.inspect') {
            ctx.registerRpc({
              ...reg,
              handler: (input, call) => {
                if (!isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) outsidePrograms.lookBeside();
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
  const allowedPlugins = pluginsAllowedByManagedPolicy(managedPolicy);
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
      const made: GoodVibesModule[] = [];
      try {
        // Another machine of the group may have it switched on here at the same moment.
        await registry.ensureRegistered(modId, () => {
          const mod = createContainedOptInModule(entry);
          made.push(mod);
          return mod;
        });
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
          for (const mod of made) await mod.dispose?.();
        } catch {
          // best-effort cleanup of partially initialized module handles/services
        }
        if (modulesBefore.includes(modId) && !isOutside(err)) throw new ModuleStartError(entry.manifest.name, safeErr);
      }
    }
  }
}
