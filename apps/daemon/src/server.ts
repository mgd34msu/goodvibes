import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, rmSync, statSync, watch } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  acpSelection,
  ASSISTANT_CHAT_ID,
  firstChars,
  isSpeechSetting,
  isSwitchOn,
  keyHoldReason,
  LOOK_FOR_UPDATES,
  MAY_ONLY,
  notAllowed,
  PLUGIN_LOGGED,
  PLUGIN_STATUS,
  PROGRAM_NAMES,
  RefusedError,
  SCHEDULES_AND_WATCHERS,
  unrefTimer,
  type DriverId,
  type PluginStep,
  type ProjectRecord,
  type RpcOutcome,
  type SessionRecord,
  type SharedListHandle,
  type ShareList,
} from '@goodvibes/contracts';
import { ProgramSetups, stopLeftoverPrograms } from '@goodvibes/driver-core';
import type { DecisionRouterTier } from '@goodvibes/driver-native';
import { PausedSessions, type FleetCoordinator } from '@goodvibes/fleet';
import { GitHubForgeService, GitHubWebhookDeduplicator } from '@goodvibes/forge-github';
import { OWNER_ANSWERS, SqliteDecisionLog } from '@goodvibes/judgment';
import {
  acquireHomeSingleWriterLock,
  ChangeNotice,
  clearWaiting,
  CORE_MIGRATIONS,
  EventSink,
  followComputerZone,
  importedHome,
  KernelWsHub,
  ModuleRegistry,
  noteAwaited,
  SessionEngine,
  sweepStaleWebSocketOutboxes,
  whyItWaits,
  type WayOut,
} from '@goodvibes/kernel';
import type { TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import type { SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import {
  ExposureTracker,
  isDriverAllowedByManagedPolicy,
  loadAllActiveCalibrationRecords,
  loadManagedPolicy,
  notInManagedPolicy,
  parseManagedPolicyObject,
  PolicyGate,
  stripCalibratedBands,
  type GateCalibrationRecord,
  type ManagedPolicy,
} from '@goodvibes/policy';
import { PreviewRegistry } from '@goodvibes/preview';
import { PtyManager, type PtyAccessContext } from '@goodvibes/pty';
import { CardMaterialRedactor, goOnAfterErrors, hideInLogs, redactLocalText } from '@goodvibes/redaction';
import {
  chmodPrivateFile,
  createContainedKeychainRunner,
  ensurePrivateDir,
  finishChanges,
  hasOsContainmentBackend,
  isDiskFull,
  isSandboxBeingTried,
  markWhatIsStarted,
  removeUnfinishedFiles,
  sessionFolder,
  setTrustedFolderCheck,
  shortenCrashFile,
  StandInFolders,
  untilSandboxIsKnown,
  verifyHomeCustody,
  whyNoRoom,
  writeFileAtomic,
} from '@goodvibes/sandbox';
import {
  clearBackupLeftovers,
  EncryptedSecretsStore,
  KeyOutOfReachError,
  SecretStoreUnreadableError,
  VaultShutError,
  type KeychainWait,
} from '@goodvibes/secrets';
import {
  McpToolPinStore,
  ToolRegistry,
  type CoreToolDefinition,
} from '@goodvibes/tools-core';
import { pruneOrphanManagedWorktrees } from '@goodvibes/vcs-git';
import {
  bindDualStackLoopbackCallbackServer,
  buildDefaultExportRedactionContext,
  createDaemonAuthManager,
  createSessionScopeLookup,
  createWorkspaceContainmentTools,
  isLoopbackHostName,
  isPrincipalAllowedProject,
  isValidWildcardOriginPattern,
  needsLocalAddress,
  ownBrowserOrigins,
  requestPrincipalStorage,
  toPrincipalKey,
  type SessionScopeLookup,
} from './auth-principals.ts';
import { AgentChats } from './agent-chats.ts';
import { AnswersAhead } from './call-speculative-answers.ts';
import { AnswersInCalls } from './call-answers.ts';
import { connectAgents } from './assistant-agents.ts';
import { AssistantBrowsers } from './assistant-browsers.ts';
import { AssistantCards } from './assistant-cards.ts';
import { ARRIVED_CALL, chosenChannels } from './assistant-channels.ts';
import { isForAssistant, placeOfAssistantCall } from './assistant-chat-calls.ts';
import { isOnlyShown } from './assistant-chat-copy.ts';
import { GroupAssistant } from './assistant-machines.ts';
import { assistantTeller } from './assistant-sources.ts';
import { BootRollbackCoordinator, BootRollbackTriggeredError } from './boot-rollback.ts';
import { createDaemonAuthoritySync } from './daemon-authority-sync.ts';
import {
  acpAgentsOf,
  attachDistributedAndExecutionServices,
  canonicalizeWorktreePath,
  createDaemonAutoUpdater,
  createDaemonBootTimer,
  createDaemonDrivers,
  createDaemonEmbeddingController,
  createDaemonFleetCoordinator,
  createSessionProvenanceTracker,
  createSubscriptionFlowTracker,
  DAEMON_VERSION,
  isExecutionReservedHttpPath,
  validateExplicitDaemonToken,
} from './daemon-boot.ts';
import { createDaemonRpcBudgetMonitor } from './daemon-perf.ts';
import { settleAfterImport } from './backup-import-settlement.ts';
import { ChannelReplies } from './channel-replies.ts';
import { CheckoutUpdate } from './checkout-update.ts';
import { commandFolder } from './session-command-cwd.ts';
import { Connections, isOwnName, savedEndpoints } from './connections.ts';
import { RENEWED_BY_ITSELF } from './persistent-credentials.ts';
import { CopiedHomeState } from './cloned-install.ts';
import { CodeIndexes } from './code-indexes.ts';
import { DecisionModel } from './decision-model.ts';
import { letGoOfFormerAccounts, takeOverSecretsOfNamedAccounts } from './legacy-account-migration.ts';
import { FormerKeys } from './legacy-provider-key-migration.ts';
import { FormerSummaries } from './legacy-summary-migration.ts';
import { resolveTurnDriver } from './turn-driver.ts';
import { isUnanswered } from './unanswered-turn-error.ts';
import { DAEMON_MIGRATIONS, runDaemonMigrations } from './daemon-migrations.ts';
import { applyEventRetentionPolicyFromSettings, startDaemonIdleMaintenanceTimer } from './daemon-storage.ts';
import { createDaemonChannelBridge } from './daemon-channel-bridge.ts';
import type {
  ActiveDriverSessionEntry,
  ActiveMcpToolCallContext,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
  ManagedPolicySummary,
  McpClientEntry,
  McpServerConnectionState,
  OptInModuleEntry,
  PendingMcpOAuthFlow,
  RunningDaemon,
} from './daemon-context.ts';
import {
  assertManagedPolicyAllowsOptInModule,
  autoLoadEnabledOptInModules,
  createContainedOptInModuleFactory,
  createContractWorktreeTools,
  expectModulesLoad,
  populateOptInCatalog,
  registerCoreAndBuiltinModules,
  runningOptInModules,
} from './daemon-module-loader.ts';
import {
  cleanupFailedStartup,
  createDaemonStopper,
  createEmptyCleanupRefs,
} from './daemon-shutdown.ts';
import { NoRoomForCopyError } from './database-backup.ts';
import { FailedModules, whyMissing } from './module-start-failures.ts';
import { FinishedTurns } from './conversation-completion.ts';
import { forgeAddresses } from './forge-addresses.ts';
import { goBack, leaveEntryToVersionBefore } from './update-rollback.ts';
import { getReadyForPages, isSignInByItselfOn } from './http/loopback-uid.ts';
import { createDaemonHttpRouter } from './http-router.ts';
import { CheckpointLists } from './checkpoint-lists.ts';
import { CutOffWork } from './interrupted-work-resume.ts';
import { DeviceNotices } from './device-notices.ts';
import { DeviceRequests } from './device-requests.ts';
import { createAskDeviceTool } from './device-tool.ts';
import { hasConversation } from './driver-reopen.ts';
import { DriverStatuses } from './driver-statuses.ts';
import { createForgeTools } from './forge-tools.ts';
import { IdleDriverSessions } from './idle-driver-sessions.ts';
import { IntoReplies } from './mid-reply-messages.ts';
import { LeftCalls } from './background-call-recovery.ts';
import { LentDevices } from './agent-device-grants.ts';
import { AgentModels, isOfAgentModels } from './agent-models.ts';
import { ModelChoices } from './model-choices.ts';
import { storedContextEdits } from './model-conversation.ts';
import { logProblem } from './log-problem.ts';
import { ModuleStartError } from './module-start-error.ts';
import { NewerDataError, newerVersionIn } from './newer-version-data.ts';
import { NextMessages } from './next-message-suggestion.ts';
import { forgetOldDecisions } from './decision-log-cleanup.ts';
import { OwnTurns } from './unprompted-turns.ts';
import { OutsidePrograms } from './external-agent-processes.ts';
import { OwnChoices } from './machine-local-settings.ts';
import { notSent, PassedMessages } from './assistant-message-relay.ts';
import { ProgramActivities } from './program-activity.ts';
import { ProgramAccounts } from './program-accounts.ts';
import { ProgramAdditions } from './program-conversation-sync.ts';
import { ProgramConversations } from './program-conversations.ts';
import { ProjectStands } from './project-sync-status.ts';
import { ProgramServers } from './program-servers.ts';
import { createEmptyOptInRuntimes } from './opt-in-ports.ts';
import { createDaemonJudgmentTools } from './judgment-wiring.ts';
import { KeptDatabases, makeReadable, whatIsKept } from './database-downgrade.ts';
import { mainDatabase, otherDatabases } from './database-registry.ts';
import { KnownProjects } from './project-registry.ts';
import { createDaemonMcpManager } from './mcp-manager.ts';
import { PageContexts } from './mcp-pages.ts';
import { nameChats } from './chat-names.ts';
import { PendingModelMessages } from './pending-model-messages.ts';
import { PhoneCommandStore } from './phone-command-store.ts';
import { isOfPinnedModels } from './pinned-models.ts';
import { DaemonPluginHost } from './plugin-loader.ts';
import { PreviewGates } from './preview-gates.ts';
import { overTailscale } from './preview-over-tailscale.ts';
import { PreviewPipes } from './preview-pipes.ts';
import type { PreviewTunnelSession } from './preview-tunnel.ts';
import { mayKnowComputer } from './principal-isolation.ts';
import { ProjectPlaces } from './moved-project-folders.ts';
import { messageAfterHooks, TextsForNextMessage } from './hook-answers.ts';
import { refusedByHook, refusedByPlugin } from './hook-refusal.ts';
import { createDaemonRelayManager } from './relay-reachability.ts';
import { LISTS_OF_SETTINGS } from './remote-origins.ts';
import { resolveDefaultRollbackTargets } from './rollback-targets.ts';
import { extractManagedAllowedPlugins } from './rpc-plugin-admin.ts';
import { RunningHooks } from './running-hooks.ts';
import { carryHomeAssistantAddress } from './transactional-key-save.ts';
import { keepLargeFiles, SMALL_FILE_CHARS } from './tool-output-files.ts';
import { completeServiceEntry } from './service-entry.ts';
import { readServiceId } from './service-id.ts';
import { SharedChats } from './chat-replication.ts';
import { markedList, SharedLists } from './list-replication.ts';
import { WaysToMachines } from './machine-addresses.ts';
import { IS_STARTING, KEEPS_COPY, StartNotice } from './startup-status.ts';
import { isDaemonSupervised, resolveGoodVibesV4Home } from './supervisor-detection.ts';
import { TailscaleOrigins } from './tailscale-origins.ts';
import { TellingMap } from './observable-map.ts';
import { createDaemonTurnPipeline } from './turn-pipeline.ts';
import { clearUnfinishedWrites, noteWrittenFolders } from './stale-write-cleanup.ts';
import { DraftsOfDeletedChats } from './draft-cleanup.ts';
import { UnexpectedErrors } from './unexpected-errors.ts';
import { Updates } from './updates.ts';
import { DaemonUsageHistory } from './usage-history.ts';
import { noteVersionOfData } from './data-version.ts';
import { readPlan } from './checkout-integrity.ts';
import { isDatabaseLost, whyNoFolder, whyNotStarted } from './start-failure-reason.ts';
import { projectFolderOf, projectOfFolder } from './folder-project-lookup.ts';
import { SessionWaits } from './session-waits.ts';
import { WorkflowCalls } from './workflow-calls.ts';

export {
  DAEMON_MIGRATIONS,
  bindDualStackLoopbackCallbackServer,
  isValidWildcardOriginPattern,
  ownBrowserOrigins,
  resolveDefaultRollbackTargets,
  resolveGoodVibesV4Home,
};
export type { DaemonOptions, OptInModuleEntry, RunningDaemon };

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  try {
    return await start(options, true, options.start?.isNoted === true);
  } catch (err) {
    if (!(err instanceof ModuleStartError)) throw err;
    console.warn(`[goodvibes-daemon] ${err.message}. The version before cannot be brought back; continuing without the module`);
    return start(options, false, true);
  }
}

/**
 * With `mayGoBack`, a module that ran before an update and does not start brings the version before back. `isNoted` says
 * that `lifecycle.json` counts this start already.
 */
async function start(options: DaemonOptions, mayGoBack: boolean, isNoted: boolean): Promise<RunningDaemon> {
  const token = options.token !== undefined
    ? validateExplicitDaemonToken(options.token)
    : randomBytes(24).toString('hex');
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.checkStartOnly ? 0 : options.port ?? 4878;
  const clockNow = options.now ?? Date.now;
  const bootTimer = createDaemonBootTimer(clockNow);

  // Fail-closed OS-native ManagedPolicy load: throws ManagedPolicyError on malformed/unknown-key policy files.
  const managedPolicy: ManagedPolicy | null =
    options.managedPolicy !== undefined
      ? (options.managedPolicy === null ? null : parseManagedPolicyObject(options.managedPolicy))
      : options.managedPolicyPath !== undefined
        ? loadManagedPolicy({ policyPath: options.managedPolicyPath })
        : loadManagedPolicy();
  const allowThirdPartyPlugins = managedPolicy?.limits?.allowThirdPartyPlugins !== false;
  if (managedPolicy?.limits?.allowRemoteAccess === false && !isLoopbackHostName(host)) {
    throw new Error(`${notInManagedPolicy(managedPolicy, 'remote access')} GoodVibes can't listen on "${host}" here, only on an address of the computer itself, such as 127.0.0.1.`);
  }
  const hasOsContainment = (): boolean | Promise<boolean> => untilSandboxIsKnown()?.then(hasOsContainmentBackend) ?? hasOsContainmentBackend();
  const assertDriverAllowedByManagedPolicy = (driverId: DriverId): void => {
    if (!isDriverAllowedByManagedPolicy(driverId, managedPolicy)) {
      const nameOf = (id: DriverId): string => (id === 'native' ? "GoodVibes' own agent" : PROGRAM_NAMES[id]);
      const allowed = managedPolicy?.limits?.allowedDrivers?.map(nameOf) ?? [];
      throw new Error(
        `${notInManagedPolicy(managedPolicy, nameOf(driverId))} It allows ${allowed.length > 0 ? new Intl.ListFormat('en').format(allowed) : 'no agent at all'}.`,
      );
    }
  };
  const buildManagedPolicySummary = (): ManagedPolicySummary | null => {
    if (!managedPolicy) return null;
    return {
      organization: managedPolicy.organization,
      ...(managedPolicy.supportUrl !== undefined ? { supportUrl: managedPolicy.supportUrl } : {}),
      ...(managedPolicy.limits !== undefined ? { limits: managedPolicy.limits } : {}),
    };
  };

  bootTimer.startPhase('lockMs');
  const dataDir = options.dataDir ?? resolveGoodVibesV4Home();
  const custodyRefusal = verifyHomeCustody(dataDir);
  if (custodyRefusal) {
    throw new Error(custodyRefusal);
  }
  try {
    ensurePrivateDir(dataDir);
  } catch (err) {
    throw whyNoFolder(err, dataDir);
  }
  const postCreateCustodyRefusal = verifyHomeCustody(dataDir);
  if (postCreateCustodyRefusal) {
    throw new Error(postCreateCustodyRefusal);
  }
  markWhatIsStarted(dataDir);
  shortenCrashFile();

  const dbPath = options.dbPath ?? join(dataDir, 'goodvibes.db');
  const discoveryPath = join(dataDir, 'daemon.json');
  sweepStaleWebSocketOutboxes();
  StandInFolders.finishAbandoned();

  const cleanupRefs = createEmptyCleanupRefs();
  let serviceId: string | undefined;
  if (options.enforceSingleWriter !== false && dbPath !== ':memory:') {
    cleanupRefs.homeLock = acquireHomeSingleWriterLock(dataDir, { forService: true });
    options.start?.handOver();
    try {
      if (!options.checkStartOnly) {
        clearBackupLeftovers(dataDir);
        // What a service has left that was ended by force. Another process can have its number by now, and this one its port.
        removeUnfinishedFiles(dataDir);
        void finishChanges();
        clearWaiting(dataDir);
        rmSync(discoveryPath, { force: true });
        cleanupRefs.writtenFolders = noteWrittenFolders(dataDir);
        serviceId = readServiceId(dataDir);
      }
    } catch (err) {
      // For the next try, when there is room on the disk again.
      cleanupRefs.writtenFolders?.close();
      cleanupRefs.homeLock.release();
      throw err;
    }
  }
  bootTimer.endPhase('lockMs');

  const subscriptionFlows = createSubscriptionFlowTracker();
  const daemonShutdownAbort = new AbortController();

  // Shared live mutable handles for opt-in & lifecycle services (always null when disabled; zero eager state!)
  const live: DaemonLiveServices = {
    hooksEngine: null,
    contractsEngine: null,
    skillsRegistry: null,
    memoryHandle: null,
    knowledgeStore: null,
    observeService: null,
    remoteAccessService: null,
    relayReachabilityController: null,
    clusterService: null,
    cloudflareService: null,
    channelManager: null,
    peerLinksStore: null,
    triggersEngine: null,
    workflowsEngine: null,
    ciWatchService: null,
    watchersRegistry: null,
    ownerProfileStore: null,
    powerManager: null,
    activeBrowserHandle: null,
    activePaymentsHandle: null,
    voice: null,
    mailFiles: null,
    dateReminders: null,
    assistant: null,
    assistantPlace: null,
    assistantWork: null,
    assistantHandoff: null,
    assistantAgents: null,
    assistantBrowsers: null,
    pendingModelMessages: null,
    areSshCommandsRunning: false,
    optInRuntimes: createEmptyOptInRuntimes(),
    secretListeners: new Set(),
    outsideKeyListeners: new Set(),
    currentJudgmentPort: undefined,
    currentDecisionTarget: undefined,
    hub: null,
    daemonStopped: false,
    activeTurnCount: 0,
    mcpConfigGeneration: 0,
  };

  let bootRollbackRef: BootRollbackCoordinator | undefined;
  /** A trial start and one that keeps nothing never bring the version before back. */
  const isCounted = dbPath !== ':memory:' && !options.checkStartOnly;
  /** Whether an error already tells a person all there is to know. */
  const saysItself = (err: unknown): boolean =>
    err instanceof BootRollbackTriggeredError || err instanceof NewerDataError || err instanceof NoRoomForCopyError
    || err instanceof KeyOutOfReachError || err instanceof VaultShutError;
  const isNonRollbackStartupError = (err: unknown): boolean => {
    // Another version could not open the vault either.
    if (saysItself(err) || err instanceof SecretStoreUnreadableError || isDiskFull(err)) return true;
    if (!err || typeof err !== 'object') return false;
    const rec = err as { code?: unknown; name?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : '';
    const name = typeof rec.name === 'string' ? rec.name : '';
    const msg = typeof rec.message === 'string' ? rec.message : '';
    if (
      code === 'EADDRINUSE'
      || code === 'EADDRNOTAVAIL'
      || code === 'EACCES'
      || code === 'HOME_LOCK_BUSY'
      || name === 'HomeLockBusyError'
    ) {
      return true;
    }
    return /EADDRINUSE|address already in use|Failed to start server\. Is port \d+ in use/i.test(msg);
  };

  /** Has the next start go back, and says so; not when there is nothing to go back to. */
  let noteGoingBack: ((err: ModuleStartError | NoRoomForCopyError) => Promise<string | undefined>) | undefined;

  let saidWaiting: string | undefined;
  /** Says wherever a person may look for what the start waits. */
  const sayWaiting = (why: string, wayOut?: WayOut): void => {
    if (why === saidWaiting) return;
    saidWaiting = why;
    cleanupRefs.homeLock?.noteService('waiting', why, wayOut);
    const all = whyItWaits(dataDir, { why, wayOut }) ?? why;
    console.warn(`[goodvibes-daemon] ${all}`);
    if (cleanupRefs.startNotice) cleanupRefs.startNotice.message = all;
    else cleanupRefs.startNotice = new StartNotice(host, requestedPort, all);
  };

  try {
    // Beside the rest: whatever needs the sandbox waits for it, and the start itself doesn't.
    void untilSandboxIsKnown();
    const bootRollback = new BootRollbackCoordinator({
      dataDir,
      currentVersion: DAEMON_VERSION,
      targets: resolveDefaultRollbackTargets(options, dataDir),
      ...(dbPath !== ':memory:' ? { dbPath } : {}),
      isStartNoted: isNoted,
      runningModules: () => runningModules(),
    });
    bootRollbackRef = bootRollback;
    const checkout = options.checkout ? new CheckoutUpdate(options.checkout) : undefined;
    noteGoingBack = async (err) => {
      const versions = checkout ? await checkout.versionsOnTrial(dataDir) : { now: DAEMON_VERSION, before: bootRollback.versionToGoBackTo() };
      if (versions?.before === undefined) return undefined;
      const why = err.in(versions.now);
      bootRollback.noteUndo(why);
      return `${why.message}. ${versions.before} comes back with the next start.`;
    };
    let keptDatabases: KeptDatabases | undefined;
    if (dbPath !== ':memory:') {
      if (isCounted) {
        const noted = bootRollback.notedUndo();
        const { start } = options;
        const gone = start?.hasTriedToGoBack ? undefined : await goBack(dataDir, bootRollback, checkout, start && ((why, work) => start.mayWait((signal, onWaiting) => {
          onWaiting();
          sayWaiting(why);
          return work(signal);
        })));
        if (gone !== undefined) throw new BootRollbackTriggeredError(gone);
        if (noted) {
          console.warn(`[goodvibes-daemon] ${noted.message}. The version before could not be brought back; continuing with this one`);
          mayGoBack = false;
          try {
            bootRollback.dropNotedUndo();
          } catch {
            // The next start tries once more
          }
        }
        if (!isNoted) {
          try {
            bootRollback.recordBootAttempt();
            isNoted = true;
          } catch (attemptErr) {
            logProblem('The start could not be noted', attemptErr, dataDir);
          }
        }
      }
      // Before anything is changed: the copy from before the update of the later version would be gone, too.
      const usedBy = newerVersionIn(dataDir, dbPath);
      if (usedBy !== undefined) throw new NewerDataError(usedBy);
      // A trial start may be undone, so it leaves them alone.
      if (isCounted) keptDatabases = new KeptDatabases(mainDatabase(dbPath));
      // Capture a consistent pre-migration SQLite snapshot when upgrading versions or when pending
      // migrations will run, so binary rollback after a DB migration restores a matching DB schema.
      try {
        const coreLatestVersion = CORE_MIGRATIONS.length > 0 ? CORE_MIGRATIONS[CORE_MIGRATIONS.length - 1]!.version : 0;
        const daemonLatestVersion = DAEMON_MIGRATIONS.length > 0 ? DAEMON_MIGRATIONS[DAEMON_MIGRATIONS.length - 1]!.version : 0;
        await bootRollback.ensurePreMigrationDbBackup({
          coreLatestVersion,
          daemonLatestVersion,
          always: options.checkStartOnly,
          whileWriting: async (write) => {
            cleanupRefs.homeLock?.noteService('copying');
            console.warn(`[goodvibes-daemon] ${KEEPS_COPY}`);
            const notice = new StartNotice(host, requestedPort, KEEPS_COPY);
            cleanupRefs.startNotice = notice;
            await write();
            notice.message = IS_STARTING;
            cleanupRefs.homeLock?.noteService('starting');
          },
        });
      } catch (backupErr) {
        // Without the copy the update could not be undone.
        if (backupErr instanceof NoRoomForCopyError) throw backupErr;
        logProblem('The data could not be copied before the update', backupErr, dataDir);
      }
    }

    bootTimer.startPhase('vaultMs');
    const openVault = (wait?: KeychainWait): Promise<EncryptedSecretsStore> => EncryptedSecretsStore.open(dataDir, {
      keychainRunner: createContainedKeychainRunner(),
      needsKeyAtEveryStart: true,
      writesAside: true,
      ...(options.keyStorage !== undefined ? { keyStorage: options.keyStorage } : {}),
      ...(wait ? { wait } : {}),
    });
    const secrets = await (options.start
      ? options.start.mayWait((signal, onWaiting) => openVault({
        signal,
        onWaiting: (why, isLost) => {
          onWaiting();
          sayWaiting(why, isLost ? 'without-secrets' : undefined);
        },
      }))
      : openVault());
    if (saidWaiting !== undefined) {
      cleanupRefs.homeLock?.noteService('starting');
      if (cleanupRefs.startNotice) cleanupRefs.startNotice.message = IS_STARTING;
    }
    bootTimer.endPhase('vaultMs');
    cleanupRefs.secrets = secrets;
    bootTimer.startPhase('sqliteMs');
    // macOS adds `.local` to the name.
    const computer = hostname().replace(/\.local$/i, '');
    const sink = new EventSink(dbPath, { dataDir, serviceId, computerName: () => live.clusterService?.group.name ?? computer });
    setTrustedFolderCheck((folder) => sink.isWorkspaceTrusted(folder));
    cleanupRefs.sink = sink;
    const draftsOfDeletedChats = new DraftsOfDeletedChats(dataDir, serviceId);
    cleanupRefs.draftsOfDeletedChats = draftsOfDeletedChats;
    sink.subscribe(({ event }) => {
      if (event.type === 'session.deleted') draftsOfDeletedChats.forget(event.sessionId);
    });
    runDaemonMigrations(sink);
    noteVersionOfData(sink.db, DAEMON_VERSION);
    keptDatabases?.follow(sink.db, bootRollback.dbBackupOfThisUpdate());
    // Recover any sessions/outbox rows left stuck from an unclean prior crash
    const { cutOffTurns } = sink.recoverInterruptedWork();
    // It loads beside the rest of the start.
    if (!options.checkStartOnly) sink.startReading();
    const sharedCardRedactor = new CardMaterialRedactor();
    const secretValuesProvider = (): readonly string[] => [
      ...secrets.allSecretValuesForRedaction(),
      ...sharedCardRedactor.allLiveSecretValues(),
      ...(live.activePaymentsHandle && live.activePaymentsHandle.redactor !== sharedCardRedactor
        ? live.activePaymentsHandle.redactor.allLiveSecretValues()
        : []),
      ...(daemonCtxRef?.execution?.getAllSecretValues() ?? []),
    ];
    sink.setSecretValuesProvider(secretValuesProvider);
    hideInLogs(() => secrets.withServersShown([...secretValuesProvider(), ...(live.activePaymentsHandle?.typedAtBank() ?? [])]));
    applyEventRetentionPolicyFromSettings(sink, dataDir, secretValuesProvider);
    const exposure = new ExposureTracker({
      loadAll: () => sink.listExposures(),
      save: (sessionId, entry) => sink.saveExposure(sessionId, entry),
      copySession: (fromSessionId, toSessionId) => sink.copySessionExposure(fromSessionId, toSessionId),
      deleteSession: (sessionId) => sink.clearSessionExposure(sessionId),
    });
    if (keptDatabases) {
      for (const database of otherDatabases(dataDir)) {
        try {
          const done = makeReadable(database, bootRollback.laterVersion());
          if (done) console.warn(`[goodvibes-daemon] ${database.path} is from a later version. ${whatIsKept([done], DAEMON_VERSION)}`);
        } catch (err) {
          logProblem(`${database.path} could not be made ready`, err, dataDir);
        }
      }
    }
    const decisionsDbPath = join(dataDir, 'decisions.db');
    const decisionLog = new SqliteDecisionLog(decisionsDbPath);
    chmodPrivateFile(decisionsDbPath);
    chmodPrivateFile(`${decisionsDbPath}-wal`);
    chmodPrivateFile(`${decisionsDbPath}-shm`);
    cleanupRefs.decisionLog = decisionLog;
    bootTimer.endPhase('sqliteMs');

    let latestCalibrationRecords: readonly GateCalibrationRecord[] = loadAllActiveCalibrationRecords(dataDir);
    let latestCalibrationEndpoint: string | undefined;
    let policyRef: PolicyGate | null = null;
    const readCalibrationDiskFingerprint = (): string => {
      const files = [join(dataDir, 'calibration.json'), join(dataDir, 'gate-calibration.json')];
      return files
        .map((f) => {
          try {
            const st = statSync(f);
            return `${f}:${st.mtimeMs}:${st.size}`;
          } catch {
            return `${f}:missing`;
          }
        })
        .join('|');
    };
    let lastCalibrationDiskFingerprint = readCalibrationDiskFingerprint();
    const { buildJevEvaluator, buildJevEvaluatorAsync, computeDecisionDrift } = createDaemonJudgmentTools({
      dataDir,
      sink,
      secrets,
      decisionLog,
      live,
      secretValuesProvider,
      runningSince: () => cleanupRefs.engine?.runningSince(),
      onAnswering: (answers) => { cleanupRefs.engine?.noteModelAnswers(answers); },
      onAnswered: () => { cleanupRefs.engine?.noteModelAnswered(); },
      onCalibrationApplied: (records, endpoint) => {
        latestCalibrationRecords = records;
        latestCalibrationEndpoint = endpoint;
        lastCalibrationDiskFingerprint = readCalibrationDiskFingerprint();
        if (policyRef) {
          if (records.length === 0) {
            policyRef.updateCalibration({ record: null, records: [], endpoint });
          } else {
            policyRef.updateCalibration({ records, endpoint });
          }
        }
      },
    });
    const jevEvaluator = buildJevEvaluator();

    const rawSavedNeverRun = sink.getSetting<unknown>('permissions.neverRun', []);
    const savedNeverRun = Array.isArray(rawSavedNeverRun)
      ? rawSavedNeverRun.filter(
          (item): item is { id: string; pattern: string; label: string } =>
            Boolean(item)
            && typeof item === 'object'
            && typeof (item as Record<string, unknown>)['pattern'] === 'string'
            && ((item as Record<string, unknown>)['pattern'] as string).trim().length > 0
            && typeof (item as Record<string, unknown>)['id'] === 'string'
            && typeof (item as Record<string, unknown>)['label'] === 'string',
        )
      : [];
    const policy = new PolicyGate({
      exposure,
      jev: jevEvaluator,
      taintPort: live.currentJudgmentPort ? stripCalibratedBands(live.currentJudgmentPort) : undefined,
      neverRunPatterns: [],
      managedPolicy,
      calibrationRecords: latestCalibrationRecords,
      ...(latestCalibrationEndpoint !== undefined ? { calibrationEndpoint: latestCalibrationEndpoint } : {}),
      dataDir,
      ruleStore: {
        load: () => sink.listPermissionRules(),
        save: (rule) => sink.savePermissionRule(rule),
        revoke: (id) => sink.revokePermissionRule(id),
      },
      hostOf: (toolName, input) => tools.get(toolName)?.hostOf?.(input),
      needsUser: (toolName, input) => tools.get(toolName)?.needsUser?.(input) === true,
      actsOn: (toolName, input) => tools.get(toolName)?.actsOn?.(input),
      onModelFailure: () => {
        if (!live.daemonStopped) cleanupRefs.auth?.broadcastCustomEvent({ type: 'list.updated', list: 'decisionModel' });
      },
    });
    for (const entry of savedNeverRun) {
      try {
        policy.addNeverRunPattern(entry);
      } catch (err) {
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), secretValuesProvider());
        console.warn(`[goodvibes-daemon] Skipped invalid persisted permissions.neverRun pattern "${entry.id}": ${msg}`);
      }
    }
    policyRef = policy;
    const isSandboxOff = (): boolean => sink.getSetting<unknown>('safety.sandbox', true) === false && !policy.requiresOsContainment();
    // Until it is known whether there is a sandbox, nothing is done in a folder that leads somewhere else now.
    const projectPlaces = new ProjectPlaces(sink, dataDir, () => !sink.isClosed() && (isSandboxBeingTried() || hasOsContainmentBackend()) && !isSandboxOff());
    cleanupRefs.projectPlaces = projectPlaces;
    let judgmentRefreshChain: Promise<void> = Promise.resolve();
    const refreshJudgmentAndCalibration = (): Promise<void> => {
      const run = judgmentRefreshChain.then(async () => {
        if (live.daemonStopped || sink.isClosed()) return;
        const nextEval = await buildJevEvaluatorAsync();
        if (live.daemonStopped || sink.isClosed()) return;
        policy.setJevEvaluator(nextEval);
        const rawTaintPort = live.currentJudgmentPort ? stripCalibratedBands(live.currentJudgmentPort) : undefined;
        policy.setTaintPort(rawTaintPort, { endpoint: latestCalibrationEndpoint });
        if (latestCalibrationRecords.length === 0) {
          policy.updateCalibration({ record: null, records: [], endpoint: latestCalibrationEndpoint });
        } else {
          policy.updateCalibration({ records: latestCalibrationRecords, endpoint: latestCalibrationEndpoint });
        }
      });
      judgmentRefreshChain = run.then(() => undefined, () => undefined);
      return run;
    };
    const reloadCalibrationIfDiskChanged = async (): Promise<boolean> => {
      if (live.daemonStopped || sink.isClosed()) return false;
      const currentFp = readCalibrationDiskFingerprint();
      if (currentFp === lastCalibrationDiskFingerprint) return false;
      lastCalibrationDiskFingerprint = currentFp;
      await refreshJudgmentAndCalibration();
      return true;
    };
    if (dbPath !== ':memory:') {
      try {
        let keysLook: ReturnType<typeof setTimeout> | undefined;
        const calWatcher = watch(dataDir, (eventType, filename) => {
          if (live.daemonStopped || sink.isClosed()) return;
          // The terminal app stores and deletes keys of its own, and moves the file into its place. Of what is moved within
          // a millisecond only the first is told, mostly under another name, so the look comes shortly after the last.
          if (eventType === 'rename') {
            clearTimeout(keysLook);
            keysLook = setTimeout(() => { if (!live.daemonStopped) secrets.noticeOthers(); }, 50);
            unrefTimer(keysLook);
          }
          const name = typeof filename === 'string' ? filename : '';
          if (!name || name === 'calibration.json' || name === 'gate-calibration.json') {
            void reloadCalibrationIfDiskChanged().catch(() => {});
          }
        });
        calWatcher.on('error', () => {
          // Ignore transient fs.watch errors (e.g. ENOSPC / unmount) instead of crashing the daemon
        });
        unrefTimer(calWatcher);
        cleanupRefs.calibrationWatcher = calWatcher;
      } catch {
        // Best-effort fs.watch; `decision.calibration` and `calibration.reload` still perform on-demand mtime reload
      }
    }

    const pausedFleetSessions = new PausedSessions(sink);
    const engine = new SessionEngine(sink, policy, {
      isSessionPaused: (sessionId) => pausedFleetSessions.has(sessionId),
      mayBegin: (sessionId) => sessionId !== ASSISTANT_CHAT_ID || daemonCtxRef?.assistantMachines.isSure() !== false,
      pausedSessions: pausedFleetSessions,
      keepFiles: (sessionId, files) => files.flatMap((file) => keepLargeFiles(dataDir, sessionId, [file], SMALL_FILE_CHARS)),
      isUnanswered,
      deferOutboxDrain: true,
      skipUnregisteredOutboxKinds: true,
    });
    cleanupRefs.engine = engine;
    // The service may have stopped while the decision model did not answer.
    engine.endModelFailure();
    engine.setApprovalTruthCallback(({ decisionId, approved }) => {
      if (!decisionId) return;
      decisionLog.attach(decisionId, {
        kind: 'action',
        action: approved ? OWNER_ANSWERS.approved : OWNER_ANSWERS.denied,
      });
    });

    const tools = new ToolRegistry((sessionId) => projectFolderOf(sink, sessionId), (sessionId) => sessionFolder(sessionId, dataDir));
    const registeredOutboxKinds = new Set<string>();
    const registeredModuleHttpRoutes = new Set<string>();
    const registry: ModuleRegistry = new ModuleRegistry(sink, {
      toolBridge: {
        hasTool: (name) => tools.get(name) !== undefined,
        registerTool: (tool) => tools.registerModuleTool({ ...tool, execute: (input, ctx) => secrets.following(() => tool.execute(input, ctx)) }),
        unregisterTool: (name) => { tools.unregister(name); },
      },
      outboxBridge: {
        hasHandler: (kind) => registeredOutboxKinds.has(kind.trim()),
        registerHandler: (kind, handler, opts) => {
          const normalized = kind.trim();
          engine.registerOutboxHandler(normalized, async (row) => {
            await handler(row.payload);
          }, opts);
          registeredOutboxKinds.add(normalized);
        },
        unregisterHandler: (kind) => {
          const normalized = kind.trim();
          registeredOutboxKinds.delete(normalized);
          engine.unregisterOutboxHandler(normalized);
        },
        enqueueEffect: (kind, payload, opts) => engine.enqueueOutboxEffect(kind, payload, opts),
      },
      httpRouteBridge: {
        hasRoute: (method, path) => isExecutionReservedHttpPath(path) || registeredModuleHttpRoutes.has(`${method} ${path}`),
        registerRoute: (route) => {
          if (isExecutionReservedHttpPath(route.path)) throw new Error(`Reserved core HTTP path: ${route.path}`);
          registeredModuleHttpRoutes.add(`${route.method} ${route.path}`);
        },
        unregisterRoute: (method, path) => { registeredModuleHttpRoutes.delete(`${method} ${path}`); },
      },
      untilKept: (run) => secrets.following(run),
      placeOf: (method, params, call, key) => {
        if (!daemonCtxRef) return undefined;
        const answer = daemonCtxRef.assistantCards.answer(method, params, call) ?? live.assistantBrowsers?.answer(method, params, call)
          ?? daemonCtxRef.agentChats.answer(method, params, call, key);
        return answer ? { answer } : placeOfAssistantCall(sink, daemonCtxRef.assistantMachines, method, params, call, key, dataDir);
      },
      onListChanged: (list) => {
        if (live.daemonStopped) return;
        if (list === 'watchers') copiedHome.changed();
        if (list === 'browser') {
          live.assistantBrowsers?.note();
          live.assistantPlace?.lookRest();
        }
        const event = { type: 'list.updated', list };
        const named = list === 'machines' ? { ...event, computerName: sink.computerName() } : event;
        cleanupRefs.auth?.broadcastCustomEvent((principal) => (mayKnowComputer(principal) ? named : event));
      },
      whyMissing: (method) => whyMissing(method, optInMap.values(), failedBootModules, (id) => registry.has(id)),
    });
    cleanupRefs.registry = registry;

    const skillsDeltaTrackers = new Map<string, SkillsIndexDeltaTracker>();
    const skillsTurnOneRendered = new Set<string>();
    const skillsTurnOneIndex = new Map<string, string>();
    // Lazy TurnInjectionHistory: never run `mod_turn_injections` DDL at boot when both `mod-knowledge` and `mod-memory` are disabled!
    let inMemoryTurnInjectionHistory: TurnInjectionHistory | null = null;
    let persistentTurnInjectionHistory: TurnInjectionHistory | null = null;
    const hasPersistedTurnInjectionsTable = (): boolean => {
      try {
        const row = sink.db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_turn_injections'")
          .get();
        return Boolean(row);
      } catch {
        return false;
      }
    };
    const ensurePersistentTurnInjectionHistory = (): void => {
      if (!persistentTurnInjectionHistory && live.optInRuntimes.knowledge) {
        persistentTurnInjectionHistory = new live.optInRuntimes.knowledge.TurnInjectionHistory(sink.db);
      }
    };
    const getTurnInjectionHistory = async (): Promise<TurnInjectionHistory> => {
      let knowledgeRt = live.optInRuntimes.knowledge;
      if (!knowledgeRt) {
        const mod = await import('@goodvibes/mod-knowledge');
        knowledgeRt = {
          TurnInjectionHistory: mod.TurnInjectionHistory,
          buildTurnKnowledgeInjection: mod.buildTurnKnowledgeInjection,
        };
        live.optInRuntimes.knowledge = knowledgeRt;
      }
      if (live.knowledgeStore || live.memoryHandle || hasPersistedTurnInjectionsTable()) {
        if (!persistentTurnInjectionHistory) {
          persistentTurnInjectionHistory = new knowledgeRt.TurnInjectionHistory(sink.db);
        }
        return persistentTurnInjectionHistory;
      }
      if (!inMemoryTurnInjectionHistory) {
        inMemoryTurnInjectionHistory = new knowledgeRt.TurnInjectionHistory(null);
      }
      return inMemoryTurnInjectionHistory;
    };

    const sessionCwdCache = new Map<string, string>();
    const githubWebhookDeduplicator = new GitHubWebhookDeduplicator();
    const activeRemotePowerIds = new Map<string, string>();
    const activeSchedulePowerIds = new Map<string, string>();
    const activeClusterPowerIds = new Map<string, string>();
    const pendingContextEdits = storedContextEdits(sink);
    const textsForNextMessage = new TextsForNextMessage(sink);
    const activeMcpToolCallStorage = new AsyncLocalStorage<ActiveMcpToolCallContext>();
    const turnVirtualModelOverridesStorage = new AsyncLocalStorage<{
      readonly fallbackModels?: readonly string[] | undefined;
      readonly tierModels?: Partial<Record<DecisionRouterTier, string>> | undefined;
    }>();
    const pendingMcpOAuthFlows = new Map<string, PendingMcpOAuthFlow>();
    const phoneCommandStore = new PhoneCommandStore(sink.db, clockNow);
    const pairedDevice = (deviceId: string): boolean => {
      const device = live.remoteAccessService?.getDevice(deviceId) ?? undefined;
      return device !== undefined && device.revokedAt === undefined;
    };
    const lentDevices = new LentDevices(sink.db, pairedDevice, clockNow, () => {
      if (!live.daemonStopped) cleanupRefs.auth?.broadcastCustomEvent({ type: 'list.updated', list: 'devices' });
    });
    const deviceRequests = new DeviceRequests(phoneCommandStore, sink, live, clockNow, (deviceId, event) => {
      cleanupRefs.auth?.broadcastCustomEvent(event, { targetDeviceId: deviceId });
    });
    cleanupRefs.deviceRequests = deviceRequests;
    const deviceNotices = new DeviceNotices(sink, live, phoneCommandStore, clockNow);
    engine.registerOutboxHandler(deviceNotices.tryAgain.kind, deviceNotices.tryAgain.handler);
    const workflowCalls = new WorkflowCalls(live, sink);
    const sessionWaits = new SessionWaits(sink, (sessionId) => engine.isCutOffByPause(sessionId));
    const failedBootModules = new FailedModules(() => {
      const failedModules = failedBootModules.list((id) => optInMap.get(id)?.manifest.name ?? id);
      sink.setFailedModules(failedModules);
      auth.broadcastCustomEvent({ type: 'settings.failed_modules', failedModules }, { adminOnly: true });
    });
    const unexpectedErrors = new UnexpectedErrors(dataDir, DAEMON_VERSION, () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'list.updated', list: 'diagnostics' }, { adminOnly: true });
    });
    /** What is switched off. A module that was to start and could not is among those that failed, and is shown with the reason. */
    const tellModulesOff = (): void => {
      const isOn = new Set(getEnabledModules());
      const modulesOff = [...optInMap.keys()].filter((id) => !isOn.has(id) && !registry.has(id));
      sink.setModulesOff(modulesOff);
      auth.broadcastCustomEvent({ type: 'settings.modules_off', modulesOff });
    };
    const copiedHome = new CopiedHomeState(sink, (state) => {
      if (live.daemonStopped) return;
      sink.setCopiedHome(state);
      auth.broadcastCustomEvent({ type: 'settings.copied_home', ...(state ? { copiedHome: state } : {}) }, { adminOnly: true });
    });
    const activePreviewTunnels = new Set<PreviewTunnelSession>();
    cleanupRefs.activePreviewTunnels = activePreviewTunnels;
    const activeTurnPowerReasons = new Map<string, string>();
    const activeDriverSessions = new Map<string, ActiveDriverSessionEntry>();
    cleanupRefs.activeDriverSessions = activeDriverSessions;
    const idleDriverSessions = new IdleDriverSessions(
      activeDriverSessions,
      sink,
      (sessionId) => live.hub?.isSessionOpen(sessionId) === true,
      (sessionId) => { void programActivities.refresh(sessionId); },
    );
    /** The chat of the assistant, while it works on another machine. */
    const isShownOnly = (sessionId: string): boolean => daemonCtxRef !== undefined && isOnlyShown(daemonCtxRef, sessionId);
    const finishedTurns = new FinishedTurns(sink, (turn) => channelBridge.announceFinished(turn), isShownOnly);
    const programActivities = new ProgramActivities(engine, sink, activeDriverSessions, idleDriverSessions, finishedTurns, (event) => {
      cleanupRefs.auth?.broadcastCustomEvent({ ...event });
      daemonCtxRef?.agentChats.tell(event);
    });
    const ownTurns = new OwnTurns(
      engine,
      sink,
      activeDriverSessions,
      (driverId) => isDriverAllowedByManagedPolicy(driverId, managedPolicy),
      async (turn) => daemonCtxRef?.execution?.createTurnCheckpoints({ ...turn, signal: daemonShutdownAbort.signal }),
      dataDir,
    );
    const nextMessages = new NextMessages(sink);
    const provenance = createSessionProvenanceTracker({
      sink,
      live,
      isCutOffByPause: (sessionId) => engine.isCutOffByPause(sessionId),
      hasOtherParty: (sessionId) => engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other',
    });
    const codeIndexes = new CodeIndexes({
      place: dbPath === ':memory:' ? undefined : join(dataDir, 'code-indexes'),
      embeddingProvider: () => embeddings.resolveEmbeddingProvider(),
      folders: () => [
        ...sink.allProjects().map(({ path }) => path),
        ...sink.listSessions().flatMap((chat) => [chat.worktreePath, ...sink.listSessionWorkspaces(chat.id).flatMap(({ path, worktreePath }) => [path, worktreePath])]),
      ].flatMap((folder) => folder ?? []),
      importedAt: importedHome(sink.db)?.at,
    });
    cleanupRefs.codeIndexes = codeIndexes;
    const mcpServersChanged = (): void => registry.listChanged('mcpServers');
    const mcpClients = new TellingMap<string, McpClientEntry>(mcpServersChanged);
    cleanupRefs.mcpClients = mcpClients;
    const mcpServerStates = new TellingMap<string, McpServerConnectionState>(mcpServersChanged, isDeepStrictEqual);
    const mcpServerLocks = new Map<string, Promise<void>>();
    const mcpPinStore = new McpToolPinStore(join(dataDir, 'mcp-tool-pins.json'));

    let daemonCtxRef: DaemonContext | undefined;
    const getBoundPort = (): number => cleanupRefs.servers[0]?.port ?? requestedPort;
    const tailscaleOrigins = managedPolicy?.limits?.allowRemoteAccess === false ? undefined : new TailscaleOrigins(() => new Set(
      // The desktop app has its page at `tauri.localhost`, where the service doesn't listen
      [...ownBrowserOrigins(getBoundPort(), host)].filter((one) => !one.endsWith('//tauri.localhost')),
    ));
    const auth = createDaemonAuthManager({
      host,
      requestedPort,
      token,
      clockNow,
      browserSessionTtlMs: options.browserSessionTtlMs ?? (12 * 60 * 60 * 1000),
      sink,
      policy,
      policyOf: (method) => registry.policyOf(method),
      getHub: () => live.hub,
      getRemoteAccessService: () => live.remoteAccessService,
      getCloudflareService: () => live.cloudflareService,
      getPeerLinksStore: () => live.peerLinksStore,
      getRelayReachabilityController: () => live.relayReachabilityController,
      getBoundPort,
      isDaemonStopped: () => live.daemonStopped,
      tailscaleOrigins,
      getOriginsOfGroup: () => daemonCtxRef?.waysToMachines.origins() ?? [],
      isShareLinkActive: (id) => daemonCtxRef?.shareAndRooms?.isShareLinkActive(id) ?? false,
      onSignedOut: (isGone) => {
        live.mailFiles?.forget(isGone);
        live.activeBrowserHandle?.views.forgetDevices(isGone);
        live.assistantBrowsers?.forgetDevices(isGone);
      },
      shareSignIns: {
        restore: (cookie) => daemonCtxRef?.shareAndRooms?.restoreShareSignIn(cookie) ?? null,
        forget: (cookie) => daemonCtxRef?.shareAndRooms?.forgetShareSignIn(cookie),
      },
      isUserPrincipalActive: (uid, ep, opts) => daemonCtxRef?.oidcAuth?.isUserPrincipalActive(uid, ep, opts) ?? true,
      getRedactionContext: () =>
        buildDefaultExportRedactionContext({
          profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
        }),
    });
    cleanupRefs.auth = auth;
    sink.onUndelivered = () => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'list.updated', list: 'undelivered' });
    };
    const containment = createWorkspaceContainmentTools(sink);

    const embeddings = createDaemonEmbeddingController({
      sink,
      secrets,
      live,
      codeIndexes,
    });

    const isSurfaceLeader = (surface: string): boolean => {
      const cluster = live.clusterService;
      if (!cluster) return true;
      const status = cluster.group.getStatus();
      const activeMembers = cluster.group.listMembers().filter((m) => !m.revoked);
      const matchingElection = status.elections.find(
        (e) => e.surfaceId === surface || e.surfaceId === `role:${surface}` || e.surfaceId === 'role:automation',
      );
      if (matchingElection) {
        return matchingElection.state === 'holding' || matchingElection.holderNodeId === cluster.group.nodeId;
      }
      if (activeMembers.length > 1) {
        return cluster.group.roles.holds('automation');
      }
      return true;
    };

    const resolveTargetProject = (
      explicitProjectId: string | undefined,
      contextLabel: string,
      hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
    ): ProjectRecord => {
      const caller = requestPrincipalStorage.getStore();
      const allProjects = sink.listProjects();
      const projects = allProjects.filter((p) => isPrincipalAllowedProject(caller, p.id));
      if (explicitProjectId && explicitProjectId.trim()) {
        // Also the folder of the assistant, which nothing picks by itself
        const found = sink.getProject(explicitProjectId.trim());
        if (!found) throw new Error(`Project not found: ${explicitProjectId} (${contextLabel})`);
        if (!isPrincipalAllowedProject(caller, found.id)) throw notAllowed(MAY_ONLY.projects);
        return found;
      }
      if (hint?.sessionId) {
        const sess = sink.getSession(hint.sessionId);
        if (sess) {
          const bySess = projects.find((p) => p.id === sess.projectId);
          if (bySess) return bySess;
        }
      }
      if (hint?.cwd && hint.cwd.trim()) {
        const holding = projectOfFolder(hint.cwd, projects, sink.listSessions());
        if (holding) return holding;
      }
      if (projects.length === 1) {
        return projects[0]!;
      }
      if (projects.length === 0) {
        throw allProjects.length > 0
          ? notAllowed(MAY_ONLY.projects)
          : new RefusedError('NO_PROJECT', 'There is no project in GoodVibes yet. Add one first, then try again.');
      }
      // Of several, the one with the chat that was last at work
      const byId = new Map(projects.map((p) => [p.id, p]));
      const last = [...sink.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt).find((s) => byId.has(s.projectId));
      if (last) return byId.get(last.projectId)!;
      throw new Error(`GoodVibes can't tell which of your ${projects.length} projects is meant, because none has a chat yet. Begin a chat in the one you mean, then try again.`);
    };

    const resolveSessionCwd = (sessionId: string): string | undefined => {
      const sess = sink.getSession(sessionId);
      if (!sess) return undefined;
      return sess.worktreePath ?? sink.getProject(sess.projectId)?.path;
    };

    const requireGitOsContainment = (): boolean => policy.requiresOsContainment();
    const { getProtectedContractWorktreePaths, contractWorktreeProvisioner } = createContractWorktreeTools({
      dataDir,
      sink,
      live,
      requireGitOsContainment,
      codeIndexes,
    });

    const resolvePrimaryWorkspaceRoot = (): string => {
      if (live.daemonStopped || sink.isClosed()) {
        return process.cwd();
      }
      try {
        const projects = sink.listProjects();
        if (projects.length === 1) {
          return projects[0]!.path;
        }
        if (projects.length > 1) {
          const byId = new Map(projects.map((p) => [p.id, p]));
          const latest = [...sink.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt).find((s) => byId.has(s.projectId));
          return ((latest && byId.get(latest.projectId)) ?? projects[0]!).path;
        }
      } catch {
        // fallback to daemon cwd
      }
      return process.cwd();
    };

    const runningHooks = new RunningHooks({
      turnOf: (sessionId) => (live.daemonStopped || sink.isClosed() ? undefined : sink.getSession(sessionId)?.activeTurnId ?? undefined),
      showInReply: (sessionId, turnId, row) => {
        if (!live.daemonStopped && !sink.isClosed() && sink.getSession(sessionId)) engine.emitToolCall(sessionId, turnId, row);
      },
      tell: (event) => auth.broadcastCustomEvent(event, { adminOnly: true }),
    });
    const showHookWarning: DaemonContext['showHookWarning'] = (sessionId, warning) => {
      if (!live.daemonStopped && !sink.isClosed() && sink.getSession(sessionId)) engine.addRuleNote(sessionId, warning);
    };
    const allowedPlugins = extractManagedAllowedPlugins(managedPolicy);
    const pluginHost = new DaemonPluginHost({
      dataDir,
      tools,
      allowThirdPartyPlugins,
      runtimeVersion: DAEMON_VERSION,
      ...(allowedPlugins !== undefined ? { allowedPlugins } : {}),
      getWorkspaceRoot: resolvePrimaryWorkspaceRoot,
      resolveSessionWorkspaceRoot: (sessionId: string) => {
        if (live.daemonStopped || sink.isClosed()) return undefined;
        try {
          return resolveSessionCwd(sessionId);
        } catch {
          return undefined;
        }
      },
      resolveProjectWorkspaceRoot: (projectId: string) => {
        if (live.daemonStopped || sink.isClosed()) return undefined;
        try {
          return sink.getProject(projectId)?.path;
        } catch {
          return undefined;
        }
      },
      attachedFoldersOf: (sessionId) => (live.daemonStopped || sink.isClosed()
        ? []
        : sink.listSessionWorkspaces(sessionId).map((folder) => folder.worktreePath ?? folder.path)),
      getSkillsRegistry: () => live.skillsRegistry,
      getPolicyGate: () => policy,
      requireOsContainment: () => policy.requiresOsContainment(),
      secretResolver: (k) => secrets.resolveRef(k),
      secretValuesProvider,
      readSetting: (key) => sink.getSetting<unknown>(key, undefined),
      storage: sink.pluginValues,
      devHotReload: sink.getSetting<boolean>('plugins.devHotReload', false) === true,
      onHotReloaded: (changedPluginIds) => {
        auth.broadcastCustomEvent({
          type: 'plugin.changed',
          reason: 'hot_reload',
          ...(changedPluginIds.length === 1 ? { pluginId: changedPluginIds[0] } : {}),
          pluginIds: [...changedPluginIds],
          timestamp: clockNow(),
        });
      },
      onPluginSettled: (pluginId) => {
        auth.broadcastCustomEvent({ type: 'plugin.changed', reason: 'loaded' satisfies PluginStep, pluginId, timestamp: clockNow() });
      },
      onPluginWaits: (pluginId) => {
        auth.broadcastCustomEvent({ type: 'plugin.changed', reason: 'loading' satisfies PluginStep, pluginId, timestamp: clockNow() });
      },
      onPluginEnded: (pluginId) => {
        auth.broadcastCustomEvent({ type: 'plugin.changed', reason: 'ended' satisfies PluginStep, pluginId, timestamp: clockNow() });
      },
      onPluginStatus: (plugin) => {
        auth.broadcastCustomEvent({ type: PLUGIN_STATUS, plugin, timestamp: clockNow() }, { adminOnly: true });
      },
      onNewLogLine: (logName) => {
        auth.broadcastCustomEvent({ type: PLUGIN_LOGGED, pluginId: logName, timestamp: clockNow() }, { adminOnly: true });
      },
      onHookRun: runningHooks.watch,
      onHookWarning: showHookWarning,
      onScreenChange: (event) => {
        auth.broadcastCustomEvent({ ...event }, { adminOnly: true });
      },
      onPluginEvent: (eventName, payload, sourcePluginId) => {
        auth.broadcastCustomEvent(
          { type: 'plugin.event', eventName, sourcePluginId, payload },
          { adminOnly: true },
        );
      },
    });
    cleanupRefs.pluginHost = pluginHost;

    const runPreSessionHooks = async (input: {
      readonly projectId: string;
      readonly title: string;
      readonly cwd?: string | undefined;
      readonly driverId?: string | undefined;
      readonly model?: string | undefined;
      readonly source?: string | undefined;
    }, stop?: AbortSignal): Promise<(sessionId: string, onlyWarnings?: boolean) => void> => {
      const signal = stop ? AbortSignal.any([daemonShutdownAbort.signal, stop]) : daemonShutdownAbort.signal;
      let warnings: readonly string[] = [];
      let forAgent: readonly string[] = [];
      const effectiveCwd = input.cwd ?? sink.getProject(input.projectId)?.path;
      const target = input.driverId ?? input.source ?? 'session';
      if (live.hooksEngine) {
        const preSessionRes = await live.hooksEngine.dispatchAsync('pre-session', target, {
          cwd: effectiveCwd,
          summary: firstChars(input.title, 200),
          input: {
            projectId: input.projectId,
            title: input.title,
            ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.source !== undefined ? { source: input.source } : {}),
          },
          eventPath: 'pre:session:create',
          signal,
        });
        stop?.throwIfAborted();
        if (!preSessionRes.allowed) throw refusedByHook(preSessionRes);
        ({ warnings, additionalContext: forAgent = [] } = preSessionRes);
      }
      const pluginPreSession = await pluginHost.runHooks('pre-session', {
        target,
        cwd: effectiveCwd,
        projectId: input.projectId,
        title: input.title,
        ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
      }, signal);
      stop?.throwIfAborted();
      if (!pluginPreSession.allowed) throw refusedByPlugin(pluginPreSession);
      return (sessionId, onlyWarnings = false) => {
        for (const [i, text] of warnings.entries()) engine.addRuleNote(sessionId, { id: `pre-session_${i}`, text });
        for (const warning of pluginPreSession.warnings ?? []) engine.addRuleNote(sessionId, warning);
        if (!onlyWarnings) textsForNextMessage.add(sessionId, [...forAgent, pluginPreSession.additionalContext]);
      };
    };

    const runPreTurnHooksForSteer = async (input: {
      readonly sessionId: string;
      readonly cwd?: string | undefined;
      readonly prompt: string;
    }): Promise<{ readonly allowed: boolean; readonly prompt: string; readonly reason?: string | undefined }> => {
      const ofReply = getActiveTurnSignalRef(input.sessionId);
      const signal = ofReply ? AbortSignal.any([daemonShutdownAbort.signal, ofReply]) : daemonShutdownAbort.signal;
      const res = live.hooksEngine
        ? await live.hooksEngine.dispatchAsync('pre-turn', 'turn', {
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            sessionId: input.sessionId,
            summary: firstChars(input.prompt, 200),
            input: { prompt: input.prompt },
            eventPath: 'pre:turn:steer',
            signal,
          })
        : undefined;
      if (res && !res.allowed) {
        return {
          allowed: false,
          prompt: input.prompt,
          reason: res.reason || `${res.deniedBy ? `The hook "${res.deniedBy}"` : 'A hook'} refused this without a reason.`,
        };
      }
      const ownPrompt = messageAfterHooks(res, input.prompt);
      const pluginRes = await pluginHost.runHooks('pre-turn', {
        target: 'turn',
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        sessionId: input.sessionId,
        prompt: ownPrompt,
      }, signal);
      if (!pluginRes.allowed) {
        return {
          allowed: false,
          prompt: input.prompt,
          reason: pluginRes.reason ?? 'A hook of a plugin refused this without a reason.',
        };
      }
      let nextPrompt = messageAfterHooks(pluginRes, ownPrompt);
      const extraParts: string[] = [];
      if (res?.additionalContext && res.additionalContext.length > 0) {
        extraParts.push(res.additionalContext.join('\n'));
      }
      if (pluginRes.additionalContext) {
        extraParts.push(pluginRes.additionalContext);
      }
      if (extraParts.length > 0) {
        nextPrompt = `${nextPrompt}\n\n${extraParts.join('\n')}`;
      }
      return { allowed: true, prompt: nextPrompt };
    };

    let localHttpDispatchRef: ((req: Request) => Promise<Response>) | null = null;
    const settingSubscribers = new Map<string, Set<(newValue: unknown) => void>>();
    cleanupRefs.settingSubscribers = settingSubscribers;
    const subscribeSetting = (key: string, cb: (newValue: unknown) => void): (() => void) => {
      let set = settingSubscribers.get(key);
      if (!set) {
        set = new Set();
        settingSubscribers.set(key, set);
      }
      set.add(cb);
      return () => {
        const existing = settingSubscribers.get(key);
        if (!existing) return;
        existing.delete(cb);
        if (existing.size === 0) settingSubscribers.delete(key);
      };
    };
    const pinnedModelsNotice = new ChangeNotice(() => {
      if (!live.daemonStopped) auth.broadcastCustomEvent({ type: 'list.updated', list: 'pinnedModels' });
    });
    const notifySettingChanged = (key: string, newValue: unknown): void => {
      if (key === 'permissions.mode' || key === 'autonomy.level' || key.startsWith('cloudflare.')) {
        auth.invalidateAuthCache();
      }
      if (key === 'modules.enabled') {
        bootRollback.noteRunningModules();
        tellModulesOff();
      }
      if (isOfPinnedModels(key)) pinnedModelsNotice.changed();
      const list = isSpeechSetting(key) ? 'speech' : isOfAgentModels(key) ? 'agentModels' : LISTS_OF_SETTINGS.get(key);
      if (list) registry.listChanged(list);
      const subs = settingSubscribers.get(key);
      if (!subs) return;
      for (const cb of [...subs]) {
        try { cb(newValue); } catch { /* observer never breaks setting update */ }
      }
    };
    subscribeSetting('plugins.devHotReload', (newValue) => {
      pluginHost.setDevHotReload(newValue === true);
    });
    subscribeSetting(SCHEDULES_AND_WATCHERS.key, copiedHome.changed);

    let fleetRef: FleetCoordinator | null = null;
    const sessionScopeLookup: SessionScopeLookup = {
      resolveFleetNodeSessionId: (id) => createSessionScopeLookup(sink, fleetRef).resolveFleetNodeSessionId!(id),
      hasFleetNode: (id) => createSessionScopeLookup(sink, fleetRef).hasFleetNode!(id),
      resolveApprovalSessionId: (id) => sink.getApproval(id.trim())?.sessionId,
      resolveSessionProjectId: (sid) => sink.getSession(sid.trim())?.projectId,
      resolveSessionCwd: (sid) => resolveSessionCwd(sid.trim()),
      hasSessionCheckpoint: (sid, cid, sha) => createSessionScopeLookup(sink, fleetRef).hasSessionCheckpoint!(sid, cid, sha),
    };
    const {
      readConfiguredRelayUrl,
      createRelayReachabilityForService,
      setRelayReachabilityController,
      reconcileRelayReachability,
    } = createDaemonRelayManager({
      host,
      sink,
      registry,
      managedPolicy,
      live,
      auth,
      relayAllowLoopback: options.relayAllowLoopback === true,
      relayOpenSocket: options.relayOpenSocket,
      getBoundPort,
      secretValuesProvider,
      getLocalHttpDispatch: () => localHttpDispatchRef,
      onControllerChanged: (next) => { cleanupRefs.relayReachability = next; },
      sessionScopeLookup,
    });

    let getActiveTurnSignalRef: (sessionId: string) => AbortSignal | undefined = () => undefined;

    // Before any driver is used: stop external programs that a previous daemon left running.
    await stopLeftoverPrograms(dataDir);

    const formerKeys = new FormerKeys({ dataDir, secrets, sink });
    const formerSummaries = new FormerSummaries(sink, dataDir);
    if (dbPath !== ':memory:' && !options.checkStartOnly) {
      try {
        takeOverSecretsOfNamedAccounts({ secrets, sink });
      } catch (err) {
        logProblem('The stored values of a program are brought along at the next start', err, dataDir);
      }
      try {
        formerKeys.useOneEach();
      } catch (err) {
        logProblem('The keys of providers that had several are sorted out at the next start', err, dataDir);
      }
    }
    const programAccounts = new ProgramAccounts({
      sink,
      secrets,
      programs: () => drivers.list().map(({ id }) => id)
        .filter((id) => id !== 'native' && id !== 'acp' && isDriverAllowedByManagedPolicy(id, managedPolicy)),
      agents: () => (isDriverAllowedByManagedPolicy('acp', managedPolicy) ? acpAgentsOf(drivers) : []),
      running: (program) => programActivities.runningWith(program),
      changed: () => {
        if (sink.isClosed()) return;
        usageHistory.foldersChanged();
        auth.broadcastCustomEvent({ type: 'settings.program_accounts', programAccounts: [...programAccounts.list()] }, { adminOnly: true });
      },
      setAnew: ({ driverId, acpAgentId }) => {
        harnessProviderService.accountSetAnew(driverId, { acpAgentId });
        driverStatuses.readInBackground();
      },
      stop: (program) => programActivities.closeProgram(program),
    });
    live.outsideKeyListeners.add(() => programAccounts.lookAtReferences());
    const driversBundle = createDaemonDrivers({
      programAccounts,
      options,
      dataDir,
      dbPath,
      sink,
      secrets,
      policy,
      exposure,
      tools,
      pluginHost,
      managedPolicy,
      live,
      daemonShutdownAbort,
      pendingContextEdits,
      turnVirtualModelOverridesStorage,
      secretValuesProvider,
      resolveSessionCwd,
      getActiveTurnSignal: (sid) => getActiveTurnSignalRef(sid),
      permissionModeOf: (sid) => engine.permissionModeOf(sid),
    });
    const { drivers, harnessProviderService, nativeDriver, claudeDriver, updatePromptCacheWarming, updateTierModels } = driversBundle;
    cleanupRefs.drivers = drivers;
    cleanupRefs.nativeDriver = nativeDriver;
    cleanupRefs.claudeDriver = claudeDriver;
    if (nativeDriver) {
      nativeDriver.modelCatalog.onChanged = () => {
        if (live.daemonStopped) return;
        auth.broadcastCustomEvent({ type: 'list.updated', list: 'models' });
        live.pendingModelMessages?.look();
      };
      nativeDriver.untilConnectionIsKnown = async (id) => {
        if (!live.daemonStopped) await connections?.answered(id);
      };
      nativeDriver.modelCatalog.onConnectionAnswered = (id) => void nativeDriver.untilConnectionIsKnown?.(id);
    }
    // An unlocked password manager gives many keys one right after the other. They are told together, and never in the
    // middle of a write to the stored ones.
    let isOneGiven = false;
    const outsideKeys = new ChangeNotice(() => {
      if (live.daemonStopped) return;
      const isGiven = isOneGiven;
      isOneGiven = false;
      for (const listener of live.outsideKeyListeners) listener();
      auth.broadcastCustomEvent({ type: 'connections.updated' }, { adminOnly: true });
      nativeDriver?.modelCatalog.announce();
      // The provider can be asked for its models only now.
      if (isGiven && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
        void nativeDriver?.modelCatalog.refresh({ force: false, includeModelsDev: false }).catch(() => {});
      }
    }, 300);
    secrets.onOutsideKey = (isGiven) => {
      isOneGiven ||= isGiven;
      outsideKeys.changed();
    };
    secrets.onAwaiting = (by) => noteAwaited(keyHoldReason({ why: 'awaited', by }));
    const { lasting } = options;
    if (lasting) {
      secrets.alsoSave = (changes, isFollowed) => (
        isFollowed || Object.keys(changes).some((name) => RENEWED_BY_ITSELF.test(name)) ? lasting.saveKeys(changes) : undefined
      );
    }
    const connections = nativeDriver && new Connections({
      path: join(dataDir, 'providers.json'),
      secrets,
      native: nativeDriver,
      lasting: options.lasting,
      isTaken: (id) => isOwnName(id, savedEndpoints(sink)) || pluginHost.listProviders().some(({ name }) => name.toLowerCase() === id),
      onChanged: () => {
        if (!sink.isClosed()) auth.broadcastCustomEvent({ type: 'connections.updated' }, { adminOnly: true });
        sharedConnections?.changed();
      },
      stopped: daemonShutdownAbort.signal,
    });
    const sharedLists = new SharedLists((what, err) => {
      if (!sink.isClosed()) console.error(`[goodvibes-daemon] ${what}: ${err instanceof Error ? err.message : String(err)}`);
    });
    const shareList: ShareList = (list) => sharedLists.share(markedList(list, sharedLists.failed));
    const sharedConnections: SharedListHandle | undefined = connections && shareList(connections.shared(() => { /* It has told so itself. */ }));
    harnessProviderService.stopSessions = (driverId, { acpAgentId }) => programActivities.closeProgram({ driverId, acpAgentId });
    const modelChoices = new ModelChoices(sink, engine, harnessProviderService, programAccounts);
    engine.setNewSessionOptions(({ driverId, model, acpAgentId }) =>
      modelChoices.forNewSession({
        driverId,
        acpAgentId: acpAgentId ?? (driverId === 'acp' ? acpSelection(model).acpAgentId : undefined),
      }, model));
    const channelReplies = new ChannelReplies(
      engine,
      sink,
      live,
      pluginHost,
      (sessionId) => programActivities.of(sessionId)?.background !== undefined || live.assistantWork?.hasAgents(sessionId) === true,
      (sessionId, isUrgent) => (live.assistant?.isChat(sessionId) ? chosenChannels(live, isUrgent) : []),
      isShownOnly,
      () => assistantMachines.othersKnow(),
    );
    const cutOffWork = new CutOffWork(engine, sink, idleDriverSessions.conversations, (session, conversation) => {
      const program = modelChoices.programOf(session);
      return programAccounts.refusal(program, session.projectId) === undefined
        && hasConversation(programAccounts.conversationPlace(program), conversation);
    }, {
      stateOf: (sessionId) => daemonCtxRef?.clusterBridges?.jobStateOf(sessionId),
      goOn: () => daemonCtxRef?.clusterBridges?.goOnWithJobs(),
    }, channelReplies, (sessionId) => live.workflowsEngine?.goesOnIn(sessionId) === true || live.contractsEngine?.goesOnIn(sessionId) === true,
    (session) => live.assistantWork?.isWaitedFor(session) === true,
    (turnId) => assistantMachines.tookOver([turnId]));
    settleAfterImport(sink, engine, idleDriverSessions.conversations, (sessionId) => pausedFleetSessions.has(sessionId));
    const sharedChats = new SharedChats({
      sink,
      engine,
      exposure,
      policy,
      live,
      replies: channelReplies,
      goesOnAfterRestart: () => cutOffWork.isSwitchedOn(),
      machines: () => daemonCtxRef?.clusterBridges?.messages.machines(),
    });

    // A driver may have to ask its program, so the start does not wait; clients ask `drivers.status`
    // while the list is empty.
    const driverStatuses = new DriverStatuses(
      drivers,
      sink,
      () => live.daemonStopped || sink.isClosed(),
      (statuses) => { auth.broadcastCustomEvent({ type: 'settings.driver_statuses', drivers: statuses }); },
    );

    const programSetups = new ProgramSetups((id) => drivers.get(id), {
      closeIdle: (driverId) => idleDriverSessions.closeIdle(driverId),
      changed: (driverId) => {
        if (live.daemonStopped || sink.isClosed()) return;
        harnessProviderService.programUpdated(driverId);
        driverStatuses.readInBackground();
      },
      mayLookForUpdates: () => isSwitchOn(LOOK_FOR_UPDATES, sink.getSetting<unknown>(LOOK_FOR_UPDATES.key, undefined)),
      forbidden: () => policy.requiresOsContainment()
        ? 'A managed policy keeps programs contained on this machine, so GoodVibes cannot install or update any.'
        : undefined,
    });
    harnessProviderService.isUpdating = (driverId) => programSetups.busy(driverId) !== undefined;
    daemonShutdownAbort.signal.addEventListener('abort', () => {
      programSetups.dispose();
      harnessProviderService.dispose();
    }, { once: true });
    const programServers = new ProgramServers(
      sink,
      drivers,
      harnessProviderService,
      activeDriverSessions,
      resolveSessionCwd,
      (servers) => { auth.broadcastCustomEvent({ type: 'settings.program_servers', programServers: servers }, { adminOnly: true }); },
    );
    daemonShutdownAbort.signal.addEventListener('abort', () => { void programServers.dispose(); }, { once: true });

    const assertSessionTurnDriverAllowed = async (session: SessionRecord, prompt: string): Promise<void> => {
      assertDriverAllowedByManagedPolicy(session.driverId);
      let answering: DriverId;
      try {
        const { driver } = await resolveTurnDriver({ sink, drivers, pluginHost }, {
          sessionDriverId: session.driverId,
          model: session.model,
          prompt,
          sessionId: session.id,
          cwd: resolveSessionCwd(session.id) ?? dataDir,
        });
        answering = driver.id;
      } catch {
        // If no custom driver is registered for an otherwise valid ID, let the turn executor surface driver availability.
        return;
      }
      assertDriverAllowedByManagedPolicy(answering);
      // What is installed and signed in here says nothing about the machine that its agent works on.
      if (answering === 'native' || daemonCtxRef?.clusterBridges?.chats.goesOnElsewhere(session.id)) return;
      const program = { driverId: answering, acpAgentId: modelChoices.programOf(session).acpAgentId };
      // A running reply, and a program whose settings were not changed since, go on as they began.
      const running = activeDriverSessions.get(session.id);
      const isRunning = running?.session.driverId === answering
        && (Boolean(sink.getSession(session.id)?.activeTurnId)
          || running.accountSettings === programAccounts.startNow(program)?.fingerprint);
      const refusal = programAccounts.refusal(program, session.projectId)
        ?? (isRunning ? undefined : await programAccounts.problem(program));
      if (refusal) throw new Error(refusal);
    };

    const optInMap = new Map<string, OptInModuleEntry>();
    const builtinOptInIds = new Set<string>();
    const thirdPartyOptInIds = new Set<string>();
    const moduleLifecycleLocks = new Map<string, Promise<void>>();
    const sessionMutationLocks = new Map<string, Promise<void>>();
    const getEnabledModules = (): string[] => {
      const raw = sink.getSetting<unknown>('modules.enabled', []);
      return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    };
    const assertModuleAllowedByManagedPolicy = (moduleId: string): void => {
      assertManagedPolicyAllowsOptInModule(moduleId, managedPolicy, allowThirdPartyPlugins, thirdPartyOptInIds);
    };
    const createContainedOptInModule = createContainedOptInModuleFactory(containment);

    const fleet = createDaemonFleetCoordinator({
      sink, engine, live,
      pausedFleetSessions,
      idleDriverSessions,
      programActivities,
      sessionMutationLocks,
      releaseDelegatedChild: provenance.releaseDelegatedChild,
      assertSessionTurnDriverAllowed,
      intoReplies: () => daemonCtxRef!.intoReplies,
      onRemoteControl: (node, verb, payload) => daemonCtxRef!.clusterBridges!.handleRemoteFleetControl(node, verb, payload),
    });
    fleetRef = fleet;
    const outsidePrograms = new OutsidePrograms((programs) => {
      if (!sink.isClosed()) fleet.syncObservedExternalProcesses(programs);
    }, daemonShutdownAbort.signal);
    engine.setSessionTerminatedPredicate((sessionId) => fleet.isSessionTerminated(sessionId));

    const resolvePtyCallerContext = (): PtyAccessContext | undefined => {
      const caller = requestPrincipalStorage.getStore();
      if (!caller) return undefined;
      const isAdmin =
        caller.kind === 'owner'
        || (caller.kind === 'device' && caller.peerCeiling === undefined && caller.scopes.includes('admin'))
        || (caller.kind === 'user' && caller.role === 'admin' && caller.workspaceIds === undefined);
      return {
        principalId: toPrincipalKey(caller),
        ...(caller.sessionId !== undefined ? { sessionId: caller.sessionId } : {}),
        isAdmin,
        ...(isAdmin ? {} : { allowedWorkspaceRoots: sink.listProjects().filter((p) => isPrincipalAllowedProject(caller, p.id)).map((p) => p.path) }),
      };
    };

    const pty = new PtyManager(
      (ev) => { sink.commit([{ event: ev }]); },
      secretValuesProvider,
      {
        requireOsContainment: () => policy.requiresOsContainment(),
        commandFolder: (sessionId) => commandFolder({ engine, sink, policy, dataDir }, sessionId),
        resolveCallerContext: resolvePtyCallerContext,
      },
    );
    harnessProviderService.openTerminal = (program) => {
      const { ptyId, ended, printed, write, close } = pty.runProgram(program);
      return { ptyId, exited: ended, printed, write, close };
    };
    const previewGates = new PreviewGates({
      host, sink, auth, managedPolicy, computer, getBoundPort, clockNow, webDir: options.webDistDir,
      publish: overTailscale((method, params) => registry.invoke(method, params), getBoundPort),
      cloudflare: () => live.cloudflareService?.manager,
    });
    const previewPipes = new PreviewPipes(auth, previewGates);
    cleanupRefs.previewGates = previewGates;
    cleanupRefs.previewPipes = previewPipes;
    const preview = new PreviewRegistry((ev) => { sink.commit([{ event: ev }]); }, { isOwnPort: (port) => previewGates.isOwn(port) });
    if (!options.checkStartOnly) await carryHomeAssistantAddress(sink.db, secrets);
    const github = new GitHubForgeService({
      secretResolver: (k) => secrets.resolveRef(k),
      savedKeys: { get: (k) => secrets.resolveRef(k, {}), isSaved: (k) => secrets.has(k), outsideKey: (k) => secrets.outsideKey(k, {}) },
      forgeAddresses: () => forgeAddresses(secrets),
      requireOsContainment: () => policy.requiresOsContainment(),
    });

    // Register always-on daemon heartbeat as a background service (hidden in Fleet by default!)
    fleet.upsertNode({
      id: 'svc_daemon_heartbeat',
      label: 'Daemon heartbeat',
      kind: 'background-service',
      driverId: 'native',
      status: 'idle',
      isBackgroundService: true,
    });

    const isReplying = (statuses: readonly SessionRecord['status'][]): boolean =>
      sink.listSessions().some(({ id, status }) => statuses.includes(status) && !isShownOnly(id));
    const isAsking = (): boolean => sink.listApprovals(true).some(({ sessionId }) => !isShownOnly(sessionId));
    const isDaemonIdle = (): boolean => {
      if (live.daemonStopped || sink.isClosed()) return false;
      if (live.activeTurnCount > 0 || live.areSshCommandsRunning || engine.getOutboxWorkerStats().activeEffects > 0) return false;
      if (sink.getNextOutboxDelayMs() !== null) return false;
      // A card asked after a reply leaves its session idle, and a restart would drop it.
      return !isAsking() && !isReplying(['running', 'waiting_approval']);
    };
    let stopDaemonRef: (() => Promise<void>) | undefined;
    const runningModules = (): string[] => runningOptInModules(enabledModules, registry);
    const autoUpdater = createDaemonAutoUpdater({
      options,
      sink,
      live,
      bootRollback,
      dataDir,
      runningModules,
      isDaemonIdle,
      isShownOnly,
      getStopDaemon: () => stopDaemonRef,
    });
    cleanupRefs.autoUpdater = autoUpdater;
    const restart = options.autoUpdate?.requestRestart;
    const updates = new Updates({
      version: DAEMON_VERSION,
      dataDir,
      updater: autoUpdater,
      bootRollback,
      checkout: restart ? checkout : undefined,
      runningModules,
      isIdle: isDaemonIdle,
      waitsFor: () => {
        if (isReplying(['running'])) return 'Waiting until the running replies are finished';
        if (isAsking()) return 'Waiting for your answer to an open question';
        return 'Waiting until the running work is finished';
      },
      forbidden: () => policy.requiresOsContainment()
        ? 'a managed policy keeps programs contained on this machine, so GoodVibes cannot update its Git checkout'
        : undefined,
      stop: async () => { await stopDaemonRef?.(); },
      restart: async () => {
        const { ok, reason = 'GoodVibes could not be started again' } = await restart?.() ?? { ok: false };
        // Without an end the process would stay, with nothing in it.
        if (!ok) options.autoUpdate?.onIncompleteHandover?.(reason, true);
      },
      ended: daemonShutdownAbort.signal,
    });

    const ownChoices = new OwnChoices(sink, sharedLists);
    const authoritySync = createDaemonAuthoritySync({
      options,
      sink,
      engine,
      policy,
      registry,
      live,
      ownChoices,
      auth,
      daemonShutdownAbort,
      optInMap,
      moduleLifecycleLocks,
      failedBootModules,
      secretValuesProvider,
      notifySettingChanged,
      assertDriverAllowedByManagedPolicy,
      assertModuleAllowedByManagedPolicy,
      getEnabledModules,
      createContainedOptInModule,
      reconcileRelayReachability,
      updatePromptCacheWarming,
      updateTierModels,
      refreshJudgmentAndCalibration,
      refreshEmbeddingProvidersAsync: embeddings.refreshEmbeddingProvidersAsync,
    });

    let narrowSessionCeilingRef: DaemonContext['narrowSessionCeiling'] = () => {};
    let clearCoreToolSessionRef: (sessionId: string) => void = () => {};

    const channelBridge = createDaemonChannelBridge({
      dataDir,
      sink,
      engine,
      channelReplies,
      getIntoReplies: () => daemonCtxRef!.intoReplies,
      sharedChats,
      policy,
      exposure,
      fleet,
      pluginHost,
      sharedCardRedactor,
      live,
      daemonShutdownAbort,
      activeDriverSessions,
      idleDriverSessions,
      sessionMutationLocks,
      sessionCwdCache,
      pausedFleetSessions,
      skillsDeltaTrackers,
      skillsTurnOneRendered,
      skillsTurnOneIndex,
      activeSchedulePowerIds,
      delegatedChildSessions: provenance.delegatedChildSessions,
      delegationDepth: provenance.delegationDepth,
      triggerOriginSessions: provenance.triggerOriginSessions,
      getInMemoryTurnInjectionHistory: () => inMemoryTurnInjectionHistory,
      getPersistentTurnInjectionHistory: () => persistentTurnInjectionHistory,
      secretValuesProvider,
      isSurfaceLeader,
      getClusterBridges: () => daemonCtxRef?.clusterBridges,
      resolveTargetProject,
      resolveSessionCwd,
      runPreSessionHooks,
      markTriggerOrigin: provenance.markTriggerOrigin,
      isTriggerOrigin: provenance.isTriggerOrigin,
      markDelegatedChild: provenance.markDelegatedChild,
      releaseDelegatedChild: provenance.releaseDelegatedChild,
      deleteSessionProvenance: provenance.deleteSessionProvenance,
      whenTriggerReplyEnded: provenance.whenTriggerReplyEnded,
      triggerReplyEnded: provenance.triggerReplyEnded,
      narrowSessionCeiling: (sid, sourceSid, extra) => narrowSessionCeilingRef(sid, sourceSid, extra),
      clearCoreToolSession: (sid) => clearCoreToolSessionRef(sid),
      tellAssistant: (things) => { if (daemonCtxRef) assistantTeller(daemonCtxRef)(things); },
      getAssistantMachines: () => assistantMachines,
    });

    const usageHistory = new DaemonUsageHistory({
      dataDir, dbPath, drivers, engine, harnessProviderService, idleDriverSessions, live, managedPolicy, nativeDriver, programAccounts,
      resolveSessionCwd, sink,
      acpAgentName: (agentId) => daemonCtx.execution?.acpRegistry.getAgent(agentId)?.displayName,
    });
    daemonShutdownAbort.signal.addEventListener('abort', () => usageHistory.dispose(), { once: true });

    const started = Promise.withResolvers<void>();
    const ownNodeId = (): string => live.clusterService?.group.nodeId ?? sink.serviceId ?? 'here';
    const knownProjects = new KnownProjects({ sink, policy }, ownNodeId, computer, () => registry.listChanged('machines'));
    const projectStands = new ProjectStands({ sink, policy }, ownNodeId);
    const assistantMachines = new GroupAssistant({
      nodeId: ownNodeId,
      invoke: (method, params) => (method === ARRIVED_CALL ? channelBridge.takeArrived(params) : registry.invoke(method, params)),
      isForChat: (method, params) => isForAssistant(sink, method, params),
      whenStarted: () => started.promise,
      isEnding: () => live.daemonStopped || sink.isClosed(),
      projects: async () => knownProjects.list(),
      ownChoices,
      passed: new PassedMessages(sink),
      tellNotSent: (message, why) => engine.addNote({ sessionId: ASSISTANT_CHAT_ID, id: `not_sent_${message.id}`, text: notSent(message, why), tone: 'error' }),
    });
    const assistantCards = new AssistantCards({ sink, live, assistantMachines }, (method, params) => registry.invoke(method, params));
    const pendingModelMessages = new PendingModelMessages({ sink, nativeDriver, isUnattended: provenance.isUnattended }, async (sessionId, messageId) => {
      const sent = await registry.invoke('turn.resend', { sessionId, messageId });
      if (!sent.ok) throw new Error(sent.message);
    });
    live.pendingModelMessages = pendingModelMessages;
    nameChats({ sink, engine });
    sink.subscribe(({ event }) => { if (!live.daemonStopped) pendingModelMessages.hear(event); });
    const pageContexts = new PageContexts();
    /** For another machine, which can stop it. */
    const invokeUntil = async (method: string, params: unknown, signal: AbortSignal, key?: string): Promise<RpcOutcome> => {
      const callId = randomUUID();
      const stop = (): void => { registry.stopCall('owner', callId); };
      signal.addEventListener('abort', stop, { once: true });
      try {
        return await registry.invoke(method, params, key, undefined, 'owner', callId);
      } finally {
        signal.removeEventListener('abort', stop);
      }
    };
    const assistantBrowsers = new AssistantBrowsers({ sink, live, engine, assistantMachines, pageContexts }, {
      invoke: (method, params, signal) => invokeUntil(method, params, signal),
      changed: () => registry.listChanged('browser'),
    });
    const agentChats = new AgentChats({ sink, live, assistantMachines }, {
      whenStarted: () => daemonCtx.whenToolsReady([]),
      invoke: (method, params, key, signal) => invokeUntil(method, params, signal, key),
      onlyReads: (method) => registry.onlyReads(method),
      tellApps: (event, beside, whenFull) => auth.broadcastCustomEvent({ ...event }, { adminOnly: true, beside, whenFull: whenFull && { ...whenFull } }),
    });
    live.assistantBrowsers = assistantBrowsers;
    const waysToMachines = new WaysToMachines({
      sink, live, host, managedPolicy, tailscaleOrigins, getBoundPort, relayUrl: readConfiguredRelayUrl, onSetting: subscribeSetting,
    });
    let programConversations: ProgramConversations | undefined;
    let programAdditions: ProgramAdditions | undefined;
    let leftCalls: LeftCalls | undefined;
    let agentModels: AgentModels | undefined;
    let checkpointLists: CheckpointLists | undefined;
    // Assemble typed DaemonContext shared cleanly across MCP manager, Turn pipeline, RPC modules, and HTTP router
    const daemonCtx: DaemonContext = {
      version: DAEMON_VERSION,
      host,
      requestedPort,
      dataDir,
      dbPath,
      token,
      options,
      clockNow,
      managedPolicy,
      allowThirdPartyPlugins,
      daemonShutdownAbort,
      secrets,
      sink,
      policy,
      engine,
      tools,
      registry,
      drivers,
      nativeDriver,
      connections,
      harnessProviderService,
      driverStatuses,
      programSetups,
      programServers,
      programAccounts,
      usageHistory,
      fleet,
      pluginHost,
      pty,
      previewPipes,
      runningHooks,
      showHookWarning,
      copiedHome,
      exposure,
      pageContexts,
      askedReplies: new Map(),
      answersInCalls: new AnswersInCalls(sink, live, modelChoices, (sessionId, id, text) => engine.addNote({ sessionId, id, text, tone: 'plain' })),
      answersAhead: new AnswersAhead(sink),
      intoReplies: new IntoReplies(sink, () => daemonCtxRef!),
      channelReplies,
      formerSummaries,
      bootRollback,
      autoUpdater,
      updates,
      live,
      auth,
      tailscaleOrigins,
      containment,
      activeDriverSessions,
      idleDriverSessions,
      programActivities,
      cutOffWork,
      sharedChats,
      ownTurns,
      assistantMachines,
      assistantCards,
      agentChats,
      onAssistantPart: (part) => {
        assistantMachines.setPart(part);
        assistantCards.note();
        assistantBrowsers.note();
      },
      connectMachines: (svc) => {
        assistantMachines.connect(svc);
        assistantCards.connect(svc);
        assistantBrowsers.connect(svc);
        connectAgents(live, svc);
        agentChats.connect(svc);
        knownProjects.connect(svc);
        projectStands.connect(svc);
        sharedLists.connect(svc);
        waysToMachines.connect(svc);
      },
      waysToMachines,
      sharedLists,
      shareList,
      projectHere: (projectId) => knownProjects.idHere(projectId),
      projectStands,
      get programConversations() {
        return (programConversations ??= new ProgramConversations(daemonCtx));
      },
      get programAdditions() {
        return (programAdditions ??= new ProgramAdditions(daemonCtx));
      },
      get leftCalls() {
        return (leftCalls ??= new LeftCalls(daemonCtx));
      },
      get checkpointLists() {
        return (checkpointLists ??= new CheckpointLists(daemonCtx));
      },
      nextMessages,
      modelChoices,
      get agentModels() {
        return (agentModels ??= new AgentModels(daemonCtx));
      },
      activeSubscriptionFlows: subscriptionFlows.activeSubscriptionFlows,
      cleanupSubscriptionFlow: subscriptionFlows.cleanupSubscriptionFlow,
      activeMcpToolCallStorage,
      turnVirtualModelOverridesStorage,
      pendingMcpOAuthFlows,
      mcpClients,
      mcpServerStates,
      mcpServersChanged,
      mcpServerLocks,
      mcpPinStore,
      phoneCommandStore,
      lentDevices,
      deviceNotices,
      deviceRequests,
      workflowCalls,
      sessionWaits,
      failedBootModules,
      unexpectedErrors,
      activePreviewTunnels,
      activeRemotePowerIds,
      activeTurnPowerReasons,
      githubWebhookDeduplicator,
      skillsDeltaTrackers,
      skillsTurnOneRendered,
      skillsTurnOneIndex,
      getTurnInjectionHistory,
      sessionCwdCache,
      pausedFleetSessions,
      pendingContextEdits,
      textsForNextMessage,
      delegatedChildSessions: provenance.delegatedChildSessions,
      delegationDepth: provenance.delegationDepth,
      triggerOriginSessions: provenance.triggerOriginSessions,
      codeIndexes,
      optInMap,
      moduleLifecycleLocks,
      sessionMutationLocks,
      getBoundPort,
      getBootTiming: bootTimer.snapshot,
      rpcBudgetMonitor: createDaemonRpcBudgetMonitor({ clockNow }),
      hasOsContainment,
      isSandboxOff,
      projectPlaces,
      secretValuesProvider,
      assertDriverAllowedByManagedPolicy,
      assertModuleAllowedByManagedPolicy,
      assertSessionTurnDriverAllowed,
      buildManagedPolicySummary,
      buildJevEvaluator,
      buildJevEvaluatorAsync,
      refreshJudgmentAndCalibration,
      reloadCalibrationIfDiskChanged,
      getProtectedContractWorktreePaths,
      computeDecisionDrift,
      refreshEmbeddingProviders: embeddings.refreshEmbeddingProviders,
      refreshEmbeddingProvidersAsync: embeddings.refreshEmbeddingProvidersAsync,
      updatePromptCacheWarming,
      updateTierModels,
      runPreSessionHooks,
      runPreTurnHooksForSteer,
      getActiveTurnSignal: (sid) => getActiveTurnSignalRef(sid),
      syncClusterSetting: authoritySync.syncClusterSetting,
      unsetGone: authoritySync.unsetGone,
      syncClusterFeature: authoritySync.syncClusterFeature,
      syncClusterNeverRunRule: authoritySync.syncClusterNeverRunRule,
      syncClusterDevices: authoritySync.syncClusterDevices,
      outsidePrograms,
      isSurfaceLeader,
      markTriggerOrigin: provenance.markTriggerOrigin,
      isTriggerOrigin: provenance.isTriggerOrigin,
      markAnsweredByUser: provenance.markAnsweredByUser,
      isAnsweredByUser: provenance.isAnsweredByUser,
      isUnattended: provenance.isUnattended,
      worksByItself: provenance.worksByItself,
      markDelegatedChild: provenance.markDelegatedChild,
      releaseDelegatedChild: provenance.releaseDelegatedChild,
      deleteSessionProvenance: provenance.deleteSessionProvenance,
      resolveTargetProject,
      resolveSessionCwd,
      screenUntrustedContent: channelBridge.screenUntrustedContent,
      notifySettingChanged,
      reconcileRelayReachability,
      getEnabledModules,
      createContainedOptInModule,
      handleCiFailure: channelBridge.handleCiFailure,
      handleChannelInbound: (msg) => channelBridge.handleChannelInbound(msg, { allowAdminImplicitBind: false }),
      connectAndPersistMcpServer: async () => { throw new Error('MCP manager not initialized'); },
      whenMcpServerIsUp: async (id, stop) => mcpManager.whenMcpServerIsUp(id, stop),
      reconnectMcpServer: async () => { throw new Error('MCP manager not initialized'); },
      signOutOfMcpServer: async () => { throw new Error('MCP manager not initialized'); },
      useMcpServer: async (id, work, options) => mcpManager.useMcpServer(id, work, options),
      stopMcpClient: async (client, removed) => mcpManager.stopMcpClient(client, removed),
      removedMcpServersWithCalls: () => mcpManager.removedMcpServersWithCalls(),
      whyMcpProgramIsLeft: (id) => mcpManager.whyMcpProgramIsLeft(id),
      cancelMcpReconnect: () => {},
      whenToolsReady: async (toolNames, limit) => {
        await started.promise;
        const isPluginAwaited = toolNames.some((name) => !name.startsWith('mcp:') && tools.get(name) === undefined);
        if (isPluginAwaited) await pluginHost.whenLoaded(['register.tool'], limit);
        await mcpManager.whenToolsReady(toolNames, limit);
      },
      mcpServersInFirstTry: () => [],
      whenFirstTriesAreOver: async () => {},
      disposeMcpReconnectTimers: async () => {},
      evictExternalDriverSessionsForMcpChange: async () => {},
      collectDriverMcpSpecs: () => [],
      narrowSessionCeiling: () => {},
      spawnDelegatedSession: async () => { throw new Error('Turn pipeline not initialized'); },
      useOwnTool: async () => { throw new Error('Turn pipeline not initialized'); },
    };
    daemonCtxRef = daemonCtx;
    attachDistributedAndExecutionServices(daemonCtx, cleanupRefs);
    // Only now is the list of ACP agents there.
    driverStatuses.readInBackground();
    connections?.start();

    const mcpManager = createDaemonMcpManager(daemonCtx);
    daemonCtx.connectAndPersistMcpServer = mcpManager.connectAndPersistMcpServer;
    daemonCtx.reconnectMcpServer = mcpManager.reconnectMcpServer;
    daemonCtx.signOutOfMcpServer = mcpManager.signOutOfMcpServer;
    daemonCtx.cancelMcpReconnect = mcpManager.cancelMcpReconnect;
    daemonCtx.mcpServersInFirstTry = mcpManager.mcpServersInFirstTry;
    daemonCtx.whenFirstTriesAreOver = mcpManager.whenFirstTriesAreOver;
    daemonCtx.disposeMcpReconnectTimers = mcpManager.disposeMcpReconnectTimers;
    daemonCtx.evictExternalDriverSessionsForMcpChange = mcpManager.evictExternalDriverSessionsForMcpChange;
    daemonCtx.collectDriverMcpSpecs = mcpManager.collectDriverMcpSpecs;
    cleanupRefs.disposeMcpReconnectTimers = mcpManager.disposeMcpReconnectTimers;

    const turnPipeline = createDaemonTurnPipeline(daemonCtx);
    getActiveTurnSignalRef = turnPipeline.getActiveTurnSignal;
    narrowSessionCeilingRef = turnPipeline.narrowSessionCeiling;
    clearCoreToolSessionRef = turnPipeline.clearCoreToolSession;
    daemonCtx.narrowSessionCeiling = turnPipeline.narrowSessionCeiling;
    daemonCtx.spawnDelegatedSession = turnPipeline.spawnDelegatedSession;
    daemonCtx.useOwnTool = turnPipeline.useOwnTool;

    turnPipeline.wireLifecycleHooks();
    turnPipeline.registerCoreTools();
    tools.register(createAskDeviceTool({
      lent: lentDevices,
      requests: deviceRequests,
      isConnected: (deviceId) => (pairedDevice(deviceId)
        ? [...[...auth.activeLiveWsClients].map((page) => page.getPrincipal()), ...[...auth.activeSseClients].map(({ principal }) => principal)]
          .some((principal) => principal?.kind === 'device' && principal.deviceId === deviceId)
        : undefined),
    }) as CoreToolDefinition);
    for (const tool of createForgeTools({
      invoke: (method, params) => registry.invoke(method, params),
      chats: { isNonOwnerSession: (sessionId) => engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other' },
    })) tools.register(tool);
    turnPipeline.wireTurnExecutor();

    const unsubRuntimeEvents = channelBridge.attachRuntimeEventSubscription();
    cleanupRefs.unsubRuntime = unsubRuntimeEvents;

    bootTimer.startPhase('modulesMs');
    populateOptInCatalog({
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
      delegatedChildSessions: provenance.delegatedChildSessions,
      delegationDepth: provenance.delegationDepth,
      triggerOriginSessions: provenance.triggerOriginSessions,
      skillsDeltaTrackers,
      skillsTurnOneRendered,
      skillsTurnOneIndex,
      activeTurnPowerReasons,
      activeRemotePowerIds,
      activeClusterPowerIds,
      activeSchedulePowerIds,
      getBoundPort,
      isServerBound: () => cleanupRefs.servers.length > 0,
      isDaemonIdle,
      secretValuesProvider,
      resolvePrimaryWorkspaceRoot,
      resolveEmbeddingProvider: embeddings.resolveEmbeddingProvider,
      refreshJudgmentAndCalibration,
      refreshEmbeddingProvidersAsync: embeddings.refreshEmbeddingProvidersAsync,
      ensurePersistentTurnInjectionHistory,
      readConfiguredRelayUrl,
      createRelayReachabilityForService,
      setRelayReachabilityController,
      reconcileRelayReachability,
      subscribeSetting,
      releaseDelegatedChild: provenance.releaseDelegatedChild,
      deleteSessionProvenance: provenance.deleteSessionProvenance,
    });
    tellModulesOff();

    await registerCoreAndBuiltinModules({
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
      getLatestCalibrationEndpoint: () => latestCalibrationEndpoint,
      buildJevEvaluator,
      refreshJudgmentAndCalibration,
      refreshEmbeddingProviders: embeddings.refreshEmbeddingProviders,
      refreshEmbeddingProvidersAsync: embeddings.refreshEmbeddingProvidersAsync,
      requireGitOsContainment,
      resolveSessionCwd,
      resolvePtyCallerContext,
      outsidePrograms,
    });

    const enabledModules = { managedPolicy, allowThirdPartyPlugins, optInMap, thirdPartyOptInIds, getEnabledModules };
    if (options.checkStartOnly) {
      // Their setup, plugins and MCP servers may begin work, so a start that only checks goes no further than this.
      await expectModulesLoad(enabledModules, options.checkout ? readPlan(options.checkout.root)?.modulesBefore ?? [] : []);
    } else {
      // None of these can keep the service from coming up, except for a module that ran before an update.
      await autoLoadEnabledOptInModules({
        ...enabledModules,
        modulesBefore: !mayGoBack || dbPath === ':memory:' ? [] : checkout?.modulesBefore(dataDir) ?? bootRollback.modulesBefore(),
        registry,
        failedBootModules,
        createContainedOptInModule,
        secretValuesProvider,
      });
      // Not every module writes down the updates of its tables.
      keptDatabases?.takeOver(sink.db);
      copiedHome.begin();

      // The packs hold rules, which count from the first call. Plugins run code of their own and MCP servers are
      // other programs, so the service comes up without them; whoever needs one of them waits for it.
      await pluginHost.loadPacks();
      void pluginHost.loadAll();
      mcpManager.restoreSavedMcpServers(started.promise);
    }
    bootTimer.endPhase('modulesMs');

    const hub = new KernelWsHub(sink, registry);
    live.hub = hub;
    cleanupRefs.hub = hub;

    const browserSessionSweepIntervalMs = options.browserSessionSweepIntervalMs ?? 60_000;
    const browserSessionSweepTimer = setInterval(auth.sweepExpiredBrowserSessions, browserSessionSweepIntervalMs);
    unrefTimer(browserSessionSweepTimer);
    cleanupRefs.browserSessionSweepTimer = browserSessionSweepTimer;
    daemonShutdownAbort.signal.addEventListener('abort', followComputerZone(() => {
      for (const list of ['assistant', 'schedules'] as const) auth.broadcastCustomEvent({ type: 'list.updated', list });
    }), { once: true });
    cleanupRefs.idleMaintenanceTimer = startDaemonIdleMaintenanceTimer({ sink, isDaemonIdle, intervalMs: options.idleMaintenanceIntervalMs });
    forgetOldDecisions({ log: decisionLog, path: decisionsDbPath, dataDir, stop: daemonShutdownAbort.signal });

    const httpRouter = createDaemonHttpRouter(daemonCtx);
    cleanupRefs.universalHttpMcp = httpRouter.universalHttpMcp;

    localHttpDispatchRef = async (req: Request): Promise<Response> => {
      const out = await httpRouter.handleHttpRequest(req, {
        boundPort: getBoundPort(),
        remoteAddress: '127.0.0.1',
      });
      return out ?? new Response('Bad Request', { status: 400 });
    };

    bootTimer.startPhase('listenMs');
    await cleanupRefs.startNotice?.stop();
    const server = httpRouter.createBunServer(host, requestedPort);
    cleanupRefs.servers.push(server);
    const actualPort = server.port ?? requestedPort;
    let hasLocalAddress = false;
    if (needsLocalAddress(host)) {
      try {
        // At the same port, which previews and their tunnels leave alone.
        cleanupRefs.servers.push(httpRouter.createBunServer('127.0.0.1', actualPort));
        hasLocalAddress = true;
      } catch (err) {
        logProblem(`GoodVibes is reached at ${host} only, as port ${actualPort} of 127.0.0.1 is taken`, err, dataDir);
      }
    }
    bootTimer.endPhase('listenMs');
    if (!options.checkStartOnly) getReadyForPages(daemonCtx);

    if (
      managedPolicy?.limits?.allowRemoteAccess !== false
      && live.remoteAccessService
      && !options.checkStartOnly
      && sink.getSetting<boolean>('remote.relayEnabled', false) === true
    ) {
      await reconcileRelayReachability();
    }

    if (dbPath !== ':memory:' && !options.checkStartOnly) {
      if (nativeDriver && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
        void nativeDriver.modelCatalog.refresh({ force: false }).catch(() => {});
      }
      // Best-effort orphan managed worktree GC across registered git projects
      // (protecting both non-closed sessions AND unmerged Work Contract attempt worktrees!)
      const activeWorktrees = new Set<string>(getProtectedContractWorktreePaths());
      for (const s of sink.listSessions()) {
        if (s.status === 'closed') continue;
        for (const { worktreePath } of [s, ...sink.listSessionWorkspaces(s.id)]) {
          if (!worktreePath) continue;
          activeWorktrees.add(resolve(worktreePath));
          activeWorktrees.add(canonicalizeWorktreePath(worktreePath));
        }
      }
      const pruned: Promise<void>[] = [];
      for (const proj of sink.listProjects()) {
        if (existsSync(join(proj.path, '.git'))) {
          pruned.push(pruneOrphanManagedWorktrees(proj.path, activeWorktrees, {
            deleteBranches: true,
            requireOsContainment: requireGitOsContainment,
          })
            .then((gcRes) => {
              if (gcRes.skippedDirtyPaths.length > 0) {
                console.warn(
                  `[goodvibes-daemon] Skipped ${gcRes.skippedDirtyPaths.length} dirty orphan worktree(s) with uncommitted/untracked changes in ${proj.path}`,
                );
              }
            })
            .catch(() => {}));
        }
      }
      void Promise.all(pruned).then(() => codeIndexes.removeGone()).catch(() => {});
    }
    if (!options.checkStartOnly) {
      autoUpdater.start();
      autoUpdater.watchPlace();

      // Lift boot outbox drain hold ONLY now that hooks, opt-in modules, packs and HTTP/WS listener are ready, then drain
      // any recovered replay_safe outbox rows AND persisted queued prompts for idle sessions. Each turn waits by itself
      // for the plugins and MCP servers.
      started.resolve();
      channelReplies.start();
      deviceRequests.tellCutOff();
      workflowCalls.tellAllCutOff((sessionId, text) => cutOffWork.addResult(sessionId, text));
      cutOffWork.continueAfterStart(cutOffTurns);
      deviceRequests.endUnwaited();
      void engine.startOutboxDrain();
      for (const s of sink.listSessions()) {
        if (s.status === 'idle' && !pausedFleetSessions.has(s.id) && (engine.isCutOffByPause(s.id) || sink.listQueued(s.id).length > 0)) {
          engine.drainSessionQueue(s.id);
        }
      }
    }

    const connectableHost = host === '0.0.0.0'
      ? '127.0.0.1'
      : host === '::' || host === '[::]'
        ? '[::1]'
        : host.includes(':') && !host.startsWith('[')
          ? `[${host}]`
          : host;
    const httpUrl = `http://${connectableHost}:${actualPort}`;
    const localHost = hasLocalAddress ? '127.0.0.1' : connectableHost;
    const localUrl = `http://${localHost}:${actualPort}`;
    const wsUrl = `ws://${localHost}:${actualPort}/ws`;
    if (options.writeDiscoveryFile !== false && !options.checkStartOnly) {
      writeFileAtomic(
        discoveryPath,
        JSON.stringify({
          pid: process.pid,
          host: hasLocalAddress ? localHost : host,
          port: actualPort,
          url: localUrl,
          wsUrl,
          token,
          startedAt: Date.now(),
          ...(hasLocalAddress ? { listensAt: host } : {}),
        }, null, 2),
        { mode: 0o600, ensurePrivateParent: true },
      );
    }
    if (!options.checkStartOnly) {
      cleanupRefs.homeLock?.noteService('running');
      void sink.mendTexts().then((hasMended) => {
        if (hasMended) hub.startAllOver();
      });
      void sink.fillSearchIndex();
      sink.chatChanges.settleAll().catch((err: unknown) => {
        logProblem('What is left to delete of chats, and to put into the index of the search, is done after the next start', err, dataDir);
      });
      void formerSummaries.takeOver();
      void sink.checkIntegrity();
      if (cleanupRefs.writtenFolders) {
        clearUnfinishedWrites(dataDir, cleanupRefs.writtenFolders).catch((err: unknown) => {
          logProblem('What an earlier start left half written is removed after the next start', err, dataDir);
        });
      }
      if (isDaemonSupervised()) {
        completeServiceEntry('this version').catch((err: unknown) => {
          logProblem('The entry of the service could not be brought up to date', err, homedir());
        });
      }
    }

    // Delay committing healthy boot until the daemon survives its post-boot stability window (default 30s)
    // so an update that boots and crashes seconds later retains its failed-start record and triggers rollback.
    if (isCounted) {
      options.start?.isUp();
      // Also when that can't be written down.
      unrefTimer(setTimeout(() => options.start?.end(), bootRollback.getStabilityWindowMs()));
      bootRollback.scheduleHealthyBootCommit(undefined, () => {
        void checkout?.settle(dataDir).catch(() => {});
        try {
          autoUpdater.dropOldPackages();
        } catch (err) {
          logProblem('The packages of earlier versions are removed after the next start', err, dataDir);
        }
        // Until now the version before could have come back, and it still needed these.
        formerKeys.removeOthers().catch((err: unknown) => {
          logProblem('The keys that are no longer used are removed after the next start', err, dataDir);
        });
        try {
          new DecisionModel(sink, secrets).dropFormerKeys();
        } catch (err) {
          logProblem('The former key of the decision model is removed after the next start', err, dataDir);
        }
        formerSummaries.removeFiles().catch((err: unknown) => {
          logProblem('The files with what was there before chats were shortened are removed after the next start', err, dataDir);
        });
        letGoOfFormerAccounts(daemonCtx).catch((err: unknown) => {
          if (live.daemonStopped) return;
          logProblem('What is left of removed accounts is cleared after the next start', err, dataDir);
        });
      });
    }
    const bootTiming = bootTimer.finish();

    const rawStopDaemon = createDaemonStopper({
      options,
      discoveryPath,
      live,
      daemonShutdownAbort,
      cleanupRefs,
      subscriptionFlows,
      setRelayReachabilityController,
      settingSubscribers,
      browserSessionSweepTimer,
      auth,
      autoUpdater,
      unsubRuntimeEvents,
      activePreviewTunnels,
      hub,
      deviceRequests,
      pluginHost,
      engine,
      activeDriverSessions,
      idleDriverSessions,
      channelReplies,
      handOverChats: () => daemonCtxRef?.clusterBridges?.messages.handOver(),
      handOverAssistantFiles: () => assistantMachines.handOverFiles(),
      handOverAssistant: () => {
        live.assistantBrowsers?.end();
        return assistantMachines.handOver();
      },
      nativeDriver,
      claudeDriver,
      drivers,
      mcpClients,
      disposeMcpReconnectTimers: mcpManager.disposeMcpReconnectTimers,
      codeIndexes,
      universalHttpMcp: httpRouter.universalHttpMcp,
      turnPipeline,
      registry,
      decisionLog,
      sink,
      secrets,
    });
    const stopDaemon = async (): Promise<void> => {
      let hasShownItRuns = false;
      if (dbPath !== ':memory:') {
        try {
          hasShownItRuns = bootRollback.handleGracefulShutdown();
        } catch {
          // Best-effort marker update during graceful shutdown
        }
        options.start?.end();
      }
      unexpectedErrors.close();
      await rawStopDaemon();
      endGoingOn();
      // The copy of the database is gone now, so there is no way back from it for a checkout either.
      if (hasShownItRuns) await checkout?.settle(dataDir).catch(() => {});
    };
    stopDaemonRef = stopDaemon;
    // It runs now. From here on an error that nobody handles takes nothing from what else is at work.
    const endGoingOn = options.checkStartOnly || options.isInCommand ? () => {} : goOnAfterErrors((err) => {
      if (isDatabaseLost(err, dbPath)) return false;
      unexpectedErrors.note(err);
      return true;
    });

    return {
      port: actualPort,
      host,
      url: httpUrl,
      localUrl,
      signsInByItself: isSignInByItselfOn(daemonCtx),
      wsUrl,
      token,
      dataDir,
      secrets,
      managedPolicy,
      allowThirdPartyPlugins,
      sink,
      policy,
      engine,
      registry,
      drivers,
      tools,
      fleet,
      pluginHost,
      pty,
      preview,
      bootRollback,
      autoUpdater,
      cardRedactor: sharedCardRedactor,
      failedBootModules,
      bootTiming,
      getRelayReachability: () => live.relayReachabilityController,
      dispatchHttp: (req) => localHttpDispatchRef!(req),
      stop: async () => {
        await stopDaemon();
        await updates.whenWhole();
      },
    };
  } catch (err) {
    // On a disk that takes no more, SQLite may only say that it can't open a file. This version has no part in that.
    const noRoom = !saysItself(err) && (isDiskFull(err) || !isNonRollbackStartupError(err)) ? whyNoRoom(dataDir) : undefined;
    const startupErr = noRoom === undefined ? err : new Error(`GoodVibes can't start, as ${noRoom}.`, { cause: err });
    // While the data folder is still taken.
    const goesBack = mayGoBack && (startupErr instanceof ModuleStartError || startupErr instanceof NoRoomForCopyError)
      ? await noteGoingBack?.(startupErr).catch((undoErr) => {
          logProblem('The update cannot be undone', undoErr, dataDir);
          return undefined;
        })
      : undefined;
    // Without a way back it starts once more without the module, which is still the same start.
    if (isCounted && bootRollbackRef && (goesBack !== undefined || !(startupErr instanceof ModuleStartError))) {
      const hasFailed = goesBack === undefined && noRoom === undefined && !isNonRollbackStartupError(startupErr);
      try {
        if (hasFailed && !isNoted) bootRollbackRef.recordBootAttempt();
        if (hasFailed) bootRollbackRef.noteStartFailed();
        else if (isNoted) bootRollbackRef.dropStart();
      } catch (noteErr) {
        logProblem('How this start ended could not be noted', noteErr, dataDir);
      }
    }
    await cleanupFailedStartup({
      live,
      daemonShutdownAbort,
      cleanupRefs,
      subscriptionFlows,
    });
    if (startupErr instanceof BootRollbackTriggeredError) await leaveEntryToVersionBefore();
    if (goesBack !== undefined) throw new BootRollbackTriggeredError(goesBack);
    throw await whyNotStarted(startupErr, { host, port: requestedPort, dbPath, dataDir });
  }
}

export { BootRollbackCoordinator, CRASH_LOOP_FAILED_START_THRESHOLD } from './boot-rollback.ts';
export { NewerDataError, untilDataMayBeReadable } from './newer-version-data.ts';
export { KEEPS_COPY } from './startup-status.ts';
export { howToSignIn, setUpAsInTerminal } from './daemon-cli.ts';
export { dropConnection, isOwnName, storeConnection } from './connections.ts';
export type { LastingPlace } from './persistent-credentials.ts';
export { withMentionedFiles } from './file-mentions.ts';
export { ProjectFiles, type FoundFiles } from './project-files.ts';
export { startWhenThereIsRoom } from './disk-full-startup.ts';
export { roomForTexts } from './file-text-budget.ts';
export {
  INHERITED_SUPERVISOR_ENV_KEYS,
  isStartCheck,
  notStartedAgain,
  ownCheckout,
  relaunchWhenUnwatched,
  resolveDaemonRelaunchArgs,
  stripInheritedSupervisorEnv,
} from './relaunch.ts';
export type { ServiceStart } from './service-start.ts';
export { relaunchUntilItRuns } from './supervised-relaunch.ts';
export { isDaemonSupervised, START_AGAIN } from './supervisor-detection.ts';
export { startArgs } from './checkout-integrity.ts';
